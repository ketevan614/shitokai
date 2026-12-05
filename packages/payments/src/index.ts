// Card rail: one interface, chosen by TBC_MODE (PROJECT_BRIEF §8.2). Sandbox and test data only.
import { TbcMock, type TbcMockOptions } from "./mock.js";
import { CardRailError, type CardRail } from "./types.js";

export * from "./types.js";
export { TbcMock, type DeclineKind, type TbcMockOptions } from "./mock.js";

/**
 * TBC_MODE=mock (default) gives the mock. TBC_MODE=sandbox is not built: TBC's sandbox keys have not
 * arrived, and the brief's cut list keeps the mock in that case.
 */
export function createCardRail(env: NodeJS.ProcessEnv = process.env, mockOptions: TbcMockOptions = {}): CardRail {
  const mode = env.TBC_MODE || "mock";
  if (mode === "mock") return new TbcMock(mockOptions);
  if (mode === "sandbox") {
    throw new CardRailError("UNAVAILABLE", "TbcSandbox is not built (no TBC sandbox keys yet); set TBC_MODE=mock");
  }
  throw new Error(`TBC_MODE must be mock or sandbox, got ${mode}`);
}
