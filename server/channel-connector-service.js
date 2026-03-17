"use strict";

const {
  CHANNEL_STATUS,
  SUPPORTED_CHANNELS,
  STATUS_LABELS,
  createChannelConnectionStore,
} = require("./channel-connection-store");
const { createChannelInboxStore } = require("./channel-inbox-store");
const createTelegramConnector = require("./connectors/telegram-connector");
const createWhatsAppConnector = require("./connectors/whatsapp-connector");
const createWebchatConnector = require("./connectors/webchat-connector");
const {
  appendBotKnowledgeContext,
  normalizeBotSystemPrompt,
} = require("./bot-policy");
const { safeText } = require("./channel-utils");

const CHANNEL_PROMPTS = {
  telegram: `Channel Context: Telegram messenger.
- Keep replies concise and mobile-friendly.
- Prefer plain text and short bullet points when useful.
- Avoid Markdown formatting markers, code fences, and long essays unless asked.
- If the user came through a shared Telegram entry bot, speak as the customer's bot identity and do not mention internal routing unless asked.`,
  whatsapp: `Channel Context: WhatsApp chat.
- Keep replies warm, short, and easy to scan on a phone.
- Prefer short paragraphs over long blocks.
- Avoid complex formatting and keep next steps practical.`,
  webchat: `Channel Context: Website chat.
- Help first-time visitors quickly.
- Ask one focused follow-up question if key details are missing.
- Keep the reply plain text and action-oriented.`,
};

function buildBotSnapshot(bot = {}) {
  return {
    id: safeText(bot.id),
    name: safeText(bot.name, "Bot"),
    model: safeText(bot.model, "Llama 3"),
    systemPrompt: safeText(bot.systemPrompt),
    cat: safeText(bot.cat, "support"),
    desc: safeText(bot.desc),
    emoji: safeText(bot.emoji, "🤖"),
    templateName: safeText(bot.templateName),
    kbFiles: Array.isArray(bot.kbFiles) ? [...bot.kbFiles] : [],
    kbUrls: Array.isArray(bot.kbUrls) ? [...bot.kbUrls] : [],
    kbQA: Array.isArray(bot.kbQA) ? bot.kbQA.map((item) => ({ ...item })) : [],
    scopePolicyVersion: Number(bot.scopePolicyVersion) || 0,
    ownerUserId: safeText(bot.ownerUserId || bot.userId, "anonymous"),
  };
}

function pickConnectionMetadata(metadata = {}) {
  return {
    botUrl: safeText(metadata.botUrl),
    shareUrl: safeText(metadata.shareUrl),
    hostedChatUrl: safeText(metadata.hostedChatUrl),
    embedUrl: safeText(metadata.embedUrl),
    number: safeText(metadata.number),
    gatewayUsername: safeText(metadata.gatewayUsername),
    linkedChats: Number(metadata.linkedChats) || 0,
    brandName: safeText(metadata.brandName),
    brandRole: safeText(metadata.brandRole),
    introText: safeText(metadata.introText),
    replyScope: safeText(metadata.replyScope),
    allowedChatIds: Array.isArray(metadata.allowedChatIds)
      ? metadata.allowedChatIds.map((item) => safeText(item)).filter(Boolean)
      : [],
  };
}

