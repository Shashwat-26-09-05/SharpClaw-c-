/**
 * SharpClaw Platform — Backend Server
 * Supports: OpenAI · Anthropic · Google Gemini · Groq (Llama 3)
 * Streaming: Server-Sent Events (SSE)
 */

"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const nodeCrypto = require("crypto");
const dotenv = require("dotenv");

const ENV_FILES = [
  path.resolve(__dirname, "..", ".env"),
  path.resolve(__dirname, "..", ".env.local"),
];

for (const file of ENV_FILES) {
  if (fs.existsSync(file)) {
    dotenv.config({ path: file, override: true });
  }
}

const express = require("express");
const cors = require("cors");
const { v4: uuidv4 } = require("uuid");
const bcrypt = require("bcryptjs");
const rateLimit = require("express-rate-limit");
const {
  createChannelConnectorService,
} = require("./channel-connector-service");
const {
  appendBotKnowledgeContext,
  STRICT_BOT_SCOPE_POLICY_VERSION,
  normalizeBotSystemPrompt,
} = require("./bot-policy");

// ── AI SDK Imports ────────────────────────────────────────────────────────────

let openaiClient, anthropicClient, googleClient, groqClient;
const huggingFaceApiKey =
  process.env.HUGGINGFACE_API_KEY || process.env.HF_API_KEY || "";
const WhatsApp = require("./whatsapp-handler");
let channelService = null;

try {
  const OpenAI = require("openai");
  if (
    process.env.OPENAI_API_KEY &&
    !process.env.OPENAI_API_KEY.startsWith("sk-...")
  ) {
    openaiClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    console.log("✅ OpenAI client initialized");
  }
} catch (e) {
  console.warn("⚠️  OpenAI SDK not loaded:", e.message);
}

try {
  const Anthropic = require("@anthropic-ai/sdk");
  if (
    process.env.ANTHROPIC_API_KEY &&
    !process.env.ANTHROPIC_API_KEY.startsWith("sk-ant-...")
  ) {
    anthropicClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    console.log("✅ Anthropic client initialized");
  }
} catch (e) {
  console.warn("⚠️  Anthropic SDK not loaded:", e.message);
}

try {
  const { GoogleGenerativeAI } = require("@google/generative-ai");
  if (
    process.env.GOOGLE_API_KEY &&
    !process.env.GOOGLE_API_KEY.startsWith("AIza...")
  ) {
    googleClient = new GoogleGenerativeAI(process.env.GOOGLE_API_KEY);
    console.log("✅ Google Gemini client initialized");
  }
} catch (e) {
  console.warn("⚠️  Google AI SDK not loaded:", e.message);
}

try {
  const Groq = require("groq-sdk");
  if (
    process.env.GROQ_API_KEY &&
    !process.env.GROQ_API_KEY.startsWith("gsk_...")
  ) {
    groqClient = new Groq({ apiKey: process.env.GROQ_API_KEY });
    console.log("✅ Groq client initialized");
  }
} catch (e) {
  console.warn("⚠️  Groq SDK not loaded:", e.message);
}

if (huggingFaceApiKey) {
  console.log("HuggingFace inference enabled");
}

// ── App Setup ─────────────────────────────────────────────────────────────────

const app = express();
const PORT = Number(process.env.PORT) || 3001;

// CORS — allow the frontend's file:// or http://localhost origins
app.use(
  cors({
    origin: (origin, cb) => cb(null, true), // Allow all during dev
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-User-Id",
      "X-Sharp-User-Id",
      "X-Bot-Id",
      "X-Channel",
    ],
  }),
);

app.use(express.json({ limit: "4mb" }));

// Canonicalize page URLs: /page.html -> /page and /index.html -> /
app.use((req, res, next) => {
  if (req.path.startsWith("/api/")) return next();
  if (!req.path.endsWith(".html")) return next();

  const targetPath =
    req.path === "/index.html" ? "/" : req.path.slice(0, -".html".length);
  const query = req.url.includes("?")
    ? req.url.slice(req.url.indexOf("?"))
    : "";
  return res.redirect(301, targetPath + query);
});

// ── Serve Frontend Static Files ───────────────────────────────────────────────
// Serves index.html, CSS, JS, and static SEO files from /public.
const FRONTEND_DIR = path.join(__dirname, "..", "public");

// Prefer pre-generated modern image formats when available.
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  if (req.path.startsWith("/api/")) return next();

  const extension = path.extname(req.path).toLowerCase();
  if (![".png", ".jpg", ".jpeg"].includes(extension)) return next();

  const normalizedReqPath = req.path.replace(/^\/+/, "");
  const absoluteSourcePath = path.join(FRONTEND_DIR, normalizedReqPath);
  const parsedPath = path.parse(absoluteSourcePath);
  const acceptHeader = String(req.headers.accept || "").toLowerCase();
  const candidates = [];

  if (acceptHeader.includes("image/avif")) {
    candidates.push(parsedPath.name + ".avif");
  }
  if (acceptHeader.includes("image/webp")) {
    candidates.push(parsedPath.name + ".webp");
  }

  for (const candidateName of candidates) {
    const candidatePath = path.join(parsedPath.dir, candidateName);
    if (!fs.existsSync(candidatePath)) continue;

    const reqPathDir = path.posix.dirname(req.path.replace(/\\/g, "/"));
    const relativeDir = reqPathDir === "." ? "" : reqPathDir;
    const candidateReqPath = "/" + path.posix.join(relativeDir, candidateName);
    req.url =
      candidateReqPath +
      (req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "");
    break;
  }

  next();
});

app.use(
  express.static(FRONTEND_DIR, {
    index: "index.html",
    etag: true,
    lastModified: true,
    setHeaders: (res, filePath) => {
      if (filePath.endsWith(".html")) {
        res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
        return;
      }

      if (
        /\.(css|js|mjs|json|map|txt|xml|ico|svg|png|jpg|jpeg|webp|avif|gif|woff2?|ttf|otf)$/i.test(
          filePath,
        )
      ) {
        res.setHeader(
          "Cache-Control",
          "public, max-age=3600, stale-while-revalidate=86400",
        );
      }
    },
  }),
);

// Rate limiting — prevent abuse
const chatLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 1000,
  skip: () =>
    process.env.NODE_ENV === "test" ||
    process.env.DISABLE_LOCAL_RATE_LIMIT === "true",
});

const SERVER_DATA_DIR = path.join(__dirname, "data");
const WEBCHAT_CONFIGS_FILE = path.join(SERVER_DATA_DIR, "webchat-configs.json");
const USAGE_STORE_FILE = path.join(SERVER_DATA_DIR, "usage-store.json");
const ADMIN_CONFIG_FILE = path.join(SERVER_DATA_DIR, "admin-config.json");
const CONFIGURED_ADMIN_PASSWORD = String(
  process.env.ADMIN_PASSWORD || "",
).trim();
const ALLOW_DEFAULT_ADMIN_PASSWORD =
  process.env.ALLOW_DEFAULT_ADMIN_PASSWORD === "true" ||
  (process.env.ALLOW_DEFAULT_ADMIN_PASSWORD !== "false" &&
    process.env.NODE_ENV === "test");
const DEFAULT_ADMIN_PASSWORD =
  CONFIGURED_ADMIN_PASSWORD || (ALLOW_DEFAULT_ADMIN_PASSWORD ? "admin123" : "");
const ADMIN_SESSION_TTL_MS =
  Number(process.env.ADMIN_SESSION_TTL_MS) || 12 * 60 * 60 * 1000;
const DISABLE_FILE_PERSISTENCE = process.env.NODE_ENV === "test";
const FIRESTORE_DATABASE_ID =
  String(process.env.FIREBASE_FIRESTORE_DATABASE_ID || "").trim() ||
  "(default)";
const FIRESTORE_USAGE_COLLECTION =
  process.env.FIRESTORE_USAGE_COLLECTION || "usageUsers";
const FIRESTORE_BOTS_COLLECTION =
  process.env.FIRESTORE_BOTS_COLLECTION || "bots";
const FIRESTORE_WEBCHAT_CONFIGS_COLLECTION =
  process.env.FIRESTORE_WEBCHAT_CONFIGS_COLLECTION || "webchatConfigs";
const ENABLE_USAGE_FIRESTORE =
  process.env.ENABLE_USAGE_FIRESTORE !== "false" &&
  (process.env.NODE_ENV !== "test" ||
    process.env.ENABLE_USAGE_FIRESTORE_IN_TEST === "true");
const ENABLE_CHANNEL_FIRESTORE =
  process.env.ENABLE_CHANNEL_FIRESTORE !== "false" &&
  (process.env.NODE_ENV !== "test" ||
    process.env.ENABLE_CHANNEL_FIRESTORE_IN_TEST === "true");

let firestoreAdmin = null;
let firestoreDb = null;

function ensureServerDataDir() {
  try {
    fs.mkdirSync(SERVER_DATA_DIR, { recursive: true });
  } catch (err) {
    console.warn("[Data] Could not ensure data directory:", err.message);
  }
}

function readJsonFile(filePath, fallbackValue) {
  if (DISABLE_FILE_PERSISTENCE) return fallbackValue;
  try {
    if (!fs.existsSync(filePath)) return fallbackValue;
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return fallbackValue;
    return JSON.parse(raw);
  } catch (err) {
    console.warn(
      `[Data] Failed to read ${path.basename(filePath)}:`,
      err.message,
    );
    return fallbackValue;
  }
}

function writeJsonFile(filePath, value) {
  if (DISABLE_FILE_PERSISTENCE) return;
  ensureServerDataDir();
  try {
    fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
  } catch (err) {
    console.warn(
      `[Data] Failed to write ${path.basename(filePath)}:`,
      err.message,
    );
  }
}

function normalizeAdminConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  return {
    passwordHash: String(cfg.passwordHash || "").trim(),
    updatedAt: Number(cfg.updatedAt) || 0,
  };
}

const adminConfig = normalizeAdminConfig(readJsonFile(ADMIN_CONFIG_FILE, {}));
if (
  !adminConfig.passwordHash &&
  !CONFIGURED_ADMIN_PASSWORD &&
  ALLOW_DEFAULT_ADMIN_PASSWORD &&
  process.env.NODE_ENV !== "test"
) {
  console.warn(
    "[Admin] Using the built-in default admin password. Set ADMIN_PASSWORD or rotate it via /api/admin/password.",
  );
} else if (
  !adminConfig.passwordHash &&
  !CONFIGURED_ADMIN_PASSWORD &&
  process.env.NODE_ENV !== "test"
) {
  console.warn(
    "[Admin] Admin authentication is disabled until ADMIN_PASSWORD is configured or /api/admin/password is used from an existing session.",
  );
}

function normalizeUsageEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const userId = String(entry.userId || "").trim();
  if (!userId) return null;
  return {
    userId,
    totalMessages: Number(entry.totalMessages) || 0,
    totalInputChars: Number(entry.totalInputChars) || 0,
    totalOutputChars: Number(entry.totalOutputChars) || 0,
    channels:
      entry.channels && typeof entry.channels === "object"
        ? entry.channels
        : {},
    bots: entry.bots && typeof entry.bots === "object" ? entry.bots : {},
    models:
      entry.models && typeof entry.models === "object" ? entry.models : {},
    recent: Array.isArray(entry.recent) ? entry.recent.slice(0, 100) : [],
    firstSeenAt: Number(entry.firstSeenAt) || Date.now(),
    lastSeenAt: Number(entry.lastSeenAt) || Date.now(),
  };
}

function normalizeUsageMap(rawList) {
  const entries = Array.isArray(rawList) ? rawList : [];
  const map = new Map();
  for (const entry of entries) {
    const normalized = normalizeUsageEntry(entry);
    if (!normalized) continue;
    map.set(normalized.userId, normalized);
  }
  return map;
}

function cloneUsageEntry(entry) {
  return JSON.parse(JSON.stringify(entry));
}

function parseServiceAccountFromEnv() {
  const rawJson =
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON ||
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (rawJson) {
    const trimmed = String(rawJson).trim();

    const normalizeAndReturn = (parsed) => {
      if (parsed.private_key && String(parsed.private_key).includes("\\n")) {
        parsed.private_key = String(parsed.private_key).replace(/\\n/g, "\n");
      }
      return parsed;
    };

    try {
      return normalizeAndReturn(JSON.parse(trimmed));
    } catch (err) {
      try {
        // Support base64-encoded JSON (common in CI/CD secrets managers).
        const decoded = Buffer.from(trimmed, "base64").toString("utf8");
        return normalizeAndReturn(JSON.parse(decoded));
      } catch {
        console.warn(
          "[Usage/Firestore] Invalid GOOGLE_SERVICE_ACCOUNT_JSON/FIREBASE_SERVICE_ACCOUNT_JSON",
        );
      }
    }
  }

  if (process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
    return {
      project_id: process.env.FIREBASE_PROJECT_ID,
      client_email: process.env.FIREBASE_CLIENT_EMAIL,
      private_key: String(process.env.FIREBASE_PRIVATE_KEY).replace(
        /\\n/g,
        "\n",
      ),
    };
  }

  return null;
}

function initUsageFirestore() {
  if (!ENABLE_USAGE_FIRESTORE) return;

  try {
    firestoreAdmin = require("firebase-admin");
    const {
      getFirestore: getAdminFirestore,
    } = require("firebase-admin/firestore");
    const serviceAccount = parseServiceAccountFromEnv();
    const initOptions = {};

    if (serviceAccount) {
      initOptions.credential = firestoreAdmin.credential.cert(serviceAccount);
      initOptions.projectId =
        serviceAccount.project_id || process.env.FIREBASE_PROJECT_ID || "";
    } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      initOptions.credential = firestoreAdmin.credential.applicationDefault();
      initOptions.projectId = process.env.FIREBASE_PROJECT_ID || "";
    } else {
      console.warn(
        "[Usage/Firestore] Service account credentials missing. Falling back to local usage store.",
      );
      return;
    }

    const adminApp = firestoreAdmin.apps.length
      ? firestoreAdmin.app()
      : firestoreAdmin.initializeApp(initOptions);
    firestoreDb =
      FIRESTORE_DATABASE_ID === "(default)"
        ? getAdminFirestore(adminApp)
        : getAdminFirestore(adminApp, FIRESTORE_DATABASE_ID);
    console.log(
      `[Usage/Firestore] Firestore usage store enabled (database: ${FIRESTORE_DATABASE_ID})`,
    );
  } catch (err) {
    console.warn(
      "[Usage/Firestore] Failed to initialize firebase-admin:",
      err.message,
    );
    firestoreDb = null;
  }
}

initUsageFirestore();

async function backfillFirestoreBotScopePolicies() {
  if (!firestoreDb || process.env.NODE_ENV === "test") return;

  try {
    const snapshot = await firestoreDb
      .collection(FIRESTORE_BOTS_COLLECTION)
      .get();
    let updatedCount = 0;

    for (const entry of snapshot.docs) {
      const bot = entry.data() || {};
      const nextPrompt = sanitizeBotSystemPrompt(
        bot.systemPrompt,
        bot.name || "Bot",
        bot.cat || "support",
        bot.desc || "",
        bot.templateName || "",
      );
      const currentPrompt = String(bot.systemPrompt || "").trim();
      const currentVersion = Number(bot.scopePolicyVersion || 0);

      if (
        nextPrompt === currentPrompt &&
        currentVersion >= STRICT_BOT_SCOPE_POLICY_VERSION
      ) {
        continue;
      }

      await entry.ref.set(
        {
          systemPrompt: nextPrompt,
          scopePolicyVersion: STRICT_BOT_SCOPE_POLICY_VERSION,
        },
        { merge: true },
      );
      updatedCount += 1;
    }

    if (updatedCount > 0) {
      console.log(
        `[Bot Scope] Upgraded ${updatedCount} persisted bot prompt${updatedCount === 1 ? "" : "s"} in Firestore.`,
      );
    }

    const webchatSnapshot = await firestoreDb
      .collection(FIRESTORE_WEBCHAT_CONFIGS_COLLECTION)
      .get();
    let updatedWebchatCount = 0;

    for (const entry of webchatSnapshot.docs) {
      const cfg = entry.data() || {};
      const nextPrompt = sanitizeBotSystemPrompt(
        cfg.systemPrompt,
        cfg.name || "Bot",
        cfg.cat || "support",
        cfg.desc || "",
        cfg.templateName || "",
      );
      const currentPrompt = String(cfg.systemPrompt || "").trim();
      const currentVersion = Number(cfg.scopePolicyVersion || 0);

      if (
        nextPrompt === currentPrompt &&
        currentVersion >= STRICT_BOT_SCOPE_POLICY_VERSION
      ) {
        continue;
      }

      await entry.ref.set(
        {
          systemPrompt: nextPrompt,
          scopePolicyVersion: STRICT_BOT_SCOPE_POLICY_VERSION,
        },
        { merge: true },
      );
      updatedWebchatCount += 1;
    }

    if (updatedWebchatCount > 0) {
      console.log(
        `[Bot Scope] Upgraded ${updatedWebchatCount} persisted webchat prompt${updatedWebchatCount === 1 ? "" : "s"} in Firestore.`,
      );
    }
  } catch (err) {
    console.warn("[Bot Scope] Firestore prompt backfill failed:", err.message);
  }
}

void backfillFirestoreBotScopePolicies();

const usageStore = normalizeUsageMap(readJsonFile(USAGE_STORE_FILE, []));
let usagePersistTimer = null;
let usageFirestoreFlushTimer = null;
const pendingUsageFirestoreWrites = new Map();

function scheduleUsagePersist() {
  if (usagePersistTimer) return;
  usagePersistTimer = setTimeout(() => {
    usagePersistTimer = null;
    writeJsonFile(USAGE_STORE_FILE, [...usageStore.values()]);
  }, 750);
  if (typeof usagePersistTimer.unref === "function") {
    usagePersistTimer.unref();
  }
}

function scheduleUsageFirestorePersist(userUsage) {
  if (!firestoreDb || !userUsage || !userUsage.userId) return;
  pendingUsageFirestoreWrites.set(userUsage.userId, cloneUsageEntry(userUsage));
  if (usageFirestoreFlushTimer) return;
  usageFirestoreFlushTimer = setTimeout(async () => {
    const pending = [...pendingUsageFirestoreWrites.entries()];
    pendingUsageFirestoreWrites.clear();
    usageFirestoreFlushTimer = null;

    for (const [userId, snapshot] of pending) {
      try {
        await firestoreDb
          .collection(FIRESTORE_USAGE_COLLECTION)
          .doc(userId)
          .set(snapshot, { merge: true });
      } catch (err) {
        console.warn(
          `[Usage/Firestore] Failed to persist usage for ${userId}:`,
          err.message,
        );
      }
    }
  }, 750);
  if (typeof usageFirestoreFlushTimer.unref === "function") {
    usageFirestoreFlushTimer.unref();
  }
}

function normalizeUsageId(raw, fallback = "anonymous") {
  const trimmed = String(raw || "")
    .trim()
    .slice(0, 120);
  return trimmed || fallback;
}

function usageBucketIncrement(target, key, inputChars, outputChars) {
  const current = target[key] || {
    messages: 0,
    inputChars: 0,
    outputChars: 0,
    lastSeenAt: 0,
  };
  current.messages += 1;
  current.inputChars += inputChars;
  current.outputChars += outputChars;
  current.lastSeenAt = Date.now();
  target[key] = current;
}

