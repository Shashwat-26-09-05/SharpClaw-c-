/**
 * Sharp AI Platform — Backend Server
 * Supports: OpenAI · Anthropic · Google Gemini · Groq (Llama 3)
 * Streaming: Server-Sent Events (SSE)
 */

"use strict";

const fs = require("fs");
const path = require("path");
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

// ── AI SDK Imports ────────────────────────────────────────────────────────────

let openaiClient, anthropicClient, googleClient, groqClient;
const huggingFaceApiKey =
  process.env.HUGGINGFACE_API_KEY || process.env.HF_API_KEY || "";
const WhatsApp = require("./whatsapp-handler");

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
  skip: () => true, // Definitely skip all local limiting
});

const SERVER_DATA_DIR = path.join(__dirname, "data");
const WEBCHAT_CONFIGS_FILE = path.join(SERVER_DATA_DIR, "webchat-configs.json");
const USAGE_STORE_FILE = path.join(SERVER_DATA_DIR, "usage-store.json");
const DISABLE_FILE_PERSISTENCE = process.env.NODE_ENV === "test";
const FIRESTORE_USAGE_COLLECTION =
  process.env.FIRESTORE_USAGE_COLLECTION || "usageUsers";
const ENABLE_USAGE_FIRESTORE =
  process.env.ENABLE_USAGE_FIRESTORE !== "false" &&
  (process.env.NODE_ENV !== "test" ||
    process.env.ENABLE_USAGE_FIRESTORE_IN_TEST === "true");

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

    if (!firestoreAdmin.apps.length) {
      firestoreAdmin.initializeApp(initOptions);
    }
    firestoreDb = firestoreAdmin.firestore();
    console.log("[Usage/Firestore] Firestore usage store enabled");
  } catch (err) {
    console.warn(
      "[Usage/Firestore] Failed to initialize firebase-admin:",
      err.message,
    );
    firestoreDb = null;
  }
}

initUsageFirestore();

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

const rawWebchatConfigs = readJsonFile(WEBCHAT_CONFIGS_FILE, []);
const webchatConfigs = new Map();
for (const cfg of Array.isArray(rawWebchatConfigs) ? rawWebchatConfigs : []) {
  if (!cfg || typeof cfg !== "object") continue;
  const id = String(cfg.id || "").trim();
  if (!id) continue;
  webchatConfigs.set(id, cfg);
}
let webchatPersistTimer = null;

function scheduleWebchatPersist() {
  if (webchatPersistTimer) return;
  webchatPersistTimer = setTimeout(() => {
    webchatPersistTimer = null;
    writeJsonFile(WEBCHAT_CONFIGS_FILE, [...webchatConfigs.values()]);
  }, 750);
  if (typeof webchatPersistTimer.unref === "function") {
    webchatPersistTimer.unref();
  }
}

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
    `You are Sharp AI, a powerful and helpful AI assistant. Today's date is ${new Date().toDateString()}. Be concise, accurate, and professional. Use markdown formatting where appropriate.`;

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
    const runtimePrompt = bot?.systemPrompt || "You are Sharp AI on WhatsApp.";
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

  const systemMsg = systemPrompt || "You are Sharp AI assistant.";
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

function buildDefaultBotSystemPrompt(name, category) {
  const safeName = String(name || "this bot").trim() || "this bot";
  const safeCategory = String(category || "support").trim() || "support";
  return `You are an expert ${safeCategory} assistant for ${safeName}. Provide clear, accurate, actionable responses and stay strictly within this domain unless the user asks otherwise.`;
}

function sanitizeBotSystemPrompt(prompt, name, category) {
  const trimmed = String(prompt || "").trim();
  if (trimmed) return trimmed.slice(0, 4000);
  return buildDefaultBotSystemPrompt(name, category).slice(0, 4000);
}

