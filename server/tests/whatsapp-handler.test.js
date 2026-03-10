const clientInstances = [];

const mockLocalAuth = jest.fn((opts) => ({ ...opts }));
const mockMessageMedia = jest.fn((mime, data, filename) => ({
  mimetype: mime,
  data,
  filename,
}));

const mockClient = jest.fn((opts) => {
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
  };
  client.__handlers = handlers;
  clientInstances.push(client);
  return client;
});

const mockQrcode = {
  toDataURL: jest.fn().mockResolvedValue("data:image/png;base64,qr-data"),
};

const mockFs = {
  existsSync: jest.fn().mockReturnValue(false),
  rmSync: jest.fn(),
};

jest.mock("whatsapp-web.js", () => ({
  Client: mockClient,
  LocalAuth: mockLocalAuth,
  MessageMedia: mockMessageMedia,
}));

jest.mock("qrcode", () => mockQrcode);
jest.mock("fs", () => mockFs);

describe("whatsapp-handler unit tests", () => {
  let whatsappHandler;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    clientInstances.length = 0;
    mockFs.existsSync.mockReturnValue(false);
    mockQrcode.toDataURL.mockResolvedValue("data:image/png;base64,qr-data");
    whatsappHandler = require("../whatsapp-handler");
  });

  test("initial status is disconnected", () => {
    expect(whatsappHandler.getWAStatus()).toEqual({
      status: "disconnected",
      pairingCode: null,
      number: null,
    });
  });

  test("initWhatsApp creates client and initializes once", async () => {
    await whatsappHandler.initWhatsApp(jest.fn());
    expect(mockClient).toHaveBeenCalledTimes(1);
    expect(mockLocalAuth).toHaveBeenCalledTimes(1);
    expect(clientInstances[0].initialize).toHaveBeenCalledTimes(1);
  });

  test("qr event updates status and getQrDataURL converts QR", async () => {
    await whatsappHandler.initWhatsApp(jest.fn());
    const client = clientInstances[0];

    client.__handlers.qr("qr-payload-text");

    const status = whatsappHandler.getWAStatus();
    expect(status.status).toBe("qr");

    const qrDataUrl = await whatsappHandler.getQrDataURL();
    expect(mockQrcode.toDataURL).toHaveBeenCalledWith("qr-payload-text");
    expect(qrDataUrl).toBe("data:image/png;base64,qr-data");
  });

  test("ready event marks connected and sends welcome self-message", async () => {
    await whatsappHandler.initWhatsApp(jest.fn());
    const client = clientInstances[0];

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
    await whatsappHandler.initWhatsApp(jest.fn());
    const client = clientInstances[0];
    client.requestPairingCode.mockResolvedValueOnce("112233");

    const result =
      await whatsappHandler.requestPairingCode("+1 (555) 123-4567");
    expect(client.requestPairingCode).toHaveBeenCalledWith("15551234567");
    expect(result).toEqual({ code: "112233" });
    expect(whatsappHandler.getWAStatus().pairingCode).toBe("112233");
  });

  test("requestPairingCode uses the page-level pairing flow when Puppeteer page is available", async () => {
    await whatsappHandler.initWhatsApp(jest.fn());
    const client = clientInstances[0];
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
      await whatsappHandler.requestPairingCode("+1 (555) 123-4567");

    expect(result).toEqual({ code: "778899" });
    expect(client.requestPairingCode).not.toHaveBeenCalled();
    expect(whatsappHandler.getWAStatus().pairingCode).toBe("778899");
  });

  test("requestPairingCode normalizes object failures from the page pairing flow", async () => {
    await whatsappHandler.initWhatsApp(jest.fn());
    const client = clientInstances[0];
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
        .mockRejectedValueOnce(new Error('pairing_flow_failed:{"status":409}'))
        .mockResolvedValueOnce({
          ready: true,
          state: "UNPAIRED",
          hasAuthStore: true,
          hasPairingUtils: true,
        }),
    };

    const result =
      await whatsappHandler.requestPairingCode("+1 (555) 123-4567");

    expect(result).toEqual({
      error:
        "WhatsApp could not generate a phone-number pairing code right now. Wait for the login screen to stabilize, then try again, or use the QR option.",
    });
  });

  test("message_create event invokes AI callback and replies for direct chats", async () => {
    const aiCallback = jest.fn().mockResolvedValue("AI response");
    await whatsappHandler.initWhatsApp(aiCallback);
    const client = clientInstances[0];

    const typingMock = jest.fn().mockResolvedValue(true);
    const msg = {
      fromMe: false,
      from: "15550000000@c.us",
      to: "15550000000@c.us",
      body: "hello",
      getChat: jest.fn().mockResolvedValue({ sendStateTyping: typingMock }),
      reply: jest.fn().mockResolvedValue(true),
    };

    await client.__handlers.message_create(msg);

    expect(aiCallback).toHaveBeenCalledWith("hello", "15550000000@c.us");
    expect(typingMock).toHaveBeenCalledTimes(1);
    expect(msg.reply).toHaveBeenCalledWith("AI response");
  });

  test("message_create ignores own non-self messages", async () => {
    const aiCallback = jest.fn().mockResolvedValue("AI response");
    await whatsappHandler.initWhatsApp(aiCallback);
    const client = clientInstances[0];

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
    await whatsappHandler.initWhatsApp(jest.fn());
    const client = clientInstances[0];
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
    await whatsappHandler.initWhatsApp(jest.fn());
    const client = clientInstances[0];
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
    await whatsappHandler.initWhatsApp(jest.fn());
    const client = clientInstances[0];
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
});
