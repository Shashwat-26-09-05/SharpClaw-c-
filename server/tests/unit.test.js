const path = require("path");

const botInstances = [];
const clientInstances = [];
const TELEGRAM_TOKEN = "123:token";
const DEFAULT_WA_NUMBER = "+1 (555) 123-4567";
const RULES_PATH = path.resolve(__dirname, "..", "..", "firestore.rules");

var mockTelegramBot = jest.fn((token, options) => {
  const handlers = {};
  const bot = {
    token,
    options,
    handlers,
    deleteWebHook: jest.fn().mockResolvedValue(true),
    getUpdates: jest.fn().mockResolvedValue([]),
    sendMessage: jest.fn().mockResolvedValue({ ok: true }),
    sendPhoto: jest.fn().mockResolvedValue({ ok: true }),
    sendChatAction: jest.fn().mockResolvedValue(true),
    getFileLink: jest
      .fn()
      .mockResolvedValue("https://api.telegram.org/file/bot123/file.jpg"),
    getMe: jest.fn().mockResolvedValue({ username: "sharp_test_bot" }),
    stopPolling: jest.fn().mockResolvedValue(true),
    on: jest.fn((event, cb) => {
      handlers[event] = cb;
    }),
  };
  botInstances.push(bot);
  return bot;
});

var mockLocalAuth = jest.fn((opts) => ({ ...opts }));
var mockMessageMedia = jest.fn((mime, data, filename) => ({
  mimetype: mime,
  data,
  filename,
}));

var mockClient = jest.fn((opts) => {
  const handlers = {};
  const client = {
    opts,
    info: {
      wid: {
        _serialized: "15550000000@c.us",
        user: "15550000000",
      },
    },
    on: jest.fn((event, cb) => {
      handlers[event] = cb;
    }),
    initialize: jest.fn().mockResolvedValue(true),
    destroy: jest.fn().mockResolvedValue(true),
    logout: jest.fn().mockResolvedValue(true),
    requestPairingCode: jest.fn().mockResolvedValue("654321"),
    sendMessage: jest.fn().mockResolvedValue(true),
    getChats: jest.fn().mockResolvedValue([]),
    pupPage: null,
  };
  client.__handlers = handlers;
  clientInstances.push(client);
  return client;
});

var mockQrcode = {
  toDataURL: jest.fn().mockResolvedValue("data:image/png;base64,qr-data"),
};

var mockFs = {
  existsSync: jest.fn().mockReturnValue(false),
  rmSync: jest.fn(),
};

jest.mock("node-telegram-bot-api", () => mockTelegramBot);
jest.mock("whatsapp-web.js", () => ({
  Client: mockClient,
  LocalAuth: mockLocalAuth,
  MessageMedia: mockMessageMedia,
}));
jest.mock("qrcode", () => mockQrcode);
jest.mock("fs", () => mockFs);

function getLatestTelegramBot() {
  return botInstances[botInstances.length - 1];
}

function getLatestWhatsAppClient() {
  return clientInstances[clientInstances.length - 1];
}

function createResolvedCallback(value = "ok") {
  return jest.fn().mockResolvedValue(value);
}

async function startTelegramBot(
  telegramHandler,
  botId,
  aiCb = createResolvedCallback(),
) {
  await telegramHandler.startTelegramBot(botId, TELEGRAM_TOKEN, aiCb);
  return getLatestTelegramBot();
}

async function startTelegramRelayBot(
  telegramHandler,
  botId,
  relayCb = createResolvedCallback("ok"),
  options = { allowedSourceChatIds: ["42"] },
) {
  await telegramHandler.startTelegramRelayBot(
    botId,
    TELEGRAM_TOKEN,
    relayCb,
    options,
  );
  return getLatestTelegramBot();
}

async function initWhatsAppClient(
  whatsappHandler,
  aiCb = createResolvedCallback(),
) {
  await whatsappHandler.initWhatsApp(aiCb);
  return getLatestWhatsAppClient();
}

function createWhatsAppTypingMock() {
  return jest.fn().mockResolvedValue(true);
}

