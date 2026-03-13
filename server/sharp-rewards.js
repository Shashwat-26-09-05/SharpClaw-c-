"use strict";

const { v4: uuidv4 } = require("uuid");
const {
  encodeFunctionData,
  formatUnits,
  isAddress,
  parseUnits,
} = require("viem");
const {
  buildLegacyOwnerSeed,
  createSmartWalletClientFromPrivateKey,
  derivePrivateKey,
  getPolygonPublicClient,
} = require("./alchemy-wallet");
const { decryptSecret, encryptSecret } = require("./channel-utils");

const DEFAULT_REWARD_PAYMENT_TOKEN_SYMBOL = "TESTSHARP";
const DEFAULT_REWARD_PAYMENT_TOKEN_DECIMALS = 18;
const DEFAULT_POINTS_PER_TOKEN = 100;
const DEFAULT_PURCHASE_COLLECTION = "sharpRewardPurchases";
const DEFAULT_SERVICE_PAYMENT_COLLECTION = "sharpRewardServicePayments";
const WALLET_SECRETS_COLLECTION = "userWalletSecrets";
const DEFAULT_SERVICE_CATALOG = [
  {
    id: "premium_model_pack",
    name: "Premium Model Pack",
    pointsCost: 250,
    description:
      "Unlock a premium-model credit pack for advanced bot responses.",
    unitLabel: "pack",
  },
  {
    id: "priority_support_session",
    name: "Priority Support Session",
    pointsCost: 400,
    description:
      "Reserve a priority support slot for deployment or integration issues.",
    unitLabel: "session",
  },
  {
    id: "channel_launch_credit",
    name: "Channel Launch Credit",
    pointsCost: 600,
    description:
      "Pay for one managed channel-launch service inside the SharpClaw stack.",
    unitLabel: "credit",
  },
];

const ERC20_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
];

function toSafeNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function asPlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

function parsePositiveDecimalString(value, fieldName) {
  const normalized = String(value || "").trim();
  if (!/^\d+(\.\d+)?$/.test(normalized)) {
    throw new Error(`${fieldName} must be a positive decimal amount.`);
  }
  if (Number(normalized) <= 0) {
    throw new Error(`${fieldName} must be greater than zero.`);
  }
  return normalized;
}

function readPositiveInteger(value, fieldName, fallback = 0) {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    if (fallback > 0) return fallback;
    throw new Error(`${fieldName} must be a positive integer.`);
  }
  return numeric;
}

function getSharpRewardsConfig() {
  const tokenSymbol = String(
    process.env.POLYGON_REWARD_TOKEN_SYMBOL ||
      DEFAULT_REWARD_PAYMENT_TOKEN_SYMBOL,
  )
    .trim()
    .toUpperCase();
  const tokenAddress = String(
    process.env.POLYGON_REWARD_TOKEN_CONTRACT_ADDRESS || "",
  )
    .trim()
    .toLowerCase();
  const treasuryAddress = String(
    process.env.POLYGON_REWARD_TREASURY_ADDRESS || "",
  )
    .trim()
    .toLowerCase();
  const tokenDecimals = toSafeNumber(
    process.env.POLYGON_REWARD_TOKEN_DECIMALS,
    DEFAULT_REWARD_PAYMENT_TOKEN_DECIMALS,
  );
  const pointsPerToken = readPositiveInteger(
    process.env.POLYGON_REWARD_POINTS_PER_TOKEN || DEFAULT_POINTS_PER_TOKEN,
    "POLYGON_REWARD_POINTS_PER_TOKEN",
    DEFAULT_POINTS_PER_TOKEN,
  );
  const purchaseCollection = String(
    process.env.SHARP_REWARD_PURCHASES_COLLECTION ||
      DEFAULT_PURCHASE_COLLECTION,
  ).trim();
  const servicePaymentCollection = String(
    process.env.SHARP_REWARD_SERVICE_PAYMENTS_COLLECTION ||
      DEFAULT_SERVICE_PAYMENT_COLLECTION,
  ).trim();

  return {
    tokenSymbol,
    tokenAddress,
    treasuryAddress,
    tokenDecimals,
    pointsPerToken,
    purchaseCollection,
    servicePaymentCollection,
  };
}

