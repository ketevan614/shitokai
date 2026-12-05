// Runs the TBC Checkout emulator alone (the auction starts its own unless TBC_BASE_URL is set):
//   pnpm --filter @autobroker/payments emulator          # http://127.0.0.1:4010
// Point an auction at it with TBC_MODE=emulator TBC_BASE_URL=http://127.0.0.1:4010.
// TBC_EMULATOR_PORT changes the port; TBC_AUTO_APPROVE=1 pays every new payment at once.
import { EMULATOR_PORT, TbcEmulator } from "../src/index.js";

const port = Number(process.env.TBC_EMULATOR_PORT || EMULATOR_PORT);
const autoApprove = ["1", "true"].includes(process.env.TBC_AUTO_APPROVE || process.env.TBC_MOCK_AUTO_APPROVE || "");
const emulator = new TbcEmulator({ autoApprove });
const url = await emulator.listen(port);
console.log(`[tbc-emulator] TBC Checkout API (emulator, not TBC) on ${url}/v1/tpay; payment pages at ${url}/checkout/<payId>`);
console.log(`[tbc-emulator] test credentials: apikey emulator-api-key, client_id emulator-client-id, client_secret emulator-client-secret`);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void emulator.close().finally(() => process.exit(0)));
