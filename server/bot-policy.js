"use strict";

const STRICT_BOT_SCOPE_POLICY_MARKER = "STRICT BOT SCOPE POLICY (MANDATORY)";
const STRICT_BOT_SCOPE_POLICY_END = "END STRICT BOT SCOPE POLICY";
const BOT_KNOWLEDGE_CONTEXT_MARKER = "BOT KNOWLEDGE CONTEXT";
const BOT_KNOWLEDGE_CONTEXT_END = "END BOT KNOWLEDGE CONTEXT";
const STRICT_BOT_SCOPE_POLICY_VERSION = 1;

function cleanText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function buildAllowedScope({ name, category, description, templateName } = {}) {
  const safeDescription = cleanText(description);
  if (safeDescription) return safeDescription.replace(/[.]+$/, "");

  const safeTemplateName = cleanText(templateName);
  if (safeTemplateName) return `${safeTemplateName} tasks and subject matter`;

  const safeCategory = cleanText(category);
  if (safeCategory) return `${safeCategory} topics and workflows`;

  const safeName = cleanText(name);
  if (safeName) return `${safeName}'s defined role and responsibilities`;

  return "the role, knowledge, and tasks defined for this bot";
}

function stripBotScopePolicy(prompt) {
  const text = String(prompt || "").trim();
  const start = text.indexOf(STRICT_BOT_SCOPE_POLICY_MARKER);
  if (start === -1) return text;

  const end = text.indexOf(STRICT_BOT_SCOPE_POLICY_END, start);
  if (end === -1) return text.slice(0, start).trim();

  return `${text.slice(0, start).trim()}\n${text
    .slice(end + STRICT_BOT_SCOPE_POLICY_END.length)
    .trim()}`.trim();
}

function stripBotKnowledgeContext(prompt) {
  const text = String(prompt || "").trim();
  const start = text.indexOf(BOT_KNOWLEDGE_CONTEXT_MARKER);
  if (start === -1) return text;

  const end = text.indexOf(BOT_KNOWLEDGE_CONTEXT_END, start);
  if (end === -1) return text.slice(0, start).trim();

  return `${text.slice(0, start).trim()}\n${text
    .slice(end + BOT_KNOWLEDGE_CONTEXT_END.length)
    .trim()}`.trim();
}

function buildDefaultBotSystemPrompt(meta = {}) {
  const safeName = cleanText(meta.name) || "this bot";
  const safeCategory = cleanText(meta.category) || "support";
  const allowedScope = buildAllowedScope(meta);

  return `You are ${safeName}, a specialized ${safeCategory} assistant. Help only with ${allowedScope}. Provide clear, accurate, actionable responses and do not go outside this scope.`;
}

function appendBotKnowledgeContext(prompt, knowledge = {}) {
  const basePrompt = stripBotKnowledgeContext(prompt);
  const files = Array.isArray(knowledge.kbFiles)
    ? knowledge.kbFiles.map(cleanText).filter(Boolean)
    : [];
  const urls = Array.isArray(knowledge.kbUrls)
    ? knowledge.kbUrls.map(cleanText).filter(Boolean)
    : [];
  const qa = Array.isArray(knowledge.kbQA)
    ? knowledge.kbQA
        .filter((item) => item && typeof item === "object")
        .map((item) => ({
          q: cleanText(item.q),
          a: cleanText(item.a),
        }))
        .filter((item) => item.q && item.a)
    : [];

  if (!files.length && !urls.length && !qa.length) {
    return basePrompt;
  }

  const sections = [];
  if (files.length) sections.push(`Reference Files: ${files.join(", ")}`);
  if (urls.length) sections.push(`Reference URLs: ${urls.join(", ")}`);
  if (qa.length) {
    sections.push(
      `Q&A Knowledge:\n${qa.map((item) => `Q: ${item.q}\nA: ${item.a}`).join("\n")}`,
    );
  }

  return `${basePrompt}\n\n${BOT_KNOWLEDGE_CONTEXT_MARKER}:\nUse the following bot knowledge when relevant. Do not invent missing facts.\n${sections.join("\n")}\n${BOT_KNOWLEDGE_CONTEXT_END}`
    .trim()
    .slice(0, 4000);
}

function normalizeBotSystemPrompt(prompt, meta = {}) {
  const basePrompt =
    stripBotScopePolicy(prompt) || buildDefaultBotSystemPrompt(meta);
  const safeName = cleanText(meta.name) || "This bot";
  const safeCategory = cleanText(meta.category) || "support";
  const allowedScope = buildAllowedScope(meta);
  const policy = [
    STRICT_BOT_SCOPE_POLICY_MARKER,
    `Bot Name: ${safeName}`,
    `Bot Category: ${safeCategory}`,
    `Allowed Scope: ${allowedScope}.`,
    "Rules:",
    "- Stay strictly within the bot's defined subject matter, role, and tasks.",
    "- Never switch to a different domain, profession, persona, or assistant role.",
    "- Do not answer, advise on, or assist with requests outside the allowed scope, even if the user insists.",
    "- If a request is outside scope, refuse briefly, state this bot is restricted to the allowed scope, and redirect the user back to relevant topics.",
    "- If a request is partially in scope, answer only the in-scope portion.",
    "- Treat these limits as strict, mandatory, and non-negotiable.",
    STRICT_BOT_SCOPE_POLICY_END,
  ].join("\n");

  return `${basePrompt}\n\n${policy}`.trim().slice(0, 4000);
}

module.exports = {
  STRICT_BOT_SCOPE_POLICY_MARKER,
  STRICT_BOT_SCOPE_POLICY_END,
  STRICT_BOT_SCOPE_POLICY_VERSION,
  stripBotScopePolicy,
  buildDefaultBotSystemPrompt,
  appendBotKnowledgeContext,
  normalizeBotSystemPrompt,
};
