import { auth } from "./firebase.js?v=20260309b";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-auth.js";

const API_BASE =
  window.location.protocol === "file:" ? "http://localhost:3001/api" : "/api";

const params = new URLSearchParams(window.location.search);
const botId = String(params.get("id") || "").trim();

const CHANNELS = [
  {
    id: "telegram",
    name: "Telegram",
    color: "#229ED9",
    icon: `<img src="https://cdn.jsdelivr.net/npm/simple-icons@v9/icons/telegram.svg" alt="" />`,
    summary:
      "Customers tap Start on one shared Telegram entry bot, then the conversation immediately switches into your bot's voice.",
  },
  {
    id: "whatsapp",
    name: "WhatsApp",
    color: "#25D366",
    icon: `<img src="https://cdn.jsdelivr.net/npm/simple-icons@v9/icons/whatsapp.svg" alt="" />`,
    summary:
      "Scan a QR code or pair by phone number. We keep the session healthy in the background.",
  },
  {
    id: "webchat",
    name: "Web Chat",
    color: "#f59e0b",
    icon: `<div style="font-size:28px">🌐</div>`,
    summary:
      "Turn on a hosted chat link instantly. No code is needed to start receiving messages.",
  },
];

const STATUS_COPY = {
  not_connected: "Ready to connect",
  connecting: "We are waiting for the final authentication step.",
  connected: "Messages will flow into the universal inbox.",
  needs_attention:
    "SharpClaw will keep retrying, but something needs your attention.",
  disconnected: "This channel has been disconnected.",
};

let initialized = false;
let bot = null;
let connections = [];
let inboxPreview = [];
let wizardChannelId = "";
let wizardPollTimer = null;
let wizardAutoCloseTimer = null;
let wizardConnection = null;
let wizardWhatsAppMode = "qr";
let wizardWhatsAppGroups = [];
let wizardWhatsAppGroupsLoading = false;
let wizardWhatsAppScopeSaving = false;
let wizardWhatsAppAutoLockTarget = "";
let wizardWhatsAppDraftChatIds = [];
let wizardWhatsAppDraftInitialized = false;

const el = {
  title: document.getElementById("pageTitle"),
  subtitle: document.getElementById("pageSubtitle"),
  heroBotName: document.getElementById("heroBotName"),
  heroBotMeta: document.getElementById("heroBotMeta"),
  onboardingStrip: document.getElementById("onboardingStrip"),
  editBotLink: document.getElementById("editBotLink"),
  channelCards: document.getElementById("channelCards"),
  modal: document.getElementById("wizardModal"),
  wizardKicker: document.getElementById("wizardKicker"),
  wizardTitle: document.getElementById("wizardTitle"),
  wizardStatusText: document.getElementById("wizardStatusText"),
  wizardActionBody: document.getElementById("wizardActionBody"),
  wizardQrPanel: document.getElementById("wizardQrPanel"),
  wizardQrWrap: document.getElementById("wizardQrWrap"),
  wizardPairPanel: document.getElementById("wizardPairPanel"),
  wizardLinkBox: document.getElementById("wizardLinkBox"),
  wizardLinkText: document.getElementById("wizardLinkText"),
  wizardCopyBtn: document.getElementById("wizardCopyBtn"),
  wizardOpenBtn: document.getElementById("wizardOpenBtn"),
  pairPhoneInput: document.getElementById("pairPhoneInput"),
  pairPhoneBtn: document.getElementById("pairPhoneBtn"),
  pairCodeBoxes: document.getElementById("pairCodeBoxes"),
  whatsappScopeModal: document.getElementById("whatsappScopeModal"),
  whatsappScopeStatus: document.getElementById("whatsappScopeStatus"),
  whatsappScopeBody: document.getElementById("whatsappScopeBody"),
};

function defaultBotFromUrl() {
  return {
    id: botId,
    name: String(params.get("name") || "My Bot").trim() || "My Bot",
    emoji: String(params.get("emoji") || "🤖").trim() || "🤖",
    model: String(params.get("model") || "Llama 3").trim() || "Llama 3",
    cat: String(params.get("cat") || "support").trim() || "support",
    desc: "",
    systemPrompt: "",
    kbFiles: [],
    kbUrls: [],
    kbQA: [],
    channels: {},
    active: true,
    messageCount: 0,
  };
}

function getStatusTone(statusTone) {
  return ["neutral", "pending", "success", "warning", "muted"].includes(
    statusTone,
  )
    ? statusTone
    : "neutral";
}

function formatRelativeTime(value) {
  if (!value) return "Not yet";
  return window.relativeTime ? window.relativeTime(value) : "Recently";
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatMultilineHtml(value) {
  return escapeHtml(value).replace(/\n/g, "<br />");
}

function getConnectionLink(connection) {
  return (
    connection?.metadata?.hostedChatUrl ||
    connection?.metadata?.shareUrl ||
    connection?.metadata?.botUrl ||
    ""
  );
}

function normalizeWhatsAppChatIdList(list = []) {
  return [
    ...new Set(
      (Array.isArray(list) ? list : [])
        .map((item) => String(item || "").trim())
        .filter(Boolean),
    ),
  ];
}

function getWhatsAppAllowedChatIds(connection = {}) {
  const list = Array.isArray(connection?.metadata?.allowedChatIds)
    ? connection.metadata.allowedChatIds
    : [];
  return normalizeWhatsAppChatIdList(list);
}

function getWhatsAppScopeNote(connection = {}) {
  if (connection?.channel !== "whatsapp" || !connection?.connected) return "";
  const allowedChatIds = getWhatsAppAllowedChatIds(connection);
  if (allowedChatIds.length === 1) {
    return "Replies are locked to 1 WhatsApp group.";
  }
  if (allowedChatIds.length > 1) {
    return `Replies are locked to ${allowedChatIds.length} WhatsApp groups.`;
  }
  return "Replies are still limited to direct chats. Open Manage once to choose the WhatsApp groups this bot should answer in.";
}

function resetWhatsAppScopeState() {
  wizardWhatsAppGroups = [];
  wizardWhatsAppGroupsLoading = false;
  wizardWhatsAppScopeSaving = false;
  wizardWhatsAppAutoLockTarget = "";
  wizardWhatsAppDraftChatIds = [];
  wizardWhatsAppDraftInitialized = false;
}

function setWhatsAppDraftChatIds(chatIds = []) {
  wizardWhatsAppDraftChatIds = normalizeWhatsAppChatIdList(chatIds);
  wizardWhatsAppDraftInitialized = true;
}

function syncWhatsAppDraftChatIds(connection = wizardConnection) {
  if (wizardWhatsAppDraftInitialized) return;
  setWhatsAppDraftChatIds(getWhatsAppAllowedChatIds(connection));
}

function renderWizardSteps(items = []) {
  return `
    <div class="wizard-step-list">
      ${items
        .map(
          (item, index) => `
            <div class="wizard-step-item">
              <span>${index + 1}</span>
              <div>${escapeHtml(item)}</div>
            </div>
          `,
        )
        .join("")}
    </div>
  `;
}

function getBotDisplayName() {
  return String(bot?.name || "your bot").trim() || "your bot";
}

function getTelegramBrandDetails(connection = {}) {
  const metadata = connection?.metadata || {};
  const brandName =
    String(metadata.brandName || getBotDisplayName()).trim() || "your bot";
  const brandRole = String(
    metadata.brandRole ||
      `${String(bot?.cat || "support").trim() || "support"} assistant`,
  ).trim();
  const gatewayLabel = metadata.gatewayUsername
    ? `@${String(metadata.gatewayUsername).trim()}`
    : "the shared SharpClaw Telegram bot";
  const introText = String(
    metadata.introText || `You're now chatting with ${brandName}.`,
  ).trim();

  return {
    brandName,
    brandRole: brandRole || "assistant",
    gatewayLabel,
    introText,
  };
}

function connectionMap() {
  const byId = new Map();
  for (const connection of connections) {
    byId.set(connection.channel, connection);
  }
  return byId;
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || "Request failed");
  }
  return data;
}

