"use strict";

const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
const qrcode = require("qrcode");
const path = require("path");
const fs = require("fs");

const DEFAULT_BOT_ID = "default";
const sessionsByBotId = new Map();

function normalizeBotId(value) {
  const safe = String(value || "").trim();
  return safe || DEFAULT_BOT_ID;
}

function resolveInitArgs(first, second) {
  if (typeof first === "function") {
    return { botId: DEFAULT_BOT_ID, aiCallback: first };
  }
  if (typeof first === "string" && typeof second === "function") {
    return { botId: normalizeBotId(first), aiCallback: second };
  }
  return {
    botId: normalizeBotId(first),
    aiCallback: typeof second === "function" ? second : null,
  };
}

function resolveBotAndNumber(first, second) {
  if (second !== undefined) {
    return {
      botId: normalizeBotId(first),
      number: String(second || "").trim(),
    };
  }
  return {
    botId: DEFAULT_BOT_ID,
    number: String(first || "").trim(),
  };
}

function resolveBotAndPost(first, second) {
  if (typeof first === "string" && second && typeof second === "object") {
    return {
      botId: normalizeBotId(first),
      post: second,
    };
  }
  return {
    botId: DEFAULT_BOT_ID,
    post: first && typeof first === "object" ? first : {},
  };
}

function ensureState(botId) {
  const safeBotId = normalizeBotId(botId);
  if (!sessionsByBotId.has(safeBotId)) {
    sessionsByBotId.set(safeBotId, {
      botId: safeBotId,
      client: null,
      currentQr: null,
      pairingCode: null,
      status: "disconnected",
      aiCallback: null,
      reconnectTimer: null,
      outboundEchoes: new Map(),
    });
  }
  return sessionsByBotId.get(safeBotId);
}

function clearReconnectTimer(state) {
  if (state?.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
}

function sessionFolderForBot(botId) {
  const safeBotId = normalizeBotId(botId);
  return path.join(
    __dirname,
    "sessions",
    `session-sharpclaw-session-${safeBotId}`,
  );
}

async function ensurePairingCodeHook(client) {
  const page = client?.pupPage;
  if (!page || typeof page.evaluate !== "function") return;

  try {
    await page.evaluate(() => {
      if (typeof window.onCodeReceivedEvent !== "function") {
        window.onCodeReceivedEvent = (code) => code;
      }
    });
  } catch (err) {
    console.error("WA pairing hook setup failed:", err.message);
  }
}

async function requestPairingCodeFromPage(client, phoneNumber) {
  const page = client?.pupPage;
  if (!page || typeof page.evaluate !== "function") {
    return client.requestPairingCode(phoneNumber);
  }

  return await page.evaluate(async (safePhoneNumber) => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const describeError = (err) => {
      if (!err) return "";
      if (typeof err === "string") return err.trim();
      if (typeof err?.message === "string" && err.message.trim()) {
        return err.message.trim();
      }

      const details = {};
      for (const key of [
        "name",
        "code",
        "status",
        "statusCode",
        "reason",
        "error",
        "message",
      ]) {
        if (
          err[key] !== undefined &&
          err[key] !== null &&
          String(err[key]).trim()
        ) {
          details[key] = String(err[key]).trim();
        }
      }

      if (Object.keys(details).length) {
        return Object.entries(details)
          .map(([key, value]) => `${key}:${value}`)
          .join(", ");
      }

      try {
        const serialized = JSON.stringify(err);
        if (serialized && serialized !== "{}") return serialized;
      } catch {}

      return String(err).trim();
    };

    const waitForValue = async (
      getValue,
      timeoutMs = 15000,
      intervalMs = 250,
    ) => {
      const expiresAt = Date.now() + timeoutMs;
      while (Date.now() < expiresAt) {
        const value = getValue();
        if (value) return value;
        await wait(intervalMs);
      }
      return null;
    };

    const waitForLoginState = async () => {
      const expiresAt = Date.now() + 15000;
      while (Date.now() < expiresAt) {
        const state = window.AuthStore?.AppState?.state || "";
        if (state === "UNPAIRED" || state === "UNPAIRED_IDLE") {
          return state;
        }
        if (
          state &&
          state !== "OPENING" &&
          state !== "UNLAUNCHED" &&
          state !== "PAIRING"
        ) {
          throw new Error(`unsupported_app_state:${state}`);
        }
        await wait(250);
      }
      throw new Error("pairing_not_ready");
    };

    const authStore = await waitForValue(() =>
      window.AuthStore && window.AuthStore.AppState ? window.AuthStore : null,
    );
    if (!authStore) {
      throw new Error("missing_auth_store");
    }

    await waitForLoginState();

    const pairingUtils = await waitForValue(
      () => window.AuthStore?.PairingCodeLinkUtils || null,
    );
    if (!pairingUtils) {
      throw new Error("pairing_utils_unavailable");
    }

    if (window.codeInterval) {
      clearInterval(window.codeInterval);
      window.codeInterval = null;
    }

    if (typeof window.onCodeReceivedEvent !== "function") {
      window.onCodeReceivedEvent = (code) => code;
    }

    pairingUtils.setPairingType("ALT_DEVICE_LINKING");
    await pairingUtils.initializeAltDeviceLinking();

    try {
      const code = await pairingUtils.startAltLinkingFlow(
        safePhoneNumber,
        true,
      );
      return window.onCodeReceivedEvent(code);
    } catch (firstErr) {
      try {
        const code = await pairingUtils.startAltLinkingFlow(
          safePhoneNumber,
          false,
        );
        return window.onCodeReceivedEvent(code);
      } catch (secondErr) {
        const fallbackMessage =
          describeError(secondErr) || describeError(firstErr) || "";
        throw new Error(
          fallbackMessage
            ? `pairing_flow_failed:${fallbackMessage}`
            : "pairing_flow_failed",
        );
      }
    }
  }, phoneNumber);
}

