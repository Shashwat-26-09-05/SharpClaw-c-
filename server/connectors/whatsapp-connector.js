"use strict";

const WhatsApp = require("../whatsapp-handler");
const { safeText } = require("../channel-utils");

function normalizeAllowedChatIds(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[,\n]/g)
      : [];

  return [...new Set(list.map((id) => safeText(id)).filter(Boolean))];
}

function normalizeWhatsAppChatId(value, fallbackType = "") {
  const text = safeText(value);
  if (!text) return "";
  if (text.includes("@")) return text;
  if (fallbackType === "group") return `${text}@g.us`;
  if (fallbackType === "direct") return `${text}@c.us`;
  return text;
}

function resolveReplyScope(value, fallback = "direct_only") {
  const normalized = safeText(value, fallback).toLowerCase();
  return normalized === "allowed_chats" ? "allowed_chats" : "direct_only";
}

function buildWhatsAppMetadata(connection = {}, payload = {}, status = {}) {
  const currentMetadata =
    connection?.metadata && typeof connection.metadata === "object"
      ? connection.metadata
      : {};
  const payloadMetadata =
    payload?.metadata && typeof payload.metadata === "object"
      ? payload.metadata
      : {};
  const replyScope = resolveReplyScope(
    payload.replyScope ??
      payloadMetadata.replyScope ??
      currentMetadata.replyScope ??
      (normalizeAllowedChatIds(
        payload.allowedChatIds ?? payloadMetadata.allowedChatIds,
      ).length
        ? "allowed_chats"
        : "direct_only"),
  );
  const allowedChatIds = normalizeAllowedChatIds(
    payload.allowedChatIds ??
      payloadMetadata.allowedChatIds ??
      currentMetadata.allowedChatIds,
  );

  return {
    number: safeText(status.number),
    pairingCode: safeText(status.pairingCode),
    replyScope,
    allowedChatIds,
  };
}

function shouldReplyToWhatsAppMessage(connection = {}, meta = {}) {
  const chatType = safeText(meta.chatType);
  const allowedChatIds = normalizeAllowedChatIds(
    connection.metadata?.allowedChatIds,
  ).map((id) => normalizeWhatsAppChatId(id, "group"));
  const replyScope = resolveReplyScope(
    connection.metadata?.replyScope,
    allowedChatIds.length ? "allowed_chats" : "direct_only",
  );
  const inferredChatType =
    chatType ||
    (safeText(meta.from).endsWith("@g.us")
      ? "group"
      : safeText(meta.from).endsWith("@c.us")
        ? "direct"
        : "");
  const chatId = normalizeWhatsAppChatId(
    meta.chatId || meta.from,
    inferredChatType,
  );
  const isDirectChat =
    inferredChatType === "direct" || chatId.endsWith("@c.us");

  if (replyScope === "allowed_chats") {
    return allowedChatIds.includes(chatId);
  }

  return isDirectChat;
}

function createInboundHandler(runtime, bot) {
  return async (message, senderId, meta = {}) => {
    const liveBot =
      runtime.getBotById(bot.id) ||
      runtime.hydrateBotFromConnection(bot.id) ||
      bot;
    const currentConnection = runtime.getConnection(liveBot.id, "whatsapp");
    if (!shouldReplyToWhatsAppMessage(currentConnection, meta)) {
      return "";
    }

    const chatId = safeText(meta.chatId || senderId);
    const isGroup = meta.isGroup === true || chatId.endsWith("@g.us");
    const participantId = isGroup ? chatId : safeText(senderId);
    const participantName = isGroup
      ? safeText(meta.chatName, chatId)
      : safeText(meta.pushName) ||
        safeText(meta.notifyName) ||
        safeText(senderId);
    const result = await runtime.handleInboundMessage({
      bot: liveBot,
      channel: "whatsapp",
      participantId,
      participantName,
      participantHandle: isGroup
        ? chatId
        : safeText(senderId).replace(/@c\.us$/i, ""),
      text: message,
      sessionSeed: `wa-${liveBot.id}-${chatId}`,
      meta: {
        source: "whatsapp-web",
        chatId,
        chatName: safeText(meta.chatName),
        chatType: isGroup ? "group" : "direct",
        isGroup,
        senderId: safeText(senderId),
        senderName:
          safeText(meta.pushName) ||
          safeText(meta.notifyName) ||
          safeText(senderId),
      },
    });
    return result.reply;
  };
}

