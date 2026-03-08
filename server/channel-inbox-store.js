"use strict";

const crypto = require("crypto");

const {
  CHANNEL_INBOX_FILE,
  readJsonFile,
  safeText,
  writeJsonFile,
} = require("./channel-utils");

const FIRESTORE_CHANNEL_INBOX_COLLECTION =
  process.env.FIRESTORE_CHANNEL_INBOX_COLLECTION || "channelInbox";
const ENABLE_CHANNEL_FIRESTORE =
  process.env.ENABLE_CHANNEL_FIRESTORE !== "false" &&
  (process.env.NODE_ENV !== "test" ||
    process.env.ENABLE_CHANNEL_FIRESTORE_IN_TEST === "true");

function normalizeMessage(raw) {
  const item = raw && typeof raw === "object" ? raw : {};
  return {
    id: safeText(item.id) || crypto.randomUUID(),
    direction: safeText(item.direction, "inbound"),
    text: safeText(item.text),
    createdAt: Number(item.createdAt) || Date.now(),
    senderId: safeText(item.senderId),
    senderName: safeText(item.senderName),
    deliveryState: safeText(item.deliveryState, "delivered"),
    meta: item.meta && typeof item.meta === "object" ? { ...item.meta } : {},
  };
}

function normalizeConversation(raw) {
  const item = raw && typeof raw === "object" ? raw : {};
  const botId = safeText(item.botId);
  const channel = safeText(item.channel);
  const participantId = safeText(item.participantId);
  const id = safeText(item.id);
  if (!botId || !channel || !participantId || !id) return null;

  const messages = Array.isArray(item.messages)
    ? item.messages
        .filter((message) => message && typeof message === "object")
        .map(normalizeMessage)
    : [];
  const lastMessage = messages[messages.length - 1] || null;

  return {
    id,
    lookupKey: `${botId}::${channel}::${participantId}`,
    botId,
    botName: safeText(item.botName, "Bot"),
    channel,
    participantId,
    participantName: safeText(item.participantName, participantId),
    participantAvatar: safeText(item.participantAvatar),
    participantHandle: safeText(item.participantHandle),
    status: safeText(item.status, "open"),
    unreadCount: Number(item.unreadCount) || 0,
    createdAt: Number(item.createdAt) || Date.now(),
    updatedAt: Number(item.updatedAt) || Date.now(),
    lastMessageAt: Number(item.lastMessageAt) || lastMessage?.createdAt || 0,
    preview: safeText(item.preview, lastMessage?.text || ""),
    canReply: item.canReply !== false,
    messages,
  };
}

