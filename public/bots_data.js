const categories = [
  "support",
  "sales",
  "developer",
  "education",
  "entertainment",
  "finance",
  "health",
];
const models = ["GPT-4o", "Claude 3.5", "Gemini 1.5", "Llama 3", "Gemini 2.0"];
let bots = [];
let idCount = 1;

const descriptors = {
  support: [
    "FAQ Assistant",
    "Tech Helper",
    "Refund Agent",
    "Onboarding Bot",
    "Ticket Router",
    "Billing Support",
    "IT Helpdesk",
    "Community Mod",
    "Feedback Collector",
    "Retention Specialist",
  ],
  sales: [
    "Lead Qualifier",
    "Demo Booker",
    "Outreach Bot",
    "Upsell Agent",
    "Price Negotiator",
    "Cold Emailer",
    "CRM Sync Bot",
    "Contract Drafter",
    "Product Recommender",
    "Discount Approver",
  ],
  developer: [
    "Code Reviewer",
    "Bug Squasher",
    "API Doc Generator",
    "Regex Helper",
    "Git Assistant",
    "DB Query Builder",
    "Architect Bot",
    "Refactor buddy",
    "Test Writer",
    "DevOps Monitor",
  ],
  education: [
    "Math Tutor",
    "Language Coach",
    "History Guide",
    "Science Explainer",
    "Vocab Builder",
    "Essay Grader",
    "Study Planner",
    "Physics Sim Bot",
    "Chemistry Helper",
    "Coding Instructor",
  ],
  entertainment: [
    "Story Weaver",
    "Joke Generator",
    "Trivia Master",
    "RPG Game Master",
    "Movie Recommender",
    "Poetry Writer",
    "Music Suggestor",
    "Meme Creator",
    "Character Chat",
    "Horror Storyteller",
  ],
  finance: [
    "Crypto Analyst",
    "Stock Tracker",
    "Budget Planner",
    "Tax Helper",
    "Expense Categorizer",
    "Investment Guide",
    "Portfolio Manager",
    "Savings Coach",
    "DeFi Explainer",
    "Forex Predictor",
  ],
  health: [
    "Diet Planner",
    "Workout Coach",
    "Mental Health Companion",
    "Symptom Checker",
    "Meditation Guide",
    "Sleep Tracker Auth",
    "Hydration Reminder",
    "Macro Calculator",
    "Stretching Coach",
    "Habit Builder",
  ],
};

const refUrls = {
  support: "https://intercom.com/blog/customer-service-guide/",
  sales: "https://blog.hubspot.com/sales/sales-techniques",
  developer: "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide",
  education: "https://www.khanacademy.org/",
  entertainment: "https://tvtropes.org/",
  finance: "https://www.investopedia.com/",
  health: "https://www.healthline.com/",
};

const emojis = {
  support: ["🎧", "💻", "💸", "👋", "🔀", "💳", "🛠️", "🛡️", "📝", "🤝"],
  sales: ["🎯", "📅", "📫", "📈", "🤝", "✉️", "🔄", "📄", "🛍️", "✅"],
  developer: ["👀", "🐛", "📚", "🔍", "🐙", "💾", "🏗️", "🧹", "🧪", "📈"],
  education: ["🧮", "🌍", "📜", "🔬", "📖", "📝", "📅", "🍎", "🧪", "💻"],
  entertainment: ["📖", "😂", "🎲", "🐉", "🍿", "✍️", "🎵", "🖼️", "🎭", "👻"],
  finance: ["📊", "📈", "💰", "🧾", "🗂️", "🧭", "💼", "🐷", "🔗", "💱"],
  health: ["🥗", "💪", "🧠", "🩺", "🧘", "😴", "💧", "⚖️", "🤸", "🧱"],
};

for (let c of categories) {
  for (let i = 0; i < 10; i++) {
    const templateOrdinal = idCount;
    bots.push({
      id: "t" + idCount++,
      name: descriptors[c][i],
      emoji: emojis[c][i],
      category: c,
      // Deterministic model/install assignment keeps template config stable across pages.
      model: models[(templateOrdinal - 1) % models.length],
      installs: 1000 + templateOrdinal * 317,
      price: 0,
      description: `A specialized ${c} bot focusing on ${descriptors[c][i].toLowerCase()} tasks.`,
      system: `You are an expert ${descriptors[c][i]} AI. Be exceptionally helpful and accurate in the ${c} domain. Your working style is defined by your deep knowledge of ${c} workflows, offering actionable steps, clear answer descriptions, and providing reference links when appropriate.`,
      refUrl:
        refUrls[c] || "https://en.wikipedia.org/wiki/Artificial_intelligence",
    });
  }
}

const FEATURED_TEMPLATES = [
  {
    id: "social-relay-template",
    name: "Social Relay Bot",
    emoji: "\uD83D\uDCE1",
    category: "sales",
    model: "Llama 3",
    installs: 2100,
    price: 0,
    description:
      "Receive post text + image in Telegram and relay to Telegram + WhatsApp groups.",
    system:
      "You are a social relay bot. Your primary job is to publish exactly what authorized users send (text and/or one image) to configured Telegram and WhatsApp groups. Do not rewrite content unless the user explicitly asks for editing.",
    refUrl: "https://core.telegram.org/bots/api",
  },
  {
    id: "exchange-balance-reporter-template",
    name: "Exchange Balance Reporter",
    emoji: "\uD83D\uDCB0",
    category: "finance",
    model: "Llama 3",
    installs: 980,
    price: 0,
    description:
      "Connects BitMart and Coinstore APIs and sends your balances to Telegram every day at 5:30 PM.",
    system:
      "You are a crypto treasury reporting assistant. Keep updates concise, numeric, and suitable for daily operations reporting.",
    refUrl: "https://openapidoc.bitmart.com/",
  },
];

export const MARKETPLACE_TEMPLATES = [...FEATURED_TEMPLATES, ...bots];
