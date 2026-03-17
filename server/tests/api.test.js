process.env.NODE_ENV = "test";
process.env.ALLOW_DEFAULT_ADMIN_PASSWORD = "true";
delete process.env.ADMIN_PASSWORD;
process.env.CHANNEL_SECRET_KEY =
  process.env.CHANNEL_SECRET_KEY || "sharpclaw-test-channel-secret";
process.env.FIREBASE_API_KEY =
  process.env.FIREBASE_API_KEY || "test-firebase-api-key";
process.env.FIREBASE_AUTH_DOMAIN =
  process.env.FIREBASE_AUTH_DOMAIN || "test-project.firebaseapp.com";
process.env.FIREBASE_PROJECT_ID =
  process.env.FIREBASE_PROJECT_ID || "test-project-id";
process.env.FIREBASE_STORAGE_BUCKET =
  process.env.FIREBASE_STORAGE_BUCKET || "test-project.appspot.com";
process.env.FIREBASE_MESSAGING_SENDER_ID =
  process.env.FIREBASE_MESSAGING_SENDER_ID || "1234567890";
process.env.FIREBASE_APP_ID =
  process.env.FIREBASE_APP_ID || "1:1234567890:web:abcdef123456";
process.env.FIREBASE_MEASUREMENT_ID =
  process.env.FIREBASE_MEASUREMENT_ID || "G-TEST123456";
process.env.TELEGRAM_CONNECTOR_BOT_TOKEN =
  process.env.TELEGRAM_CONNECTOR_BOT_TOKEN || "123456:gateway-token";

jest.mock("../whatsapp-handler", () => ({
  initWhatsApp: jest.fn(),
  getWAStatus: jest.fn(),
  listWhatsAppGroups: jest.fn(),
  getQrDataURL: jest.fn(),
  requestPairingCode: jest.fn(),
  logoutWhatsApp: jest.fn(),
  sendWhatsAppGroupPost: jest.fn(),
  sendWhatsAppMessage: jest.fn(),
  getWANumber: jest.fn(),
}));

jest.mock("../telegram-handler", () => ({
  startTelegramBot: jest.fn(),
  startTelegramGatewayBot: jest.fn(),
  startTelegramRelayBot: jest.fn(),
  broadcastTelegramPost: jest.fn(),
  sendTelegramPost: jest.fn(),
  getTelegramFileLink: jest.fn(),
  getTelegramBotStatus: jest.fn(),
  listTelegramChats: jest.fn(),
  stopTelegramBot: jest.fn(),
}));

jest.mock("dotenv", () => ({
  config: jest.fn(),
}));

const request = require("supertest");
const nacl = require("tweetnacl");
const bs58 = require("bs58");
const WhatsApp = require("../whatsapp-handler");
const telegramHandler = require("../telegram-handler");
const {
  backfillExistingPolygonWalletTokenBonus,
} = require("../testsharp-rewards");
const { app, resolveModel, MODEL_ROUTES } = require("../server");

function uniqEmail(prefix = "user") {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
}

function uniqId(prefix = "id") {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

async function loginAdmin(appRef = app, password = "admin123") {
  const res = await request(appRef).post("/api/admin/login").send({ password });
  return res;
}

async function getAdminToken(appRef = app, password = "admin123") {
  const res = await loginAdmin(appRef, password);
  expect(res.statusCode).toBe(200);
  expect(typeof res.body.token).toBe("string");
  return res.body.token;
}

function withBearer(token) {
  return { Authorization: `Bearer ${token}` };
}

function withTemporaryEnv(overrides, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined || value === null) {
      delete process.env[key];
    } else {
      process.env[key] = String(value);
    }
  }

  const restore = () => {
    for (const [key] of Object.entries(overrides)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  };

  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

const AI_PROVIDER_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "GROQ_API_KEY",
  "HUGGINGFACE_API_KEY",
  "HF_API_KEY",
];

function loadIsolatedServerWithoutProviders() {
  const overrides = Object.fromEntries(
    AI_PROVIDER_ENV_KEYS.map((key) => [key, undefined]),
  );
  return withTemporaryEnv(overrides, () => {
    let isolatedServer = null;
    jest.isolateModules(() => {
      // Prevent server module from reloading keys from .env files in this isolated load.
      jest.doMock("dotenv", () => ({
        config: jest.fn(),
      }));
      isolatedServer = require("../server");
    });
    return isolatedServer;
  });
}

function createFirestoreAdminMock(options = {}) {
  const normalized = Array.isArray(options)
    ? { initialUsageDocs: options }
    : options || {};
  const collections = new Map();
  const decodedTokens = new Map(Object.entries(normalized.decodedTokens || {}));

  function ensureCollection(name) {
    const key = String(name || "");
    if (!collections.has(key)) collections.set(key, new Map());
    return collections.get(key);
  }

  function seedCollection(name, items = []) {
    const col = ensureCollection(name);
    for (const item of items) {
      const id = item?.id || item?.docId || item?.userId;
      if (!id) continue;
      col.set(id, { ...item });
    }
  }

  seedCollection("usageUsers", normalized.initialUsageDocs || []);
  for (const [name, items] of Object.entries(
    normalized.initialCollections || {},
  )) {
    seedCollection(name, items);
  }

  function makeSnapshot(items) {
    return {
      forEach: (cb) => {
        items.forEach(({ id, data }) =>
          cb({
            id,
            data: () => ({ ...data }),
          }),
        );
      },
    };
  }

  function makeDocRef(collectionName, id) {
    const col = ensureCollection(collectionName);
    return {
      id,
      set: jest.fn(async (value, opts = {}) => {
        const current = col.get(id) || {};
        col.set(id, opts.merge ? { ...current, ...value } : { ...value });
      }),
      get: jest.fn(async () => ({
        id,
        exists: col.has(id),
        data: () => ({ ...(col.get(id) || {}) }),
      })),
    };
  }

  const firestore = {
    collection: jest.fn((name) => {
      const collectionName = String(name || "");
      const getItems = () =>
        [...ensureCollection(collectionName).entries()].map(([id, data]) => ({
          id,
          data: { ...data },
        }));

      return {
        orderBy: jest.fn(() => ({
          limit: jest.fn((n) => ({
            get: jest.fn(async () =>
              makeSnapshot(getItems().slice(0, Number(n) || 0)),
            ),
          })),
        })),
        get: jest.fn(async () => makeSnapshot(getItems())),
        doc: jest.fn((id) => makeDocRef(collectionName, id)),
      };
    }),
    runTransaction: jest.fn(async (handler) => {
      const pending = [];
      const tx = {
        get: jest.fn(async (docRef) => docRef.get()),
        set: jest.fn((docRef, value, opts = {}) => {
          pending.push(() => docRef.set(value, opts));
        }),
      };

      const result = await handler(tx);
      for (const write of pending) {
        await write();
      }
      return result;
    }),
  };

  const appRef = { name: "test-admin-app" };
  const getFirestoreMock = jest.fn(() => firestore);
  const authApi = {
    verifyIdToken: jest.fn(async (token) => {
      if (!decodedTokens.has(token)) throw new Error("Invalid Firebase token");
      return decodedTokens.get(token);
    }),
  };
  const adminMock = {
    apps: [],
    credential: {
      cert: jest.fn((value) => value),
      applicationDefault: jest.fn(() => ({ kind: "applicationDefault" })),
    },
    initializeApp: jest.fn(() => appRef),
    app: jest.fn(() => appRef),
    auth: jest.fn(() => authApi),
    firestore: jest.fn(() => firestore),
  };

  return {
    adminMock,
    firestoreModuleMock: {
      getFirestore: getFirestoreMock,
    },
    getFirestoreMock,
    authApi,
    getDocData: (collectionName, id) => {
      const col = ensureCollection(collectionName);
      return col.has(id) ? { ...col.get(id) } : null;
    },
  };
}

function loadIsolatedServerWithFirestore({
  rawServiceAccountEnv,
  initialUsageDocs = [],
  initialCollections = {},
  firestoreDatabaseId,
  decodedTokens = {},
  alchemyWalletMock,
  envOverrides = {},
}) {
  const {
    adminMock,
    firestoreModuleMock,
    getFirestoreMock,
    authApi,
    getDocData,
  } = createFirestoreAdminMock({
    initialUsageDocs,
    initialCollections,
    decodedTokens,
  });
  const env = {
    GOOGLE_SERVICE_ACCOUNT_JSON: rawServiceAccountEnv,
    ENABLE_USAGE_FIRESTORE: "true",
    ENABLE_USAGE_FIRESTORE_IN_TEST: "true",
    FIRESTORE_USAGE_COLLECTION: "usageUsers",
    FIREBASE_FIRESTORE_DATABASE_ID: firestoreDatabaseId,
    ...envOverrides,
  };

  const isolatedServer = withTemporaryEnv(env, () => {
    let mod = null;
    jest.isolateModules(() => {
      jest.doMock("dotenv", () => ({ config: jest.fn() }));
      jest.doMock("firebase-admin", () => adminMock);
      jest.doMock("firebase-admin/firestore", () => firestoreModuleMock);
      if (alchemyWalletMock) {
        jest.doMock("../alchemy-wallet", () => alchemyWalletMock);
      }
      mod = require("../server");
    });
    return mod;
  });

  return {
    ...isolatedServer,
    adminMock,
    getFirestoreMock,
    authApi,
    getDocData,
  };
}

