import type { Agent } from "../data/agents";
import { Bidder } from "./Bidder";

interface Props { agent: Agent; size?: number; }

// Thin wrapper: just render Luka's Bidder at the given pixel size.
// No frame, no border, no background — the character sits on whatever surface wraps it.
export function Avatar({ agent, size = 40 }: Props) {
  return <Bidder id={agent.bidder} size={size} />;
}
