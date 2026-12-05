// A signed request from the terminal; plain curl cannot sign (API.md §2, brief §8.4).
//
//   pnpm --filter @autobroker/auction signed-call GET "/api/lots?make=Toyota"
//   pnpm --filter @autobroker/auction signed-call GET /api/mandates/<address> --mandate <address>
//   pnpm --filter @autobroker/auction signed-call POST /api/bids '{"lotId":"LOT-0011","amountUsd":122500}' --mandate <address>
//
// Signs with AGENT_KEYPAIR_PATH (default keys/agent-keypair.json). AUCTION_URL defaults to
// http://localhost:4000. AUCTION_MANDATE is used when --mandate is not given.
import { resolve } from "node:path";
import { loadDotEnv, REPO_ROOT } from "../src/config.js";
import { loadAgentKey, signedHeaders } from "../src/signing.js";

loadDotEnv();
const args = process.argv.slice(2);
let mandate = process.env.AUCTION_MANDATE || undefined;
const flag = args.indexOf("--mandate");
if (flag >= 0) {
  mandate = args[flag + 1];
  args.splice(flag, 2);
}
const [method, path, body = ""] = args;
if (!method || !path?.startsWith("/")) {
  console.error("usage: signed-call <METHOD> <path with query> [json body] [--mandate <address>]");
  process.exit(2);
}
if (body) {
  try {
    JSON.parse(body);
  } catch {
    console.error(`the body is not valid JSON: ${body}`);
    process.exit(2);
  }
}

const agent = loadAgentKey(resolve(REPO_ROOT, process.env.AGENT_KEYPAIR_PATH || "keys/agent-keypair.json"));
const headers = {
  ...signedHeaders(agent, method, path, body, mandate),
  ...(body ? { "Content-Type": "application/json" } : {}),
};
const res = await fetch((process.env.AUCTION_URL || "http://localhost:4000") + path, {
  method: method.toUpperCase(),
  headers,
  body: body || undefined,
});
const text = await res.text();
console.log(`${res.status} ${res.statusText}`);
try {
  console.log(JSON.stringify(JSON.parse(text), null, 2));
} catch {
  console.log(text);
}
process.exitCode = res.ok ? 0 : 1;
