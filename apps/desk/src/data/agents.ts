// Agents — the five built-in strategies plus whatever the user builds.
// Each has gameplay-style stats (0–5) that change how they bid.
// Names are the strategy concept itself, not made-up personal names.
// Taglines are in first person, natural conversational Georgian, no em dashes.

export type BidderGraphic =
  | "sniper" | "aggressive" | "conservative" | "proxy" | "strategist" | "custom";

export interface AgentStats {
  aggression: number;   // how high above market they will bid
  patience:   number;   // how long they wait before entering
  risk:       number;   // how much margin they accept
}

export interface Agent {
  id: string;
  name: string;         // concept word in Georgian (serves as the identity)
  role: string;         // short style descriptor, one word
  tagline: string;      // first person, 1–2 short sentences, no em/en dashes
  bidder: BidderGraphic;
  stats: AgentStats;
  custom?: true;
  styleKa?: string;         // the classic auction strategy it follows, one short Georgian line
  prompt?: string;          // custom only: the user's own description of the behaviour (optional)
  personalityId?: string;   // id of this strategy in the agent backend (built-ins use `bidder`)
}

export const BUILTIN_AGENTS: Agent[] = [
  {
    id: "sniper",       name: "სნაიპერი",    role: "ბოლო წამი", bidder: "sniper",
    tagline: "ბოლო წამებამდე ვიცდი. მერე ერთ ფსონს ვსვამ, ისე, რომ აღარავინ ასწრებს პასუხის დაბრუნებას.",
    stats: { aggression: 2, patience: 5, risk: 1 },
  },
  {
    id: "aggressor",    name: "აგრესორი",    role: "ძალით", bidder: "aggressive",
    tagline: "ადრე შევდივარ, მაღალი ფსონებით. მეტოქე უნდა ვაიძულო, რომ თავად დატოვოს ლოტი.",
    stats: { aggression: 5, patience: 1, risk: 4 },
  },
  {
    id: "cautious",     name: "კონსერვატორი", role: "მარჟაზე", bidder: "conservative",
    tagline: "მხოლოდ მაღალი მარჟის ლოტები მაინტერესებს. მინიმალურ ფსონს ვსვამ. უსაფრთხოდ.",
    stats: { aggression: 1, patience: 4, risk: 1 },
  },
  {
    id: "seeker",       name: "მაძიებელი",    role: "მოცულობით", bidder: "proxy",
    tagline: "ბევრ ლოტზე ვმუშაობ ერთდროულად. არადაფასებულს ვეძებ, პატარა ფსონებით შევდივარ.",
    stats: { aggression: 3, patience: 3, risk: 3 },
  },
  {
    id: "analyst",      name: "ანალიტიკოსი",  role: "მონაცემებზე", bidder: "strategist",
    tagline: "მონაცემებზე დაფუძნებით ვიღებ გადაწყვეტილებას. როცა დარწმუნებული ვარ, მაშინ ვდებ ფსონს.",
    stats: { aggression: 3, patience: 4, risk: 2 },
  },
];

// Which classic bidding strategy each built-in follows (shown in the picker card).
const STYLE_KA: Record<string, string> = {
  sniper: "სტილი: გვიანი ფსონი. ერთი ფსონი ბოლო წამებში, ადრე ინტერესს არ ვაჩვენებ.",
  aggressive: "სტილი: ნახტომიანი ფსონი. ადრე შევდივარ და დიდი ნახტომებით სუსტ მეტოქეებს ვაგდებ თამაშიდან.",
  conservative: "სტილი: ღირებულებით ფსონი. ზღვარს გაცილებით ქვემოთ ვჩერდები და საეჭვო ლოტს ადრევე ვტოვებ.",
  proxy: "სტილი: ნაბიჯ-ნაბიჯ პასუხი. ყოველ ზრდას მინიმალური ბიჯით ვპასუხობ და ჩემს ზღვარს არ ვცდები.",
  strategist: "სტილი: ერთი გადამწყვეტი ნახტომი შუა აუქციონზე, მერე მოთმინებით მინიმალური ბიჯები.",
};
for (const a of BUILTIN_AGENTS) a.styleKa = STYLE_KA[a.bidder];

// localStorage persistence for custom strategies.
const KEY = "autobroker:custom-agents:v1";

export function loadCustomAgents(): Agent[] {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

export function saveCustomAgents(list: Agent[]) {
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* ignore */ }
}

export function newCustomAgent(name: string, bidder: BidderGraphic, stats: AgentStats, prompt = ""): Agent {
  const id = "custom-" + Date.now().toString(36);
  const flavor =
    stats.aggression >= 4 ? "აგრესიული" :
    stats.aggression <= 1 ? "ფრთხილი" : "ბალანსირებული";
  return {
    id, name, bidder, stats,
    role: "ჩემი წესებით",
    tagline: `${flavor} სტრატეგია. შენი აწყობილი აგრესიით, მოთმინებით და რისკით ვმუშაობ.`,
    custom: true,
    ...(prompt.trim() ? { prompt: prompt.trim().slice(0, 800), styleKa: prompt.trim().slice(0, 800) } : {}),
  };
}