async function loadBot() {
  if (!botId) {
    throw new Error("Missing bot id");
  }

  const stored = window.BotStore ? await window.BotStore.get(botId) : null;
  bot = stored || defaultBotFromUrl();
  renderBotSummary();
}

function renderBotSummary() {
  if (!bot) return;
  el.title.textContent = `Connect ${bot.name} everywhere.`;
  el.heroBotName.textContent = `${bot.emoji || "🤖"} ${bot.name}`;
  el.heroBotMeta.textContent = `${bot.model || "Llama 3"} · ${bot.cat || "support"} assistant`;
  if (el.editBotLink) {
    el.editBotLink.href = `builder.html?id=${encodeURIComponent(bot.id)}`;
  }
}

async function syncBotChannels() {
  if (!bot || !window.BotStore || !auth.currentUser) return;
  const nextChannels = { ...(bot.channels || {}) };
  for (const connection of connections) {
    nextChannels[connection.channel] = {
      connected: connection.connected,
      status: connection.status,
      statusLabel: connection.statusLabel,
      needsAttention: connection.status === "needs_attention",
      lastCheckedAt: connection.lastCheckedAt || 0,
      connectedAt: connection.connectedAt || 0,
      lastMessageAt: connection.lastMessageAt || 0,
      ...(connection.metadata || {}),
    };
  }
  try {
    bot.channels = nextChannels;
    await window.BotStore.save(bot);
  } catch (err) {
    console.warn("[Channels Wizard] Failed to sync bot channels:", err);
  }
}

function renderOnboarding() {
  const connectedCount = connections.filter((item) => item.connected).length;
  const firstMessageDone = inboxPreview.length > 0;

  const cards = [
    {
      label: "Step 1",
      title: "Bot ready",
      copy: `${bot?.name || "Your bot"} is configured and ready for channels.`,
      done: true,
    },
    {
      label: "Step 2",
      title: connectedCount ? "Channel connected" : "Connect a channel",
      copy: connectedCount
        ? `${connectedCount} channel${connectedCount > 1 ? "s are" : " is"} online.`
        : "Pick WhatsApp, Telegram, or web chat to start.",
      done: connectedCount > 0,
    },
    {
      label: "Step 3",
      title: firstMessageDone
        ? "First message received"
        : "Receive first message",
      copy: firstMessageDone
        ? "Your universal inbox is already collecting conversations."
        : "Once someone messages your bot, it appears here automatically.",
      done: firstMessageDone,
    },
  ];

  el.onboardingStrip.innerHTML = cards
    .map(
      (card) => `
        <div class="progress-card${card.done ? " done" : ""}">
          <span>${card.label}</span>
          <strong>${escapeHtml(card.title)}</strong>
          <span>${escapeHtml(card.copy)}</span>
        </div>
      `,
    )
    .join("");
}

function renderLoadingChannels() {
  el.channelCards.innerHTML = `
    <div class="channel-loading-state">
      <div class="loading-progress-card">
        <strong>Preparing your channel wizard</strong>
        <p>
          We are loading this bot, checking connected channels, and getting the
          latest status from Telegram, WhatsApp, and Web chat.
        </p>
        <div class="loading-progress-bar" aria-hidden="true"></div>
      </div>

      <div class="loading-card-grid" aria-hidden="true">
        ${Array.from({ length: 3 })
          .map(
            () => `
              <div class="loading-channel-card">
                <div class="loading-channel-head">
                  <div class="loading-channel-icon"></div>
                  <div class="loading-copy">
                    <div class="loading-line title"></div>
                    <div class="loading-line"></div>
                    <div class="loading-line short"></div>
                  </div>
                  <div class="loading-pill"></div>
                </div>
                <div class="loading-meta-grid">
                  <div class="loading-meta-box"></div>
                  <div class="loading-meta-box"></div>
                  <div class="loading-meta-box"></div>
                </div>
                <div class="loading-button-row">
                  <div class="loading-button"></div>
                  <div class="loading-button"></div>
                </div>
              </div>
            `,
          )
          .join("")}
      </div>
    </div>
  `;
}

function renderChannels() {
  const byConnection = connectionMap();
  el.channelCards.innerHTML = CHANNELS.map((channel) => {
    const connection = byConnection.get(channel.id) || {
      channel: channel.id,
      status: "not_connected",
      statusLabel: "Not Connected",
      statusTone: "neutral",
      connected: false,
      metadata: {},
    };

    const metadata = connection.metadata || {};
    const isManageState =
      connection.connected || connection.status === "connecting";
    const primaryLabel = isManageState
      ? "Manage"
      : connection.status === "needs_attention"
        ? "Reconnect"
        : "Connect";
    const primaryTriggersConnect = !isManageState;
    const connectionLink = getConnectionLink(connection);

    const secondaryButton =
      connection.connected || connection.status === "connecting"
        ? `<button class="cta-btn cta-ghost" onclick="window.disconnectChannel('${channel.id}')">Disconnect</button>`
        : "";
    const openWebChatButton =
      channel.id === "webchat" && connectionLink
        ? `<button class="cta-btn cta-ghost" onclick="window.openChannelLink('${channel.id}')">Open Web Chat</button>`
        : "";

    const systemNote = connection.hasNotifications
      ? (connection.notifications || [])
          .filter((item) => !item.resolvedAt)
          .map((item) => escapeHtml(item.message))
          .join(" ")
      : connection.statusReason || "";
    const scopeNote =
      channel.id === "whatsapp" ? getWhatsAppScopeNote(connection) : "";
    const note = [systemNote, scopeNote].filter(Boolean).join(" ");

    return `
      <article class="channel-wizard-card">
        <div class="channel-card-head">
          <div class="channel-card-icon" style="box-shadow: 0 0 0 1px ${channel.color}33, 0 18px 34px ${channel.color}12;">
            ${channel.icon}
          </div>
          <div style="min-width:0; flex:1">
            <div class="channel-card-title">${channel.name}</div>
            <div class="channel-card-copy">${escapeHtml(channel.summary)}</div>
          </div>
          <div class="status-pill-lg ${getStatusTone(connection.statusTone)}">${escapeHtml(connection.statusLabel)}</div>
        </div>

        <div class="channel-meta-grid">
          <div class="channel-meta">
            <label>Health</label>
            <strong>${escapeHtml(connection.healthState || STATUS_COPY[connection.status] || "Ready")}</strong>
          </div>
          <div class="channel-meta">
            <label>Last Checked</label>
            <strong>${escapeHtml(formatRelativeTime(connection.lastCheckedAt))}</strong>
          </div>
          <div class="channel-meta">
            <label>${channel.id === "webchat" ? "Hosted Link" : channel.id === "telegram" ? "Linked Chats" : "Number"}</label>
            <strong>${escapeHtml(
              channel.id === "telegram"
                ? String(metadata.linkedChats || 0)
                : channel.id === "whatsapp"
                  ? metadata.number || "Waiting"
                  : metadata.hostedChatUrl
                    ? "Ready"
                    : "Waiting",
            )}</strong>
          </div>
        </div>

        <div class="channel-actions">
          <button class="cta-btn cta-primary" onclick="window.openChannelWizard('${channel.id}', ${primaryTriggersConnect ? "true" : "false"})">
            ${escapeHtml(primaryLabel)}
          </button>
          <button class="cta-btn cta-ghost" onclick="window.openChannelWizard('${channel.id}', false)">
            View Setup
          </button>
          ${secondaryButton}
          ${openWebChatButton}
        </div>

        ${note ? `<div class="note-banner">${escapeHtml(note)}</div>` : ""}
      </article>
    `;
  }).join("");
}

