import { auth, db } from "./firebase.js?v=20260309b";
import {
  collection,
  doc,
  getDocs,
  getDoc,
  setDoc,
  deleteDoc,
  query,
  where,
} from "https://www.gstatic.com/firebasejs/10.8.1/firebase-firestore.js";
import {
  onAuthStateChanged,
  signOut,
} from "https://www.gstatic.com/firebasejs/10.8.1/firebase-auth.js";
import { MARKETPLACE_TEMPLATES } from "./bots_data.js";
import {
  STRICT_BOT_SCOPE_POLICY_VERSION,
  buildDefaultBotSystemPrompt,
  normalizeBotSystemPrompt,
} from "./bot-policy.js";

function isFirestorePermissionError(err) {
  if (!err) return false;
  const code = String(err.code || "").toLowerCase();
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "permission-denied" ||
    msg.includes("missing or insufficient permissions")
  );
}

function normalizeBotModelLabel(raw) {
  const model = String(raw || "").trim();
  const norm = model.toLowerCase().replace(/\s+/g, " ");

  if (!norm) return "Llama 3";
  if (
    norm.includes("gemini 1.5") ||
    norm.includes("gemini-1.5") ||
    norm.includes("gemini 1.5 pro") ||
    norm.includes("gemini 1.5 flash") ||
    norm.includes("gemini-pro")
  ) {
    return "Gemini 2.0";
  }
  if (norm.includes("gemini 2.5") || norm.includes("gemini-2.5")) {
    return "Gemini 2.5";
  }
  if (norm.includes("gemini 2.0") || norm.includes("gemini-2.0")) {
    return "Gemini 2.0";
  }
  if (norm.includes("gpt-4o") || norm.includes("gpt 4o")) return "GPT-4o";
  if (norm.includes("claude")) return "Claude 3.5";
  if (norm.includes("llama") || norm.includes("mixtral")) return "Llama 3";
  if (
    norm.includes("huggingface") ||
    norm.startsWith("hf") ||
    model.includes("/")
  ) {
    return "HuggingFace";
  }

  return model;
}

