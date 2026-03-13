"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const SERVER_DATA_DIR = path.join(__dirname, "data");
const CHANNEL_CONNECTIONS_FILE = path.join(
  SERVER_DATA_DIR,
  "channel-connections.json",
);
const CHANNEL_INBOX_FILE = path.join(SERVER_DATA_DIR, "channel-inbox.json");
const DISABLE_FILE_PERSISTENCE = process.env.NODE_ENV === "test";

function ensureServerDataDir() {
  if (DISABLE_FILE_PERSISTENCE) return;
  try {
    fs.mkdirSync(SERVER_DATA_DIR, { recursive: true });
  } catch (err) {
    console.warn("[Channels] Could not ensure data directory:", err.message);
  }
}

function readJsonFile(filePath, fallbackValue) {
  if (DISABLE_FILE_PERSISTENCE) return fallbackValue;
  try {
    if (!fs.existsSync(filePath)) return fallbackValue;
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return fallbackValue;
    return JSON.parse(raw);
  } catch (err) {
    console.warn(
      `[Channels] Failed to read ${path.basename(filePath)}:`,
      err.message,
    );
    return fallbackValue;
  }
}

function writeJsonFile(filePath, value) {
  if (DISABLE_FILE_PERSISTENCE) return;
  ensureServerDataDir();
  try {
    fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
  } catch (err) {
    console.warn(
      `[Channels] Failed to write ${path.basename(filePath)}:`,
      err.message,
    );
  }
}

function getRequiredSecretKeyMaterial() {
  const configured = String(process.env.CHANNEL_SECRET_KEY || "").trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === "test") {
    return "sharpclaw-test-channel-secret";
  }
  throw new Error("CHANNEL_SECRET_KEY is required to encrypt stored secrets.");
}

function normalizeSecretKey() {
  return crypto
    .createHash("sha256")
    .update(getRequiredSecretKeyMaterial())
    .digest();
}

function encryptSecret(value) {
  const plain = String(value || "");
  if (!plain) return "";

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", normalizeSecretKey(), iv);
  const encrypted = Buffer.concat([
    cipher.update(plain, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

function decryptSecret(payload) {
  const encoded = String(payload || "").trim();
  if (!encoded) return "";

  try {
    const raw = Buffer.from(encoded, "base64");
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const encrypted = raw.subarray(28);
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      normalizeSecretKey(),
      iv,
    );
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(encrypted),
      decipher.final(),
    ]).toString("utf8");
  } catch (err) {
    console.warn("[Channels] Failed to decrypt secret:", err.message);
    return "";
  }
}

function safeText(value, fallback = "") {
  const text = String(value || "").trim();
  return text || fallback;
}

module.exports = {
  CHANNEL_CONNECTIONS_FILE,
  CHANNEL_INBOX_FILE,
  DISABLE_FILE_PERSISTENCE,
  SERVER_DATA_DIR,
  decryptSecret,
  encryptSecret,
  ensureServerDataDir,
  readJsonFile,
  safeText,
  writeJsonFile,
};