function renderInboxPreview() {
  const inboxPreviewEl = document.getElementById("inboxPreview");
  if (!inboxPreviewEl) return;
  if (!inboxPreview.length) {
    inboxPreviewEl.innerHTML = `
      <div class="empty-card">
        Connect a channel and receive your first message to see conversations here.
      </div>
    `;
    return;
  }

  inboxPreviewEl.innerHTML = inboxPreview
    .slice(0, 5)
    .map(
      (conversation) => `
        <a
          class="inbox-preview-item"
          href="inbox.html?botId=${encodeURIComponent(conversation.botId)}&conversationId=${encodeURIComponent(conversation.id)}"
        >
          <div class="inbox-preview-head">
            <strong>${escapeHtml(conversation.participantName || "Visitor")}</strong>
            <span class="mini-channel-badge">${escapeHtml(conversation.channel)}</span>
          </div>
          <p>${escapeHtml(conversation.preview || "New message")}</p>
        </a>
      `,
    )
    .join("");
}

async function loadConnections() {
  const data = await fetchJson(
    `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections`,
  );
  connections = Array.isArray(data.channels) ? data.channels : [];
  renderChannels();
  await syncBotChannels();
}

async function loadInboxPreview() {
  const data = await fetchJson(
    `${API_BASE}/inbox?botId=${encodeURIComponent(botId)}`,
  );
  inboxPreview = Array.isArray(data.conversations) ? data.conversations : [];
  renderInboxPreview();
  renderOnboarding();
}

async function refreshPageData() {
  await loadConnections();
  await loadInboxPreview();
}

function clearWizardPolling() {
  if (wizardPollTimer) {
    clearInterval(wizardPollTimer);
    wizardPollTimer = null;
  }
}

function clearWizardAutoClose() {
  if (wizardAutoCloseTimer) {
    clearTimeout(wizardAutoCloseTimer);
    wizardAutoCloseTimer = null;
  }
}

function legacyHandleConnectedWizardState(channel, connection) {
  if (!channel || !connection?.connected) return false;
  if (channel.id === "whatsapp") return false;
  clearWizardPolling();
  clearWizardAutoClose();
  window.showToast?.(`${channel.name} connected`, "success", "✅");
  wizardAutoCloseTimer = setTimeout(() => {
    closeChannelWizard();
    wizardAutoCloseTimer = null;
  }, 600);
  return true;
}

function updatePairCode(code = "") {
  const chars = String(code || "")
    .padEnd(8, "-")
    .slice(0, 8)
    .split("");
  const boxes = el.pairCodeBoxes.querySelectorAll("span");
  chars.forEach((char, index) => {
    if (boxes[index]) boxes[index].textContent = char;
  });
}

async function loadWizardQr(channelId) {
  if (channelId === "whatsapp" && wizardConnection?.connected) {
    el.wizardQrPanel.style.display = "none";
    el.wizardQrWrap.innerHTML = "";
    return;
  }

  if (channelId === "whatsapp" && wizardWhatsAppMode === "code") {
    el.wizardQrPanel.style.display = "none";
    el.wizardQrWrap.innerHTML = "";
    return;
  }

  try {
    const data = await fetchJson(
      `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/${encodeURIComponent(channelId)}/qr`,
    );
    if (data.qr) {
      el.wizardQrPanel.style.display = "";
      el.wizardQrWrap.innerHTML = `<img src="${data.qr}" alt="${channelId} QR code" />`;
      return;
    }
  } catch {
    // No QR for this state.
  }
  if (channelId === "whatsapp") {
    el.wizardQrPanel.style.display = "";
    el.wizardQrWrap.innerHTML = `
      <div style="padding:18px; text-align:center; color:var(--text-2); display:grid; gap:10px;">
        <strong style="color:var(--text); font-size:14px;">Waiting for QR code</strong>
        <span style="font-size:13px;">SharpClaw is still preparing the WhatsApp login screen. Keep this window open and the QR will appear here automatically.</span>
      </div>
    `;
    return;
  }
  el.wizardQrPanel.style.display = "none";
  el.wizardQrWrap.innerHTML = "";
}

function configureWizardLink(connection, channelId) {
  const link = getConnectionLink(connection);
  if (!link) {
    el.wizardLinkBox.style.display = "none";
    el.wizardLinkText.textContent = "";
    return;
  }

  el.wizardLinkBox.style.display = "";
  el.wizardLinkText.textContent = link;
  el.wizardCopyBtn.onclick = () => {
    const copy = window.copyToClipboard || navigator.clipboard?.writeText;
    if (typeof copy === "function") {
      if (copy === window.copyToClipboard) copy(link, "Link copied");
      else navigator.clipboard.writeText(link);
    }
  };
  el.wizardOpenBtn.textContent =
    channelId === "telegram"
      ? "Open Telegram"
      : channelId === "whatsapp"
        ? "Open WhatsApp"
        : "Open Web Chat";
  el.wizardOpenBtn.onclick = () => openChannelLink(channelId);
}

function openWhatsAppScopeModal() {
  el.whatsappScopeModal?.classList.add("open");
}

function closeWhatsAppScopeModal() {
  el.whatsappScopeModal?.classList.remove("open");
  resetWhatsAppScopeState();
  wizardChannelId = "";
  wizardConnection = null;
}

function transitionToWhatsAppScopeModal(connection) {
  clearWizardPolling();
  clearWizardAutoClose();
  el.modal.classList.remove("open");
  wizardConnection = connection;
  openWhatsAppScopeModal();
}