function recordUsage({
  userId,
  botId,
  channel,
  model,
  inputText,
  outputText,
  sessionId,
}) {
  const uid = normalizeUsageId(userId, "anonymous");
  const safeBotId = normalizeUsageId(botId, "unassigned");
  const safeChannel = normalizeUsageId(channel, "api");
  const safeModel = normalizeUsageId(model, "unknown");
  const inputChars = String(inputText || "").length;
  const outputChars = String(outputText || "").length;
  const now = Date.now();

  const userUsage = usageStore.get(uid) || {
    userId: uid,
    totalMessages: 0,
    totalInputChars: 0,
    totalOutputChars: 0,
    channels: {},
    bots: {},
    models: {},
    recent: [],
    firstSeenAt: now,
    lastSeenAt: now,
  };

  userUsage.totalMessages += 1;
  userUsage.totalInputChars += inputChars;
  userUsage.totalOutputChars += outputChars;
  userUsage.lastSeenAt = now;

  usageBucketIncrement(
    userUsage.channels,
    safeChannel,
    inputChars,
    outputChars,
  );
  usageBucketIncrement(userUsage.bots, safeBotId, inputChars, outputChars);
  usageBucketIncrement(userUsage.models, safeModel, inputChars, outputChars);

  userUsage.recent.unshift({
    at: now,
    botId: safeBotId,
    channel: safeChannel,
    model: safeModel,
    inputChars,
    outputChars,
    sessionId: normalizeUsageId(sessionId, ""),
  });
  userUsage.recent = userUsage.recent.slice(0, 100);

  usageStore.set(uid, userUsage);
  scheduleUsagePersist();
  scheduleUsageFirestorePersist(userUsage);
}

function sortUsageListDescending(list = [...usageStore.values()]) {
  return list.sort(
    (a, b) =>
      b.totalMessages - a.totalMessages ||
      b.lastSeenAt - a.lastSeenAt ||
      a.userId.localeCompare(b.userId),
  );
}

function usageSummaryItem(item) {
  return {
    userId: item.userId,
    totalMessages: item.totalMessages,
    totalInputChars: item.totalInputChars,
    totalOutputChars: item.totalOutputChars,
    firstSeenAt: item.firstSeenAt,
    lastSeenAt: item.lastSeenAt,
    channels: item.channels,
  };
}

async function fetchUsageUsersFromFirestore(limit = 200) {
  if (!firestoreDb) return null;
  try {
    const snapshot = await firestoreDb
      .collection(FIRESTORE_USAGE_COLLECTION)
      .orderBy("totalMessages", "desc")
      .limit(limit)
      .get();
    const users = [];
    snapshot.forEach((doc) => {
      const normalized = normalizeUsageEntry(doc.data());
      if (!normalized) return;
      users.push(normalized);
      usageStore.set(normalized.userId, normalized);
    });
    return users;
  } catch (err) {
    console.warn(
      "[Usage/Firestore] Failed to fetch users list, using local cache:",
      err.message,
    );
    return null;
  }
}

async function fetchAllUsageUsersFromFirestore() {
  if (!firestoreDb) return null;
  try {
    const snapshot = await firestoreDb
      .collection(FIRESTORE_USAGE_COLLECTION)
      .get();
    const users = [];
    snapshot.forEach((doc) => {
      const normalized = normalizeUsageEntry(doc.data());
      if (!normalized) return;
      users.push(normalized);
      usageStore.set(normalized.userId, normalized);
    });
    return users;
  } catch (err) {
    console.warn(
      "[Usage/Firestore] Failed to fetch global usage, using local cache:",
      err.message,
    );
    return null;
  }
}

async function fetchUsageUserByIdFromFirestore(userId) {
  if (!firestoreDb) return null;
  try {
    const doc = await firestoreDb
      .collection(FIRESTORE_USAGE_COLLECTION)
      .doc(userId)
      .get();
    if (!doc.exists) return null;
    const normalized = normalizeUsageEntry(doc.data());
    if (!normalized) return null;
    usageStore.set(normalized.userId, normalized);
    return normalized;
  } catch (err) {
    console.warn(
      `[Usage/Firestore] Failed to fetch ${userId}, using local cache:`,
      err.message,
    );
    return null;
  }
}

function startOfUtcDay(ts) {
  const d = new Date(Number(ts) || Date.now());
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
}

function endOfUtcDay(ts) {
  return startOfUtcDay(ts) + 24 * 60 * 60 * 1000 - 1;
}

function parseTimestampInput(raw, defaultValue) {
  if (raw === undefined || raw === null || raw === "") return defaultValue;
  const asNumber = Number(raw);
  if (Number.isFinite(asNumber) && asNumber > 0) return asNumber;
  const parsed = Date.parse(String(raw));
  if (Number.isFinite(parsed)) return parsed;
  return defaultValue;
}

function resolveUsageDateRange(query = {}) {
  const preset = String(query.preset || "last7")
    .trim()
    .toLowerCase();
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;

  let from = now - 6 * dayMs;
  let to = now;
  let appliedPreset = "last7";

  if (preset === "last7") {
    appliedPreset = "last7";
    from = startOfUtcDay(now - 6 * dayMs);
    to = endOfUtcDay(now);
  } else if (preset === "lastweek") {
    appliedPreset = "lastWeek";
    const todayStart = startOfUtcDay(now);
    const dayOfWeek = new Date(todayStart).getUTCDay(); // 0=Sun
    const mondayOffset = (dayOfWeek + 6) % 7;
    const currentWeekStart = todayStart - mondayOffset * dayMs;
    from = currentWeekStart - 7 * dayMs;
    to = currentWeekStart - 1;
  } else if (preset === "lastmonth") {
    appliedPreset = "lastMonth";
    const d = new Date(now);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth(); // 0-11
    const currentMonthStart = Date.UTC(year, month, 1, 0, 0, 0, 0);
    const lastMonthDate = new Date(currentMonthStart - dayMs);
    from = Date.UTC(
      lastMonthDate.getUTCFullYear(),
      lastMonthDate.getUTCMonth(),
      1,
      0,
      0,
      0,
      0,
    );
    to = currentMonthStart - 1;
  } else if (preset === "custom") {
    appliedPreset = "custom";
    const parsedFrom = parseTimestampInput(
      query.start || query.from,
      now - 6 * dayMs,
    );
    const parsedTo = parseTimestampInput(query.end || query.to, now);
    from = startOfUtcDay(parsedFrom);
    to = endOfUtcDay(parsedTo);
  }

  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
    from = startOfUtcDay(now - 6 * dayMs);
    to = endOfUtcDay(now);
    appliedPreset = "last7";
  }

  return {
    preset: appliedPreset,
    from,
    to,
    fromIso: new Date(from).toISOString(),
    toIso: new Date(to).toISOString(),
    days: Math.max(1, Math.round((to - from) / dayMs) + 1),
  };
}

function buildUsageReport(users = [], range = resolveUsageDateRange()) {
  const safeUsers = Array.isArray(users) ? users : [];
  const byDay = new Map();
  const byChannel = new Map();
  const byModel = new Map();
  const byBot = new Map();
  const byUser = new Map();

  const addBucket = (map, key, inputChars = 0, outputChars = 0) => {
    if (!key) return;
    const current = map.get(key) || {
      key,
      messages: 0,
      inputChars: 0,
      outputChars: 0,
    };
    current.messages += 1;
    current.inputChars += Number(inputChars) || 0;
    current.outputChars += Number(outputChars) || 0;
    map.set(key, current);
  };

  let totalMessages = 0;
  let totalInputChars = 0;
  let totalOutputChars = 0;
  const activeUsers = new Set();

  for (const user of safeUsers) {
    const userId = String(user?.userId || "").trim();
    const recent = Array.isArray(user?.recent) ? user.recent : [];

    for (const event of recent) {
      const at = Number(event?.at) || 0;
      if (!at || at < range.from || at > range.to) continue;

      totalMessages += 1;
      totalInputChars += Number(event?.inputChars) || 0;
      totalOutputChars += Number(event?.outputChars) || 0;
      if (userId) activeUsers.add(userId);

      const dayKey = new Date(at).toISOString().slice(0, 10);
      addBucket(
        byDay,
        dayKey,
        Number(event?.inputChars) || 0,
        Number(event?.outputChars) || 0,
      );
      addBucket(
        byChannel,
        String(event?.channel || "unknown").trim() || "unknown",
        Number(event?.inputChars) || 0,
        Number(event?.outputChars) || 0,
      );
      addBucket(
        byModel,
        String(event?.model || "unknown").trim() || "unknown",
        Number(event?.inputChars) || 0,
        Number(event?.outputChars) || 0,
      );
      addBucket(
        byBot,
        String(event?.botId || "unknown").trim() || "unknown",
        Number(event?.inputChars) || 0,
        Number(event?.outputChars) || 0,
      );
      addBucket(
        byUser,
        userId || "anonymous",
        Number(event?.inputChars) || 0,
        Number(event?.outputChars) || 0,
      );
    }
  }

  const timeline = [];
  for (let ts = startOfUtcDay(range.from); ts <= range.to; ts += 86400000) {
    const key = new Date(ts).toISOString().slice(0, 10);
    const row = byDay.get(key) || {
      key,
      messages: 0,
      inputChars: 0,
      outputChars: 0,
    };
    timeline.push({
      date: key,
      messages: row.messages,
      inputChars: row.inputChars,
      outputChars: row.outputChars,
    });
  }

  const sortBuckets = (map) =>
    [...map.values()].sort(
      (a, b) =>
        b.messages - a.messages ||
        b.inputChars + b.outputChars - (a.inputChars + a.outputChars) ||
        String(a.key).localeCompare(String(b.key)),
    );

  return {
    range,
    totals: {
      activeUsers: activeUsers.size,
      totalMessages,
      totalInputChars,
      totalOutputChars,
    },
    timeline,
    topChannels: sortBuckets(byChannel).slice(0, 12),
    topModels: sortBuckets(byModel).slice(0, 12),
    topBots: sortBuckets(byBot).slice(0, 12),
    topUsers: sortBuckets(byUser)
      .slice(0, 20)
      .map((row) => ({
        userId: row.key,
        messages: row.messages,
        inputChars: row.inputChars,
        outputChars: row.outputChars,
      })),
  };
}

const rawWebchatConfigs = readJsonFile(WEBCHAT_CONFIGS_FILE, []);
const webchatConfigs = new Map();
for (const cfg of Array.isArray(rawWebchatConfigs) ? rawWebchatConfigs : []) {
  if (!cfg || typeof cfg !== "object") continue;
  const id = String(cfg.id || "").trim();
  if (!id) continue;
  webchatConfigs.set(id, cfg);
}
let webchatPersistTimer = null;
let webchatFirestoreFlushTimer = null;
const pendingWebchatFirestoreWrites = new Map();
const pendingWebchatFirestoreDeletes = new Set();

function useFirestoreForChannelData() {
  return Boolean(firestoreDb && ENABLE_CHANNEL_FIRESTORE);
}

function scheduleWebchatPersist() {
  if (useFirestoreForChannelData()) {
    for (const [id, value] of webchatConfigs.entries()) {
      pendingWebchatFirestoreWrites.set(id, JSON.parse(JSON.stringify(value)));
      pendingWebchatFirestoreDeletes.delete(id);
    }

    if (webchatFirestoreFlushTimer) return;
    webchatFirestoreFlushTimer = setTimeout(async () => {
      const writes = [...pendingWebchatFirestoreWrites.entries()];
      const deletes = [...pendingWebchatFirestoreDeletes.values()];
      pendingWebchatFirestoreWrites.clear();
      pendingWebchatFirestoreDeletes.clear();
      webchatFirestoreFlushTimer = null;

      const collection = firestoreDb.collection(
        FIRESTORE_WEBCHAT_CONFIGS_COLLECTION,
      );
      for (const [id, value] of writes) {
        try {
          await collection.doc(id).set(value, { merge: true });
        } catch (err) {
          console.warn(
            `[Webchat] Failed to persist config ${id} to Firestore:`,
            err.message,
          );
        }
      }
      for (const id of deletes) {
        try {
          await collection.doc(id).delete();
        } catch (err) {
          console.warn(
            `[Webchat] Failed to delete config ${id} from Firestore:`,
            err.message,
          );
        }
      }
    }, 250);
    if (typeof webchatFirestoreFlushTimer.unref === "function") {
      webchatFirestoreFlushTimer.unref();
    }
    return;
  }

  if (webchatPersistTimer) return;
  webchatPersistTimer = setTimeout(() => {
    webchatPersistTimer = null;
    writeJsonFile(WEBCHAT_CONFIGS_FILE, [...webchatConfigs.values()]);
  }, 750);
  if (typeof webchatPersistTimer.unref === "function") {
    webchatPersistTimer.unref();
  }
}

const webchatPersistenceReady = (async () => {
  if (!useFirestoreForChannelData()) return;
  try {
    const snapshot = await firestoreDb
      .collection(FIRESTORE_WEBCHAT_CONFIGS_COLLECTION)
      .get();
    const nextConfigs = new Map();
    let loadedCount = 0;

    snapshot.forEach((doc) => {
      const value = doc.data();
      const id = String(value?.id || doc.id || "").trim();
      if (!id || !value || typeof value !== "object") return;
      nextConfigs.set(id, { ...value, id });
      loadedCount += 1;
    });

    if (loadedCount > 0) {
      webchatConfigs.clear();
      for (const [id, value] of nextConfigs.entries()) {
        webchatConfigs.set(id, value);
      }
    } else if (webchatConfigs.size) {
      scheduleWebchatPersist();
    }
  } catch (err) {
    console.warn(
      "[Webchat] Failed to load configs from Firestore. Falling back to local cache:",
      err.message,
    );
  }
})();

// ── In-Memory Session Store ───────────────────────────────────────────────────

const sessions = new Map(); // sessionId → { messages: [], model: '' }

function getSession(sessionId) {
  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, {
      messages: [],
      model: "GPT-4o",
      createdAt: Date.now(),
    });
  }
  return sessions.get(sessionId);
}

// Cleanup sessions older than 2 hours.
// `unref()` prevents this background timer from keeping test workers alive.
const sessionCleanupTimer = setInterval(
  () => {
    const twoHours = 2 * 60 * 60 * 1000;
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.createdAt > twoHours) sessions.delete(id);
    }
  },
  15 * 60 * 1000,
);
if (typeof sessionCleanupTimer.unref === "function") {
  sessionCleanupTimer.unref();
}

// ── Model → Provider Routing ──────────────────────────────────────────────────

const MODEL_ROUTES = {
  // OpenAI
  "gpt-4o": {
    provider: "openai",
    model: process.env.OPENAI_MODEL_PRIMARY || "gpt-4o",
  },
  "gpt-4": {
    provider: "openai",
    model: process.env.OPENAI_MODEL_FALLBACK || "gpt-4o-mini",
  },
  "gpt-3.5": {
    provider: "openai",
    model: process.env.OPENAI_MODEL_LEGACY || "gpt-4o-mini",
  },
  // Anthropic
  "claude-3.5": {
    provider: "anthropic",
    model: process.env.ANTHROPIC_MODEL_PRIMARY || "claude-3-5-sonnet-20241022",
  },
  "claude-3": {
    provider: "anthropic",
    model: process.env.ANTHROPIC_MODEL_FALLBACK || "claude-3-haiku-20240307",
  },
  // Google
  "gemini-2.5": {
    provider: "google",
    model: process.env.GOOGLE_MODEL_PRIMARY || "gemini-2.5-flash",
  },
  "gemini-2.0": {
    provider: "google",
    model: process.env.GOOGLE_MODEL_FALLBACK || "gemini-2.0-flash",
  },
  "gemini-1.5": {
    provider: "google",
    model: process.env.GOOGLE_MODEL_LEGACY || "gemini-1.5-flash",
  },
  "gemini-1.5-pro": { provider: "google", model: "gemini-1.5-pro" },
  "gemini-pro": {
    provider: "google",
    model: process.env.GOOGLE_MODEL_FALLBACK || "gemini-2.0-flash",
  },
  // Groq (Llama)
  "llama-3": {
    provider: "groq",
    model: process.env.GROQ_MODEL_PRIMARY || "llama-3.3-70b-versatile",
  },
  "llama-3-small": {
    provider: "groq",
    model: process.env.GROQ_MODEL_FALLBACK || "llama-3.1-8b-instant",
  },
  mixtral: {
    provider: "groq",
    model: process.env.GROQ_MODEL_LEGACY || "mixtral-8x7b-32768",
  },
  huggingface: {
    provider: "huggingface",
    model: process.env.HF_MODEL_PRIMARY || "mistralai/Mistral-7B-Instruct-v0.3",
  },
};

const PROVIDER_FALLBACK_KEYS = {
  openai: ["gpt-4o", "gpt-4", "gpt-3.5"],
  anthropic: ["claude-3.5", "claude-3"],
  google: ["gemini-2.5", "gemini-2.0", "gemini-1.5"],
  groq: ["llama-3", "llama-3-small", "mixtral"],
  huggingface: ["huggingface"],
};

const GLOBAL_FALLBACK_KEYS = [
  "llama-3",
  "gemini-2.0",
  "gpt-4o",
  "claude-3.5",
  "huggingface",
];

const MODEL_ALIASES = {
  "gpt-4-turbo": "gpt-4",
  "gpt-3.5-turbo": "gpt-3.5",
  "gpt-35-turbo": "gpt-3.5",
  "gpt-4o-mini": "gpt-4",
  "o1-preview": "gpt-4o",
  "o1-mini": "gpt-4o",
  "claude-3.5-sonnet": "claude-3.5",
  "claude-35-sonnet": "claude-3.5",
  "claude-3-opus": "claude-3.5",
  "claude-3-haiku": "claude-3",
  "claude-2.1": "claude-3",
  "gemini-2.0-flash": "gemini-2.0",
  "gemini-2.5-flash": "gemini-2.5",
  "gemini-1.5-flash": "gemini-1.5",
  "gemini-15-flash": "gemini-1.5",
  "gemini-15-pro": "gemini-1.5-pro",
  "llama-3.1-405b": "llama-3",
  "llama-3.1-70b": "llama-3",
  "llama-3.1-8b": "llama-3-small",
  "llama-3.3-70b": "llama-3",
  "mixtral-8x7b": "mixtral",
  "huggingface-default": "huggingface",
  huggingface: "huggingface",
  mistral: "mixtral",
  "mistral-large": "mixtral",
  "mistral-medium": "mixtral",
  "mistral-small": "mixtral",
  codestral: "mixtral",
  "deepseek-v3": "llama-3",
  "deepseek-coder": "llama-3-small",
  "qwen-2.5-72b": "llama-3",
  "qwen-2.5-coder": "llama-3-small",
  "phi-3-mini": "llama-3-small",
  "phi-3-medium": "llama-3",
  "command-r": "claude-3",
  "command-r-plus": "claude-3.5",
  "dbrx-instruct": "mixtral",
  "falcon-180b": "llama-3",
  "nous-hermes-2": "llama-3",
  "solar-10.7b": "llama-3-small",
  "gemma-2-27b": "gemini-2.0",
  "jamba-1.5": "gemini-2.0",
  "grok-2": "llama-3",
  "perplexity-sonar": "gemini-2.0",
};