function seedDefaultChannelMocks() {
  WhatsApp.getWAStatus.mockReturnValue({
    status: "disconnected",
    pairingCode: null,
    number: null,
  });
  WhatsApp.getQrDataURL.mockResolvedValue(null);
  WhatsApp.listWhatsAppGroups.mockResolvedValue([]);
  WhatsApp.requestPairingCode.mockResolvedValue({ code: "123456" });
  WhatsApp.logoutWhatsApp.mockResolvedValue(true);
  WhatsApp.sendWhatsAppGroupPost.mockResolvedValue({
    success: true,
    attempted: 0,
    delivered: 0,
    results: [],
  });
  WhatsApp.sendWhatsAppMessage.mockResolvedValue({ delivered: true });

  telegramHandler.startTelegramBot.mockResolvedValue({
    success: true,
    username: "test_bot",
  });
  telegramHandler.startTelegramGatewayBot.mockResolvedValue({
    success: true,
    username: "sharp_connect_bot",
  });
  telegramHandler.startTelegramRelayBot.mockResolvedValue({
    success: true,
    username: "test_relay_bot",
  });
  telegramHandler.broadcastTelegramPost.mockResolvedValue({
    success: true,
    attempted: 0,
    delivered: 0,
    results: [],
  });
  telegramHandler.sendTelegramPost.mockResolvedValue({ ok: true });
  telegramHandler.getTelegramFileLink.mockResolvedValue(
    "https://api.telegram.org/file/bot123/image.jpg",
  );
  telegramHandler.getTelegramBotStatus.mockReturnValue({
    active: false,
    username: "",
    observedChats: 0,
  });
  telegramHandler.listTelegramChats.mockReturnValue([]);
}

