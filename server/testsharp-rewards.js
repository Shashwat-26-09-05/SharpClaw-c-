"use strict";

const DEFAULT_POLYGON_REWARD_TOKEN_SYMBOL = "TESTSHARP";
const DEFAULT_POLYGON_REWARD_TOKEN_AMOUNT = 10;
const DEFAULT_POLYGON_REWARD_CHAIN = "polygon";
const DEFAULT_POLYGON_REWARD_CHAIN_ID = 137;
const DEFAULT_POLYGON_REWARD_TOKEN_DECIMALS = 18;

function asPlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

function toSafeNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function sanitizeGrantKeyPart(value, fallback) {
  const cleaned = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

function getPolygonWalletRewardConfig() {
  const tokenSymbol = String(
    process.env.POLYGON_REWARD_TOKEN_SYMBOL ||
      DEFAULT_POLYGON_REWARD_TOKEN_SYMBOL,
  )
    .trim()
    .toUpperCase();
  const chain = String(
    process.env.POLYGON_REWARD_CHAIN || DEFAULT_POLYGON_REWARD_CHAIN,
  )
    .trim()
    .toLowerCase();
  const chainId = toSafeNumber(
    process.env.POLYGON_REWARD_CHAIN_ID,
    DEFAULT_POLYGON_REWARD_CHAIN_ID,
  );
  const amount = toSafeNumber(
    process.env.POLYGON_REWARD_TOKEN_AMOUNT,
    DEFAULT_POLYGON_REWARD_TOKEN_AMOUNT,
  );
  const decimals = toSafeNumber(
    process.env.POLYGON_REWARD_TOKEN_DECIMALS,
    DEFAULT_POLYGON_REWARD_TOKEN_DECIMALS,
  );
  const contractAddress = String(
    process.env.POLYGON_REWARD_TOKEN_CONTRACT_ADDRESS || "",
  ).trim();
  const defaultGrantKey = [
    sanitizeGrantKeyPart(chain, "polygon"),
    sanitizeGrantKeyPart(tokenSymbol, "token"),
    "wallet_signup_bonus_v1",
  ].join("_");
  const grantKey = String(
    process.env.POLYGON_REWARD_GRANT_KEY || defaultGrantKey,
  )
    .trim()
    .replace(/\s+/g, "_");

  return {
    tokenSymbol,
    amount,
    chain,
    chainId,
    decimals,
    contractAddress,
    grantKey,
  };
}

function isSupportedPolygonRewardWallet(wallet, config) {
  if (!wallet?.smartAccountAddress) return false;

  const walletChain = String(wallet.chain || "")
    .trim()
    .toLowerCase();
  const walletChainId = toSafeNumber(wallet.chainId, 0);

  if (!walletChain && !walletChainId) return true;
  return walletChain === config.chain || walletChainId === config.chainId;
}

function buildWalletBonusUpdate({
  userId,
  userData,
  email,
  wallet,
  now,
  config = getPolygonWalletRewardConfig(),
}) {
  const existingBalances = asPlainObject(userData.tokenBalances);
  const existingGrants = asPlainObject(userData.tokenGrants);
  const existingGrant = asPlainObject(existingGrants[config.grantKey]);
  const effectiveWallet = wallet || userData.wallet || null;
  const currentBalance = toSafeNumber(existingBalances[config.tokenSymbol]);

  if (!effectiveWallet?.smartAccountAddress) {
    return {
      update: null,
      result: {
        granted: false,
        alreadyGranted: false,
        token: config.tokenSymbol,
        amount: config.amount,
        balance: currentBalance,
        chain: config.chain,
        chainId: config.chainId,
        reason: "wallet_required",
      },
    };
  }

  if (!isSupportedPolygonRewardWallet(effectiveWallet, config)) {
    return {
      update: null,
      result: {
        granted: false,
        alreadyGranted: false,
        token: config.tokenSymbol,
        amount: config.amount,
        balance: currentBalance,
        chain: config.chain,
        chainId: config.chainId,
        reason: "unsupported_wallet_chain",
      },
    };
  }

  if (existingGrant.grantedAt) {
    return {
      update: null,
      result: {
        granted: false,
        alreadyGranted: true,
        token: config.tokenSymbol,
        amount: config.amount,
        balance: currentBalance,
        grantKey: config.grantKey,
        chain: config.chain,
        chainId: config.chainId,
        contractAddress: config.contractAddress,
        decimals: config.decimals,
        reason: "already_granted",
      },
    };
  }

  const nextBalance = currentBalance + config.amount;
  const effectiveEmail = String(email || userData.email || "").trim();
  const grantRecord = {
    token: config.tokenSymbol,
    amount: config.amount,
    reason: "wallet_signup_bonus",
    grantedAt: now,
    walletAddress: effectiveWallet.smartAccountAddress,
    chain: config.chain,
    chainId: config.chainId,
    decimals: config.decimals,
    userId,
  };

  if (config.contractAddress) {
    grantRecord.contractAddress = config.contractAddress;
  }

  if (effectiveEmail) {
    grantRecord.email = effectiveEmail;
  }

  return {
    update: {
      email: effectiveEmail,
      tokenBalances: {
        ...existingBalances,
        [config.tokenSymbol]: nextBalance,
      },
      tokenGrants: {
        ...existingGrants,
        [config.grantKey]: grantRecord,
      },
    },
    result: {
      granted: true,
      alreadyGranted: false,
      token: config.tokenSymbol,
      amount: config.amount,
      balance: nextBalance,
      grantKey: config.grantKey,
      chain: config.chain,
      chainId: config.chainId,
      contractAddress: config.contractAddress,
      decimals: config.decimals,
      reason: "wallet_signup_bonus",
    },
  };
}

async function ensurePolygonWalletTokenBonus({
  firestoreDb,
  userId,
  email = "",
  wallet = null,
  now = Date.now(),
  config = getPolygonWalletRewardConfig(),
}) {
  if (!firestoreDb) throw new Error("Database not available");
  if (!userId) throw new Error("userId is required");

  const userRef = firestoreDb.collection("users").doc(userId);

  const applyBonus = async (snapshotData, exists, tx) => {
    const userData = exists ? snapshotData || {} : {};
    const { update, result } = buildWalletBonusUpdate({
      userId,
      userData,
      email,
      wallet,
      now,
      config,
    });

    if (!update) return result;

    if (tx) {
      tx.set(userRef, update, { merge: true });
    } else {
      await userRef.set(update, { merge: true });
    }

    return result;
  };

  if (typeof firestoreDb.runTransaction === "function") {
    return firestoreDb.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      return applyBonus(snap.data(), snap.exists, tx);
    });
  }

  const snap = await userRef.get();
  return applyBonus(snap.data(), snap.exists);
}