const MODEL_METADATA = [
  {
    key: "gpt-4o",
    id: "GPT-4o",
    provider: "OpenAI",
    gradient: "linear-gradient(135deg,#6366f1,#8b5cf6)",
    tier: "Pro",
    aliases: ["gpt-4o-mini", "gpt-4-turbo", "gpt-3.5-turbo", "o1-preview"],
  },
  {
    key: "claude-3.5",
    id: "Claude 3.5",
    provider: "Anthropic",
    gradient: "linear-gradient(135deg,#f59e0b,#f97316)",
    tier: "Pro",
    aliases: ["claude-3.5-sonnet", "claude-3-opus", "claude-2.1"],
  },
  {
    key: "gemini-2.0",
    id: "Gemini 2.0",
    provider: "Google",
    gradient: "linear-gradient(135deg,#10b981,#06b6d4)",
    tier: "New",
    aliases: ["gemini-2.0-flash", "gemini-pro", "gemini-1.5-flash"],
  },
  {
    key: "llama-3",
    id: "Llama 3",
    provider: "Groq/Meta",
    gradient: "linear-gradient(135deg,#ec4899,#8b5cf6)",
    tier: "Free",
    aliases: ["llama-3.1-70b", "llama-3.1-8b", "mixtral-8x7b"],
  },
  {
    key: "huggingface",
    id: "HuggingFace",
    provider: "HuggingFace",
    gradient: "linear-gradient(135deg,#f59e0b,#eab308)",
    tier: "Free",
    aliases: ["huggingface-default", "hf-model"],
  },
];

function isProviderReady(provider) {
  if (provider === "openai") return !!openaiClient;
  if (provider === "anthropic") return !!anthropicClient;
  if (provider === "google") return !!googleClient;
  if (provider === "groq") return !!groqClient;
  if (provider === "huggingface") return !!huggingFaceApiKey;
  return false;
}

function normalizeModelName(displayName) {
  return String(displayName || "")
    .trim()
    .toLowerCase()
    .replace(/[ _]+/g, "-")
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[^a-z0-9.-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function getRouteByKey(key) {
  const route = MODEL_ROUTES[key];
  if (!route) return null;
  if (!isProviderReady(route.provider)) return null;
  return { key, provider: route.provider, model: route.model };
}

function getProviderHints(normalizedName) {
  const hints = [];
  if (
    normalizedName.includes("gpt") ||
    normalizedName.includes("openai") ||
    normalizedName.startsWith("o1")
  ) {
    hints.push(...PROVIDER_FALLBACK_KEYS.openai);
  }
  if (
    normalizedName.includes("claude") ||
    normalizedName.includes("anthropic")
  ) {
    hints.push(...PROVIDER_FALLBACK_KEYS.anthropic);
  }
  if (
    normalizedName.includes("gemini") ||
    normalizedName.includes("google") ||
    normalizedName.includes("gemma")
  ) {
    hints.push(...PROVIDER_FALLBACK_KEYS.google);
  }
  if (
    normalizedName.includes("llama") ||
    normalizedName.includes("groq") ||
    normalizedName.includes("mistral") ||
    normalizedName.includes("mixtral")
  ) {
    hints.push(...PROVIDER_FALLBACK_KEYS.groq);
  }
  if (
    normalizedName.includes("huggingface") ||
    normalizedName.startsWith("hf")
  ) {
    hints.push(...PROVIDER_FALLBACK_KEYS.huggingface);
  }
  return hints;
}

function resolveModel(displayName) {
  const normalizedName = normalizeModelName(displayName);
  const rawName = String(displayName || "").trim();
  const candidateKeys = [];

  if (normalizedName) {
    candidateKeys.push(normalizedName);
    if (MODEL_ALIASES[normalizedName]) {
      candidateKeys.push(MODEL_ALIASES[normalizedName]);
    }
    candidateKeys.push(...getProviderHints(normalizedName));

    for (const key of Object.keys(MODEL_ROUTES)) {
      if (normalizedName.includes(key) || key.includes(normalizedName)) {
        candidateKeys.push(key);
      }
    }
  }
  if (rawName.includes("/") && huggingFaceApiKey) {
    candidateKeys.push("huggingface");
  }

  candidateKeys.push(...GLOBAL_FALLBACK_KEYS);

  const tried = new Set();
  for (const key of candidateKeys) {
    if (!key || tried.has(key)) continue;
    tried.add(key);
    const route = getRouteByKey(key);
    if (route) return route;
  }

  return null;
}

function getFallbackRoute(primaryRoute) {
  if (!primaryRoute) return resolveModel("");

  const fallbackKeys = [
    ...(PROVIDER_FALLBACK_KEYS[primaryRoute.provider] || []),
    ...GLOBAL_FALLBACK_KEYS,
  ];
  const tried = new Set([primaryRoute.key]);

  for (const key of fallbackKeys) {
    if (!key || tried.has(key)) continue;
    tried.add(key);
    const route = getRouteByKey(key);
    if (route) return route;
  }

  return null;
}

function isModelRetiredError(err) {
  if (!err) return false;
  if (err.status === 404) return true;
  const msg = String(err.message || "").toLowerCase();
  return (
    msg.includes("unknown model") ||
    msg.includes("invalid model") ||
    msg.includes("model not found") ||
    msg.includes("does not exist") ||
    msg.includes("is not supported") ||
    msg.includes("is unavailable") ||
    msg.includes("not available") ||
    msg.includes("no longer available") ||
    msg.includes("has been deprecated") ||
    msg.includes("retired")
  );
}

function getAllModelsMetadata() {
  return MODEL_METADATA.map((m) => {
    const route = MODEL_ROUTES[m.key];
    return {
      id: m.id,
      key: m.key,
      provider: m.provider,
      gradient: m.gradient,
      tier: m.tier,
      aliases: m.aliases,
      available: route ? isProviderReady(route.provider) : false,
    };
  });
}

// ── Health Check ──────────────────────────────────────────────────────────────

function buildHuggingFacePrompt(
  systemMsg,
  historyMessages = [],
  latestMessage = "",
) {
  const lines = [];
  if (systemMsg) lines.push(`System: ${systemMsg}`);

  for (const msg of historyMessages) {
    if (!msg || !msg.content) continue;
    const role = msg.role === "assistant" ? "Assistant" : "User";
    lines.push(`${role}: ${msg.content}`);
  }

  if (latestMessage) lines.push(`User: ${latestMessage}`);
  lines.push("Assistant:");
  return lines.join("\n");
}

async function getHuggingFaceCompletion({
  model,
  systemMsg,
  historyMessages = [],
  latestMessage = "",
  maxNewTokens = 1024,
  temperature = 0.7,
}) {
  if (!huggingFaceApiKey) {
    throw new Error(
      "HuggingFace API key is missing. Set HUGGINGFACE_API_KEY or HF_API_KEY.",
    );
  }

  const prompt = buildHuggingFacePrompt(
    systemMsg,
    historyMessages,
    latestMessage,
  );
  const endpoint = `https://api-inference.huggingface.co/models/${encodeURIComponent(model)}`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${huggingFaceApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      inputs: prompt,
      parameters: {
        max_new_tokens: maxNewTokens,
        temperature,
        return_full_text: false,
      },
      options: {
        wait_for_model: true,
        use_cache: false,
      },
    }),
  });

  const raw = await response.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = null;
  }

  if (!response.ok) {
    const detail =
      (data && (data.error || data.message)) ||
      raw ||
      `HuggingFace request failed with status ${response.status}`;
    const err = new Error(String(detail));
    err.status = response.status;
    throw err;
  }

  if (Array.isArray(data) && data[0]?.generated_text) {
    return String(data[0].generated_text).trim();
  }
  if (data?.generated_text) {
    return String(data.generated_text).trim();
  }
  if (Array.isArray(data) && data[0]?.summary_text) {
    return String(data[0].summary_text).trim();
  }
  if (data?.error) {
    throw new Error(String(data.error));
  }

  return String(raw || "").trim();
}
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    version: "1.2.0",
    providers: {
      openai: !!openaiClient,
      anthropic: !!anthropicClient,
      google: !!googleClient,
      groq: !!groqClient,
      huggingface: !!huggingFaceApiKey,
    },
    models: getAllModelsMetadata(),
    sessionCount: sessions.size,
    usageUsers: usageStore.size,
    webchatBots: webchatConfigs.size,
  });
});

// ── Configuration Endpoints ───────────────────────────────────────────────────

app.get("/api/config/firebase", (req, res) => {
  // Return only env-backed public web config
  const firebaseConfig = {
    apiKey: process.env.FIREBASE_API_KEY,
    authDomain: process.env.FIREBASE_AUTH_DOMAIN,
    projectId: process.env.FIREBASE_PROJECT_ID,
    storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
    messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
    appId: process.env.FIREBASE_APP_ID,
    measurementId: process.env.FIREBASE_MEASUREMENT_ID,
    firestoreDatabaseId: FIRESTORE_DATABASE_ID,
  };

  const missing = Object.entries(firebaseConfig)
    .filter(([, value]) => !value)
    .map(([key]) => key);

  if (missing.length) {
    return res.status(503).json({
      error: "Firebase config is missing on server",
      missing,
    });
  }

  res.json(firebaseConfig);
});

// ── Models Endpoint ───────────────────────────────────────────────────────────

app.get("/api/models", (req, res) => {
  const models = getAllModelsMetadata();
  res.json({
    models,
    availableModels: models.filter((m) => m.available),
  });
});

// ── Session Endpoints ─────────────────────────────────────────────────────────

app.post("/api/sessions", (req, res) => {
  const sessionId = uuidv4();
  getSession(sessionId);
  res.json({ sessionId });
});

app.get("/api/sessions/:id", (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session) return res.status(404).json({ error: "Session not found" });
  res.json(session);
});

app.delete("/api/sessions/:id", (req, res) => {
  sessions.delete(req.params.id);
  res.json({ success: true });
});

// ── Main Chat Endpoint (SSE Streaming) ───────────────────────────────────────

app.post("/api/chat", chatLimiter, async (req, res) => {
  const {
    message,
    model: modelName,
    sessionId,
    systemPrompt,
    userId,
    botId,
    channel,
  } = req.body;

  const usageUserId =
    userId || req.get("x-user-id") || req.get("x-sharp-user-id") || "anonymous";
  const usageBotId = botId || req.get("x-bot-id") || "direct-chat";
  const usageChannel = channel || req.get("x-channel") || "app";

  if (!message || typeof message !== "string" || !message.trim()) {
    return res.status(400).json({ error: "Message is required." });
  }

  // Resolve model → provider
  const route = resolveModel(modelName);
  if (!route) {
    return res.status(503).json({
      error:
        "No AI provider available. Please add an API key in root .env and restart.",
    });
  }

  // Get/create session
  const sid = sessionId || uuidv4();
  const session = getSession(sid);

  // Append user message to history
  session.messages.push({ role: "user", content: message });
  session.model = modelName || route.key || route.model;

  // ── Set up SSE headers ──────────────────────────────────────────────────────
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("Access-Control-Allow-Origin", "*");

  // Send session ID so frontend can track it
  res.write(`event: session\ndata: ${JSON.stringify({ sessionId: sid })}\n\n`);

  let fullResponse = "";
  let streamedAnyTokens = false;
  let activeRoute = route;

  const sendChunk = (text) => {
    fullResponse += text;
    streamedAnyTokens = true;
    res.write(`event: chunk\ndata: ${JSON.stringify({ text })}\n\n`);
  };

  const sendDone = (currentRoute) => {
    // Save AI response to session history
    session.messages.push({ role: "assistant", content: fullResponse });
    recordUsage({
      userId: usageUserId,
      botId: usageBotId,
      channel: usageChannel,
      model: currentRoute.key || currentRoute.model,
      inputText: message,
      outputText: fullResponse,
      sessionId: sid,
    });
    res.write(
      `event: done\ndata: ${JSON.stringify({
        sessionId: sid,
        model: currentRoute.model,
        provider: currentRoute.provider,
        requestedModel: modelName || null,
        resolvedModelKey: currentRoute.key,
      })}\n\n`,
    );
    res.end();
  };

  const sendError = (msg) => {
    res.write(`event: error\ndata: ${JSON.stringify({ error: msg })}\n\n`);
    res.end();
  };

  // System message
  const systemMsg =
    systemPrompt ||
    `You are SharpClaw, a powerful and helpful AI assistant. Today's date is ${new Date().toDateString()}. Be concise, accurate, and professional. Use markdown formatting where appropriate.`;

  // Build message history for context (last 20 messages)
  const historyMessages = session.messages.slice(-20);

  const runStreamWithRoute = async (currentRoute) => {
    switch (currentRoute.provider) {
      // OpenAI
      case "openai": {
        const stream = await openaiClient.chat.completions.create({
          model: currentRoute.model,
          messages: [
            { role: "system", content: systemMsg },
            ...historyMessages,
          ],
          stream: true,
          max_tokens: 2048,
          temperature: 0.7,
        });
        for await (const chunk of stream) {
          const text = chunk.choices[0]?.delta?.content || "";
          if (text) sendChunk(text);
        }
        sendDone(currentRoute);
        return;
      }

      // Anthropic
      case "anthropic": {
        const anthropicMessages = historyMessages.map((m) => ({
          role: m.role === "assistant" ? "assistant" : "user",
          content: m.content,
        }));
        const stream = anthropicClient.messages.stream({
          model: currentRoute.model,
          max_tokens: 2048,
          system: systemMsg,
          messages: anthropicMessages,
        });
        for await (const event of stream) {
          if (
            event.type === "content_block_delta" &&
            event.delta?.type === "text_delta"
          ) {
            sendChunk(event.delta.text);
          }
        }
        sendDone(currentRoute);
        return;
      }

      // Google Gemini
      case "google": {
        const genModel = googleClient.getGenerativeModel({
          model: currentRoute.model,
          systemInstruction: systemMsg
            ? { parts: [{ text: systemMsg }] }
            : undefined,
        });

        const geminiHistory = [];
        const msgs = historyMessages.slice(0, -1);
        for (const m of msgs) {
          geminiHistory.push({
            role: m.role === "assistant" ? "model" : "user",
            parts: [{ text: m.content }],
          });
        }

        const chat = genModel.startChat({
          history: geminiHistory,
          generationConfig: { maxOutputTokens: 2048, temperature: 0.7 },
        });

        const result = await chat.sendMessageStream(message);
        let hasTokens = false;
        for await (const chunk of result.stream) {
          try {
            const text = chunk.text();
            if (text) {
              sendChunk(text);
              hasTokens = true;
            }
          } catch (e) {
            console.warn(
              "[Gemini Stream] Parsing error or safety block:",
              e.message,
            );
            if (e.message.includes("SAFETY")) {
              sendError("Blocked by safety filters.");
              return;
            }
          }
        }
        if (!hasTokens) {
          try {
            const response = await result.response;
            const text = response.text();
            if (text) {
              sendChunk(text);
              sendDone(currentRoute);
            } else {
              sendError("Gemini returned an empty response.");
            }
          } catch (e) {
            sendError(`Gemini error: ${e.message}`);
          }
          return;
        }
        sendDone(currentRoute);
        return;
      }

      // Groq (Llama / Mixtral)
      case "groq": {
        const stream = await groqClient.chat.completions.create({
          model: currentRoute.model,
          messages: [
            { role: "system", content: systemMsg },
            ...historyMessages,
          ],
          stream: true,
          max_tokens: 2048,
          temperature: 0.7,
        });
        for await (const chunk of stream) {
          const text = chunk.choices[0]?.delta?.content || "";
          if (text) sendChunk(text);
        }
        sendDone(currentRoute);
        return;
      }

      // HuggingFace (non-streamed)
      case "huggingface": {
        const text = await getHuggingFaceCompletion({
          model: currentRoute.model,
          systemMsg,
          historyMessages: historyMessages.slice(0, -1),
          latestMessage: message,
          maxNewTokens: 1024,
          temperature: 0.7,
        });
        if (text) sendChunk(text);
        sendDone(currentRoute);
        return;
      }

      default:
        sendError("Unknown provider.");
    }
  };

  try {
    await runStreamWithRoute(activeRoute);
  } catch (err) {
    if (!streamedAnyTokens && isModelRetiredError(err)) {
      const fallbackRoute = getFallbackRoute(activeRoute);
      if (fallbackRoute) {
        console.warn(
          `[Model Fallback] ${activeRoute.key || activeRoute.model} -> ${fallbackRoute.key || fallbackRoute.model}`,
        );
        activeRoute = fallbackRoute;
        try {
          await runStreamWithRoute(activeRoute);
          return;
        } catch (fallbackErr) {
          err = fallbackErr;
        }
      }
    }

    console.error(`[${activeRoute.provider}] Error:`, err.message);

    if (err.status === 401 || err.code === "invalid_api_key") {
      sendError(
        "Invalid API key. Please check your .env file and restart the server.",
      );
    } else if (
      err.status === 429 ||
      err.message?.includes("429") ||
      err.message?.includes("quota")
    ) {
      sendError(
        `${activeRoute.provider.toUpperCase()} Rate Limit: You have reached the limit for this API key. Please wait or upgrade your plan.`,
      );
    } else if (err.status === 402) {
      sendError(
        `${activeRoute.provider.toUpperCase()} Billing Error: Insufficient credits on this API key.`,
      );
    } else if (err.message?.includes("SAFETY")) {
      sendError("The response was blocked by content safety filters.");
    } else {
      sendError(`${activeRoute.provider.toUpperCase()} error: ${err.message}`);
    }
  }
});

// â”€â”€ Universal QR Generator â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
app.get("/api/qr", async (req, res) => {
  const { data } = req.query;
  if (!data)
    return res.status(400).json({ error: "Data query parameter is required" });
  try {
    const qrcode = require("qrcode");
    const qr = await qrcode.toDataURL(data, { margin: 2, scale: 8 });
    res.json({ qr });
  } catch (err) {
    res.status(500).json({ error: "Failed to generate QR code" });
  }
});

// ── WhatsApp Endpoints ───────────────────────────────────────────────────────

app.get("/api/whatsapp/status", (req, res) => {
  res.json(WhatsApp.getWAStatus());
});

