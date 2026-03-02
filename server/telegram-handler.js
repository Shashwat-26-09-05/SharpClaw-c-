const TelegramBot = require("node-telegram-bot-api");

// Store active bots by botId
const activeBots = new Map();
const TELEGRAM_MAX_MESSAGE = 3900;
const START_MESSAGE =
  "Hi! I am online and ready to help. Send me your question.";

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

async function startTelegramBot(botId, token, aiCallback) {
  if (activeBots.has(botId)) {
    await stopTelegramBot(botId);
  }

  try {
    const bot = new TelegramBot(token, { polling: true });

    // Remove any existing webhook to ensure polling works without Conflicts
    bot
      .deleteWebHook()
      .catch((err) =>
        console.error("[Telegram] Failed to delete webhook:", err.message),
      );

    bot.on("message", async (msg) => {
      const chatId = msg.chat.id;
      const text = msg.text || "";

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

    activeBots.set(botId, bot);
    const me = await bot.getMe();
    console.log(`[Telegram] Bot started for ${botId} (@${me.username})`);
    return { success: true, username: me.username };
  } catch (err) {
    console.error(`[Telegram] Failed to start bot for ${botId}:`, err);
    return { success: false };
  }
}

async function stopTelegramBot(botId) {
  if (activeBots.has(botId)) {
    const bot = activeBots.get(botId);
    try {
      await bot.stopPolling();
      activeBots.delete(botId);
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
  stopTelegramBot,
};
