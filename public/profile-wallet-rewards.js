function getApiBaseCandidates() {
  const bases = [];
  const push = (value) => {
    const normalized = String(value || "").replace(/\/+$/, "");
    if (normalized && !bases.includes(normalized)) bases.push(normalized);
  };

  push(window.__API_BASE__);
  if (window.location.protocol !== "file:") push("/api");

  const isLocal = ["localhost", "127.0.0.1"].includes(window.location.hostname);
  if (window.location.protocol === "file:" || isLocal) {
    push("http://localhost:3001/api");
    push("http://127.0.0.1:3001/api");
  }

  return bases;
}

function toast(message, type = "info", icon = "i") {
  if (typeof window.showToast === "function") {
    window.showToast(message, type, icon);
  }
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function shortAddress(value) {
  const address = String(value || "").trim();
  if (!address) return "Not created yet";
  if (address.length < 18) return address;
  return `${address.slice(0, 10)}...${address.slice(-8)}`;
}

function formatDate(value) {
  const numeric = Number(value);
  return numeric ? new Date(numeric).toLocaleString() : "Just now";
}

const state = {
  user: null,
  account: null,
  bound: false,
};

function els() {
  return {
    walletContent: document.getElementById("walletContent"),
    profWalletAddr: document.getElementById("profWalletAddr"),
    profWalletCopyBtn: document.getElementById("profWalletCopyBtn"),
    profWalletViewBtn: document.getElementById("profWalletViewBtn"),
    rewardsStatus: document.getElementById("profileRewardsStatus"),
    pointsBalance: document.getElementById("profilePointsBalance"),
    pointsPurchased: document.getElementById("profilePointsPurchased"),
    pointsSpent: document.getElementById("profilePointsSpent"),
    sharpAmountInput: document.getElementById("profileSharpAmountInput"),
    conversionHint: document.getElementById("profileConversionHint"),
    purchaseForm: document.getElementById("profilePurchaseForm"),
    purchaseBtn: document.getElementById("profilePurchaseBtn"),
    servicesGrid: document.getElementById("profileServicesGrid"),
    purchaseHistory: document.getElementById("profilePurchaseHistory"),
    serviceHistory: document.getElementById("profileServiceHistory"),
  };
}

function setStatus(text, mode = "") {
  const { rewardsStatus } = els();
  if (!rewardsStatus) return;
  rewardsStatus.textContent = text;
  rewardsStatus.className = `profile-rewards-status ${mode}`.trim();
}

async function apiRequest(path, options = {}) {
  if (!state.user) throw new Error("Sign in required.");

  const idToken = await state.user.getIdToken();
  let lastError = null;

  for (const base of getApiBaseCandidates()) {
    try {
      const response = await fetch(`${base}${path}`, {
        ...options,
        headers: {
          "Content-Type": "application/json",
          ...(options.headers || {}),
          Authorization: `Bearer ${idToken}`,
        },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(
          data.error || data.details || `HTTP ${response.status}`,
        );
      }
      return data;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error("Request failed.");
}

function renderList(target, items, mapper) {
  if (!target) return;
  target.innerHTML = items?.length
    ? items.map(mapper).join("")
    : '<div class="profile-history-item"><span>No activity yet.</span></div>';
}

function renderWalletCard(wallet) {
  const refs = els();
  if (!refs.walletContent) return;

  if (!wallet?.smartAccountAddress) {
    refs.walletContent.innerHTML = `
      <div class="wallet-loading">
        <div class="dot-pulse"><span></span><span></span><span></span></div>
        Wallet is provisioning...
      </div>`;
    if (refs.profWalletAddr) refs.profWalletAddr.value = "Not created yet";
    if (refs.profWalletCopyBtn) refs.profWalletCopyBtn.style.display = "none";
    if (refs.profWalletViewBtn) refs.profWalletViewBtn.style.display = "none";
    return;
  }

  const addr = wallet.smartAccountAddress;
  const explorerUrl = `https://polygonscan.com/address/${addr}`;
  const shortAddr = shortAddress(addr);

  if (refs.profWalletAddr) {
    refs.profWalletAddr.value = addr;
    refs.profWalletAddr.style.color = "#a78bfa";
  }
  if (refs.profWalletCopyBtn) refs.profWalletCopyBtn.style.display = "";
  if (refs.profWalletViewBtn) {
    refs.profWalletViewBtn.style.display = "";
    refs.profWalletViewBtn.href = explorerUrl;
  }

  refs.walletContent.innerHTML = `
    <div class="wallet-addr-row">
      <div class="wallet-addr" title="${escapeHtml(addr)}">${escapeHtml(shortAddr)}</div>
      <button class="wallet-copy-btn" type="button" data-copy-wallet="${escapeHtml(addr)}">Copy</button>
      <a href="${explorerUrl}" target="_blank" rel="noopener" class="wallet-copy-btn" style="text-decoration:none;">Open</a>
    </div>
    <div class="wallet-meta">
      <span>Chain: Polygon (${wallet.chainId || 137})</span>
      <span>Type: ${escapeHtml(wallet.type || "SmartAccount")}</span>
      <span>Standard: ${escapeHtml(wallet.standard || "ERC-4337")}</span>
    </div>`;
}

function renderServices() {
  const refs = els();
  if (!refs.servicesGrid) return;

  const catalog = state.account?.catalog || [];
  const balance = Number(state.account?.rewards?.pointsBalance || 0);

  refs.servicesGrid.innerHTML = catalog.length
    ? catalog
        .map((service) => {
          const cost = Number(service.pointsCost || 0);
          const canAfford = balance >= cost;
          return `
            <div class="profile-service-card">
              <strong>${escapeHtml(service.name)}</strong>
              <span>${cost} points per ${escapeHtml(service.unitLabel || "unit")}</span>
              <span>${escapeHtml(service.description || "")}</span>
              <button
                type="button"
                class="wallet-copy-btn"
                data-service-id="${escapeHtml(service.id)}"
                ${state.user ? "" : "disabled"}
                style="margin-top:12px; ${canAfford ? "" : "opacity:0.75;"}"
              >
                Pay with points
              </button>
            </div>`;
        })
        .join("")
    : '<div class="profile-history-item"><span>No services configured.</span></div>';
}

function renderAccount() {
  const refs = els();
  const rewards = state.account?.rewards || {};
  const config = state.account?.config || {};
  const wallet = state.account?.wallet || null;

  if (refs.pointsBalance) {
    refs.pointsBalance.textContent = Number(
      rewards.pointsBalance || 0,
    ).toLocaleString();
  }
  if (refs.pointsPurchased) {
    refs.pointsPurchased.textContent = Number(
      rewards.totalPointsPurchased || 0,
    ).toLocaleString();
  }
  if (refs.pointsSpent) {
    refs.pointsSpent.textContent = Number(
      rewards.totalPointsSpent || 0,
    ).toLocaleString();
  }

  renderWalletCard(wallet);

  const rate = Number(config.pointsPerToken || 0);
  const tokenSymbol = config.tokenSymbol || "TOKEN";
  const estimate = Math.max(
    0,
    Math.floor(Number(refs.sharpAmountInput?.value || 0) * rate),
  );
  if (refs.conversionHint) {
    refs.conversionHint.textContent = rate
      ? `Current rate: 1 ${tokenSymbol} = ${rate} points. This purchase estimates ${estimate} points.`
      : "Rewards payments are not configured yet.";
  }

  if (!wallet?.smartAccountAddress) {
    setStatus("Creating your Polygon smart wallet...", "warn");
  } else {
    setStatus(
      "Wallet provisioned. Buy reward points and spend them on services here.",
      "ready",
    );
  }

  renderServices();
  renderList(
    refs.purchaseHistory,
    state.account?.purchases,
    (item) => `
      <div class="profile-history-item">
        <strong>${Number(item.points || 0).toLocaleString()} points from ${escapeHtml(item.sharpAmountDisplay || item.sharpAmount || 0)} ${escapeHtml(item.tokenSymbol || tokenSymbol)}</strong>
        <span>${formatDate(item.createdAt)}</span>
        <span><a href="${escapeHtml(item.explorerUrl || `https://polygonscan.com/tx/${item.txHash || ""}`)}" target="_blank" rel="noopener">View transaction</a></span>
      </div>`,
  );
  renderList(
    refs.serviceHistory,
    state.account?.servicePayments,
    (item) => `
      <div class="profile-history-item">
        <strong>${escapeHtml(item.serviceName || item.serviceId)} - ${Number(item.totalPointsCost || 0).toLocaleString()} points</strong>
        <span>${formatDate(item.createdAt)}</span>
        <span>Quantity: ${Number(item.quantity || 1)}</span>
      </div>`,
  );
}

export async function loadProfileWalletRewards(user) {
  state.user = user || null;
  if (!state.user) return;

  setStatus("Loading wallet and rewards...");
  state.account = await apiRequest("/sharp/rewards/account?ensureWallet=1", {
    method: "GET",
  });
  renderAccount();
}

export function bindProfileWalletRewards() {
  if (state.bound) return;
  state.bound = true;

  const refs = els();

  refs.purchaseForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.user) return;

    if (refs.purchaseBtn) refs.purchaseBtn.disabled = true;
    try {
      const data = await apiRequest("/sharp/rewards/purchase", {
        method: "POST",
        body: JSON.stringify({
          sharpAmount: refs.sharpAmountInput?.value || "0",
        }),
      });
      toast(
        `Purchased ${Number(data.purchase?.points || 0).toLocaleString()} points.`,
        "success",
        "+",
      );
      await loadProfileWalletRewards(state.user);
    } catch (error) {
      toast(error.message, "error", "!");
      setStatus(error.message, "warn");
    } finally {
      if (refs.purchaseBtn) refs.purchaseBtn.disabled = false;
    }
  });

  refs.sharpAmountInput?.addEventListener("input", () => {
    if (state.account) renderAccount();
  });

  refs.servicesGrid?.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-service-id]");
    if (!button || !state.user) return;

    try {
      const data = await apiRequest("/sharp/rewards/pay-service", {
        method: "POST",
        body: JSON.stringify({
          serviceId: button.getAttribute("data-service-id"),
          quantity: 1,
        }),
      });
      toast(
        `Paid ${Number(data.payment?.totalPointsCost || 0).toLocaleString()} points for ${data.service?.name || "service"}.`,
        "success",
        "+",
      );
      await loadProfileWalletRewards(state.user);
    } catch (error) {
      toast(error.message, "error", "!");
      setStatus(error.message, "warn");
    }
  });

  document.addEventListener("click", (event) => {
    const button = event.target.closest("[data-copy-wallet]");
    if (!button) return;
    navigator.clipboard
      .writeText(button.getAttribute("data-copy-wallet") || "")
      .then(() => toast("Wallet address copied!", "success", "+"));
  });
}
