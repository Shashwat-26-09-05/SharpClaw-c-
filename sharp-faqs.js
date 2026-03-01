import { collection, doc, getDocs, setDoc } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-firestore.js";

// FAQs compiled from:
// 1) sharpeconomy.org messaging (ecosystem, rewards/tokenization context)
// 2) Local Sharp token pages (sharp-token.html + tokenomics.html)
export const SHARP_FAQS = [
    {
        id: 'sharp_faq_01',
        order: 1,
        q: 'What is Sharp Economy and how does $Sharp fit in?',
        a: 'Sharp Economy is positioned as a decentralized ecosystem for creators, developers, brands, and communities. In this app, $Sharp is the utility token used to power AI compute, platform actions, and ecosystem rewards.'
    },
    {
        id: 'sharp_faq_02',
        order: 2,
        q: 'What can I use $Sharp for on this platform?',
        a: '$Sharp is used for AI compute usage, premium feature/model access, and marketplace-related activity. It is designed as a utility token inside the Sharp AI product ecosystem.'
    },
    {
        id: 'sharp_faq_03',
        order: 3,
        q: 'How can users earn $Sharp?',
        a: 'Users can earn through participation flows such as platform tasks, creating useful bots/templates, and ecosystem activity tied to creator and community growth.'
    },
    {
        id: 'sharp_faq_04',
        order: 4,
        q: 'Is $Sharp on Solana?',
        a: 'Yes. The token pages describe $Sharp as Solana-based, chosen for fast finality and low transaction costs.'
    },
    {
        id: 'sharp_faq_05',
        order: 5,
        q: 'What is the total token supply shown in tokenomics?',
        a: 'The tokenomics page presents a total supply of 1,000,000,000 $Sharp with transparent allocation and vesting disclosures.'
    },
    {
        id: 'sharp_faq_06',
        order: 6,
        q: 'Is there a vesting schedule?',
        a: 'Yes. The tokenomics page includes vesting details (for example cliff + linear schedules for certain allocations) and immediate unlock notes for selected buckets such as launch/liquidity claims.'
    },
    {
        id: 'sharp_faq_07',
        order: 7,
        q: 'What does \"tokenize and reward communities\" mean here?',
        a: 'It means using utility-token incentives to increase participation, retention, and measurable engagement across products, communities, and campaigns.'
    },
    {
        id: 'sharp_faq_08',
        order: 8,
        q: 'Do I need to buy $Sharp before trying the platform?',
        a: 'No. The platform can be explored first, while token utility becomes relevant as usage scales into production-level bots, premium workflows, and ecosystem participation.'
    }
];

const FAQ_COLLECTION = 'faqs';

function esc(text) {
    return String(text || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function renderFaqs(container, faqs) {
    container.innerHTML = faqs.map((f) => `
        <div class="faq-item" onclick="this.classList.toggle('open')">
            <div class="faq-question">${esc(f.q)}</div>
            <div class="faq-answer"><p style="padding-top: 8px;">${esc(f.a)}</p></div>
        </div>
    `).join('');
}

async function seedFaqsIfMissing(db) {
    const faqRef = collection(db, FAQ_COLLECTION);
    const snap = await getDocs(faqRef);

    if (!snap.empty) {
        return snap.docs
            .map((d) => d.data())
            .sort((a, b) => (a.order || 0) - (b.order || 0));
    }

    for (const faq of SHARP_FAQS) {
        await setDoc(doc(db, FAQ_COLLECTION, faq.id), faq);
    }
    return SHARP_FAQS;
}

export async function ensureAndRenderSharpFaqs(db, containerId = 'faqContainer') {
    const container = document.getElementById(containerId);
    if (!container) return;

    try {
        const faqs = await seedFaqsIfMissing(db);
        renderFaqs(container, faqs);
    } catch (err) {
        console.error('Failed to load/seed FAQs:', err);
        const details = `${err?.code || ''} ${err?.message || ''}`.toLowerCase();
        const isFirestoreDisabled = details.includes('service_disabled')
            || details.includes('firestore.googleapis.com')
            || details.includes('cloud firestore api has not been used');

        if (isFirestoreDisabled) {
            container.innerHTML = '<div style="text-align:center;color:var(--red)">Firestore is not enabled for this Firebase project yet. Enable Firestore API and create a Cloud Firestore database, then refresh.</div>';
        } else {
            container.innerHTML = '<div style="text-align:center;color:var(--red)">Failed to load FAQs from Firestore. Showing local defaults.</div>';
        }

        // Keep page usable even if DB is unavailable/misconfigured.
        renderFaqs(container, SHARP_FAQS);
    }
}
