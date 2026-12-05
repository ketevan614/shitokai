// Environment (repo .env, see .env.example and API.md §9). Paths are relative to the repo root.
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fxRate } from "@autobroker/shared";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const APP_ROOT = resolve(REPO_ROOT, "apps/auction");
export const DEFAULT_TEST_USDC_MINT = "3fycx4nVqsmiLnc3yfMS6i8F1TBT9ozESYuY3R3qPds7";

/** Loads the repo's .env if there is one. Variables already set in the environment win. */
export function loadDotEnv(): void {
  const path = resolve(REPO_ROOT, ".env");
  if (existsSync(path)) process.loadEnvFile(path);
}

export interface Config {
  port: number;
  mcpPort: number;
  /** Where browsers and the bank reach REST: card approval links and TBC callbacks use it. */
  publicUrl: string;
  /** Mock card rail: approve every hold at once, without the approval page (agent tests). */
  tbcAutoApprove: boolean;
  webhookSecret: string | null;
  chainMode: "devnet" | "mock";
  rpcUrl: string;
  mint: string;
  merchantKeypairPath: string;
  agentKeypairPath: string;
  chainFixturePath: string;
  adminToken: string | null;
  invoiceDueSeconds: number;
  brokerFeeUsdCents: number;
  fxUsdGel: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const int = (name: string, fallback: number, min: number) => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}, got ${raw}`);
    return n;
  };
  const chainMode = env.AUCTION_CHAIN_MODE || "devnet";
  if (chainMode !== "devnet" && chainMode !== "mock") throw new Error(`AUCTION_CHAIN_MODE must be devnet or mock, got ${chainMode}`);
  const rpcUrl = env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
  if (!/devnet|localhost|127\.0\.0\.1/.test(rpcUrl)) throw new Error(`Refusing ${rpcUrl}: devnet or localhost only.`);
  const fxUsdGel = env.AUCTION_FX_USD_GEL || "2.70";
  fxRate(fxUsdGel); // throws on a bad rate
  const port = int("AUCTION_PORT", 4000, 1);
  const publicUrl = (env.AUCTION_PUBLIC_URL || `http://localhost:${port}`).replace(/\/$/, "");
  if (!/^https?:\/\//.test(publicUrl)) throw new Error(`AUCTION_PUBLIC_URL must be an http(s) URL, got ${publicUrl}`);
  return {
    port,
    mcpPort: int("AUCTION_MCP_PORT", 4001, 1),
    publicUrl,
    tbcAutoApprove: ["1", "true"].includes(env.TBC_AUTO_APPROVE || env.TBC_MOCK_AUTO_APPROVE || ""),
    webhookSecret: env.AUCTION_WEBHOOK_SECRET || null,
    chainMode,
    rpcUrl,
    mint: env.TEST_USDC_MINT || DEFAULT_TEST_USDC_MINT,
    merchantKeypairPath: resolve(REPO_ROOT, env.MERCHANT_KEYPAIR_PATH || "keys/merchant-keypair.json"),
    agentKeypairPath: resolve(REPO_ROOT, env.AGENT_KEYPAIR_PATH || "keys/agent-keypair.json"),
    chainFixturePath: resolve(APP_ROOT, "fixtures/chain.json"),
    adminToken: env.AUCTION_ADMIN_TOKEN || null,
    invoiceDueSeconds: int("INVOICE_DUE_SECONDS", 180, 1),
    brokerFeeUsdCents: int("BROKER_FEE_USD_CENTS", 30_000, 0),
    fxUsdGel,
  };
}