app.get("/api/whatsapp/groups", async (req, res) => {
  try {
    const waStatus = WhatsApp.getWAStatus();
    if (waStatus.status !== "connected") {
      return res.json({
        connected: false,
        status: waStatus.status,
        count: 0,
        groups: [],
      });
    }
    const groups = await WhatsApp.listWhatsAppGroups();
    res.json({
      connected: true,
      status: waStatus.status,
      count: groups.length,
      groups,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to list groups" });
  }
});

app.get("/api/whatsapp/qr", async (req, res) => {
  const qr = await WhatsApp.getQrDataURL();
  if (qr) res.json({ qr });
  else res.status(404).json({ error: "QR not available" });
});

app.post("/api/whatsapp/pair", async (req, res) => {
  const { number } = req.body;
  if (!number) return res.status(400).json({ error: "Phone number required" });

  try {
    const result = await WhatsApp.requestPairingCode(number);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/whatsapp/connect", async (req, res) => {
  const { botId } = req.body;

  // Initialize WA with a callback that uses the specified bot
  WhatsApp.initWhatsApp(async (message, sender) => {
    const bot = botId ? getBotById(botId) : null;
    const runtimeModel = bot?.model || "Llama 3";
    const runtimePrompt = bot
      ? buildRuntimeBotPrompt(bot)
      : "You are SharpClaw on WhatsApp.";
    const sessionKey = `wa-${bot?.id || "global"}-${sender}`;
    const session = getSession(sessionKey);
    const inputText = String(message || "").trim();
    session.messages.push({ role: "user", content: inputText });
    const response = await getAIResponse(
      inputText,
      runtimeModel,
      session.messages.slice(0, -1),
      runtimePrompt,
    );
    session.messages.push({ role: "assistant", content: response });

    if (bot) {
      bot.messageCount = (bot.messageCount || 0) + 1;
      bot.updatedAt = Date.now();
      botsStore.set(bot.id, bot);
      syncWebchatConfig(bot);
    }

    recordUsage({
      userId: bot?.ownerUserId || "anonymous",
      botId: bot?.id || botId || "whatsapp",
      channel: "whatsapp",
      model: runtimeModel,
      inputText,
      outputText: response,
      sessionId: sessionKey,
    });

    return response;
  });

  res.json({ success: true, message: "WhatsApp initialization started" });
});

app.post("/api/whatsapp/disconnect", async (req, res) => {
  const success = await WhatsApp.logoutWhatsApp();
  res.json({ success });
});

/**
 * Reusable AI Completion Helper (Non-SSE)
 */
async function getAIResponse(
  message,
  modelName,
  history = [],
  systemPrompt = "",
) {
  let route = resolveModel(modelName);
  if (!route) return "AI provider not available.";

  const systemMsg = systemPrompt || "You are SharpClaw assistant.";
  const historyMsgs = history.slice(-10);

  const completeWithRoute = async (currentRoute) => {
    if (currentRoute.provider === "openai") {
      const completion = await openaiClient.chat.completions.create({
        model: currentRoute.model,
        messages: [
          { role: "system", content: systemMsg },
          ...historyMsgs,
          { role: "user", content: message },
        ],
      });
      return completion.choices[0].message.content;
    }

    if (currentRoute.provider === "anthropic") {
      const response = await anthropicClient.messages.create({
        model: currentRoute.model,
        system: systemMsg,
        max_tokens: 2048,
        messages: [
          ...historyMsgs.map((m) => ({
            role: m.role === "assistant" ? "assistant" : "user",
            content: m.content,
          })),
          { role: "user", content: message },
        ],
      });

      const textParts = (response.content || [])
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .filter(Boolean);
      return textParts.join("\n");
    }

    if (currentRoute.provider === "google") {
      const genModel = googleClient.getGenerativeModel({
        model: currentRoute.model,
        systemInstruction: { parts: [{ text: systemMsg }] },
      });
      const chat = genModel.startChat({
        history: historyMsgs.map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
      });
      const result = await chat.sendMessage(message);
      return result.response.text();
    }

    if (currentRoute.provider === "groq") {
      const completion = await groqClient.chat.completions.create({
        model: currentRoute.model,
        messages: [
          { role: "system", content: systemMsg },
          ...historyMsgs,
          { role: "user", content: message },
        ],
      });
      return completion.choices[0].message.content;
    }

    if (currentRoute.provider === "huggingface") {
      return await getHuggingFaceCompletion({
        model: currentRoute.model,
        systemMsg,
        historyMessages: historyMsgs,
        latestMessage: message,
        maxNewTokens: 1024,
        temperature: 0.7,
      });
    }

    return "Unsupported provider.";
  };

  try {
    return await completeWithRoute(route);
  } catch (e) {
    if (isModelRetiredError(e)) {
      const fallbackRoute = getFallbackRoute(route);
      if (fallbackRoute) {
        try {
          console.warn(
            `[AI Helper Fallback] ${route.key || route.model} -> ${fallbackRoute.key || fallbackRoute.model}`,
          );
          route = fallbackRoute;
          return await completeWithRoute(route);
        } catch (fallbackErr) {
          e = fallbackErr;
        }
      }
    }

    console.error("[AI Helper Error]", e.message);
    return `Error: ${e.message}`;
  }
}

// ── Wallet Verification ───────────────────────────────────────────────────────

app.post("/api/wallet/verify", async (req, res) => {
  try {
    const { publicKey, signature, message: signedMessage } = req.body;

    if (!publicKey || !signature || !signedMessage) {
      return res
        .status(400)
        .json({ error: "publicKey, signature, and message are required." });
    }

    // Lazy-load Solana deps
    const bs58 = require("bs58");
    const nacl = require("tweetnacl");

    const pubKeyBytes = bs58.decode(publicKey);
    const sigBytes = new Uint8Array(Buffer.from(signature, "base64"));
    const msgBytes = new TextEncoder().encode(signedMessage);
    const verified = nacl.sign.detached.verify(msgBytes, sigBytes, pubKeyBytes);

    if (!verified) {
      return res.status(401).json({ error: "Signature verification failed." });
    }

    res.json({
      verified: true,
      publicKey,
      shortAddress: `${publicKey.slice(0, 4)}...${publicKey.slice(-4)}`,
    });
  } catch (err) {
    console.error("[Wallet Verify]", err.message);
    res.status(500).json({ error: `Verification error: ${err.message}` });
  }
});

// ── Image Generation ──────────────────────────────────────────────────────────

app.post("/api/image", async (req, res) => {
  const { prompt, size = "1024x1024" } = req.body;

  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    return res.status(400).json({ error: "Prompt is required." });
  }

  const safePrompt = prompt.trim().slice(0, 1000);

  // Try OpenAI DALL-E 3 first
  if (openaiClient) {
    try {
      const response = await openaiClient.images.generate({
        model: "dall-e-3",
        prompt: safePrompt,
        n: 1,
        size: "1024x1024",
        quality: "standard",
      });
      const imgUrl = response.data[0]?.url;
      if (imgUrl) {
        return res.json({
          url: imgUrl,
          provider: "openai",
          prompt: safePrompt,
        });
      }
    } catch (err) {
      console.warn("[Image/OpenAI]", err.message);
    }
  }

  // Fallback: Pollinations.ai (free, no key needed)
  const encoded = encodeURIComponent(safePrompt);
  const seed = Math.floor(Math.random() * 9999999);
  const url = `https://image.pollinations.ai/prompt/${encoded}?width=768&height=512&seed=${seed}&nologo=true&model=flux`;
  res.json({ url, provider: "pollinations", prompt: safePrompt });
});

// ══════════════════════════════════════════════════════════════════════════════
// BOT MANAGEMENT API
// ══════════════════════════════════════════════════════════════════════════════

// In-memory bot store (keyed by botId per sessionId/user)
const botsStore = new Map(); // botId → botObject

function normalizeBotModelLabel(raw) {
  const input = String(raw || "").trim();
  const norm = normalizeModelName(input);

  if (!norm) return "Llama 3";
  if (
    norm.includes("gemini-1.5") ||
    norm === "gemini-pro" ||
    norm === "gemini-15-pro" ||
    norm === "gemini-15-flash"
  ) {
    return "Gemini 2.0";
  }
  if (norm.includes("gemini-2.5")) return "Gemini 2.5";
  if (norm.includes("gemini-2.0")) return "Gemini 2.0";
  if (norm.includes("gpt")) return "GPT-4o";
  if (norm.includes("claude")) return "Claude 3.5";
  if (
    norm.includes("llama") ||
    norm.includes("mixtral") ||
    norm.includes("mistral")
  ) {
    return "Llama 3";
  }
  if (
    norm.includes("huggingface") ||
    norm.startsWith("hf") ||
    input.includes("/")
  ) {
    return "HuggingFace";
  }

  return input;
}

function sanitizeBotSystemPrompt(
  prompt,
  name,
  category,
  description = "",
  templateName = "",
) {
  return normalizeBotSystemPrompt(prompt, {
    name,
    category,
    description,
    templateName,
  }).slice(0, 4000);
}

function normalizeBotKnowledge(bot = {}) {
  return {
    kbFiles: Array.isArray(bot.kbFiles)
      ? bot.kbFiles.map((item) => String(item || "").trim()).filter(Boolean)
      : [],
    kbUrls: Array.isArray(bot.kbUrls)
      ? bot.kbUrls.map((item) => String(item || "").trim()).filter(Boolean)
      : [],
    kbQA: Array.isArray(bot.kbQA)
      ? bot.kbQA
          .filter((item) => item && typeof item === "object")
          .map((item) => ({
            q: String(item.q || "").trim(),
            a: String(item.a || "").trim(),
          }))
          .filter((item) => item.q && item.a)
      : [],
  };
}

function buildRuntimeBotPrompt(bot = {}) {
  const scopedPrompt = sanitizeBotSystemPrompt(
    bot.systemPrompt,
    bot.name,
    bot.cat,
    bot.desc || "",
    bot.templateName || "",
  );
  return appendBotKnowledgeContext(scopedPrompt, normalizeBotKnowledge(bot));
}

function toPersistedWebchatConfig(bot) {
  const knowledge = normalizeBotKnowledge(bot);
  return {
    id: String(bot.id || "").trim(),
    name: String(bot.name || "Bot")
      .trim()
      .slice(0, 80),
    desc: String(bot.desc || "")
      .trim()
      .slice(0, 300),
    cat: String(bot.cat || "support")
      .trim()
      .slice(0, 40),
    model: normalizeBotModelLabel(bot.model || "Llama 3"),
    systemPrompt: sanitizeBotSystemPrompt(
      bot.systemPrompt,
      bot.name || "Bot",
      bot.cat || "support",
      bot.desc || "",
      bot.templateName || "",
    ),
    templateName: String(bot.templateName || "")
      .trim()
      .slice(0, 80),
    kbFiles: knowledge.kbFiles,
    kbUrls: knowledge.kbUrls,
    kbQA: knowledge.kbQA,
    scopePolicyVersion: STRICT_BOT_SCOPE_POLICY_VERSION,
    ownerUserId: normalizeUsageId(bot.ownerUserId, "anonymous"),
    channels: {
      webchat: {
        connected: true,
        connectedAt: Number(bot.channels?.webchat?.connectedAt) || Date.now(),
      },
    },
    messageCount: Number(bot.messageCount) || 0,
    createdAt: Number(bot.createdAt) || Date.now(),
    updatedAt: Date.now(),
  };
}

function syncWebchatConfig(bot) {
  if (!bot || !bot.id) return;
  const hasWebchat = !!bot.channels?.webchat?.connected;
  if (!hasWebchat) return;
  webchatConfigs.set(bot.id, toPersistedWebchatConfig(bot));
  scheduleWebchatPersist();
}

function hydrateWebchatConfigsIntoBotStore() {
  for (const cfg of webchatConfigs.values()) {
    const id = String(cfg.id || "").trim();
    if (!id || botsStore.has(id)) continue;
    botsStore.set(id, {
      id,
      name: String(cfg.name || "Bot")
        .trim()
        .slice(0, 80),
      emoji: "🤖",
      desc: String(cfg.desc || "")
        .trim()
        .slice(0, 300),
      cat: String(cfg.cat || "support")
        .trim()
        .slice(0, 40),
      model: normalizeBotModelLabel(cfg.model || "Llama 3"),
      systemPrompt: sanitizeBotSystemPrompt(
        cfg.systemPrompt,
        cfg.name || "Bot",
        cfg.cat || "support",
        cfg.desc || "",
        cfg.templateName || "",
      ),
      templateName: String(cfg.templateName || "")
        .trim()
        .slice(0, 80),
      kbFiles: Array.isArray(cfg.kbFiles) ? cfg.kbFiles : [],
      kbUrls: Array.isArray(cfg.kbUrls) ? cfg.kbUrls : [],
      kbQA: Array.isArray(cfg.kbQA) ? cfg.kbQA : [],
      scopePolicyVersion: STRICT_BOT_SCOPE_POLICY_VERSION,
      creativity: 50,
      responseLen: "medium",
      channels: {
        webchat: {
          connected: true,
          connectedAt: Number(cfg.channels?.webchat?.connectedAt) || Date.now(),
        },
      },
      active: true,
      ownerUserId: normalizeUsageId(cfg.ownerUserId, "anonymous"),
      messageCount: Number(cfg.messageCount) || 0,
      createdAt: Number(cfg.createdAt) || Date.now(),
      updatedAt: Number(cfg.updatedAt) || Date.now(),
    });
  }
}

function getBotById(botId) {
  const id = String(botId || "").trim();
  if (!id) return null;
  return botsStore.get(id) || null;
}

function getBotOrFail(req, res) {
  const bot = getBotById(req.params.id);
  if (!bot) {
    res.status(404).json({ error: "Bot not found" });
    return null;
  }
  return bot;
}

function upsertBotForChannelConnect(botId, payload = {}) {
  const {
    name,
    model,
    systemPrompt,
    userId,
    desc,
    cat,
    templateName,
    kbFiles,
    kbUrls,
    kbQA,
  } = payload;
  const id = String(botId || "").trim();
  if (!id) return null;
  const knowledge = normalizeBotKnowledge({ kbFiles, kbUrls, kbQA });

  let bot = botsStore.get(id);
  if (!bot) {
    bot = {
      id,
      name: (name && String(name).trim().slice(0, 80)) || "Bot",
      desc: String(desc || "")
        .trim()
        .slice(0, 300),
      cat:
        String(cat || "support")
          .trim()
          .slice(0, 40) || "support",
      model: normalizeBotModelLabel(model || "Llama 3"),
      systemPrompt: sanitizeBotSystemPrompt(
        systemPrompt,
        name || "Bot",
        cat || "support",
        desc || "",
        templateName || "",
      ),
      channels: {},
      messageCount: 0,
      active: true,
      ownerUserId: normalizeUsageId(userId, "anonymous"),
      templateName: String(templateName || "")
        .trim()
        .slice(0, 80),
      kbFiles: knowledge.kbFiles,
      kbUrls: knowledge.kbUrls,
      kbQA: knowledge.kbQA,
      scopePolicyVersion: STRICT_BOT_SCOPE_POLICY_VERSION,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    botsStore.set(bot.id, bot);
  }

  if (name && String(name).trim()) {
    bot.name = String(name).trim().slice(0, 80);
  }
  if (model && String(model).trim()) {
    bot.model = normalizeBotModelLabel(model);
  }
  if (desc !== undefined) {
    bot.desc = String(desc || "")
      .trim()
      .slice(0, 300);
  }
  if (cat !== undefined) {
    bot.cat =
      String(cat || "")
        .trim()
        .slice(0, 40) || "support";
  }
  if (userId) {
    bot.ownerUserId = normalizeUsageId(userId, "anonymous");
  }
  if (templateName !== undefined) {
    bot.templateName = String(templateName || "")
      .trim()
      .slice(0, 80);
  }
  if (kbFiles !== undefined || kbUrls !== undefined || kbQA !== undefined) {
    bot.kbFiles = knowledge.kbFiles;
    bot.kbUrls = knowledge.kbUrls;
    bot.kbQA = knowledge.kbQA;
  }
  if (systemPrompt !== undefined) {
    bot.systemPrompt = sanitizeBotSystemPrompt(
      systemPrompt,
      bot.name,
      bot.cat || "support",
      bot.desc || "",
      bot.templateName || "",
    );
  }
  bot.scopePolicyVersion = STRICT_BOT_SCOPE_POLICY_VERSION;

  return bot;
}

function parseListInput(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") return raw.split(/[,\n]/g);
  return [];
}

function normalizeTelegramChatIds(raw) {
  return parseListInput(raw)
    .map((item) => String(item || "").trim())
    .filter(Boolean);
}

function normalizeWhatsAppGroupIds(raw) {
  return parseListInput(raw)
    .map((item) => String(item || "").trim())
    .filter(Boolean)
    .map((id) => (id.includes("@") ? id : `${id}@g.us`));
}

function normalizeWhatsAppAllowedChatIds(raw) {
  return [
    ...new Set(
      parseListInput(raw)
        .map((item) => String(item || "").trim())
        .filter(Boolean),
    ),
  ];
}

channelService = createChannelConnectorService({
  firestoreDb,
  getBotById,
  upsertBotForChannelConnect,
  persistBot(bot) {
    if (!bot || !bot.id) return bot;
    bot.updatedAt = Date.now();
    botsStore.set(bot.id, bot);
    syncWebchatConfig(bot);
    return bot;
  },
  getSession,
  getAIResponse,
  recordUsage,
  normalizeUsageId,
});

const appPersistenceReady = Promise.all([
  webchatPersistenceReady,
  typeof channelService?.ready === "function"
    ? channelService.ready()
    : Promise.resolve(),
]).then(() => {
  hydrateWebchatConfigsIntoBotStore();
});

function getRequestContext(req) {
  return {
    protocol: req.protocol,
    host: req.get("host"),
  };
}

app.use(async (req, res, next) => {
  if (!req.path.startsWith("/api/")) return next();
  try {
    await appPersistenceReady;
    next();
  } catch (err) {
    next(err);
  }
});

function inferImageMimeType(filePath = "") {
  const ext = path.extname(String(filePath || "").toLowerCase());
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "image/jpeg";
}

function downloadBufferFromUrl(url, depth = 0) {
  return new Promise((resolve, reject) => {
    if (!url || typeof url !== "string") {
      return reject(new Error("Invalid URL"));
    }
    if (depth > 5) {
      return reject(new Error("Too many redirects while fetching media"));
    }

    const req = https.get(url, (response) => {
      if (
        response.statusCode >= 300 &&
        response.statusCode < 400 &&
        response.headers.location
      ) {
        const redirectUrl = new URL(response.headers.location, url).toString();
        response.resume();
        downloadBufferFromUrl(redirectUrl, depth + 1)
          .then(resolve)
          .catch(reject);
        return;
      }

      if (response.statusCode !== 200) {
        response.resume();
        return reject(
          new Error(
            `Unexpected status while downloading media: ${response.statusCode}`,
          ),
        );
      }

      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve(Buffer.concat(chunks)));
    });

    req.on("error", reject);
    req.setTimeout(20000, () => {
      req.destroy(new Error("Media download timed out"));
    });
  });
}

async function resolveTelegramPhotoPayload(telegramHandler, botId, fileId) {
  if (!fileId) {
    return {
      imageBuffer: null,
      imageBase64: "",
      imageMimeType: "",
      imageFileName: "",
    };
  }

  const fileUrl = await telegramHandler.getTelegramFileLink(botId, fileId);
  const imageBuffer = await downloadBufferFromUrl(fileUrl);
  const pathname = new URL(fileUrl).pathname || "";
  const imageFileName = path.basename(pathname) || "telegram-photo.jpg";
  const imageMimeType = inferImageMimeType(pathname);

  return {
    imageBuffer,
    imageBase64: imageBuffer.toString("base64"),
    imageMimeType,
    imageFileName,
  };
}

const exchangeBalanceReporters = new Map();
const EXCHANGE_REPORTER_TICK_MS = 30 * 1000;
const DEFAULT_REPORT_TIME = "17:30";
const DEFAULT_REPORT_TIMEZONE = "Asia/Kolkata";

function normalizeDailyScheduleTime(raw) {
  const value = String(raw || "").trim();
  if (!value) return DEFAULT_REPORT_TIME;
  const match = value.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!match) return DEFAULT_REPORT_TIME;
  const hour = match[1].padStart(2, "0");
  return `${hour}:${match[2]}`;
}

function normalizeTimeZone(raw) {
  const value = String(raw || "").trim();
  if (!value) return DEFAULT_REPORT_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date());
    return value;
  } catch {
    return DEFAULT_REPORT_TIMEZONE;
  }
}

function getTimeZoneParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const pieces = formatter.formatToParts(date);
  const partMap = {};
  for (const part of pieces) {
    if (part.type !== "literal") {
      partMap[part.type] = part.value;
    }
  }
  return {
    year: Number(partMap.year || 0),
    month: Number(partMap.month || 0),
    day: Number(partMap.day || 0),
    hour: Number(partMap.hour || 0),
    minute: Number(partMap.minute || 0),
    second: Number(partMap.second || 0),
  };
}

function getDateKeyInTimeZone(date, timeZone) {
  const parts = getTimeZoneParts(date, timeZone);
  const y = String(parts.year || "").padStart(4, "0");
  const m = String(parts.month || "").padStart(2, "0");
  const d = String(parts.day || "").padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getHourMinuteInTimeZone(date, timeZone) {
  const parts = getTimeZoneParts(date, timeZone);
  return `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
}

function toNumeric(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function formatBalanceValue(value) {
  const num = toNumeric(value);
  if (Math.abs(num) >= 1000) {
    return num.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }
  if (Math.abs(num) >= 1) {
    return num.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 6,
    });
  }
  return num.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 8,
  });
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 20000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  if (typeof timeout.unref === "function") timeout.unref();

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    const bodyText = await response.text();
    let parsed;
    try {
      parsed = bodyText ? JSON.parse(bodyText) : {};
    } catch {
      parsed = { raw: bodyText };
    }
    return { response, data: parsed };
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeBalanceRows(rows = []) {
  const merged = new Map();
  for (const item of rows) {
    const asset = String(item.asset || item.currency || item.id || "")
      .trim()
      .toUpperCase();
    if (!asset) continue;
    const prev = merged.get(asset) || { asset, available: 0, frozen: 0 };
    prev.available += toNumeric(item.available);
    prev.frozen += toNumeric(item.frozen);
    merged.set(asset, prev);
  }
  return [...merged.values()]
    .map((item) => ({
      ...item,
      total: item.available + item.frozen,
    }))
    .filter((item) => Math.abs(item.total) > 0)
    .sort((a, b) => b.total - a.total || a.asset.localeCompare(b.asset));
}

async function fetchBitMartBalances(apiKey) {
  const safeKey = String(apiKey || "").trim();
  if (!safeKey) {
    throw new Error("BitMart API key is required");
  }

  const { response, data } = await fetchJsonWithTimeout(
    "https://api-cloud.bitmart.com/account/v1/wallet",
    {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        "X-BM-KEY": safeKey,
      },
    },
  );

  if (!response.ok) {
    throw new Error(`BitMart HTTP ${response.status}`);
  }

  const code = Number(data?.code);
  if (code !== 1000) {
    throw new Error(
      `BitMart API error ${data?.code || "unknown"}: ${data?.message || "request failed"}`,
    );
  }

  const walletRows = Array.isArray(data?.data?.wallet) ? data.data.wallet : [];
  const normalizedRows = walletRows.map((row) => ({
    asset: String(row?.id || "")
      .trim()
      .toUpperCase(),
    available: toNumeric(row?.available),
    frozen: toNumeric(row?.frozen),
  }));
  return normalizeBalanceRows(normalizedRows);
}

function signCoinstorePayload(apiSecret, payload, expiresMs) {
  const windowKey = Math.floor(Number(expiresMs) / 30000).toString();
  const temporaryKey = nodeCrypto
    .createHmac("sha256", String(apiSecret || ""))
    .update(windowKey)
    .digest("hex");
  return nodeCrypto
    .createHmac("sha256", temporaryKey)
    .update(payload)
    .digest("hex");
}

async function fetchCoinstoreBalances(apiKey, apiSecret) {
  const safeKey = String(apiKey || "").trim();
  const safeSecret = String(apiSecret || "").trim();
  if (!safeKey || !safeSecret) {
    throw new Error("Coinstore API key and secret are required");
  }

  const payload = "{}";
  const expiresMs = Date.now();
  const signature = signCoinstorePayload(safeSecret, payload, expiresMs);

  const { response, data } = await fetchJsonWithTimeout(
    "https://api.coinstore.com/api/spot/accountList",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CS-APIKEY": safeKey,
        "X-CS-EXPIRES": String(expiresMs),
        "X-CS-SIGN": signature,
      },
      body: payload,
    },
  );

  if (!response.ok) {
    throw new Error(`Coinstore HTTP ${response.status}`);
  }

  if (String(data?.code) !== "0") {
    throw new Error(
      `Coinstore API error ${data?.code || "unknown"}: ${data?.msg || "request failed"}`,
    );
  }

  const sourceRows = Array.isArray(data?.data) ? data.data : [];
  const normalizedRows = sourceRows.map((row) => {
    const kind = String(row?.typeName || row?.type || "")
      .trim()
      .toLowerCase();
    const balanceValue = toNumeric(row?.balance);
    const isFrozen = kind.includes("frozen") || kind.includes("lock");
    return {
      asset: String(row?.currency || "")
        .trim()
        .toUpperCase(),
      available: isFrozen ? 0 : balanceValue,
      frozen: isFrozen ? balanceValue : 0,
    };
  });

  return normalizeBalanceRows(normalizedRows);
}

function formatExchangeSection(title, balances = [], errorMessage = "") {
  const lines = [`${title}:`];
  if (errorMessage) {
    lines.push(`- Error: ${errorMessage}`);
    return lines.join("\n");
  }
  if (!balances.length) {
    lines.push("- No non-zero balances");
    return lines.join("\n");
  }

  const topRows = balances.slice(0, 25);
  for (const row of topRows) {
    lines.push(
      `- ${row.asset}: available ${formatBalanceValue(row.available)}, frozen ${formatBalanceValue(row.frozen)}, total ${formatBalanceValue(row.total)}`,
    );
  }
  if (balances.length > topRows.length) {
    lines.push(`- ...and ${balances.length - topRows.length} more assets`);
  }
  return lines.join("\n");
}

function buildCryptoBalanceReportMessage({
  scheduleTime,
  timeZone,
  generatedAt,
  bitmartBalances,
  bitmartError,
  coinstoreBalances,
  coinstoreError,
}) {
  const reportTimeText = new Intl.DateTimeFormat("en-US", {
    timeZone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(generatedAt);

  const parts = [
    "Daily Exchange Balance Report",
    `Generated: ${reportTimeText} (${timeZone})`,
    `Schedule: ${scheduleTime} ${timeZone}`,
    "",
    formatExchangeSection("BitMart", bitmartBalances, bitmartError),
    "",
    formatExchangeSection("Coinstore", coinstoreBalances, coinstoreError),
  ];
  return parts.join("\n");
}

async function runCryptoBalanceReport(botId, trigger = "manual") {
  const bot = getBotById(botId);
  const reporter = exchangeBalanceReporters.get(botId);
  if (!bot || !reporter || !reporter.enabled) {
    throw new Error("Crypto balance reporter is not configured for this bot");
  }

  const bitmartPromise = reporter.bitmartApiKey
    ? fetchBitMartBalances(reporter.bitmartApiKey)
    : Promise.reject(new Error("BitMart credentials are not configured"));
  const coinstorePromise =
    reporter.coinstoreApiKey && reporter.coinstoreApiSecret
      ? fetchCoinstoreBalances(
          reporter.coinstoreApiKey,
          reporter.coinstoreApiSecret,
        )
      : Promise.reject(new Error("Coinstore credentials are not configured"));

  const [bitmartResult, coinstoreResult] = await Promise.allSettled([
    bitmartPromise,
    coinstorePromise,
  ]);

  const bitmartBalances =
    bitmartResult.status === "fulfilled" ? bitmartResult.value : [];
  const coinstoreBalances =
    coinstoreResult.status === "fulfilled" ? coinstoreResult.value : [];
  const bitmartError =
    bitmartResult.status === "rejected" ? bitmartResult.reason.message : "";
  const coinstoreError =
    coinstoreResult.status === "rejected" ? coinstoreResult.reason.message : "";

  const reportText = buildCryptoBalanceReportMessage({
    scheduleTime: reporter.scheduleTime,
    timeZone: reporter.timeZone,
    generatedAt: new Date(),
    bitmartBalances,
    bitmartError,
    coinstoreBalances,
    coinstoreError,
  });

  const telegramHandler = require("./telegram-handler");
  await telegramHandler.sendTelegramPost(botId, {
    chatId: reporter.telegramChatId,
    text: reportText,
  });

  bot.messageCount = (bot.messageCount || 0) + 1;
  bot.updatedAt = Date.now();
  botsStore.set(bot.id, bot);
  syncWebchatConfig(bot);

  recordUsage({
    userId: bot.ownerUserId || "anonymous",
    botId: bot.id,
    channel: "crypto-balance-reporter",
    model: "balances",
    inputText: `trigger:${trigger}`,
    outputText: reportText,
    sessionId: `crypto-balance-${bot.id}`,
  });

  return {
    bitmart: {
      success: bitmartResult.status === "fulfilled",
      count: bitmartBalances.length,
      error: bitmartError || null,
    },
    coinstore: {
      success: coinstoreResult.status === "fulfilled",
      count: coinstoreBalances.length,
      error: coinstoreError || null,
    },
  };
}

function stopCryptoBalanceReporter(botId) {
  exchangeBalanceReporters.delete(String(botId || "").trim());
}

function reporterHasAnyExchange(reporter) {
  if (!reporter || typeof reporter !== "object") return false;
  const hasBitmart = Boolean(String(reporter.bitmartApiKey || "").trim());
  const hasCoinstore =
    Boolean(String(reporter.coinstoreApiKey || "").trim()) &&
    Boolean(String(reporter.coinstoreApiSecret || "").trim());
  return hasBitmart || hasCoinstore;
}

function reporterIsReady(reporter) {
  if (!reporter || typeof reporter !== "object") return false;
  return (
    Boolean(String(reporter.telegramChatId || "").trim()) &&
    reporterHasAnyExchange(reporter)
  );
}

function normalizeReporterField(config, key, fallback = "") {
  if (Object.prototype.hasOwnProperty.call(config || {}, key)) {
    return String(config[key] || "").trim();
  }
  return String(fallback || "").trim();
}

function syncReporterChannelState(bot, reporter) {
  if (!bot || !reporter) return;
  bot.channels = bot.channels || {};
  bot.channels.cryptoBalanceReporter = {
    ...(bot.channels.cryptoBalanceReporter || {}),
    connected: true,
    exchangeNames: ["BitMart", "Coinstore"],
    scheduleTime: reporter.scheduleTime,
    timeZone: reporter.timeZone,
    telegramChatId: reporter.telegramChatId,
    hasBitmart: Boolean(reporter.bitmartApiKey),
    hasCoinstore:
      Boolean(reporter.coinstoreApiKey) && Boolean(reporter.coinstoreApiSecret),
    setupComplete: reporter.enabled,
    connectedAt:
      Number(bot.channels?.cryptoBalanceReporter?.connectedAt) || Date.now(),
    updatedAt: Date.now(),
  };
}

function formatReporterStatusText(reporter) {
  const ready = reporterIsReady(reporter);
  const missing = [];
  if (!String(reporter.telegramChatId || "").trim()) missing.push("chat id");
  if (!reporterHasAnyExchange(reporter))
    missing.push("exchange API credentials");
  const missingText = missing.length ? missing.join(" + ") : "none";

  return [
    "Reporter status:",
    `- Ready: ${ready ? "Yes" : "No"}`,
    `- Telegram chat id: ${reporter.telegramChatId || "(not set)"}`,
    `- Schedule: ${reporter.scheduleTime} ${reporter.timeZone}`,
    `- BitMart key: ${reporter.bitmartApiKey ? "set" : "not set"}`,
    `- Coinstore key/secret: ${
      reporter.coinstoreApiKey && reporter.coinstoreApiSecret
        ? "set"
        : "not set"
    }`,
    `- Missing: ${missingText}`,
    "",
    "Commands:",
    "- /reporter status",
    "- /reporter chat <chatId>",
    "- /reporter schedule <HH:mm> <TimeZone>",
    "- /reporter bitmart <apiKey>",
    "- /reporter coinstore <apiKey> <apiSecret>",
    "- /run",
  ].join("\n");
}

function upsertCryptoBalanceReporter(bot, config) {
  const existing = exchangeBalanceReporters.get(bot.id) || {};
  const normalized = {
    botId: bot.id,
    enabled: false,
    scheduleTime: normalizeDailyScheduleTime(
      normalizeReporterField(config, "scheduleTime", existing.scheduleTime),
    ),
    timeZone: normalizeTimeZone(
      normalizeReporterField(config, "timeZone", existing.timeZone),
    ),
    telegramChatId: normalizeReporterField(
      config,
      "telegramChatId",
      existing.telegramChatId,
    ),
    bitmartApiKey: normalizeReporterField(
      config,
      "bitmartApiKey",
      existing.bitmartApiKey,
    ),
    coinstoreApiKey: normalizeReporterField(
      config,
      "coinstoreApiKey",
      existing.coinstoreApiKey,
    ),
    coinstoreApiSecret: normalizeReporterField(
      config,
      "coinstoreApiSecret",
      existing.coinstoreApiSecret,
    ),
    lastRunDateKey: String(existing.lastRunDateKey || ""),
    running: Boolean(existing.running),
  };
  normalized.enabled = reporterIsReady(normalized);
  exchangeBalanceReporters.set(bot.id, normalized);
  return normalized;
}

async function tickCryptoBalanceReporters() {
  const now = new Date();
  for (const reporter of exchangeBalanceReporters.values()) {
    if (!reporter.enabled || reporter.running) continue;
    if (!getBotById(reporter.botId)) {
      stopCryptoBalanceReporter(reporter.botId);
      continue;
    }

    const localHm = getHourMinuteInTimeZone(now, reporter.timeZone);
    if (localHm !== reporter.scheduleTime) continue;

    const dateKey = getDateKeyInTimeZone(now, reporter.timeZone);
    if (reporter.lastRunDateKey === dateKey) continue;

    reporter.lastRunDateKey = dateKey;
    reporter.running = true;
    runCryptoBalanceReport(reporter.botId, "schedule")
      .catch((err) =>
        console.error(
          `[CryptoBalance/${reporter.botId}] Scheduled report failed:`,
          err.message,
        ),
      )
      .finally(() => {
        reporter.running = false;
      });
  }
}

const cryptoReporterTickTimer = setInterval(
  tickCryptoBalanceReporters,
  EXCHANGE_REPORTER_TICK_MS,
);
if (typeof cryptoReporterTickTimer.unref === "function") {
  cryptoReporterTickTimer.unref();
}

// GET /api/bots — list all bots
app.get("/api/bots", (req, res) => {
  const bots = [...botsStore.values()].sort(
    (a, b) => b.updatedAt - a.updatedAt,
  );
  res.json({ bots, count: bots.length });
});

// POST /api/bots — create a bot
app.post("/api/bots", (req, res) => {
  const {
    name,
    emoji,
    desc,
    cat,
    model,
    systemPrompt,
    creativity,
    responseLen,
    userId,
    templateId,
    templateName,
    kbFiles,
    kbUrls,
    kbQA,
  } = req.body;
  if (!name || !name.trim())
    return res.status(400).json({ error: "name is required" });
  const knowledge = normalizeBotKnowledge({ kbFiles, kbUrls, kbQA });

  const bot = {
    id: crypto.randomUUID(),
    name: name.trim().slice(0, 80),
    emoji: emoji || "🤖",
    desc: (desc || "").slice(0, 300),
    cat: cat || "other",
    model: normalizeBotModelLabel(model || "Llama 3"),
    systemPrompt: sanitizeBotSystemPrompt(
      systemPrompt,
      name,
      cat,
      desc,
      templateName,
    ),
    creativity: Math.min(100, Math.max(0, parseInt(creativity) || 50)),
    responseLen: ["short", "medium", "long"].includes(responseLen)
      ? responseLen
      : "medium",
    channels: {},
    active: true,
    ownerUserId: normalizeUsageId(userId, "anonymous"),
    templateId: String(templateId || "")
      .trim()
      .slice(0, 120),
    templateName: String(templateName || "")
      .trim()
      .slice(0, 80),
    kbFiles: knowledge.kbFiles,
    kbUrls: knowledge.kbUrls,
    kbQA: knowledge.kbQA,
    scopePolicyVersion: STRICT_BOT_SCOPE_POLICY_VERSION,
    messageCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  botsStore.set(bot.id, bot);
  console.log(`[Bot] Created: ${bot.name} (${bot.id})`);
  res.status(201).json(bot);
});

// GET /api/bots/:id — get single bot
app.get("/api/bots/:id", (req, res) => {
  const bot = getBotOrFail(req, res);
  if (bot) res.json(bot);
});

// PUT /api/bots/:id — update bot
app.put("/api/bots/:id", (req, res) => {
  const bot = getBotOrFail(req, res);
  if (!bot) return;
  if (req.body.name !== undefined) {
    bot.name =
      String(req.body.name || "")
        .trim()
        .slice(0, 80) || bot.name;
  }
  if (req.body.emoji !== undefined) {
    bot.emoji = String(req.body.emoji || "").slice(0, 10) || "🤖";
  }
  if (req.body.desc !== undefined) {
    bot.desc = String(req.body.desc || "").slice(0, 300);
  }
  if (req.body.cat !== undefined) {
    bot.cat =
      String(req.body.cat || "")
        .trim()
        .slice(0, 40) || "other";
  }
  if (req.body.model !== undefined) {
    bot.model = normalizeBotModelLabel(req.body.model);
  }
  if (req.body.systemPrompt !== undefined) {
    bot.systemPrompt = sanitizeBotSystemPrompt(
      req.body.systemPrompt,
      bot.name,
      bot.cat,
      bot.desc || "",
      bot.templateName || "",
    );
  }
  if (req.body.templateId !== undefined) {
    bot.templateId = String(req.body.templateId || "")
      .trim()
      .slice(0, 120);
  }
  if (req.body.templateName !== undefined) {
    bot.templateName = String(req.body.templateName || "")
      .trim()
      .slice(0, 80);
  }
  if (
    req.body.kbFiles !== undefined ||
    req.body.kbUrls !== undefined ||
    req.body.kbQA !== undefined
  ) {
    const knowledge = normalizeBotKnowledge(req.body);
    bot.kbFiles = knowledge.kbFiles;
    bot.kbUrls = knowledge.kbUrls;
    bot.kbQA = knowledge.kbQA;
  }
  if (req.body.creativity !== undefined) {
    bot.creativity = Math.min(
      100,
      Math.max(0, parseInt(req.body.creativity) || 50),
    );
  }
  if (req.body.responseLen !== undefined) {
    bot.responseLen = ["short", "medium", "long"].includes(req.body.responseLen)
      ? req.body.responseLen
      : "medium";
  }
  if (req.body.active !== undefined) {
    bot.active =
      typeof req.body.active === "boolean"
        ? req.body.active
        : String(req.body.active).toLowerCase() === "true";
  }
  if (req.body.userId !== undefined) {
    bot.ownerUserId = normalizeUsageId(req.body.userId, bot.ownerUserId);
  }
  bot.scopePolicyVersion = STRICT_BOT_SCOPE_POLICY_VERSION;
  bot.updatedAt = Date.now();
  botsStore.set(bot.id, bot);
  syncWebchatConfig(bot);
  res.json(bot);
});

// DELETE /api/bots/:id — delete bot
app.delete("/api/bots/:id", (req, res) => {
  if (!botsStore.has(req.params.id))
    return res.status(404).json({ error: "Bot not found" });
  stopCryptoBalanceReporter(req.params.id);
  botsStore.delete(req.params.id);
  if (webchatConfigs.delete(req.params.id)) {
    if (useFirestoreForChannelData()) {
      pendingWebchatFirestoreWrites.delete(req.params.id);
      pendingWebchatFirestoreDeletes.add(req.params.id);
    }
    scheduleWebchatPersist();
  }
  res.json({ deleted: true, id: req.params.id });
});

// GET /api/bots/:id/telegram/chats — discovered telegram chats for this bot
app.get("/api/bots/:id/telegram/chats", (req, res) => {
  const bot = getBotOrFail(req, res);
  if (!bot) return;
  const telegramHandler = require("./telegram-handler");
  const chats =
    typeof telegramHandler.listTelegramChats === "function"
      ? telegramHandler.listTelegramChats(bot.id)
      : [];
  res.json({
    botId: bot.id,
    count: chats.length,
    chats,
  });
});

app.get("/api/bots/:id/channel-connections", async (req, res) => {
  try {
    const bot = upsertBotForChannelConnect(req.params.id, req.query || {});
    if (!bot) return res.status(400).json({ error: "Invalid bot id" });
    const channels = await channelService.listChannelStatuses(
      bot.id,
      getRequestContext(req),
    );
    res.json({
      botId: bot.id,
      channels,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to load channels" });
  }
});

app.get(
  "/api/bots/:id/channel-connections/:channel/status",
  async (req, res) => {
    try {
      const bot = upsertBotForChannelConnect(req.params.id, req.query || {});
      if (!bot) return res.status(400).json({ error: "Invalid bot id" });
      const connection = await channelService.getConnectionStatus(
        bot.id,
        req.params.channel,
        getRequestContext(req),
      );
      res.json(connection);
    } catch (err) {
      res.status(400).json({ error: err.message || "Failed to load status" });
    }
  },
);

app.post(
  "/api/bots/:id/channel-connections/:channel/connect",
  async (req, res) => {
    try {
      const payload = req.body || {};
      const bot = upsertBotForChannelConnect(req.params.id, payload);
      if (!bot) return res.status(400).json({ error: "Invalid bot id" });
      const connection = await channelService.connect(
        bot.id,
        req.params.channel,
        payload,
        getRequestContext(req),
      );
      res.json({
        success: true,
        botId: bot.id,
        connection,
      });
    } catch (err) {
      res
        .status(400)
        .json({ error: err.message || "Failed to connect channel" });
    }
  },
);

app.post(
  "/api/bots/:id/channel-connections/:channel/disconnect",
  async (req, res) => {
    try {
      const connection = await channelService.disconnect(
        req.params.id,
        req.params.channel,
        req.body || {},
        getRequestContext(req),
      );
      res.json({
        success: true,
        botId: req.params.id,
        connection,
      });
    } catch (err) {
      res
        .status(400)
        .json({ error: err.message || "Failed to disconnect channel" });
    }
  },
);

app.get("/api/bots/:id/channel-connections/:channel/qr", async (req, res) => {
  try {
    const botId = String(req.params.id || "").trim();
    const channel = String(req.params.channel || "")
      .trim()
      .toLowerCase();
    if (!botId) return res.status(400).json({ error: "Invalid bot id" });

    if (channel === "whatsapp") {
      const qr = await WhatsApp.getQrDataURL(botId);
      if (!qr) {
        const status = WhatsApp.getWAStatus(botId);
        return res.json({
          qr: null,
          pending: true,
          status: status.status,
        });
      }
      return res.json({ qr });
    }

    const status = await channelService.getConnectionStatus(
      botId,
      channel,
      getRequestContext(req),
    );
    const shareUrl = String(
      status?.metadata?.shareUrl || status?.metadata?.botUrl || "",
    ).trim();
    if (!shareUrl) {
      return res.status(404).json({ error: "QR not available" });
    }

    const qrcode = require("qrcode");
    const qr = await qrcode.toDataURL(shareUrl, { margin: 2, scale: 8 });
    res.json({ qr });
  } catch (err) {
    res.status(400).json({ error: err.message || "Failed to generate QR" });
  }
});

app.post(
  "/api/bots/:id/channel-connections/whatsapp/pair",
  async (req, res) => {
    const botId = String(req.params.id || "").trim();
    const number = String(req.body?.number || "").trim();
    if (!botId) return res.status(400).json({ error: "Invalid bot id" });
    if (!number) {
      return res.status(400).json({ error: "Phone number required" });
    }

    try {
      const result = await WhatsApp.requestPairingCode(botId, number);
      if (result?.error) {
        return res.status(500).json({ error: result.error });
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
);

app.get(
  "/api/bots/:id/channel-connections/whatsapp/groups",
  async (req, res) => {
    const botId = String(req.params.id || "").trim();
    if (!botId) return res.status(400).json({ error: "Invalid bot id" });

    try {
      const status = WhatsApp.getWAStatus(botId);
      if (status.status !== "connected") {
        return res.json({
          connected: false,
          status: status.status,
          count: 0,
          groups: [],
        });
      }

      const groups = await WhatsApp.listWhatsAppGroups(botId);
      res.json({
        connected: true,
        status: status.status,
        count: groups.length,
        groups,
      });
    } catch (err) {
      res
        .status(500)
        .json({ error: err.message || "Failed to load WhatsApp groups" });
    }
  },
);

app.put(
  "/api/bots/:id/channel-connections/whatsapp/reply-scope",
  async (req, res) => {
    const botId = String(req.params.id || "").trim();
    if (!botId) return res.status(400).json({ error: "Invalid bot id" });

    try {
      const allowedChatIds = normalizeWhatsAppAllowedChatIds(
        req.body?.allowedChatIds,
      );
      const replyScope =
        String(req.body?.replyScope || "")
          .trim()
          .toLowerCase() === "allowed_chats"
          ? "allowed_chats"
          : allowedChatIds.length
            ? "allowed_chats"
            : "direct_only";

      const connection = await channelService.updateConnectionMetadata(
        botId,
        "whatsapp",
        {
          replyScope,
          allowedChatIds,
        },
        getRequestContext(req),
      );

      res.json({
        success: true,
        botId,
        connection,
      });
    } catch (err) {
      res.status(400).json({
        error: err.message || "Failed to update WhatsApp reply scope",
      });
    }
  },
);

app.post(
  "/api/bots/:id/channel-connections/:channel/webhook",
  async (req, res) => {
    try {
      const result = await channelService.receiveWebhook(
        req.params.channel,
        req.params.id,
        req.body || {},
        getRequestContext(req),
      );
      res.json({ success: true, result });
    } catch (err) {
      res.status(400).json({ error: err.message || "Webhook handling failed" });
    }
  },
);

app.get("/api/inbox", (req, res) => {
  const botId = String(req.query.botId || "").trim();
  const conversations = channelService.listInbox(botId);
  res.json({
    botId: botId || null,
    count: conversations.length,
    conversations,
  });
});

app.get("/api/inbox/:conversationId", (req, res) => {
  const conversation = channelService.getConversation(
    req.params.conversationId,
  );
  if (!conversation) {
    return res.status(404).json({ error: "Conversation not found" });
  }
  res.json(conversation);
});

app.post("/api/inbox/:conversationId/read", (req, res) => {
  const conversation = channelService.markConversationRead(
    req.params.conversationId,
  );
  if (!conversation) {
    return res.status(404).json({ error: "Conversation not found" });
  }
  res.json(conversation);
});

app.post("/api/inbox/:conversationId/reply", async (req, res) => {
  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "text is required" });
  try {
    const conversation = await channelService.sendInboxReply(
      req.params.conversationId,
      text,
    );
    res.json({
      success: true,
      conversation,
    });
  } catch (err) {
    res.status(400).json({ error: err.message || "Reply failed" });
  }
});

// POST /api/bots/:id/channels/telegram — connect Telegram
app.post("/api/bots/:id/channels/telegram", async (req, res) => {
  const payload = req.body || {};
  const { token } = payload;
  const bot = upsertBotForChannelConnect(req.params.id, payload);
  if (!bot) return res.status(400).json({ error: "Invalid bot id" });

  if (!token || !token.match(/^\d+:.{20,}$/)) {
    return res.status(400).json({ error: "Invalid Telegram bot token format" });
  }

  // Deploy to telegram
  const telegramHandler = require("./telegram-handler");
  const result = await telegramHandler.startTelegramBot(
    bot.id,
    token,
    async (text, senderId) => {
      const session = getSession(`${bot.id}-${senderId}`);
      session.messages.push({ role: "user", content: text });
      const telegramPrompt = `${buildRuntimeBotPrompt(bot)}

Channel Context: Telegram chat.
- Keep responses concise and mobile-friendly.
- Use short bullets when listing steps.
- Prefer practical next actions over generic capability descriptions.
- Follow the bot's role and domain strictly; do not switch to a generic AI assistant persona.
- Do not use Markdown/HTML syntax markers like **bold**, _italic_, # headings, or code fences.
- Avoid long essays unless the user explicitly asks for detail.`;
      const response = await getAIResponse(
        text,
        bot.model,
        session.messages.slice(0, -1),
        telegramPrompt,
      );
      session.messages.push({ role: "assistant", content: response });
      bot.messageCount = (bot.messageCount || 0) + 1;
      botsStore.set(bot.id, bot);
      recordUsage({
        userId: bot.ownerUserId || "anonymous",
        botId: bot.id,
        channel: "telegram",
        model: bot.model,
        inputText: text,
        outputText: response,
        sessionId: `${bot.id}-${senderId}`,
      });
      syncWebchatConfig(bot);
      return response;
    },
  );

  if (!result || !result.success) {
    return res
      .status(500)
      .json({ error: "Failed to deploy Telegram bot. Check your token." });
  }

  const botUrl = `https://t.me/${result.username}?start=connect`;
  bot.channels.telegram = {
    connected: true,
    token,
    botUrl,
    connectedAt: Date.now(),
  };
  bot.updatedAt = Date.now();
  botsStore.set(bot.id, bot);
  syncWebchatConfig(bot);
  console.log(`[Bot/${bot.id}] Telegram connected: ${botUrl}`);
  res.json({ connected: true, channel: "telegram", botUrl });
});