function toPersistedWebchatConfig(bot) {
  return {
    id: String(bot.id || "").trim(),
    name: String(bot.name || "Bot")
      .trim()
      .slice(0, 80),
    model: normalizeBotModelLabel(bot.model || "Llama 3"),
    systemPrompt: sanitizeBotSystemPrompt(
      bot.systemPrompt,
      bot.name || "Bot",
      bot.cat || "support",
    ),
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
      desc: "",
      cat: "support",
      model: normalizeBotModelLabel(cfg.model || "Llama 3"),
      systemPrompt: sanitizeBotSystemPrompt(
        cfg.systemPrompt,
        cfg.name || "Bot",
        "support",
      ),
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

hydrateWebchatConfigsIntoBotStore();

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
  } = req.body;
  if (!name || !name.trim())
    return res.status(400).json({ error: "name is required" });

  const bot = {
    id: crypto.randomUUID(),
    name: name.trim().slice(0, 80),
    emoji: emoji || "🤖",
    desc: (desc || "").slice(0, 300),
    cat: cat || "other",
    model: normalizeBotModelLabel(model || "Llama 3"),
    systemPrompt: sanitizeBotSystemPrompt(systemPrompt, name, cat),
    creativity: Math.min(100, Math.max(0, parseInt(creativity) || 50)),
    responseLen: ["short", "medium", "long"].includes(responseLen)
      ? responseLen
      : "medium",
    channels: {},
    active: true,
    ownerUserId: normalizeUsageId(userId, "anonymous"),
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
    );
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
  bot.updatedAt = Date.now();
  botsStore.set(bot.id, bot);
  syncWebchatConfig(bot);
  res.json(bot);
});

// DELETE /api/bots/:id — delete bot
app.delete("/api/bots/:id", (req, res) => {
  if (!botsStore.has(req.params.id))
    return res.status(404).json({ error: "Bot not found" });
  botsStore.delete(req.params.id);
  if (webchatConfigs.delete(req.params.id)) {
    scheduleWebchatPersist();
  }
  res.json({ deleted: true, id: req.params.id });
});

