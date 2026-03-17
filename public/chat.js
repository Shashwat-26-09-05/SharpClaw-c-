import { setRichTextContent } from "./chat-rich-text.js";

const API_BASE =
  window.location.protocol === "file:" ? "http://localhost:3001/api" : "/api";

const params = new URLSearchParams(window.location.search);
const botId = String(params.get("botId") || "").trim();
const botName = String(params.get("name") || "Assistant").trim() || "Assistant";

const logEl = document.getElementById("chatLog");
const inputEl = document.getElementById("chatInput");
const formEl = document.getElementById("chatForm");
const titleEl = document.getElementById("chatTitle");
const subtitleEl = document.getElementById("chatSubtitle");

const visitorKey = `sharp_hosted_visitor_${botId}`;
const sessionKey = `sharp_hosted_session_${botId}`;

let sessionId = localStorage.getItem(sessionKey) || "";
let visitorId = localStorage.getItem(visitorKey) || "";
let resolvedBotName = botName;

if (!visitorId) {
  visitorId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  localStorage.setItem(visitorKey, visitorId);
}

function applyBotName(name) {
  const safeName = String(name || "").trim() || botName;
  resolvedBotName = safeName;
  titleEl.textContent = safeName;
  subtitleEl.textContent = `Hosted web chat for ${safeName}`;
}

function addMessage(role, text) {
  const item = document.createElement("div");
  item.className = `chat-msg ${role}`;
  setRichTextContent(item, text);
  logEl.appendChild(item);
  logEl.scrollTop = logEl.scrollHeight;
  return item;
}

async function loadBotIdentity() {
  if (!botId) {
    applyBotName(botName);
    return;
  }

  try {
    const res = await fetch(
      `${API_BASE}/bots/${encodeURIComponent(botId)}/channel-connections/webchat/status`,
    );
    const data = await res.json().catch(() => ({}));
    const nextName =
      data?.botSnapshot?.name ||
      data?.metadata?.brandName ||
      data?.metadata?.botName ||
      botName;
    applyBotName(nextName);
  } catch {
    applyBotName(botName);
  }
}

await loadBotIdentity();
addMessage(
  "assistant",
  `Hi, this is ${resolvedBotName}. Send a message to start the conversation.`,
);

formEl.addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = inputEl.value.trim();
  if (!text || !botId) return;

  addMessage("user", text);
  inputEl.value = "";

  const pending = addMessage("assistant", "Typing...");
  try {
    const res = await fetch(
      `${API_BASE}/bots/${encodeURIComponent(botId)}/webchat/message`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: text,
          sessionId,
          visitorId,
        }),
      },
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Request failed");
    if (data.sessionId) {
      sessionId = data.sessionId;
      localStorage.setItem(sessionKey, sessionId);
    }
    setRichTextContent(pending, data.reply || "No reply.");
  } catch (err) {
    setRichTextContent(pending, `Error: ${err.message}`);
  }
});
