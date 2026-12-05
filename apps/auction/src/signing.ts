// Signed requests (API.md §2): ed25519 by the agent key over seven lines. Used by the server to
// verify, and by scripts/signed-call.ts and the tests to sign. Node's crypto only, so it does not
// depend on the web3.js version.
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import bs58 from "bs58";

export const SIGNING_PREFIX = "autobroker-auction-v1";

export function sha256Hex(body: Uint8Array | string): string {
  return createHash("sha256").update(body).digest("hex");
}

/** The exact string the agent signs. */
export function signedString(
  method: string, pathWithQuery: string, mandate: string | undefined, timestamp: string, nonce: string,
  body: Uint8Array | string,
): string {
  return [SIGNING_PREFIX, method.toUpperCase(), pathWithQuery, mandate || "-", timestamp, nonce, sha256Hex(body)].join("\n");
}

export interface AgentKey {
  publicKey: string; // base58
  privateKey: KeyObject;
}

/** From a Solana secret key: 64 bytes, the 32-byte seed then the 32-byte public key. */
export function agentKeyFromSecret(secret: Uint8Array): AgentKey {
  if (secret.length !== 64) throw new Error("a Solana secret key is 64 bytes");
  const seed = Buffer.from(secret.subarray(0, 32));
  const pub = Buffer.from(secret.subarray(32));
  const privateKey = createPrivateKey({
    key: { kty: "OKP", crv: "Ed25519", d: seed.toString("base64url"), x: pub.toString("base64url") },
    format: "jwk",
  });
  return { publicKey: bs58.encode(pub), privateKey };
}

/** Reads a Solana keypair file (a JSON array of 64 numbers). */
export function loadAgentKey(path: string): AgentKey {
  return agentKeyFromSecret(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
}

export function publicKeyOf(path: string): string {
  const secret = Uint8Array.from(JSON.parse(readFileSync(path, "utf8")));
  return bs58.encode(secret.subarray(32));
}

export function signedHeaders(
  agent: AgentKey, method: string, pathWithQuery: string, body: string, mandate?: string,
): Record<string, string> {
  const timestamp = Date.now().toString();
  const nonce = randomBytes(16).toString("hex");
  const message = signedString(method, pathWithQuery, mandate, timestamp, nonce, body);
  const signature = sign(null, Buffer.from(message, "utf8"), agent.privateKey);
  return {
    "X-Agent-Key": agent.publicKey,
    "X-Timestamp": timestamp,
    "X-Nonce": nonce,
    "X-Signature": bs58.encode(signature),
    ...(mandate ? { "X-Mandate": mandate } : {}),
  };
}

/** True when `signatureB58` is the agent's ed25519 signature of `message`. Never throws. */
export function verifySigned(agentKeyB58: string, message: string, signatureB58: string): boolean {
  try {
    const pub = bs58.decode(agentKeyB58);
    const sig = bs58.decode(signatureB58);
    if (pub.length !== 32 || sig.length !== 64) return false;
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(pub).toString("base64url") },
      format: "jwk",
    });
    return verify(null, Buffer.from(message, "utf8"), key, sig);
  } catch {
    return false;
  }
}