// POST /api/bots/:id/channels/social-relay — receive post from Telegram and relay to Telegram + WhatsApp groups
app.post("/api/bots/:id/channels/social-relay", async (req, res) => {
  const payload = req.body || {};
  const { token, sourceChatIds, telegramTargetChatIds, whatsappGroupIds } =
    payload;
  const bot = upsertBotForChannelConnect(req.params.id, payload);
  if (!bot) return res.status(400).json({ error: "Invalid bot id" });

  if (!token || !token.match(/^\d+:.{20,}$/)) {
    return res.status(400).json({ error: "Invalid Telegram bot token format" });
  }

  const sourceIds = normalizeTelegramChatIds(sourceChatIds);
  if (!sourceIds.length) {
    return res.status(400).json({
      error:
        "sourceChatIds is required (Telegram chat IDs allowed to publish).",
    });
  }

  const telegramTargets = normalizeTelegramChatIds(telegramTargetChatIds);
  const whatsappTargets = normalizeWhatsAppGroupIds(whatsappGroupIds);
  if (!telegramTargets.length && !whatsappTargets.length) {
    return res.status(400).json({
      error:
        "At least one target list is required: telegramTargetChatIds or whatsappGroupIds.",
    });
  }

  const telegramHandler = require("./telegram-handler");
  const result = await telegramHandler.startTelegramRelayBot(
    bot.id,
    token,
    async (incoming) => {
      const postText = String(incoming?.text || incoming?.caption || "").trim();
      const hasPhoto = Boolean(incoming?.photoFileId);
      if (!postText && !hasPhoto) {
        return "Send post text and/or one image to publish.";
      }

      let mediaPayload = {
        imageBuffer: null,
        imageBase64: "",
        imageMimeType: "",
        imageFileName: "",
      };

      if (hasPhoto) {
        try {
          mediaPayload = await resolveTelegramPhotoPayload(
            telegramHandler,
            bot.id,
            incoming.photoFileId,
          );
        } catch (err) {
          return `Could not download photo from Telegram: ${err.message}`;
        }
      }

      const relayConfig = bot.channels?.socialRelay || {};
      const activeTelegramTargets = normalizeTelegramChatIds(
        relayConfig.telegramTargetChatIds || telegramTargets,
      );
      const activeWhatsAppTargets = normalizeWhatsAppGroupIds(
        relayConfig.whatsappGroupIds || whatsappTargets,
      );

      const telegramPostResult = activeTelegramTargets.length
        ? await telegramHandler.broadcastTelegramPost(bot.id, {
            chatIds: activeTelegramTargets,
            text: postText,
            imageBuffer: mediaPayload.imageBuffer,
            imageMimeType: mediaPayload.imageMimeType,
            imageFileName: mediaPayload.imageFileName,
          })
        : {
            attempted: 0,
            delivered: 0,
            success: true,
            results: [],
          };

      const whatsappPostResult = activeWhatsAppTargets.length
        ? await WhatsApp.sendWhatsAppGroupPost({
            groupIds: activeWhatsAppTargets,
            text: postText,
            imageBase64: mediaPayload.imageBase64,
            imageMimeType: mediaPayload.imageMimeType,
            imageFileName: mediaPayload.imageFileName,
          })
        : {
            attempted: 0,
            delivered: 0,
            success: true,
            results: [],
          };

      bot.messageCount = (bot.messageCount || 0) + 1;
      bot.updatedAt = Date.now();
      botsStore.set(bot.id, bot);

      const deliverySummary = `Telegram ${telegramPostResult.delivered}/${telegramPostResult.attempted}, WhatsApp ${whatsappPostResult.delivered}/${whatsappPostResult.attempted}`;
      recordUsage({
        userId: bot.ownerUserId || "anonymous",
        botId: bot.id,
        channel: "social-relay",
        model: "social-relay",
        inputText: postText || "[image-only post]",
        outputText: deliverySummary,
        sessionId: `relay-${bot.id}-${incoming.chatId}`,
      });
      syncWebchatConfig(bot);

      return `Posted successfully. ${deliverySummary}`;
    },
    {
      allowedSourceChatIds: sourceIds,
    },
  );

  if (!result || !result.success) {
    return res.status(500).json({
      error:
        "Failed to deploy Telegram relay bot. Check token and bot permissions.",
    });
  }

  const botUrl = `https://t.me/${result.username}?start=relay`;
  bot.channels.telegram = {
    connected: true,
    token,
    botUrl,
    connectedAt: Date.now(),
  };
  bot.channels.socialRelay = {
    connected: true,
    mode: "social-relay",
    sourceChatIds: sourceIds,
    telegramTargetChatIds: telegramTargets,
    whatsappGroupIds: whatsappTargets,
    connectedAt: Date.now(),
  };
  bot.updatedAt = Date.now();
  botsStore.set(bot.id, bot);
  syncWebchatConfig(bot);

  res.json({
    connected: true,
    channel: "social-relay",
    botUrl,
    sourceChatIds: sourceIds,
    telegramTargetChatIds: telegramTargets,
    whatsappGroupIds: whatsappTargets,
  });
});

// POST /api/bots/:id/channels/crypto-balance-reporter — send BitMart/Coinstore balances daily to Telegram
app.post("/api/bots/:id/channels/crypto-balance-reporter", async (req, res) => {
  const payload = req.body || {};
  const setupMode =
    payload.setupMode === true ||
    String(payload.mode || "")
      .trim()
      .toLowerCase() === "setup";
  const token = String(payload.token || "").trim();
  const telegramChatId = String(
    payload.telegramChatId || payload.chatId || "",
  ).trim();
  const bitmartApiKey = String(
    payload.bitmartApiKey || payload.bitmart?.apiKey || "",
  ).trim();
  const coinstoreApiKey = String(
    payload.coinstoreApiKey || payload.coinstore?.apiKey || "",
  ).trim();
  const coinstoreApiSecret = String(
    payload.coinstoreApiSecret || payload.coinstore?.apiSecret || "",
  ).trim();
  const scheduleTime = normalizeDailyScheduleTime(payload.scheduleTime);
  const timeZone = normalizeTimeZone(payload.timeZone);

  if (!token || !token.match(/^\d+:.{20,}$/)) {
    return res.status(400).json({ error: "Invalid Telegram bot token format" });
  }
  if (!setupMode && !telegramChatId) {
    return res.status(400).json({ error: "telegramChatId is required" });
  }
  if (
    !setupMode &&
    !bitmartApiKey &&
    !(coinstoreApiKey && coinstoreApiSecret)
  ) {
    return res.status(400).json({
      error:
        "Provide at least one exchange credential set: bitmartApiKey OR coinstoreApiKey + coinstoreApiSecret",
    });
  }
  if (
    (coinstoreApiKey && !coinstoreApiSecret) ||
    (!coinstoreApiKey && coinstoreApiSecret)
  ) {
    return res.status(400).json({
      error: "Coinstore requires both coinstoreApiKey and coinstoreApiSecret",
    });
  }

  const bot = upsertBotForChannelConnect(req.params.id, payload);
  if (!bot) return res.status(400).json({ error: "Invalid bot id" });

  const telegramHandler = require("./telegram-handler");
  const result = await telegramHandler.startTelegramBot(
    bot.id,
    token,
    async (incomingText, senderId) => {
      const rawText = String(incomingText || "").trim();
      const text = rawText.toLowerCase();
      const senderChatId = String(senderId || "").replace(/^tg-/, "");
      const applyReporterPatch = (patch) => {
        const updatedReporter = upsertCryptoBalanceReporter(bot, patch || {});
        syncReporterChannelState(bot, updatedReporter);
        bot.updatedAt = Date.now();
        botsStore.set(bot.id, bot);
        syncWebchatConfig(bot);
        return updatedReporter;
      };

      if (text === "/run") {
        try {
          await runCryptoBalanceReport(bot.id, "telegram-command");
          return "Balance report sent.";
        } catch (err) {
          return `Failed to send report: ${err.message}`;
        }
      }
      if (text === "/chatid" || text === "/id") {
        const chatId = senderChatId;
        const currentReporter = exchangeBalanceReporters.get(bot.id);
        if (!String(currentReporter?.telegramChatId || "").trim()) {
          applyReporterPatch({ telegramChatId: chatId });
          return (
            `Your chat id is: ${chatId}\n` +
            "Saved this chat id for the reporter destination."
          );
        }
        return `Your chat id is: ${chatId}`;
      }

      if (text.startsWith("/reporter")) {
        const parts = rawText.split(/\s+/).filter(Boolean);
        const sub = String(parts[1] || "help").toLowerCase();
        const currentReporter =
          exchangeBalanceReporters.get(bot.id) ||
          upsertCryptoBalanceReporter(bot, {
            scheduleTime,
            timeZone,
            telegramChatId,
            bitmartApiKey,
            coinstoreApiKey,
            coinstoreApiSecret,
          });

        if (sub === "help" || sub === "status") {
          return formatReporterStatusText(currentReporter);
        }

        if (sub === "chat") {
          const nextChatId = String(parts[2] || senderChatId).trim();
          if (!nextChatId) {
            return "Usage: /reporter chat <chatId>";
          }
          const reporter = applyReporterPatch({ telegramChatId: nextChatId });
          return (
            `Reporter chat id updated to: ${nextChatId}\n` +
            formatReporterStatusText(reporter)
          );
        }

        if (sub === "schedule") {
          const scheduleArg = String(parts[2] || "").trim();
          if (!/^\d{1,2}:\d{2}$/.test(scheduleArg)) {
            return "Usage: /reporter schedule <HH:mm> <TimeZone>";
          }
          const tzArg = String(parts.slice(3).join(" ") || "").trim();
          const reporter = applyReporterPatch({
            scheduleTime: scheduleArg,
            timeZone:
              tzArg || currentReporter.timeZone || DEFAULT_REPORT_TIMEZONE,
          });
          return (
            `Reporter schedule updated to ${reporter.scheduleTime} ${reporter.timeZone}\n` +
            formatReporterStatusText(reporter)
          );
        }

        if (sub === "bitmart") {
          const key = String(parts.slice(2).join(" ") || "").trim();
          if (!key) return "Usage: /reporter bitmart <apiKey>";
          const reporter = applyReporterPatch({ bitmartApiKey: key });
          return (
            "BitMart API key updated.\n" + formatReporterStatusText(reporter)
          );
        }

        if (sub === "coinstore") {
          const key = String(parts[2] || "").trim();
          const secret = String(parts.slice(3).join(" ") || "").trim();
          if (!key || !secret) {
            return "Usage: /reporter coinstore <apiKey> <apiSecret>";
          }
          const reporter = applyReporterPatch({
            coinstoreApiKey: key,
            coinstoreApiSecret: secret,
          });
          return (
            "Coinstore API credentials updated.\n" +
            formatReporterStatusText(reporter)
          );
        }

        return "Unknown /reporter command.\n" + "Use: /reporter help";
      }

      const snapshot = exchangeBalanceReporters.get(bot.id);
      if (snapshot) return formatReporterStatusText(snapshot);
      return (
        "Crypto balance reporter setup mode is active.\n" +
        "Use /reporter help to configure it from Telegram."
      );
    },
  );

  if (!result || !result.success) {
    return res
      .status(500)
      .json({ error: "Failed to deploy Telegram bot. Check your token." });
  }

  const reporter = upsertCryptoBalanceReporter(bot, {
    scheduleTime,
    timeZone,
    telegramChatId,
    bitmartApiKey,
    coinstoreApiKey,
    coinstoreApiSecret,
  });

  const botUrl = `https://t.me/${result.username}?start=balances`;
  bot.channels.telegram = {
    connected: true,
    token,
    botUrl,
    connectedAt: Date.now(),
  };
  syncReporterChannelState(bot, reporter);
  bot.updatedAt = Date.now();
  botsStore.set(bot.id, bot);
  syncWebchatConfig(bot);

  res.json({
    connected: true,
    channel: "crypto-balance-reporter",
    botUrl,
    scheduleTime: reporter.scheduleTime,
    timeZone: reporter.timeZone,
    telegramChatId: reporter.telegramChatId,
    setupComplete: reporter.enabled,
    setupMode,
    exchanges: {
      bitmart: !!reporter.bitmartApiKey,
      coinstore: !!reporter.coinstoreApiKey && !!reporter.coinstoreApiSecret,
    },
  });
});