async function backfillExistingPolygonWalletTokenBonus({
  firestoreDb,
  now = Date.now(),
  logger = console,
  config = getPolygonWalletRewardConfig(),
}) {
  if (!firestoreDb) throw new Error("Database not available");

  const snapshot = await firestoreDb.collection("users").get();
  const docs = [];
  snapshot.forEach((docSnap) => {
    docs.push({
      id: docSnap.id,
      data: docSnap.data() || {},
    });
  });

  const summary = {
    scanned: docs.length,
    eligible: 0,
    granted: 0,
    alreadyGranted: 0,
    skippedNoWallet: 0,
    failed: 0,
    token: config.tokenSymbol,
    chain: config.chain,
    chainId: config.chainId,
  };

  for (const entry of docs) {
    const userData = entry.data || {};
    if (!userData.wallet?.smartAccountAddress) {
      summary.skippedNoWallet += 1;
      continue;
    }

    summary.eligible += 1;

    try {
      const result = await ensurePolygonWalletTokenBonus({
        firestoreDb,
        userId: entry.id,
        email: userData.email || "",
        wallet: userData.wallet,
        now,
        config,
      });

      if (result.granted) summary.granted += 1;
      else summary.alreadyGranted += 1;
    } catch (error) {
      summary.failed += 1;
      logger.error(
        `[Polygon Reward] Failed to grant ${config.tokenSymbol} bonus for user ${entry.id}:`,
        error.message,
      );
    }
  }

  return summary;
}

function ensureTestsharpWalletBonus(options = {}) {
  return ensurePolygonWalletTokenBonus(options);
}

function backfillExistingWalletUsersWithTestsharp(options = {}) {
  return backfillExistingPolygonWalletTokenBonus(options);
}

module.exports = {
  DEFAULT_POLYGON_REWARD_TOKEN_SYMBOL,
  DEFAULT_POLYGON_REWARD_TOKEN_AMOUNT,
  DEFAULT_POLYGON_REWARD_CHAIN,
  DEFAULT_POLYGON_REWARD_CHAIN_ID,
  DEFAULT_POLYGON_REWARD_TOKEN_DECIMALS,
  getPolygonWalletRewardConfig,
  ensurePolygonWalletTokenBonus,
  backfillExistingPolygonWalletTokenBonus,
  ensureTestsharpWalletBonus,
  backfillExistingWalletUsersWithTestsharp,
};
