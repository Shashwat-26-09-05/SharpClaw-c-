const clientInstances = [];

const mockLocalAuth = jest.fn((opts) => ({ ...opts }));

const mockClient = jest.fn((opts) => {
    const handlers = {};
    const client = {
        opts,
        info: {
            wid: {
                _serialized: '15550000000@c.us',
                user: '15550000000',
            },
        },
        on: jest.fn((event, cb) => {
            handlers[event] = cb;
        }),
        initialize: jest.fn().mockResolvedValue(true),
        destroy: jest.fn().mockResolvedValue(true),
        logout: jest.fn().mockResolvedValue(true),
        requestPairingCode: jest.fn().mockResolvedValue('654321'),
        sendMessage: jest.fn().mockResolvedValue(true),
    };
    client.__handlers = handlers;
    clientInstances.push(client);
    return client;
});

const mockQrcode = {
    toDataURL: jest.fn().mockResolvedValue('data:image/png;base64,qr-data'),
};

const mockFs = {
    existsSync: jest.fn().mockReturnValue(false),
    rmSync: jest.fn(),
};

jest.mock('whatsapp-web.js', () => ({
    Client: mockClient,
    LocalAuth: mockLocalAuth,
}));

jest.mock('qrcode', () => mockQrcode);
jest.mock('fs', () => mockFs);

describe('whatsapp-handler unit tests', () => {
    let whatsappHandler;

    beforeEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        clientInstances.length = 0;
        mockFs.existsSync.mockReturnValue(false);
        mockQrcode.toDataURL.mockResolvedValue('data:image/png;base64,qr-data');
        whatsappHandler = require('../whatsapp-handler');
    });

    test('initial status is disconnected', () => {
        expect(whatsappHandler.getWAStatus()).toEqual({
            status: 'disconnected',
            pairingCode: null,
            number: null,
        });
    });

    test('initWhatsApp creates client and initializes once', async () => {
        await whatsappHandler.initWhatsApp(jest.fn());
        expect(mockClient).toHaveBeenCalledTimes(1);
        expect(mockLocalAuth).toHaveBeenCalledTimes(1);
        expect(clientInstances[0].initialize).toHaveBeenCalledTimes(1);
    });

    test('qr event updates status and getQrDataURL converts QR', async () => {
        await whatsappHandler.initWhatsApp(jest.fn());
        const client = clientInstances[0];

        client.__handlers.qr('qr-payload-text');

        const status = whatsappHandler.getWAStatus();
        expect(status.status).toBe('qr');

        const qrDataUrl = await whatsappHandler.getQrDataURL();
        expect(mockQrcode.toDataURL).toHaveBeenCalledWith('qr-payload-text');
        expect(qrDataUrl).toBe('data:image/png;base64,qr-data');
    });

    test('ready event marks connected and sends welcome self-message', async () => {
        await whatsappHandler.initWhatsApp(jest.fn());
        const client = clientInstances[0];

        await client.__handlers.ready();

        expect(whatsappHandler.getWAStatus().status).toBe('connected');
        expect(client.sendMessage).toHaveBeenCalledWith(
            '15550000000@c.us',
            expect.stringContaining('Sharp AI Bot is online')
        );
    });

    test('requestPairingCode returns error when client not initialized', async () => {
        const result = await whatsappHandler.requestPairingCode('+15551234567');
        expect(result).toEqual({ error: 'Client not initialized' });
    });

    test('requestPairingCode strips non-digits and stores code', async () => {
        await whatsappHandler.initWhatsApp(jest.fn());
        const client = clientInstances[0];
        client.requestPairingCode.mockResolvedValueOnce('112233');

        const result = await whatsappHandler.requestPairingCode('+1 (555) 123-4567');
        expect(client.requestPairingCode).toHaveBeenCalledWith('15551234567');
        expect(result).toEqual({ code: '112233' });
        expect(whatsappHandler.getWAStatus().pairingCode).toBe('112233');
    });

    test('message_create event invokes AI callback and replies for direct chats', async () => {
        const aiCallback = jest.fn().mockResolvedValue('AI response');
        await whatsappHandler.initWhatsApp(aiCallback);
        const client = clientInstances[0];

        const typingMock = jest.fn().mockResolvedValue(true);
        const msg = {
            fromMe: false,
            from: '15550000000@c.us',
            to: '15550000000@c.us',
            body: 'hello',
            getChat: jest.fn().mockResolvedValue({ sendStateTyping: typingMock }),
            reply: jest.fn().mockResolvedValue(true),
        };

        await client.__handlers.message_create(msg);

        expect(aiCallback).toHaveBeenCalledWith('hello', '15550000000@c.us');
        expect(typingMock).toHaveBeenCalledTimes(1);
        expect(msg.reply).toHaveBeenCalledWith('AI response');
    });

    test('message_create ignores own non-self messages', async () => {
        const aiCallback = jest.fn().mockResolvedValue('AI response');
        await whatsappHandler.initWhatsApp(aiCallback);
        const client = clientInstances[0];

        const msg = {
            fromMe: true,
            from: '15550000000@c.us',
            to: 'other@c.us',
            body: 'hello',
            getChat: jest.fn(),
            reply: jest.fn(),
        };

        await client.__handlers.message_create(msg);

        expect(aiCallback).not.toHaveBeenCalled();
        expect(msg.reply).not.toHaveBeenCalled();
    });

    test('logoutWhatsApp destroys client and clears sessions directory', async () => {
        await whatsappHandler.initWhatsApp(jest.fn());
        const client = clientInstances[0];
        mockFs.existsSync.mockReturnValue(true);

        const result = await whatsappHandler.logoutWhatsApp();
        expect(result).toBe(true);
        expect(client.logout).toHaveBeenCalledTimes(1);
        expect(client.destroy).toHaveBeenCalledTimes(1);
        expect(mockFs.rmSync).toHaveBeenCalledTimes(1);
        expect(whatsappHandler.getWAStatus().status).toBe('disconnected');
    });

    test('logoutWhatsApp returns false if no active client', async () => {
        const result = await whatsappHandler.logoutWhatsApp();
        expect(result).toBe(false);
    });

    test('getWANumber returns null when disconnected', () => {
        expect(whatsappHandler.getWANumber()).toBeNull();
    });
});