function legacyRenderWhatsAppScopePanel(connection = wizardConnection) {
  const status = el.whatsappScopeStatus;
  const body = el.whatsappScopeBody;
  if (!status || !body) return;

  if (wizardChannelId !== "whatsapp" || !connection?.connected) {
    status.textContent = "Loading your WhatsApp groups…";
    body.innerHTML = "";
    return;
  }

  status.textContent =
    "Choose the one WhatsApp group this bot is allowed to reply in.";
  const selectedChatId = getWhatsAppAllowedChatIds(connection)[0] || "";
  const selectedGroup =
    wizardWhatsAppGroups.find((item) => item.id === selectedChatId) || null;

  if (wizardWhatsAppGroupsLoading) {
    status.textContent = "Loading your WhatsApp groups…";
    body.innerHTML = `
      <div class="scope-intro">
        WhatsApp is connected. We are loading your groups so this bot can
        be locked to just one of them.
      </div>
    `;
    return;
  }

  if (!wizardWhatsAppGroups.length) {
    status.textContent = "No WhatsApp groups found yet.";
    body.innerHTML = `
      <div class="scope-intro">
        WhatsApp is connected. The last step is choosing the one group this
        bot is allowed to reply in.
      </div>
      <div class="scope-empty">
        We could not see a WhatsApp group yet. Make sure this WhatsApp account
        has already joined the group you want, then tap
        refresh.
      </div>
      <div class="scope-actions">
        <button class="cta-btn cta-primary" id="refreshWhatsAppGroupsBtn">
          Refresh Groups
        </button>
      </div>
    `;
    document
      .getElementById("refreshWhatsAppGroupsBtn")
      ?.addEventListener("click", () =>
        loadWhatsAppGroups({ force: true, autoLockSingle: true }),
      );
    return;
  }

  status.textContent = selectedGroup
    ? `${selectedGroup.name} is currently selected.`
    : "Tap one group to lock this bot there.";
  body.innerHTML = `
    <div class="scope-intro">
      ${
        selectedGroup
          ? `<strong>${escapeHtml(selectedGroup.name)}</strong> is the only WhatsApp group this bot can reply in. Tap a different one below if you want to change it.`
          : "Tap one group below. SharpClaw will ignore every other WhatsApp chat for this bot."
      }
    </div>
    <div class="scope-actions">
      <button class="cta-btn cta-ghost" id="refreshWhatsAppGroupsBtn">
        Refresh List
      </button>
    </div>
    <div class="scope-list">
      ${wizardWhatsAppGroups
        .map((group) => {
          const isActive = group.id === selectedChatId;
          const isBusy = wizardWhatsAppScopeSaving;
          return `
            <button
              type="button"
              class="scope-card${isActive ? " active" : ""}"
              data-chat-id="${escapeHtml(group.id)}"
              ${isBusy ? "disabled" : ""}
            >
              <div class="scope-card-head">
                <strong>${escapeHtml(group.name || group.id)}</strong>
                ${isActive ? '<span class="scope-badge">Locked</span>' : ""}
              </div>
              <small>
                ${
                  isActive
                    ? "This bot replies only here."
                    : "Tap once to make this the only group the bot can answer in."
                }
              </small>
            </button>
          `;
        })
        .join("")}
    </div>
  `;

  document
    .getElementById("refreshWhatsAppGroupsBtn")
    ?.addEventListener("click", () =>
      loadWhatsAppGroups({ force: true, autoLockSingle: true }),
    );

  body.querySelectorAll("[data-chat-id]").forEach((button) => {
    button.addEventListener("click", () => {
      const chatId = String(button.getAttribute("data-chat-id") || "").trim();
      if (!chatId || chatId === selectedChatId || wizardWhatsAppScopeSaving) {
        return;
      }
      saveWhatsAppReplyScope(chatId);
    });
  });
}

async function legacySaveWhatsAppReplyScope(chatId, options = {}) {
  const targetChatId = String(chatId || "").trim();
  if (!targetChatId || wizardWhatsAppScopeSaving) return;

  wizardWhatsAppScopeSaving = true;
  renderWhatsAppScopePanel(wizardConnection);

  try {
    const data = await fetchJson(
      `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/whatsapp/reply-scope`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          allowedChatIds: [targetChatId],
        }),
      },
    );
    wizardConnection = data.connection || wizardConnection;
    renderWizardAction(
      CHANNELS.find((item) => item.id === "whatsapp"),
      wizardConnection,
    );
    renderWhatsAppScopePanel(wizardConnection);
    await refreshPageData();
    window.showToast?.(
      "This bot is now locked to one WhatsApp group.",
      "success",
      "âœ…",
    );

    if (options.closeAfterSave !== false) {
      clearWizardPolling();
      clearWizardAutoClose();
      wizardAutoCloseTimer = setTimeout(() => {
        closeWhatsAppScopeModal();
        wizardAutoCloseTimer = null;
      }, 900);
    }
  } catch (err) {
    wizardWhatsAppAutoLockTarget = "";
    window.showToast?.(err.message, "error", "âš ï¸");
  } finally {
    wizardWhatsAppScopeSaving = false;
    renderWhatsAppScopePanel(wizardConnection);
  }
}

async function legacyLoadWhatsAppGroups(options = {}) {
  const { force = false, autoLockSingle = false } = options;
  if (wizardChannelId !== "whatsapp" || !wizardConnection?.connected) {
    renderWhatsAppScopePanel(wizardConnection);
    return;
  }

  if (!force && wizardWhatsAppGroups.length) {
    renderWhatsAppScopePanel(wizardConnection);
    return;
  }

  wizardWhatsAppGroupsLoading = true;
  renderWhatsAppScopePanel(wizardConnection);

  try {
    const data = await fetchJson(
      `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/whatsapp/groups`,
    );
    wizardWhatsAppGroups = Array.isArray(data.groups) ? data.groups : [];
    renderWhatsAppScopePanel(wizardConnection);

    const selectedChatId = getWhatsAppAllowedChatIds(wizardConnection)[0] || "";
    const singleGroup =
      wizardWhatsAppGroups.length === 1 ? wizardWhatsAppGroups[0] : null;
    if (
      autoLockSingle &&
      singleGroup &&
      !selectedChatId &&
      !wizardWhatsAppScopeSaving &&
      wizardWhatsAppAutoLockTarget !== singleGroup.id
    ) {
      wizardWhatsAppAutoLockTarget = singleGroup.id;
      await saveWhatsAppReplyScope(singleGroup.id);
    }
  } catch (err) {
    wizardWhatsAppGroups = [];
    renderWhatsAppScopePanel(wizardConnection);
    window.showToast?.(err.message, "error", "âš ï¸");
  } finally {
    wizardWhatsAppGroupsLoading = false;
    renderWhatsAppScopePanel(wizardConnection);
  }
}

