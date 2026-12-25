import type { BriefFieldKey, BriefFields } from "@/lib/brief";

/**
 * Demo mode (VYBD_DEMO=1): a scripted interview instead of a model, so the app can be shown
 * offline. The story is a refillable scalp oil; every question offers tap-to-answer chips, and a
 * chip maps to a polished brief value. Typed answers are used as written.
 */

export function demoMode() {
  return process.env.VYBD_DEMO === "1";
}

type Step = {
  field: BriefFieldKey;
  /** Reflection on the previous answer is generic; the question is specific. */
  question: string;
  chips: Record<string, string | string[]>;
};

export const DEMO_IDEA: Record<string, string> = {
  "A refillable scalp oil for women with thinning hair": "Refillable scalp oil that makes caring for thinning hair a calm daily ritual",
};

export const DEMO_STEPS: Step[] = [
  {
    field: "customer",
    question: "Who's the first person you picture buying this? Be specific about her situation.",
    chips: {
      "Women 35–50 after pregnancy": "Women 35–50 who noticed thinning after pregnancy or perimenopause and want something gentler than minoxidil",
      "Busy moms who've tried everything": "Busy mothers who have tried supplements and serums and are tired of products that feel medical",
    },
  },
  {
    field: "problem",
    question: "What's frustrating her today, in her words?",
    chips: {
      "Treatments feel harsh and clinical": "Existing treatments feel harsh, clinical and a bit embarrassing to use",
      "Nothing feels like self-care": "Nothing on the market feels like self-care; it all feels like a prescription",
    },
  },
  {
    field: "alternative",
    question: "What does she use instead right now?",
    chips: {
      "Minoxidil foam": "Minoxidil foam, or nothing at all",
      "Biotin gummies": "Biotin gummies and drugstore hair serums",
    },
  },
  {
    field: "positioning",
    question: "So why would she pick yours over those?",
    chips: {
      "A ritual, not a prescription": "A ritual, not a prescription: plant oils, a glass dropper and refills that make the routine feel good",
      "Clean ingredients, real results": "Clean, plant-based ingredients with visible results in 12 weeks",
    },
  },
  {
    field: "competitors",
    question: "Which brands would she compare you with?",
    chips: {
      "Vegamour, Nutrafol": ["Vegamour", "Nutrafol"],
      "Act+Acre, The Ordinary": ["Act+Acre", "The Ordinary"],
    },
  },
  {
    field: "price",
    question: "What would a starter kit cost?",
    chips: { "$38 per kit": "$38 starter kit, $24 refills", "$29 per kit": "$29 starter kit, $18 refills", "$55 per kit": "$55 starter kit, $32 refills" },
  },
  {
    field: "channels",
    question: "Where will you sell first?",
    chips: {
      "Shopify + Instagram": ["Shopify store", "Instagram"],
      "Shopify + Amazon": ["Shopify store", "Amazon"],
      "TikTok Shop": ["TikTok Shop"],
    },
  },
  {
    field: "goals",
    question: "What would make the next three months a win?",
    chips: {
      "First 100 orders": "First 100 orders by March",
      "Validate before inventory": "50 people say they'd buy before ordering inventory",
    },
  },
  {
    field: "nameDirections",
    question: "Last one: any name ideas? Here are a few to react to.",
    chips: {
      "Rootwell, Halo, Crown Oil": ["Rootwell", "Halo", "Crown Oil"],
      "Something softer": ["Soft Root", "Still", "Bloom Ritual"],
    },
  },
];

const ARRAY_FIELDS: BriefFieldKey[] = ["competitors", "channels", "nameDirections", "openQuestions"];

/** Turn a founder answer into the value for the field being asked. */
export function answerValue(step: Step | undefined, field: BriefFieldKey, text: string): string | string[] {
  const mapped = step?.chips[text];
  if (mapped) return mapped;
  if (ARRAY_FIELDS.includes(field)) return text.split(/,|\band\b/).map((s) => s.trim()).filter(Boolean);
  return text.trim();
}

