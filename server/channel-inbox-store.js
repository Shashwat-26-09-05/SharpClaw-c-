"use strict";

const crypto = require("crypto");

const {
  CHANNEL_INBOX_FILE,
  readJsonFile,
  safeText,
  writeJsonFile,
} = require("./channel-utils");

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

function createChannelInboxStore() {
  const seed = readJsonFile(CHANNEL_INBOX_FILE, []);
  const byId = new Map();
  const byLookupKey = new Map();

  for (const item of Array.isArray(seed) ? seed : []) {
    const normalized = normalizeConversation(item);
    if (!normalized) continue;
    byId.set(normalized.id, normalized);
    byLookupKey.set(normalized.lookupKey, normalized.id);
  }

  function persist() {
    writeJsonFile(CHANNEL_INBOX_FILE, [...byId.values()]);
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
      persist();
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
    persist();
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
    persist();
    return JSON.parse(JSON.stringify(next));
  }

  function replaceConversation(conversation) {
    const normalized = normalizeConversation(conversation);
    if (!normalized) return null;
    byId.set(normalized.id, normalized);
    byLookupKey.set(normalized.lookupKey, normalized.id);
    persist();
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
    replaceConversation,
  };
}

module.exports = {
  createChannelInboxStore,
};
