/** Money helpers. USD values are cents, GEL values are tetri. */
export function usd(cents: number | null | undefined): string {
  if (cents == null || Number.isNaN(cents)) return "—";
  return "$" + Math.round(cents / 100).toLocaleString("en-US");
}

export function gel(tetri: number | null | undefined): string {
  if (tetri == null || Number.isNaN(tetri)) return "—";
  const n = Math.round(tetri / 100);
  const s = Math.abs(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return (n < 0 ? "-" : "") + s + " ₾";
}

/** Win probability may arrive as 0..1 or 0..100. */
export function pct(p: number): string {
  return Math.round(p <= 1 ? p * 100 : p) + "%";
}

export function shortAddr(a: string): string {
  return a && a.length > 12 ? `${a.slice(0, 5)}…${a.slice(-5)}` : a;
}

export function shortHash(h: string): string {
  return h && h.length > 14 ? `${h.slice(0, 8)}…${h.slice(-4)}` : h;
}

/** Mandate base units (test-USDC) to cents. */
export const baseToCents = (v: number) => v / 10_000;

export function clock(msLeft: number): string {
  if (msLeft <= 0) return "00:00";
  const s = Math.floor(msLeft / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${p(m)}:${p(ss)}` : `${p(m)}:${p(ss)}`;
}

export function timeOf(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString("ka-GE", { hour12: false });
}

export const explorerUrl = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
