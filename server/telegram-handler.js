const TelegramBot = require("node-telegram-bot-api");

// Store active bots by botId
const activeBots = new Map();
const botUsernamesById = new Map();
const observedChatsByBotId = new Map();
const TELEGRAM_MAX_MESSAGE = 3900;
const TELEGRAM_CAPTION_MAX = 1024;
const START_MESSAGE =
  "Hi! I am online and ready to help. Send me your question.";
const RELAY_START_MESSAGE =
  "Relay mode is online. Send post text and optionally an image here, and I will publish it to your configured groups.";

function inferChatType(chat = {}, chatId = "") {
  const explicitType = String(chat?.type || "")
    .trim()
    .toLowerCase();
  if (explicitType) return explicitType;
  if (String(chatId || "").startsWith("-100")) return "supergroup";
  if (String(chatId || "").startsWith("-")) return "group";
  return "private";
}

function inferChatTitle(chat = {}, chatId = "") {
  const title = String(chat?.title || "").trim();
  if (title) return title;

  const first = String(chat?.first_name || "").trim();
  const last = String(chat?.last_name || "").trim();
  const fullName = [first, last].filter(Boolean).join(" ").trim();
  if (fullName) return fullName;

  const username = String(chat?.username || "").trim();
  if (username) return "@" + username;

  return String(chatId || "").trim();
}

function rememberChatMeta(botId, msg = {}) {
  const safeBotId = String(botId || "").trim();
  if (!safeBotId) return;

  const chat = msg && typeof msg === "object" ? msg.chat || null : null;
  if (!chat) return;

  const chatId = String(chat?.id || "").trim();
  if (!chatId) return;

  const byChatId = observedChatsByBotId.get(safeBotId) || new Map();
  const type = inferChatType(chat, chatId);
  const username = String(chat?.username || "").trim();

  byChatId.set(chatId, {
    id: chatId,
    type,
    title: inferChatTitle(chat, chatId),
    username: username ? "@" + username : "",
    isGroup: type === "group" || type === "supergroup",
    lastSeenAt: Date.now(),
  });
  observedChatsByBotId.set(safeBotId, byChatId);
}

function listTelegramChats(botId) {
  const safeBotId = String(botId || "").trim();
  if (!safeBotId) return [];
  const byChatId = observedChatsByBotId.get(safeBotId);
  if (!byChatId) return [];
  return [...byChatId.values()].sort((a, b) => {
    const byTime = Number(b?.lastSeenAt || 0) - Number(a?.lastSeenAt || 0);
    if (byTime !== 0) return byTime;
    return String(a?.title || "").localeCompare(String(b?.title || ""));
  });
}