function legacyRenderWizardAction(channel, connection) {
  const message =
    connection.statusReason ||
    STATUS_COPY[connection.status] ||
    "We are preparing this connection.";
  el.wizardStatusText.textContent = `${connection.statusLabel}: ${message}`;
  wizardConnection = connection;

  if (channel.id === "telegram") {
    const details = getTelegramBrandDetails(connection);
    el.wizardActionBody.innerHTML = `
      <p>
        ${connection.connected ? `<strong>${escapeHtml(details.brandName)}</strong> is already live in Telegram.` : `Open <strong>${escapeHtml(details.gatewayLabel)}</strong> and tap <strong>Start</strong> once.`}
      </p>
      <p>
        Telegram keeps the shared account name, but the chat immediately introduces <strong>${escapeHtml(details.brandName)}</strong> as your ${escapeHtml(details.brandRole)} and routes every message into this bot's inbox.
      </p>
      ${renderWizardSteps(
        connection.connected
          ? [
              "Open the Telegram chat to test the connection.",
              `Send a message and ${details.brandName} will reply in its own brand voice.`,
              "Watch the conversation appear in your universal inbox automatically.",
            ]
          : [
              `Open ${details.gatewayLabel} in Telegram.`,
              "Tap Start once inside Telegram.",
              `Wait for the branded welcome message from ${details.brandName}.`,
              "Send one test message to confirm everything is live.",
            ],
      )}
      <div class="note-banner" style="margin-top: 16px;">
        <strong>${escapeHtml(details.brandName)} preview</strong><br />
        ${formatMultilineHtml(details.introText)}
      </div>
    `;
    el.wizardPairPanel.style.display = "none";
    renderWhatsAppScopePanel(null);
    return;
  }

  if (channel.id === "whatsapp") {
    if (connection.connected) {
      el.wizardActionBody.innerHTML = `
        <p>
          WhatsApp is connected. Choose one or more groups below and this bot
          will ignore every other WhatsApp chat automatically.
        </p>
        ${renderWizardSteps([
          "Wait a moment while SharpClaw loads your WhatsApp groups.",
          "Select the groups this bot should reply in.",
          "Save your selection to finish setup.",
        ])}
      `;
      el.wizardPairPanel.style.display = "none";
      renderWhatsAppScopePanel(connection);
      return;
    }

    const isCodeMode = wizardWhatsAppMode === "code";
    el.wizardActionBody.innerHTML = `
      <p>
        ${
          isCodeMode
            ? "You chose phone-number login. Follow the steps below on your phone."
            : "Choose the easiest option: scan the QR code, or request a phone-number code if you prefer."
        }
      </p>
      ${renderWizardSteps(
        isCodeMode
          ? [
              "Open WhatsApp on your phone.",
              "Go to Settings and then Linked Devices.",
              "Tap Link a device, then choose Link with phone number instead.",
              "Enter the 8-character code shown below inside WhatsApp.",
              "Wait a few seconds for SharpClaw to mark this channel as connected.",
            ]
          : [
              "Open WhatsApp on your phone.",
              "Go to Settings and then Linked Devices.",
              "Tap Link a device.",
              "Scan the QR code shown here, or request a phone-number code below.",
            ],
      )}
      ${
        isCodeMode
          ? `
            <div class="note-banner" style="margin-top: 16px;">
              <strong>Important</strong><br />
              Enter the code inside WhatsApp on your phone. Do not type it into SharpClaw.
            </div>
          `
          : ""
      }
    `;
    el.wizardPairPanel.style.display = "";
    renderWhatsAppScopePanel(null);
    return;
  }

  if (channel.id === "webchat") {
    el.wizardActionBody.innerHTML = `
      <p>
        Your hosted web chat is live immediately. Share the link below to start receiving messages without installing anything.
      </p>
      ${renderWizardSteps([
        "Copy the hosted chat link below.",
        "Open it in a new tab to test the experience yourself.",
        "Share the link with customers or embed it on your website later.",
        "Every new conversation will land in the universal inbox automatically.",
      ])}
    `;
    el.wizardPairPanel.style.display = "none";
    renderWhatsAppScopePanel(null);
    return;
  }

  if (channel.id === "telegram") {
    const details = getTelegramBrandDetails(connection);
    el.wizardActionBody.innerHTML = `
      <p>
        ${connection.connected ? `<strong>${escapeHtml(details.brandName)}</strong> is already live in Telegram.` : `Open <strong>${escapeHtml(details.gatewayLabel)}</strong> and tap <strong>Start</strong> once.`}
      </p>
      <p>
        Telegram keeps the shared account name, but the chat immediately introduces <strong>${escapeHtml(details.brandName)}</strong> as your ${escapeHtml(details.brandRole)} and routes every message into this bot's inbox.
      </p>
      <div class="note-banner" style="margin-top: 16px;">
        <strong>${escapeHtml(details.brandName)} preview</strong><br />
        ${formatMultilineHtml(details.introText)}
      </div>
    `;
    el.wizardPairPanel.style.display = "none";
  } else if (channel.id === "whatsapp") {
    el.wizardActionBody.innerHTML = `
      <p>
        Scan the QR code with <strong>WhatsApp → Linked devices</strong>, or pair with your phone number if you prefer.
      </p>
    `;
    el.wizardPairPanel.style.display = "";
  } else {
    el.wizardActionBody.innerHTML = `
      <p>
        Your hosted web chat is live immediately. Share the link below to start receiving messages without installing anything.
      </p>
    `;
    el.wizardPairPanel.style.display = "none";
  }
}

async function legacyRefreshWizard(channelId, connectNow = false) {
  wizardChannelId = channelId;
  wizardConnection = null;
  wizardWhatsAppMode = "qr";
  resetWhatsAppScopeState();
  clearWizardAutoClose();
  const channel = CHANNELS.find((item) => item.id === channelId);
  if (!channel) return;

  el.modal.classList.add("open");
  el.wizardKicker.textContent = channel.name;
  el.wizardTitle.textContent = `${channel.name} connection`;
  el.wizardStatusText.textContent = "Preparing wizard…";
  el.wizardActionBody.innerHTML = `<p>Starting the connection flow…</p>`;
  el.wizardQrPanel.style.display = "none";
  el.wizardLinkBox.style.display = "none";
  updatePairCode("");

  try {
    let connection = null;
    if (connectNow) {
      const data = await fetchJson(
        `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/${encodeURIComponent(channelId)}/connect`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: bot?.name || "Bot",
            desc: bot?.desc || "",
            cat: bot?.cat || "support",
            model: bot?.model || "Llama 3",
            systemPrompt: bot?.systemPrompt || "",
            templateName: bot?.templateName || "",
            kbFiles: Array.isArray(bot?.kbFiles) ? bot.kbFiles : [],
            kbUrls: Array.isArray(bot?.kbUrls) ? bot.kbUrls : [],
            kbQA: Array.isArray(bot?.kbQA) ? bot.kbQA : [],
            emoji: bot?.emoji || "🤖",
            userId: auth.currentUser?.uid || bot?.userId || "anonymous",
          }),
        },
      );
      connection = data.connection;
    } else {
      connection = await fetchJson(
        `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/${encodeURIComponent(channelId)}/status`,
      );
    }

    const wasConnected = Boolean(wizardConnection?.connected);
    renderWizardAction(channel, connection);
    configureWizardLink(connection, channelId);
    await loadWizardQr(channelId);
    if (channelId === "whatsapp" && connection.connected) {
      transitionToWhatsAppScopeModal(connection);
      if (!wasConnected && connectNow) {
        window.showToast?.(
          "WhatsApp connected. Choose the one group below.",
          "success",
          "âœ…",
        );
      }
      await loadWhatsAppGroups({ autoLockSingle: true });
      await refreshPageData();
      return;
    }
    await refreshPageData();
    if (handleConnectedWizardState(channel, connection)) {
      return;
    }
  } catch (err) {
    el.wizardStatusText.textContent = err.message;
    el.wizardActionBody.innerHTML = `<p>Please try again in a few seconds.</p>`;
    if (window.showToast) {
      window.showToast(err.message, "error", "⚠️");
    }
  }

  clearWizardPolling();
  wizardPollTimer = setInterval(
    async () => {
      if (!wizardChannelId) return;
      try {
        const wasConnected = Boolean(wizardConnection?.connected);
        const connection = await fetchJson(
          `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/${encodeURIComponent(wizardChannelId)}/status`,
        );
        const selected = CHANNELS.find((item) => item.id === wizardChannelId);
        renderWizardAction(selected, connection);
        configureWizardLink(connection, wizardChannelId);
        await loadWizardQr(wizardChannelId);
        if (wizardChannelId === "whatsapp" && connection.connected) {
          transitionToWhatsAppScopeModal(connection);
          if (!wasConnected) {
            window.showToast?.(
              "WhatsApp connected. Choose the one group below.",
              "success",
              "âœ…",
            );
          }
          await loadWhatsAppGroups({ autoLockSingle: true });
          await refreshPageData();
          return;
        }
        await refreshPageData();
        if (handleConnectedWizardState(selected, connection)) {
          return;
        }
        if (!wasConnected && connection.connected && window.showToast) {
          window.showToast(`${selected.name} connected`, "success", "✅");
        }
        if (connection.status === "needs_attention") {
          clearWizardPolling();
        }
      } catch {
        // Leave existing copy in place while polling retries.
      }
    },
    channelId === "whatsapp" ? 2000 : 3000,
  );
}

