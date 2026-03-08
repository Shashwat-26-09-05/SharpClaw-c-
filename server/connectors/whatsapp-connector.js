"use strict";

const WhatsApp = require("../whatsapp-handler");
const { safeText } = require("../channel-utils");

function normalizeStatus(status) {
  const current = safeText(status, "disconnected");
  if (current === "connected") return "connected";
  if (current === "qr" || current === "loading") return "connecting";
  return "needs_attention";
}

function createWhatsAppConnector(runtime) {
  return {
    id: "whatsapp",

    async connect({ bot, connection }) {
      await WhatsApp.initWhatsApp(
        bot.id,
        async (message, senderId, meta = {}) => {
          const participantName =
            safeText(meta.pushName) ||
            safeText(meta.notifyName) ||
            safeText(senderId);
          const result = await runtime.handleInboundMessage({
            bot,
            channel: "whatsapp",
            participantId: senderId,
            participantName,
            participantHandle: safeText(senderId).replace(/@c\.us$/i, ""),
            text: message,
            sessionSeed: `wa-${bot.id}-${senderId}`,
            meta: {
              source: "whatsapp-web",
            },
          });
          return result.reply;
        },
      );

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
        metadata: {
          number: safeText(status.number),
          pairingCode: safeText(status.pairingCode),
        },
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
              async (message, senderId, meta = {}) => {
                const participantName =
                  safeText(meta.pushName) ||
                  safeText(meta.notifyName) ||
                  safeText(senderId);
                const result = await runtime.handleInboundMessage({
                  bot,
                  channel: "whatsapp",
                  participantId: senderId,
                  participantName,
                  participantHandle: safeText(senderId).replace(/@c\.us$/i, ""),
                  text: message,
                  sessionSeed: `wa-${bot.id}-${senderId}`,
                  meta: {
                    source: "whatsapp-web",
                  },
                });
                return result.reply;
              },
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
        metadata: {
          number: safeText(status.number),
          pairingCode: safeText(status.pairingCode),
        },
      };
    },
  };
}

module.exports = createWhatsAppConnector;