function getSharpRewardsServiceCatalog() {
  const raw = String(process.env.SHARP_SERVICE_CATALOG_JSON || "").trim();
  if (!raw) return DEFAULT_SERVICE_CATALOG;

  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.length) {
      return DEFAULT_SERVICE_CATALOG;
    }

    return parsed
      .map((entry) => ({
        id: String(entry?.id || "").trim(),
        name: String(entry?.name || "").trim(),
        pointsCost: readPositiveInteger(
          entry?.pointsCost,
          "service pointsCost",
        ),
        description: String(entry?.description || "").trim(),
        unitLabel: String(entry?.unitLabel || "unit").trim(),
      }))
      .filter((entry) => entry.id && entry.name);
  } catch {
    return DEFAULT_SERVICE_CATALOG;
  }
}

function normalizeSharpRewardsState(userData = {}) {
  const rewards = asPlainObject(userData.sharpRewards);

  return {
    pointsBalance: Math.max(0, Math.floor(toSafeNumber(rewards.pointsBalance))),
    totalPointsPurchased: Math.max(
      0,
      Math.floor(toSafeNumber(rewards.totalPointsPurchased)),
    ),
    totalPointsSpent: Math.max(
      0,
      Math.floor(toSafeNumber(rewards.totalPointsSpent)),
    ),
    totalSharpSpent: Math.max(0, toSafeNumber(rewards.totalSharpSpent)),
    lastPurchaseAt: toSafeNumber(rewards.lastPurchaseAt),
    lastSpendAt: toSafeNumber(rewards.lastSpendAt),
    updatedAt: toSafeNumber(rewards.updatedAt),
    walletAddress: String(rewards.walletAddress || "").trim(),
    lastPaymentTxHash: String(rewards.lastPaymentTxHash || "").trim(),
    lastServiceId: String(rewards.lastServiceId || "").trim(),
    serviceUsage: asPlainObject(rewards.serviceUsage),
  };
}

function validateSharpRewardsConfig(config) {
  if (!config.tokenAddress || !isAddress(config.tokenAddress)) {
    throw new Error(
      "Reward token contract address is not configured with a valid address.",
    );
  }
  if (!config.treasuryAddress || !isAddress(config.treasuryAddress)) {
    throw new Error(
      "Reward treasury address is not configured with a valid address.",
    );
  }
}

async function listRecentUserEntries(
  firestoreDb,
  collectionName,
  userId,
  limit = 10,
) {
  if (!firestoreDb) throw new Error("Database not available");

  const snapshot = await firestoreDb.collection(collectionName).get();
  const entries = [];

  snapshot.forEach((docSnap) => {
    const data = docSnap.data() || {};
    if (String(data.userId || "").trim() !== userId) return;
    entries.push({ id: docSnap.id, ...data });
  });

  return entries
    .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
    .slice(0, limit);
}

async function getStoredOwnerPrivateKey({
  firestoreDb,
  userId,
  email = "",
  wallet,
}) {
  const secretRef = firestoreDb
    .collection(WALLET_SECRETS_COLLECTION)
    .doc(userId);
  const secretSnap = await secretRef.get();
  const secretData = secretSnap.data() || {};
  const decrypted = decryptSecret(secretData.encryptedOwnerPrivateKey);
  if (decrypted) {
    return decrypted;
  }

  const fallbackPrivateKey = derivePrivateKey(
    buildLegacyOwnerSeed(userId, email),
  );
  console.warn(
    `[Sharp Rewards] Recovering legacy wallet key for user ${userId}. Persisting encrypted secret for future requests.`,
  );
  await secretRef.set(
    {
      encryptedOwnerPrivateKey: encryptSecret(fallbackPrivateKey),
      ownerAddress: wallet?.ownerAddress || secretData.ownerAddress || "",
      smartAccountAddress:
        wallet?.smartAccountAddress || secretData.smartAccountAddress || "",
      ownerKeySource: "legacy-derived",
      ownerKeyVersion: 1,
      updatedAt: Date.now(),
    },
    { merge: true },
  );
  return fallbackPrivateKey;
}