// POST /api/bots/:id/channels/telegram — connect Telegram
app.post("/api/bots/:id/channels/telegram", async (req, res) => {
  const { token, name, model, systemPrompt, userId } = req.body;
  let bot = botsStore.get(req.params.id);

  // If the backend restarted, the in-memory botsStore might be empty.
  // Create a temporary bot config from the payload so it can still connect.
  if (!bot) {
    bot = {
      id: req.params.id,
      name: (name && String(name).trim().slice(0, 80)) || "Bot",
      model: normalizeBotModelLabel(model || "Llama 3"),
      systemPrompt: sanitizeBotSystemPrompt(
        systemPrompt,
        name || "Bot",
        "support",
      ),
      channels: {},
      messageCount: 0,
      active: true,
      ownerUserId: normalizeUsageId(userId, "anonymous"),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    botsStore.set(bot.id, bot);
  }

  if (!token || !token.match(/^\d+:.{20,}$/)) {
    return res.status(400).json({ error: "Invalid Telegram bot token format" });
  }

  // Keep backend bot config aligned with frontend bot config during channel connect.
  // This prevents default/fallback prompt usage after server restarts.
  if (name && String(name).trim()) bot.name = String(name).trim().slice(0, 80);
  if (model && String(model).trim()) bot.model = normalizeBotModelLabel(model);
  if (userId) bot.ownerUserId = normalizeUsageId(userId, "anonymous");
  if (systemPrompt !== undefined)
    bot.systemPrompt = sanitizeBotSystemPrompt(
      systemPrompt,
      bot.name,
      bot.cat || "support",
    );

  // Deploy to telegram
  const telegramHandler = require("./telegram-handler");
  const result = await telegramHandler.startTelegramBot(
    bot.id,
    token,
    async (text, senderId) => {
      const session = getSession(`${bot.id}-${senderId}`);
      session.messages.push({ role: "user", content: text });
      const telegramPrompt = `${bot.systemPrompt || `You are ${bot.name}.`}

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
app.post("/api/bots/:id/channels/webchat", (req, res) => {
  const { name, model, systemPrompt, userId } = req.body || {};
  const botId = String(req.params.id || "").trim();
  if (!botId) return res.status(400).json({ error: "Invalid bot id" });

  let bot = botsStore.get(botId);
  if (!bot) {
    bot = {
      id: botId,
      name: (name && String(name).trim().slice(0, 80)) || "Bot",
      emoji: "🤖",
      desc: "",
      cat: "support",
      model: normalizeBotModelLabel(model || "Llama 3"),
      systemPrompt: sanitizeBotSystemPrompt(
        systemPrompt,
        name || "Bot",
        "support",
      ),
      creativity: 50,
      responseLen: "medium",
      channels: {},
      active: true,
      ownerUserId: normalizeUsageId(userId, "anonymous"),
      messageCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  if (name && String(name).trim()) bot.name = String(name).trim().slice(0, 80);
  if (model && String(model).trim()) bot.model = normalizeBotModelLabel(model);
  if (systemPrompt !== undefined) {
    bot.systemPrompt = sanitizeBotSystemPrompt(
      systemPrompt,
      bot.name,
      bot.cat || "support",
    );
  }
  if (userId) bot.ownerUserId = normalizeUsageId(userId, "anonymous");

  bot.channels = bot.channels || {};
  bot.channels.webchat = { connected: true, connectedAt: Date.now() };
  bot.updatedAt = Date.now();
  botsStore.set(bot.id, bot);
  syncWebchatConfig(bot);

  const host = req.get("host");
  const embedUrl = host ? `${req.protocol}://${host}/embed.js` : "/embed.js";

  res.json({
    connected: true,
    channel: "webchat",
    botId: bot.id,
    embedUrl,
  });
});

// POST /api/bots/:id/webchat/message - widget runtime message endpoint
app.post("/api/bots/:id/webchat/message", async (req, res) => {
  const bot = getBotById(req.params.id);
  if (!bot) {
    return res.status(404).json({
      error:
        "Bot not found. Re-open Channels and regenerate your embed code once.",
    });
  }

  const { message, sessionId, visitorId, userId } = req.body || {};
  if (!message || !String(message).trim()) {
    return res.status(400).json({ error: "message is required" });
  }

  const visitorSessionSeed = normalizeUsageId(
    sessionId || visitorId,
    uuidv4().slice(0, 12),
  );
  const webSessionId = `webchat-${bot.id}-${visitorSessionSeed}`;
  const session = getSession(webSessionId);
  const inputText = String(message).trim();
  session.messages.push({ role: "user", content: inputText });

  const webchatPrompt = `${bot.systemPrompt || `You are ${bot.name}.`}

Channel Context: Website chat widget.
- Keep replies concise and clear for website visitors.
- Ask one focused follow-up question when details are missing.
- Use plain text and short bullet points when useful.
- Keep the response aligned to the bot's role and domain.`;

  const outputText = await getAIResponse(
    inputText,
    bot.model,
    session.messages.slice(0, -1),
    webchatPrompt,
  );
  session.messages.push({ role: "assistant", content: outputText });

  bot.messageCount = (bot.messageCount || 0) + 1;
  bot.channels = bot.channels || {};
  if (!bot.channels.webchat) {
    bot.channels.webchat = { connected: true, connectedAt: Date.now() };
  }
  bot.updatedAt = Date.now();
  botsStore.set(bot.id, bot);
  syncWebchatConfig(bot);

  const usageUserId = normalizeUsageId(userId || bot.ownerUserId, "anonymous");
  recordUsage({
    userId: usageUserId,
    botId: bot.id,
    channel: "webchat",
    model: bot.model,
    inputText,
    outputText,
    sessionId: webSessionId,
  });

  res.json({
    reply: outputText,
    sessionId: webSessionId,
    botId: bot.id,
    model: bot.model,
  });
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
      content:
        bot.systemPrompt || `You are ${bot.name}, a helpful AI assistant.`,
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
  ];
  const { category, q } = req.query;
  let results = TEMPLATES;
  if (category && category !== "all")
    results = results.filter((t) => t.category === category);
  if (q)
    results = results.filter((t) =>
      t.name.toLowerCase().includes(q.toLowerCase()),
    );
  res.json({ templates: results, count: results.length });
});

// ══════════════════════════════════════════════════════════════════════════════
// AUTH API
// ══════════════════════════════════════════════════════════════════════════════

const usersStore = new Map(); // userId  → { id, name, email, passwordHash, createdAt }
const authTokens = new Map(); // token   → userId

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

// GET /api/usage/overview
app.get("/api/usage/overview", async (req, res) => {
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
app.get("/api/usage/users", async (req, res) => {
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
app.get("/api/usage/users/:userId", async (req, res) => {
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
  console.log("\nSharp AI backend running");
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