async function getPairingReadiness(client) {
  const page = client?.pupPage;
  if (!page || typeof page.evaluate !== "function") {
    return {
      ready: true,
      state: "",
      hasAuthStore: false,
      hasPairingUtils: false,
    };
  }

  try {
    return await page.evaluate(async () => {
      const authStore = window.AuthStore;
      if (!authStore || !authStore.AppState) {
        return {
          ready: false,
          state: "missing_auth_store",
          hasAuthStore: false,
          hasPairingUtils: false,
        };
      }

      let state = authStore.AppState.state;
      if (
        state === "OPENING" ||
        state === "UNLAUNCHED" ||
        state === "PAIRING"
      ) {
        await new Promise((resolve) => {
          const timeout = setTimeout(resolve, 10000);
          authStore.AppState.on(
            "change:state",
            function waitTillReady(_appState, nextState) {
              if (
                nextState !== "OPENING" &&
                nextState !== "UNLAUNCHED" &&
                nextState !== "PAIRING"
              ) {
                clearTimeout(timeout);
                authStore.AppState.off("change:state", waitTillReady);
                resolve();
              }
            },
          );
        });
      }

      state = authStore.AppState.state;
      return {
        ready: state === "UNPAIRED" || state === "UNPAIRED_IDLE",
        state,
        hasAuthStore: true,
        hasPairingUtils: Boolean(authStore.PairingCodeLinkUtils),
      };
    });
  } catch (err) {
    return {
      ready: false,
      state: "readiness_check_failed",
      hasAuthStore: false,
      hasPairingUtils: false,
      error: err.message,
    };
  }
}

