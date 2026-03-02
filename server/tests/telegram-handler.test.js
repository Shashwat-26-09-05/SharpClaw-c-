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
    sendChatAction: jest.fn().mockResolvedValue(true),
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
});