function normalizeStatus(status) {
  const current = safeText(status, "disconnected");
  if (current === "connected") return "connected";
  if (current === "qr" || current === "loading") return "connecting";
  return "needs_attention";
}

function createWhatsAppConnector(runtime) {
  return {
    id: "whatsapp",

    async connect({ bot, connection, payload = {} }) {
      await WhatsApp.initWhatsApp(bot.id, createInboundHandler(runtime, bot));

      const status = WhatsApp.getWAStatus(bot.id);
      const current = normalizeStatus(status.status);

      return {
        status:
          current === "connected"
            ? runtime.CHANNEL_STATUS.CONNECTED
            : current === "connecting"
              ? runtime.CHANNEL_STATUS.CONNECTING
              : runtime.CHANNEL_STATUS.NEEDS_ATTENTION,
        connectedAt:
          status.status === "connected"
            ? connection.connectedAt || Date.now()
            : connection.connectedAt || 0,
        lastCheckedAt: Date.now(),
        lastHealthyAt:
          status.status === "connected" ? Date.now() : connection.lastHealthyAt,
        lastError: "",
        statusReason:
          status.status === "qr"
            ? "Scan the QR code to finish connecting."
            : status.status === "loading"
              ? "Preparing your WhatsApp session."
              : "",
        healthState:
          status.status === "connected"
            ? "healthy"
            : status.status === "disconnected"
              ? "warning"
              : "pending",
        authMode: "qr",
        canReply: true,
        metadata: buildWhatsAppMetadata(connection, payload, status),
      };
    },

    async disconnect({ bot }) {
      await WhatsApp.logoutWhatsApp(bot.id);
      return {
        status: runtime.CHANNEL_STATUS.DISCONNECTED,
        disconnectedAt: Date.now(),
        lastCheckedAt: Date.now(),
        healthState: "idle",
        statusReason: "Disconnected by user.",
        metadata: {
          number: "",
          pairingCode: "",
        },
      };
    },

    async sendMessage({ bot, conversation, text }) {
      if (typeof WhatsApp.sendWhatsAppMessage !== "function") {
        throw new Error("WhatsApp send is not available");
      }
      await WhatsApp.sendWhatsAppMessage(
        bot.id,
        conversation.participantId,
        text,
      );
      return {
        delivered: true,
        channel: "whatsapp",
      };
    },

    async receiveWebhook() {
      return { success: true };
    },

    async healthCheck({ bot, connection }) {
      const status = WhatsApp.getWAStatus(bot.id);
      const mapped = normalizeStatus(status.status);

      if (status.status === "disconnected") {
        const retryAllowed =
          connection.status === runtime.CHANNEL_STATUS.CONNECTED ||
          connection.status === runtime.CHANNEL_STATUS.CONNECTING ||
          connection.status === runtime.CHANNEL_STATUS.NEEDS_ATTENTION;
        if (retryAllowed) {
          try {
            await WhatsApp.initWhatsApp(
              bot.id,
              createInboundHandler(runtime, bot),
            );
          } catch (err) {
            return {
              ok: false,
              status: runtime.CHANNEL_STATUS.NEEDS_ATTENTION,
              lastCheckedAt: Date.now(),
              lastError: err.message,
              statusReason: "WhatsApp needs a fresh scan to reconnect.",
              healthState: "warning",
            };
          }
        }
      }

      return {
        ok: mapped !== "needs_attention",
        status:
          mapped === "connected"
            ? runtime.CHANNEL_STATUS.CONNECTED
            : mapped === "connecting"
              ? runtime.CHANNEL_STATUS.CONNECTING
              : runtime.CHANNEL_STATUS.NEEDS_ATTENTION,
        lastCheckedAt: Date.now(),
        lastHealthyAt:
          status.status === "connected" ? Date.now() : connection.lastHealthyAt,
        lastError: "",
        statusReason:
          status.status === "qr"
            ? "Waiting for QR scan."
            : status.status === "loading"
              ? "Refreshing session."
              : status.status === "disconnected"
                ? "WhatsApp lost its session and is retrying."
                : "",
        healthState:
          status.status === "connected"
            ? "healthy"
            : status.status === "disconnected"
              ? "warning"
              : "pending",
        metadata: buildWhatsAppMetadata(connection, {}, status),
      };
    },
  };
}

module.exports = createWhatsAppConnector;
module.exports.__private = {
  normalizeAllowedChatIds,
  normalizeWhatsAppChatId,
  shouldReplyToWhatsAppMessage,
};
