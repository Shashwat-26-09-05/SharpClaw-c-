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
// Deterministic signer from a seed
// ---------------------------------------------------------------------------
/**
 * Derive a 32-byte private key from a seed string using HKDF-SHA256.
 * The seed is unique per-user; the resulting key is used as the EOA owner
 * of the smart-contract Light Account.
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
async function createSmartWallet(userId, email = "") {
  if (!userId) throw new Error("userId is required to create a wallet.");

  const { infra, smartContracts, core } = await loadAlchemy();
  const config = getConfig();

  // 1. Build deterministic signer
  const seed = `${userId}:${email}:sharp-polygon-v1`;
  const privateKey = derivePrivateKey(seed);

  const signer = core.LocalAccountSigner.privateKeyToAccountSigner(privateKey);

  // 2. Resolve chain object
  const chain = infra.polygon; // Polygon Mainnet chain definition

  // 3. Build transport
  const transport = infra.alchemy({ apiKey: config.apiKey });

  // 4. Create Light Account client
  const clientOpts = {
    transport,
    chain,
    signer,
  };

  // Attach Gas Manager (Paymaster) policy if available
  if (config.gasPolicyId) {
    clientOpts.policyId = config.gasPolicyId;
  }

  const client =
    await smartContracts.createLightAccountAlchemyClient(clientOpts);

  // 5. Read the counterfactual (deterministic) smart account address
  const smartAccountAddress = client.getAddress();

  // Also get the owner EOA address for reference
  const ownerAddress = await signer.getAddress();

  console.log(
    `[Wallet] Created counterfactual smart wallet for user ${userId}:`,
  );
  console.log(`         Smart Account : ${smartAccountAddress}`);
  console.log(`         Owner EOA     : ${ownerAddress}`);
  console.log(`         Chain         : Polygon Mainnet`);

  return {
    smartAccountAddress,
    ownerAddress,
    chain: "polygon",
    chainId: 137,
    type: "LightAccount",
    standard: "ERC-4337",
  };
}

module.exports = { createSmartWallet, derivePrivateKey };
