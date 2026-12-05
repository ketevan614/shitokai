// Devnet setup (PROJECT_BRIEF §8.1). Safe to run again: it reuses what already exists.
//
//   pnpm --filter @autobroker/program setup:devnet
//
// Creates or reuses, in the repo's keys/ folder (gitignored):
//   funder-keypair.json      the one key you fund by hand (https://faucet.solana.com). It deploys
//                            the program (upgrade authority), is the test-USDC mint authority and
//                            sends SOL to the others
//   user-keypair.json        the demo buyer (in the real UI the user signs with a wallet)
//   agent-keypair.json       the AI agent's own key (AGENT_KEYPAIR_PATH)
//   merchant-keypair.json    the auction's key (MERCHANT_KEYPAIR_PATH)
//   test-usdc-mint-keypair.json
// Then: SOL to user/agent/merchant, a 6-decimal test-USDC mint, token accounts for user and
// merchant, 50,000 test USDC to the user. Prints the .env lines at the end.
// Devnet only. Test tokens only.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  createMint, getAccount, getMint, getOrCreateAssociatedTokenAccount, mintTo,
} from "@solana/spl-token";

const RPC = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
const PROGRAM_ID = "HxQ8h4dENXL4RrkFE3TnUCJLyVSnxqwZ4Hy4BTrFHPPC";
const KEYS = fileURLToPath(new URL("../../keys/", import.meta.url));
const USDC = 1_000_000n;
// SOL each key should hold. A transaction fee is 0.000005 SOL; a mandate or bid account's rent is
// about 0.002 SOL, so this lasts hundreds of demo runs.
const SOL_TARGET = { user: 0.2, agent: 0.2, merchant: 0.1 };

if (!RPC.includes("devnet") && !RPC.includes("localhost") && !RPC.includes("127.0.0.1")) {
  throw new Error(`Refusing to run against ${RPC}: devnet or localhost only.`);
}

function loadOrCreate(name: string): Keypair {
  mkdirSync(KEYS, { recursive: true });
  const path = `${KEYS}${name}-keypair.json`;
  if (existsSync(path)) {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
  }
  const kp = Keypair.generate();
  writeFileSync(path, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  console.log(`created keys/${name}-keypair.json  ${kp.publicKey.toBase58()}`);
  return kp;
}

async function sol(conn: Connection, pk: PublicKey): Promise<number> {
  return (await conn.getBalance(pk, "confirmed")) / LAMPORTS_PER_SOL;
}

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const funder = loadOrCreate("funder");
  const user = loadOrCreate("user");
  const agent = loadOrCreate("agent");
  const merchant = loadOrCreate("merchant");
  const mintKp = loadOrCreate("test-usdc-mint");

  // 1. Funder needs SOL. The devnet RPC faucet is closed (error 410), so on devnet it comes from
  //    the web faucet, by hand. On localhost the airdrop still works.
  const needed = SOL_TARGET.user + SOL_TARGET.agent + SOL_TARGET.merchant + 0.1;
  let funderSol = await sol(conn, funder.publicKey);
  if (funderSol < needed && !RPC.includes("devnet")) {
    const sig = await conn.requestAirdrop(funder.publicKey, 2 * LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig, "confirmed");
    funderSol = await sol(conn, funder.publicKey);
  }
  if (funderSol < needed) {
    console.error(
      `\nFunder has ${funderSol} SOL and needs about ${needed} (plus ~1.7 to deploy the program).\n` +
        `Get devnet SOL at https://faucet.solana.com (sign in with GitHub for 5 SOL) for:\n` +
        `  ${funder.publicKey.toBase58()}\nthen run this script again.`,
    );
    process.exit(1);
  }

  // 2. Top up the three working keys.
  for (const [name, kp] of [["user", user], ["agent", agent], ["merchant", merchant]] as const) {
    const have = await sol(conn, kp.publicKey);
    const want = SOL_TARGET[name];
    if (have < want / 2) {
      const lamports = Math.round((want - have) * LAMPORTS_PER_SOL);
      const tx = new Transaction().add(
        SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: kp.publicKey, lamports }),
      );
      await sendAndConfirmTransaction(conn, tx, [funder]);
      console.log(`sent ${(lamports / LAMPORTS_PER_SOL).toFixed(3)} SOL to ${name}`);
    }
  }

  // 3. Test-USDC mint (6 decimals), authority = funder.
  let mint = mintKp.publicKey;
  const mintInfo = await conn.getAccountInfo(mint);
  if (!mintInfo) {
    mint = await createMint(conn, funder, funder.publicKey, null, 6, mintKp);
    console.log(`created test-USDC mint ${mint.toBase58()}`);
  } else {
    await getMint(conn, mint); // throws if the address is something else
  }

  // 4. Token accounts and 50,000 test USDC for the user.
  const userAta = await getOrCreateAssociatedTokenAccount(conn, funder, mint, user.publicKey);
  const merchantAta = await getOrCreateAssociatedTokenAccount(conn, funder, mint, merchant.publicKey);
  const balance = (await getAccount(conn, userAta.address)).amount;
  if (balance < 10_000n * USDC) {
    await mintTo(conn, funder, mint, userAta.address, funder, 50_000n * USDC - balance);
    console.log("minted test USDC to user (now 50,000)");
  }

  const programDeployed = !!(await conn.getAccountInfo(new PublicKey(PROGRAM_ID)));
  console.log(`
Done. Balances: user ${await sol(conn, user.publicKey)} SOL, agent ${await sol(conn, agent.publicKey)} SOL, merchant ${await sol(conn, merchant.publicKey)} SOL
User test USDC account:     ${userAta.address.toBase58()}
Merchant test USDC account: ${merchantAta.address.toBase58()}
Program deployed on devnet: ${programDeployed ? "yes" : "NO - from program/ run: anchor deploy --provider.cluster devnet --provider.wallet ../keys/funder-keypair.json"}

Put these in .env:
SOLANA_RPC_URL=${RPC}
MANDATE_PROGRAM_ID=${PROGRAM_ID}
TEST_USDC_MINT=${mint.toBase58()}
AGENT_KEYPAIR_PATH=./keys/agent-keypair.json
MERCHANT_KEYPAIR_PATH=./keys/merchant-keypair.json
USER_KEYPAIR_PATH=./keys/user-keypair.json
`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