function createWhatsAppMessage({
  from = "15550000000@c.us",
  to = "15550000000@c.us",
  author,
  body = "hello",
  fromMe = false,
  type = "chat",
  chat = {},
} = {}) {
  const typingMock = createWhatsAppTypingMock();
  const mergedChat =
    chat && typeof chat === "object"
      ? {
          ...chat,
          sendStateTyping: chat.sendStateTyping || typingMock,
        }
      : { sendStateTyping: typingMock };

  return {
    typingMock,
    msg: {
      fromMe,
      from,
      to,
      author,
      body,
      type,
      getChat: jest.fn().mockResolvedValue(mergedChat),
      reply: jest.fn().mockResolvedValue(true),
    },
  };
}

function getRealFs() {
  return jest.requireActual("fs");
}

describe("Unit Test Suite", () => {
  let logSpy;
  let errorSpy;
  let warnSpy;

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  describe("Telegram Handler", () => {
    let telegramHandler;

    beforeEach(() => {
      jest.resetModules();
      botInstances.length = 0;
      mockTelegramBot.mockClear();
      telegramHandler = require("../telegram-handler");
    });

    test("startTelegramBot starts polling bot and returns username", async () => {
      const aiCb = createResolvedCallback("hello from ai");
      const result = await telegramHandler.startTelegramBot(
        "bot-1",
        TELEGRAM_TOKEN,
        aiCb,
      );

      expect(result).toEqual({ success: true, username: "sharp_test_bot" });
      expect(mockTelegramBot).toHaveBeenCalledWith(TELEGRAM_TOKEN, {
        polling: true,
      });
      expect(getLatestTelegramBot().deleteWebHook).toHaveBeenCalledTimes(1);
    });

    test("startTelegramBot does not send unsolicited startup messages", async () => {
      const aiCb = createResolvedCallback();

      const bot = await startTelegramBot(telegramHandler, "bot-welcome", aiCb);
      expect(bot.sendMessage).not.toHaveBeenCalled();
    });

    test("message handler processes /start command", async () => {
      const aiCb = createResolvedCallback("ai reply");
      const bot = await startTelegramBot(telegramHandler, "bot-start", aiCb);

      await bot.handlers.message({ chat: { id: 22 }, text: "/start" });
      expect(bot.sendMessage).toHaveBeenCalledWith(
        22,
        "Hi! I am online and ready to help. Send me your question.",
        expect.any(Object),
      );
      expect(aiCb).not.toHaveBeenCalled();
    });

    test("message handler calls AI callback and sends response", async () => {
      const aiCb = createResolvedCallback("computed answer");
      const bot = await startTelegramBot(telegramHandler, "bot-msg", aiCb);

      await bot.handlers.message({ chat: { id: 99 }, text: "hello" });

      expect(aiCb).toHaveBeenCalledWith("hello", "tg-99");
      expect(bot.sendChatAction).toHaveBeenCalledWith(99, "typing");
      expect(bot.sendMessage).toHaveBeenCalledWith(
        99,
        "computed answer",
        expect.any(Object),
      );
    });

    test("message handler normalizes markdown to telegram-friendly plain text", async () => {
      const aiCb = createResolvedCallback(
        "I can help with:\n\n* **Checking balance**\n* **Downloading invoices**\nSee [Billing](https://example.com/billing)",
      );
      const bot = await startTelegramBot(telegramHandler, "bot-md", aiCb);

      await bot.handlers.message({ chat: { id: 101 }, text: "help" });

      expect(bot.sendMessage).toHaveBeenCalledWith(
        101,
        "I can help with:\n\n- Checking balance\n- Downloading invoices\nSee Billing (https://example.com/billing)",
        expect.any(Object),
      );
    });

    test("message handler sends fallback for empty AI response", async () => {
      const bot = await startTelegramBot(
        telegramHandler,
        "bot-empty",
        createResolvedCallback(""),
      );

      await bot.handlers.message({ chat: { id: 77 }, text: "hello" });

      expect(bot.sendMessage).toHaveBeenCalledWith(
        77,
        "Sorry, my AI brain returned an empty response.",
        expect.any(Object),
      );
    });

    test("message handler catches callback errors and sends error text", async () => {
      const aiCb = jest.fn().mockRejectedValue(new Error("boom"));
      const bot = await startTelegramBot(telegramHandler, "bot-err", aiCb);

      await bot.handlers.message({ chat: { id: 66 }, text: "hello" });

      expect(bot.sendMessage).toHaveBeenCalledWith(
        66,
        expect.stringContaining(
          "Sorry, I encountered an error while processing your request: boom",
        ),
        expect.any(Object),
      );
    });

    test("starting same botId stops previous bot polling first", async () => {
      const aiCb = createResolvedCallback();
      const firstBot = await startTelegramBot(telegramHandler, "dup-bot", aiCb);

      await telegramHandler.startTelegramBot("dup-bot", "123:token-2", aiCb);

      expect(firstBot.stopPolling).toHaveBeenCalledTimes(1);
      expect(botInstances.length).toBe(2);
    });

    test("stopTelegramBot returns false for unknown bot", async () => {
      const stopped = await telegramHandler.stopTelegramBot("missing");
      expect(stopped).toBe(false);
    });

    test("stopTelegramBot returns true for active bot", async () => {
      const bot = await startTelegramBot(telegramHandler, "bot-stop");

      const stopped = await telegramHandler.stopTelegramBot("bot-stop");
      expect(stopped).toBe(true);
      expect(bot.stopPolling).toHaveBeenCalledTimes(1);
    });

    test("startTelegramRelayBot handles caption + photo payload and sends callback ack", async () => {
      const relayCb = createResolvedCallback("Posted successfully.");
      const bot = await startTelegramRelayBot(
        telegramHandler,
        "relay-bot",
        relayCb,
      );

      await bot.handlers.message({
        chat: { id: 42 },
        caption: "Launch update",
        photo: [
          { file_id: "small", file_size: 1000 },
          { file_id: "large", file_size: 9000 },
        ],
        message_id: 17,
      });

      expect(relayCb).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: "42",
          text: "Launch update",
          photoFileId: "large",
          messageId: 17,
        }),
      );
      expect(bot.sendMessage).toHaveBeenCalledWith(
        42,
        "Posted successfully.",
        expect.any(Object),
      );
    });

    test("startTelegramRelayBot blocks messages from unauthorized chats", async () => {
      const relayCb = createResolvedCallback();
      const bot = await startTelegramRelayBot(
        telegramHandler,
        "relay-bot-auth",
        relayCb,
      );

      await bot.handlers.message({
        chat: { id: 99 },
        text: "publish this",
        message_id: 100,
      });

      expect(relayCb).not.toHaveBeenCalled();
      expect(bot.sendMessage).toHaveBeenCalledWith(
        99,
        expect.stringContaining("not authorized"),
        expect.any(Object),
      );
    });

    test("sendTelegramPost uses sendPhoto when image buffer is present", async () => {
      const bot = await startTelegramBot(telegramHandler, "bot-send-photo");
      const imageBuffer = Buffer.from("pngdata");

      await telegramHandler.sendTelegramPost("bot-send-photo", {
        chatId: "-100123456789",
        text: "Caption text",
        imageBuffer,
        imageMimeType: "image/png",
        imageFileName: "post.png",
      });

      expect(bot.sendPhoto).toHaveBeenCalledWith(
        "-100123456789",
        imageBuffer,
        { caption: "Caption text" },
        expect.objectContaining({
          filename: "post.png",
          contentType: "image/png",
        }),
      );
    });

    test("broadcastTelegramPost returns delivery summary", async () => {
      await startTelegramBot(telegramHandler, "bot-broadcast");

      const result = await telegramHandler.broadcastTelegramPost(
        "bot-broadcast",
        {
          chatIds: ["-1001", "-1002"],
          text: "Text only post",
        },
      );

      expect(result.attempted).toBe(2);
      expect(result.delivered).toBe(2);
      expect(result.success).toBe(true);
    });

    test("getTelegramFileLink proxies underlying telegram client", async () => {
      await startTelegramBot(telegramHandler, "bot-file-link");

      const fileLink = await telegramHandler.getTelegramFileLink(
        "bot-file-link",
        "abc-file-id",
      );
      expect(fileLink).toContain("api.telegram.org");
    });

    test("listTelegramChats returns observed chat metadata", async () => {
      const bot = await startTelegramBot(telegramHandler, "bot-chat-list");

      await bot.handlers.message({
        chat: { id: -100200300, type: "supergroup", title: "Launch Crew" },
        text: "hello",
      });
      await bot.handlers.message({
        chat: { id: 99887766, type: "private", first_name: "Ava" },
        text: "help",
      });

      const chats = telegramHandler.listTelegramChats("bot-chat-list");
      expect(chats.length).toBe(2);
      expect(chats.some((c) => c.id === "-100200300")).toBe(true);
      expect(chats.some((c) => c.title === "Ava")).toBe(true);
    });
  });

  describe("WhatsApp Handler", () => {
    let whatsappHandler;
    let whatsappConnector;

    beforeEach(() => {
      jest.resetModules();
      jest.clearAllMocks();
      clientInstances.length = 0;
      mockFs.existsSync.mockReturnValue(false);
      mockQrcode.toDataURL.mockResolvedValue("data:image/png;base64,qr-data");
      whatsappHandler = require("../whatsapp-handler");
      whatsappConnector = require("../connectors/whatsapp-connector");
    });

    test("initial status is disconnected", () => {
      expect(whatsappHandler.getWAStatus()).toEqual({
        status: "disconnected",
        pairingCode: null,
        number: null,
      });
    });

    test("initWhatsApp creates client and initializes once", async () => {
      const client = await initWhatsAppClient(whatsappHandler, jest.fn());
      expect(mockClient).toHaveBeenCalledTimes(1);
      expect(mockLocalAuth).toHaveBeenCalledTimes(1);
      expect(client.initialize).toHaveBeenCalledTimes(1);
    });

    test("qr event updates status and getQrDataURL converts QR", async () => {
      const client = await initWhatsAppClient(whatsappHandler, jest.fn());

      client.__handlers.qr("qr-payload-text");

      const status = whatsappHandler.getWAStatus();
      expect(status.status).toBe("qr");

      const qrDataUrl = await whatsappHandler.getQrDataURL();
      expect(mockQrcode.toDataURL).toHaveBeenCalledWith("qr-payload-text");
      expect(qrDataUrl).toBe("data:image/png;base64,qr-data");
    });

    test("ready event marks connected and sends welcome self-message", async () => {
      const client = await initWhatsAppClient(whatsappHandler, jest.fn());

      await client.__handlers.ready();

      expect(whatsappHandler.getWAStatus().status).toBe("connected");
      expect(client.sendMessage).toHaveBeenCalledWith(
        "15550000000@c.us",
        expect.stringContaining("SharpClaw Bot is online"),
      );
    });

    test("requestPairingCode returns error when client not initialized", async () => {
      const result = await whatsappHandler.requestPairingCode("+15551234567");
      expect(result).toEqual({ error: "Client not initialized" });
    });

    test("requestPairingCode strips non-digits and stores code", async () => {
      const client = await initWhatsAppClient(whatsappHandler, jest.fn());
      client.requestPairingCode.mockResolvedValueOnce("112233");

      const result =
        await whatsappHandler.requestPairingCode(DEFAULT_WA_NUMBER);
      expect(client.requestPairingCode).toHaveBeenCalledWith("15551234567");
      expect(result).toEqual({ code: "112233" });
      expect(whatsappHandler.getWAStatus().pairingCode).toBe("112233");
    });

    test("requestPairingCode uses the page-level pairing flow when Puppeteer page is available", async () => {
      const client = await initWhatsAppClient(whatsappHandler, jest.fn());
      client.pupPage = {
        evaluate: jest
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce({
            ready: true,
            state: "UNPAIRED",
            hasAuthStore: true,
            hasPairingUtils: true,
          })
          .mockResolvedValueOnce("778899"),
      };

      const result =
        await whatsappHandler.requestPairingCode(DEFAULT_WA_NUMBER);

      expect(result).toEqual({ code: "778899" });
      expect(client.requestPairingCode).not.toHaveBeenCalled();
      expect(whatsappHandler.getWAStatus().pairingCode).toBe("778899");
    });

    test("requestPairingCode normalizes object failures from the page pairing flow", async () => {
      const client = await initWhatsAppClient(whatsappHandler, jest.fn());
      client.pupPage = {
        evaluate: jest
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce({
            ready: true,
            state: "UNPAIRED",
            hasAuthStore: true,
            hasPairingUtils: true,
          })
          .mockRejectedValueOnce(
            new Error('pairing_flow_failed:{"status":409}'),
          )
          .mockResolvedValueOnce({
            ready: true,
            state: "UNPAIRED",
            hasAuthStore: true,
            hasPairingUtils: true,
          }),
      };

      const result =
        await whatsappHandler.requestPairingCode(DEFAULT_WA_NUMBER);

      expect(result).toEqual({
        error:
          "WhatsApp could not generate a phone-number pairing code right now. Wait for the login screen to stabilize, then try again, or use the QR option.",
      });
    });

    test("message_create event invokes AI callback and replies for direct chats", async () => {
      const aiCallback = createResolvedCallback("AI response");
      const client = await initWhatsAppClient(whatsappHandler, aiCallback);

      const { typingMock, msg } = createWhatsAppMessage();

      await client.__handlers.message_create(msg);

      expect(aiCallback).toHaveBeenCalledWith(
        "hello",
        "15550000000@c.us",
        expect.objectContaining({
          chatId: "15550000000@c.us",
          chatType: "direct",
          isGroup: false,
        }),
      );
      expect(typingMock).toHaveBeenCalledTimes(1);
      expect(msg.reply).toHaveBeenCalledWith("AI response");
    });

    test("message_create passes group chat metadata to the AI callback", async () => {
      const aiCallback = jest.fn(async (_message, _senderId, _meta) => {
        return "Group reply";
      });
      const client = await initWhatsAppClient(whatsappHandler, aiCallback);

      const { typingMock, msg } = createWhatsAppMessage({
        from: "120363000000000000@g.us",
        author: "15550000000@c.us",
        body: "hello group",
        chat: {
          id: { _serialized: "120363000000000000@g.us" },
          isGroup: true,
          name: "Alpha Community",
        },
      });

      await client.__handlers.message_create(msg);

      expect(aiCallback).toHaveBeenCalledWith(
        "hello group",
        "15550000000@c.us",
        expect.objectContaining({
          chatId: "120363000000000000@g.us",
          chatName: "Alpha Community",
          chatType: "group",
          isGroup: true,
        }),
      );
      expect(typingMock).toHaveBeenCalledTimes(1);
      expect(msg.reply).toHaveBeenCalledWith("Group reply");
    });

    test("message_create still passes metadata when the callback uses a default third parameter", async () => {
      const aiCallback = jest.fn(async (_message, _senderId, meta = {}) =>
        meta.chatType === "direct" ? "AI response" : "",
      );
      const client = await initWhatsAppClient(whatsappHandler, aiCallback);

      const { typingMock, msg } = createWhatsAppMessage();

      await client.__handlers.message_create(msg);

      expect(aiCallback).toHaveBeenCalledWith(
        "hello",
        "15550000000@c.us",
        expect.objectContaining({
          chatId: "15550000000@c.us",
          chatType: "direct",
          isGroup: false,
        }),
      );
      expect(typingMock).toHaveBeenCalledTimes(1);
      expect(msg.reply).toHaveBeenCalledWith("AI response");
    });

    test("message_create still replies when sendStateTyping fails in a group", async () => {
      const aiCallback = createResolvedCallback("Group reply");
      const client = await initWhatsAppClient(whatsappHandler, aiCallback);
      const typingError = new Error("typing not supported");
      const { msg } = createWhatsAppMessage({
        from: "120363000000000000@g.us",
        author: "15550000000@c.us",
        body: "hello group",
        chat: {
          id: { _serialized: "120363000000000000@g.us" },
          isGroup: true,
          name: "Alpha Community",
          sendStateTyping: jest.fn().mockRejectedValue(typingError),
        },
      });

      await client.__handlers.message_create(msg);

      expect(msg.reply).toHaveBeenCalledWith("Group reply");
    });

    test("message_create falls back to sendMessage when msg.reply fails", async () => {
      const aiCallback = createResolvedCallback("Group reply");
      const client = await initWhatsAppClient(whatsappHandler, aiCallback);
      const { msg } = createWhatsAppMessage({
        from: "120363000000000000@g.us",
        author: "15550000000@c.us",
        body: "hello group",
        chat: {
          id: { _serialized: "120363000000000000@g.us" },
          isGroup: true,
          name: "Alpha Community",
        },
      });
      msg.reply.mockRejectedValueOnce(new Error("reply failed"));

      await client.__handlers.message_create(msg);

      expect(client.sendMessage).toHaveBeenCalledWith(
        "120363000000000000@g.us",
        "Group reply",
      );
    });

    test("message_create processes fromMe messages in group chats", async () => {
      const aiCallback = createResolvedCallback("Group reply");
      const client = await initWhatsAppClient(whatsappHandler, aiCallback);
      const { msg } = createWhatsAppMessage({
        fromMe: true,
        from: "15550000000@c.us",
        to: "120363000000000000@g.us",
        body: "hello group",
        chat: {
          id: { _serialized: "120363000000000000@g.us" },
          isGroup: true,
          name: "Alpha Community",
        },
      });

      await client.__handlers.message_create(msg);

      expect(aiCallback).toHaveBeenCalledWith(
        "hello group",
        "120363000000000000@g.us",
        expect.objectContaining({
          chatId: "120363000000000000@g.us",
          chatType: "group",
          isGroup: true,
        }),
      );
      expect(msg.reply).toHaveBeenCalledWith("Group reply");
    });

    test("message_create ignores unavailable ciphertext placeholders", async () => {
      const aiCallback = createResolvedCallback("AI response");
      const client = await initWhatsAppClient(whatsappHandler, aiCallback);
      const { msg } = createWhatsAppMessage({
        fromMe: true,
        from: "15550000000@c.us",
        to: "120363000000000000@g.us",
        body: "Waiting for this message. Check your phone.",
        type: "ciphertext",
        chat: {
          id: { _serialized: "120363000000000000@g.us" },
          isGroup: true,
          name: "Alpha Community",
        },
      });

      await client.__handlers.message_create(msg);

      expect(aiCallback).not.toHaveBeenCalled();
      expect(msg.reply).not.toHaveBeenCalled();
    });

    test("message_create ignores tracked outbound echoes to avoid reply loops", async () => {
      const aiCallback = createResolvedCallback("AI response");
      const client = await initWhatsAppClient(whatsappHandler, aiCallback);
      const { msg: inboundMsg } = createWhatsAppMessage();

      await client.__handlers.message_create(inboundMsg);

      const { msg: echoMsg } = createWhatsAppMessage({
        fromMe: true,
        body: "AI response",
      });

      await client.__handlers.message_create(echoMsg);

      expect(aiCallback).toHaveBeenCalledTimes(1);
    });

    test("getInboundMessageContext restores direct chat ids when WhatsApp only returns user/server parts", async () => {
      const { getInboundMessageContext } = whatsappHandler.__private;
      const context = await getInboundMessageContext({
        from: "15551234567@c.us",
        getChat: jest.fn().mockResolvedValue({
          id: { user: "15551234567", server: "c.us" },
          isGroup: false,
          name: "Known Contact",
        }),
      });

      expect(context.meta).toEqual(
        expect.objectContaining({
          chatId: "15551234567@c.us",
          chatType: "direct",
          isGroup: false,
        }),
      );
      expect(context.senderId).toBe("15551234567@c.us");
    });

    test("getInboundMessageContext restores group chat ids when WhatsApp only returns user/server parts", async () => {
      const { getInboundMessageContext } = whatsappHandler.__private;
      const context = await getInboundMessageContext({
        from: "120363000000000000@g.us",
        author: "15551234567",
        getChat: jest.fn().mockResolvedValue({
          id: { user: "120363000000000000", server: "g.us" },
          isGroup: true,
          name: "Ops Group",
        }),
      });

      expect(context.meta).toEqual(
        expect.objectContaining({
          chatId: "120363000000000000@g.us",
          chatType: "group",
          isGroup: true,
        }),
      );
      expect(context.senderId).toBe("15551234567@c.us");
    });

    test("reply scope allows direct chats even when inbound ids arrive without a suffix", () => {
      const { shouldReplyToWhatsAppMessage } = whatsappConnector.__private;

      expect(
        shouldReplyToWhatsAppMessage(
          {
            metadata: {
              replyScope: "direct_only",
            },
          },
          {
            from: "15551234567@c.us",
            chatId: "15551234567",
            chatType: "",
          },
        ),
      ).toBe(true);
    });

    test("reply scope matches selected groups even when ids are stored or received without a suffix", () => {
      const { shouldReplyToWhatsAppMessage } = whatsappConnector.__private;

      expect(
        shouldReplyToWhatsAppMessage(
          {
            metadata: {
              replyScope: "allowed_chats",
              allowedChatIds: ["120363000000000000"],
            },
          },
          {
            from: "120363000000000000@g.us",
            chatId: "120363000000000000",
            chatType: "",
          },
        ),
      ).toBe(true);
      expect(
        shouldReplyToWhatsAppMessage(
          {
            metadata: {
              replyScope: "allowed_chats",
              allowedChatIds: ["120363000000000000"],
            },
          },
          {
            from: "120363000000000001@g.us",
            chatId: "120363000000000001",
            chatType: "",
          },
        ),
      ).toBe(false);
    });

    test("message_create ignores own non-self messages", async () => {
      const aiCallback = createResolvedCallback("AI response");
      const client = await initWhatsAppClient(whatsappHandler, aiCallback);

      const msg = {
        fromMe: true,
        from: "15550000000@c.us",
        to: "other@c.us",
        body: "hello",
        getChat: jest.fn(),
        reply: jest.fn(),
      };

      await client.__handlers.message_create(msg);

      expect(aiCallback).not.toHaveBeenCalled();
      expect(msg.reply).not.toHaveBeenCalled();
    });

    test("logoutWhatsApp destroys client and clears sessions directory", async () => {
      const client = await initWhatsAppClient(whatsappHandler, jest.fn());
      mockFs.existsSync.mockReturnValue(true);

      const result = await whatsappHandler.logoutWhatsApp();
      expect(result).toBe(true);
      expect(client.logout).toHaveBeenCalledTimes(1);
      expect(client.destroy).toHaveBeenCalledTimes(1);
      expect(mockFs.rmSync).toHaveBeenCalledTimes(1);
      expect(whatsappHandler.getWAStatus().status).toBe("disconnected");
    });

    test("logoutWhatsApp returns false if no active client", async () => {
      const result = await whatsappHandler.logoutWhatsApp();
      expect(result).toBe(false);
    });

    test("getWANumber returns null when disconnected", () => {
      expect(whatsappHandler.getWANumber()).toBeNull();
    });

    test("sendWhatsAppGroupPost returns disconnected error when client is offline", async () => {
      const result = await whatsappHandler.sendWhatsAppGroupPost({
        groupIds: ["123456789@g.us"],
        text: "Hello",
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/not connected/i);
    });

    test("sendWhatsAppGroupPost sends media + caption to configured groups", async () => {
      const client = await initWhatsAppClient(whatsappHandler, jest.fn());
      await client.__handlers.ready();

      const result = await whatsappHandler.sendWhatsAppGroupPost({
        groupIds: ["12345", "67890@g.us"],
        text: "Promo text",
        imageBase64: "aGVsbG8=",
        imageMimeType: "image/png",
        imageFileName: "promo.png",
      });

      expect(mockMessageMedia).toHaveBeenCalledWith(
        "image/png",
        "aGVsbG8=",
        "promo.png",
      );
      expect(client.sendMessage).toHaveBeenCalledWith(
        "12345@g.us",
        expect.any(Object),
        { caption: "Promo text" },
      );
      expect(client.sendMessage).toHaveBeenCalledWith(
        "67890@g.us",
        expect.any(Object),
        { caption: "Promo text" },
      );
      expect(result.attempted).toBe(2);
      expect(result.delivered).toBe(2);
      expect(result.success).toBe(true);
    });

    test("listWhatsAppGroups returns [] while disconnected", async () => {
      const groups = await whatsappHandler.listWhatsAppGroups();
      expect(groups).toEqual([]);
    });

    test("listWhatsAppGroups returns normalized group rows when connected", async () => {
      const client = await initWhatsAppClient(whatsappHandler, jest.fn());
      await client.__handlers.ready();
      client.getChats.mockResolvedValueOnce([
        {
          isGroup: true,
          id: { _serialized: "120363000000000001@g.us" },
          name: "Ops Room",
        },
        {
          isGroup: false,
          id: { _serialized: "15550000000@c.us" },
          name: "DM",
        },
        {
          isGroup: true,
          id: { _serialized: "120363000000000002@g.us" },
          formattedTitle: "Marketing",
        },
      ]);

      const groups = await whatsappHandler.listWhatsAppGroups();
      expect(groups).toEqual([
        { id: "120363000000000002@g.us", name: "Marketing" },
        { id: "120363000000000001@g.us", name: "Ops Room" },
      ]);
    });

    test("listWhatsAppGroups falls back to page chat store when getChats is empty", async () => {
      const client = await initWhatsAppClient(whatsappHandler, jest.fn());
      await client.__handlers.ready();
      client.getChats.mockResolvedValueOnce([]);
      client.pupPage = {
        evaluate: jest
          .fn()
          .mockResolvedValueOnce([
            { id: "120363000000000010@g.us", name: "Community Alpha" },
          ]),
      };

      const groups = await whatsappHandler.listWhatsAppGroups();

      expect(groups).toEqual([
        { id: "120363000000000010@g.us", name: "Community Alpha" },
      ]);
    });
  });

  describe("Firestore Rules", () => {
    test("firestore.rules file exists", () => {
      expect(getRealFs().existsSync(RULES_PATH)).toBe(true);
    });

    test("rules include expected core access patterns", () => {
      const rules = getRealFs().readFileSync(RULES_PATH, "utf8");

      expect(rules).toContain("rules_version = '2';");
      expect(rules).toContain("match /users/{userId}");
      expect(rules).toContain("match /bots/{botId}");
      expect(rules).toContain("match /faqs/{faqId}");
      expect(rules).toContain("allow read: if true;");
      expect(rules).toContain("match /{document=**}");
      expect(rules).toContain("allow read, write: if false;");
    });
  });

  describe("Alchemy Wallet Helpers", () => {
    test("generateOwnerPrivateKey returns distinct secp256k1-sized private keys", () => {
      jest.resetModules();
      const {
        generateOwnerPrivateKey,
        buildLegacyOwnerSeed,
      } = require("../alchemy-wallet");

      const first = generateOwnerPrivateKey();
      const second = generateOwnerPrivateKey();

      expect(first).toMatch(/^0x[a-f0-9]{64}$/);
      expect(second).toMatch(/^0x[a-f0-9]{64}$/);
      expect(first).not.toBe(second);
      expect(buildLegacyOwnerSeed("user-1", "user@example.com")).toBe(
        "user-1:user@example.com:sharp-polygon-v1",
      );
    });
  });

  describe("Channel Secret Utilities", () => {
    test("encryptSecret requires CHANNEL_SECRET_KEY outside tests", () => {
      const previousNodeEnv = process.env.NODE_ENV;
      const previousSecret = process.env.CHANNEL_SECRET_KEY;

      try {
        process.env.NODE_ENV = "development";
        delete process.env.CHANNEL_SECRET_KEY;
        jest.resetModules();

        const { encryptSecret } = require("../channel-utils");
        expect(() => encryptSecret("super-secret")).toThrow(
          /CHANNEL_SECRET_KEY/i,
        );
      } finally {
        process.env.NODE_ENV = previousNodeEnv;
        if (previousSecret === undefined) delete process.env.CHANNEL_SECRET_KEY;
        else process.env.CHANNEL_SECRET_KEY = previousSecret;
        jest.resetModules();
      }
    });
  });
});