function buildTelegramGatewayPrompt(bot = {}, meta = {}, isFirstTurn = false) {
  if (safeText(meta.source) !== "telegram-gateway") return "";

  const brandName = safeText(bot.name, "the assistant");
  const brandRole = safeText(meta.brandRole || bot.cat, "assistant");
  const gatewayUsername = safeText(meta.gatewayUsername);

  return [
    "Telegram Gateway Context:",
    `- The visible Telegram account may be shared, but this conversation belongs to ${brandName}.`,
    `- Speak as ${brandName}, the customer's ${brandRole}.`,
    gatewayUsername
      ? `- The shared entry account is @${gatewayUsername}; never lead with that detail unless the user explicitly asks.`
      : "- Never lead with internal routing details unless the user explicitly asks.",
    isFirstTurn
      ? `- On the first reply, make it immediately clear the user is speaking with ${brandName}.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function createChannelConnectorService(dependencies = {}) {
  const connectionStore = createChannelConnectionStore({
    firestoreDb: dependencies.firestoreDb,
  });
  const inboxStore = createChannelInboxStore({
    firestoreDb: dependencies.firestoreDb,
  });

  const getBotById = dependencies.getBotById || (() => null);
  const upsertBotForChannelConnect =
    dependencies.upsertBotForChannelConnect || ((botId) => ({ id: botId }));
  const persistBot =
    dependencies.persistBot ||
    ((bot) => {
      return bot;
    });
  const getSession = dependencies.getSession || (() => ({ messages: [] }));
  const getAIResponse =
    dependencies.getAIResponse || (async () => "AI provider not available.");
  const recordUsage = dependencies.recordUsage || (() => {});
  const normalizeUsageId =
    dependencies.normalizeUsageId ||
    ((value, fallback = "session") => safeText(value, fallback));

  async function ready() {
    await Promise.all([
      typeof connectionStore.ready === "function"
        ? connectionStore.ready()
        : Promise.resolve(),
      typeof inboxStore.ready === "function"
        ? inboxStore.ready()
        : Promise.resolve(),
    ]);
  }

  function getPublicBaseUrl(requestContext = {}) {
    const explicit = safeText(requestContext.publicBaseUrl);
    if (explicit) return explicit.replace(/\/+$/, "");
    const protocol = safeText(requestContext.protocol, "http");
    const host = safeText(requestContext.host);
    return host ? `${protocol}://${host}` : "";
  }

  function hydrateBotFromConnection(botId) {
    const telegramConnection = connectionStore.get(botId, "telegram");
    const whatsappConnection = connectionStore.get(botId, "whatsapp");
    const webchatConnection = connectionStore.get(botId, "webchat");
    const seed = (telegramConnection.botSnapshot &&
      Object.keys(telegramConnection.botSnapshot).length &&
      telegramConnection.botSnapshot) ||
      (whatsappConnection.botSnapshot &&
        Object.keys(whatsappConnection.botSnapshot).length &&
        whatsappConnection.botSnapshot) ||
      (webchatConnection.botSnapshot &&
        Object.keys(webchatConnection.botSnapshot).length &&
        webchatConnection.botSnapshot) || {
        id: botId,
        name: "Bot",
        model: "Llama 3",
        systemPrompt: "",
      };
    return upsertBotForChannelConnect(botId, seed);
  }

  function syncBotChannelState(bot, channel, connection) {
    if (!bot || !bot.id || !channel || !connection) return;
    bot.channels = bot.channels || {};
    const channelMeta = pickConnectionMetadata(connection.metadata || {});

    bot.channels[channel] = {
      connected: connection.status === CHANNEL_STATUS.CONNECTED,
      status: connection.status,
      statusLabel: STATUS_LABELS[connection.status] || "Not Connected",
      needsAttention: connection.status === CHANNEL_STATUS.NEEDS_ATTENTION,
      connectedAt: Number(connection.connectedAt) || 0,
      disconnectedAt: Number(connection.disconnectedAt) || 0,
      lastCheckedAt: Number(connection.lastCheckedAt) || 0,
      lastHealthyAt: Number(connection.lastHealthyAt) || 0,
      lastMessageAt: Number(connection.lastMessageAt) || 0,
      ...channelMeta,
    };
    bot.updatedAt = Date.now();
    persistBot(bot);
  }

  function ensureBot(botId, payload = {}) {
    return getBotById(botId) || upsertBotForChannelConnect(botId, payload);
  }

  function getConnection(botId, channel) {
    return connectionStore.ensure(botId, channel);
  }

  function patchConnection(botId, channel, patch = {}, bot = null) {
    const runtimeBot =
      bot || getBotById(botId) || hydrateBotFromConnection(botId);
    const next = connectionStore.patch(botId, channel, {
      ...patch,
      botSnapshot: buildBotSnapshot(runtimeBot),
    });
    if (runtimeBot) {
      syncBotChannelState(runtimeBot, channel, next);
    }
    return next;
  }

  function addConnectionNotification(botId, channel, level, message) {
    const next = connectionStore.addNotification(
      botId,
      channel,
      level,
      message,
    );
    const bot = getBotById(botId) || hydrateBotFromConnection(botId);
    if (bot) syncBotChannelState(bot, channel, next);
    return next;
  }

  function resolveConnectionNotifications(botId, channel) {
    const next = connectionStore.resolveNotifications(botId, channel);
    const bot = getBotById(botId) || hydrateBotFromConnection(botId);
    if (bot) syncBotChannelState(bot, channel, next);
    return next;
  }

  async function handleInboundMessage({
    bot,
    channel,
    participantId,
    participantName,
    participantHandle,
    text,
    sessionSeed,
    meta = {},
  }) {
    const runtimeBot = bot || hydrateBotFromConnection(meta.botId);
    const inputText = safeText(text);
    if (!runtimeBot || !runtimeBot.id || !inputText) {
      return {
        reply: "I couldn't process that message right now.",
        sessionId: "",
        conversation: null,
      };
    }

    const sessionId = `${channel}-${runtimeBot.id}-${normalizeUsageId(
      sessionSeed || participantId,
      participantId || "session",
    )}`;
    const session = getSession(sessionId);
    session.messages = Array.isArray(session.messages) ? session.messages : [];
    const isFirstTurn = session.messages.length === 0;
    session.messages.push({ role: "user", content: inputText });

    const promptBase = appendBotKnowledgeContext(
      normalizeBotSystemPrompt(runtimeBot.systemPrompt, {
        name: runtimeBot.name || "Bot",
        category: runtimeBot.cat || "support",
        description: runtimeBot.desc || "",
        templateName: runtimeBot.templateName || "",
      }) || `You are ${runtimeBot.name || "a helpful assistant"}.`,
      {
        kbFiles: runtimeBot.kbFiles,
        kbUrls: runtimeBot.kbUrls,
        kbQA: runtimeBot.kbQA,
      },
    );
    const channelPrompt = [
      promptBase,
      CHANNEL_PROMPTS[channel] || "",
      channel === "telegram"
        ? buildTelegramGatewayPrompt(runtimeBot, meta, isFirstTurn)
        : "",
    ]
      .filter(Boolean)
      .join("\n\n")
      .trim();

    let outputText = "";
    try {
      outputText = safeText(
        await getAIResponse(
          inputText,
          runtimeBot.model || "Llama 3",
          session.messages.slice(0, -1),
          channelPrompt,
        ),
      );
      if (!outputText) {
        outputText = "I wasn't able to generate a reply just now.";
      }
    } catch (err) {
      outputText = `Sorry, I ran into a problem: ${err.message}`;
    }

    if (
      channel === "telegram" &&
      safeText(meta.source) === "telegram-gateway" &&
      isFirstTurn
    ) {
      const brandName = safeText(runtimeBot.name);
      if (
        brandName &&
        !outputText.toLowerCase().includes(brandName.toLowerCase())
      ) {
        outputText = `You are chatting with ${brandName}. ${outputText}`;
      }
    }

    session.messages.push({ role: "assistant", content: outputText });

    runtimeBot.messageCount = Number(runtimeBot.messageCount) || 0;
    runtimeBot.messageCount += 1;
    runtimeBot.updatedAt = Date.now();
    persistBot(runtimeBot);

    recordUsage({
      userId: safeText(runtimeBot.ownerUserId, "anonymous"),
      botId: runtimeBot.id,
      channel,
      model: runtimeBot.model || "Llama 3",
      inputText,
      outputText,
      sessionId,
    });

    const seed = {
      botId: runtimeBot.id,
      botName: safeText(runtimeBot.name, "Bot"),
      channel,
      participantId: safeText(participantId, "unknown"),
      participantName: safeText(participantName, participantId || "Visitor"),
      participantHandle: safeText(participantHandle),
      canReply: channel !== "webchat",
    };
    inboxStore.appendMessage(seed, {
      direction: "inbound",
      text: inputText,
      senderId: safeText(participantId),
      senderName: safeText(participantName, participantId),
      meta,
    });
    const conversation = inboxStore.appendMessage(seed, {
      direction: "outbound",
      text: outputText,
      senderId: runtimeBot.id,
      senderName: safeText(runtimeBot.name, "Bot"),
      meta,
    });

    patchConnection(
      runtimeBot.id,
      channel,
      {
        lastMessageAt: Date.now(),
      },
      runtimeBot,
    );

    return {
      reply: outputText,
      sessionId,
      conversation,
    };
  }

  const runtime = {
    CHANNEL_STATUS,
    addConnectionNotification,
    ensureReady: ready,
    getBotById,
    getConnection,
    getConnectionSecret: (botId, channel, name) =>
      connectionStore.getSecret(botId, channel, name),
    getPublicBaseUrl,
    handleInboundMessage,
    hydrateBotFromConnection,
    listConnections: (channel = "") =>
      connectionStore
        .list()
        .filter((item) => !channel || item.channel === channel),
    patchConnection,
    resolveConnectionNotifications,
    setConnectionSecret: (botId, channel, name, value) =>
      connectionStore.setSecret(botId, channel, name, value),
  };

  const connectors = {
    telegram: createTelegramConnector(runtime),
    whatsapp: createWhatsAppConnector(runtime),
    webchat: createWebchatConnector(runtime),
  };

  function ensureSupportedChannel(channel) {
    const safeChannel = safeText(channel).toLowerCase();
    if (!SUPPORTED_CHANNELS.includes(safeChannel)) {
      throw new Error(`Unsupported channel: ${channel}`);
    }
    return safeChannel;
  }

  async function refreshConnection(botId, channel, requestContext = {}) {
    await ready();
    const safeChannel = ensureSupportedChannel(channel);
    const connector = connectors[safeChannel];
    const bot = getBotById(botId) || hydrateBotFromConnection(botId);
    const connection = connectionStore.ensure(botId, safeChannel, {
      botSnapshot: buildBotSnapshot(bot),
    });
    const result = await connector.healthCheck({
      bot,
      connection,
      requestContext,
    });

    const next = patchConnection(
      botId,
      safeChannel,
      {
        ...result,
        retryCount:
          result?.status === CHANNEL_STATUS.CONNECTED
            ? 0
            : connection.retryCount,
        nextRetryAt:
          result?.status === CHANNEL_STATUS.CONNECTED
            ? 0
            : connection.nextRetryAt,
      },
      bot,
    );

    if (result?.status === CHANNEL_STATUS.CONNECTED) {
      resolveConnectionNotifications(botId, safeChannel);
    }

    return next;
  }

  async function connect(botId, channel, payload = {}, requestContext = {}) {
    await ready();
    const safeChannel = ensureSupportedChannel(channel);
    const connector = connectors[safeChannel];
    const bot = ensureBot(botId, payload);
    const seeded = connectionStore.ensure(bot.id, safeChannel, {
      botSnapshot: buildBotSnapshot(bot),
    });
    const pendingConnection = patchConnection(
      bot.id,
      safeChannel,
      {
        status: CHANNEL_STATUS.CONNECTING,
        statusReason: "Starting connection...",
        lastError: "",
        disconnectedAt: 0,
        botSnapshot: buildBotSnapshot(bot),
      },
      bot,
    );

    const result = await connector.connect({
      bot,
      connection: pendingConnection || seeded,
      payload,
      requestContext,
    });

    const next = patchConnection(
      bot.id,
      safeChannel,
      {
        ...result,
        retryCount: 0,
        nextRetryAt: 0,
      },
      bot,
    );
    if (next.status === CHANNEL_STATUS.CONNECTED) {
      resolveConnectionNotifications(bot.id, safeChannel);
    }
    return connectionStore.sanitizeConnection(next);
  }

  async function disconnect(botId, channel, payload = {}, requestContext = {}) {
    await ready();
    const safeChannel = ensureSupportedChannel(channel);
    const connector = connectors[safeChannel];
    const bot = getBotById(botId) || hydrateBotFromConnection(botId);
    const connection = connectionStore.ensure(botId, safeChannel, {
      botSnapshot: buildBotSnapshot(bot),
    });
    const result = await connector.disconnect({
      bot,
      connection,
      payload,
      requestContext,
    });
    const next = patchConnection(
      botId,
      safeChannel,
      {
        ...result,
        retryCount: 0,
        nextRetryAt: 0,
      },
      bot,
    );
    return connectionStore.sanitizeConnection(next);
  }

  async function updateConnectionMetadata(
    botId,
    channel,
    metadata = {},
    requestContext = {},
  ) {
    await ready();
    const safeChannel = ensureSupportedChannel(channel);
    const bot = getBotById(botId) || hydrateBotFromConnection(botId);
    const connection = connectionStore.ensure(botId, safeChannel, {
      botSnapshot: buildBotSnapshot(bot),
    });
    const next = patchConnection(
      botId,
      safeChannel,
      {
        metadata,
        lastCheckedAt: Date.now(),
        statusReason: connection.statusReason,
        lastError: connection.lastError,
      },
      bot,
    );
    return connectionStore.sanitizeConnection(next);
  }

  async function getConnectionStatus(botId, channel, requestContext = {}) {
    await ready();
    const next = await refreshConnection(botId, channel, requestContext);
    return connectionStore.sanitizeConnection(next);
  }

  async function listChannelStatuses(botId, requestContext = {}) {
    await ready();
    const statuses = [];
    for (const channel of SUPPORTED_CHANNELS) {
      try {
        statuses.push(
          await getConnectionStatus(botId, channel, requestContext),
        );
      } catch (err) {
        const fallback = patchConnection(
          botId,
          channel,
          {
            status: CHANNEL_STATUS.NEEDS_ATTENTION,
            lastError: err.message,
            statusReason: err.message,
            lastCheckedAt: Date.now(),
            healthState: "warning",
          },
          getBotById(botId) || hydrateBotFromConnection(botId),
        );
        statuses.push(connectionStore.sanitizeConnection(fallback));
      }
    }
    return statuses;
  }

  function listInbox(botId = "") {
    // Route handlers should await ready() before calling into this sync view.
    return inboxStore.list(botId).map((item) => ({
      id: item.id,
      botId: item.botId,
      botName: item.botName,
      channel: item.channel,
      participantId: item.participantId,
      participantName: item.participantName,
      participantHandle: item.participantHandle,
      unreadCount: item.unreadCount,
      lastMessageAt: item.lastMessageAt,
      preview: item.preview,
      canReply: item.canReply,
      status: item.status,
    }));
  }

  function getConversation(conversationId) {
    // Route handlers should await ready() before calling into this sync view.
    return inboxStore.getById(conversationId);
  }

  function markConversationRead(conversationId) {
    // Route handlers should await ready() before calling into this sync view.
    return inboxStore.markRead(conversationId);
  }

  async function sendInboxReply(conversationId, text) {
    await ready();
    const conversation = inboxStore.getById(conversationId);
    if (!conversation) {
      throw new Error("Conversation not found");
    }
    const replyText = safeText(text);
    if (!replyText) {
      throw new Error("Reply text is required");
    }
    if (!conversation.canReply) {
      throw new Error("Replies are not available for this channel");
    }

    const bot =
      getBotById(conversation.botId) ||
      hydrateBotFromConnection(conversation.botId);
    const channel = ensureSupportedChannel(conversation.channel);
    const connection = connectionStore.ensure(conversation.botId, channel, {
      botSnapshot: buildBotSnapshot(bot),
    });
    const connector = connectors[channel];
    const result = await connector.sendMessage({
      bot,
      connection,
      conversation,
      text: replyText,
    });
    if (result?.delivered === false) {
      throw new Error(result.error || "Reply could not be delivered");
    }

    const updatedConversation = inboxStore.appendMessage(
      {
        botId: conversation.botId,
        botName: conversation.botName,
        channel: conversation.channel,
        participantId: conversation.participantId,
        participantName: conversation.participantName,
        participantHandle: conversation.participantHandle,
        canReply: conversation.canReply,
      },
      {
        direction: "outbound",
        text: replyText,
        senderId: bot?.id || conversation.botId,
        senderName: bot?.name || conversation.botName,
      },
    );
    inboxStore.markRead(conversation.id);
    patchConnection(
      conversation.botId,
      channel,
      {
        lastMessageAt: Date.now(),
      },
      bot,
    );
    return updatedConversation;
  }

  async function handleWebchatMessage(
    botId,
    payload = {},
    requestContext = {},
  ) {
    await ready();
    const bot = ensureBot(botId, payload);
    const existing = connectionStore.ensure(bot.id, "webchat", {
      botSnapshot: buildBotSnapshot(bot),
    });
    if (existing.status !== CHANNEL_STATUS.CONNECTED) {
      await connect(bot.id, "webchat", payload, requestContext);
    }
    const connection = connectionStore.ensure(bot.id, "webchat", {
      botSnapshot: buildBotSnapshot(bot),
    });
    return connectors.webchat.receiveWebhook({
      bot,
      connection,
      payload,
      requestContext,
    });
  }

  async function receiveWebhook(
    channel,
    botId,
    payload = {},
    requestContext = {},
  ) {
    await ready();
    const safeChannel = ensureSupportedChannel(channel);
    const bot = getBotById(botId) || hydrateBotFromConnection(botId);
    const connection = connectionStore.ensure(botId, safeChannel, {
      botSnapshot: buildBotSnapshot(bot),
    });
    return connectors[safeChannel].receiveWebhook({
      bot,
      connection,
      payload,
      requestContext,
    });
  }

  async function runHealthCheckCycle() {
    await ready();
    const records = connectionStore.list();
    for (const record of records) {
      if (
        record.status === CHANNEL_STATUS.NOT_CONNECTED ||
        record.status === CHANNEL_STATUS.DISCONNECTED
      ) {
        continue;
      }

      const connector = connectors[record.channel];
      const bot =
        getBotById(record.botId) || hydrateBotFromConnection(record.botId);
      const current = connectionStore.ensure(record.botId, record.channel, {
        botSnapshot: buildBotSnapshot(bot),
      });

      let check = null;
      try {
        check = await connector.healthCheck({
          bot,
          connection: current,
          requestContext: {},
        });
      } catch (err) {
        check = {
          ok: false,
          status: CHANNEL_STATUS.NEEDS_ATTENTION,
          lastError: err.message,
          statusReason: err.message,
          lastCheckedAt: Date.now(),
          healthState: "warning",
        };
      }

      let next = patchConnection(
        record.botId,
        record.channel,
        {
          ...check,
          retryCount:
            check?.status === CHANNEL_STATUS.CONNECTED ? 0 : current.retryCount,
          nextRetryAt:
            check?.status === CHANNEL_STATUS.CONNECTED
              ? 0
              : current.nextRetryAt,
        },
        bot,
      );

      if (next.status === CHANNEL_STATUS.CONNECTED) {
        resolveConnectionNotifications(record.botId, record.channel);
        continue;
      }

      const canRetry =
        next.status === CHANNEL_STATUS.CONNECTING ||
        next.status === CHANNEL_STATUS.NEEDS_ATTENTION;
      const retryReady =
        !next.nextRetryAt || Number(next.nextRetryAt) <= Date.now();
      const retryCount = Number(next.retryCount) || 0;

      if (canRetry && retryReady && retryCount < 3) {
        try {
          const retryResult = await connector.connect({
            bot,
            connection: next,
            payload: {},
            requestContext: {},
          });
          next = patchConnection(
            record.botId,
            record.channel,
            {
              ...retryResult,
              retryCount: retryCount + 1,
              nextRetryAt:
                retryResult.status === CHANNEL_STATUS.CONNECTED
                  ? 0
                  : Date.now() + 30 * 1000,
            },
            bot,
          );
        } catch (err) {
          next = patchConnection(
            record.botId,
            record.channel,
            {
              status: CHANNEL_STATUS.NEEDS_ATTENTION,
              retryCount: retryCount + 1,
              nextRetryAt: Date.now() + 30 * 1000,
              lastError: err.message,
              statusReason: err.message,
              lastCheckedAt: Date.now(),
              healthState: "warning",
            },
            bot,
          );
        }
      }

      if (next.status === CHANNEL_STATUS.NEEDS_ATTENTION) {
        addConnectionNotification(
          record.botId,
          record.channel,
          "warning",
          next.statusReason ||
            next.lastError ||
            "This connection needs attention.",
        );
      }
    }
  }

  const healthTimer = setInterval(runHealthCheckCycle, 30 * 1000);
  if (typeof healthTimer.unref === "function") {
    healthTimer.unref();
  }

  return {
    CHANNEL_STATUS,
    connect,
    disconnect,
    getConnectionStatus,
    getConversation,
    handleWebchatMessage,
    listChannelStatuses,
    listInbox,
    markConversationRead,
    ready,
    receiveWebhook,
    refreshConnection,
    runHealthCheckCycle,
    sanitizeConnection: connectionStore.sanitizeConnection,
    sendInboxReply,
    updateConnectionMetadata,
  };
}

module.exports = {
  CHANNEL_PROMPTS,
  createChannelConnectorService,
};
