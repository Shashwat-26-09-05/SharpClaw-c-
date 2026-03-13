/**
 * Alchemy Account Abstraction – Polygon Mainnet Smart Wallet Service
 *
 * Creates ERC-4337 Light Accounts (smart contract wallets) on Polygon mainnet
 * using Alchemy's Account Kit infrastructure and an optional Gas Manager
 * (Paymaster) policy so that wallet-deployment gas is sponsored.
 *
 * Each user gets a deterministic wallet address derived from a per-user signer
 * seed stored in Firestore.  The smart-contract wallet is NOT deployed on-chain
 * until the first UserOperation; the address is counterfactual and can receive
 * funds immediately.
 */

const crypto = require("crypto");

// ---------------------------------------------------------------------------
// Dynamic ESM imports (Account Kit is ESM-only)
// ---------------------------------------------------------------------------
let _alchemy = null;

async function loadAlchemy() {
  if (_alchemy) return _alchemy;

  const [infra, smartContracts, core, viem] = await Promise.all([
    import("@account-kit/infra"),
    import("@account-kit/smart-contracts"),
    import("@aa-sdk/core"),
    import("viem"),
  ]);

  _alchemy = { infra, smartContracts, core, viem };
  return _alchemy;
}

async function createSmartWalletClientFromPrivateKey(
  ownerPrivateKey,
  accountAddress = undefined,
) {
  if (!ownerPrivateKey) {
    throw new Error("ownerPrivateKey is required to create a wallet client.");
  }
  const { infra, smartContracts, core } = await loadAlchemy();
  const config = getConfig();
  const signer =
    core.LocalAccountSigner.privateKeyToAccountSigner(ownerPrivateKey);
  const chain = infra.polygon;
  const transport = infra.alchemy({ apiKey: config.apiKey });
  const clientOpts = {
    transport,
    chain,
    signer,
  };

  if (accountAddress) {
    clientOpts.accountAddress = accountAddress;
  }

  if (config.gasPolicyId) {
    clientOpts.policyId = config.gasPolicyId;
  }

  const client =
    await smartContracts.createLightAccountAlchemyClient(clientOpts);
  const smartAccountAddress = client.getAddress();
  const ownerAddress = await signer.getAddress();

  return {
    client,
    signer,
    smartAccountAddress,
    ownerAddress,
    chain: "polygon",
    chainId: 137,
    type: "LightAccount",
    standard: "ERC-4337",
  };
}

async function createSmartWalletClient(userId, email = "", accountAddress) {
  if (!userId) throw new Error("userId is required to create a wallet client.");

  const seed = buildLegacyOwnerSeed(userId, email);
  const ownerPrivateKey = derivePrivateKey(seed);
  return createSmartWalletClientFromPrivateKey(ownerPrivateKey, accountAddress);
}

async function getPolygonPublicClient() {
  const { infra, viem } = await loadAlchemy();
  const config = getConfig();

  return viem.createPublicClient({
    chain: infra.polygon,
    transport: infra.alchemy({ apiKey: config.apiKey }),
  });
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
function getConfig() {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) {
    throw new Error(
      "ALCHEMY_API_KEY is not set. Add it to .env.local to use wallet creation.",
    );
  }

  return {
    apiKey,
    // Alchemy Gas Manager policy ID – optional; when set the paymaster
    // sponsors the account-deployment gas.
    gasPolicyId: process.env.ALCHEMY_GAS_POLICY_ID || null,
    chain: "polygon", // Polygon Mainnet
  };
}

// ---------------------------------------------------------------------------
// Owner key helpers
// ---------------------------------------------------------------------------
const SECP256K1_ORDER = BigInt(
  "0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141",
);

function buildLegacyOwnerSeed(userId, email = "") {
  return `${userId}:${email}:sharp-polygon-v1`;
}

function generateOwnerPrivateKey() {
  while (true) {
    const candidate = crypto.randomBytes(32);
    const numeric = BigInt(`0x${candidate.toString("hex")}`);
    if (numeric > 0n && numeric < SECP256K1_ORDER) {
      return `0x${candidate.toString("hex")}`;
    }
  }
}

/**
 * Derive a 32-byte private key from a seed string using HKDF-SHA256.
 * Retained only for legacy wallet recovery when no encrypted owner key exists.
 */
function derivePrivateKey(seed) {
  // Use HKDF to produce a 32-byte key deterministically
  const ikm = Buffer.from(seed, "utf-8");
  const salt = Buffer.from("sharpclaw-polygon-wallet-v1", "utf-8");
  const info = Buffer.from("light-account-owner", "utf-8");

  // Node.js built-in HKDF (available since v15)
  const prk = crypto.createHmac("sha256", salt).update(ikm).digest();
  const t = crypto
    .createHmac("sha256", prk)
    .update(Buffer.concat([info, Buffer.from([1])]))
    .digest();

  return `0x${t.toString("hex")}`;
}

// ---------------------------------------------------------------------------
// Create / retrieve a smart wallet address for a user
// ---------------------------------------------------------------------------
/**
 * Creates a counterfactual Light Account (ERC-4337) on Polygon mainnet for
 * the given user.  Returns { smartAccountAddress, ownerAddress }.
 *
 * The wallet is deterministic: calling this again with the same userId will
 * always produce the same address.
 *
 * @param {string} userId   – Firebase UID (used as part of the seed)
 * @param {string} [email]  – Optional extra entropy for seed
 * @returns {Promise<{smartAccountAddress: string, ownerAddress: string}>}
 */
async function createSmartWallet(userId, email = "", options = {}) {
  if (!userId) throw new Error("userId is required to create a wallet.");
  const ownerPrivateKey = options.ownerPrivateKey || generateOwnerPrivateKey();
  const { smartAccountAddress, ownerAddress } =
    await createSmartWalletClientFromPrivateKey(ownerPrivateKey);

  console.log(
    `[Wallet] Created counterfactual smart wallet for user ${userId}:`,
  );
  console.log(`         Smart Account : ${smartAccountAddress}`);
  console.log(`         Owner EOA     : ${ownerAddress}`);
  console.log(`         Chain         : Polygon Mainnet`);

  return {
    smartAccountAddress,
    ownerAddress,
    ownerPrivateKey,
    ownerKeySource:
      String(options.ownerKeySource || "").trim() ||
      (options.ownerPrivateKey ? "provided" : "generated"),
    ownerKeyVersion: 2,
    chain: "polygon",
    chainId: 137,
    type: "LightAccount",
    standard: "ERC-4337",
  };
}

module.exports = {
  createSmartWallet,
  createSmartWalletClient,
  createSmartWalletClientFromPrivateKey,
  buildLegacyOwnerSeed,
  derivePrivateKey,
  generateOwnerPrivateKey,
  getPolygonPublicClient,
};
