# SharpClaw - Build AI Bots, Deploy Everywhere

SharpClaw is a full-stack bot platform with:

- Multi-model AI routing (OpenAI, Anthropic, Google Gemini, Groq)
- Bot builder and bot management APIs
- Channel connection flows (WhatsApp, Telegram, Discord, Slack)
- Auth APIs and frontend Firebase integration

## What This Project Is

SharpClaw is a web app + API backend for creating and running AI-powered bots.
It gives you:

- A frontend interface to build and manage bots
- A Node.js backend that routes prompts to multiple AI providers
- Session-based chat APIs (including streaming responses)
- Channel connection endpoints for messaging platforms
- User authentication and profile APIs
- Firebase-backed frontend auth/database integration

In short, this project is an AI bot platform that combines bot configuration, model routing, channel deployment, and user/account management in one codebase.

## How It Works

1. Frontend pages call backend REST APIs under `/api/*`.
2. Backend loads environment variables from root `.env` (and optional root `.env.local`).
3. Chat requests resolve to an available provider/model.
4. Responses are returned either as JSON or streamed events (SSE).
5. Bot/channel/auth data is managed through dedicated API routes.

## Core Backend Features

- `GET /api/health`: service health and provider readiness
- `POST /api/chat`: streaming chat endpoint
- `POST /api/image`: image generation with provider fallback
- `POST /api/wallet/verify`: Solana signature verification
- `POST /api/wallet/create`: create authenticated user's Polygon smart wallet
- `GET /api/wallet/:userId`: fetch authenticated user's wallet from Firestore
- `/api/bots*`: bot CRUD and channel connect endpoints
- `POST /api/bots/:id/channels/social-relay`: relay incoming Telegram post text/image to Telegram and WhatsApp groups
- `POST /api/bots/:id/channels/crypto-balance-reporter`: send BitMart/Coinstore balances daily to Telegram
- `POST /api/bots/:id/channels/webchat`: enable embeddable web widget
- `POST /api/bots/:id/webchat/message`: website widget runtime chat endpoint
- `/api/auth*`: register/login/logout/profile endpoints
- `/api/admin*`: admin login/session, password management, and analytics report APIs
- `/api/usage*`: legacy usage endpoints (admin-auth required)
- `/api/config/firebase`: serves Firebase web config from env vars

## Quick Start

1. Clone:

```bash
git clone https://github.com/SharpEconomy/SharpClaw.git
cd SharpClaw
```

1. Install dependencies:

```bash
npm install
```

1. Create root env file:

```bash
copy .env.example .env
```

1. Fill root `.env` (guide below), then start:

```bash
npm start
```

---

## Environment Variables (Step-by-Step)

All values below go into root `.env`.

### OPENAI_API_KEY

1. Open <https://platform.openai.com/>
2. Sign in and go to **API keys**.
3. Click **Create new secret key**.
4. Copy the key and set:

```env
OPENAI_API_KEY=sk-...
```

### ANTHROPIC_API_KEY

1. Open <https://console.anthropic.com/>
2. Go to **API Keys**.
3. Create a key.
4. Copy the key and set:

```env
ANTHROPIC_API_KEY=sk-ant-...
```

### GOOGLE_API_KEY (Gemini)

1. Open <https://aistudio.google.com/app/apikey>
2. Select your project (or create one).
3. Click **Create API key**.
4. Copy the key and set:

```env
GOOGLE_API_KEY=AIza...
```

### GROQ_API_KEY

1. Open <https://console.groq.com/keys>
2. Create a new key.
3. Copy the key and set:

```env
GROQ_API_KEY=gsk_...
```

### HUGGINGFACE_API_KEY

1. Open <https://huggingface.co/settings/tokens>
2. Sign in (or create an account).
3. Click **New token**.
4. Choose scope: For inference usage, select read access (or the minimum scope your workflow needs).

5. Create token, copy it, and set:

```env
HUGGINGFACE_API_KEY=hf_...
```

### Firebase Web Config Values

These values power frontend auth/db and are served from backend env.

1. Open <https://console.firebase.google.com/>
2. Create/select your Firebase project.
3. Click **Project settings** (gear icon).
4. Under **Your apps**, create/select a **Web app**.
5. Copy the Firebase config object values and map them:

- `apiKey` -> `FIREBASE_API_KEY`
- `authDomain` -> `FIREBASE_AUTH_DOMAIN`
- `projectId` -> `FIREBASE_PROJECT_ID`
- `storageBucket` -> `FIREBASE_STORAGE_BUCKET`
- `messagingSenderId` -> `FIREBASE_MESSAGING_SENDER_ID`
- `appId` -> `FIREBASE_APP_ID`
- `measurementId` -> `FIREBASE_MEASUREMENT_ID`

