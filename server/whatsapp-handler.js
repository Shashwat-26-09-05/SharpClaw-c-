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
    `session-sharp-ai-session-${safeBotId}`,
  );
}

async function destroyExistingClient(state) {
  clearReconnectTimer(state);
  if (!state?.client) return;
  try {
    await state.client.destroy().catch(() => {});
  } catch {}
  state.client = null;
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
      clientId: `sharp-ai-session-${botId}`,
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
          "🚀 *Sharp AI Bot is online!*\n\nThis is a self-message to start our conversation. You can now chat with me here, and I will reply using your configured AI brain.",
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
    if (msg.fromMe && msg.to !== msg.from) return;
    if (
      String(msg.body || "").includes("Sharp AI Bot is online!") ||
      String(msg.body || "").includes("AI provider not available")
    ) {
      return;
    }
    if (!String(msg.from || "").endsWith("@c.us")) return;

    try {
      const chat = await msg.getChat();
      await chat.sendStateTyping();

      let response = "";
      if (state.aiCallback) {
        const meta = {
          notifyName: String(msg.notifyName || "").trim(),
          pushName: String(msg._data?.notifyName || "").trim(),
        };
        response =
          state.aiCallback.length >= 3
            ? await state.aiCallback(msg.body, msg.from, meta)
            : await state.aiCallback(msg.body, msg.from);
      }

      if (response) {
        await msg.reply(response);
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
  try {
    state.pairingCode = await state.client.requestPairingCode(
      number.replace(/\D/g, ""),
    );
    return { code: state.pairingCode };
  } catch (err) {
    console.error(`WA[${botId}] Pairing code request failed:`, err);
    return { error: err.message };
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

async function listWhatsAppGroups(botId = DEFAULT_BOT_ID) {
  const state = ensureState(botId);
  if (!state.client || state.status !== "connected") return [];
  if (typeof state.client.getChats !== "function") return [];

  const chats = await state.client.getChats();
  const rows = Array.isArray(chats) ? chats : [];

  return rows
    .filter((chat) => chat && chat.isGroup)
    .map((chat) => {
      const rawId =
        typeof chat.id === "object"
          ? chat.id?._serialized || chat.id?.user || ""
          : chat.id;
      const id = String(rawId || "").trim();
      return {
        id,
        name: String(chat.name || chat.formattedTitle || id).trim() || id,
      };
    })
    .filter((row) => row.id)
    .sort((a, b) => a.name.localeCompare(b.name));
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
};
