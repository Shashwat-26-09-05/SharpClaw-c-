"use strict";

const {
  CHANNEL_CONNECTIONS_FILE,
  decryptSecret,
  encryptSecret,
  readJsonFile,
  safeText,
  writeJsonFile,
} = require("./channel-utils");

const CHANNEL_STATUS = Object.freeze({
  NOT_CONNECTED: "not_connected",
  CONNECTING: "connecting",
  CONNECTED: "connected",
  NEEDS_ATTENTION: "needs_attention",
  DISCONNECTED: "disconnected",
});

const STATUS_LABELS = Object.freeze({
  [CHANNEL_STATUS.NOT_CONNECTED]: "Not Connected",
  [CHANNEL_STATUS.CONNECTING]: "Connecting",
  [CHANNEL_STATUS.CONNECTED]: "Connected",
  [CHANNEL_STATUS.NEEDS_ATTENTION]: "Needs Attention",
  [CHANNEL_STATUS.DISCONNECTED]: "Disconnected",
});

const STATUS_TONES = Object.freeze({
  [CHANNEL_STATUS.NOT_CONNECTED]: "neutral",
  [CHANNEL_STATUS.CONNECTING]: "pending",
  [CHANNEL_STATUS.CONNECTED]: "success",
  [CHANNEL_STATUS.NEEDS_ATTENTION]: "warning",
  [CHANNEL_STATUS.DISCONNECTED]: "muted",
});

const SUPPORTED_CHANNELS = Object.freeze(["telegram", "whatsapp", "webchat"]);

function connectionKey(botId, channel) {
  return `${safeText(botId)}::${safeText(channel)}`;
}

function cloneRecord(record) {
  return JSON.parse(JSON.stringify(record));
}

function normalizeConnectionRecord(raw) {
  const record = raw && typeof raw === "object" ? raw : {};
  const botId = safeText(record.botId);
  const channel = safeText(record.channel);
  if (!botId || !SUPPORTED_CHANNELS.includes(channel)) return null;

  const status =
    Object.values(CHANNEL_STATUS).includes(record.status) &&
    String(record.status).trim()
      ? record.status
      : CHANNEL_STATUS.NOT_CONNECTED;

  return {
    botId,
    channel,
    status,
    createdAt: Number(record.createdAt) || Date.now(),
    updatedAt: Number(record.updatedAt) || Date.now(),
    connectedAt: Number(record.connectedAt) || 0,
    disconnectedAt: Number(record.disconnectedAt) || 0,
    lastCheckedAt: Number(record.lastCheckedAt) || 0,
    lastHealthyAt: Number(record.lastHealthyAt) || 0,
    lastMessageAt: Number(record.lastMessageAt) || 0,
    retryCount: Number(record.retryCount) || 0,
    nextRetryAt: Number(record.nextRetryAt) || 0,
    canReply: record.canReply !== false,
    authMode: safeText(record.authMode, "instant"),
    healthState: safeText(record.healthState, "idle"),
    lastError: safeText(record.lastError),
    statusReason: safeText(record.statusReason),
    botSnapshot:
      record.botSnapshot && typeof record.botSnapshot === "object"
        ? { ...record.botSnapshot }
        : {},
    metadata:
      record.metadata && typeof record.metadata === "object"
        ? { ...record.metadata }
        : {},
    notifications: Array.isArray(record.notifications)
      ? record.notifications
          .filter((item) => item && typeof item === "object")
          .map((item) => ({
            id: safeText(item.id) || `note_${Date.now()}`,
            level: safeText(item.level, "info"),
            message: safeText(item.message),
            createdAt: Number(item.createdAt) || Date.now(),
            resolvedAt: Number(item.resolvedAt) || 0,
          }))
      : [],
    secrets:
      record.secrets && typeof record.secrets === "object"
        ? { ...record.secrets }
        : {},
  };
}

function createDefaultConnection(botId, channel, seed = {}) {
  const now = Date.now();
  return normalizeConnectionRecord({
    botId,
    channel,
    status: CHANNEL_STATUS.NOT_CONNECTED,
    createdAt: now,
    updatedAt: now,
    connectedAt: 0,
    disconnectedAt: 0,
    lastCheckedAt: 0,
    lastHealthyAt: 0,
    lastMessageAt: 0,
    retryCount: 0,
    nextRetryAt: 0,
    canReply: channel !== "webchat",
    authMode:
      channel === "whatsapp"
        ? "qr"
        : channel === "telegram"
          ? "login"
          : "instant",
    healthState: "idle",
    lastError: "",
    statusReason: "",
    botSnapshot: {},
    metadata: {},
    notifications: [],
    secrets: {},
    ...seed,
  });
}