function formatTelegramResponse(text = "") {
  let out = String(text || "");

  // Normalize both real and escaped newlines to line breaks.
  out = out.replace(/\r\n/g, "\n");
  out = out.replace(/\\r\\n/g, "\n");
  out = out.replace(/\\n/g, "\n");

  // [label](url) -> label (url)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1 ($2)");

  // Remove fenced code markers while keeping content.
  out = out.replace(/```[a-zA-Z0-9_-]*\n?/g, "");
  out = out.replace(/```/g, "");

  // Inline markdown formatting -> plain text.
  out = out.replace(/(\*\*|__)(.*?)\1/g, "$2");
  out = out.replace(/(\*|_)([^\n]+?)\1/g, "$2");
  out = out.replace(/`([^`]+)`/g, "$1");
  out = out.replace(/^#{1,6}\s+/gm, "");
  out = out.replace(/<\/?[^>]+>/g, "");

  // Normalize markdown bullets to plain ASCII bullets.
  out = out
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (/^[-*+]\s+/.test(trimmed)) {
        return "- " + trimmed.replace(/^[-*+]\s+/, "");
      }
      return trimmed;
    })
    .join("\n");

  // Tidy excessive spacing.
  out = out.replace(/\n{3,}/g, "\n\n").trim();
  return out;
}

function splitTelegramMessage(text = "") {
  const src = String(text || "");
  if (src.length <= TELEGRAM_MAX_MESSAGE) return [src];

  const chunks = [];
  let rest = src;
  while (rest.length > TELEGRAM_MAX_MESSAGE) {
    let cut = rest.lastIndexOf("\n", TELEGRAM_MAX_MESSAGE);
    if (cut < TELEGRAM_MAX_MESSAGE * 0.4) {
      cut = rest.lastIndexOf(" ", TELEGRAM_MAX_MESSAGE);
    }
    if (cut < TELEGRAM_MAX_MESSAGE * 0.4) cut = TELEGRAM_MAX_MESSAGE;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

async function sendTelegramText(bot, chatId, text) {
  const formatted = formatTelegramResponse(text);
  const chunks = splitTelegramMessage(formatted);
  for (const chunk of chunks) {
    await bot.sendMessage(chatId, chunk, {
      disable_web_page_preview: true,
    });
  }
}

function getActiveBot(botId) {
  return activeBots.get(botId) || null;
}

function getTelegramBotStatus(botId) {
  const safeBotId = String(botId || "").trim();
  const bot = safeBotId ? activeBots.get(safeBotId) : null;
  return {
    active: Boolean(bot),
    username: safeBotId ? botUsernamesById.get(safeBotId) || "" : "",
    observedChats: listTelegramChats(safeBotId).length,
  };
}

async function createPollingBot(botId, token) {
  if (activeBots.has(botId)) {
    await stopTelegramBot(botId);
  }

  const bot = new TelegramBot(token, { polling: true });
  bot
    .deleteWebHook()
    .catch((err) =>
      console.error("[Telegram] Failed to delete webhook:", err.message),
    );
  activeBots.set(botId, bot);
  return bot;
}

function extractLargestPhotoFileId(photos) {
  if (!Array.isArray(photos) || photos.length === 0) return null;
  const sorted = [...photos].sort((a, b) => {
    const aSize = Number(a?.file_size) || 0;
    const bSize = Number(b?.file_size) || 0;
    return bSize - aSize;
  });
  return sorted[0]?.file_id || photos[photos.length - 1]?.file_id || null;
}

async function startTelegramBot(botId, token, aiCallback) {
  try {
    const bot = await createPollingBot(botId, token);

    bot.on("message", async (msg) => {
      const chatId = msg.chat.id;
      const text = msg.text || "";
      rememberChatMeta(botId, msg);

      if (text === "/start") {
        return sendTelegramText(bot, chatId, START_MESSAGE).catch((err) =>
          console.error("[Telegram] Error sending start message:", err.message),
        );
      }

      if (text) {
        try {
          // Show typing indicator (catch error to prevent unhandled rejections)
          bot
            .sendChatAction(chatId, "typing")
            .catch((err) =>
              console.error(
                "[Telegram] Error sending chat action:",
                err.message,
              ),
            );

          const response = await aiCallback(text, `tg-${chatId}`);
          if (response) {
            sendTelegramText(bot, chatId, response).catch((err) =>
              console.error("[Telegram] Error sending response:", err.message),
            );
          } else {
            sendTelegramText(
              bot,
              chatId,
              "Sorry, my AI brain returned an empty response.",
            ).catch((err) =>
              console.error(
                "[Telegram] Error sending empty response message:",
                err.message,
              ),
            );
          }
        } catch (e) {
          console.error("[Telegram] Error handling message:", e);
          sendTelegramText(
            bot,
            chatId,
            "Sorry, I encountered an error while processing your request: " +
              e.message,
          ).catch((err) =>
            console.error(
              "[Telegram] Error sending error message:",
              err.message,
            ),
          );
        }
      }
    });

    bot.on("polling_error", (error) => {
      console.error("[Telegram Polling Error]", error.message);
    });

    const me = await bot.getMe();
    botUsernamesById.set(botId, String(me?.username || "").trim());
    console.log(`[Telegram] Bot started for ${botId} (@${me.username})`);
    return { success: true, username: me.username };
  } catch (err) {
    activeBots.delete(botId);
    botUsernamesById.delete(botId);
    console.error(`[Telegram] Failed to start bot for ${botId}:`, err);
    return { success: false };
  }
}

async function startTelegramRelayBot(
  botId,
  token,
  relayCallback,
  options = {},
) {
  const allowedSourceChatIds = new Set(
    (Array.isArray(options.allowedSourceChatIds)
      ? options.allowedSourceChatIds
      : []
    )
      .map((id) => String(id || "").trim())
      .filter(Boolean),
  );

  try {
    const bot = await createPollingBot(botId, token);

    bot.on("message", async (msg) => {
      const chatId = msg.chat.id;
      const sourceChatId = String(chatId);
      const text = String(msg.text || msg.caption || "").trim();
      const photoFileId = extractLargestPhotoFileId(msg.photo);
      const hasContent = Boolean(text || photoFileId);
      rememberChatMeta(botId, msg);

      if (msg.text === "/start") {
        return sendTelegramText(bot, chatId, RELAY_START_MESSAGE).catch((err) =>
          console.error("[Telegram Relay] Error sending start:", err.message),
        );
      }

      if (msg.text === "/chatid" || msg.text === "/id") {
        return sendTelegramText(
          bot,
          chatId,
          `Your chat id is: ${sourceChatId}`,
        ).catch((err) =>
          console.error(
            "[Telegram Relay] Error sending chat id response:",
            err.message,
          ),
        );
      }

      if (!hasContent) return;

      if (
        allowedSourceChatIds.size > 0 &&
        !allowedSourceChatIds.has(sourceChatId)
      ) {
        return sendTelegramText(
          bot,
          chatId,
          `This chat is not authorized for posting.\nShare this id with admin: ${sourceChatId}`,
        ).catch((err) =>
          console.error(
            "[Telegram Relay] Error sending unauthorized message:",
            err.message,
          ),
        );
      }

      try {
        bot
          .sendChatAction(chatId, "typing")
          .catch((err) =>
            console.error(
              "[Telegram Relay] Error sending chat action:",
              err.message,
            ),
          );

        const result = await relayCallback({
          chatId: sourceChatId,
          text,
          caption: String(msg.caption || "").trim(),
          photoFileId,
          messageId: msg.message_id,
          rawMessage: msg,
        });

        const ack =
          typeof result === "string"
            ? result
            : result && typeof result.message === "string"
              ? result.message
              : "";

        if (ack) {
          sendTelegramText(bot, chatId, ack).catch((err) =>
            console.error(
              "[Telegram Relay] Error sending acknowledgement:",
              err.message,
            ),
          );
        }
      } catch (err) {
        console.error("[Telegram Relay] Error handling message:", err);
        sendTelegramText(
          bot,
          chatId,
          "Failed to relay this post. Please try again.",
        ).catch((sendErr) =>
          console.error(
            "[Telegram Relay] Error sending failure response:",
            sendErr.message,
          ),
        );
      }
    });

    bot.on("polling_error", (error) => {
      console.error("[Telegram Relay Polling Error]", error.message);
    });

    const me = await bot.getMe();
    botUsernamesById.set(botId, String(me?.username || "").trim());
    console.log(`[Telegram Relay] Bot started for ${botId} (@${me.username})`);
    return { success: true, username: me.username };
  } catch (err) {
    activeBots.delete(botId);
    botUsernamesById.delete(botId);
    console.error(`[Telegram Relay] Failed to start bot for ${botId}:`, err);
    return { success: false };
  }
}

async function startTelegramGatewayBot(botId, token, eventCallback) {
  try {
    const bot = await createPollingBot(botId, token);

    bot.on("message", async (msg) => {
      const chatId = String(msg?.chat?.id || "").trim();
      const text = String(msg?.text || msg?.caption || "").trim();
      rememberChatMeta(botId, msg);

      if (!chatId) return;

      const startPayload = text.startsWith("/start")
        ? String(text.split(/\s+/).slice(1).join(" ") || "").trim()
        : "";
      const chatMeta = {
        chatId,
        text,
        startPayload,
        chatType: inferChatType(msg?.chat || {}, chatId),
        chatTitle: inferChatTitle(msg?.chat || {}, chatId),
        chatUsername: String(msg?.chat?.username || "").trim(),
        rawMessage: msg,
      };

      try {
        const response = await eventCallback(chatMeta);
        const message =
          typeof response === "string"
            ? response
            : response && typeof response.text === "string"
              ? response.text
              : "";
        if (message) {
          await sendTelegramText(bot, chatId, message);
        }
      } catch (err) {
        console.error("[Telegram Gateway] Error handling message:", err);
        await sendTelegramText(
          bot,
          chatId,
          "Sorry, something went wrong while connecting this bot.",
        ).catch((sendErr) =>
          console.error(
            "[Telegram Gateway] Error sending failure message:",
            sendErr.message,
          ),
        );
      }
    });

    bot.on("polling_error", (error) => {
      console.error("[Telegram Gateway Polling Error]", error.message);
    });

    const me = await bot.getMe();
    botUsernamesById.set(botId, String(me?.username || "").trim());
    console.log(
      `[Telegram Gateway] Bot started for ${botId} (@${me.username})`,
    );
    return { success: true, username: me.username };
  } catch (err) {
    activeBots.delete(botId);
    botUsernamesById.delete(botId);
    console.error(`[Telegram Gateway] Failed to start bot for ${botId}:`, err);
    return { success: false };
  }
}

async function sendTelegramPost(botId, post = {}) {
  const bot = getActiveBot(botId);
  if (!bot) {
    throw new Error("Telegram bot is not active for this bot id");
  }

  const chatId = String(post.chatId || "").trim();
  if (!chatId) throw new Error("chatId is required");

  const text = String(post.text || "").trim();
  const imageBuffer = Buffer.isBuffer(post.imageBuffer)
    ? post.imageBuffer
    : null;
  const imageMimeType = String(post.imageMimeType || "").trim() || "image/jpeg";
  const imageFileName =
    String(post.imageFileName || "").trim() || "post-image.jpg";

  if (!text && !imageBuffer) {
    throw new Error("Post must include text or image");
  }

  if (imageBuffer) {
    const caption = text.slice(0, TELEGRAM_CAPTION_MAX);
    await bot.sendPhoto(chatId, imageBuffer, caption ? { caption } : {}, {
      filename: imageFileName,
      contentType: imageMimeType,
    });

    const remainingText = text.slice(TELEGRAM_CAPTION_MAX).trim();
    if (remainingText) {
      await sendTelegramText(bot, chatId, remainingText);
    }
    return;
  }

  await sendTelegramText(bot, chatId, text);
}

async function broadcastTelegramPost(botId, post = {}) {
  const targetIds = Array.isArray(post.chatIds) ? post.chatIds : [];
  const normalizedTargets = targetIds
    .map((id) => String(id || "").trim())
    .filter(Boolean);

  const results = [];
  for (const chatId of normalizedTargets) {
    try {
      await sendTelegramPost(botId, {
        ...post,
        chatId,
      });
      results.push({ chatId, success: true });
    } catch (err) {
      results.push({ chatId, success: false, error: err.message });
    }
  }

  const delivered = results.filter((r) => r.success).length;
  return {
    attempted: normalizedTargets.length,
    delivered,
    success: delivered === normalizedTargets.length,
    results,
  };
}

async function getTelegramFileLink(botId, fileId) {
  const bot = getActiveBot(botId);
  if (!bot) throw new Error("Telegram bot is not active for this bot id");
  if (!fileId) throw new Error("fileId is required");
  if (typeof bot.getFileLink !== "function") {
    throw new Error("Telegram client does not support getFileLink");
  }
  return bot.getFileLink(fileId);
}

async function stopTelegramBot(botId) {
  if (activeBots.has(botId)) {
    const bot = activeBots.get(botId);
    try {
      await bot.stopPolling();
      activeBots.delete(botId);
      botUsernamesById.delete(botId);
      console.log(`[Telegram] Bot stopped for ${botId}`);
      return true;
    } catch (e) {
      console.error(`[Telegram] Failed to stop bot:`, e);
    }
  }
  return false;
}

module.exports = {
  startTelegramBot,
  startTelegramGatewayBot,
  startTelegramRelayBot,
  sendTelegramPost,
  broadcastTelegramPost,
  getTelegramFileLink,
  getTelegramBotStatus,
  listTelegramChats,
  stopTelegramBot,
};
