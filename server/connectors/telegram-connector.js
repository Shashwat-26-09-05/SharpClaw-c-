"use strict";

const Telegram = require("../telegram-handler");
const { safeText } = require("../channel-utils");

const TELEGRAM_GATEWAY_ID = "__telegram_gateway__";

function createTelegramConnector(runtime) {
  const sharedGatewayToken = safeText(
    process.env.TELEGRAM_CONNECTOR_BOT_TOKEN ||
      process.env.SHARP_TELEGRAM_BOT_TOKEN ||
      process.env.TELEGRAM_GATEWAY_BOT_TOKEN,
  );
  const chatAssignments = new Map();
  let gatewayUsername = "";
  let gatewayStartPromise = null;

  for (const connection of runtime.listConnections("telegram")) {
    const chatIds = Array.isArray(connection.metadata?.linkedChatIds)
      ? connection.metadata.linkedChatIds
      : [];
    for (const chatId of chatIds) {
      if (safeText(chatId)) {
        chatAssignments.set(String(chatId), connection.botId);
      }
    }
  }

  async function syncAssignmentsFromStore() {
    if (typeof runtime.ensureReady === "function") {
      await runtime.ensureReady();
    }

    chatAssignments.clear();
    for (const connection of runtime.listConnections("telegram")) {
      const chatIds = Array.isArray(connection.metadata?.linkedChatIds)
        ? connection.metadata.linkedChatIds
        : [];
      for (const chatId of chatIds) {
        if (safeText(chatId)) {
          chatAssignments.set(String(chatId), connection.botId);
        }
      }
    }
  }

  function buildDeepLink(botId, username = gatewayUsername) {
    const safeBotId = safeText(botId);
    const safeUsername = safeText(username);
    if (!safeBotId || !safeUsername) return "";
    return `https://t.me/${safeUsername}?start=connect_${safeBotId}`;
  }

  function getBrandName(bot = {}) {
    return safeText(bot.name, "your assistant");
  }

  function getBrandRole(bot = {}) {
    const category = safeText(bot.cat).toLowerCase();
    if (category === "support") return "support assistant";
    if (category === "sales") return "sales assistant";
    if (category === "onboarding") return "onboarding assistant";
    if (category === "success") return "customer success assistant";
    if (category === "marketing") return "marketing assistant";
    return category ? `${category} assistant` : "assistant";
  }

  function getStarterPrompts(bot = {}) {
    switch (safeText(bot.cat).toLowerCase()) {
      case "sales":
        return [
          "Which plan should I choose?",
          "Can I get pricing for my team?",
          "I want to book a demo.",
        ];
      case "onboarding":
        return [
          "How do I get started?",
          "What should I set up first?",
          "Show me the fastest next step.",
        ];
      default:
        return [
          "I need help with my account.",
          "What can you help me with?",
          "Can a human follow up with me?",
        ];
    }
  }

  function buildBrandIntro(bot = {}) {
    const brandName = getBrandName(bot);
    const brandRole = getBrandRole(bot);
    const starterPrompts = getStarterPrompts(bot);
    return [
      `You're now chatting with ${brandName}.`,
      `${brandName} is your ${brandRole} in this Telegram chat.`,
      "Try one of these to get started:",
      ...starterPrompts.map((prompt) => `- ${prompt}`),
    ].join("\n");
  }

  function buildPendingStatus(bot = {}) {
    return `Open Telegram and tap Start. The shared entry bot will hand the chat to ${getBrandName(bot)} immediately.`;
  }

  function buildConnectionMetadata(
    bot = {},
    linkedChatIds = [],
    username = "",
  ) {
    const safeLinkedChatIds = Array.isArray(linkedChatIds) ? linkedChatIds : [];
    const resolvedUsername = safeText(username || gatewayUsername);
    return {
      gatewayUsername: resolvedUsername,
      botUrl: buildDeepLink(bot.id, resolvedUsername),
      shareUrl: buildDeepLink(bot.id, resolvedUsername),
      linkedChatIds: safeLinkedChatIds,
      linkedChats: safeLinkedChatIds.length,
      brandName: getBrandName(bot),
      brandRole: getBrandRole(bot),
      introText: buildBrandIntro(bot),
    };
  }

  async function handleGatewayEvent(event = {}) {
    await syncAssignmentsFromStore();
    const chatId = safeText(event.chatId);
    const text = safeText(event.text);
    const startPayload = safeText(event.startPayload);
    const chatType = safeText(event.chatType);
    const chatTitle = safeText(event.chatTitle);
    const chatUsername = safeText(event.chatUsername);

    if (!chatId) return "";

    if (startPayload.startsWith("connect_")) {
      const botId = safeText(startPayload.slice("connect_".length));
      if (!botId) {
        return "This connection link is no longer valid. Reconnect from SharpClaw.";
      }

      const bot =
        runtime.getBotById(botId) || runtime.hydrateBotFromConnection(botId);
      if (!bot) {
        return "This bot is not available right now. Reconnect it from SharpClaw.";
      }

      const currentConnection = runtime.getConnection(botId, "telegram");
      const currentChatIds = Array.isArray(
        currentConnection.metadata?.linkedChatIds,
      )
        ? currentConnection.metadata.linkedChatIds
        : [];
      const nextChatIds = [...new Set([...currentChatIds, chatId])];

      chatAssignments.set(chatId, botId);
      runtime.patchConnection(
        botId,
        "telegram",
        {
          status: runtime.CHANNEL_STATUS.CONNECTED,
          connectedAt: currentConnection.connectedAt || Date.now(),
          lastHealthyAt: Date.now(),
          lastCheckedAt: Date.now(),
          healthState: "healthy",
          lastError: "",
          statusReason: "",
          metadata: buildConnectionMetadata(bot, nextChatIds),
        },
        bot,
      );
      runtime.resolveConnectionNotifications(botId, "telegram");

      return buildBrandIntro(bot);
    }

    const assignedBotId = chatAssignments.get(chatId);
    if (!assignedBotId) {
      return "Choose a bot in SharpClaw first, then open its Telegram link. The shared entry bot will connect you to the right assistant automatically.";
    }

    const bot =
      runtime.getBotById(assignedBotId) ||
      runtime.hydrateBotFromConnection(assignedBotId);
    if (!bot) {
      return "This bot is unavailable right now. Reconnect it from SharpClaw.";
    }

    if (!text || text === "/start") {
      return buildBrandIntro(bot);
    }

    const result = await runtime.handleInboundMessage({
      bot,
      channel: "telegram",
      participantId: chatId,
      participantName: chatTitle || chatUsername || chatId,
      participantHandle: chatUsername ? `@${chatUsername}` : "",
      text,
      sessionSeed: `tg-${chatId}`,
      meta: {
        chatType,
        source: "telegram-gateway",
        gatewayUsername,
        brandName: getBrandName(bot),
        brandRole: getBrandRole(bot),
      },
    });

    const currentConnection = runtime.getConnection(assignedBotId, "telegram");
    const currentChatIds = Array.isArray(
      currentConnection.metadata?.linkedChatIds,
    )
      ? currentConnection.metadata.linkedChatIds
      : [];
    const nextChatIds = [...new Set([...currentChatIds, chatId])];

    runtime.patchConnection(
      assignedBotId,
      "telegram",
      {
        status: runtime.CHANNEL_STATUS.CONNECTED,
        lastHealthyAt: Date.now(),
        lastCheckedAt: Date.now(),
        lastMessageAt: Date.now(),
        healthState: "healthy",
        metadata: buildConnectionMetadata(bot, nextChatIds),
      },
      bot,
    );

    return result.reply;
  }

  async function ensureGateway() {
    if (!sharedGatewayToken) {
      return {
        ok: false,
        error:
          "Telegram auto-connect is not enabled yet. Add a platform Telegram bot token on the server.",
      };
    }

    const status =
      typeof Telegram.getTelegramBotStatus === "function"
        ? Telegram.getTelegramBotStatus(TELEGRAM_GATEWAY_ID)
        : null;
    if (status?.active && safeText(status.username)) {
      gatewayUsername = safeText(status.username);
      return { ok: true, username: gatewayUsername };
    }

    if (!gatewayStartPromise) {
      gatewayStartPromise = (async () => {
        const result = await Telegram.startTelegramGatewayBot(
          TELEGRAM_GATEWAY_ID,
          sharedGatewayToken,
          handleGatewayEvent,
        );
        if (!result?.success) {
          return {
            ok: false,
            error:
              result?.error || "Telegram gateway could not start right now.",
          };
        }
        gatewayUsername = safeText(result.username);
        return { ok: true, username: gatewayUsername };
      })().finally(() => {
        gatewayStartPromise = null;
      });
    }

    return gatewayStartPromise;
  }

  return {
    id: "telegram",

    async connect({ bot, connection }) {
      await syncAssignmentsFromStore();
      const gateway = await ensureGateway();
      if (!gateway.ok) {
        runtime.addConnectionNotification(
          bot.id,
          "telegram",
          "warning",
          gateway.error,
        );
        return {
          status: runtime.CHANNEL_STATUS.NEEDS_ATTENTION,
          lastError: gateway.error,
          statusReason: gateway.error,
          healthState: "warning",
          metadata: {
            botUrl: "",
            shareUrl: "",
            linkedChatIds: [],
            linkedChats: 0,
          },
        };
      }

      const linkedChatIds = Array.isArray(connection.metadata?.linkedChatIds)
        ? connection.metadata.linkedChatIds
        : [];

      return {
        status: linkedChatIds.length
          ? runtime.CHANNEL_STATUS.CONNECTED
          : runtime.CHANNEL_STATUS.CONNECTING,
        connectedAt: linkedChatIds.length
          ? connection.connectedAt || Date.now()
          : connection.connectedAt || 0,
        lastCheckedAt: Date.now(),
        lastHealthyAt: linkedChatIds.length
          ? Date.now()
          : connection.lastHealthyAt,
        lastError: "",
        statusReason: linkedChatIds.length ? "" : buildPendingStatus(bot),
        healthState: linkedChatIds.length ? "healthy" : "pending",
        authMode: "login",
        canReply: true,
        metadata: buildConnectionMetadata(bot, linkedChatIds, gateway.username),
      };
    },

    async disconnect({ bot, connection }) {
      await syncAssignmentsFromStore();
      const linkedChatIds = Array.isArray(connection.metadata?.linkedChatIds)
        ? connection.metadata.linkedChatIds
        : [];
      for (const chatId of linkedChatIds) {
        if (chatAssignments.get(String(chatId)) === bot.id) {
          chatAssignments.delete(String(chatId));
        }
      }

      return {
        status: runtime.CHANNEL_STATUS.DISCONNECTED,
        disconnectedAt: Date.now(),
        lastCheckedAt: Date.now(),
        healthState: "idle",
        statusReason: "Disconnected by user.",
        metadata: buildConnectionMetadata(bot, []),
      };
    },

    async sendMessage({ conversation, text }) {
      const gateway = await ensureGateway();
      if (!gateway.ok) {
        throw new Error(gateway.error);
      }
      await Telegram.sendTelegramPost(TELEGRAM_GATEWAY_ID, {
        chatId: conversation.participantId,
        text,
      });
      return {
        delivered: true,
        channel: "telegram",
      };
    },

    async receiveWebhook() {
      return { success: true };
    },

    async healthCheck({ bot, connection }) {
      await syncAssignmentsFromStore();
      const gateway = await ensureGateway();
      if (!gateway.ok) {
        return {
          ok: false,
          status: runtime.CHANNEL_STATUS.NEEDS_ATTENTION,
          lastCheckedAt: Date.now(),
          healthState: "warning",
          lastError: gateway.error,
          statusReason: gateway.error,
        };
      }

      const linkedChatIds = Array.isArray(connection.metadata?.linkedChatIds)
        ? connection.metadata.linkedChatIds
        : [];
      const isConnected = linkedChatIds.length > 0;
      return {
        ok: true,
        status: isConnected
          ? runtime.CHANNEL_STATUS.CONNECTED
          : runtime.CHANNEL_STATUS.CONNECTING,
        lastCheckedAt: Date.now(),
        lastHealthyAt: isConnected ? Date.now() : connection.lastHealthyAt,
        lastError: "",
        statusReason: isConnected ? "" : buildPendingStatus(bot),
        healthState: isConnected ? "healthy" : "pending",
        metadata: buildConnectionMetadata(bot, linkedChatIds, gateway.username),
      };
    },
  };
}

module.exports = createTelegramConnector;