function normalizePairingRequestError(err, readiness = {}) {
  const rawMessage = String(err?.message || err || "").trim();
  if (readiness.state === "missing_auth_store") {
    return "WhatsApp is still loading. Wait for the QR screen to appear, then request the phone code again.";
  }
  if (readiness.state === "unsupported_app_state:CONNECTED") {
    return "WhatsApp is already linked in this browser session. Disconnect it first if you want to pair a different number.";
  }
  if (readiness.ready === false) {
    return "WhatsApp is not ready for phone-number pairing yet. Wait for the login screen, then try again.";
  }
  if (!readiness.hasPairingUtils) {
    return "This WhatsApp Web session does not support phone-number pairing right now. Use the QR option or refresh the session.";
  }
  if (
    rawMessage === "missing_auth_store" ||
    rawMessage === "pairing_not_ready" ||
    /missing_auth_store/i.test(rawMessage)
  ) {
    return "WhatsApp is still loading. Wait for the QR screen to appear, then request the phone code again.";
  }
  if (
    rawMessage === "pairing_utils_unavailable" ||
    /pairing_utils_unavailable/i.test(rawMessage)
  ) {
    return "This WhatsApp Web session does not support phone-number pairing right now. Use the QR option or refresh the session.";
  }
  if (
    /unsupported_app_state:/i.test(rawMessage) ||
    /unsupported app state/i.test(rawMessage)
  ) {
    return "WhatsApp is not on the phone-linking screen yet. Wait for the login screen, then try again.";
  }
  if (
    rawMessage === "t: t" ||
    rawMessage === "[object Object]" ||
    /Execution context was destroyed/i.test(rawMessage) ||
    /pairing_flow_failed/i.test(rawMessage)
  ) {
    return "WhatsApp could not generate a phone-number pairing code right now. Wait for the login screen to stabilize, then try again, or use the QR option.";
  }
  return rawMessage || "Failed to generate pairing code.";
}

async function destroyExistingClient(state) {
  clearReconnectTimer(state);
  if (!state?.client) return;
  try {
    await state.client.destroy().catch(() => {});
  } catch {}
  state.client = null;
}

function getOutboundEchoKey(chatId = "", text = "") {
  const safeChatId = String(chatId || "").trim();
  const safeBody = String(text || "").trim();
  if (!safeChatId || !safeBody) return "";
  return `${safeChatId}::${safeBody}`;
}

function pruneOutboundEchoes(state, now = Date.now()) {
  if (!state?.outboundEchoes) return;
  for (const [key, expiresAt] of state.outboundEchoes.entries()) {
    if (Number(expiresAt) <= now) {
      state.outboundEchoes.delete(key);
    }
  }
}

function rememberOutboundEcho(state, chatId = "", text = "") {
  const key = getOutboundEchoKey(chatId, text);
  if (!key || !state?.outboundEchoes) return;
  pruneOutboundEchoes(state);
  state.outboundEchoes.set(key, Date.now() + 30 * 1000);
}

function shouldIgnoreOwnOutboundEcho(state, msg = {}) {
  if (!msg?.fromMe || !state?.outboundEchoes) return false;
  const chatId = String(msg.to || msg.from || "").trim();
  const key = getOutboundEchoKey(chatId, msg.body);
  if (!key) return false;
  pruneOutboundEchoes(state);
  if (!state.outboundEchoes.has(key)) return false;
  state.outboundEchoes.delete(key);
  return true;
}

function isUnavailableCiphertextMessage(msg = {}) {
  const type = String(msg?.type || "")
    .trim()
    .toLowerCase();
  const body = String(msg?.body || "")
    .trim()
    .toLowerCase();
  if (type === "ciphertext") return true;
  return (
    body === "waiting for this message. check your phone." ||
    body === "waiting for message"
  );
}

async function deliverInboundReply(state, msg, inbound, response) {
  const replyText = String(response || "").trim();
  if (!replyText) return;
  const chatId = String(
    inbound?.meta?.chatId || msg?.from || msg?.to || "",
  ).trim();
  rememberOutboundEcho(state, chatId, replyText);

  if (inbound.chat && typeof inbound.chat.sendStateTyping === "function") {
    try {
      await inbound.chat.sendStateTyping();
    } catch (err) {
      console.warn("WA typing indicator failed:", err.message);
    }
  }

  try {
    await msg.reply(replyText);
    return;
  } catch (err) {
    if (!chatId || !state?.client) {
      throw err;
    }
    console.warn("WA reply failed, falling back to sendMessage:", err.message);
    await state.client.sendMessage(chatId, replyText);
  }
}

