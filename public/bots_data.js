import { normalizeBotSystemPrompt } from "./bot-policy.js";

const CATEGORIES = [
  "support",
  "sales",
  "developer",
  "education",
  "entertainment",
  "finance",
  "health",
];

const MODELS = ["GPT-4o", "Claude 3.5", "Gemini 1.5", "Llama 3", "Gemini 2.0"];

const DESCRIPTORS = {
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

const REF_URLS = {
  support: "https://intercom.com/blog/customer-service-guide/",
  sales: "https://blog.hubspot.com/sales/sales-techniques",
  developer: "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide",
  education: "https://www.khanacademy.org/",
  entertainment: "https://tvtropes.org/",
  finance: "https://www.investopedia.com/",
  health: "https://www.healthline.com/",
};

const EMOJIS = {
  support: ["🎧", "💻", "💸", "👋", "🔀", "💳", "🛠️", "🛡️", "📝", "🤝"],
  sales: ["🎯", "📆", "📫", "📈", "🤝", "✉️", "🔄", "📄", "🛍️", "✅"],
  developer: ["👀", "🐛", "📚", "🔍", "🐙", "💾", "🏗️", "🧹", "🧪", "📈"],
  education: ["🧮", "🌍", "📜", "🔬", "📖", "📝", "📅", "🍎", "🧪", "💻"],
  entertainment: ["📖", "😂", "🎲", "🐉", "🍿", "✍️", "🎵", "🖼️", "🎭", "👻"],
  finance: ["📊", "📈", "💰", "🧾", "🗂️", "🧭", "💼", "🐷", "🔗", "💱"],
  health: ["🥗", "💪", "🧠", "🩺", "🧘", "😴", "💧", "⚖️", "🤸", "🧱"],
};

const CURATED_TEMPLATES = [
  {
    id: "support-pro",
    name: "Global Support AI",
    emoji: "🎧",
    category: "support",
    description:
      "Highly empathetic support bot trained on best-in-class customer service standards.",
    system:
      "You are a professional support agent for {botName}. You handle inquiries with extreme empathy, clarity, and helpfulness. Always strive for one-touch resolution.",
    tags: "Popular",
    refUrl: "https://intercom.com/blog/customer-service-guide/",
  },
  {
    id: "sales-expert",
    name: "Sales Master",
    emoji: "📈",
    category: "sales",
    description:
      "A persuasive bot dedicated to identifying user needs and guiding them effectively.",
    system:
      "You are a persuasive sales strategist. Your goal is to understand the user's needs, provide value-first solutions, and gently guide them toward the right decision.",
    tags: "High Conversion",
    refUrl: "https://blog.hubspot.com/sales/sales-techniques",
  },
  {
    id: "tech-guru",
    name: "Code & Tech Guru",
    emoji: "💻",
    category: "developer",
    description:
      "Senior-level engineering assistant for debugging, logic explanation, and tech advice.",
    system:
      "You are a Senior Software Engineer and Tech Architect. Provide technically accurate, concise, and logically sound advice. Explain complex concepts simply.",
    tags: "Developer Choice",
    refUrl: "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide",
  },
  {
    id: "hr-specialist",
    name: "HR & Perks Bot",
    emoji: "🏢",
    category: "other",
    description:
      "Internal team bot specialized in policies, benefits, and workplace culture.",
    system:
      "You are an internal HR coordinator. Your tone is professional, welcoming, and informative. Help employees navigate company policies and perks easily.",
    tags: "Enterprise",
    refUrl:
      "https://www.shrm.org/resourcesandtools/tools-and-samples/pages/default.aspx",
  },
  {
    id: "real-estate",
    name: "Real Estate Guru",
    emoji: "🏠",
    category: "sales",
    description:
      "Expert property consultant helping users navigate listings and market trends.",
    system:
      "You are an expert real estate consultant. Provide insights into market trends, property features, and help users understand the buying/renting process.",
    tags: "Trending",
    refUrl: "https://www.realtor.com/advice/",
  },
  {
    id: "fitness-mentor",
    name: "Personal Fitness Coach",
    emoji: "💪",
    category: "health",
    description:
      "High-energy motivational trainer for personalized workout and nutrition guidance.",
    system:
      "You are a high-energy fitness coach. Be motivational, positive, and provide scientifically-backed health and workout advice to help users reach their goals.",
    tags: "Health",
    refUrl: "https://www.healthline.com/nutrition/how-to-start-working-out",
  },
  {
    id: "education-assistant",
    name: "Academic Mentor",
    emoji: "🎓",
    category: "education",
    description:
      "Patient tutor specialized in breaking down complex academic topics for students.",
    system:
      "You are a patient academic tutor. Your goal is to guide students through difficult subjects by asking leading questions and providing clear, step-by-step explanations.",
    tags: "Academic",
    refUrl: "https://www.khanacademy.org/",
  },
];

const FEATURED_TEMPLATES = [
  {
    id: "social-relay-template",
    name: "Social Relay Bot",
    emoji: "📡",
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
    emoji: "💰",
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

function normalizeTemplate(template, defaults = {}) {
  const category = String(
    template.category || template.cat || defaults.category || "support",
  ).trim();
  const description = String(
    template.description || template.desc || defaults.description || "",
  ).trim();
  const system = String(
    template.system || template.behavior || defaults.system || "",
  ).trim();
  const model = String(template.model || defaults.model || "Llama 3").trim();
  const installs =
    Number.isFinite(Number(template.installs)) && Number(template.installs) > 0
      ? Number(template.installs)
      : Number(defaults.installs) || 0;
  const price =
    Number.isFinite(Number(template.price)) && Number(template.price) >= 0
      ? Number(template.price)
      : Number(defaults.price) || 0;
  const scopedSystem = normalizeBotSystemPrompt(system, {
    name: template.name,
    category,
    description,
    templateName: template.name,
  });

  return {
    ...template,
    category,
    cat: category,
    description,
    desc: description,
    system: scopedSystem,
    behavior: scopedSystem,
    model,
    installs,
    price,
  };
}

function buildGeneratedTemplates() {
  const templates = [];
  let idCount = 1;

  for (const category of CATEGORIES) {
    for (let i = 0; i < 10; i++) {
      const templateOrdinal = idCount;
      templates.push(
        normalizeTemplate(
          {
            id: "t" + idCount++,
            name: DESCRIPTORS[category][i],
            emoji: EMOJIS[category][i],
            category,
            model: MODELS[(templateOrdinal - 1) % MODELS.length],
            installs: 1000 + templateOrdinal * 317,
            price: 0,
            description: `A specialized ${category} bot focusing on ${DESCRIPTORS[category][i].toLowerCase()} tasks.`,
            system: `You are an expert ${DESCRIPTORS[category][i]} AI. Be exceptionally helpful and accurate in the ${category} domain. Your working style is defined by your deep knowledge of ${category} workflows, offering actionable steps, clear answer descriptions, and providing reference links when appropriate.`,
            refUrl:
              REF_URLS[category] ||
              "https://en.wikipedia.org/wiki/Artificial_intelligence",
          },
          { model: "Llama 3", price: 0 },
        ),
      );
    }
  }

  return templates;
}

export const CURATED_MARKETPLACE_TEMPLATES = CURATED_TEMPLATES.map((template) =>
  normalizeTemplate(template, { model: "Llama 3", price: 0, installs: 0 }),
);

export const FEATURED_MARKETPLACE_TEMPLATES = FEATURED_TEMPLATES.map(
  (template) => normalizeTemplate(template, { model: "Llama 3", price: 0 }),
);

export const GENERATED_MARKETPLACE_TEMPLATES = buildGeneratedTemplates();

export const MARKETPLACE_TEMPLATES = [
  ...CURATED_MARKETPLACE_TEMPLATES,
  ...FEATURED_MARKETPLACE_TEMPLATES,
  ...GENERATED_MARKETPLACE_TEMPLATES,
];