// GET /api/bots/:id/crypto-balance-reporter — current reporter configuration
app.get("/api/bots/:id/crypto-balance-reporter", (req, res) => {
  const bot = getBotOrFail(req, res);
  if (!bot) return;
  const reporter = exchangeBalanceReporters.get(bot.id);
  if (!reporter) {
    return res
      .status(404)
      .json({ error: "Crypto balance reporter not configured" });
  }
  res.json({
    botId: bot.id,
    enabled: reporter.enabled,
    setupComplete: reporter.enabled,
    scheduleTime: reporter.scheduleTime,
    timeZone: reporter.timeZone,
    telegramChatId: reporter.telegramChatId,
    exchanges: {
      bitmart: !!reporter.bitmartApiKey,
      coinstore: !!reporter.coinstoreApiKey && !!reporter.coinstoreApiSecret,
    },
    needs: {
      telegramChatId: !String(reporter.telegramChatId || "").trim(),
      exchangeCredentials: !reporterHasAnyExchange(reporter),
    },
    lastRunDateKey: reporter.lastRunDateKey || null,
  });
});

// POST /api/bots/:id/crypto-balance-reporter/run — trigger immediate report delivery
app.post("/api/bots/:id/crypto-balance-reporter/run", async (req, res) => {
  const bot = getBotOrFail(req, res);
  if (!bot) return;
  const reporter = exchangeBalanceReporters.get(bot.id);
  if (!reporter) {
    return res
      .status(404)
      .json({ error: "Crypto balance reporter not configured" });
  }
  if (reporter.running) {
    return res
      .status(409)
      .json({ error: "A balance report is already running" });
  }

  try {
    reporter.running = true;
    const summary = await runCryptoBalanceReport(bot.id, "manual-api");
    res.json({ success: true, summary });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    reporter.running = false;
  }
});

// POST /api/bots/:id/channels/crypto-balance-reporter/disconnect — disable scheduled reporter
app.post(
  "/api/bots/:id/channels/crypto-balance-reporter/disconnect",
  (req, res) => {
    const bot = getBotOrFail(req, res);
    if (!bot) return;
    stopCryptoBalanceReporter(bot.id);
    if (bot.channels?.cryptoBalanceReporter) {
      bot.channels.cryptoBalanceReporter.connected = false;
    }
    bot.updatedAt = Date.now();
    botsStore.set(bot.id, bot);
    syncWebchatConfig(bot);
    res.json({ disconnected: true, channel: "crypto-balance-reporter" });
  },
);

// POST /api/bots/:id/channels/discord — connect Discord webhook
app.post("/api/bots/:id/channels/discord", (req, res) => {
  const bot = getBotOrFail(req, res);
  if (!bot) return;
  const { webhookUrl, userId } = req.body;
  if (
    !webhookUrl ||
    !webhookUrl.startsWith("https://discord.com/api/webhooks/")
  ) {
    return res.status(400).json({ error: "Invalid Discord webhook URL" });
  }
  if (userId) bot.ownerUserId = normalizeUsageId(userId, bot.ownerUserId);
  bot.channels.discord = {
    connected: true,
    webhookUrl,
    connectedAt: Date.now(),
  };
  bot.updatedAt = Date.now();
  botsStore.set(bot.id, bot);
  syncWebchatConfig(bot);
  res.json({ connected: true, channel: "discord" });
});

// POST /api/bots/:id/channels/slack — connect Slack
app.post("/api/bots/:id/channels/slack", (req, res) => {
  const bot = getBotOrFail(req, res);
  if (!bot) return;
  const { token, userId } = req.body;
  if (!token) return res.status(400).json({ error: "Slack token required" });
  if (userId) bot.ownerUserId = normalizeUsageId(userId, bot.ownerUserId);
  bot.channels.slack = { connected: true, token, connectedAt: Date.now() };
  bot.updatedAt = Date.now();
  botsStore.set(bot.id, bot);
  syncWebchatConfig(bot);
  res.json({ connected: true, channel: "slack" });
});

// POST /api/bots/:id/channels/webchat - connect embeddable website widget
app.post("/api/bots/:id/channels/webchat", async (req, res) => {
  try {
    const payload = req.body || {};
    const bot = upsertBotForChannelConnect(req.params.id, payload);
    if (!bot) return res.status(400).json({ error: "Invalid bot id" });

    const connection = await channelService.connect(
      bot.id,
      "webchat",
      payload,
      getRequestContext(req),
    );

    return res.json({
      connected: connection.connected,
      channel: "webchat",
      botId: bot.id,
      embedUrl: connection.metadata?.embedUrl || "/embed.js",
    });
  } catch (err) {
    return res
      .status(400)
      .json({ error: err.message || "Failed to enable webchat" });
  }
});

// POST /api/bots/:id/webchat/message - widget runtime message endpoint
app.post("/api/bots/:id/webchat/message", async (req, res) => {
  const payload = req.body || {};
  if (!payload.message || !String(payload.message).trim()) {
    return res.status(400).json({ error: "message is required" });
  }

  try {
    const bot =
      getBotById(req.params.id) ||
      upsertBotForChannelConnect(req.params.id, payload);
    if (!bot) {
      return res.status(404).json({
        error:
          "Bot not found. Re-open Channels and regenerate your web chat once.",
      });
    }

    const result = await channelService.handleWebchatMessage(
      bot.id,
      payload,
      getRequestContext(req),
    );

    return res.json({
      reply: result.reply,
      sessionId: result.sessionId,
      botId: bot.id,
      model: bot.model,
    });
  } catch (err) {
    return res
      .status(500)
      .json({ error: err.message || "Webchat message failed" });
  }
});

// POST /api/bots/:id/message — send a test message to a bot and stream back reply
app.post("/api/bots/:id/message", async (req, res) => {
  const bot = getBotOrFail(req, res);
  if (!bot) return;
  const { message, userId } = req.body;
  if (!message) return res.status(400).json({ error: "message is required" });
  if (userId && !bot.ownerUserId) {
    bot.ownerUserId = normalizeUsageId(userId, "anonymous");
  }

  // Build messages array with the bot's system prompt
  const messages = [
    {
      role: "system",
      content: buildRuntimeBotPrompt(bot),
    },
    { role: "user", content: message },
  ];

  // Pipe through the existing chat logic (Groq/Llama 3 as default for preview)
  try {
    const reply = await groqClient.chat.completions.create({
      model: "llama3-8b-8192",
      messages,
      max_tokens:
        bot.responseLen === "short"
          ? 200
          : bot.responseLen === "long"
            ? 1200
            : 600,
      temperature: bot.creativity / 100,
    });
    bot.messageCount = (bot.messageCount || 0) + 1;
    botsStore.set(bot.id, bot);
    recordUsage({
      userId: bot.ownerUserId || "anonymous",
      botId: bot.id,
      channel: "preview",
      model: bot.model,
      inputText: message,
      outputText: reply.choices[0]?.message?.content || "",
      sessionId: `preview-${bot.id}`,
    });
    syncWebchatConfig(bot);
    res.json({ reply: reply.choices[0]?.message?.content || "" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/marketplace — get available bot templates
app.get("/api/marketplace", (req, res) => {
  const TEMPLATES = [
    {
      id: "t1",
      name: "Customer Support Bot",
      emoji: "🎧",
      category: "support",
      model: "GPT-4o",
      installs: 12840,
      price: 0,
      description: "Handles FAQs, escalates complex issues, tracks tickets.",
    },
    {
      id: "t2",
      name: "Sales Assistant",
      emoji: "💼",
      category: "sales",
      model: "Claude 3.5",
      installs: 9200,
      price: 0,
      description: "Qualifies leads, books demos, answers product questions.",
    },
    {
      id: "t3",
      name: "Code Helper",
      emoji: "💻",
      category: "developer",
      model: "GPT-4o",
      installs: 22100,
      price: 0,
      description: "Debugs code, explains concepts, writes clean functions.",
    },
    {
      id: "t4",
      name: "Language Teacher",
      emoji: "🌍",
      category: "education",
      model: "Gemini 2.0",
      installs: 7400,
      price: 0,
      description: "Teaches vocabulary, grammar, and conversation practice.",
    },
    {
      id: "t5",
      name: "Recipe Bot",
      emoji: "👨‍🍳",
      category: "entertainment",
      model: "Llama 3",
      installs: 5800,
      price: 0,
      description: "Suggests recipes based on ingredients you have.",
    },
    {
      id: "t6",
      name: "Fitness Coach",
      emoji: "💪",
      category: "health",
      model: "GPT-4o",
      installs: 8900,
      price: 0,
      description: "Creates workout plans, tracks progress, motivates.",
    },
    {
      id: "t7",
      name: "FAQ Bot",
      emoji: "❓",
      category: "support",
      model: "Llama 3",
      installs: 18000,
      price: 0,
      description: "Instantly answers common questions with your custom FAQ.",
    },
    {
      id: "t8",
      name: "News Summarizer",
      emoji: "📰",
      category: "entertainment",
      model: "Claude 3.5",
      installs: 4200,
      price: 0,
      description: "Summarizes news topics in bullet points.",
    },
    {
      id: "t9",
      name: "GitHub Issues Bot",
      emoji: "🐙",
      category: "developer",
      model: "GPT-4o",
      installs: 3100,
      price: 0,
      description: "Helps triage GitHub issues, suggests labels and solutions.",
    },
    {
      id: "t10",
      name: "Crypto Analyst",
      emoji: "📊",
      category: "finance",
      model: "Gemini 2.0",
      installs: 6700,
      price: 0,
      description: "Explains crypto concepts, analyzes market trends.",
    },
    {
      id: "social-relay-template",
      name: "Social Relay Bot",
      emoji: "📡",
      category: "sales",
      model: "Llama 3",
      installs: 2100,
      price: 0,
      description:
        "Accepts post text + image in Telegram and relays the same content to Telegram and WhatsApp groups.",
      system:
        "You are a social relay bot. Your primary job is to publish exactly what authorized users send (text and/or one image) to configured Telegram and WhatsApp groups. Do not rewrite content unless the user explicitly asks for editing.",
      refUrl: "https://core.telegram.org/bots/api",
    },
    {
      id: "exchange-balance-reporter-template",
      name: "Exchange Balance Reporter",
      emoji: "💰",
      category: "finance",
      model: "Llama 3",
      installs: 980,
      price: 0,
      description:
        "Connects BitMart and Coinstore APIs and sends your balances to Telegram every day at 5:30 PM.",
      system:
        "You are a crypto treasury reporting assistant. Keep updates concise, numeric, and suitable for daily operations reporting.",
      refUrl: "https://openapidoc.bitmart.com/",
    },
  ];
  const { category, q } = req.query;
  let results = TEMPLATES;
  if (category && category !== "all")
    results = results.filter((t) => t.category === category);
  if (q)
    results = results.filter((t) =>
      `${t.name} ${t.description || ""}`
        .toLowerCase()
        .includes(q.toLowerCase()),
    );
  res.json({ templates: results, count: results.length });
});

// ══════════════════════════════════════════════════════════════════════════════
// AUTH API
// ══════════════════════════════════════════════════════════════════════════════

const usersStore = new Map(); // userId  -> { id, name, email, passwordHash, createdAt }
const authTokens = new Map(); // token   -> userId
const adminTokens = new Map(); // token -> { createdAt }

function getUserByEmail(email) {
  for (const u of usersStore.values()) {
    if (u.email.toLowerCase() === email.toLowerCase()) return u;
  }
  return null;
}

function bearerToken(req) {
  const auth = req.headers["authorization"] || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  return null;
}

function getAdminTokenFromRequest(req) {
  const bearer = bearerToken(req);
  if (bearer) return bearer;
  const headerToken = String(req.headers["x-admin-token"] || "").trim();
  return headerToken || null;
}

function isAdminTokenActive(token) {
  if (!token || !adminTokens.has(token)) return false;
  const session = adminTokens.get(token);
  const createdAt = Number(session?.createdAt) || 0;
  if (!createdAt || Date.now() - createdAt > ADMIN_SESSION_TTL_MS) {
    adminTokens.delete(token);
    return false;
  }
  return true;
}

function requireAdmin(req, res, next) {
  const token = getAdminTokenFromRequest(req);
  if (!isAdminTokenActive(token)) {
    return res.status(401).json({ error: "Admin authentication required." });
  }
  req.adminToken = token;
  req.adminSession = adminTokens.get(token);
  return next();
}

async function verifyAdminPassword(password) {
  const input = String(password || "");
  if (!input) return false;

  if (adminConfig.passwordHash) {
    try {
      return await bcrypt.compare(input, adminConfig.passwordHash);
    } catch {
      return false;
    }
  }

  return input === DEFAULT_ADMIN_PASSWORD;
}

function isAdminAuthConfigured() {
  return Boolean(
    adminConfig.passwordHash ||
    CONFIGURED_ADMIN_PASSWORD ||
    DEFAULT_ADMIN_PASSWORD,
  );
}

function isUsingDefaultAdminPassword() {
  return (
    !adminConfig.passwordHash &&
    !CONFIGURED_ADMIN_PASSWORD &&
    ALLOW_DEFAULT_ADMIN_PASSWORD
  );
}

async function setAdminPassword(newPassword) {
  const nextHash = await bcrypt.hash(String(newPassword || ""), 10);
  adminConfig.passwordHash = nextHash;
  adminConfig.updatedAt = Date.now();
  writeJsonFile(ADMIN_CONFIG_FILE, {
    passwordHash: adminConfig.passwordHash,
    updatedAt: adminConfig.updatedAt,
  });
}

// POST /api/auth/register
app.post("/api/auth/register", async (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (!name || !name.trim())
      return res.status(400).json({ error: "Name is required." });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      return res.status(400).json({ error: "Valid email required." });
    if (!password || password.length < 6)
      return res
        .status(400)
        .json({ error: "Password must be at least 6 characters." });
    if (getUserByEmail(email))
      return res
        .status(409)
        .json({ error: "Email already registered. Please log in." });

    const passwordHash = await bcrypt.hash(password, 10);
    const user = {
      id: uuidv4(),
      name: name.trim(),
      email: email.toLowerCase().trim(),
      passwordHash,
      createdAt: Date.now(),
    };
    usersStore.set(user.id, user);

    const token = uuidv4() + "-" + uuidv4();
    authTokens.set(token, user.id);
    console.log(`[Auth] Registered: ${user.email}`);
    res.status(201).json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        createdAt: user.createdAt,
      },
    });
  } catch (err) {
    console.error("[Auth/Register]", err.message);
    res.status(500).json({ error: "Registration failed. Please try again." });
  }
});

// POST /api/auth/login
app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password)
      return res
        .status(400)
        .json({ error: "Email and password are required." });
    const user = getUserByEmail(email);
    if (!user)
      return res
        .status(401)
        .json({ error: "No account found with that email." });
    const match = await bcrypt.compare(password, user.passwordHash);
    if (!match)
      return res
        .status(401)
        .json({ error: "Incorrect password. Please try again." });

    const token = uuidv4() + "-" + uuidv4();
    authTokens.set(token, user.id);
    console.log(`[Auth] Login: ${user.email}`);
    res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        createdAt: user.createdAt,
      },
    });
  } catch (err) {
    console.error("[Auth/Login]", err.message);
    res.status(500).json({ error: "Login failed. Please try again." });
  }
});

// POST /api/auth/logout
app.post("/api/auth/logout", (req, res) => {
  const token = bearerToken(req);
  if (token) authTokens.delete(token);
  res.json({ success: true });
});

// GET /api/auth/me
app.get("/api/auth/me", (req, res) => {
  const token = bearerToken(req);
  if (!token || !authTokens.has(token))
    return res.status(401).json({ error: "Not authenticated." });
  const user = usersStore.get(authTokens.get(token));
  if (!user) return res.status(401).json({ error: "User not found." });
  res.json({
    id: user.id,
    name: user.name,
    email: user.email,
    createdAt: user.createdAt,
    bio: user.bio || "",
  });
});