async function initWhatsApp(first, second) {
  const { botId, aiCallback } = resolveInitArgs(first, second);
  const state = ensureState(botId);

  if (aiCallback) {
    state.aiCallback = aiCallback;
  }

  if (state.client && state.status !== "disconnected") {
    return state;
  }

  if (state.client && state.status === "disconnected") {
    await destroyExistingClient(state);
  }

  state.status = "loading";
  state.currentQr = null;
  state.pairingCode = null;
  console.log(`WA[${botId}]: Initializing...`);

  const client = new Client({
    authStrategy: new LocalAuth({
      clientId: `sharpclaw-session-${botId}`,
      dataPath: path.join(__dirname, "sessions"),
    }),
    webVersionCache: {
      type: "remote",
      remotePath:
        "https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/2.2412.54.html",
    },
    puppeteer: {
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-extensions",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-software-rasterizer",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--no-first-run",
        "--no-zygote",
        "--mute-audio",
      ],
    },
  });

  state.client = client;

  client.on("qr", (qr) => {
    state.currentQr = qr;
    state.status = "qr";
    console.log(`WA[${botId}]: QR received`);
  });

  client.on("ready", async () => {
    state.currentQr = null;
    state.pairingCode = null;
    state.status = "connected";
    console.log(`WA[${botId}]: Client is ready`);

    try {
      if (client.info && client.info.wid) {
        const myNumber = client.info.wid._serialized;
        await client.sendMessage(
          myNumber,
          "🚀 *SharpClaw Bot is online!*\n\nThis is a self-message to start our conversation. You can now chat with me here, and I will reply using your configured AI brain.",
        );
      }
    } catch (err) {
      console.error(`WA[${botId}]: Could not send welcome message`, err);
    }
  });

  client.on("authenticated", () => {
    console.log(`WA[${botId}]: Authenticated`);
  });

  client.on("auth_failure", (msg) => {
    console.error(`WA[${botId}]: Auth failure`, msg);
    state.status = "disconnected";
  });

  client.on("message_create", async (msg) => {
    if (shouldIgnoreOwnOutboundEcho(state, msg)) return;
    if (isUnavailableCiphertextMessage(msg)) return;
    if (msg.fromMe) {
      const chatId = String(msg.to || msg.from || "").trim();
      const isSelfChat =
        String(msg.to || "").trim() === String(msg.from || "").trim();
      const isGroupChat = chatId.endsWith("@g.us");
      if (!isSelfChat && !isGroupChat) return;
    }
    if (
      String(msg.body || "").includes("SharpClaw Bot is online!") ||
      String(msg.body || "").includes("AI provider not available")
    ) {
      return;
    }

    try {
      const inbound = await getInboundMessageContext(msg);
      if (!["direct", "group"].includes(inbound.meta.chatType)) return;

      let response = "";
      if (state.aiCallback) {
        response = await state.aiCallback(
          msg.body,
          inbound.senderId,
          inbound.meta,
        );
      }

      if (response) {
        await deliverInboundReply(state, msg, inbound, response);
      }
    } catch (err) {
      console.error(`WA[${botId}] AI callback error:`, err.message);
    }
  });

  client.on("disconnected", (reason) => {
    console.log(`WA[${botId}]: Disconnected`, reason);
    state.status = "disconnected";
    state.currentQr = null;
    clearReconnectTimer(state);
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      if (state.status === "disconnected" && state.client) {
        state.client
          .initialize()
          .catch((err) =>
            console.error(`WA[${botId}] Re-init error:`, err.message),
          );
      }
    }, 5000);
    if (typeof state.reconnectTimer.unref === "function") {
      state.reconnectTimer.unref();
    }
  });

  try {
    await client.initialize();
  } catch (err) {
    console.error(`WA[${botId}] Initialization failed:`, err.message);
    state.status = "disconnected";
  }

  return state;
}

async function getQrDataURL(botId = DEFAULT_BOT_ID) {
  const state = ensureState(botId);
  if (!state.currentQr) return null;
  try {
    return await qrcode.toDataURL(state.currentQr);
  } catch (err) {
    console.error("QR Generate Error:", err);
    return null;
  }
}

