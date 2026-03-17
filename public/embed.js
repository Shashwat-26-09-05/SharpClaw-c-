"use strict";

(function initSharpWidget() {
  const script = document.currentScript;
  if (!script) return;

  const ds = script.dataset || {};
  const botId = String(ds.botId || "").trim();
  if (!botId) {
    console.error("[SharpWidget] Missing data-bot-id.");
    return;
  }

  const defaultApiBase = script.src
    ? new URL(script.src, window.location.href).origin
    : window.location.origin;
  const apiBase = String(ds.apiBase || defaultApiBase).replace(/\/+$/, "");
  const botName = String(ds.botName || "Assistant").trim() || "Assistant";
  const primaryColor = String(ds.primaryColor || "#7c3aed").trim() || "#7c3aed";
  const position = String(ds.position || "bottom-right").toLowerCase();
  const alignRight = position !== "bottom-left";

  const visitorKey = `sharp_widget_visitor_${botId}`;
  const sessionKey = `sharp_widget_session_${botId}`;
  const visitorId = getOrCreateVisitorId(visitorKey);
  let sessionId = localStorage.getItem(sessionKey) || "";
  let resolvedBotName = botName;

  injectStyles(primaryColor, alignRight);
  const ui = buildWidgetShell(botName, alignRight);
  wireInteractions(ui);

  fetch(
    `${apiBase}/api/bots/${encodeURIComponent(botId)}/channel-connections/webchat/status`,
  )
    .then((res) => res.json().catch(() => ({})))
    .then((data) => {
      const nextName = String(
        data?.botSnapshot?.name ||
          data?.metadata?.brandName ||
          data?.metadata?.botName ||
          botName,
      ).trim();
      if (!nextName) return;
      resolvedBotName = nextName;
      ui.title.textContent = nextName;
      ui.welcome.innerHTML = renderRichTextHtml(
        `Hi, this is ${resolvedBotName}. How can I help?`,
      );
    })
    .catch(() => {});

  function wireInteractions(state) {
    const {
      root,
      panel,
      toggleButton,
      closeButton,
      input,
      sendButton,
      messages,
      typing,
    } = state;

    function openPanel() {
      panel.classList.add("sharp-widget-open");
      toggleButton.setAttribute("aria-expanded", "true");
      input.focus();
    }

    function closePanel() {
      panel.classList.remove("sharp-widget-open");
      toggleButton.setAttribute("aria-expanded", "false");
    }

    function addMessage(role, text) {
      const item = document.createElement("div");
      item.className = `sharp-msg sharp-msg-${role}`;
      item.innerHTML = renderRichTextHtml(text);
      messages.appendChild(item);
      messages.scrollTop = messages.scrollHeight;
    }

    function setBusy(isBusy) {
      sendButton.disabled = isBusy;
      input.disabled = isBusy;
      typing.style.display = isBusy ? "block" : "none";
    }

    async function sendMessage() {
      const text = input.value.trim();
      if (!text) return;

      addMessage("user", text);
      input.value = "";
      setBusy(true);

      try {
        const res = await fetch(
          `${apiBase}/api/bots/${encodeURIComponent(botId)}/webchat/message`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              message: text,
              visitorId,
              sessionId,
            }),
          },
        );

        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Request failed");

        if (data.sessionId) {
          sessionId = data.sessionId;
          localStorage.setItem(sessionKey, sessionId);
        }

        addMessage("assistant", String(data.reply || "").trim() || "No reply.");
      } catch (err) {
        addMessage("assistant", `Error: ${err.message}`);
      } finally {
        setBusy(false);
        input.focus();
      }
    }

    toggleButton.addEventListener("click", () => {
      if (panel.classList.contains("sharp-widget-open")) closePanel();
      else openPanel();
    });
    closeButton.addEventListener("click", closePanel);
    sendButton.addEventListener("click", sendMessage);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        sendMessage();
      }
    });

    // Avoid accidental clipping inside parent containers
    if (root.parentElement !== document.body) {
      document.body.appendChild(root);
    }
  }

  function buildWidgetShell(name, rightAligned) {
    const root = document.createElement("div");
    root.className = "sharp-widget-root";
    root.setAttribute("data-sharp-bot-id", botId);

    const panel = document.createElement("div");
    panel.className = `sharp-widget-panel ${rightAligned ? "sharp-right" : "sharp-left"}`;

    const header = document.createElement("div");
    header.className = "sharp-widget-header";
    const title = document.createElement("div");
    title.className = "sharp-widget-title";
    title.textContent = name;
    const closeButton = document.createElement("button");
    closeButton.className = "sharp-widget-close";
    closeButton.type = "button";
    closeButton.textContent = "x";
    closeButton.setAttribute("aria-label", "Close chat");
    header.appendChild(title);
    header.appendChild(closeButton);

    const messages = document.createElement("div");
    messages.className = "sharp-widget-messages";
    const welcome = document.createElement("div");
    welcome.className = "sharp-msg sharp-msg-assistant";
    welcome.innerHTML = renderRichTextHtml(
      `Hi, this is ${name}. How can I help?`,
    );
    messages.appendChild(welcome);

    const typing = document.createElement("div");
    typing.className = "sharp-widget-typing";
    typing.textContent = "Typing...";
    typing.style.display = "none";

    const inputWrap = document.createElement("div");
    inputWrap.className = "sharp-widget-input-wrap";
    const input = document.createElement("textarea");
    input.className = "sharp-widget-input";
    input.rows = 1;
    input.placeholder = "Type your message...";
    const sendButton = document.createElement("button");
    sendButton.className = "sharp-widget-send";
    sendButton.type = "button";
    sendButton.textContent = "Send";
    inputWrap.appendChild(input);
    inputWrap.appendChild(sendButton);

    panel.appendChild(header);
    panel.appendChild(messages);
    panel.appendChild(typing);
    panel.appendChild(inputWrap);

    const toggleButton = document.createElement("button");
    toggleButton.className = "sharp-widget-toggle";
    toggleButton.type = "button";
    toggleButton.textContent = "Chat";
    toggleButton.setAttribute("aria-expanded", "false");
    toggleButton.setAttribute("aria-label", "Open chat widget");

    root.appendChild(panel);
    root.appendChild(toggleButton);
    document.body.appendChild(root);

    return {
      root,
      panel,
      title,
      welcome,
      toggleButton,
      closeButton,
      input,
      sendButton,
      messages,
      typing,
    };
  }

  function injectStyles(color, rightAligned) {
    const styleId = `sharp-widget-style-${botId}`;
    if (document.getElementById(styleId)) return;

    const side = rightAligned ? "right: 20px;" : "left: 20px;";
    const panelAlign = rightAligned ? "right: 0;" : "left: 0;";

    const style = document.createElement("style");
    style.id = styleId;
    style.textContent = `
      .sharp-widget-root { position: fixed; ${side} bottom: 20px; z-index: 2147483000; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      .sharp-widget-toggle { border: 0; border-radius: 999px; background: ${color}; color: #fff; padding: 12px 16px; font-size: 14px; font-weight: 700; cursor: pointer; box-shadow: 0 8px 24px rgba(0,0,0,.22); }
      .sharp-widget-panel { position: absolute; ${panelAlign} bottom: 58px; width: 320px; max-width: calc(100vw - 40px); height: 440px; background: #fff; border: 1px solid rgba(0,0,0,.08); border-radius: 14px; box-shadow: 0 18px 40px rgba(0,0,0,.2); display: none; overflow: hidden; }
      .sharp-widget-open { display: flex; flex-direction: column; }
      .sharp-widget-header { background: ${color}; color: #fff; padding: 12px 14px; display: flex; align-items: center; justify-content: space-between; }
      .sharp-widget-title { font-size: 14px; font-weight: 700; }
      .sharp-widget-close { border: 0; background: transparent; color: #fff; font-size: 16px; cursor: pointer; }
      .sharp-widget-messages { flex: 1; overflow-y: auto; padding: 12px; background: #f7f7fb; display: flex; flex-direction: column; gap: 8px; }
      .sharp-msg { max-width: 85%; padding: 8px 10px; border-radius: 10px; font-size: 13px; line-height: 1.4; word-break: break-word; }
      .sharp-msg-user { margin-left: auto; background: ${color}; color: #fff; border-bottom-right-radius: 4px; }
      .sharp-msg-assistant { margin-right: auto; background: #fff; color: #1f2937; border: 1px solid rgba(0,0,0,.08); border-bottom-left-radius: 4px; }
      .sharp-rich-text { display: grid; gap: 8px; }
      .sharp-rich-text p, .sharp-rich-text ul, .sharp-rich-text ol, .sharp-rich-text pre { margin: 0; }
      .sharp-rich-text ul, .sharp-rich-text ol { padding-left: 18px; }
      .sharp-rich-text code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .92em; background: rgba(15,23,42,.08); padding: 2px 5px; border-radius: 5px; }
      .sharp-rich-text pre { overflow-x: auto; background: #111827; color: #f9fafb; border-radius: 8px; padding: 10px 12px; }
      .sharp-rich-text pre code { background: transparent; padding: 0; display: block; white-space: pre; color: inherit; }
      .sharp-rich-text a { color: ${color}; }
      .sharp-widget-typing { padding: 0 12px 8px; font-size: 12px; color: #6b7280; background: #f7f7fb; }
      .sharp-widget-input-wrap { display: flex; gap: 8px; padding: 10px; border-top: 1px solid rgba(0,0,0,.08); background: #fff; }
      .sharp-widget-input { flex: 1; resize: none; border: 1px solid rgba(0,0,0,.16); border-radius: 10px; padding: 8px 10px; min-height: 36px; max-height: 90px; font-size: 13px; outline: none; }
      .sharp-widget-send { border: 0; border-radius: 10px; background: ${color}; color: #fff; padding: 0 12px; font-size: 13px; font-weight: 600; cursor: pointer; }
      .sharp-widget-send[disabled] { opacity: 0.6; cursor: not-allowed; }
    `;
    document.head.appendChild(style);
  }

  function getOrCreateVisitorId(storageKey) {
    let id = localStorage.getItem(storageKey);
    if (id) return id;
    const randomPart = Math.random().toString(36).slice(2, 10);
    id = `${Date.now().toString(36)}-${randomPart}`;
    localStorage.setItem(storageKey, id);
    return id;
  }

  function escapeHtml(value) {
    return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function buildInlineHtml(text) {
    let html = escapeHtml(text);
    html = html.replace(
      /`([^`\n]+)`/g,
      (_match, code) => `<code>${code}</code>`,
    );
    html = html.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      (_match, label, url) =>
        `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`,
    );
    html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    html = html.replace(
      /(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g,
      "$1<em>$2</em>",
    );
    return html;
  }

  function renderRichTextHtml(raw) {
    const source = String(raw || "")
      .replace(/\r\n/g, "\n")
      .trim();
    if (!source) return "";

    const codeBlocks = [];
    const tokenized = source.replace(
      /```([\w-]+)?\n([\s\S]*?)```/g,
      (_match, language, code) => {
        const token = `__CODE_BLOCK_${codeBlocks.length}__`;
        codeBlocks.push({
          token,
          html: `<div class="sharp-rich-text"><pre><code${language ? ` data-lang="${escapeHtml(language)}"` : ""}>${escapeHtml(code.replace(/\n$/, ""))}</code></pre></div>`,
        });
        return token;
      },
    );

    const blocks = tokenized
      .split(/\n{2,}/)
      .map((item) => item.trim())
      .filter(Boolean);

    const html = blocks
      .map((block) => {
        const lines = block.split("\n").map((line) => line.trim());
        const isBulletList = lines.every((line) => /^[-*]\s+/.test(line));
        const isOrderedList = lines.every((line) => /^\d+\.\s+/.test(line));

        if (isBulletList) {
          return `<ul>${lines
            .map(
              (line) =>
                `<li>${buildInlineHtml(line.replace(/^[-*]\s+/, ""))}</li>`,
            )
            .join("")}</ul>`;
        }
        if (isOrderedList) {
          return `<ol>${lines
            .map(
              (line) =>
                `<li>${buildInlineHtml(line.replace(/^\d+\.\s+/, ""))}</li>`,
            )
            .join("")}</ol>`;
        }
        if (/^__CODE_BLOCK_\d+__$/.test(block)) {
          return block;
        }
        return `<p>${buildInlineHtml(block).replace(/\n/g, "<br />")}</p>`;
      })
      .join("");

    return `<div class="sharp-rich-text">${codeBlocks.reduce(
      (result, block) => result.replace(block.token, block.html),
      html,
    )}</div>`;
  }
})();