// ─── Bot Store (Firestore) ───────────────────────────────────
const BotStore = {
  lastGetError: null,

  normalizeBotRecord(bot = {}) {
    const name =
      String(bot.name || "")
        .trim()
        .slice(0, 80) || "My Bot";
    const cat =
      String(bot.cat || "support")
        .trim()
        .slice(0, 40) || "support";
    const desc = String(bot.desc || "")
      .trim()
      .slice(0, 300);
    const kbFiles = Array.isArray(bot.kbFiles)
      ? bot.kbFiles.map((item) => String(item || "").trim()).filter(Boolean)
      : [];
    const kbUrls = Array.isArray(bot.kbUrls)
      ? bot.kbUrls.map((item) => String(item || "").trim()).filter(Boolean)
      : [];
    const kbQA = Array.isArray(bot.kbQA)
      ? bot.kbQA
          .filter((item) => item && typeof item === "object")
          .map((item) => ({
            q: String(item.q || "").trim(),
            a: String(item.a || "").trim(),
          }))
          .filter((item) => item.q && item.a)
      : [];

    return {
      ...bot,
      name,
      cat,
      desc,
      kbFiles,
      kbUrls,
      kbQA,
      model: normalizeBotModelLabel(bot.model),
      systemPrompt: normalizeBotSystemPrompt(
        String(bot.systemPrompt || "").trim(),
        {
          name,
          category: cat,
          description: desc,
          templateName: String(bot.templateName || "").trim(),
        },
      ),
      scopePolicyVersion: STRICT_BOT_SCOPE_POLICY_VERSION,
    };
  },

  repairBotPrompt(bot = {}) {
    const normalized = this.normalizeBotRecord(bot);
    const needsRepair =
      normalized.systemPrompt !== String(bot.systemPrompt || "").trim() ||
      Number(bot.scopePolicyVersion || 0) < STRICT_BOT_SCOPE_POLICY_VERSION;

    if (needsRepair && auth.currentUser && String(normalized.id || "").trim()) {
      setDoc(
        doc(db, "bots", normalized.id),
        {
          systemPrompt: normalized.systemPrompt,
          scopePolicyVersion: STRICT_BOT_SCOPE_POLICY_VERSION,
          templateId: normalized.templateId || "",
          templateName: normalized.templateName || "",
        },
        { merge: true },
      ).catch((err) => {
        console.warn("[BotStore] Failed to repair bot prompt:", err);
      });
    }

    return normalized;
  },

  async getAll() {
    if (!auth.currentUser) return [];
    try {
      const q = query(
        collection(db, "bots"),
        where("userId", "==", auth.currentUser.uid),
      );
      const snapshot = await getDocs(q);
      return snapshot.docs
        .map((d) => this.repairBotPrompt({ ...d.data(), id: d.id }))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    } catch (e) {
      console.error("[BotStore] getAll failed:", e);
      return [];
    }
  },

  async get(id) {
    const safeId = String(id || "").trim();
    this.lastGetError = null;
    if (!safeId) {
      this.lastGetError = { code: "invalid-id", message: "Missing bot id" };
      return null;
    }

    try {
      const docRef = doc(db, "bots", safeId);
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        return this.repairBotPrompt({ ...snap.data(), id: snap.id });
      }

      // Fallback for legacy/misaligned data paths: scan the signed-in user's bots.
      if (!auth.currentUser) return null;
      const byOwnerQuery = query(
        collection(db, "bots"),
        where("userId", "==", auth.currentUser.uid),
      );
      const byOwnerSnapshot = await getDocs(byOwnerQuery);
      const ownerDoc = byOwnerSnapshot.docs.find(
        (d) => d.id === safeId || String(d.data()?.id || "").trim() === safeId,
      );
      if (ownerDoc) {
        return this.repairBotPrompt({ ...ownerDoc.data(), id: ownerDoc.id });
      }
      this.lastGetError = {
        code: "not-found",
        message: "No bot found for this id",
      };
      return null;
    } catch (e) {
      console.error("[BotStore] get failed:", e);
      this.lastGetError = {
        code: String(e?.code || "read-failed"),
        message: String(e?.message || "Failed to read bot"),
      };
      return null;
    }
  },

  async save(bot) {
    if (!auth.currentUser) throw new Error("Not authenticated");
    const id = bot.id || crypto.randomUUID();
    const docRef = doc(db, "bots", id);
    const normalized = this.normalizeBotRecord({ ...bot, id });
    const name = normalized.name;
    const cat = normalized.cat;

    // Ensure required fields
    const data = {
      ...bot,
      ...normalized,
      id,
      name,
      cat,
      desc: normalized.desc,
      model: normalized.model,
      systemPrompt: (
        normalized.systemPrompt ||
        buildDefaultBotSystemPrompt({ name, category: cat })
      ).slice(0, 4000),
      scopePolicyVersion: STRICT_BOT_SCOPE_POLICY_VERSION,
      responseLen: ["short", "medium", "long"].includes(bot.responseLen)
        ? bot.responseLen
        : "medium",
      creativity: Math.min(100, Math.max(0, parseInt(bot.creativity) || 50)),
      userId: auth.currentUser.uid,
      updatedAt: Date.now(),
      createdAt: bot.createdAt || Date.now(),
      messageCount: bot.messageCount || 0,
      active: bot.active !== undefined ? bot.active : true,
      channels: bot.channels || {},
    };

    await setDoc(docRef, data, { merge: true });
    return data;
  },

  async delete(id) {
    if (!auth.currentUser) return;
    await deleteDoc(doc(db, "bots", id));
  },

  async stats() {
    const bots = await this.getAll();
    const channels = bots.reduce(
      (n, b) =>
        n +
        Object.keys(b.channels || {}).filter((c) => b.channels[c]?.connected)
          .length,
      0,
    );
    const msgs = bots.reduce((n, b) => n + (b.messageCount || 0), 0);
    return { bots: bots.length, channels, messages: msgs };
  },
};