Example:

```env
FIREBASE_API_KEY=AIza...
FIREBASE_AUTH_DOMAIN=your-project.firebaseapp.com
FIREBASE_PROJECT_ID=your-project-id
FIREBASE_STORAGE_BUCKET=your-project.appspot.com
FIREBASE_MESSAGING_SENDER_ID=1234567890
FIREBASE_APP_ID=1:1234567890:web:abcdef123456
FIREBASE_MEASUREMENT_ID=G-XXXXXXXXXX
```

Optional named Firestore database:

```env
FIREBASE_FIRESTORE_DATABASE_ID=sharpclaw
```

Leave this unset to keep using the default Firestore database. This setting is for
Cloud Firestore only. It does not change `FIREBASE_DATABASE_URL`.

### Firestore Server Credentials (Required for `/api/usage*` from Firestore)

Usage APIs now fetch from Firestore on the backend. Configure one of these:

1. **Single JSON env var** (recommended):

```env
GOOGLE_SERVICE_ACCOUNT_JSON={"type":"service_account","project_id":"...","private_key":"-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n","client_email":"..."}
```

1. **Alternate single JSON env var** (backward compatible):

```env
FIREBASE_SERVICE_ACCOUNT_JSON={"type":"service_account","project_id":"...","private_key":"-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n","client_email":"..."}
```

1. **Split env vars** (fallback):

```env
FIREBASE_CLIENT_EMAIL=your-service-account@your-project.iam.gserviceaccount.com
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
FIREBASE_PROJECT_ID=your-project-id
```

1. **Google default credentials path** (optional fallback):

```env
GOOGLE_APPLICATION_CREDENTIALS=/absolute/path/to/service-account.json
FIREBASE_PROJECT_ID=your-project-id
```

Optional runtime flags:

```env
FIREBASE_FIRESTORE_DATABASE_ID=sharpclaw
FIRESTORE_USAGE_COLLECTION=usageUsers
ENABLE_USAGE_FIRESTORE=true
```

If these are missing, backend usage APIs fall back to local file cache.

### Enable Firebase Authentication (Required for signup/login)

1. Open <https://console.firebase.google.com/> and select your project.
2. Go to **Build -> Authentication**.
3. Click **Get started** (if this is your first time).
4. Open the **Sign-in method** tab.
5. Enable **Email/Password** and save.
6. Enable **Google** and save:

- Select a support email.
- Add project public-facing name if prompted.

1. Open **Authentication -> Settings -> Authorized domains**.
2. Add all domains you use:

- `localhost`
- your deployed frontend domain (for example `app.yourdomain.com`)

1. Restart your app server after env/config updates:

```bash
npm start
```

### Enable Cloud Firestore Database (Required for FAQs and app data)

1. Open <https://console.firebase.google.com/> and select your project.
2. Go to **Build -> Firestore Database**.
3. Click **Create database**.
4. Choose **Start in production mode** (recommended) or test mode for local setup.
5. Pick your region and create the database.
6. Ensure the API is enabled (required):

- Open <https://console.developers.google.com/apis/api/firestore.googleapis.com/overview>
- Confirm the correct project is selected.
- Click **Enable** if prompted.

1. Configure Firestore rules:

- In **Firestore Database -> Rules**, allow your intended access pattern.
- For local testing only, you can use a temporary permissive rule and tighten it before production.

1. Verify Firestore is reachable by loading your app page that seeds FAQs:

- `http://localhost:3001/sharp-token`

1. In Firestore Console, confirm collection `faqs` is created with documents like `sharp_faq_01`.

If you created a named Firestore database such as `sharpclaw`, set:

```env
FIREBASE_FIRESTORE_DATABASE_ID=sharpclaw
```

Then restart the server so both the frontend SDK and backend admin SDK connect to
that database instead of `(default)`.

### Firestore Security Rules (Copy/Paste for Deployment)

Use the same rules as [`firestore.rules`](./firestore.rules).  
In Firebase Console: **Firestore Database -> Rules** -> paste -> **Publish**.

