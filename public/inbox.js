import { auth } from "./firebase.js?v=20260309b";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-auth.js";

const API_BASE =
  window.location.protocol === "file:" ? "http://localhost:3001/api" : "/api";

const params = new URLSearchParams(window.location.search);

let initialized = false;
let bots = [];
let conversations = [];
let activeConversationId = String(params.get("conversationId") || "").trim();
let activeBotFilter = String(params.get("botId") || "").trim();
let refreshTimer = null;

const el = {
  botFilter: document.getElementById("botFilter"),
  refreshInboxBtn: document.getElementById("refreshInboxBtn"),
  conversationList: document.getElementById("conversationList"),
  threadShell: document.getElementById("threadShell"),
};

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatDateTime(value) {
  if (!value) return "Just now";
  try {
    return new Date(value).toLocaleString();
  } catch {
    return "Recently";
  }
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || "Request failed");
  }
  return data;
}

function updateUrl() {
  const next = new URL(window.location.href);
  if (activeBotFilter) next.searchParams.set("botId", activeBotFilter);
  else next.searchParams.delete("botId");
  if (activeConversationId) {
    next.searchParams.set("conversationId", activeConversationId);
  } else {
    next.searchParams.delete("conversationId");
  }
  window.history.replaceState({}, "", next);
}

async function loadBots() {
  if (window.BotStore && auth.currentUser) {
    try {
      bots = await window.BotStore.getAll();
    } catch (err) {
      console.warn("[Inbox] Failed to load bots:", err);
      bots = [];
    }
  }

  const fallbackId = activeBotFilter;
  if (fallbackId && !bots.some((item) => item.id === fallbackId)) {
    bots.unshift({
      id: fallbackId,
      name: "Selected Bot",
    });
  }
}

function renderBotFilter() {
  const options = [
    `<option value="">All Bots</option>`,
    ...bots.map(
      (bot) =>
        `<option value="${escapeHtml(bot.id)}">${escapeHtml(bot.name || bot.id)}</option>`,
    ),
  ];
  el.botFilter.innerHTML = options.join("");
  el.botFilter.value = activeBotFilter;
}

async function loadConversations() {
  const query = activeBotFilter
    ? `?botId=${encodeURIComponent(activeBotFilter)}`
    : "";
  const data = await fetchJson(`${API_BASE}/inbox${query}`);
  conversations = Array.isArray(data.conversations) ? data.conversations : [];

  if (!activeConversationId && conversations.length) {
    activeConversationId = conversations[0].id;
  }
  if (
    activeConversationId &&
    !conversations.some((item) => item.id === activeConversationId)
  ) {
    activeConversationId = conversations[0]?.id || "";
  }
}

function renderConversationList() {
  if (!conversations.length) {
    el.conversationList.innerHTML = `
      <div class="empty-thread" style="height:auto; min-height: 280px;">
        No conversations yet. Connect a channel and wait for the first message.
      </div>
    `;
    return;
  }

  el.conversationList.innerHTML = conversations
    .map(
      (conversation) => `
        <a
          href="#"
          class="conversation-item${conversation.id === activeConversationId ? " active" : ""}"
          data-conversation-id="${escapeHtml(conversation.id)}"
        >
          <div class="conversation-head">
            <strong>${escapeHtml(conversation.participantName || "Visitor")}</strong>
            <span class="channel-chip">${escapeHtml(conversation.channel)}</span>
            ${
              conversation.unreadCount
                ? `<span class="unread-chip">${conversation.unreadCount}</span>`
                : ""
            }
          </div>
          <div class="conversation-preview">${escapeHtml(conversation.preview || "New message")}</div>
          <div class="conversation-time">${escapeHtml(formatDateTime(conversation.lastMessageAt))}</div>
        </a>
      `,
    )
    .join("");

  el.conversationList
    .querySelectorAll("[data-conversation-id]")
    .forEach((node) => {
      node.addEventListener("click", async (event) => {
        event.preventDefault();
        activeConversationId = node.getAttribute("data-conversation-id");
        updateUrl();
        renderConversationList();
        await openConversation(activeConversationId);
      });
    });
}

function renderEmptyThread(text) {
  el.threadShell.innerHTML = `<div class="empty-thread">${escapeHtml(text)}</div>`;
}