async function legacyRequestWhatsAppPairCode() {
  const number = el.pairPhoneInput.value.trim();
  if (!number) {
    window.showToast?.("Enter a phone number first", "error", "⚠️");
    return;
  }

  try {
    const result = await fetchJson(
      `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/whatsapp/pair`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ number }),
      },
    );
    wizardWhatsAppMode = "code";
    updatePairCode(result.code || "");
    renderWizardAction(
      CHANNELS.find((item) => item.id === "whatsapp"),
      wizardConnection || {
        status: "connecting",
        statusLabel: "Connecting",
        statusReason:
          "Waiting for you to finish phone verification in WhatsApp.",
      },
    );
    await loadWizardQr("whatsapp");
    window.showToast?.("Pairing code ready", "success", "🔑");
  } catch (err) {
    window.showToast?.(err.message, "error", "⚠️");
  }
}

async function legacyDisconnectChannel(channelId) {
  if (
    !window.confirm(`Disconnect ${channelId} from ${bot?.name || "this bot"}?`)
  ) {
    return;
  }
  try {
    await fetchJson(
      `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/${encodeURIComponent(channelId)}/disconnect`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      },
    );
    clearWizardPolling();
    if (channelId === "whatsapp") {
      el.whatsappScopeModal?.classList.remove("open");
      resetWhatsAppScopeState();
      renderWhatsAppScopePanel(null);
    }
    await refreshPageData();
    window.showToast?.("Channel disconnected", "info", "🔌");
  } catch (err) {
    window.showToast?.(err.message, "error", "⚠️");
  }
}

function openChannelLink(channelId) {
  const connection = connectionMap().get(channelId);
  const link = getConnectionLink(connection);
  if (!link) {
    window.showToast?.("This channel link is not ready yet.", "info");
    return;
  }
  window.open(link, "_blank", "noopener");
}

function closeChannelWizard() {
  wizardChannelId = "";
  wizardConnection = null;
  wizardWhatsAppMode = "qr";
  resetWhatsAppScopeState();
  clearWizardPolling();
  clearWizardAutoClose();
  el.modal.classList.remove("open");
  el.whatsappScopeModal?.classList.remove("open");
}

function handleConnectedWizardState(channel, connection) {
  if (!channel || !connection?.connected) return false;
  if (channel.id === "whatsapp") return false;
  clearWizardPolling();
  clearWizardAutoClose();
  window.showToast?.(`${channel.name} connected`, "success", "OK");
  wizardAutoCloseTimer = setTimeout(() => {
    closeChannelWizard();
    wizardAutoCloseTimer = null;
  }, 600);
  return true;
}

function renderWhatsAppScopePanel(connection = wizardConnection) {
  const status = el.whatsappScopeStatus;
  const body = el.whatsappScopeBody;
  if (!status || !body) return;

  if (wizardChannelId !== "whatsapp" || !connection?.connected) {
    status.textContent = "Loading your WhatsApp groups...";
    body.innerHTML = "";
    return;
  }

  syncWhatsAppDraftChatIds(connection);
  const selectedChatIds = normalizeWhatsAppChatIdList(
    wizardWhatsAppDraftChatIds,
  );
  const selectedCount = selectedChatIds.length;

  if (wizardWhatsAppGroupsLoading) {
    status.textContent = "Loading your WhatsApp groups...";
    body.innerHTML = `
      <div class="scope-intro">
        WhatsApp is connected. We are loading your groups so this bot can
        be limited to just the groups you choose.
      </div>
    `;
    return;
  }

  if (!wizardWhatsAppGroups.length) {
    status.textContent = "No WhatsApp groups found yet.";
    body.innerHTML = `
      <div class="scope-intro">
        WhatsApp is connected. The last step is choosing the groups this bot
        is allowed to reply in.
      </div>
      <div class="scope-empty">
        We could not see a WhatsApp group yet. Make sure this WhatsApp account
        has already joined the group you want, then tap refresh.
      </div>
      <div class="scope-actions">
        <button class="cta-btn cta-primary" id="refreshWhatsAppGroupsBtn">
          Refresh Groups
        </button>
      </div>
    `;
    document
      .getElementById("refreshWhatsAppGroupsBtn")
      ?.addEventListener("click", () =>
        loadWhatsAppGroups({ force: true, autoLockSingle: true }),
      );
    return;
  }

  status.textContent = selectedCount
    ? `${selectedCount} group${selectedCount === 1 ? "" : "s"} selected.`
    : "Direct chats only is currently selected.";
  body.innerHTML = `
    <div class="scope-intro">
      ${
        selectedCount
          ? `SharpClaw will reply only in the ${selectedCount} selected WhatsApp group${selectedCount === 1 ? "" : "s"} after you save. Use Default Behavior to clear all selected groups and switch back to direct chats only.`
          : "Select one or more groups below, or leave everything unselected to keep this bot limited to direct chats only."
      }
    </div>
    <div class="scope-actions">
      <button class="cta-btn cta-ghost" id="refreshWhatsAppGroupsBtn">
        Refresh List
      </button>
      ${
        selectedCount
          ? `<button class="cta-btn cta-ghost" id="resetWhatsAppGroupsBtn">
        Use Default Behavior
      </button>`
          : ""
      }
      <button class="cta-btn cta-primary" id="saveWhatsAppGroupsBtn">
        ${selectedCount ? `Save ${selectedCount} Group${selectedCount === 1 ? "" : "s"}` : "Save Direct Chats Only"}
      </button>
    </div>
    <div class="scope-list">
      ${wizardWhatsAppGroups
        .map((group) => {
          const isActive = selectedChatIds.includes(group.id);
          const isBusy = wizardWhatsAppScopeSaving;
          return `
            <button
              type="button"
              class="scope-card${isActive ? " active" : ""}"
              data-chat-id="${escapeHtml(group.id)}"
              ${isBusy ? "disabled" : ""}
            >
              <div class="scope-card-head">
                <strong>${escapeHtml(group.name || group.id)}</strong>
                ${isActive ? '<span class="scope-badge">Selected</span>' : ""}
              </div>
              <small>
                ${
                  isActive
                    ? "Selected. Save to keep replies enabled in this group."
                    : "Tap to include this group in the reply scope."
                }
              </small>
            </button>
          `;
        })
        .join("")}
    </div>
  `;

  document
    .getElementById("refreshWhatsAppGroupsBtn")
    ?.addEventListener("click", () =>
      loadWhatsAppGroups({ force: true, autoLockSingle: true }),
    );
  document
    .getElementById("saveWhatsAppGroupsBtn")
    ?.addEventListener("click", () =>
      saveWhatsAppReplyScope(wizardWhatsAppDraftChatIds),
    );
  document
    .getElementById("resetWhatsAppGroupsBtn")
    ?.addEventListener("click", () => {
      setWhatsAppDraftChatIds([]);
      saveWhatsAppReplyScope([]);
    });

  body.querySelectorAll("[data-chat-id]").forEach((button) => {
    button.addEventListener("click", () => {
      const chatId = String(button.getAttribute("data-chat-id") || "").trim();
      if (!chatId || wizardWhatsAppScopeSaving) {
        return;
      }
      if (selectedChatIds.includes(chatId)) {
        setWhatsAppDraftChatIds(
          selectedChatIds.filter((item) => item !== chatId),
        );
      } else {
        setWhatsAppDraftChatIds([...selectedChatIds, chatId]);
      }
      renderWhatsAppScopePanel(connection);
    });
  });
}