// PUT /api/auth/me
app.put("/api/auth/me", (req, res) => {
  const token = bearerToken(req);
  if (!token || !authTokens.has(token))
    return res.status(401).json({ error: "Not authenticated." });
  const userId = authTokens.get(token);
  const user = usersStore.get(userId);
  if (!user) return res.status(401).json({ error: "User not found." });

  const { name, bio } = req.body;
  if (name) user.name = name.trim().slice(0, 100);
  if (bio !== undefined) user.bio = (bio || "").slice(0, 500);

  usersStore.set(userId, user);
  console.log(`[Auth] Profile Update: ${user.email}`);
  res.json({
    id: user.id,
    name: user.name,
    email: user.email,
    bio: user.bio,
    updatedAt: Date.now(),
  });
});

// POST /api/admin/login
app.post("/api/admin/login", async (req, res) => {
  try {
    if (!isAdminAuthConfigured()) {
      return res.status(503).json({
        error: "Admin authentication is not configured yet.",
      });
    }

    const password = String(req.body?.password || "");
    if (!password) {
      return res.status(400).json({ error: "Password is required." });
    }

    const ok = await verifyAdminPassword(password);
    if (!ok) {
      return res.status(401).json({ error: "Invalid admin password." });
    }

    const token = uuidv4() + "-" + uuidv4();
    const createdAt = Date.now();
    adminTokens.set(token, { createdAt });
    return res.json({
      token,
      expiresAt: createdAt + ADMIN_SESSION_TTL_MS,
      usingDefaultPassword: isUsingDefaultAdminPassword(),
    });
  } catch (err) {
    return res.status(500).json({ error: "Admin login failed." });
  }
});

// GET /api/admin/me
app.get("/api/admin/me", requireAdmin, (req, res) => {
  const session = req.adminSession || { createdAt: Date.now() };
  res.json({
    authenticated: true,
    createdAt: Number(session.createdAt) || Date.now(),
    expiresAt: Number(session.createdAt || 0) + ADMIN_SESSION_TTL_MS,
    usingDefaultPassword: isUsingDefaultAdminPassword(),
  });
});

// POST /api/admin/logout
app.post("/api/admin/logout", requireAdmin, (req, res) => {
  if (req.adminToken) adminTokens.delete(req.adminToken);
  res.json({ success: true });
});

// PUT /api/admin/password
app.put("/api/admin/password", requireAdmin, async (req, res) => {
  try {
    const currentPassword = String(req.body?.currentPassword || "");
    const newPassword = String(req.body?.newPassword || "");
    if (!currentPassword || !newPassword) {
      return res
        .status(400)
        .json({ error: "currentPassword and newPassword are required." });
    }
    if (newPassword.length < 8) {
      return res
        .status(400)
        .json({ error: "New admin password must be at least 8 characters." });
    }
    const currentOk = await verifyAdminPassword(currentPassword);
    if (!currentOk) {
      return res
        .status(401)
        .json({ error: "Current admin password is invalid." });
    }

    await setAdminPassword(newPassword);
    if (req.adminToken) {
      adminTokens.set(req.adminToken, { createdAt: Date.now() });
    }
    return res.json({ success: true, updatedAt: adminConfig.updatedAt });
  } catch (err) {
    return res.status(500).json({ error: "Failed to update admin password." });
  }
});

async function getUsageUsersSnapshot() {
  return (await fetchAllUsageUsersFromFirestore()) || sortUsageListDescending();
}

// GET /api/admin/usage/report
app.get("/api/admin/usage/report", requireAdmin, async (req, res) => {
  const range = resolveUsageDateRange(req.query || {});
  const users = await getUsageUsersSnapshot();
  const report = buildUsageReport(users, range);
  res.json({
    ...report,
    source: firestoreDb ? "firestore" : "local",
  });
});

// GET /api/usage/overview
app.get("/api/usage/overview", requireAdmin, async (req, res) => {
  const users =
    (await fetchAllUsageUsersFromFirestore()) || sortUsageListDescending();
  const totals = users.reduce(
    (acc, item) => {
      acc.totalMessages += item.totalMessages || 0;
      acc.totalInputChars += item.totalInputChars || 0;
      acc.totalOutputChars += item.totalOutputChars || 0;
      return acc;
    },
    {
      users: users.length,
      totalMessages: 0,
      totalInputChars: 0,
      totalOutputChars: 0,
    },
  );

  res.json({
    ...totals,
    source: firestoreDb ? "firestore" : "local",
    topUsers: users.slice(0, 10).map(usageSummaryItem),
  });
});

// GET /api/usage/users
app.get("/api/usage/users", requireAdmin, async (req, res) => {
  const limitRaw = parseInt(req.query.limit, 10);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(500, Math.max(1, limitRaw))
    : 200;

  const users =
    (await fetchUsageUsersFromFirestore(limit)) ||
    sortUsageListDescending().slice(0, limit);
  res.json({
    users: users.map(usageSummaryItem),
    count: users.length,
    source: firestoreDb ? "firestore" : "local",
  });
});

// GET /api/usage/users/:userId
app.get("/api/usage/users/:userId", requireAdmin, async (req, res) => {
  const userId = String(req.params.userId || "").trim();
  if (!userId) return res.status(400).json({ error: "userId is required" });
  const usage =
    (await fetchUsageUserByIdFromFirestore(userId)) || usageStore.get(userId);
  if (!usage) return res.status(404).json({ error: "User usage not found" });
  res.json({
    ...usage,
    source: firestoreDb ? "firestore" : "local",
  });
});

// ── Polygon Wallet (Alchemy Account Abstraction) ──────────────────────────────

const { createSmartWallet } = require("./alchemy-wallet");
const { encryptSecret } = require("./channel-utils");
const { ensurePolygonWalletTokenBonus } = require("./testsharp-rewards");
const {
  getSharpRewardsAccount,
  payForSharpService,
  purchaseSharpRewardPoints,
} = require("./sharp-rewards");
const WALLET_SECRETS_COLLECTION = "userWalletSecrets";

/**
 * Verify a Firebase ID token from the Authorization: Bearer <token> header.
 * Returns the decoded token payload, or null when verification fails.
 */
async function verifyFirebaseToken(req) {
  const authHeader = req.headers.authorization || "";
  if (!authHeader.startsWith("Bearer ")) return null;
  const idToken = authHeader.slice(7);
  if (!firestoreAdmin || !firestoreAdmin.auth) return null;
  try {
    return await firestoreAdmin.auth().verifyIdToken(idToken);
  } catch {
    return null;
  }
}

async function readStoredWallet(userId) {
  if (!firestoreDb) {
    throw new Error("Database not available");
  }

  const userDoc = await firestoreDb.collection("users").doc(userId).get();
  return {
    exists: userDoc.exists,
    data: userDoc.data() || {},
    wallet: userDoc.data()?.wallet || null,
  };
}

async function persistWallet(userId, email, walletInfo) {
  if (!firestoreDb) {
    throw new Error("Database not available");
  }

  await firestoreDb
    .collection("users")
    .doc(userId)
    .set(
      {
        email: email || "",
        wallet: {
          smartAccountAddress: walletInfo.smartAccountAddress,
          ownerAddress: walletInfo.ownerAddress,
          chain: walletInfo.chain,
          chainId: walletInfo.chainId,
          type: walletInfo.type,
          standard: walletInfo.standard,
          createdAt: Date.now(),
        },
      },
      { merge: true },
    );

  console.log(
    `[Wallet] Saved wallet for user ${userId} (email: ${email}) to Firestore.`,
  );
}

async function persistWalletSecret(userId, walletInfo) {
  if (!firestoreDb || !walletInfo?.ownerPrivateKey) {
    return;
  }

  await firestoreDb
    .collection(WALLET_SECRETS_COLLECTION)
    .doc(userId)
    .set(
      {
        encryptedOwnerPrivateKey: encryptSecret(walletInfo.ownerPrivateKey),
        ownerAddress: walletInfo.ownerAddress || "",
        smartAccountAddress: walletInfo.smartAccountAddress || "",
        ownerKeySource:
          String(walletInfo.ownerKeySource || "").trim() || "generated",
        ownerKeyVersion: Number(walletInfo.ownerKeyVersion) || 2,
        updatedAt: Date.now(),
      },
      { merge: true },
    );
}

function publicWalletInfo(walletInfo) {
  if (!walletInfo) return null;
  return {
    smartAccountAddress: walletInfo.smartAccountAddress,
    ownerAddress: walletInfo.ownerAddress,
    chain: walletInfo.chain,
    chainId: walletInfo.chainId,
    type: walletInfo.type,
    standard: walletInfo.standard,
  };
}

async function ensureWalletForUser(userId, email = "") {
  const stored = await readStoredWallet(userId);
  const walletEmail = email || stored.data?.email || "";
  if (stored.wallet?.smartAccountAddress) {
    console.log(
      `[Wallet] User ${userId} already has wallet, returning existing.`,
    );
    const reward = await ensurePolygonWalletTokenBonus({
      firestoreDb,
      userId,
      email: walletEmail,
      wallet: stored.wallet,
    });
    return { wallet: stored.wallet, existing: true, reward };
  }

  const walletInfo = await createSmartWallet(userId, walletEmail);
  const wallet = publicWalletInfo(walletInfo);
  await persistWallet(userId, walletEmail, walletInfo);
  await persistWalletSecret(userId, walletInfo);
  const reward = await ensurePolygonWalletTokenBonus({
    firestoreDb,
    userId,
    email: walletEmail,
    wallet,
  });
  return { wallet, existing: false, reward };
}

/**
 * POST /api/wallet/create
 * Body: { userId, email? }
 * Creates an ERC-4337 Light Account on Polygon mainnet and stores the address
 * in Firestore under users/{userId}.wallet.
 */
app.post("/api/wallet/create", async (req, res) => {
  try {
    // Authenticate
    const decoded = await verifyFirebaseToken(req);
    if (!decoded) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const userId = decoded.uid;
    const email = decoded.email || req.body.email || "";
    const result = await ensureWalletForUser(userId, email);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("[Wallet] Creation failed:", err);

    // Provide a user-friendly error when the Alchemy API key is missing
    if (err.message?.includes("ALCHEMY_API_KEY")) {
      return res.status(503).json({
        error: "Blockchain wallet service is not configured yet.",
        details: err.message,
      });
    }
    if (err.message?.includes("CHANNEL_SECRET_KEY")) {
      return res.status(503).json({
        error: "Secure wallet storage is not configured yet.",
        details: err.message,
      });
    }

    res.status(500).json({
      error: "Failed to create blockchain wallet",
      details: err.message,
    });
  }
});

/**
 * GET /api/wallet/:userId
 * Returns the wallet info for a user from Firestore.
 * Query: ?ensure=1 will create and persist a wallet when missing.
 */
app.get("/api/wallet/:userId", async (req, res) => {
  try {
    const decoded = await verifyFirebaseToken(req);
    if (!decoded) {
      return res.status(401).json({ error: "Authentication required" });
    }

    // Users can only query their own wallet
    const userId = req.params.userId;
    if (decoded.uid !== userId) {
      return res.status(403).json({ error: "Forbidden" });
    }

    if (!firestoreDb) {
      return res.status(503).json({ error: "Database not available" });
    }

    const ensure = String(req.query.ensure || "").trim() === "1";
    if (ensure) {
      const result = await ensureWalletForUser(userId, decoded.email || "");
      return res.json({ success: true, ...result });
    }

    const stored = await readStoredWallet(userId);
    if (!stored.wallet?.smartAccountAddress) {
      return res.status(404).json({ error: "Wallet not found" });
    }

    res.json({ success: true, wallet: stored.wallet });
  } catch (err) {
    console.error("[Wallet] Retrieval failed:", err);
    if (err.message?.includes("ALCHEMY_API_KEY")) {
      return res.status(503).json({
        error: "Blockchain wallet service is not configured yet.",
        details: err.message,
      });
    }
    if (err.message?.includes("CHANNEL_SECRET_KEY")) {
      return res.status(503).json({
        error: "Secure wallet storage is not configured yet.",
        details: err.message,
      });
    }
    res
      .status(500)
      .json({ error: "Failed to retrieve wallet", details: err.message });
  }
});

app.get("/api/sharp/rewards/account", async (req, res) => {
  try {
    const decoded = await verifyFirebaseToken(req);
    if (!decoded) {
      return res.status(401).json({ error: "Authentication required" });
    }

    if (!firestoreDb) {
      return res.status(503).json({ error: "Database not available" });
    }

    const ensureWallet =
      String(req.query.ensureWallet || "").trim() === "1" ||
      String(req.query.ensure || "").trim() === "1";

    let wallet = null;
    if (ensureWallet) {
      const ensured = await ensureWalletForUser(
        decoded.uid,
        decoded.email || "",
      );
      wallet = ensured.wallet;
    } else {
      const stored = await readStoredWallet(decoded.uid);
      wallet = stored.wallet;
    }

    const account = await getSharpRewardsAccount({
      firestoreDb,
      userId: decoded.uid,
      wallet,
    });

    return res.json({
      success: true,
      ...account,
    });
  } catch (err) {
    console.error("[Sharp Rewards] Account fetch failed:", err);
    if (
      err.message?.includes("ALCHEMY_API_KEY") ||
      err.message?.includes("CHANNEL_SECRET_KEY") ||
      err.message?.includes("Reward token contract address") ||
      err.message?.includes("Reward treasury address") ||
      err.message?.includes("POLYGON_REWARD_TOKEN_CONTRACT_ADDRESS") ||
      err.message?.includes("POLYGON_REWARD_TREASURY_ADDRESS")
    ) {
      return res.status(503).json({
        error: "Sharp Rewards is not configured yet.",
        details: err.message,
      });
    }

    return res.status(500).json({
      error: "Failed to load Sharp Rewards account",
      details: err.message,
    });
  }
});

app.post("/api/sharp/rewards/purchase", async (req, res) => {
  try {
    const decoded = await verifyFirebaseToken(req);
    if (!decoded) {
      return res.status(401).json({ error: "Authentication required" });
    }

    if (!firestoreDb) {
      return res.status(503).json({ error: "Database not available" });
    }

    const ensuredWallet = await ensureWalletForUser(
      decoded.uid,
      decoded.email || "",
    );
    const result = await purchaseSharpRewardPoints({
      firestoreDb,
      userId: decoded.uid,
      email: decoded.email || req.body.email || "",
      wallet: ensuredWallet.wallet,
      sharpAmount: req.body?.sharpAmount,
    });

    return res.json({
      success: true,
      wallet: ensuredWallet.wallet,
      rewards: result.rewards,
      purchase: result.purchase,
    });
  } catch (err) {
    console.error("[Sharp Rewards] Purchase failed:", err);
    if (
      err.message?.includes("ALCHEMY_API_KEY") ||
      err.message?.includes("CHANNEL_SECRET_KEY") ||
      err.message?.includes("Reward token contract address") ||
      err.message?.includes("Reward treasury address") ||
      err.message?.includes("POLYGON_REWARD_TOKEN_CONTRACT_ADDRESS") ||
      err.message?.includes("POLYGON_REWARD_TREASURY_ADDRESS")
    ) {
      return res.status(503).json({
        error: "Sharp Rewards is not configured yet.",
        details: err.message,
      });
    }
    if (
      err.message?.includes("sharpAmount") ||
      err.message?.includes("Wallet is required")
    ) {
      return res.status(400).json({ error: err.message });
    }
    if (err.message?.includes("Insufficient")) {
      return res.status(402).json({ error: err.message });
    }

    return res.status(500).json({
      error: "Failed to purchase Sharp Rewards points",
      details: err.message,
    });
  }
});

app.post("/api/sharp/rewards/pay-service", async (req, res) => {
  try {
    const decoded = await verifyFirebaseToken(req);
    if (!decoded) {
      return res.status(401).json({ error: "Authentication required" });
    }

    if (!firestoreDb) {
      return res.status(503).json({ error: "Database not available" });
    }

    const result = await payForSharpService({
      firestoreDb,
      userId: decoded.uid,
      email: decoded.email || req.body.email || "",
      serviceId: String(req.body?.serviceId || "").trim(),
      quantity: req.body?.quantity,
    });

    return res.json({
      success: true,
      rewards: result.rewards,
      service: result.service,
      payment: result.payment,
    });
  } catch (err) {
    console.error("[Sharp Rewards] Service payment failed:", err);
    if (err.code === "INSUFFICIENT_POINTS" || err.statusCode === 402) {
      return res.status(402).json({ error: err.message });
    }
    if (
      err.message?.includes("serviceId") ||
      err.message?.includes("quantity") ||
      err.message?.includes("Unknown serviceId")
    ) {
      return res.status(400).json({ error: err.message });
    }

    return res.status(500).json({
      error: "Failed to pay for service with Sharp Rewards points",
      details: err.message,
    });
  }
});

// ── Catch-All: Serve any file from frontend dir (multi-page support) ──────────

app.use((req, res, next) => {
  if (req.path.startsWith("/api/")) return next();
  const fs = require("fs");
  // Try exact file path first.
  const requestedPath =
    req.path === "/" ? "index.html" : req.path.replace(/^\/+/, "");
  const directFilePath = path.join(FRONTEND_DIR, requestedPath);
  if (fs.existsSync(directFilePath) && fs.statSync(directFilePath).isFile()) {
    return res.sendFile(directFilePath);
  }

  // Extensionless route support: /sharp-token -> /sharp-token.html
  if (!path.extname(requestedPath)) {
    const htmlFilePath = path.join(FRONTEND_DIR, `${requestedPath}.html`);
    if (fs.existsSync(htmlFilePath) && fs.statSync(htmlFilePath).isFile()) {
      return res.sendFile(htmlFilePath);
    }
  }

  res.sendFile(path.join(FRONTEND_DIR, "index.html"));
});

// ── 404 Handler ───────────────────────────────────────────────────────────────

app.use((req, res) => {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` });
});

// ── Start ─────────────────────────────────────────────────────────────────────

function logStartupInfo(activePort) {
  console.log("\nSharpClaw backend running");
  console.log("Server: http://localhost:" + activePort);
  console.log("Health: http://localhost:" + activePort + "/api/health");
  console.log("OpenAI: " + (openaiClient ? "ready" : "no key"));
  console.log("Anthropic: " + (anthropicClient ? "ready" : "no key"));
  console.log("Google: " + (googleClient ? "ready" : "no key"));
  console.log("Groq: " + (groqClient ? "ready" : "no key"));
  console.log("HuggingFace: " + (huggingFaceApiKey ? "ready" : "no key"));

  const anyReady =
    openaiClient ||
    anthropicClient ||
    googleClient ||
    groqClient ||
    huggingFaceApiKey;
  if (!anyReady) {
    console.warn("No API keys configured.");
    console.warn(
      "Copy root .env.example to root .env and add at least one API key.",
    );
    console.warn("Groq (Llama 3) and Google Gemini are free to start.\n");
  }
}

if (process.env.NODE_ENV !== "test") {
  const MAX_PORT_RETRIES = 20;

  const startServer = (port, retriesLeft = MAX_PORT_RETRIES) => {
    const server = app.listen(port, () => {
      logStartupInfo(port);
    });

    server.on("error", (err) => {
      if (err.code === "EADDRINUSE" && retriesLeft > 0) {
        const nextPort = port + 1;
        console.warn(
          "Port " +
            port +
            " is already in use. Retrying on port " +
            nextPort +
            "...",
        );
        return startServer(nextPort, retriesLeft - 1);
      }

      console.error("Failed to start server:", err.message);
      process.exit(1);
    });
  };

  startServer(PORT);
}
module.exports = { app, resolveModel, MODEL_ROUTES };