export function stepFor(field: BriefFieldKey) {
  return DEMO_STEPS.find((s) => s.field === field);
}

export function nextStep(fields: BriefFields) {
  return DEMO_STEPS.find((s) => !fields[s.field] || (Array.isArray(fields[s.field]) && (fields[s.field] as unknown[]).length === 0));
}

export const DEMO_SNAPSHOT = {
  competitors: [
    { name: "Vegamour", url: "https://vegamour.com", kitPrice: "$58", productCount: 40, angle: "Plant-based, science-forward", sourceUrl: "https://vegamour.com" },
    { name: "Nutrafol", url: "https://nutrafol.com", kitPrice: "$88", productCount: 25, angle: "Supplements, physician-backed", sourceUrl: "https://nutrafol.com" },
    { name: "Act+Acre", url: "https://actandacre.com", kitPrice: "$48", productCount: 15, angle: "Cold-processed scalp care", sourceUrl: "https://actandacre.com" },
    { name: "The Ordinary", url: "https://theordinary.com", kitPrice: "$22", productCount: 120, angle: "Clinical, low price", sourceUrl: "https://theordinary.com" },
    { name: "Briogeo", url: "https://briogeohair.com", kitPrice: "$42", productCount: 60, angle: "Clean hair care, broad range", sourceUrl: "https://briogeohair.com" },
    { name: "Bondi Boost", url: "https://bondiboost.com", kitPrice: "$35", productCount: 30, angle: "Affordable growth line", sourceUrl: "https://bondiboost.com" },
  ],
  priceBand: { low: 22, high: 88, userPrice: null, currency: "USD" },
  openLane: "Everyone sells results or science; nobody owns the calm, refillable ritual for women in their 40s.",
  proposedEdits: [{ label: "Sharpen positioning", patch: { positioning: "The calm, refillable scalp ritual for women in their 40s" } }],
};

export const DEMO_CUSTOMER_RESEARCH = {
  segments: [
    {
      name: "Postpartum moms (30–42)",
      who: "Women 4–18 months after birth noticing shedding at the temples who want something safe while breastfeeding or recovering.",
      whyTheyBuy: "Wants a gentle, non-prescription daily step that restores confidence without harsh chemicals.",
      willingnessToPay: "$32–$48",
    },
    {
      name: "Perimenopause ritualists (42–55)",
      who: "Women noticing gradual crown thinning who already spend on clean skincare and want hair care to feel just as elevated.",
      whyTheyBuy: "Wants scalp health and density without clinical-looking pharmacy bottles.",
      willingnessToPay: "$40–$65",
    },
    {
      name: "Burned-out serum switchers (28–45)",
      who: "Buyers who tried greasy oils or irritating foams, quit after three weeks, and still want a lighter daily routine.",
      whyTheyBuy: "Wants fast-absorbing, non-greasy application and simple refills.",
      willingnessToPay: "$30–$45",
    },
  ],
  pains: [
    {
      quote: "Minoxidil made my scalp itch and feel greasy, and I hated hiding the bottle behind my skincare.",
      source: "Reddit r/FemaleHairLoss",
      sourceUrl: "https://www.reddit.com/r/FemaleHairLoss/",
    },
    {
      quote: "Everything for thinning hair looks like a medical prescription or costs $88 a month forever.",
      source: "Sephora scalp serum reviews",
      sourceUrl: "https://www.sephora.com/",
    },
  ],
  alternatives: [
    { name: "Minoxidil foam (Rogaine)", typicalPrice: "$15–$25/mo", shortcoming: "Feels clinical, dries hair out, and triggers dread-shedding." },
    { name: "Nutrafol / biotin gummies", typicalPrice: "$20–$88/mo", shortcoming: "Slow to show results and expensive recurring pill burden." },
    { name: "DIY rosemary oil", typicalPrice: "$12–$18", shortcoming: "Heavy, smells medicinal, and stains pillowcases." },
  ],
  willingnessToPay: {
    low: 32,
    high: 55,
    sweetSpot: 38,
    currency: "USD" as const,
    rationale: "Buyers anchor above drugstore rosemary oils ($15) and below Nutrafol ($88), with strongest trial intent around $36–$42 for a starter kit.",
  },
  proposedEdits: [
    {
      label: "Sharpen customer",
      patch: { customer: "Women 35–50 navigating postpartum or perimenopause thinning who already buy clean skincare and want a non-clinical daily ritual" },
    },
    {
      label: "Sharpen problem",
      patch: { problem: "Current thinning treatments feel harsh, greasy, and embarrassing to leave out—or cost $88/month in endless pills" },
    },
    {
      label: "Confirm price range",
      patch: { price: "$38 starter kit (willingness to pay $32–$55)" },
    },
  ],
};

