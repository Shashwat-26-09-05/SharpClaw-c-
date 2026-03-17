function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildInlineHtml(text) {
  let html = escapeHtml(text);

  html = html.replace(/`([^`\n]+)`/g, (_match, code) => `<code>${code}</code>`);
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

export function renderRichTextHtml(raw) {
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
        html: `<pre><code${language ? ` data-lang="${escapeHtml(language)}"` : ""}>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`,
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
      const listLines = block.split("\n").map((line) => line.trim());
      const isBulletList = listLines.every((line) => /^[-*]\s+/.test(line));
      const isOrderedList = listLines.every((line) => /^\d+\.\s+/.test(line));

      if (isBulletList) {
        return `<ul>${listLines
          .map(
            (line) =>
              `<li>${buildInlineHtml(line.replace(/^[-*]\s+/, ""))}</li>`,
          )
          .join("")}</ul>`;
      }

      if (isOrderedList) {
        return `<ol>${listLines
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

  return codeBlocks.reduce(
    (result, block) => result.replace(block.token, block.html),
    html,
  );
}

export function setRichTextContent(element, raw) {
  if (!element) return;
  element.innerHTML = `<div class="sharp-rich-text">${renderRichTextHtml(raw)}</div>`;
}