async function requestPairingCode(first, second) {
  const { botId, number } = resolveBotAndNumber(first, second);
  const state = ensureState(botId);
  if (!state.client) return { error: "Client not initialized" };
  const digits = number.replace(/\D/g, "");
  if (digits.length < 10) {
    return {
      error:
        "Enter your full phone number with country code, for example 15551234567.",
    };
  }
  if (state.status === "connected") {
    return {
      error:
        "WhatsApp is already connected for this bot. Disconnect it first if you want to link a different device.",
    };
  }
  try {
    await ensurePairingCodeHook(state.client);
    const readiness = await getPairingReadiness(state.client);
    if (!readiness.ready) {
      return {
        error: normalizePairingRequestError(
          new Error("Pairing not ready"),
          readiness,
        ),
      };
    }
    state.pairingCode = await requestPairingCodeFromPage(state.client, digits);
    return { code: state.pairingCode };
  } catch (err) {
    const readiness = await getPairingReadiness(state.client);
    const message = normalizePairingRequestError(err, readiness);
    console.error(`WA[${botId}] Pairing code request failed:`, err);
    return { error: message };
  }
}

function getWAStatus(botId = DEFAULT_BOT_ID) {
  const state = ensureState(botId);
  return {
    status: state.status,
    pairingCode: state.pairingCode,
    number:
      state.client && state.client.info ? state.client.info.wid.user : null,
  };
}

function extractWhatsAppIdServer(value = "") {
  const text = String(value || "").trim();
  const atIndex = text.indexOf("@");
  return atIndex >= 0 ? text.slice(atIndex + 1) : "";
}

function normalizeWhatsAppChatId(value = "", fallbackServer = "") {
  const text = String(value || "").trim();
  if (!text) return "";
  if (text.includes("@")) return text;
  const server = String(fallbackServer || "").trim();
  return server ? `${text}@${server}` : text;
}

function getSerializedChatId(chat = null, fallback = "") {
  if (!chat) {
    return normalizeWhatsAppChatId(fallback, extractWhatsAppIdServer(fallback));
  }
  const rawId =
    typeof chat.id === "object"
      ? chat.id?._serialized ||
        chat.id?.user ||
        chat.wid?._serialized ||
        chat.wid?.user ||
        chat.groupMetadata?.id?._serialized ||
        chat.groupMetadata?.id?.user ||
        ""
      : chat.id || chat.wid?._serialized || chat.wid?.user || "";
  const rawServer =
    (typeof chat.id === "object"
      ? chat.id?.server || chat.id?._server || ""
      : "") ||
    chat.wid?.server ||
    chat.groupMetadata?.id?.server ||
    (chat.isGroup === true || chat.groupMetadata ? "g.us" : "") ||
    extractWhatsAppIdServer(fallback);
  return normalizeWhatsAppChatId(rawId, rawServer);
}

async function getInboundMessageContext(msg) {
  const fallbackChatId = String(msg?.from || "").trim();
  let chat = null;
  let chatId = fallbackChatId;
  let chatName = "";
  let isGroup = chatId.endsWith("@g.us");

  try {
    if (typeof msg?.getChat === "function") {
      chat = await msg.getChat();
      chatId = getSerializedChatId(chat, chatId) || chatId;
      chatName = String(chat?.name || chat?.formattedTitle || "").trim();
      isGroup = chat?.isGroup === true || chatId.endsWith("@g.us");
    }
  } catch {}

  const senderId = isGroup
    ? normalizeWhatsAppChatId(
        String(msg?.author || msg?._data?.author || "").trim(),
        "c.us",
      ) || chatId
    : chatId;

  return {
    chat,
    senderId,
    meta: {
      from: fallbackChatId,
      chatId,
      chatName,
      chatType: isGroup ? "group" : chatId.endsWith("@c.us") ? "direct" : "",
      isGroup,
      notifyName: String(msg?.notifyName || "").trim(),
      pushName: String(
        msg?._data?.notifyName || msg?._data?.pushname || msg?.pushName || "",
      ).trim(),
    },
  };
}

