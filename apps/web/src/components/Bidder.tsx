// The bidder characters: one simple animated figure per bidding style. Inline SVG, idle motion in
// bidder.css, no image files. Not used by any screen yet.
//
//   import { Bidder } from "./components/Bidder";
//   <Bidder id={personality.id} size={44} />     // any size; they stay readable down to about 26 px
//
// Ids: sniper, proxy, aggressive, conservative, strategist. Any other id (a style the user wrote)
// gets the "custom" character. Preview of all six: apps/web/design/bidder-characters.html.
import "./bidder.css";

type Character = {
  id: string; name: string; move: string; color: string; dark: string; body: string; hl: string; feet: number[]; face: string;
  extra: (c: Character) => string; prop: (c: Character) => string; hands: (c: Character) => string;
};

const INK = "#1d2330";
const L = `stroke="${INK}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"`;
const T = `fill="none" stroke="${INK}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`;
const hand = (x: number, y: number, c: string) => `<circle cx="${x}" cy="${y}" r="3.6" fill="${c}" ${L}/>`;
// Each character: body colour, a darker shade (feet, details), a face (brows + mouth), an extra worn
// on the body, and a prop that moves on its own together with the hand holding it.
const CHARACTERS: Character[] = [
  { id: "sniper", body: "M17 44c0-16 5-30 15-32 10 2 15 16 15 32 0 8-6 12-15 12s-15-4-15-12z", hl: "M21 31c1-6 4-11 8-14", feet: [26,38], name: "სნაიპერი", color: "#2a8f8f", dark: "#1c6666", move: "თითქმის არ ინძრევა, თვალს ჭუტავს და უმიზნებს",
    face: `<path d="M21 31h8M36 30h8" ${T}/><path d="M29 46h6" ${T}/>`,
    extra: (c) => `<path d="M19 29c8-4.500 18-4.500 26 0" fill="none" stroke="${c.dark}" stroke-width="4.5" stroke-linecap="round"/><path d="M45 28.500l7-4M45 29.500l8 2" fill="none" stroke="${c.dark}" stroke-width="3" stroke-linecap="round"/>`,
    prop: (c) => `<circle cx="40" cy="37" r="6.5" fill="#dff3f3" fill-opacity=".55" ${L}/><path d="M40 28v3M40 43v3M31 37h3M46 37h3" fill="none" ${L} stroke-width="1.8"/>`,
    hands: (c) => hand(16, 48, c.color) + hand(48, 48, c.color) },
  { id: "proxy", body: "M14 26c0-5 4-8 9-8h18c5 0 9 3 9 8v22c0 5-4 8-9 8H23c-5 0-9-3-9-8z", hl: "M18 31v-4c0-3 2-5 5-5h3", feet: [24,40], name: "დისციპლინირებული", color: "#3b5fb5", dark: "#2a4688", move: "მშვიდად თავს აქნევს და სიაში ნიშნავს",
    face: `<path d="M22 31q3-2 6 0M37 31q3-2 6 0" ${T}/><path d="M28 44q4 3 8 0" ${T}/>`,
    extra: () => `<path d="M27 50l5 2 5-2" ${T}/><path d="M32 52l-2 2.5 2 2 2-2z" fill="#e8623a" ${L} stroke-width="1.6"/>`,
    prop: (c) => `<rect x="39" y="38" width="14" height="17" rx="2.5" fill="#fff" ${L}/><rect x="43" y="36" width="6" height="4" rx="1.5" fill="${c.dark}" ${L} stroke-width="1.6"/><path d="M42 44h8" fill="none" stroke="#c9cfda" stroke-width="1.6" stroke-linecap="round"/><path class="bd-tick" d="M42.5 49l3 3 5-6" fill="none" stroke="#1f8a4c" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" pathLength="1"/>${hand(39, 50, c.color)}`,
    hands: (c) => hand(12, 46, c.color) },
  { id: "aggressive", body: "M8 34c0-9 10-15 24-15s24 6 24 15c0 4-2 8-4 12-3 7-9 10-20 10s-17-3-20-10c-2-4-4-8-4-12z", hl: "M13 33c2-5 8-8 15-9", feet: [23,41], name: "აგრესიული", color: "#e8623a", dark: "#b8431f", move: "ადგილზე ხტის, ალი უციმციმებს",
    face: `<path d="M20 29l8 3.5M45 29l-8 3.5" ${T} stroke-width="2.6"/><path d="M26 43q6.5 6 13 0z" fill="#fff" ${L} stroke-width="2"/><path d="M30 43.5v3M35 43.5v3" ${T} stroke-width="1.4"/>`,
    extra: () => "",
    prop: () => `<path d="M32 3c6 5 8 9 8 13a8 8 0 0 1-16 0c0-3 2-6 3-9 1 2 2 3 4 3 0-2 0-4 1-7z" fill="#ffc53d" ${L}/><path d="M32 12c2 2 3 3 3 5a3 3 0 0 1-6 0c0-2 2-3 3-5z" fill="#fff3c4"/>`,
    hands: (c) => hand(7, 40, c.color) + hand(57, 40, c.color) },
  { id: "conservative", body: "M13 44c0-11 8-21 19-21s19 10 19 21c0 8-8 12-19 12s-19-4-19-12z", hl: "M18 39c1-5 5-9 10-11", feet: [24,40], name: "ფრთხილი", color: "#58a86b", dark: "#3d8250", move: "ფარს უკან იმალება და ისევ იყურება",
    face: `<path d="M21 32l7-2.5M44 32l-7-2.5" ${T}/><path d="M48 21c2 3 3 4 3 5.500a3 3 0 0 1-6 0c0-1.500 1-2.500 3-5.500z" fill="#9ed4f5" ${L} stroke-width="1.6"/>`,
    extra: () => "",
    prop: (c) => `<path d="M21 39h22v8c0 6-5 10-11 12-6-2-11-6-11-12z" fill="#fff" ${L}/><path d="M25 43h14v4c0 4-3 6.500-7 8-4-1.500-7-4-7-8z" fill="${c.color}" fill-opacity=".3"/><path d="M32 43v12M26.500 48h11" fill="none" ${L} stroke-width="1.6"/>${hand(21, 41, c.color)}${hand(43, 41, c.color)}`,
    hands: () => "" },
  { id: "strategist", body: "M15 42c0-6 3-9 5-13 2-5 5-13 12-13s10 8 12 13c2 4 5 7 5 13 0 9-8 14-17 14s-17-5-17-14z", hl: "M23 30c1-4 3-8 6-10", feet: [24,40], name: "სტრატეგი", color: "#8a5fd0", dark: "#6843a8", move: "თავს გვერდზე ხრის და პაიკს წონის",
    face: `<path d="M21 31h7M37 28.500q3.500-2.500 7 0" ${T}/><path d="M28 45q4 2 8-1.500" ${T}/><circle cx="40" cy="36" r="5.200" fill="none" stroke="#f2c94c" stroke-width="1.800"/><path d="M44 40q3 5 1 10" fill="none" stroke="#f2c94c" stroke-width="1.200" stroke-linecap="round"/>`,
    extra: () => "",
    prop: (c) => `<circle cx="52" cy="33" r="3.600" fill="#fff" ${L}/><path d="M49 47l1.500-10h3L55 47z" fill="#fff" ${L}/><path d="M47 47h10v3H47z" fill="#fff" ${L}/>${hand(52, 53, c.color)}`,
    hands: (c) => hand(12, 46, c.color) },
  { id: "custom", body: "M12 40c-1-8 3-14 8-17 2-5 8-7 13-5 6-2 12 2 14 8 5 4 6 10 4 16-1 9-9 14-19 14S13 51 12 40z", hl: "M17 35c0-5 3-8 6-10", feet: [24,40], name: "ჩემი სტილი", color: "#e9b22c", dark: "#b98612", move: "ფანქარს ატრიალებს (მომხმარებლის შექმნილი სტილი)",
    face: `<path d="M26 43q6 6 12 0" ${T}/>`,
    extra: (c) => `<path d="M28 18.500q1-6 5-7-1 4 1 6 2-5 6-5-2 4-1 7" fill="${c.dark}" ${L} stroke-width="2"/><path d="M57 22l1 2.500 2.500 1-2.500 1-1 2.500-1-2.500-2.500-1 2.500-1z" fill="#fff" stroke="${INK}" stroke-width="1.200" stroke-linejoin="round"/>`,
    prop: (c) => `<path d="M45 51l2-7 9-9 5 5-9 9z" fill="#fff" ${L}/><path d="M53 38l5 5" fill="none" ${L} stroke-width="1.6"/><path d="M56 35l2-2 5 5-2 2z" fill="#f08a8a" ${L} stroke-width="1.6"/><path d="M45 51l2-7 5 5z" fill="${INK}"/>${hand(50, 49, c.color)}`,
    hands: (c) => hand(12, 46, c.color) },
];
const svg = (c: Character, size: number) => `
  <svg class="bidder bd-${c.id}" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true">
    <ellipse class="bd-ground" cx="32" cy="59" rx="16" ry="2.5" fill="${INK}" opacity=".12"/>
    <ellipse cx="${c.feet[0]}" cy="56.500" rx="5.500" ry="2.800" fill="${c.dark}" ${L}/>
    <ellipse cx="${c.feet[1]}" cy="56.500" rx="5.500" ry="2.800" fill="${c.dark}" ${L}/>
    <g class="bd-body">
      <path d="${c.body}" fill="${c.color}" stroke="${INK}" stroke-width="2.5" stroke-linejoin="round"/>
      <ellipse cx="32" cy="47" rx="11" ry="7" fill="#fff" opacity=".16"/>
      <path d="${c.hl}" fill="none" stroke="#fff" stroke-width="2.600" stroke-linecap="round" opacity=".45"/>
      <circle cx="20.500" cy="41" r="2.600" fill="#ff8f8f" opacity=".5"/><circle cx="44.500" cy="41" r="2.600" fill="#ff8f8f" opacity=".5"/>
      ${c.extra(c)}
      <g class="bd-eyes"><circle cx="25" cy="36" r="2.800" fill="${INK}"/><circle cx="40" cy="36" r="2.800" fill="${INK}"/><circle cx="25.900" cy="35" r=".9" fill="#fff"/><circle cx="40.900" cy="35" r=".9" fill="#fff"/></g>
      ${c.face}
      ${c.hands(c)}
      <g class="bd-prop">${c.prop(c)}</g>
    </g>
  </svg>`;

export const BIDDER_IDS = CHARACTERS.map((c) => c.id);

export function Bidder({ id, size = 44 }: { id: string; size?: number }) {
  const c = CHARACTERS.find((x) => x.id === id) ?? CHARACTERS[CHARACTERS.length - 1];
  // The markup is built only from the constants above, never from user or API text.
  return <span className="bidder-wrap" style={{ display: "inline-flex", width: size, height: size }} dangerouslySetInnerHTML={{ __html: svg(c, size) }} />;
}
