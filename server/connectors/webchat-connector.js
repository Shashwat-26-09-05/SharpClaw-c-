"use strict";

function createWebchatConnector(runtime) {
  return {
    id: "webchat",

    async connect({ bot, connection, requestContext }) {
      const publicBaseUrl = runtime.getPublicBaseUrl(requestContext);
      const nameQuery = `name=${encodeURIComponent(bot.name || "Assistant")}`;
      const shareUrl = publicBaseUrl
        ? `${publicBaseUrl}/chat.html?botId=${encodeURIComponent(bot.id)}&${nameQuery}`
        : `/chat.html?botId=${encodeURIComponent(bot.id)}&${nameQuery}`;
      const embedUrl = publicBaseUrl
        ? `${publicBaseUrl}/embed.js`
        : "/embed.js";

      return {
        status: runtime.CHANNEL_STATUS.CONNECTED,
        connectedAt: connection.connectedAt || Date.now(),
        lastCheckedAt: Date.now(),
        lastHealthyAt: Date.now(),
        lastError: "",
        statusReason: "",
        healthState: "healthy",
        authMode: "instant",
        canReply: false,
        metadata: {
          botName: bot.name || "Assistant",
          shareUrl,
          hostedChatUrl: shareUrl,
          embedUrl,
        },
      };
    },

    async disconnect() {
      return {
        status: runtime.CHANNEL_STATUS.DISCONNECTED,
        disconnectedAt: Date.now(),
        lastCheckedAt: Date.now(),
        healthState: "idle",
        statusReason: "Disconnected by user.",
      };
    },

    async sendMessage() {
      return {
        delivered: false,
        error: "Web chat replies are only available during live sessions.",
      };
    },

    async receiveWebhook({ bot, payload = {} }) {
      return runtime.handleInboundMessage({
        bot,
        channel: "webchat",
        participantId:
          payload.visitorId || payload.sessionId || payload.userId || "visitor",
        participantName: "Website Visitor",
        participantHandle: "",
        text: payload.message,
        sessionSeed: payload.sessionId || payload.visitorId || payload.userId,
        meta: {
          source: "webchat-widget",
        },
      });
    },

    async healthCheck({ connection, bot, requestContext }) {
      const publicBaseUrl = runtime.getPublicBaseUrl(requestContext);
      const nameQuery = `name=${encodeURIComponent(bot.name || "Assistant")}`;
      const shareUrl =
        connection.metadata?.hostedChatUrl ||
        (publicBaseUrl
          ? `${publicBaseUrl}/chat.html?botId=${encodeURIComponent(bot.id)}&${nameQuery}`
          : `/chat.html?botId=${encodeURIComponent(bot.id)}&${nameQuery}`);
      const embedUrl =
        connection.metadata?.embedUrl ||
        (publicBaseUrl ? `${publicBaseUrl}/embed.js` : "/embed.js");

      return {
        ok: true,
        status:
          connection.status === runtime.CHANNEL_STATUS.DISCONNECTED
            ? runtime.CHANNEL_STATUS.DISCONNECTED
            : runtime.CHANNEL_STATUS.CONNECTED,
        lastCheckedAt: Date.now(),
        lastHealthyAt: Date.now(),
        lastError: "",
        statusReason: "",
        healthState: "healthy",
        canReply: false,
        metadata: {
          botName: bot.name || "Assistant",
          shareUrl,
          hostedChatUrl: shareUrl,
          embedUrl,
        },
      };
    },
  };
}

module.exports = createWebchatConnector;