function normalizeWhatsAppGroupIds(rawIds) {
  const list = Array.isArray(rawIds)
    ? rawIds
    : typeof rawIds === "string"
      ? rawIds.split(/[,\n]/g)
      : [];

  return list
    .map((id) => String(id || "").trim())
    .filter(Boolean)
    .map((id) => (id.includes("@") ? id : `${id}@g.us`));
}

function normalizeWhatsAppGroupRow(chat = null) {
  if (!chat) return null;
  const rawId =
    typeof chat.id === "object"
      ? chat.id?._serialized ||
        chat.id?.user ||
        chat.wid?._serialized ||
        chat.wid?.user ||
        ""
      : chat.id || chat.wid?._serialized || chat.wid?.user || "";
  const rawServer =
    (typeof chat.id === "object"
      ? chat.id?.server || chat.id?._server || ""
      : "") ||
    chat.wid?.server ||
    chat.groupMetadata?.id?.server ||
    "g.us";
  const id = normalizeWhatsAppChatId(rawId, rawServer);
  const isGroup =
    chat.isGroup === true ||
    Boolean(chat.groupMetadata) ||
    id.endsWith("@g.us");
  if (!isGroup || !id) return null;

  const name =
    String(
      chat.name ||
        chat.formattedTitle ||
        chat.groupMetadata?.subject ||
        chat.groupMetadata?.groupSubject ||
        id,
    ).trim() || id;

  return {
    id,
    name,
  };
}

async function listWhatsAppGroupsFromPage(client) {
  const page = client?.pupPage;
  if (!page || typeof page.evaluate !== "function") return [];

  try {
    const rows = await page.evaluate(() => {
      const toArray = (value) => {
        if (!value) return [];
        if (Array.isArray(value)) return value;
        if (typeof value.getModelsArray === "function") {
          try {
            return value.getModelsArray();
          } catch {
            return [];
          }
        }
        if (Array.isArray(value.models)) return value.models;
        return [];
      };

      const candidates = [
        ...toArray(window.Store?.Chat),
        ...toArray(window.Store?.ChatStore),
        ...toArray(window.Store?.ChatCollection),
      ];

      const seen = new Set();
      return candidates
        .map((chat) => {
          const rawId =
            chat?.id?._serialized ||
            chat?.id?.user ||
            chat?.wid?._serialized ||
            chat?.wid?.user ||
            chat?.groupMetadata?.id?._serialized ||
            "";
          const rawServer =
            chat?.id?.server ||
            chat?.id?._server ||
            chat?.wid?.server ||
            chat?.groupMetadata?.id?.server ||
            "";
          const idText = String(rawId || "").trim();
          const id =
            idText && !idText.includes("@") && rawServer
              ? `${idText}@${rawServer}`
              : idText;
          const isGroup =
            chat?.isGroup === true ||
            Boolean(chat?.groupMetadata) ||
            id.endsWith("@g.us");
          if (!isGroup || !id || seen.has(id)) return null;
          seen.add(id);

          return {
            id,
            name:
              String(
                chat?.formattedTitle ||
                  chat?.name ||
                  chat?.groupMetadata?.subject ||
                  chat?.groupMetadata?.groupSubject ||
                  id,
              ).trim() || id,
          };
        })
        .filter(Boolean);
    });

    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    console.warn("WA group discovery via page failed:", err.message);
    return [];
  }
}

async function listWhatsAppGroups(botId = DEFAULT_BOT_ID) {
  const state = ensureState(botId);
  if (!state.client || state.status !== "connected") return [];
  if (typeof state.client.getChats !== "function") return [];

  const collect = async () => {
    const chats = await state.client.getChats().catch(() => []);
    const rows = Array.isArray(chats)
      ? chats.map((chat) => normalizeWhatsAppGroupRow(chat)).filter(Boolean)
      : [];
    const pageRows = await listWhatsAppGroupsFromPage(state.client);
    const merged = new Map();

    for (const row of [...rows, ...pageRows]) {
      if (!row?.id) continue;
      merged.set(row.id, {
        id: row.id,
        name: String(row.name || row.id).trim() || row.id,
      });
    }

    return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
  };

  let groups = await collect();
  if (groups.length) return groups;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    groups = await collect();
    if (groups.length) break;
  }

  return groups;
}