export const DEMO_POSITIONING = {
  competitors: [
    { name: "Vegamour", position: "Plant-based science for visible density", gap: "Sells results; says little about how the routine feels.", sourceUrl: "https://vegamour.com" },
    { name: "Nutrafol", position: "Physician-backed supplements", gap: "Medical and expensive, with nothing to enjoy using.", sourceUrl: "https://nutrafol.com" },
    { name: "Act+Acre", position: "Cold-processed scalp care", gap: "Leads with process and ingredients, not a life stage.", sourceUrl: "https://actandacre.com" },
    { name: "The Ordinary", position: "Clinical actives at a low price", gap: "Leaves the premium, giftable end open.", sourceUrl: "https://theordinary.com" },
  ],
  options: [
    {
      name: "The calm ritual",
      statement: "The calm, refillable scalp ritual for women in their 40s who are done with clinical hair-loss products.",
      gains: "A lane no competitor leads with, and a reason to keep the bottle on the shelf and refill it.",
      givesUp: "Buyers who want fast, measurable regrowth claims.",
    },
    {
      name: "After-baby care",
      statement: "Gentle scalp care made for the months after birth, when hair sheds and most treatments feel too harsh.",
      gains: "A specific moment with strong word of mouth and an easy gift.",
      givesUp: "A shorter customer lifetime, and a higher bar for safety evidence.",
    },
    {
      name: "The honest oil",
      statement: "One scalp oil, five ingredients, no miracle claims, at half the price of the big names.",
      gains: "Trust with burned-out buyers and a simple story to tell.",
      givesUp: "Premium margin, and it invites comparison with The Ordinary.",
    },
  ],
  recommendation: "I'd pick The calm ritual: it is the widest gap on the map and it supports a $38 starter kit with refills.",
  proofPoints: [
    { claim: "People keep using it past the first month", howToProve: "Give 20 testers a kit and report how many still use it after six weeks." },
    { claim: "It feels light, not greasy", howToProve: "Collect short video reactions from the same testers and quote them on the product page." },
  ],
  sources: [
    { title: "Vegamour", url: "https://vegamour.com" },
    { title: "Act+Acre", url: "https://actandacre.com" },
    { title: "The Ordinary", url: "https://theordinary.com" },
  ],
};