// ─── Firebase Reliability Test Suite ──────────────────────────
const SharpDBTest = {
  async runAll() {
    console.log("🚀 Starting SharpClaw Database Integration Tests...");
    try {
      if (!auth.currentUser)
        throw new Error("Not authenticated. Please log in first.");

      // 1. User Sync Test
      console.log("⏳ Testing UserStore.sync...");
      const profile = await UserStore.sync(auth.currentUser);
      if (!profile.uid) throw new Error("User sync failed");
      console.log("✅ UserStore: PASS");

      // 2. Bot Persistence Test
      console.log("⏳ Testing BotStore.save...");
      const testBot = await BotStore.save({
        name: "🔥 Test Bot " + Date.now(),
        emoji: "🤖",
        systemPrompt: "Test connectivity",
        isTest: true,
      });
      console.log("✅ BotStore Save: PASS");

      // 3. Bot Retrieval Test
      console.log("⏳ Testing BotStore.getAll...");
      const all = await BotStore.getAll();
      if (!all.find((b) => b.id === testBot.id))
        throw new Error("Bot retrieval failed");
      console.log("✅ BotStore Retrieval: PASS");

      // 4. Cleanup
      console.log("⏳ Cleaning up...");
      await BotStore.delete(testBot.id);
      console.log("✅ Cleanup: PASS");

      console.log("🎉 ALL DATABASE TESTS PASSED! SharpClaw DB is sync-ready.");
      return true;
    } catch (e) {
      console.error("❌ DATABASE TEST FAILED:", e.message);
      return false;
    }
  },
};

// ─── User Store (Firestore) ──────────────────────────────────
const UserStore = {
  async sync(user) {
    if (!user) return null;
    const userRef = doc(db, "users", user.uid);
    const userData = {
      uid: user.uid,
      email: user.email || "",
      name:
        user.displayName ||
        (user.email ? user.email.split("@")[0] : user.phoneNumber || "User"),
      photoURL: user.photoURL || "",
      lastLogin: Date.now(),
      updatedAt: Date.now(),
      createdAt: Date.now(),
      credits: 100,
      plan: "free",
      bio: "",
    };

    try {
      const snap = await getDoc(userRef);

      if (!snap.exists()) {
        // New user defaults
        await setDoc(userRef, userData);
        return userData;
      }

      // Update existing
      await setDoc(
        userRef,
        {
          lastLogin: userData.lastLogin,
          updatedAt: userData.updatedAt,
        },
        { merge: true },
      );
      return { ...snap.data(), ...userData };
    } catch (e) {
      if (isFirestorePermissionError(e)) {
        console.warn(
          "[UserStore] Firestore permission denied. Using auth profile fallback.",
        );
        return userData;
      }
      throw e;
    }
  },

  async get(uid) {
    const snap = await getDoc(doc(db, "users", uid));
    return snap.exists() ? snap.data() : null;
  },
};

// ─── Marketplace Templates ───────────────────────────────────
// MARKETPLACE_TEMPLATES now imported from bots_data.js

function getActivePage() {
  const p = window.location.pathname.split("/").pop() || "index.html";
  return p;
}