function createChannelInboxStore(options = {}) {
  const firestoreDb = options.firestoreDb || null;
  const firestoreCollection =
    firestoreDb && ENABLE_CHANNEL_FIRESTORE
      ? firestoreDb.collection(
          safeText(options.collectionName, FIRESTORE_CHANNEL_INBOX_COLLECTION),
        )
      : null;
  const seed = readJsonFile(CHANNEL_INBOX_FILE, []);
  const byId = new Map();
  const byLookupKey = new Map();

  for (const item of Array.isArray(seed) ? seed : []) {
    const normalized = normalizeConversation(item);
    if (!normalized) continue;
    byId.set(normalized.id, normalized);
    byLookupKey.set(normalized.lookupKey, normalized.id);
  }

  let firestoreFlushTimer = null;
  const pendingFirestoreWrites = new Map();
  let readyPromise = Promise.resolve();

  function persistLocal() {
    if (firestoreCollection) return;
    writeJsonFile(CHANNEL_INBOX_FILE, [...byId.values()]);
  }

  function scheduleFirestorePersist(conversation) {
    if (!firestoreCollection || !conversation?.id) return;
    pendingFirestoreWrites.set(
      conversation.id,
      JSON.parse(JSON.stringify(conversation)),
    );
    if (firestoreFlushTimer) return;

    firestoreFlushTimer = setTimeout(async () => {
      const pending = [...pendingFirestoreWrites.entries()];
      pendingFirestoreWrites.clear();
      firestoreFlushTimer = null;

      for (const [id, value] of pending) {
        try {
          await firestoreCollection.doc(id).set(value, { merge: true });
        } catch (err) {
          console.warn(
            `[Channels] Failed to persist inbox conversation ${id} to Firestore:`,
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
    for (const conversation of byId.values()) {
      scheduleFirestorePersist(conversation);
    }
  }

  if (firestoreCollection) {
    readyPromise = (async () => {
      try {
        const snapshot = await firestoreCollection.get();
        const nextById = new Map();
        const nextByLookupKey = new Map();
        let loadedCount = 0;

        snapshot.forEach((doc) => {
          const normalized = normalizeConversation(doc.data());
          if (!normalized) return;
          nextById.set(normalized.id, normalized);
          nextByLookupKey.set(normalized.lookupKey, normalized.id);
          loadedCount += 1;
        });

        if (loadedCount > 0) {
          byId.clear();
          byLookupKey.clear();
          for (const [id, value] of nextById.entries()) {
            byId.set(id, value);
          }
          for (const [lookupKey, id] of nextByLookupKey.entries()) {
            byLookupKey.set(lookupKey, id);
          }
        } else if (byId.size) {
          scheduleFullFirestoreSync();
        }
      } catch (err) {
        console.warn(
          "[Channels] Failed to load inbox state from Firestore. Falling back to local cache:",
          err.message,
        );
      }
    })();
  }

  function list(botId = "") {
    const safeBotId = safeText(botId);
    return [...byId.values()]
      .filter((item) => !safeBotId || item.botId === safeBotId)
      .sort(
        (a, b) =>
          Number(b.lastMessageAt || 0) - Number(a.lastMessageAt || 0) ||
          a.participantName.localeCompare(b.participantName),
      )
      .map((item) => JSON.parse(JSON.stringify(item)));
  }

  function getById(id) {
    return JSON.parse(
      JSON.stringify(byId.get(String(id || "").trim()) || null),
    );
  }

  function ensureConversation(seedData = {}) {
    const botId = safeText(seedData.botId);
    const channel = safeText(seedData.channel);
    const participantId = safeText(seedData.participantId);
    if (!botId || !channel || !participantId) return null;

    const lookupKey = `${botId}::${channel}::${participantId}`;
    const existingId = byLookupKey.get(lookupKey);
    if (existingId && byId.has(existingId)) {
      const current = byId.get(existingId);
      const next = normalizeConversation({
        ...current,
        botName: seedData.botName || current.botName,
        participantName: seedData.participantName || current.participantName,
        participantAvatar:
          seedData.participantAvatar || current.participantAvatar,
        participantHandle:
          seedData.participantHandle || current.participantHandle,
        canReply:
          seedData.canReply !== undefined
            ? seedData.canReply
            : current.canReply,
      });
      byId.set(next.id, next);
      persistLocal();
      scheduleFirestorePersist(next);
      return JSON.parse(JSON.stringify(next));
    }

    const created = normalizeConversation({
      id: crypto.randomUUID(),
      lookupKey,
      botId,
      botName: safeText(seedData.botName, "Bot"),
      channel,
      participantId,
      participantName: safeText(seedData.participantName, participantId),
      participantAvatar: safeText(seedData.participantAvatar),
      participantHandle: safeText(seedData.participantHandle),
      unreadCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastMessageAt: 0,
      preview: "",
      canReply: seedData.canReply !== false,
      messages: [],
    });
    byId.set(created.id, created);
    byLookupKey.set(created.lookupKey, created.id);
    persistLocal();
    scheduleFirestorePersist(created);
    return JSON.parse(JSON.stringify(created));
  }

  function appendMessage(seedData = {}, messageData = {}) {
    const current = ensureConversation(seedData);
    if (!current) return null;

    const nextMessage = normalizeMessage(messageData);
    const next = normalizeConversation({
      ...current,
      unreadCount:
        nextMessage.direction === "inbound"
          ? Number(current.unreadCount || 0) + 1
          : current.unreadCount,
      updatedAt: Date.now(),
      lastMessageAt: nextMessage.createdAt,
      preview: nextMessage.text,
      messages: [...(current.messages || []), nextMessage].slice(-250),
    });
    byId.set(next.id, next);
    byLookupKey.set(next.lookupKey, next.id);
    persistLocal();
    scheduleFirestorePersist(next);
    return JSON.parse(JSON.stringify(next));
  }

  function replaceConversation(conversation) {
    const normalized = normalizeConversation(conversation);
    if (!normalized) return null;
    byId.set(normalized.id, normalized);
    byLookupKey.set(normalized.lookupKey, normalized.id);
    persistLocal();
    scheduleFirestorePersist(normalized);
    return JSON.parse(JSON.stringify(normalized));
  }

  function markRead(conversationId) {
    const current = byId.get(String(conversationId || "").trim());
    if (!current) return null;
    return replaceConversation({
      ...current,
      unreadCount: 0,
      updatedAt: Date.now(),
    });
  }

  return {
    appendMessage,
    ensureConversation,
    getById,
    list,
    markRead,
    ready: () => readyPromise,
    replaceConversation,
  };
}

module.exports = {
  createChannelInboxStore,
};