function sanitizeConnection(record) {
  const clone = cloneRecord(record);
  delete clone.secrets;
  clone.statusLabel = STATUS_LABELS[clone.status] || "Not Connected";
  clone.statusTone = STATUS_TONES[clone.status] || "neutral";
  clone.connected = clone.status === CHANNEL_STATUS.CONNECTED;
  clone.hasNotifications = Array.isArray(clone.notifications)
    ? clone.notifications.some((item) => !item.resolvedAt)
    : false;
  return clone;
}

function createChannelConnectionStore() {
  const seed = readJsonFile(CHANNEL_CONNECTIONS_FILE, []);
  const records = new Map();

  for (const item of Array.isArray(seed) ? seed : []) {
    const normalized = normalizeConnectionRecord(item);
    if (!normalized) continue;
    records.set(
      connectionKey(normalized.botId, normalized.channel),
      normalized,
    );
  }

  function persist() {
    writeJsonFile(CHANNEL_CONNECTIONS_FILE, [...records.values()]);
  }

  function list(botId = "") {
    const safeBotId = safeText(botId);
    return [...records.values()]
      .filter((item) => !safeBotId || item.botId === safeBotId)
      .map((item) => cloneRecord(item));
  }

  function get(botId, channel) {
    return cloneRecord(
      records.get(connectionKey(botId, channel)) ||
        createDefaultConnection(botId, channel),
    );
  }

  function ensure(botId, channel, seedData = {}) {
    const key = connectionKey(botId, channel);
    if (!records.has(key)) {
      records.set(key, createDefaultConnection(botId, channel, seedData));
      persist();
    }
    return cloneRecord(records.get(key));
  }

  function save(record) {
    const normalized = normalizeConnectionRecord(record);
    if (!normalized) return null;
    records.set(
      connectionKey(normalized.botId, normalized.channel),
      normalized,
    );
    persist();
    return cloneRecord(normalized);
  }

  function patch(botId, channel, patchData = {}) {
    const current = ensure(botId, channel);
    const next = normalizeConnectionRecord({
      ...current,
      ...patchData,
      botId: current.botId,
      channel: current.channel,
      updatedAt: Date.now(),
      metadata: {
        ...(current.metadata || {}),
        ...(patchData.metadata || {}),
      },
      botSnapshot: {
        ...(current.botSnapshot || {}),
        ...(patchData.botSnapshot || {}),
      },
      secrets: {
        ...(current.secrets || {}),
        ...(patchData.secrets || {}),
      },
      notifications:
        patchData.notifications !== undefined
          ? patchData.notifications
          : current.notifications,
    });
    return save(next);
  }

  function setSecret(botId, channel, name, plainValue) {
    const safeName = safeText(name);
    if (!safeName) return get(botId, channel);
    return patch(botId, channel, {
      secrets: {
        [safeName]: plainValue ? encryptSecret(plainValue) : "",
      },
    });
  }

  function getSecret(botId, channel, name) {
    const safeName = safeText(name);
    if (!safeName) return "";
    const record = ensure(botId, channel);
    return decryptSecret(record.secrets?.[safeName]);
  }

  function addNotification(botId, channel, level, message) {
    const current = ensure(botId, channel);
    const existing = (current.notifications || []).find(
      (item) =>
        !item.resolvedAt &&
        item.level === safeText(level, "info") &&
        item.message === safeText(message),
    );
    if (existing) return current;
    const note = {
      id: `note_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      level: safeText(level, "info"),
      message: safeText(message),
      createdAt: Date.now(),
      resolvedAt: 0,
    };
    return patch(botId, channel, {
      notifications: [...(current.notifications || []), note].slice(-12),
    });
  }

  function resolveNotifications(botId, channel) {
    const current = ensure(botId, channel);
    return patch(botId, channel, {
      notifications: (current.notifications || []).map((item) => ({
        ...item,
        resolvedAt: item.resolvedAt || Date.now(),
      })),
    });
  }

  return {
    CHANNEL_STATUS,
    STATUS_LABELS,
    SUPPORTED_CHANNELS,
    addNotification,
    ensure,
    get,
    getSecret,
    list,
    patch,
    resolveNotifications,
    sanitizeConnection,
    save,
    setSecret,
  };
}

module.exports = {
  CHANNEL_STATUS,
  STATUS_LABELS,
  SUPPORTED_CHANNELS,
  createChannelConnectionStore,
  sanitizeConnection,
};