function renderNav() {
  const active = getActivePage();
  const user = auth.currentUser;

  const links = [
    { href: "index.html", label: "Home" },
    { href: "dashboard.html", label: "Dashboard" },
    { href: "pricing.html", label: "Pricing" },
    { href: "marketplace.html", label: "Marketplace" },
    { href: "sharp-token.html", label: "$Sharp", isPill: true },
  ];

  const navLinksHtml = links
    .map((l) => {
      const isActive =
        active === l.href ||
        (l.href === "dashboard.html" &&
          (active === "" ||
            active === "platform.html" ||
            active === "builder.html" ||
            active === "channels.html"));
      if (l.isPill) {
        return `<a href="${l.href}" class="nav-pill${isActive ? " active" : ""}"><span class="nav-dot"></span>${l.label}</a>`;
      }
      return `<a href="${l.href}" class="nav-link${isActive ? " active" : ""}">${l.label}</a>`;
    })
    .join("");

  let navActionsHtml = "";
  if (user) {
    const name = user.displayName || user.email.split("@")[0];
    const initials = name
      .split(" ")
      .map((w) => w[0])
      .join("")
      .slice(0, 2)
      .toUpperCase();
    navActionsHtml = `
            <div class="nav-actions-group">
                <div class="nav-user-profile" id="navUserProfile">
                    <div class="nav-user-chip" onclick="toggleProfileDropdown()">
                        <div class="nav-user-avatar">${initials}</div>
                        <span class="nav-user-name">${name.split(" ")[0]}</span>
                        <svg class="nav-user-chevron" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round">
                            <polyline points="6 9 12 15 18 9"></polyline>
                        </svg>
                    </div>
                    <div class="nav-profile-dropdown" id="navProfileDropdown">
                        <div class="dropdown-header">
                            <div class="dropdown-user-info">
                                <div class="dropdown-user-name">${name}</div>
                                <div class="dropdown-user-email">${user.email}</div>
                            </div>
                        </div>
                        <div class="dropdown-divider"></div>
                        <a href="dashboard.html?tab=profile" class="dropdown-item">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
                            Profile Settings
                        </a>
                        <a href="inbox-overview.html" class="dropdown-item">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M4 6h16v12H4z"/><path d="M4 10h16"/><path d="M9 14h6"/></svg>
                            Inbox
                        </a>
                        <a href="dashboard.html" class="dropdown-item">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="21" x2="9" y2="9"/></svg>
                            My Bots
                        </a>
                        <div class="dropdown-divider"></div>
                        <button class="dropdown-item logout" onclick="handleLogout()">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
                            Logout
                        </button>
                    </div>
                </div>
                <a href="builder.html" class="nav-btn nav-btn-primary nav-hide-mobile">Start Building →</a>
            </div>
        `;
  } else {
    navActionsHtml = `
            <a href="login.html" class="nav-btn nav-btn-ghost">Login</a>
            <a href="builder.html" class="nav-btn nav-btn-primary">Start Building →</a>
        `;
  }

  return `
    <nav class="platform-nav" id="platNav">
      <div class="nav-brand">
        <a href="index.html" class="nav-logo-link">
          <img class="nav-logo-icon" src="logo.png" alt="SharpClaw Logo" style="background: none; box-shadow: none;">
          <span class="nav-logo-text">SharpClaw<span class="nav-logo-accent"></span></span>
        </a>
      </div>
      <div class="nav-links" id="navLinks">
        ${navLinksHtml}
      </div>
      <div class="nav-actions">
        ${navActionsHtml}
        <button class="nav-hamburger" onclick="toggleMobileNav()" id="hamburger">
          <span></span><span></span><span></span>
        </button>
      </div>
    </nav>`;
}

function injectNav() {
  const el = document.getElementById("platformNav");
  if (!el) return;

  el.innerHTML = renderNav();

  // Premium scroll effect
  window.addEventListener("scroll", () => {
    const nav = document.getElementById("platNav");
    if (!nav) return;
    if (window.scrollY > 20) {
      nav.style.background = "rgba(1, 1, 3, 0.98)";
      nav.style.height = "64px";
      nav.style.borderBottomColor = "rgba(250, 204, 21, 0.25)";
    } else {
      nav.style.background = "rgba(1, 1, 3, 0.94)";
      nav.style.height = "72px";
      nav.style.borderBottomColor = "rgba(250, 204, 21, 0.12)";
    }
  });
}

