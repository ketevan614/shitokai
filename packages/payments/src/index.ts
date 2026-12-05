// Card rail: one interface, chosen by TBC_MODE (PROJECT_BRIEF §8.2). Sandbox and test data only.
import { TbcCheckout } from "./client.js";
import { EMULATOR_CREDENTIALS, EMULATOR_PORT } from "./emulator.js";
import { TbcMock, type TbcMockOptions } from "./mock.js";
import { CardRailError, type CardRail } from "./types.js";

export * from "./types.js";
export * from "./checkout.js";
export { TbcMock, type TbcMockOptions } from "./mock.js";
export { TbcCheckout, TbcApiError, cardStatusOf, checkTestHost, type TbcCheckoutOptions } from "./client.js";
export { TbcEmulator, EMULATOR_CREDENTIALS, EMULATOR_PORT, type TbcEmulatorOptions } from "./emulator.js";

export type TbcMode = "emulator" | "mock" | "sandbox";

export function tbcMode(env: NodeJS.ProcessEnv = process.env): TbcMode {
  const mode = env.TBC_MODE || "emulator";
  if (mode !== "emulator" && mode !== "mock" && mode !== "sandbox") {
    throw new Error(`TBC_MODE must be emulator, mock or sandbox, got ${mode}`);
  }
  return mode;
}

/** Where TBC_MODE=emulator talks to: TBC_BASE_URL, or the emulator on TBC_EMULATOR_PORT (4010). */
export function emulatorUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.TBC_BASE_URL || `http://127.0.0.1:${env.TBC_EMULATOR_PORT || EMULATOR_PORT}`;
}

/**
 * TBC_MODE=emulator (default): the TBC Checkout client against the emulator (emulatorUrl), always
 * with the emulator's test credentials, so keys meant for TBC never reach it.
 * TBC_MODE=sandbox: the same client against TBC_BASE_URL with TBC_API_KEY, TBC_CLIENT_ID and
 * TBC_CLIENT_SECRET, all required; TBC's production hosts are refused. TBC_MODE=mock: the in-process mock.
 */
export function createCardRail(env: NodeJS.ProcessEnv = process.env, mockOptions: TbcMockOptions = {}): CardRail {
  const mode = tbcMode(env);
  if (mode === "mock") return new TbcMock(mockOptions);
  if (mode === "emulator") {
    return new TbcCheckout({
      mode,
      baseUrl: emulatorUrl(env),
      ...EMULATOR_CREDENTIALS,
      approvalTimeoutSeconds: mockOptions.approvalTimeoutSeconds,
    });
  }
  const missing = ["TBC_BASE_URL", "TBC_API_KEY", "TBC_CLIENT_ID", "TBC_CLIENT_SECRET"].filter((k) => !env[k]);
  if (missing.length) throw new CardRailError("UNAVAILABLE", `TBC_MODE=sandbox needs ${missing.join(", ")}`);
  return new TbcCheckout({
    mode,
    baseUrl: env.TBC_BASE_URL!,
    apiKey: env.TBC_API_KEY!,
    clientId: env.TBC_CLIENT_ID!,
    clientSecret: env.TBC_CLIENT_SECRET!,
    approvalTimeoutSeconds: mockOptions.approvalTimeoutSeconds,
  });
}
