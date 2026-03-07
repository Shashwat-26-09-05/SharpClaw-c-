const botInstances = [];

const mockTelegramBot = jest.fn((token, options) => {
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

jest.mock("node-telegram-bot-api", () => mockTelegramBot);

describe("telegram-handler unit tests", () => {
  let telegramHandler;

  beforeEach(() => {
    jest.resetModules();
    botInstances.length = 0;
    mockTelegramBot.mockClear();
    telegramHandler = require("../telegram-handler");
  });

  test("startTelegramBot starts polling bot and returns username", async () => {
    const aiCb = jest.fn().mockResolvedValue("hello from ai");
    const result = await telegramHandler.startTelegramBot(
      "bot-1",
      "123:token",
      aiCb,
    );

    expect(result).toEqual({ success: true, username: "sharp_test_bot" });
    expect(mockTelegramBot).toHaveBeenCalledWith("123:token", {
      polling: true,
    });
    expect(botInstances[0].deleteWebHook).toHaveBeenCalledTimes(1);
  });

  test("startTelegramBot does not send unsolicited startup messages", async () => {
    const aiCb = jest.fn().mockResolvedValue("ok");

    await telegramHandler.startTelegramBot("bot-welcome", "123:token", aiCb);
    expect(botInstances[0].sendMessage).not.toHaveBeenCalled();
  });

  test("message handler processes /start command", async () => {
    const aiCb = jest.fn().mockResolvedValue("ai reply");
    await telegramHandler.startTelegramBot("bot-start", "123:token", aiCb);
    const bot = botInstances[0];

    await bot.handlers.message({ chat: { id: 22 }, text: "/start" });
    expect(bot.sendMessage).toHaveBeenCalledWith(
      22,
      "Hi! I am online and ready to help. Send me your question.",
      expect.any(Object),
    );
    expect(aiCb).not.toHaveBeenCalled();
  });

  test("message handler calls AI callback and sends response", async () => {
    const aiCb = jest.fn().mockResolvedValue("computed answer");
    await telegramHandler.startTelegramBot("bot-msg", "123:token", aiCb);
    const bot = botInstances[0];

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
    const aiCb = jest
      .fn()
      .mockResolvedValue(
        "I can help with:\n\n* **Checking balance**\n* **Downloading invoices**\nSee [Billing](https://example.com/billing)",
      );
    await telegramHandler.startTelegramBot("bot-md", "123:token", aiCb);
    const bot = botInstances[0];

    await bot.handlers.message({ chat: { id: 101 }, text: "help" });

    expect(bot.sendMessage).toHaveBeenCalledWith(
      101,
      "I can help with:\n\n- Checking balance\n- Downloading invoices\nSee Billing (https://example.com/billing)",
      expect.any(Object),
    );
  });

  test("message handler sends fallback for empty AI response", async () => {
    const aiCb = jest.fn().mockResolvedValue("");
    await telegramHandler.startTelegramBot("bot-empty", "123:token", aiCb);
    const bot = botInstances[0];

    await bot.handlers.message({ chat: { id: 77 }, text: "hello" });

    expect(bot.sendMessage).toHaveBeenCalledWith(
      77,
      "Sorry, my AI brain returned an empty response.",
      expect.any(Object),
    );
  });

  test("message handler catches callback errors and sends error text", async () => {
    const aiCb = jest.fn().mockRejectedValue(new Error("boom"));
    await telegramHandler.startTelegramBot("bot-err", "123:token", aiCb);
    const bot = botInstances[0];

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
    const aiCb = jest.fn().mockResolvedValue("ok");
    await telegramHandler.startTelegramBot("dup-bot", "123:token", aiCb);
    const firstBot = botInstances[0];

    await telegramHandler.startTelegramBot("dup-bot", "123:token-2", aiCb);

    expect(firstBot.stopPolling).toHaveBeenCalledTimes(1);
    expect(botInstances.length).toBe(2);
  });

  test("stopTelegramBot returns false for unknown bot", async () => {
    const stopped = await telegramHandler.stopTelegramBot("missing");
    expect(stopped).toBe(false);
  });

  test("stopTelegramBot returns true for active bot", async () => {
    const aiCb = jest.fn().mockResolvedValue("ok");
    await telegramHandler.startTelegramBot("bot-stop", "123:token", aiCb);
    const bot = botInstances[0];

    const stopped = await telegramHandler.stopTelegramBot("bot-stop");
    expect(stopped).toBe(true);
    expect(bot.stopPolling).toHaveBeenCalledTimes(1);
  });

  test("startTelegramRelayBot handles caption + photo payload and sends callback ack", async () => {
    const relayCb = jest.fn().mockResolvedValue("Posted successfully.");
    await telegramHandler.startTelegramRelayBot(
      "relay-bot",
      "123:token",
      relayCb,
      {
        allowedSourceChatIds: ["42"],
      },
    );
    const bot = botInstances[0];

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
    const relayCb = jest.fn().mockResolvedValue("ok");
    await telegramHandler.startTelegramRelayBot(
      "relay-bot-auth",
      "123:token",
      relayCb,
      {
        allowedSourceChatIds: ["42"],
      },
    );
    const bot = botInstances[0];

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
    const aiCb = jest.fn().mockResolvedValue("ok");
    await telegramHandler.startTelegramBot("bot-send-photo", "123:token", aiCb);
    const bot = botInstances[0];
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
    const aiCb = jest.fn().mockResolvedValue("ok");
    await telegramHandler.startTelegramBot("bot-broadcast", "123:token", aiCb);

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
    const aiCb = jest.fn().mockResolvedValue("ok");
    await telegramHandler.startTelegramBot("bot-file-link", "123:token", aiCb);

    const fileLink = await telegramHandler.getTelegramFileLink(
      "bot-file-link",
      "abc-file-id",
    );
    expect(fileLink).toContain("api.telegram.org");
  });

  test("listTelegramChats returns observed chat metadata", async () => {
    const aiCb = jest.fn().mockResolvedValue("ok");
    await telegramHandler.startTelegramBot("bot-chat-list", "123:token", aiCb);
    const bot = botInstances[0];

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