async function sendSponsoredSharpTokenTransfer({
  firestoreDb,
  userId,
  email = "",
  wallet,
  tokenAddress,
  treasuryAddress,
  amountBaseUnits,
}) {
  const ownerPrivateKey = await getStoredOwnerPrivateKey({
    firestoreDb,
    userId,
    email,
    wallet,
  });
  const { client } = await createSmartWalletClientFromPrivateKey(
    ownerPrivateKey,
    wallet.smartAccountAddress,
  );
  const userOperation = await client.sendUserOperation({
    uo: {
      target: tokenAddress,
      data: encodeFunctionData({
        abi: ERC20_ABI,
        functionName: "transfer",
        args: [treasuryAddress, amountBaseUnits],
      }),
      value: 0n,
    },
  });
  const txHash = await client.waitForUserOperationTransaction(userOperation);

  return {
    txHash,
    explorerUrl: `https://polygonscan.com/tx/${txHash}`,
  };
}

async function getSharpRewardsAccount({ firestoreDb, userId, wallet = null }) {
  if (!firestoreDb) throw new Error("Database not available");
  if (!userId) throw new Error("userId is required");

  const config = getSharpRewardsConfig();
  const catalog = getSharpRewardsServiceCatalog();
  const userSnap = await firestoreDb.collection("users").doc(userId).get();
  const userData = userSnap.data() || {};
  const rewards = normalizeSharpRewardsState(userData);
  const effectiveWallet = wallet || userData.wallet || null;

  const [purchases, servicePayments] = await Promise.all([
    listRecentUserEntries(firestoreDb, config.purchaseCollection, userId, 8),
    listRecentUserEntries(
      firestoreDb,
      config.servicePaymentCollection,
      userId,
      8,
    ),
  ]);

  return {
    rewards,
    wallet: effectiveWallet,
    catalog,
    purchases,
    servicePayments,
    config: {
      tokenSymbol: config.tokenSymbol,
      tokenAddress: config.tokenAddress,
      tokenDecimals: config.tokenDecimals,
      treasuryAddress: config.treasuryAddress,
      pointsPerToken: config.pointsPerToken,
    },
  };
}

async function purchaseSharpRewardPoints({
  firestoreDb,
  userId,
  email = "",
  wallet,
  sharpAmount,
  now = Date.now(),
}) {
  if (!firestoreDb) throw new Error("Database not available");
  if (!userId) throw new Error("userId is required");
  if (!wallet?.smartAccountAddress) {
    throw new Error("Wallet is required before buying rewards points.");
  }

  const config = getSharpRewardsConfig();
  validateSharpRewardsConfig(config);

  const normalizedAmount = parsePositiveDecimalString(
    sharpAmount,
    "sharpAmount",
  );
  const amountBaseUnits = parseUnits(normalizedAmount, config.tokenDecimals);
  const divisor = 10n ** BigInt(config.tokenDecimals);
  const points = Number(
    (amountBaseUnits * BigInt(config.pointsPerToken)) / divisor,
  );

  if (!points || points <= 0) {
    throw new Error("sharpAmount is too small to mint any rewards points.");
  }

  const publicClient = await getPolygonPublicClient();
  const onchainBalance = await publicClient.readContract({
    address: config.tokenAddress,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: [wallet.smartAccountAddress],
  });

  if (BigInt(onchainBalance) < amountBaseUnits) {
    const available = formatUnits(onchainBalance, config.tokenDecimals);
    throw new Error(
      `Insufficient ${config.tokenSymbol} balance. Wallet has ${available} ${config.tokenSymbol}.`,
    );
  }

  const transfer = await sendSponsoredSharpTokenTransfer({
    firestoreDb,
    userId,
    email,
    wallet,
    tokenAddress: config.tokenAddress,
    treasuryAddress: config.treasuryAddress,
    amountBaseUnits,
  });
  const txHash = transfer.txHash;

  const userRef = firestoreDb.collection("users").doc(userId);
  const purchaseId = uuidv4();
  const purchaseDoc = {
    id: purchaseId,
    userId,
    email: String(email || "").trim(),
    walletAddress: wallet.smartAccountAddress,
    tokenSymbol: config.tokenSymbol,
    tokenAddress: config.tokenAddress,
    tokenDecimals: config.tokenDecimals,
    treasuryAddress: config.treasuryAddress,
    sharpAmount: Number(normalizedAmount),
    sharpAmountDisplay: normalizedAmount,
    sharpAmountBaseUnits: amountBaseUnits.toString(),
    points,
    txHash,
    explorerUrl: transfer.explorerUrl,
    chain: "polygon",
    chainId: 137,
    createdAt: now,
  };

  const rewards = await firestoreDb.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    const userData = snap.data() || {};
    const current = normalizeSharpRewardsState(userData);
    const next = {
      ...current,
      pointsBalance: current.pointsBalance + points,
      totalPointsPurchased: current.totalPointsPurchased + points,
      totalSharpSpent:
        Math.round((current.totalSharpSpent + Number(normalizedAmount)) * 1e8) /
        1e8,
      walletAddress: wallet.smartAccountAddress,
      lastPaymentTxHash: txHash,
      lastPurchaseAt: now,
      updatedAt: now,
    };

    tx.set(
      userRef,
      {
        email: String(email || userData.email || "").trim(),
        sharpRewards: next,
      },
      { merge: true },
    );
    return next;
  });

  await firestoreDb
    .collection(config.purchaseCollection)
    .doc(purchaseId)
    .set(purchaseDoc, { merge: true });

  return {
    rewards,
    purchase: purchaseDoc,
  };
}

