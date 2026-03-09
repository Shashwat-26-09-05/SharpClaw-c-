import { auth } from "./firebase.js?v=20260309b";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-auth.js";

const API_BASE =
  window.location.protocol === "file:" ? "http://localhost:3001/api" : "/api";

const params = new URLSearchParams(window.location.search);

let initialized = false;
let bots = [];
let conversations = [];
let activeBotFilter = String(params.get("botId") || "").trim();

const el = {
  botFilter: document.getElementById("botFilter"),
  openFullInboxBtn: document.getElementById("openFullInboxBtn"),
  previewList: document.getElementById("previewList"),
  overviewSubtitle: document.getElementById("overviewSubtitle"),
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
  window.history.replaceState({}, "", next);
}

function updateOpenInboxLink() {
  const href = activeBotFilter
    ? `inbox.html?botId=${encodeURIComponent(activeBotFilter)}`
    : "inbox.html";
  el.openFullInboxBtn.href = href;
}

async function loadBots() {
  if (window.BotStore && auth.currentUser) {
    try {
      bots = await window.BotStore.getAll();
    } catch (err) {
      console.warn("[Inbox Overview] Failed to load bots:", err);
      bots = [];
    }
  }

  if (activeBotFilter && !bots.some((item) => item.id === activeBotFilter)) {
    bots.unshift({
      id: activeBotFilter,
      name: "Selected Bot",
    });
  }
}

function renderBotFilter() {
  el.botFilter.innerHTML = [
    `<option value="">All Bots</option>`,
    ...bots.map(
      (bot) =>
        `<option value="${escapeHtml(bot.id)}">${escapeHtml(bot.name || bot.id)}</option>`,
    ),
  ].join("");
  el.botFilter.value = activeBotFilter;
}

async function loadConversations() {
  const query = activeBotFilter
    ? `?botId=${encodeURIComponent(activeBotFilter)}`
    : "";
  const data = await fetchJson(`${API_BASE}/inbox${query}`);
  conversations = Array.isArray(data.conversations) ? data.conversations : [];
}

function renderSubtitle() {
  if (!activeBotFilter) {
    el.overviewSubtitle.textContent =
      "Review the latest messages here, then jump into the full inbox when you want to read or reply.";
    return;
  }

  const bot = bots.find((item) => item.id === activeBotFilter);
  const botName = bot?.name || "this bot";
  el.overviewSubtitle.textContent = `Showing recent conversations for ${botName}. Open the full inbox when you want the full thread view.`;
}

function renderPreview() {
  if (!conversations.length) {
    el.previewList.innerHTML = `
      <div class="empty-card">
        No conversations yet. Connect a channel and wait for the first message.
      </div>
    `;
    return;
  }

  el.previewList.innerHTML = conversations
    .slice(0, 10)
    .map(
      (conversation) => `
        <a
          class="preview-item"
          href="inbox.html?botId=${encodeURIComponent(conversation.botId)}&conversationId=${encodeURIComponent(conversation.id)}"
        >
          <div class="preview-head">
            <strong>${escapeHtml(conversation.participantName || "Visitor")}</strong>
            <span class="channel-chip">${escapeHtml(conversation.channel)}</span>
            <span class="preview-time">${escapeHtml(formatDateTime(conversation.lastMessageAt))}</span>
          </div>
          <p>${escapeHtml(conversation.preview || "New message")}</p>
        </a>
      `,
    )
    .join("");
}

async function refresh() {
  await loadConversations();
  renderSubtitle();
  updateOpenInboxLink();
  renderPreview();
}

function bindEvents() {
  el.botFilter.addEventListener("change", async () => {
    activeBotFilter = el.botFilter.value;
    updateUrl();
    await refresh();
  });
}

async function init() {
  if (initialized) return;
  initialized = true;

  await loadBots();
  renderBotFilter();
  bindEvents();
  await refresh();
}

onAuthStateChanged(auth, async () => {
  try {
    await init();
  } catch (err) {
    console.error("[Inbox Overview] Failed to initialize:", err);
    window.showToast?.(err.message, "error", "!");
  }
});
