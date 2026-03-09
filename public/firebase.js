import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-firestore.js";

function getApiBaseCandidates() {
  const candidates = [];
  const push = (base) => {
    if (!base) return;
    const normalized = String(base).replace(/\/+$/, "");
    if (!candidates.includes(normalized)) candidates.push(normalized);
  };

  // Highest priority override for custom deployments.
  push(window.__API_BASE__);

  // Default for same-origin deployments via the backend server.
  if (window.location.protocol !== "file:") {
    push("/api");
  }

  // Local development fallback when frontend is served on a different port.
  const isLocalHost = ["localhost", "127.0.0.1"].includes(
    window.location.hostname,
  );
  if (window.location.protocol === "file:" || isLocalHost) {
    push(`http://localhost:3001/api`);
    push(`http://127.0.0.1:3001/api`);
  }

  return candidates;
}

const REQUIRED_FIREBASE_KEYS = [
  "apiKey",
  "authDomain",
  "projectId",
  "storageBucket",
  "messagingSenderId",
  "appId",
  "measurementId",
];

function getMissingKeys(firebaseConfig) {
  return REQUIRED_FIREBASE_KEYS.filter((k) => !firebaseConfig?.[k]);
}

function shouldEnableAnalytics(firebaseConfig) {
  if (!firebaseConfig?.measurementId) return false;
  if (window.location.protocol === "file:") return false;

  const host = String(window.location.hostname || "").toLowerCase();
  if (["localhost", "127.0.0.1", "::1"].includes(host)) {
    return false;
  }

  return true;
}

async function loadFirebaseConfig() {
  if (
    window.__FIREBASE_CONFIG__ &&
    getMissingKeys(window.__FIREBASE_CONFIG__).length === 0
  ) {
    return window.__FIREBASE_CONFIG__;
  }

  const apiBases = getApiBaseCandidates();
  const failures = [];

  for (const apiBase of apiBases) {
    try {
      const res = await fetch(`${apiBase}/config/firebase`, {
        cache: "no-store",
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const firebaseConfig = await res.json();
      const missingKeys = getMissingKeys(firebaseConfig);
      if (missingKeys.length) {
        throw new Error(
          `Missing Firebase config keys: ${missingKeys.join(", ")}`,
        );
      }

      return firebaseConfig;
    } catch (err) {
      failures.push(`${apiBase}: ${err.message}`);
    }
  }

  console.warn(
    `Failed to fetch Firebase config. Tried: ${failures.join(" | ")}. Using demo fallback config.`,
  );
  return {
    apiKey: "demo-key",
    authDomain: "demo.firebaseapp.com",
    projectId: "demo-project",
    storageBucket: "demo.appspot.com",
    messagingSenderId: "123456789",
    appId: "1:123456789:web:abcdef123456",
    measurementId: "G-DEMO",
  };
}

const firebaseConfig = await loadFirebaseConfig();
const app = initializeApp(firebaseConfig);
let analytics = null;
try {
  if (shouldEnableAnalytics(firebaseConfig)) {
    const { getAnalytics } =
      await import("https://www.gstatic.com/firebasejs/10.8.1/firebase-analytics.js");
    analytics = getAnalytics(app);
  }
} catch (_) {}
const auth = getAuth(app);
const firestoreDatabaseId = String(
  firebaseConfig.firestoreDatabaseId || "",
).trim();
const db =
  firestoreDatabaseId && firestoreDatabaseId !== "(default)"
    ? getFirestore(app, firestoreDatabaseId)
    : getFirestore(app);

export { app, analytics, auth, db, firestoreDatabaseId };