async function saveWhatsAppReplyScope(chatIds, options = {}) {
  const targetChatIds = normalizeWhatsAppChatIdList(
    Array.isArray(chatIds) ? chatIds : [chatIds],
  );
  if (wizardWhatsAppScopeSaving) return;

  wizardWhatsAppScopeSaving = true;
  renderWhatsAppScopePanel(wizardConnection);

  try {
    const data = await fetchJson(
      `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/whatsapp/reply-scope`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          allowedChatIds: targetChatIds,
        }),
      },
    );
    wizardConnection = data.connection || wizardConnection;
    setWhatsAppDraftChatIds(getWhatsAppAllowedChatIds(wizardConnection));
    renderWizardAction(
      CHANNELS.find((item) => item.id === "whatsapp"),
      wizardConnection,
    );
    renderWhatsAppScopePanel(wizardConnection);
    await refreshPageData();
    window.showToast?.(
      targetChatIds.length
        ? `This bot is now limited to ${targetChatIds.length} WhatsApp group${targetChatIds.length === 1 ? "" : "s"}.`
        : "This bot now replies only in direct chats.",
      "success",
      "OK",
    );

    if (options.closeAfterSave !== false) {
      clearWizardPolling();
      clearWizardAutoClose();
      wizardAutoCloseTimer = setTimeout(() => {
        closeWhatsAppScopeModal();
        wizardAutoCloseTimer = null;
      }, 900);
    }
  } catch (err) {
    wizardWhatsAppAutoLockTarget = "";
    window.showToast?.(err.message, "error", "!");
  } finally {
    wizardWhatsAppScopeSaving = false;
    renderWhatsAppScopePanel(wizardConnection);
  }
}

async function loadWhatsAppGroups(options = {}) {
  const { force = false, autoLockSingle = false } = options;
  if (wizardChannelId !== "whatsapp" || !wizardConnection?.connected) {
    renderWhatsAppScopePanel(wizardConnection);
    return;
  }

  if (!force && wizardWhatsAppGroups.length) {
    renderWhatsAppScopePanel(wizardConnection);
    return;
  }

  wizardWhatsAppGroupsLoading = true;
  renderWhatsAppScopePanel(wizardConnection);

  try {
    const data = await fetchJson(
      `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/whatsapp/groups`,
    );
    wizardWhatsAppGroups = Array.isArray(data.groups) ? data.groups : [];
    if (!wizardWhatsAppDraftInitialized) {
      setWhatsAppDraftChatIds(getWhatsAppAllowedChatIds(wizardConnection));
    }
    renderWhatsAppScopePanel(wizardConnection);

    const selectedChatIds = getWhatsAppAllowedChatIds(wizardConnection);
    const singleGroup =
      wizardWhatsAppGroups.length === 1 ? wizardWhatsAppGroups[0] : null;
    if (
      autoLockSingle &&
      singleGroup &&
      !selectedChatIds.length &&
      !wizardWhatsAppScopeSaving &&
      wizardWhatsAppAutoLockTarget !== singleGroup.id
    ) {
      wizardWhatsAppAutoLockTarget = singleGroup.id;
      await saveWhatsAppReplyScope([singleGroup.id]);
    }
  } catch (err) {
    wizardWhatsAppGroups = [];
    renderWhatsAppScopePanel(wizardConnection);
    window.showToast?.(err.message, "error", "!");
  } finally {
    wizardWhatsAppGroupsLoading = false;
    renderWhatsAppScopePanel(wizardConnection);
  }
}

function renderWizardAction(channel, connection) {
  const message =
    connection.statusReason ||
    STATUS_COPY[connection.status] ||
    "We are preparing this connection.";
  el.wizardStatusText.textContent = `${connection.statusLabel}: ${message}`;

  if (channel.id === "webchat") {
    el.wizardActionBody.innerHTML = `
      <p>
        Your hosted web chat is live immediately. Share the link below to start receiving messages without installing anything.
      </p>
      ${renderWizardSteps([
        "Copy the hosted chat link below.",
        "Open it in a new tab to test the experience yourself.",
        "Share the link with customers or embed it on your website later.",
        "Every new conversation will land in the universal inbox automatically.",
      ])}
    `;
    el.wizardPairPanel.style.display = "none";
    renderWhatsAppScopePanel(null);
    return;
  }

  if (channel.id === "telegram") {
    const details = getTelegramBrandDetails(connection);
    el.wizardActionBody.innerHTML = `
      <p>
        ${connection.connected ? `<strong>${escapeHtml(details.brandName)}</strong> is already live in Telegram.` : `Open <strong>${escapeHtml(details.gatewayLabel)}</strong> and tap <strong>Start</strong> once.`}
      </p>
      <p>
        Telegram keeps the shared account name, but the chat immediately introduces <strong>${escapeHtml(details.brandName)}</strong> as your ${escapeHtml(details.brandRole)} and routes every message into this bot's inbox.
      </p>
      <div class="note-banner" style="margin-top: 16px;">
        <strong>${escapeHtml(details.brandName)} preview</strong><br />
        ${formatMultilineHtml(details.introText)}
      </div>
    `;
    el.wizardPairPanel.style.display = "none";
  } else if (channel.id === "whatsapp") {
    el.wizardActionBody.innerHTML = `
      <p>
        Scan the QR code with <strong>WhatsApp &gt; Linked devices</strong>, or pair with your phone number if you prefer.
      </p>
    `;
    el.wizardPairPanel.style.display = "";
  } else {
    el.wizardActionBody.innerHTML = `
      <p>
        Your hosted web chat is live immediately. Share the link below to start receiving messages without installing anything.
      </p>
    `;
    el.wizardPairPanel.style.display = "none";
  }
}