```txt
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function isSignedIn() {
      return request.auth != null;
    }

    function isOwner(uid) {
      return isSignedIn() && request.auth.uid == uid;
    }

    // User profile docs
    match /users/{userId} {
      allow read: if isOwner(userId);
      allow create: if isOwner(userId);
      allow update: if isOwner(userId);
      allow delete: if false;
    }

    // Bot docs owned by a user
    match /bots/{botId} {
      allow create: if isSignedIn()
                    && request.resource.data.userId == request.auth.uid;
      allow read: if isSignedIn()
                  && resource.data.userId == request.auth.uid;
      allow update: if isSignedIn()
                    && resource.data.userId == request.auth.uid
                    && request.resource.data.userId == request.auth.uid;
      allow delete: if isSignedIn()
                    && resource.data.userId == request.auth.uid;
    }

    // Public FAQs (readable by all)
    match /faqs/{faqId} {
      allow read: if true;
      // Tighten this later to admin-only via custom claims/Cloud Functions.
      allow create, update, delete: if isSignedIn();
    }

    // Deny everything else by default
    match /{document=**} {
      allow read, write: if false;
    }
  }
}
```

Optional CLI deployment:

1. Install Firebase CLI and login:

```bash
npm i -g firebase-tools
firebase login
```

1. Select your Firebase project and deploy rules:

```bash
firebase use <your-project-id>
firebase deploy --only firestore:rules
```

### PORT

1. Choose your backend port (default `3001`).
2. Set:

```env
PORT=3001
```

If `3001` is occupied, set another free port (for example `3002`).

### Telegram Bot Tokens

SharpClaw uses Telegram long polling (`getUpdates`) for Telegram bots and the shared Telegram gateway flow.

Supported env names for the shared gateway token:

```env
TELEGRAM_CONNECTOR_BOT_TOKEN=123456:ABC...
```

or

```env
SHARP_TELEGRAM_BOT_TOKEN=123456:ABC...
```

or

```env
TELEGRAM_GATEWAY_BOT_TOKEN=123456:ABC...
```

Important constraint:

- A Telegram bot token can only be polled by one running environment at a time.
- Do not use the same Telegram bot token in both localhost and production.
- If production is already using a token, local development must use a different Telegram bot token.
- The same rule applies to bot tokens entered through the UI for direct Telegram bot connections.

If you reuse the same token across environments, Telegram will return:

```txt
409 Conflict: terminated by other getUpdates request
```

### ADMIN_PASSWORD (Optional)

Default admin login password is `admin123`. You can override it at boot:

```env
ADMIN_PASSWORD=your-initial-admin-password
```

Admin can later rotate password from the **Usage/Admin** page itself.

### FRONTEND_ORIGIN

Set the URL where your frontend is served from.

Examples:

```env
FRONTEND_ORIGIN=http://localhost:5500
```

or

```env
FRONTEND_ORIGIN=http://localhost:3001
```

### Google OAuth Setup (for Sign in with Google)

1. In Firebase Console, open **Authentication -> Sign-in method**.
2. Enable **Google** provider.
3. Set support email and save.
4. Open **Authentication -> Settings -> Authorized domains**.
5. Add your local and production frontend domains.
6. Ensure your app uses the same Firebase env values as above.

---

## Validate Your Setup

After filling env values:

1. Start server:

```bash
npm start
```

1. Check health:

- `http://localhost:3001/api/health`

1. Check firebase config endpoint:

- `http://localhost:3001/api/config/firebase`

If any Firebase env key is missing, `/api/config/firebase` returns `503` with missing key names.

## Wallet API Authentication

The wallet endpoints do not use cookie sessions. They require a Firebase ID token in the `Authorization` header.

- `POST /api/wallet/create` requires `Authorization: Bearer <firebase-id-token>`
- `GET /api/wallet/:userId` requires `Authorization: Bearer <firebase-id-token>`
- `GET /api/wallet/:userId` only allows a user to fetch their own wallet
- Opening `http://127.0.0.1:3001/api/wallet/<uid>` directly in the browser address bar will return `{"error":"Authentication required"}` because no bearer token is sent
- `POST /api/wallet/verify` is separate and does not use Firebase auth; it verifies a signed Solana message payload

Local dev note:

- Google Analytics requests such as `https://www.google-analytics.com/g/collect...` may be blocked by browser tracking protection, extensions, or privacy settings
- That block does not affect app auth, wallet creation, or bot APIs

---

## Admin Usage Analytics

`/usage.html` is now an admin-only analytics console.

### Access flow

1. Open `/usage.html`
2. Login with admin password (`admin123` by default unless overridden)
3. View filtered report with:

- Last 7 Days
- Last Week
- Last Month
- Custom Range

### Security model

- `/api/admin/login` creates admin session token
- `/api/admin/me`, `/api/admin/password`, `/api/admin/usage/report` require admin token
- `/api/usage/*` is blocked for non-admin callers
- Admin password can be changed in-app from `/usage.html`

---

## License

Use according to your repository license terms.
