require("dotenv").config({ path: ".env.local" });
const admin = require("firebase-admin");
const { createSmartWallet } = require("../server/alchemy-wallet");

// Initialize Firebase Admin
let db;
try {
  let serviceAccount;
  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    serviceAccount = JSON.parse(
      Buffer.from(process.env.GOOGLE_SERVICE_ACCOUNT_JSON, "base64").toString(
        "utf8",
      ),
    );
  } else if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
    serviceAccount = require(process.env.FIREBASE_SERVICE_ACCOUNT_PATH);
  }

  const initOptions = {};
  if (serviceAccount) {
    initOptions.credential = admin.credential.cert(serviceAccount);
    initOptions.projectId =
      serviceAccount.project_id || process.env.FIREBASE_PROJECT_ID || "";
  } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    initOptions.credential = admin.credential.applicationDefault();
    initOptions.projectId = process.env.FIREBASE_PROJECT_ID || "";
  } else {
    console.error(
      "No Firebase service account credentials found in environment variables.",
    );
    process.exit(1);
  }

  admin.initializeApp(initOptions);
  db = admin.firestore();
  console.log("Firebase Admin initialized successfully.");
} catch (error) {
  console.error("Failed to initialize Firebase Admin:", error.message);
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runBackfill() {
  console.log("Starting wallet backfill for existing users...");

  try {
    const usersSnapshot = await db.collection("users").get();

    if (usersSnapshot.empty) {
      console.log("No users found in Firestore.");
      return;
    }

    console.log(
      `Found ${usersSnapshot.size} total users. Checking for missing wallets...`,
    );
    let createdCount = 0;
    let skippedCount = 0;
    let errorCount = 0;

    for (const doc of usersSnapshot.docs) {
      const userData = doc.data();
      const userId = doc.id;
      const userEmail = userData.email || "";

      if (userData.wallet && userData.wallet.smartAccountAddress) {
        skippedCount++;
        continue;
      }

      console.log(`\nUser ${userId} (${userEmail}) has no wallet. Creating...`);

      try {
        const walletInfo = await createSmartWallet(userId, userEmail);

        await db
          .collection("users")
          .doc(userId)
          .set(
            {
              email: userEmail,
              wallet: {
                smartAccountAddress: walletInfo.smartAccountAddress,
                ownerAddress: walletInfo.ownerAddress,
                chain: walletInfo.chain,
                chainId: walletInfo.chainId,
                type: walletInfo.type,
                standard: walletInfo.standard,
                createdAt: Date.now(),
              },
            },
            { merge: true },
          );

        console.log(
          `✅ Success: Created wallet ${walletInfo.smartAccountAddress} for ${userId}`,
        );
        createdCount++;

        // Add a small delay to prevent rate-limiting from Alchemy
        await sleep(500);
      } catch (err) {
        console.error(`❌ Error creating wallet for ${userId}:`, err.message);
        errorCount++;
      }
    }

    console.log("\n==================================");
    console.log(" BACKFILL COMPLETE ");
    console.log("==================================");
    console.log(`Total users checked : ${usersSnapshot.size}`);
    console.log(`Wallets created     : ${createdCount}`);
    console.log(`Users skipped       : ${skippedCount}`);
    console.log(`Errors              : ${errorCount}`);
  } catch (error) {
    console.error("Failed to query users:", error);
  }
}

runBackfill();