async function refreshWizard(channelId, connectNow = false) {
  wizardChannelId = channelId;
  wizardConnection = null;
  wizardWhatsAppMode = "qr";
  resetWhatsAppScopeState();
  clearWizardAutoClose();
  const channel = CHANNELS.find((item) => item.id === channelId);
  if (!channel) return;

  el.modal.classList.add("open");
  el.wizardKicker.textContent = channel.name;
  el.wizardTitle.textContent = `${channel.name} connection`;
  el.wizardStatusText.textContent = "Preparing wizard...";
  el.wizardActionBody.innerHTML = `<p>Starting the connection flow...</p>`;
  el.wizardQrPanel.style.display = "none";
  el.wizardLinkBox.style.display = "none";
  updatePairCode("");

  try {
    let connection = null;
    if (connectNow) {
      const data = await fetchJson(
        `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/${encodeURIComponent(channelId)}/connect`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: bot?.name || "Bot",
            desc: bot?.desc || "",
            cat: bot?.cat || "support",
            model: bot?.model || "Llama 3",
            systemPrompt: bot?.systemPrompt || "",
            templateName: bot?.templateName || "",
            kbFiles: Array.isArray(bot?.kbFiles) ? bot.kbFiles : [],
            kbUrls: Array.isArray(bot?.kbUrls) ? bot.kbUrls : [],
            kbQA: Array.isArray(bot?.kbQA) ? bot.kbQA : [],
            emoji: bot?.emoji || "🤖",
            userId: auth.currentUser?.uid || bot?.userId || "anonymous",
          }),
        },
      );
      connection = data.connection;
    } else {
      connection = await fetchJson(
        `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/${encodeURIComponent(channelId)}/status`,
      );
    }

    const wasConnected = Boolean(wizardConnection?.connected);
    renderWizardAction(channel, connection);
    configureWizardLink(connection, channelId);
    await loadWizardQr(channelId);
    if (channelId === "whatsapp" && connection.connected) {
      transitionToWhatsAppScopeModal(connection);
      if (!wasConnected && connectNow) {
        window.showToast?.(
          "WhatsApp connected. Choose the groups below.",
          "success",
          "OK",
        );
      }
      await loadWhatsAppGroups({ autoLockSingle: true });
      await refreshPageData();
      return;
    }
    await refreshPageData();
    if (handleConnectedWizardState(channel, connection)) {
      return;
    }
  } catch (err) {
    el.wizardStatusText.textContent = err.message;
    el.wizardActionBody.innerHTML = `<p>Please try again in a few seconds.</p>`;
    if (window.showToast) {
      window.showToast(err.message, "error", "!");
    }
  }

  clearWizardPolling();
  wizardPollTimer = setInterval(
    async () => {
      if (!wizardChannelId) return;
      try {
        const wasConnected = Boolean(wizardConnection?.connected);
        const connection = await fetchJson(
          `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/${encodeURIComponent(wizardChannelId)}/status`,
        );
        const selected = CHANNELS.find((item) => item.id === wizardChannelId);
        renderWizardAction(selected, connection);
        configureWizardLink(connection, wizardChannelId);
        await loadWizardQr(wizardChannelId);
        if (wizardChannelId === "whatsapp" && connection.connected) {
          transitionToWhatsAppScopeModal(connection);
          if (!wasConnected) {
            window.showToast?.(
              "WhatsApp connected. Choose the groups below.",
              "success",
              "OK",
            );
          }
          await loadWhatsAppGroups({ autoLockSingle: true });
          await refreshPageData();
          return;
        }
        await refreshPageData();
        if (handleConnectedWizardState(selected, connection)) {
          return;
        }
        if (!wasConnected && connection.connected && window.showToast) {
          window.showToast(`${selected.name} connected`, "success", "OK");
        }
        if (connection.status === "needs_attention") {
          clearWizardPolling();
        }
      } catch {
        // Leave existing copy in place while polling retries.
      }
    },
    channelId === "whatsapp" ? 2000 : 3000,
  );
}

async function requestWhatsAppPairCode() {
  const number = el.pairPhoneInput.value.trim();
  if (!number) {
    window.showToast?.("Enter a phone number first", "error", "!");
    return;
  }

  try {
    const result = await fetchJson(
      `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/whatsapp/pair`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ number }),
      },
    );
    wizardWhatsAppMode = "code";
    updatePairCode(result.code || "");
    renderWizardAction(
      CHANNELS.find((item) => item.id === "whatsapp"),
      wizardConnection || {
        status: "connecting",
        statusLabel: "Connecting",
        statusReason:
          "Waiting for you to finish phone verification in WhatsApp.",
      },
    );
    await loadWizardQr("whatsapp");
    window.showToast?.("Pairing code ready", "success", "KEY");
  } catch (err) {
    window.showToast?.(err.message, "error", "!");
  }
}

async function disconnectChannel(channelId) {
  if (
    !window.confirm(`Disconnect ${channelId} from ${bot?.name || "this bot"}?`)
  ) {
    return;
  }
  try {
    await fetchJson(
      `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/${encodeURIComponent(channelId)}/disconnect`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      },
    );
    clearWizardPolling();
    if (channelId === "whatsapp") {
      el.whatsappScopeModal?.classList.remove("open");
      resetWhatsAppScopeState();
      renderWhatsAppScopePanel(null);
    }
    await refreshPageData();
    window.showToast?.("Channel disconnected", "info", "i");
  } catch (err) {
    window.showToast?.(err.message, "error", "!");
  }
}

window.openChannelWizard = (channelId, connectNow) =>
  refreshWizard(channelId, connectNow);
window.openChannelLink = openChannelLink;
window.disconnectChannel = disconnectChannel;
window.closeChannelWizard = closeChannelWizard;
window.closeWhatsAppScopeModal = closeWhatsAppScopeModal;

el.pairPhoneBtn.addEventListener("click", requestWhatsAppPairCode);

async function initialize() {
  if (initialized) return;
  initialized = true;

  if (!botId) {
    el.channelCards.innerHTML = `
      <div class="empty-card">Choose a bot from the dashboard before opening the channel wizard.</div>
    `;
    return;
  }

  renderLoadingChannels();

  try {
    await loadBot();
    await refreshPageData();
  } catch (err) {
    console.error("[Channels Wizard]", err);
    el.channelCards.innerHTML = `
      <div class="empty-card">${escapeHtml(err.message || "Could not load this bot.")}</div>
    `;
  }
}

onAuthStateChanged(auth, () => {
  initialize();
});

initialize();