async function sendWhatsAppGroupPost(first, second) {
  const { botId, post } = resolveBotAndPost(first, second);
  const state = ensureState(botId);
  const groupIds = normalizeWhatsAppGroupIds(post.groupIds);
  const text = String(post.text || "").trim();
  const imageBase64 = String(post.imageBase64 || "").trim();
  const imageMimeType = String(post.imageMimeType || "").trim() || "image/jpeg";
  const imageFileName =
    String(post.imageFileName || "").trim() || "post-image.jpg";

  if (!groupIds.length) {
    return {
      success: false,
      attempted: 0,
      delivered: 0,
      results: [],
      error: "No WhatsApp group ids configured",
    };
  }

  if (!state.client || state.status !== "connected") {
    return {
      success: false,
      attempted: groupIds.length,
      delivered: 0,
      results: groupIds.map((chatId) => ({
        chatId,
        success: false,
        error: "WhatsApp client is not connected",
      })),
      error: "WhatsApp client is not connected",
    };
  }

  if (!text && !imageBase64) {
    return {
      success: false,
      attempted: groupIds.length,
      delivered: 0,
      results: groupIds.map((chatId) => ({
        chatId,
        success: false,
        error: "Post must include text or image",
      })),
      error: "Post must include text or image",
    };
  }

  const media = imageBase64
    ? new MessageMedia(imageMimeType, imageBase64, imageFileName)
    : null;
  const results = [];

  for (const chatId of groupIds) {
    try {
      if (media) {
        if (text) {
          await state.client.sendMessage(chatId, media, { caption: text });
        } else {
          await state.client.sendMessage(chatId, media);
        }
      } else {
        await state.client.sendMessage(chatId, text);
      }
      results.push({ chatId, success: true });
    } catch (err) {
      results.push({ chatId, success: false, error: err.message });
    }
  }

  const delivered = results.filter((item) => item.success).length;
  return {
    success: delivered === groupIds.length,
    attempted: groupIds.length,
    delivered,
    results,
  };
}

async function sendWhatsAppMessage(botId, chatId, text) {
  const state = ensureState(botId);
  if (!state.client || state.status !== "connected") {
    throw new Error("WhatsApp client is not connected");
  }
  const target = String(chatId || "").trim();
  const body = String(text || "").trim();
  if (!target) throw new Error("chatId is required");
  if (!body) throw new Error("text is required");
  await state.client.sendMessage(target, body);
  return { delivered: true };
}

async function logoutWhatsApp(botId = DEFAULT_BOT_ID) {
  const state = ensureState(botId);
  if (!state.client) return false;

  clearReconnectTimer(state);
  try {
    await state.client.logout().catch(() => {});
  } catch (err) {
    console.error(`WA[${botId}] Logout error:`, err);
  }
  try {
    await state.client.destroy().catch(() => {});
  } catch (err) {
    console.error(`WA[${botId}] Destroy error:`, err);
  }

  state.client = null;
  state.status = "disconnected";
  state.currentQr = null;
  state.pairingCode = null;

  const sessionPath = sessionFolderForBot(botId);
  if (fs.existsSync(sessionPath)) {
    fs.rmSync(sessionPath, { recursive: true, force: true });
  }

  return true;
}

function getWANumber(botId = DEFAULT_BOT_ID) {
  const state = ensureState(botId);
  return state.client && state.client.info ? state.client.info.wid.user : null;
}

module.exports = {
  getQrDataURL,
  getWANumber,
  getWAStatus,
  initWhatsApp,
  listWhatsAppGroups,
  logoutWhatsApp,
  requestPairingCode,
  sendWhatsAppGroupPost,
  sendWhatsAppMessage,
  __private: {
    deliverInboundReply,
    extractWhatsAppIdServer,
    getInboundMessageContext,
    getSerializedChatId,
    isUnavailableCiphertextMessage,
    normalizeWhatsAppChatId,
    normalizeWhatsAppGroupRow,
  },
};