async function payForSharpService({
  firestoreDb,
  userId,
  email = "",
  serviceId,
  quantity = 1,
  now = Date.now(),
}) {
  if (!firestoreDb) throw new Error("Database not available");
  if (!userId) throw new Error("userId is required");

  const config = getSharpRewardsConfig();
  const catalog = getSharpRewardsServiceCatalog();
  const selectedService = catalog.find((entry) => entry.id === serviceId);
  if (!selectedService) {
    throw new Error("Unknown serviceId.");
  }

  const safeQuantity = readPositiveInteger(quantity, "quantity", 1);
  const totalPointsCost = selectedService.pointsCost * safeQuantity;
  const paymentId = uuidv4();
  const userRef = firestoreDb.collection("users").doc(userId);

  const rewards = await firestoreDb.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    const userData = snap.data() || {};
    const current = normalizeSharpRewardsState(userData);

    if (current.pointsBalance < totalPointsCost) {
      const err = new Error("Insufficient Sharp Rewards points.");
      err.code = "INSUFFICIENT_POINTS";
      err.statusCode = 402;
      throw err;
    }

    const usage = {
      ...current.serviceUsage,
      [selectedService.id]:
        Math.max(
          0,
          Math.floor(toSafeNumber(current.serviceUsage[selectedService.id])),
        ) + safeQuantity,
    };

    const next = {
      ...current,
      pointsBalance: current.pointsBalance - totalPointsCost,
      totalPointsSpent: current.totalPointsSpent + totalPointsCost,
      serviceUsage: usage,
      lastServiceId: selectedService.id,
      lastSpendAt: now,
      updatedAt: now,
    };

    tx.set(
      userRef,
      {
        email: String(email || userData.email || "").trim(),
        sharpRewards: next,
      },
      { merge: true },
    );

    return next;
  });

  const paymentDoc = {
    id: paymentId,
    userId,
    email: String(email || "").trim(),
    serviceId: selectedService.id,
    serviceName: selectedService.name,
    quantity: safeQuantity,
    pointsCostPerUnit: selectedService.pointsCost,
    totalPointsCost,
    createdAt: now,
  };

  await firestoreDb
    .collection(config.servicePaymentCollection)
    .doc(paymentId)
    .set(paymentDoc, { merge: true });

  return {
    rewards,
    payment: paymentDoc,
    service: selectedService,
  };
}

module.exports = {
  getSharpRewardsAccount,
  getSharpRewardsConfig,
  getSharpRewardsServiceCatalog,
  normalizeSharpRewardsState,
  payForSharpService,
  purchaseSharpRewardPoints,
};