describe("SharpClaw API", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    seedDefaultChannelMocks();
  });

  describe("Health and Config", () => {
    test("GET /api/health returns service status", async () => {
      const res = await request(app).get("/api/health");
      expect(res.statusCode).toBe(200);
      expect(res.body.status).toBe("ok");
      expect(res.body.providers).toBeDefined();
      expect(Array.isArray(res.body.models)).toBe(true);
    });

    test("GET /api/config/firebase returns env-backed firebase config", async () => {
      const res = await request(app).get("/api/config/firebase");
      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({
        apiKey: process.env.FIREBASE_API_KEY,
        authDomain: process.env.FIREBASE_AUTH_DOMAIN,
        projectId: process.env.FIREBASE_PROJECT_ID,
        storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
        messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
        appId: process.env.FIREBASE_APP_ID,
        measurementId: process.env.FIREBASE_MEASUREMENT_ID,
        firestoreDatabaseId:
          process.env.FIREBASE_FIRESTORE_DATABASE_ID || "(default)",
      });
    });

    test("GET /api/config/firebase returns 503 if env config is missing", async () => {
      const prev = process.env.FIREBASE_PROJECT_ID;
      delete process.env.FIREBASE_PROJECT_ID;

      const res = await request(app).get("/api/config/firebase");
      expect(res.statusCode).toBe(503);
      expect(res.body.error).toMatch(/missing/i);
      expect(res.body.missing).toContain("projectId");

      process.env.FIREBASE_PROJECT_ID = prev;
    });
  });

  describe("Model Routing and Metadata", () => {
    test("GET /api/models returns model list", async () => {
      const res = await request(app).get("/api/models");
      expect(res.statusCode).toBe(200);
      expect(Array.isArray(res.body.models)).toBe(true);
      expect(res.body.models.length).toBeGreaterThan(0);
    });

    test("MODEL_ROUTES contains core model keys", () => {
      expect(MODEL_ROUTES["gpt-4o"]).toBeDefined();
      expect(MODEL_ROUTES["claude-3.5"]).toBeDefined();
      expect(MODEL_ROUTES["gemini-2.0"]).toBeDefined();
      expect(MODEL_ROUTES["llama-3"]).toBeDefined();
    });

    test("resolveModel returns null when no providers are initialized", () => {
      const { resolveModel: isolatedResolveModel } =
        loadIsolatedServerWithoutProviders();
      expect(isolatedResolveModel("gpt-4o")).toBeNull();
      expect(isolatedResolveModel("llama 3")).toBeNull();
      expect(isolatedResolveModel("unknown-model")).toBeNull();
    });
  });

  describe("Sessions and Chat", () => {
    test("POST /api/sessions creates a session", async () => {
      const res = await request(app).post("/api/sessions").send({});
      expect(res.statusCode).toBe(200);
      expect(res.body.sessionId).toBeTruthy();
    });

    test("GET /api/sessions/:id returns created session", async () => {
      const create = await request(app).post("/api/sessions").send({});
      const sessionId = create.body.sessionId;

      const res = await request(app).get(`/api/sessions/${sessionId}`);
      expect(res.statusCode).toBe(200);
      expect(res.body).toHaveProperty("messages");
      expect(Array.isArray(res.body.messages)).toBe(true);
    });

    test("GET /api/sessions/:id returns 404 for unknown session", async () => {
      const res = await request(app).get("/api/sessions/does-not-exist");
      expect(res.statusCode).toBe(404);
      expect(res.body.error).toMatch(/not found/i);
    });

    test("DELETE /api/sessions/:id deletes an existing session", async () => {
      const create = await request(app).post("/api/sessions").send({});
      const sessionId = create.body.sessionId;

      const del = await request(app).delete(`/api/sessions/${sessionId}`);
      expect(del.statusCode).toBe(200);
      expect(del.body.success).toBe(true);

      const getAfterDelete = await request(app).get(
        `/api/sessions/${sessionId}`,
      );
      expect(getAfterDelete.statusCode).toBe(404);
    });

    test("POST /api/chat validates empty input", async () => {
      const res = await request(app).post("/api/chat").send({ message: "   " });
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toMatch(/message is required/i);
    });

    test("POST /api/chat returns provider-unavailable when no keys are configured", async () => {
      const { app: isolatedApp } = loadIsolatedServerWithoutProviders();
      const res = await request(isolatedApp)
        .post("/api/chat")
        .send({ message: "hello", model: "gpt-4o" });
      expect(res.statusCode).toBe(503);
      expect(res.body.error).toMatch(/No AI provider available/i);
    });
  });

  describe("QR, WhatsApp, Wallet, Image", () => {
    test("GET /api/qr validates required query param", async () => {
      const res = await request(app).get("/api/qr");
      expect(res.statusCode).toBe(400);
    });

    test("GET /api/qr returns a QR data URL", async () => {
      const res = await request(app)
        .get("/api/qr")
        .query({ data: "https://example.com" });
      expect(res.statusCode).toBe(200);
      expect(res.body.qr).toMatch(/^data:image\/png;base64,/);
    });

    test("GET /api/whatsapp/status proxies handler status", async () => {
      WhatsApp.getWAStatus.mockReturnValue({
        status: "connected",
        pairingCode: null,
        number: "12345",
      });
      const res = await request(app).get("/api/whatsapp/status");
      expect(res.statusCode).toBe(200);
      expect(res.body.status).toBe("connected");
      expect(res.body.number).toBe("12345");
    });

    test("GET /api/whatsapp/groups returns empty list when disconnected", async () => {
      WhatsApp.getWAStatus.mockReturnValue({
        status: "disconnected",
        pairingCode: null,
        number: null,
      });
      const res = await request(app).get("/api/whatsapp/groups");
      expect(res.statusCode).toBe(200);
      expect(res.body.connected).toBe(false);
      expect(Array.isArray(res.body.groups)).toBe(true);
      expect(res.body.groups.length).toBe(0);
    });

    test("GET /api/whatsapp/groups returns discovered groups when connected", async () => {
      WhatsApp.getWAStatus.mockReturnValue({
        status: "connected",
        pairingCode: null,
        number: "12345",
      });
      WhatsApp.listWhatsAppGroups.mockResolvedValue([
        { id: "1203@g.us", name: "Alpha Group" },
        { id: "1204@g.us", name: "Beta Group" },
      ]);
      const res = await request(app).get("/api/whatsapp/groups");
      expect(res.statusCode).toBe(200);
      expect(res.body.connected).toBe(true);
      expect(res.body.count).toBe(2);
      expect(res.body.groups[0].id).toBe("1203@g.us");
    });

    test("GET /api/whatsapp/qr returns 404 when QR is unavailable", async () => {
      WhatsApp.getQrDataURL.mockResolvedValue(null);
      const res = await request(app).get("/api/whatsapp/qr");
      expect(res.statusCode).toBe(404);
    });

    test("GET /api/whatsapp/qr returns QR when available", async () => {
      WhatsApp.getQrDataURL.mockResolvedValue("data:image/png;base64,abc123");
      const res = await request(app).get("/api/whatsapp/qr");
      expect(res.statusCode).toBe(200);
      expect(res.body.qr).toBe("data:image/png;base64,abc123");
    });

    test("POST /api/whatsapp/pair validates number", async () => {
      const res = await request(app).post("/api/whatsapp/pair").send({});
      expect(res.statusCode).toBe(400);
    });

    test("POST /api/whatsapp/pair returns pairing code", async () => {
      WhatsApp.requestPairingCode.mockResolvedValue({ code: "999999" });
      const res = await request(app)
        .post("/api/whatsapp/pair")
        .send({ number: "+1234567890" });
      expect(res.statusCode).toBe(200);
      expect(res.body.code).toBe("999999");
    });

    test("POST /api/whatsapp/pair returns 500 on handler failure", async () => {
      WhatsApp.requestPairingCode.mockRejectedValue(new Error("pair-failed"));
      const res = await request(app)
        .post("/api/whatsapp/pair")
        .send({ number: "+1234567890" });
      expect(res.statusCode).toBe(500);
      expect(res.body.error).toMatch(/pair-failed/);
    });

    test("POST /api/whatsapp/connect initializes whatsapp bridge", async () => {
      const res = await request(app)
        .post("/api/whatsapp/connect")
        .send({ botId: "bot-1" });
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(WhatsApp.initWhatsApp).toHaveBeenCalledTimes(1);
      expect(typeof WhatsApp.initWhatsApp.mock.calls[0][0]).toBe("function");
    });

    test("POST /api/whatsapp/disconnect returns logout status", async () => {
      WhatsApp.logoutWhatsApp.mockResolvedValue(false);
      const res = await request(app).post("/api/whatsapp/disconnect").send({});
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(false);
    });

    test("POST /api/wallet/verify validates required fields", async () => {
      const res = await request(app).post("/api/wallet/verify").send({});
      expect(res.statusCode).toBe(400);
    });

    test("POST /api/wallet/verify verifies valid signature", async () => {
      const keyPair = nacl.sign.keyPair();
      const message = "verify me";
      const msgBytes = new TextEncoder().encode(message);
      const signatureBytes = nacl.sign.detached(msgBytes, keyPair.secretKey);

      const payload = {
        publicKey: bs58.encode(Buffer.from(keyPair.publicKey)),
        signature: Buffer.from(signatureBytes).toString("base64"),
        message,
      };

      const res = await request(app).post("/api/wallet/verify").send(payload);
      expect(res.statusCode).toBe(200);
      expect(res.body.verified).toBe(true);
      expect(res.body.publicKey).toBe(payload.publicKey);
    });

    test("POST /api/wallet/verify returns 401 for invalid signature", async () => {
      const keyPair = nacl.sign.keyPair();
      const message = "original message";
      const msgBytes = new TextEncoder().encode(message);
      const signatureBytes = nacl.sign.detached(msgBytes, keyPair.secretKey);

      const payload = {
        publicKey: bs58.encode(Buffer.from(keyPair.publicKey)),
        signature: Buffer.from(signatureBytes).toString("base64"),
        message: "tampered message",
      };

      const res = await request(app).post("/api/wallet/verify").send(payload);
      expect(res.statusCode).toBe(401);
    });

    test("POST /api/image validates prompt", async () => {
      const res = await request(app).post("/api/image").send({ prompt: "   " });
      expect(res.statusCode).toBe(400);
    });

    test("POST /api/image returns fallback provider when OpenAI is unavailable", async () => {
      const res = await request(app)
        .post("/api/image")
        .send({ prompt: "futuristic city skyline" });
      expect(res.statusCode).toBe(200);
      expect(res.body.provider).toBe("pollinations");
      expect(res.body.url).toContain("image.pollinations.ai");
    });
  });

  describe("Bot Management and Channels", () => {
    let botId;

    test("POST /api/bots requires name", async () => {
      const res = await request(app).post("/api/bots").send({});
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toMatch(/name is required/i);
    });

    test("POST /api/bots creates bot with defaults and constraints", async () => {
      const res = await request(app).post("/api/bots").send({
        name: "  Test Bot  ",
        creativity: 999,
        responseLen: "invalid",
      });
      expect(res.statusCode).toBe(201);
      expect(res.body.name).toBe("Test Bot");
      expect(res.body.model).toBe("Llama 3");
      expect(typeof res.body.systemPrompt).toBe("string");
      expect(res.body.systemPrompt.length).toBeGreaterThan(0);
      expect(res.body.systemPrompt).toContain(
        "STRICT BOT SCOPE POLICY (MANDATORY)",
      );
      expect(res.body.creativity).toBe(100);
      expect(res.body.responseLen).toBe("medium");
      botId = res.body.id;
    });

    test("POST /api/bots normalizes legacy model names", async () => {
      const res = await request(app).post("/api/bots").send({
        name: "Legacy Gemini Bot",
        model: "Gemini 1.5",
      });
      expect(res.statusCode).toBe(201);
      expect(res.body.model).toBe("Gemini 2.0");
    });

    test("POST /api/bots preserves knowledge fields", async () => {
      const res = await request(app)
        .post("/api/bots")
        .send({
          name: "Knowledge Bot",
          kbUrls: ["https://example.com/docs"],
          kbQA: [{ q: "Project location?", a: "Downtown." }],
        });
      expect(res.statusCode).toBe(201);
      expect(res.body.kbUrls).toEqual(["https://example.com/docs"]);
      expect(res.body.kbQA).toEqual([
        { q: "Project location?", a: "Downtown." },
      ]);
    });

    test("GET /api/bots lists bots", async () => {
      const res = await request(app).get("/api/bots");
      expect(res.statusCode).toBe(200);
      expect(Array.isArray(res.body.bots)).toBe(true);
      expect(res.body.bots.some((b) => b.id === botId)).toBe(true);
    });

    test("GET /api/bots/:id returns bot", async () => {
      const res = await request(app).get(`/api/bots/${botId}`);
      expect(res.statusCode).toBe(200);
      expect(res.body.id).toBe(botId);
    });

    test("GET /api/bots/:id/telegram/chats returns discovered chats", async () => {
      telegramHandler.listTelegramChats.mockReturnValue([
        {
          id: "-100123",
          title: "Announcements",
          type: "supergroup",
          username: "",
          isGroup: true,
          lastSeenAt: Date.now(),
        },
      ]);

      const res = await request(app).get(`/api/bots/${botId}/telegram/chats`);
      expect(res.statusCode).toBe(200);
      expect(res.body.botId).toBe(botId);
      expect(res.body.count).toBe(1);
      expect(res.body.chats[0].id).toBe("-100123");
      expect(telegramHandler.listTelegramChats).toHaveBeenCalledWith(botId);
    });

    test("PUT /api/bots/:id updates allowed fields", async () => {
      const res = await request(app).put(`/api/bots/${botId}`).send({
        name: "Renamed Bot",
        desc: "Handles only real estate project questions.",
        cat: "sales",
        systemPrompt: "You are a real estate project consultant.",
        active: false,
        unexpectedField: "ignored",
      });
      expect(res.statusCode).toBe(200);
      expect(res.body.name).toBe("Renamed Bot");
      expect(res.body.active).toBe(false);
      expect(res.body.systemPrompt).toContain(
        "STRICT BOT SCOPE POLICY (MANDATORY)",
      );
      expect(res.body.systemPrompt).toMatch(/outside the allowed scope/i);
      expect(res.body.unexpectedField).toBeUndefined();
    });

    test("POST /api/bots/:id/channels/telegram validates token format", async () => {
      const res = await request(app)
        .post(`/api/bots/${botId}/channels/telegram`)
        .send({ token: "bad-token" });
      expect(res.statusCode).toBe(400);
    });

    test("POST /api/bots/:id/channels/telegram connects with valid token", async () => {
      telegramHandler.startTelegramBot.mockResolvedValue({
        success: true,
        username: "sharp_test_bot",
      });

      const res = await request(app)
        .post(`/api/bots/${botId}/channels/telegram`)
        .send({ token: "1234567890:abcdefghijklmnopqrstuvwxyz12345" });

      expect(res.statusCode).toBe(200);
      expect(res.body.connected).toBe(true);
      expect(res.body.botUrl).toContain("https://t.me/sharp_test_bot");
      expect(telegramHandler.startTelegramBot).toHaveBeenCalledTimes(1);
    });

    test("POST /api/bots/:id/channels/telegram normalizes payload model and prompt", async () => {
      telegramHandler.startTelegramBot.mockResolvedValue({
        success: true,
        username: "sharp_test_bot",
      });

      const syntheticBotId = "synthetic-bot-normalize";
      const connect = await request(app)
        .post(`/api/bots/${syntheticBotId}/channels/telegram`)
        .send({
          token: "1234567890:abcdefghijklmnopqrstuvwxyz12345",
          name: "Billing Template Bot",
          model: "Gemini 1.5",
          systemPrompt: "   ",
        });

      expect(connect.statusCode).toBe(200);
      const getBot = await request(app).get(`/api/bots/${syntheticBotId}`);
      expect(getBot.statusCode).toBe(200);
      expect(getBot.body.model).toBe("Gemini 2.0");
      expect(typeof getBot.body.systemPrompt).toBe("string");
      expect(getBot.body.systemPrompt.length).toBeGreaterThan(0);
      expect(getBot.body.systemPrompt).toContain(
        "STRICT BOT SCOPE POLICY (MANDATORY)",
      );
    });

    test("POST /api/bots/:id/channels/telegram returns 500 if deployment fails", async () => {
      telegramHandler.startTelegramBot.mockResolvedValue({ success: false });

      const res = await request(app)
        .post("/api/bots/synthetic-telegram-id/channels/telegram")
        .send({ token: "1234567890:abcdefghijklmnopqrstuvwxyz12345" });

      expect(res.statusCode).toBe(500);
      expect(res.body.error).toMatch(/Failed to deploy Telegram bot/i);
    });

    test("POST /api/bots/:id/channels/social-relay validates source chat IDs", async () => {
      const res = await request(app)
        .post(`/api/bots/${botId}/channels/social-relay`)
        .send({
          token: "1234567890:abcdefghijklmnopqrstuvwxyz12345",
          telegramTargetChatIds: ["-1001234567890"],
        });

      expect(res.statusCode).toBe(400);
      expect(res.body.error).toMatch(/sourceChatIds/i);
    });

    test("POST /api/bots/:id/channels/social-relay connects relay bot", async () => {
      telegramHandler.startTelegramRelayBot.mockResolvedValue({
        success: true,
        username: "sharp_relay_bot",
      });

      const res = await request(app)
        .post(`/api/bots/${botId}/channels/social-relay`)
        .send({
          token: "1234567890:abcdefghijklmnopqrstuvwxyz12345",
          sourceChatIds: ["123456789"],
          telegramTargetChatIds: ["-1001234567890"],
          whatsappGroupIds: ["120363000000000000@g.us"],
        });

      expect(res.statusCode).toBe(200);
      expect(res.body.connected).toBe(true);
      expect(res.body.channel).toBe("social-relay");
      expect(res.body.botUrl).toContain("https://t.me/sharp_relay_bot");
      expect(telegramHandler.startTelegramRelayBot).toHaveBeenCalledTimes(1);
    });

    test("POST /api/bots/:id/channels/crypto-balance-reporter validates telegramChatId", async () => {
      const res = await request(app)
        .post(`/api/bots/${botId}/channels/crypto-balance-reporter`)
        .send({
          token: "1234567890:abcdefghijklmnopqrstuvwxyz12345",
          bitmartApiKey: "bitmart-key",
        });

      expect(res.statusCode).toBe(400);
      expect(res.body.error).toMatch(/telegramChatId/i);
    });

    test("POST /api/bots/:id/channels/crypto-balance-reporter supports setupMode without chat or exchange creds", async () => {
      telegramHandler.startTelegramBot.mockResolvedValue({
        success: true,
        username: "balance_report_bot",
      });

      const res = await request(app)
        .post(`/api/bots/${botId}/channels/crypto-balance-reporter`)
        .send({
          token: "1234567890:abcdefghijklmnopqrstuvwxyz12345",
          setupMode: true,
        });

      expect(res.statusCode).toBe(200);
      expect(res.body.connected).toBe(true);
      expect(res.body.setupMode).toBe(true);
      expect(res.body.setupComplete).toBe(false);
    });

    test("POST /api/bots/:id/channels/crypto-balance-reporter connects reporter bot", async () => {
      telegramHandler.startTelegramBot.mockResolvedValue({
        success: true,
        username: "balance_report_bot",
      });

      const res = await request(app)
        .post(`/api/bots/${botId}/channels/crypto-balance-reporter`)
        .send({
          token: "1234567890:abcdefghijklmnopqrstuvwxyz12345",
          telegramChatId: "123456789",
          scheduleTime: "17:30",
          timeZone: "Asia/Kolkata",
          bitmartApiKey: "bitmart-key",
          coinstoreApiKey: "coinstore-key",
          coinstoreApiSecret: "coinstore-secret",
        });

      expect(res.statusCode).toBe(200);
      expect(res.body.connected).toBe(true);
      expect(res.body.channel).toBe("crypto-balance-reporter");
      expect(res.body.botUrl).toContain("https://t.me/balance_report_bot");
      expect(telegramHandler.startTelegramBot).toHaveBeenCalledTimes(1);
    });

    test("POST /api/bots/:id/crypto-balance-reporter/run sends immediate report", async () => {
      telegramHandler.startTelegramBot.mockResolvedValue({
        success: true,
        username: "balance_report_bot",
      });

      const connect = await request(app)
        .post(`/api/bots/${botId}/channels/crypto-balance-reporter`)
        .send({
          token: "1234567890:abcdefghijklmnopqrstuvwxyz12345",
          telegramChatId: "123456789",
          bitmartApiKey: "bitmart-key",
          coinstoreApiKey: "coinstore-key",
          coinstoreApiSecret: "coinstore-secret",
        });
      expect(connect.statusCode).toBe(200);

      const previousFetch = global.fetch;
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              code: 1000,
              data: {
                wallet: [
                  { id: "USDT", available: "10.5", frozen: "1.5" },
                  { id: "BTC", available: "0.1", frozen: "0" },
                ],
              },
            }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              code: "0",
              data: [
                { currency: "USDT", typeName: "AVAILABLE", balance: "3.2" },
                { currency: "USDT", typeName: "FROZEN", balance: "0.4" },
              ],
            }),
        });

      try {
        const runRes = await request(app).post(
          `/api/bots/${botId}/crypto-balance-reporter/run`,
        );
        expect(runRes.statusCode).toBe(200);
        expect(runRes.body.success).toBe(true);
        expect(telegramHandler.sendTelegramPost).toHaveBeenCalledTimes(1);
      } finally {
        global.fetch = previousFetch;
      }
    });

    test("POST /api/bots/:id/channels/discord validates webhook URL", async () => {
      const res = await request(app)
        .post(`/api/bots/${botId}/channels/discord`)
        .send({ webhookUrl: "https://example.com/not-discord" });
      expect(res.statusCode).toBe(400);
    });

    test("POST /api/bots/:id/channels/discord connects with valid webhook", async () => {
      const res = await request(app)
        .post(`/api/bots/${botId}/channels/discord`)
        .send({ webhookUrl: "https://discord.com/api/webhooks/123/abc" });
      expect(res.statusCode).toBe(200);
      expect(res.body.connected).toBe(true);
    });

    test("POST /api/bots/:id/channels/slack validates token", async () => {
      const res = await request(app)
        .post(`/api/bots/${botId}/channels/slack`)
        .send({});
      expect(res.statusCode).toBe(400);
    });

    test("POST /api/bots/:id/channels/slack connects with token", async () => {
      const res = await request(app)
        .post(`/api/bots/${botId}/channels/slack`)
        .send({ token: "xoxb-123456" });
      expect(res.statusCode).toBe(200);
      expect(res.body.connected).toBe(true);
    });

    test("POST /api/bots/:id/channels/webchat connects and returns embed URL", async () => {
      const res = await request(app)
        .post(`/api/bots/${botId}/channels/webchat`)
        .send({
          name: "Website Bot",
          model: "Llama 3",
          systemPrompt: "You are the website support assistant.",
          userId: "usage-user-webchat",
        });

      expect(res.statusCode).toBe(200);
      expect(res.body.connected).toBe(true);
      expect(res.body.channel).toBe("webchat");
      expect(typeof res.body.embedUrl).toBe("string");
      expect(res.body.embedUrl).toMatch(/\/embed\.js$/);
    });

    test("POST /api/bots/:id/webchat/message replies and creates usage record", async () => {
      const usageUserId = `usage_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const connect = await request(app)
        .post(`/api/bots/${botId}/channels/webchat`)
        .send({
          name: "Usage Bot",
          model: "Llama 3",
          systemPrompt: "Stay concise.",
          userId: usageUserId,
        });
      expect(connect.statusCode).toBe(200);

      const msg = await request(app)
        .post(`/api/bots/${botId}/webchat/message`)
        .send({
          message: "Hello from web widget",
          visitorId: "visitor-1",
        });
      expect(msg.statusCode).toBe(200);
      expect(typeof msg.body.reply).toBe("string");
      expect(msg.body.sessionId).toMatch(/^webchat-/);

      const usage = await request(app)
        .get(`/api/usage/users/${encodeURIComponent(usageUserId)}`)
        .set(withBearer(await getAdminToken(app, "admin123")));
      expect(usage.statusCode).toBe(200);
      expect(usage.body.userId).toBe(usageUserId);
      expect(usage.body.totalMessages).toBeGreaterThanOrEqual(1);
      expect(usage.body.channels.webchat.messages).toBeGreaterThanOrEqual(1);
    });

    test("GET /api/bots/:id/channel-connections returns standardized status rows", async () => {
      const res = await request(app).get(
        `/api/bots/${botId}/channel-connections`,
      );
      expect(res.statusCode).toBe(200);
      expect(Array.isArray(res.body.channels)).toBe(true);
      expect(res.body.channels.length).toBe(3);
      expect(res.body.channels.some((row) => row.channel === "telegram")).toBe(
        true,
      );
      expect(res.body.channels.some((row) => row.channel === "whatsapp")).toBe(
        true,
      );
      expect(res.body.channels.some((row) => row.channel === "webchat")).toBe(
        true,
      );
    });

    test("POST /api/bots/:id/channel-connections/telegram/connect starts tokenless wizard flow", async () => {
      telegramHandler.getTelegramBotStatus.mockReturnValueOnce({
        active: false,
        username: "",
        observedChats: 0,
      });
      telegramHandler.startTelegramGatewayBot.mockResolvedValueOnce({
        success: true,
        username: "sharp_connect_bot",
      });

      const res = await request(app)
        .post(`/api/bots/${botId}/channel-connections/telegram/connect`)
        .send({
          name: "Wizard Bot",
          model: "Llama 3",
          systemPrompt: "Stay helpful.",
        });

      expect(res.statusCode).toBe(200);
      expect(res.body.connection.status).toBe("connecting");
      expect(res.body.connection.metadata.shareUrl).toContain(
        "https://t.me/sharp_connect_bot",
      );
      expect(telegramHandler.startTelegramGatewayBot).toHaveBeenCalledTimes(1);
    });

    test("GET /api/bots/:id/channel-connections/whatsapp/groups lists groups for the bot session", async () => {
      WhatsApp.getWAStatus.mockReturnValueOnce({
        status: "connected",
        pairingCode: null,
        number: "15550000000",
      });
      WhatsApp.listWhatsAppGroups.mockResolvedValueOnce([
        {
          id: "120363000000000000@g.us",
          name: "Alpha Community",
        },
      ]);

      const res = await request(app).get(
        `/api/bots/${botId}/channel-connections/whatsapp/groups`,
      );

      expect(res.statusCode).toBe(200);
      expect(res.body.connected).toBe(true);
      expect(res.body.count).toBe(1);
      expect(res.body.groups[0].id).toBe("120363000000000000@g.us");
      expect(WhatsApp.listWhatsAppGroups).toHaveBeenCalledWith(botId);
    });

    test("GET /api/bots/:id/channel-connections/whatsapp/qr returns pending payload while QR is not ready", async () => {
      WhatsApp.getQrDataURL.mockResolvedValueOnce(null);
      WhatsApp.getWAStatus.mockReturnValueOnce({
        status: "loading",
        pairingCode: null,
        number: null,
      });

      const res = await request(app).get(
        `/api/bots/${botId}/channel-connections/whatsapp/qr`,
      );

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({
        qr: null,
        pending: true,
        status: "loading",
      });
      expect(WhatsApp.getQrDataURL).toHaveBeenCalledWith(botId);
      expect(WhatsApp.getWAStatus).toHaveBeenCalledWith(botId);
    });

    test("PUT /api/bots/:id/channel-connections/whatsapp/reply-scope stores allowed chat ids", async () => {
      const res = await request(app)
        .put(`/api/bots/${botId}/channel-connections/whatsapp/reply-scope`)
        .send({
          allowedChatIds: [
            "120363000000000000@g.us",
            "120363000000000001@g.us",
            "120363000000000000@g.us",
          ],
        });

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.connection.metadata.replyScope).toBe("allowed_chats");
      expect(res.body.connection.metadata.allowedChatIds).toEqual([
        "120363000000000000@g.us",
        "120363000000000001@g.us",
      ]);
    });

    test("webchat activity appears in the universal inbox", async () => {
      const connect = await request(app)
        .post(`/api/bots/${botId}/channel-connections/webchat/connect`)
        .send({
          name: "Inbox Bot",
          model: "Llama 3",
          systemPrompt: "Stay helpful.",
        });
      expect(connect.statusCode).toBe(200);
      expect(connect.body.connection.connected).toBe(true);

      const msg = await request(app)
        .post(`/api/bots/${botId}/webchat/message`)
        .send({
          message: "Hello from hosted web chat",
          visitorId: "preview-visitor",
        });
      expect(msg.statusCode).toBe(200);

      const inbox = await request(app).get(
        `/api/inbox?botId=${encodeURIComponent(botId)}`,
      );
      expect(inbox.statusCode).toBe(200);
      expect(inbox.body.count).toBeGreaterThanOrEqual(1);
      expect(inbox.body.conversations[0].channel).toBe("webchat");

      const thread = await request(app).get(
        `/api/inbox/${encodeURIComponent(inbox.body.conversations[0].id)}`,
      );
      expect(thread.statusCode).toBe(200);
      expect(
        thread.body.messages.some(
          (message) =>
            message.direction === "inbound" &&
            /Hello from hosted web chat/i.test(message.text),
        ),
      ).toBe(true);
    });

    test("POST /api/bots/:id/message validates message", async () => {
      const res = await request(app)
        .post(`/api/bots/${botId}/message`)
        .send({});
      expect(res.statusCode).toBe(400);
    });

    test("POST /api/bots/:id/message returns 500 when no Groq client is configured", async () => {
      const res = await request(app)
        .post(`/api/bots/${botId}/message`)
        .send({ message: "hello bot" });
      expect(res.statusCode).toBe(500);
      expect(typeof res.body.error).toBe("string");
    });

    test("DELETE /api/bots/:id removes bot", async () => {
      const del = await request(app).delete(`/api/bots/${botId}`);
      expect(del.statusCode).toBe(200);
      expect(del.body.deleted).toBe(true);

      const getDeleted = await request(app).get(`/api/bots/${botId}`);
      expect(getDeleted.statusCode).toBe(404);
    });

    test("bot routes return 404 for unknown bot id where expected", async () => {
      const unknownId = "no-such-bot-id";

      const getRes = await request(app).get(`/api/bots/${unknownId}`);
      expect(getRes.statusCode).toBe(404);

      const putRes = await request(app)
        .put(`/api/bots/${unknownId}`)
        .send({ name: "x" });
      expect(putRes.statusCode).toBe(404);

      const delRes = await request(app).delete(`/api/bots/${unknownId}`);
      expect(delRes.statusCode).toBe(404);

      const discordRes = await request(app)
        .post(`/api/bots/${unknownId}/channels/discord`)
        .send({ webhookUrl: "https://discord.com/api/webhooks/1/2" });
      expect(discordRes.statusCode).toBe(404);

      const slackRes = await request(app)
        .post(`/api/bots/${unknownId}/channels/slack`)
        .send({ token: "xoxb-123" });
      expect(slackRes.statusCode).toBe(404);
    });
  });

  describe("Marketplace", () => {
    test("GET /api/marketplace returns templates", async () => {
      const res = await request(app).get("/api/marketplace");
      expect(res.statusCode).toBe(200);
      expect(Array.isArray(res.body.templates)).toBe(true);
      expect(res.body.count).toBeGreaterThan(0);
    });

    test("GET /api/marketplace filters by category", async () => {
      const res = await request(app)
        .get("/api/marketplace")
        .query({ category: "support" });
      expect(res.statusCode).toBe(200);
      expect(res.body.templates.every((t) => t.category === "support")).toBe(
        true,
      );
    });

    test("GET /api/marketplace searches by q", async () => {
      const res = await request(app)
        .get("/api/marketplace")
        .query({ q: "code" });
      expect(res.statusCode).toBe(200);
      expect(res.body.templates.length).toBeGreaterThan(0);
      expect(res.body.templates.some((t) => /code/i.test(t.name))).toBe(true);
    });

    test("GET /api/marketplace includes social relay template", async () => {
      const res = await request(app)
        .get("/api/marketplace")
        .query({ q: "social relay" });
      expect(res.statusCode).toBe(200);
      expect(
        res.body.templates.some((t) => t.id === "social-relay-template"),
      ).toBe(true);
    });

    test("GET /api/marketplace includes exchange balance reporter template", async () => {
      const res = await request(app)
        .get("/api/marketplace")
        .query({ q: "coinstore" });
      expect(res.statusCode).toBe(200);
      expect(
        res.body.templates.some(
          (t) => t.id === "exchange-balance-reporter-template",
        ),
      ).toBe(true);
    });
  });

  describe("Auth", () => {
    const password = "StrongPass123!";
    let email;
    let token;

    test("POST /api/auth/register validates name", async () => {
      const res = await request(app)
        .post("/api/auth/register")
        .send({ email: uniqEmail(), password });
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toMatch(/Name is required/i);
    });

    test("POST /api/auth/register validates email", async () => {
      const res = await request(app)
        .post("/api/auth/register")
        .send({ name: "Test", email: "not-an-email", password });
      expect(res.statusCode).toBe(400);
    });

    test("POST /api/auth/register validates password length", async () => {
      const res = await request(app)
        .post("/api/auth/register")
        .send({ name: "Test", email: uniqEmail(), password: "123" });
      expect(res.statusCode).toBe(400);
    });

    test("POST /api/auth/register creates user", async () => {
      email = uniqEmail("register");
      const res = await request(app)
        .post("/api/auth/register")
        .send({ name: "Auth User", email, password });
      expect(res.statusCode).toBe(201);
      expect(res.body.token).toBeTruthy();
      expect(res.body.user.email).toBe(email.toLowerCase());
      token = res.body.token;
    });

    test("POST /api/auth/register prevents duplicate email", async () => {
      const res = await request(app)
        .post("/api/auth/register")
        .send({ name: "Auth User", email, password });
      expect(res.statusCode).toBe(409);
    });

    test("POST /api/auth/login validates required fields", async () => {
      const res = await request(app).post("/api/auth/login").send({ email });
      expect(res.statusCode).toBe(400);
    });

    test("POST /api/auth/login fails for unknown email", async () => {
      const res = await request(app)
        .post("/api/auth/login")
        .send({ email: uniqEmail("unknown"), password });
      expect(res.statusCode).toBe(401);
    });

    test("POST /api/auth/login fails for wrong password", async () => {
      const res = await request(app)
        .post("/api/auth/login")
        .send({ email, password: "wrong-password" });
      expect(res.statusCode).toBe(401);
    });

    test("POST /api/auth/login succeeds with correct credentials", async () => {
      const res = await request(app)
        .post("/api/auth/login")
        .send({ email, password });
      expect(res.statusCode).toBe(200);
      expect(res.body.token).toBeTruthy();
      token = res.body.token;
    });

    test("GET /api/auth/me requires authentication", async () => {
      const res = await request(app).get("/api/auth/me");
      expect(res.statusCode).toBe(401);
    });

    test("GET /api/auth/me returns current user for valid token", async () => {
      const res = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${token}`);
      expect(res.statusCode).toBe(200);
      expect(res.body.email).toBe(email.toLowerCase());
    });

    test("PUT /api/auth/me requires authentication", async () => {
      const res = await request(app).put("/api/auth/me").send({ name: "Nope" });
      expect(res.statusCode).toBe(401);
    });

    test("PUT /api/auth/me updates profile fields", async () => {
      const longBio = "x".repeat(900);
      const res = await request(app)
        .put("/api/auth/me")
        .set("Authorization", `Bearer ${token}`)
        .send({ name: "Updated Name", bio: longBio });

      expect(res.statusCode).toBe(200);
      expect(res.body.name).toBe("Updated Name");
      expect(res.body.bio.length).toBe(500);
    });

    test("POST /api/auth/logout invalidates token", async () => {
      const logout = await request(app)
        .post("/api/auth/logout")
        .set("Authorization", `Bearer ${token}`);
      expect(logout.statusCode).toBe(200);
      expect(logout.body.success).toBe(true);

      const meAfterLogout = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${token}`);
      expect(meAfterLogout.statusCode).toBe(401);
    });
  });

  describe("Admin APIs", () => {
    test("POST /api/admin/login rejects invalid password", async () => {
      const res = await request(app)
        .post("/api/admin/login")
        .send({ password: "wrong-password" });
      expect(res.statusCode).toBe(401);
    });

    test("POST /api/admin/login accepts default password", async () => {
      const token = await getAdminToken(app, "admin123");
      expect(token.length).toBeGreaterThan(20);
    });

    test("POST /api/admin/login returns 503 when default admin auth is disabled and no password is configured", async () => {
      const serviceAccount = {
        type: "service_account",
        project_id: "demo-project",
        private_key:
          "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n",
        client_email: "bot@demo-project.iam.gserviceaccount.com",
      };
      const rawServiceAccountEnv = Buffer.from(
        JSON.stringify(serviceAccount),
        "utf8",
      ).toString("base64");

      const { app: isolatedApp } = loadIsolatedServerWithFirestore({
        rawServiceAccountEnv,
        envOverrides: {
          ALLOW_DEFAULT_ADMIN_PASSWORD: "false",
          ADMIN_PASSWORD: undefined,
        },
      });

      const res = await request(isolatedApp)
        .post("/api/admin/login")
        .send({ password: "admin123" });

      expect(res.statusCode).toBe(503);
      expect(res.body.error).toMatch(/not configured/i);
    });

    test("GET /api/admin/me requires admin auth", async () => {
      const res = await request(app).get("/api/admin/me");
      expect(res.statusCode).toBe(401);
    });

    test("GET /api/admin/me returns admin session details", async () => {
      const adminToken = await getAdminToken(app, "admin123");
      const res = await request(app)
        .get("/api/admin/me")
        .set(withBearer(adminToken));
      expect(res.statusCode).toBe(200);
      expect(res.body.authenticated).toBe(true);
    });

    test("POST /api/admin/login reports non-default password when ADMIN_PASSWORD is configured", async () => {
      const serviceAccount = {
        type: "service_account",
        project_id: "demo-project",
        private_key:
          "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n",
        client_email: "bot@demo-project.iam.gserviceaccount.com",
      };
      const rawServiceAccountEnv = Buffer.from(
        JSON.stringify(serviceAccount),
        "utf8",
      ).toString("base64");

      const { app: isolatedApp } = loadIsolatedServerWithFirestore({
        rawServiceAccountEnv,
        envOverrides: {
          ADMIN_PASSWORD: "custom-admin-password",
        },
      });

      const res = await request(isolatedApp)
        .post("/api/admin/login")
        .send({ password: "custom-admin-password" });

      expect(res.statusCode).toBe(200);
      expect(res.body.usingDefaultPassword).toBe(false);
    });

    test("PUT /api/admin/password updates admin password", async () => {
      const adminToken = await getAdminToken(app, "admin123");
      const newPassword = "admin12345";
      const update = await request(app)
        .put("/api/admin/password")
        .set(withBearer(adminToken))
        .send({
          currentPassword: "admin123",
          newPassword,
        });

      expect(update.statusCode).toBe(200);
      expect(update.body.success).toBe(true);

      const oldLogin = await loginAdmin(app, "admin123");
      expect(oldLogin.statusCode).toBe(401);

      const newToken = await getAdminToken(app, newPassword);

      const rollback = await request(app)
        .put("/api/admin/password")
        .set(withBearer(newToken))
        .send({
          currentPassword: newPassword,
          newPassword: "admin123",
        });
      expect(rollback.statusCode).toBe(200);
    });

    test("GET /api/admin/usage/report returns filtered report", async () => {
      const adminToken = await getAdminToken(app, "admin123");
      const res = await request(app)
        .get("/api/admin/usage/report?preset=last7")
        .set(withBearer(adminToken));
      expect(res.statusCode).toBe(200);
      expect(res.body.range).toBeDefined();
      expect(res.body.totals).toBeDefined();
      expect(Array.isArray(res.body.timeline)).toBe(true);
      expect(Array.isArray(res.body.topUsers)).toBe(true);
    });
  });

  describe("Usage APIs", () => {
    let adminToken;

    beforeAll(async () => {
      adminToken = await getAdminToken(app, "admin123");
    });

    test("GET /api/usage/overview rejects unauthenticated users", async () => {
      const res = await request(app).get("/api/usage/overview");
      expect(res.statusCode).toBe(401);
    });

    test("GET /api/usage/overview returns aggregate totals for admin", async () => {
      const res = await request(app)
        .get("/api/usage/overview")
        .set(withBearer(adminToken));
      expect(res.statusCode).toBe(200);
      expect(typeof res.body.users).toBe("number");
      expect(typeof res.body.totalMessages).toBe("number");
      expect(Array.isArray(res.body.topUsers)).toBe(true);
      expect(["local", "firestore"]).toContain(res.body.source);
    });

    test("GET /api/usage/users returns list for admin", async () => {
      const res = await request(app)
        .get("/api/usage/users?limit=50")
        .set(withBearer(adminToken));
      expect(res.statusCode).toBe(200);
      expect(Array.isArray(res.body.users)).toBe(true);
      expect(typeof res.body.count).toBe("number");
      expect(["local", "firestore"]).toContain(res.body.source);
    });

    test("GET /api/usage/users/:userId returns 404 for unknown user for admin", async () => {
      const res = await request(app)
        .get(`/api/usage/users/${uniqId("missing")}`)
        .set(withBearer(adminToken));
      expect(res.statusCode).toBe(404);
    });
  });

  describe("Usage Firestore Integration", () => {
    test("loads Firestore with base64-encoded GOOGLE_SERVICE_ACCOUNT_JSON", async () => {
      const serviceAccount = {
        type: "service_account",
        project_id: "demo-project",
        private_key:
          "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n",
        client_email: "bot@demo-project.iam.gserviceaccount.com",
      };
      const rawServiceAccountEnv = Buffer.from(
        JSON.stringify(serviceAccount),
        "utf8",
      ).toString("base64");

      const usageDoc = {
        userId: "firestore_user_1",
        totalMessages: 12,
        totalInputChars: 120,
        totalOutputChars: 240,
        channels: {
          webchat: { messages: 12, inputChars: 120, outputChars: 240 },
        },
        bots: {},
        models: {},
        recent: [],
        firstSeenAt: Date.now() - 1000,
        lastSeenAt: Date.now(),
      };

      const { app: isolatedApp, adminMock } = loadIsolatedServerWithFirestore({
        rawServiceAccountEnv,
        initialUsageDocs: [usageDoc],
      });

      expect(adminMock.initializeApp).toHaveBeenCalledTimes(1);
      expect(adminMock.credential.cert).toHaveBeenCalledTimes(1);

      const adminToken = await getAdminToken(isolatedApp, "admin123");

      const overview = await request(isolatedApp)
        .get("/api/usage/overview")
        .set(withBearer(adminToken));
      expect(overview.statusCode).toBe(200);
      expect(overview.body.source).toBe("firestore");
      expect(overview.body.totalMessages).toBeGreaterThanOrEqual(12);

      const users = await request(isolatedApp)
        .get("/api/usage/users?limit=5")
        .set(withBearer(adminToken));
      expect(users.statusCode).toBe(200);
      expect(users.body.source).toBe("firestore");
      expect(
        users.body.users.some((u) => u.userId === "firestore_user_1"),
      ).toBe(true);
    });

    test("loads a named Firestore database when FIREBASE_FIRESTORE_DATABASE_ID is set", async () => {
      const serviceAccount = {
        type: "service_account",
        project_id: "demo-project",
        private_key:
          "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n",
        client_email: "bot@demo-project.iam.gserviceaccount.com",
      };
      const rawServiceAccountEnv = Buffer.from(
        JSON.stringify(serviceAccount),
        "utf8",
      ).toString("base64");

      const { adminMock, getFirestoreMock } = loadIsolatedServerWithFirestore({
        rawServiceAccountEnv,
        firestoreDatabaseId: "sharpclaw",
      });

      expect(adminMock.initializeApp).toHaveBeenCalledTimes(1);
      expect(getFirestoreMock).toHaveBeenCalledWith(
        adminMock.initializeApp.mock.results[0].value,
        "sharpclaw",
      );
    });
  });

  describe("Wallet Polygon Token Rewards", () => {
    test("POST /api/wallet/create grants the configured Polygon token once", async () => {
      const serviceAccount = {
        type: "service_account",
        project_id: "demo-project",
        private_key:
          "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n",
        client_email: "bot@demo-project.iam.gserviceaccount.com",
      };
      const rawServiceAccountEnv = Buffer.from(
        JSON.stringify(serviceAccount),
        "utf8",
      ).toString("base64");
      const createSmartWallet = jest.fn(async () => ({
        smartAccountAddress: "0x1234567890abcdef1234567890abcdef12345678",
        ownerAddress: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
        ownerPrivateKey:
          "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ownerKeySource: "generated",
        ownerKeyVersion: 2,
        chain: "polygon",
        chainId: 137,
        type: "LightAccount",
        standard: "ERC-4337",
      }));
      const firebaseToken = "firebase-wallet-token";
      const userId = "wallet_user_1";
      const rewardEnv = {
        POLYGON_REWARD_TOKEN_SYMBOL: "USDC",
        POLYGON_REWARD_TOKEN_AMOUNT: "25",
        POLYGON_REWARD_TOKEN_CONTRACT_ADDRESS:
          "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",
        POLYGON_REWARD_TOKEN_DECIMALS: "6",
        POLYGON_REWARD_CHAIN: "polygon",
        POLYGON_REWARD_CHAIN_ID: "137",
      };

      const { app: isolatedApp, getDocData } = loadIsolatedServerWithFirestore({
        rawServiceAccountEnv,
        initialCollections: {
          users: [
            {
              id: userId,
              email: "wallet@example.com",
            },
          ],
        },
        decodedTokens: {
          [firebaseToken]: {
            uid: userId,
            email: "wallet@example.com",
          },
        },
        alchemyWalletMock: {
          createSmartWallet,
        },
        envOverrides: rewardEnv,
      });

      await withTemporaryEnv(rewardEnv, async () => {
        const first = await request(isolatedApp)
          .post("/api/wallet/create")
          .set("Authorization", `Bearer ${firebaseToken}`)
          .send({});

        expect(first.statusCode).toBe(200);
        expect(first.body.existing).toBe(false);
        expect(first.body.wallet.smartAccountAddress).toBeTruthy();
        expect(first.body.reward.granted).toBe(true);
        expect(first.body.reward.amount).toBe(25);
        expect(first.body.reward.token).toBe("USDC");
        expect(first.body.reward.contractAddress).toBe(
          "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",
        );
        expect(first.body.reward.decimals).toBe(6);

        const storedAfterFirst = getDocData("users", userId);
        const storedSecretAfterFirst = getDocData("userWalletSecrets", userId);
        expect(storedAfterFirst.tokenBalances.USDC).toBe(25);
        expect(
          storedAfterFirst.tokenGrants.polygon_usdc_wallet_signup_bonus_v1
            .amount,
        ).toBe(25);
        expect(storedSecretAfterFirst.encryptedOwnerPrivateKey).toBeTruthy();
        expect(storedSecretAfterFirst.ownerKeySource).toBe("generated");
        expect(storedSecretAfterFirst.ownerKeyVersion).toBe(2);

        const second = await request(isolatedApp)
          .post("/api/wallet/create")
          .set("Authorization", `Bearer ${firebaseToken}`)
          .send({});

        expect(second.statusCode).toBe(200);
        expect(second.body.existing).toBe(true);
        expect(second.body.reward.granted).toBe(false);
        expect(second.body.reward.alreadyGranted).toBe(true);
        expect(getDocData("users", userId).tokenBalances.USDC).toBe(25);
        expect(createSmartWallet).toHaveBeenCalledTimes(1);
      });
    });

    test("backfill grants the configured Polygon token without double-crediting", async () => {
      const { adminMock, getDocData } = createFirestoreAdminMock({
        initialCollections: {
          users: [
            {
              id: "wallet_bonus_new",
              email: "new@example.com",
              wallet: {
                smartAccountAddress:
                  "0x1111111111111111111111111111111111111111",
                chain: "polygon",
              },
            },
            {
              id: "wallet_bonus_existing",
              email: "existing@example.com",
              wallet: {
                smartAccountAddress:
                  "0x2222222222222222222222222222222222222222",
                chain: "polygon",
              },
              tokenBalances: {
                MYTOKEN: 50,
              },
              tokenGrants: {
                polygon_mytoken_wallet_signup_bonus_v1: {
                  token: "MYTOKEN",
                  amount: 50,
                  grantedAt: 123,
                },
              },
            },
            {
              id: "wallet_bonus_none",
              email: "none@example.com",
            },
          ],
        },
      });

      const summary = await withTemporaryEnv(
        {
          POLYGON_REWARD_TOKEN_SYMBOL: "MYTOKEN",
          POLYGON_REWARD_TOKEN_AMOUNT: "50",
          POLYGON_REWARD_CHAIN: "polygon",
          POLYGON_REWARD_CHAIN_ID: "137",
        },
        () =>
          backfillExistingPolygonWalletTokenBonus({
            firestoreDb: adminMock.firestore(),
          }),
      );

      expect(summary.scanned).toBe(3);
      expect(summary.eligible).toBe(2);
      expect(summary.granted).toBe(1);
      expect(summary.alreadyGranted).toBe(1);
      expect(summary.skippedNoWallet).toBe(1);
      expect(summary.failed).toBe(0);
      expect(summary.token).toBe("MYTOKEN");
      expect(
        getDocData("users", "wallet_bonus_new").tokenBalances.MYTOKEN,
      ).toBe(50);
      expect(
        getDocData("users", "wallet_bonus_existing").tokenBalances.MYTOKEN,
      ).toBe(50);
    });
  });

  describe("Sharp Rewards Payments", () => {
    test("POST /api/sharp/rewards/purchase transfers SHARP and credits points", async () => {
      const serviceAccount = {
        type: "service_account",
        project_id: "demo-project",
        private_key:
          "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n",
        client_email: "bot@demo-project.iam.gserviceaccount.com",
      };
      const rawServiceAccountEnv = Buffer.from(
        JSON.stringify(serviceAccount),
        "utf8",
      ).toString("base64");
      const firebaseToken = "firebase-sharp-token";
      const userId = "sharp_rewards_user_1";
      const sendUserOperation = jest.fn(async () => "0xuserop");
      const waitForUserOperationTransaction = jest.fn(async () => "0xfeedbeef");
      const readContract = jest.fn(async () => 5_000000000000000000n);
      const derivePrivateKey = jest.fn(
        () =>
          "0x1111111111111111111111111111111111111111111111111111111111111111",
      );

      const { app: isolatedApp, getDocData } = loadIsolatedServerWithFirestore({
        rawServiceAccountEnv,
        initialCollections: {
          users: [
            {
              id: userId,
              email: "sharp@example.com",
            },
          ],
        },
        decodedTokens: {
          [firebaseToken]: {
            uid: userId,
            email: "sharp@example.com",
          },
        },
        alchemyWalletMock: {
          createSmartWallet: jest.fn(async () => ({
            smartAccountAddress: "0x1234567890abcdef1234567890abcdef12345678",
            ownerAddress: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
            ownerPrivateKey:
              "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            ownerKeySource: "generated",
            ownerKeyVersion: 2,
            chain: "polygon",
            chainId: 137,
            type: "LightAccount",
            standard: "ERC-4337",
          })),
          createSmartWalletClient: jest.fn(async () => ({
            client: { sendUserOperation, waitForUserOperationTransaction },
            smartAccountAddress: "0x1234567890abcdef1234567890abcdef12345678",
            ownerAddress: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
            chain: "polygon",
            chainId: 137,
          })),
          createSmartWalletClientFromPrivateKey: jest.fn(async () => ({
            client: { sendUserOperation, waitForUserOperationTransaction },
            smartAccountAddress: "0x1234567890abcdef1234567890abcdef12345678",
            ownerAddress: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
            chain: "polygon",
            chainId: 137,
          })),
          derivePrivateKey,
          getPolygonPublicClient: jest.fn(async () => ({
            readContract,
          })),
        },
        envOverrides: {
          POLYGON_REWARD_TOKEN_CONTRACT_ADDRESS:
            "0x1111111111111111111111111111111111111111",
          POLYGON_REWARD_TREASURY_ADDRESS:
            "0x2222222222222222222222222222222222222222",
          POLYGON_REWARD_TOKEN_DECIMALS: "18",
          POLYGON_REWARD_POINTS_PER_TOKEN: "200",
        },
      });

      await withTemporaryEnv(
        {
          POLYGON_REWARD_TOKEN_CONTRACT_ADDRESS:
            "0x1111111111111111111111111111111111111111",
          POLYGON_REWARD_TREASURY_ADDRESS:
            "0x2222222222222222222222222222222222222222",
          POLYGON_REWARD_TOKEN_DECIMALS: "18",
          POLYGON_REWARD_POINTS_PER_TOKEN: "200",
        },
        async () => {
          const res = await request(isolatedApp)
            .post("/api/sharp/rewards/purchase")
            .set("Authorization", `Bearer ${firebaseToken}`)
            .send({ sharpAmount: "1.25" });

          expect(res.statusCode).toBe(200);
          expect(res.body.purchase.points).toBe(250);
          expect(res.body.purchase.txHash).toBe("0xfeedbeef");
          expect(res.body.purchase.explorerUrl).toBe(
            "https://polygonscan.com/tx/0xfeedbeef",
          );
          expect(sendUserOperation).toHaveBeenCalledTimes(1);
          expect(waitForUserOperationTransaction).toHaveBeenCalledTimes(1);
          expect(readContract).toHaveBeenCalledTimes(1);
          expect(derivePrivateKey).not.toHaveBeenCalled();
          expect(getDocData("users", userId).sharpRewards.pointsBalance).toBe(
            250,
          );
          expect(
            getDocData("users", userId).sharpRewards.totalPointsPurchased,
          ).toBe(250);
          expect(getDocData("userWalletSecrets", userId).ownerKeySource).toBe(
            "generated",
          );
        },
      );
    });

    test("POST /api/sharp/rewards/pay-service spends points and tracks usage", async () => {
      const serviceAccount = {
        type: "service_account",
        project_id: "demo-project",
        private_key:
          "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n",
        client_email: "bot@demo-project.iam.gserviceaccount.com",
      };
      const rawServiceAccountEnv = Buffer.from(
        JSON.stringify(serviceAccount),
        "utf8",
      ).toString("base64");
      const firebaseToken = "firebase-sharp-service-token";
      const userId = "sharp_rewards_user_2";

      const { app: isolatedApp, getDocData } = loadIsolatedServerWithFirestore({
        rawServiceAccountEnv,
        initialCollections: {
          users: [
            {
              id: userId,
              email: "sharp-service@example.com",
              sharpRewards: {
                pointsBalance: 700,
                totalPointsPurchased: 700,
                totalPointsSpent: 0,
                serviceUsage: {},
              },
            },
          ],
        },
        decodedTokens: {
          [firebaseToken]: {
            uid: userId,
            email: "sharp-service@example.com",
          },
        },
      });

      const res = await request(isolatedApp)
        .post("/api/sharp/rewards/pay-service")
        .set("Authorization", `Bearer ${firebaseToken}`)
        .send({ serviceId: "premium_model_pack", quantity: 1 });

      expect(res.statusCode).toBe(200);
      expect(res.body.payment.totalPointsCost).toBe(250);
      expect(res.body.service.id).toBe("premium_model_pack");
      expect(getDocData("users", userId).sharpRewards.pointsBalance).toBe(450);
      expect(getDocData("users", userId).sharpRewards.totalPointsSpent).toBe(
        250,
      );
      expect(
        getDocData("users", userId).sharpRewards.serviceUsage
          .premium_model_pack,
      ).toBe(1);
    });
  });

  describe("Routing Fallbacks", () => {
    test("GET unknown API route returns JSON 404", async () => {
      const res = await request(app).get("/api/route-that-does-not-exist");
      expect(res.statusCode).toBe(404);
      expect(res.body.error).toMatch(/Route not found/i);
    });

    test("GET /index.html redirects to canonical /", async () => {
      const res = await request(app).get("/index.html");
      expect(res.statusCode).toBe(301);
      expect(res.headers.location).toBe("/");
    });

    test("GET /sharp-token.html redirects to canonical /sharp-token", async () => {
      const res = await request(app).get("/sharp-token.html");
      expect(res.statusCode).toBe(301);
      expect(res.headers.location).toBe("/sharp-token");
    });

    test("canonical redirect preserves query string", async () => {
      const res = await request(app).get(
        "/marketplace.html?category=support&q=bot",
      );
      expect(res.statusCode).toBe(301);
      expect(res.headers.location).toBe("/marketplace?category=support&q=bot");
    });

    test("GET extensionless page resolves to matching .html file", async () => {
      const res = await request(app).get("/marketplace");
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toMatch(/html/);
    });

    test("GET unknown non-API route returns frontend index", async () => {
      const res = await request(app).get("/totally-unknown-page");
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toMatch(/html/);
    });
  });
});
