import { useEffect, useState, type ReactNode } from "react";
import { clock, explorerUrl, shortHash } from "../format";
import { label } from "../labels";
import type { Confidence } from "../types";

export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

export function Chip({ children, tone }: { children: ReactNode; tone?: "warn" | "bad" | "good" }) {
  return <span className={"chip" + (tone ? " " + tone : "")}>{children}</span>;
}

const CONF_TONE: Record<Confidence, string> = { high: "good", medium: "warn", low: "bad" };
export function ConfBadge({ c }: { c: Confidence }) {
  return <span className={"badge " + CONF_TONE[c]}>სანდოობა: {label(c)}</span>;
}

export function Countdown({ endsAt }: { endsAt: string }) {
  const now = useNow();
  const left = new Date(endsAt).getTime() - now;
  return <span className={"num" + (left > 0 && left < 30000 ? " urgent" : "")}>{left > 0 ? clock(left) : "დასრულდა"}</span>;
}

export function Bar({ value, max, tone }: { value: number; max: number; tone?: "warn" }) {
  const w = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <div className="bar">
      <div className={"bar-fill" + (tone ? " " + tone : "")} style={{ width: w + "%" }} />
    </div>
  );
}

/** Solana tx signature: devnet explorer link, or plain text with a "mock" badge. */
export function TxSig({ sig }: { sig: string | null }) {
  if (!sig) return <span className="muted">—</span>;
  if (sig.startsWith("mock_")) {
    return (
      <span>
        <span className="mono">{shortHash(sig)}</span> <span className="badge neutral">mock</span>
      </span>
    );
  }
  return (
    <a className="mono" href={explorerUrl(sig)} target="_blank" rel="noreferrer">
      {shortHash(sig)} ↗
    </a>
  );
}

export function Section({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>{title}</h2>
        {right}
      </div>
      {children}
    </section>
  );
}