export const DEMO_NAMING = {
  directions: [
    {
      name: "Calm botanical ritual",
      rationale: "Feels warm and shelf-worthy rather than clinical or medicinal.",
      candidates: [
        {
          name: "Stillroot",
          rationale: "Pairs calm stillness with healthy hair roots.",
          domainHint: { domain: "stillroot.com", status: "likely_available" as const, note: "No active hair-care brand or storefront found in search." },
          conflictCheck: { status: "none_obvious" as const, note: "No obvious hair-care or scalp-oil brand found under this name." },
        },
        {
          name: "Quiet Crown",
          rationale: "Subtle reference to scalp care without hair-loss stigma.",
          domainHint: { domain: "quietcrown.com", status: "uncertain" as const, note: "Domain appears parked with no active hair-care site." },
          conflictCheck: { status: "none_obvious" as const, note: "No competing scalp or hair-care product found." },
        },
        {
          name: "Soft Root",
          rationale: "Gentle, approachable, and easy to remember.",
          domainHint: { domain: "softroot.com", status: "likely_available" as const, note: "No active brand site found in search." },
          conflictCheck: { status: "none_obvious" as const, note: "No obvious category conflict found." },
        },
      ],
    },
    {
      name: "Refillable vessel",
      rationale: "Highlights the glass-dropper refill ritual and daily habit.",
      candidates: [
        {
          name: "Dewdrop Ritual",
          rationale: "Evokes the glass dropper and gentle oil texture.",
          domainHint: { domain: "dewdropritual.com", status: "likely_available" as const, note: "No active brand found for the exact domain." },
          conflictCheck: { status: "possible_conflict" as const, note: "Several skincare products use 'Dewdrop' in product names.", sourceUrl: "https://www.sephora.com" },
        },
        {
          name: "Velvet Drop",
          rationale: "Sensory, lightweight feel rather than greasy oil.",
          domainHint: { domain: "velvetdrop.com", status: "likely_taken" as const, note: "Domain resolves to an existing site." },
          conflictCheck: { status: "possible_conflict" as const, note: "Used by unrelated beauty/cosmetic listings.", sourceUrl: "https://www.sephora.com" },
        },
        {
          name: "Rootwell",
          rationale: "Simple, grounded name combining roots and wellness.",
          domainHint: { domain: "rootwell.com", status: "likely_taken" as const, note: "Active commercial site uses rootwell.com." },
          conflictCheck: { status: "possible_conflict" as const, note: "Existing wellness/agriculture references found.", sourceUrl: "https://rootwell.com" },
        },
      ],
    },
    {
      name: "Elevated heritage",
      rationale: "Short, editorial names that fit giftable clean beauty.",
      candidates: [
        {
          name: "Loom & Leaf",
          rationale: "Editorial feel with plant-oil warmth.",
          domainHint: { domain: "loomandleaf.com", status: "likely_taken" as const, note: "Used by an established home/mattress brand." },
          conflictCheck: { status: "none_obvious" as const, note: "No hair-care conflict, though .com is taken in home goods." },
        },
        {
          name: "Serein Oil",
          rationale: "Means evening calm; fits a bedtime scalp ritual.",
          domainHint: { domain: "sereinoil.com", status: "likely_available" as const, note: "No active brand found for sereinoil.com." },
          conflictCheck: { status: "none_obvious" as const, note: "No obvious scalp-care conflict found." },
        },
        {
          name: "Marrow & Moss",
          rationale: "Grounded botanical pairing with strong shelf presence.",
          domainHint: { domain: "marrowandmoss.com", status: "likely_available" as const, note: "No active brand found in search." },
          conflictCheck: { status: "none_obvious" as const, note: "No obvious hair-care brand conflict found." },
        },
      ],
    },
  ],
  topPicks: ["Stillroot", "Serein Oil", "Soft Root"],
  recommendation: "Shortlist Stillroot, Serein Oil, or Soft Root first: all three have likely_available .com hints and no obvious hair-care category conflicts.",
  disclaimer: "These .com availability hints and category conflict checks are from web search only and are not legal advice or a formal trademark clearance search.",
  sources: [
    { title: "Sephora", url: "https://www.sephora.com" },
    { title: "Rootwell", url: "https://rootwell.com" },
  ],
};

export const DEMO_REPORT = `# Brand research: scalp oil for thinning hair

## Market
Scalp care is one of the fastest growing hair categories in the US. Most brands lead with science and before-and-after photos; price points cluster at $40–60 for a first kit.

## Customer
Women 35–50 describe current options as "medical" and "embarrassing". They want something they would leave on the bathroom shelf, not hide in a drawer.

## Opportunities
1. **Own the ritual.** No competitor leads with the routine itself. Glass, dropper, refills.
2. **Refills as retention.** A $24 refill every six weeks gives you a subscription without calling it one.
3. **Founder story.** Thinning after pregnancy is common and rarely talked about. Say it plainly.

## Focus for the next 90 days
- Publish the share page and collect 50 "would you buy" answers.
- Order 300 units from one private-label supplier; test two scents.
- Launch on Shopify with Instagram as the only paid channel.
`;