function toggleMobileNav() {
  document.getElementById("navLinks")?.classList.toggle("open");
}

function toggleProfileDropdown() {
  const dd = document.getElementById("navProfileDropdown");
  const chip = document.querySelector(".nav-user-chip");
  if (dd) {
    const isOpen = dd.classList.toggle("open");
    chip?.classList.toggle("active", isOpen);
  }
}

async function handleLogout() {
  try {
    if (window.localStorage) {
      localStorage.removeItem("sharp_admin_token");
      localStorage.removeItem("sharp_admin_expires_at");
    }
    await signOut(auth);
    window.location.href = "login.html";
  } catch (e) {
    showToast("Logout failed", "error", "❌");
  }
}

// ─── Toast (shared) ──────────────────────────────────────────
function resolveToastIcon(icon, type = "info") {
  const raw = String(icon || "").trim();
  if (/^[A-Za-z0-9!?+*-]{1,8}$/.test(raw)) return raw;
  if (type === "success") return "OK";
  if (type === "error") return "!";
  return "i";
}

function showToast(msg, type = "info", icon = "ℹ️") {
  let container = document.getElementById("toastContainer");
  if (!container) {
    container = document.createElement("div");
    container.id = "toastContainer";
    container.className = "toast-container";
    document.body.appendChild(container);
  }
  const toast = document.createElement("div");
  toast.className = `toast ${type}`;
  toast.innerHTML = `<span class="toast-icon">${resolveToastIcon(icon, type)}</span><span class="toast-msg">${String(msg || "").trim()}</span>`;
  container.appendChild(toast);
  setTimeout(() => toast.classList.add("show"), 10);
  setTimeout(() => {
    toast.classList.remove("show");
    setTimeout(() => toast.remove(), 400);
  }, 4000);
}

function copyToClipboard(text, msg = "Copied!") {
  navigator.clipboard
    .writeText(text)
    .then(() => showToast(msg, "success", "📋"));
}

function relativeTime(date) {
  if (!date) return "...";
  const now = Date.now();
  const diff = now - new Date(date).getTime();
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return "Just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return new Date(date).toLocaleDateString();
}

function getChannelMeta(id) {
  const metas = {
    web: { name: "Web Widget", icon: "🌐", color: "#6366f1" },
    whatsapp: { name: "WhatsApp", icon: "💬", color: "#25d366" },
    telegram: { name: "Telegram", icon: "✈️", color: "#0088cc" },
    discord: { name: "Discord", icon: "👾", color: "#5865f2" },
  };
  return metas[id] || { name: id, icon: "🔌", color: "#94a3b8" };
}

// Global Exports
window.BotStore = BotStore;
window.MARKETPLACE_TEMPLATES = MARKETPLACE_TEMPLATES;
window.renderNav = renderNav;
window.injectNav = injectNav;
window.toggleMobileNav = toggleMobileNav;
window.toggleProfileDropdown = toggleProfileDropdown;
window.handleLogout = handleLogout;
window.showToast = showToast;
window.copyToClipboard = copyToClipboard;
window.relativeTime = relativeTime;
window.getChannelMeta = getChannelMeta;
window.UserStore = UserStore;

// Init
injectNav();

onAuthStateChanged(auth, async (user) => {
  if (user) {
    try {
      await UserStore.sync(user);
    } catch (e) {
      console.error("[AuthState] User sync failed:", e);
    }
  }
  injectNav();
});

// Close dropdown on click outside
document.addEventListener("click", (e) => {
  const dd = document.getElementById("navProfileDropdown");
  const chip = document.querySelector(".nav-user-chip");
  if (dd && dd.classList.contains("open")) {
    if (!dd.contains(e.target) && !chip?.contains(e.target)) {
      dd.classList.remove("open");
      chip?.classList.remove("active");
    }
  }
});
