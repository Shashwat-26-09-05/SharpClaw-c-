"use strict";

const {
  CHANNEL_CONNECTIONS_FILE,
  decryptSecret,
  encryptSecret,
  readJsonFile,
  safeText,
  writeJsonFile,
} = require("./channel-utils");

const FIRESTORE_CHANNEL_CONNECTIONS_COLLECTION =
  process.env.FIRESTORE_CHANNEL_CONNECTIONS_COLLECTION || "channelConnections";
const ENABLE_CHANNEL_FIRESTORE =
  process.env.ENABLE_CHANNEL_FIRESTORE !== "false" &&
  (process.env.NODE_ENV !== "test" ||
    process.env.ENABLE_CHANNEL_FIRESTORE_IN_TEST === "true");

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

function connectionDocId(botId, channel) {
  return `${safeText(botId)}__${safeText(channel)}`;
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

function createChannelConnectionStore(options = {}) {
  const firestoreDb = options.firestoreDb || null;
  const firestoreCollection =
    firestoreDb && ENABLE_CHANNEL_FIRESTORE
      ? firestoreDb.collection(
          safeText(
            options.collectionName,
            FIRESTORE_CHANNEL_CONNECTIONS_COLLECTION,
          ),
        )
      : null;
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

  let firestoreFlushTimer = null;
  const pendingFirestoreWrites = new Map();
  let readyPromise = Promise.resolve();

  function persistLocal() {
    if (firestoreCollection) return;
    writeJsonFile(CHANNEL_CONNECTIONS_FILE, [...records.values()]);
  }

  function scheduleFirestorePersist(record) {
    if (!firestoreCollection || !record) return;
    pendingFirestoreWrites.set(
      connectionDocId(record.botId, record.channel),
      cloneRecord(record),
    );
    if (firestoreFlushTimer) return;

    firestoreFlushTimer = setTimeout(async () => {
      const pending = [...pendingFirestoreWrites.entries()];
      pendingFirestoreWrites.clear();
      firestoreFlushTimer = null;

      for (const [docId, value] of pending) {
        try {
          await firestoreCollection.doc(docId).set(value, { merge: true });
        } catch (err) {
          console.warn(
            `[Channels] Failed to persist connection ${docId} to Firestore:`,
            err.message,
          );
        }
      }
    }, 250);

    if (typeof firestoreFlushTimer.unref === "function") {
      firestoreFlushTimer.unref();
    }
  }

  function scheduleFullFirestoreSync() {
    if (!firestoreCollection) return;
    for (const record of records.values()) {
      scheduleFirestorePersist(record);
    }
  }

  if (firestoreCollection) {
    readyPromise = (async () => {
      try {
        const snapshot = await firestoreCollection.get();
        const nextRecords = new Map();
        let loadedCount = 0;

        snapshot.forEach((doc) => {
          const normalized = normalizeConnectionRecord(doc.data());
          if (!normalized) return;
          nextRecords.set(
            connectionKey(normalized.botId, normalized.channel),
            normalized,
          );
          loadedCount += 1;
        });

        if (loadedCount > 0) {
          records.clear();
          for (const [key, value] of nextRecords.entries()) {
            records.set(key, value);
          }
        } else if (records.size) {
          scheduleFullFirestoreSync();
        }
      } catch (err) {
        console.warn(
          "[Channels] Failed to load connection state from Firestore. Falling back to local cache:",
          err.message,
        );
      }
    })();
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
      const created = createDefaultConnection(botId, channel, seedData);
      records.set(key, created);
      persistLocal();
      scheduleFirestorePersist(created);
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
    persistLocal();
    scheduleFirestorePersist(normalized);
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
    ready: () => readyPromise,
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