async function sendReply(conversationId, textArea) {
  const text = textArea.value.trim();
  if (!text) return;

  try {
    textArea.disabled = true;
    await fetchJson(
      `${API_BASE}/inbox/${encodeURIComponent(conversationId)}/reply`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      },
    );
    textArea.value = "";
    await refresh();
    await openConversation(conversationId);
    window.showToast?.("Reply sent", "success", "✅");
  } catch (err) {
    window.showToast?.(err.message, "error", "⚠️");
  } finally {
    textArea.disabled = false;
  }
}

async function openConversation(conversationId) {
  if (!conversationId) {
    renderEmptyThread("Choose a conversation to open the timeline.");
    return;
  }

  try {
    const conversation = await fetchJson(
      `${API_BASE}/inbox/${encodeURIComponent(conversationId)}`,
    );
    await fetchJson(
      `${API_BASE}/inbox/${encodeURIComponent(conversationId)}/read`,
      {
        method: "POST",
      },
    ).catch(() => null);
    conversations = conversations.map((item) =>
      item.id === conversationId ? { ...item, unreadCount: 0 } : item,
    );

    const messages = Array.isArray(conversation.messages)
      ? conversation.messages
      : [];
    const canReply = !!conversation.canReply;

    el.threadShell.innerHTML = `
      <div class="panel-top">
        <div class="thread-header">
          <div>
            <h2>${escapeHtml(conversation.participantName || "Conversation")}</h2>
            <div class="thread-sub">
              ${escapeHtml(conversation.botName || "Bot")} · ${escapeHtml(conversation.channel)}
            </div>
          </div>
          <span class="channel-chip">${escapeHtml(conversation.channel)}</span>
        </div>
      </div>
      <div class="thread-messages" id="threadMessages">
        ${messages
          .map(
            (message) => `
              <div class="thread-message ${escapeHtml(message.direction)}">
                ${escapeHtml(message.text)}
                <div class="thread-meta">${escapeHtml(
                  `${message.direction === "inbound" ? conversation.participantName || "Visitor" : conversation.botName || "Bot"} · ${formatDateTime(message.createdAt)}`,
                )}</div>
              </div>
            `,
          )
          .join("")}
      </div>
      ${
        canReply
          ? `
            <div class="thread-reply">
              <textarea id="replyInput" class="form-textarea" placeholder="Type your reply..."></textarea>
              <button class="cta-btn cta-primary" id="replySendBtn">Send</button>
            </div>
          `
          : `
            <div class="thread-reply" style="display:block; color: var(--text-2);">
              Replies are read-only for this channel. New incoming messages still appear here automatically.
            </div>
          `
      }
    `;

    const threadMessages = document.getElementById("threadMessages");
    if (threadMessages) {
      threadMessages.scrollTop = threadMessages.scrollHeight;
    }

    if (canReply) {
      const textArea = document.getElementById("replyInput");
      const sendBtn = document.getElementById("replySendBtn");
      sendBtn.addEventListener("click", () =>
        sendReply(conversationId, textArea),
      );
      textArea.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey) {
          event.preventDefault();
          sendReply(conversationId, textArea);
        }
      });
    }

    renderConversationList();
  } catch (err) {
    renderEmptyThread(err.message || "Could not load this conversation.");
  }
}

async function refresh() {
  await loadConversations();
  renderConversationList();
}

function startAutoRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(async () => {
    try {
      await refresh();
      if (activeConversationId) {
        await openConversation(activeConversationId);
      }
    } catch {
      // Keep last successful render on screen.
    }
  }, 10000);
}

async function initialize() {
  if (initialized) return;
  initialized = true;

  await loadBots();
  renderBotFilter();
  await refresh();
  if (activeConversationId) {
    await openConversation(activeConversationId);
  } else {
    renderEmptyThread("Choose a conversation to open the timeline.");
  }
  updateUrl();
  startAutoRefresh();
}

el.botFilter.addEventListener("change", async () => {
  activeBotFilter = el.botFilter.value;
  activeConversationId = "";
  updateUrl();
  await refresh();
  if (activeConversationId) {
    await openConversation(activeConversationId);
  } else {
    renderEmptyThread("Choose a conversation to open the timeline.");
  }
});

el.refreshInboxBtn.addEventListener("click", async () => {
  await refresh();
  if (activeConversationId) {
    await openConversation(activeConversationId);
  }
});

onAuthStateChanged(auth, () => {
  initialize();
});

initialize();
