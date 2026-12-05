// Starts the sandbox auction: REST on AUCTION_PORT (4000), MCP on AUCTION_MCP_PORT (4001), the card
// rail (TBC_MODE=emulator: the TBC Checkout emulator on TBC_EMULATOR_PORT, 4010, and the HTTP client
// against it), and webhook delivery when AUCTION_WEBHOOK_SECRET is set. Devnet and test funds only.
//
//   pnpm --filter @autobroker/auction start                          # devnet (needs keys/merchant-keypair.json)
//   AUCTION_CHAIN_MODE=mock pnpm --filter @autobroker/auction start  # no devnet: fixtures/chain.json
import { existsSync } from "node:fs";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { loadKeypair, PROGRAM_ID } from "@autobroker/program/client";
import { EMULATOR_PORT, TbcEmulator, createCardRail, emulatorUrl, tbcMode, type CardRail } from "@autobroker/payments";
import { loadConfig, loadDotEnv, type Config } from "./config.js";
import { DevnetChain } from "./chain/devnet.js";
import { MockChain } from "./chain/mock.js";
import type { Chain } from "./chain/types.js";
import { createApp } from "./http/app.js";
import { createAuthDeps } from "./http/auth.js";
import { createMcpApp } from "./mcp.js";
import { AuctionService } from "./service.js";
import { publicKeyOf } from "./signing.js";
import { WebhookDispatcher } from "./webhooks.js";

/** The merchant key in mock mode when keys/merchant-keypair.json is not there. */
const MOCK_MERCHANT = "4JmMRg94p1rnjMjhb4r9t6LYBzbejwYBk3e8PpQFAFqP";

function fail(message: string): never {
  console.error(`[auction] ${message}`);
  process.exit(1);
}

function makeChain(config: Config): Chain {
  if (config.chainMode === "devnet") {
    if (!existsSync(config.merchantKeypairPath)) {
      fail(`${config.merchantKeypairPath} not found. On devnet the auction signs release_bid with the merchant key; get keys/ from Akaki, or run with AUCTION_CHAIN_MODE=mock.`);
    }
    return new DevnetChain(config.rpcUrl, loadKeypair(config.merchantKeypairPath), config.mint);
  }
  if (!existsSync(config.agentKeypairPath)) {
    fail(`${config.agentKeypairPath} not found. Mock mode puts your agent key into the fixture's mandates (AGENT_KEYPAIR_PATH).`);
  }
  const merchant = existsSync(config.merchantKeypairPath) ? publicKeyOf(config.merchantKeypairPath) : MOCK_MERCHANT;
  const merchantTokenAccount = getAssociatedTokenAddressSync(new PublicKey(config.mint), new PublicKey(merchant), true).toBase58();
  return MockChain.fromFixture(config.chainFixturePath, {
    agent: publicKeyOf(config.agentKeypairPath), merchant, merchantTokenAccount, mint: config.mint,
  });
}

loadDotEnv();
const config = loadConfig();
const programIdEnv = process.env.MANDATE_PROGRAM_ID;
if (programIdEnv && programIdEnv !== PROGRAM_ID.toBase58()) {
  fail(`MANDATE_PROGRAM_ID is ${programIdEnv}, but the program client is built for ${PROGRAM_ID.toBase58()}.`);
}
const chain = makeChain(config);
let cardRail: CardRail | undefined;
let emulator: TbcEmulator | undefined;
try {
  // TBC_MODE=emulator without TBC_BASE_URL: this process runs the emulator too.
  if (tbcMode(process.env) === "emulator" && !process.env.TBC_BASE_URL) {
    emulator = new TbcEmulator({ autoApprove: config.tbcAutoApprove });
    const port = Number(process.env.TBC_EMULATOR_PORT || EMULATOR_PORT);
    await emulator.listen(port).catch((e: Error) => fail(`TBC emulator cannot listen on ${port}: ${e.message}`));
  }
  cardRail = createCardRail(process.env, {
    approvalBaseUrl: `${config.publicUrl}/tbc-mock/approve`,
    autoApprove: config.tbcAutoApprove,
  });
} catch (e) {
  console.warn(`[auction] card rail off: ${(e as Error).message}. Card-rail mandates get TBC_UNAVAILABLE.`);
}
const service = new AuctionService({
  chain,
  brokerFeeUsd: config.brokerFeeUsdCents,
  invoiceDueSeconds: config.invoiceDueSeconds,
  fxUsdGel: config.fxUsdGel,
  cardRail,
  publicUrl: config.publicUrl,
});
const webhooks = config.webhookSecret ? new WebhookDispatcher({ secret: config.webhookSecret }) : null;
service.onEvent((record) => {
  const { event, webhookUrl } = record;
  console.log(`[event] ${event.type} ${event.mandate} -> ${webhookUrl ?? "(no webhook)"} ${JSON.stringify(event.data)}`);
  webhooks?.send(record);
});
const auth = createAuthDeps(chain);

const ticker = setInterval(() => {
  try {
    service.advance();
  } catch (e) {
    console.error(`[auction] advance failed: ${(e as Error).stack ?? e}`);
  }
}, 200);

const server = createApp({ service, adminToken: config.adminToken, auth, webhooks }).listen(config.port, () => {
  console.log(`[auction] REST on http://localhost:${config.port}/api  chain=${chain.mode}  merchant=${chain.merchant}`);
  const approve = config.tbcAutoApprove ? " (holds auto-approved)" : ", the user approves each hold at hold.approvalUrl";
  const where = cardRail?.mode === "mock" ? "in process" : `TBC Checkout API at ${emulatorUrl(process.env)}${emulator ? " (emulator, not TBC)" : ""}`;
  console.log(`[auction] card rail: ${cardRail ? `${cardRail.mode}, ${where}${approve}` : "off"}`);
  if (!config.adminToken) console.log("[auction] admin endpoints are off (set AUCTION_ADMIN_TOKEN)");
  if (!webhooks) console.log("[auction] webhooks are off (set AUCTION_WEBHOOK_SECRET); events are only logged");
});
server.on("error", (e) => fail(`cannot listen on ${config.port}: ${e.message}`));
const mcp = createMcpApp({ service, auth }).listen(config.mcpPort, () => {
  console.log(`[auction] MCP on http://localhost:${config.mcpPort}/mcp`);
});
mcp.on("error", (e) => fail(`cannot listen on ${config.mcpPort}: ${e.message}`));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    clearInterval(ticker);
    server.close();
    mcp.close();
    void Promise.all([service.idle(), webhooks?.idle(), emulator?.close()]).finally(() => process.exit(0));
  });
}
