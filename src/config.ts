/**
 * Gate configuration. Mock mode by default. No secrets here.
 *
 * Three hard constants, not tunables. A configured value above
 * any of them is clamped down, never honored:
 * - MAX_PER_TX_USD = 25 (every rail)
 * - MAX_X402_USDC = 5 (usdc_x402 only)
 * - MAX_DAILY_USD = 50 (combined across rails, UTC day)
 *
 * Allowlist: empty by default. Fails closed on
 * unlisted_merchant. Test sellers live only in
 * tests/fixtures/allowlist.json, never in runtime defaults.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const MAX_PER_TX_USD = 25;
export const MAX_X402_USDC = 5;
export const MAX_DAILY_USD = 50;

// Not relative to the working directory: started from another folder,
// the gate would forget every payment it had allowed.
export const DEFAULT_LEDGER_PATH = join(homedir(), ".twzrd", "trust-mcp", "ledger.jsonl");

export type GateMode = "mock" | "live";

export interface GateConfig {
  mode: GateMode;
  /** Always <= MAX_PER_TX_USD. */
  maxPerTxUsd: number;
  /** Always <= MAX_X402_USDC. */
  maxX402Usdc: number;
  /** Always <= MAX_DAILY_USD. */
  maxDailyUsd: number;
  /** Empty by default. Merchant/recipient ids allowed to be paid. */
  allowedMerchants: string[];
  ledgerPath: string;
  port: number;
}

function num(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  // Falling back would turn a mistyped limit into the highest one.
  if (!Number.isFinite(parsed)) throw new Error(`${key} must be a number, got "${raw}"`);
  return parsed;
}

function str(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const raw = env[key];
  return raw === undefined || raw === "" ? fallback : raw;
}

export function loadAllowlist(env: NodeJS.ProcessEnv): string[] {
  const path = str(env, "GATE_ALLOWLIST_PATH", "");
  if (path) {
    if (!existsSync(path)) {
      throw new Error(`GATE_ALLOWLIST_PATH not found: ${path}`);
    }
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) {
      throw new Error("GATE_ALLOWLIST_PATH must contain a JSON array of strings");
    }
    return [...new Set(parsed)];
  }
  const raw = str(env, "GATE_ALLOWLIST", "");
  if (!raw) return [];
  return [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GateConfig {
  const modeRaw = str(env, "GATE_MODE", "mock").toLowerCase();
  // v1 has no live mode. Anything other than mock is forced to mock.
  const mode: GateMode = modeRaw === "live" ? "live" : "mock";
  if (modeRaw === "live") {
    throw new Error("GATE_MODE=live is not supported in v1 (mock only)");
  }

  // Clamps can only be lowered, never raised above the hard constants.
  const maxPerTxUsd = Math.min(
    num(env, "GATE_MAX_PER_TX_USD", MAX_PER_TX_USD),
    MAX_PER_TX_USD,
  );
  const maxX402Usdc = Math.min(
    num(env, "GATE_MAX_X402_USDC", MAX_X402_USDC),
    MAX_X402_USDC,
  );
  const maxDailyUsd = Math.min(
    num(env, "GATE_MAX_DAILY_USD", MAX_DAILY_USD),
    MAX_DAILY_USD,
  );

  const config: GateConfig = {
    mode,
    maxPerTxUsd,
    maxX402Usdc,
    maxDailyUsd,
    allowedMerchants: loadAllowlist(env),
    ledgerPath: str(env, "GATE_LEDGER_PATH", DEFAULT_LEDGER_PATH),
    port: num(env, "PORT", 3003),
  };

  // Two agents started in two folders would each get their own record.
  if (!isAbsolute(config.ledgerPath)) {
    throw new Error(`GATE_LEDGER_PATH must be a full path starting at the root, got "${config.ledgerPath}"`);
  }
  if (config.maxPerTxUsd <= 0) throw new Error("GATE_MAX_PER_TX_USD must be > 0");
  if (config.maxX402Usdc <= 0) throw new Error("GATE_MAX_X402_USDC must be > 0");
  if (config.maxDailyUsd <= 0) throw new Error("GATE_MAX_DAILY_USD must be > 0");

  return config;
}

export const defaultConfig: GateConfig = loadConfig({
  ...process.env,
  GATE_MODE: process.env.GATE_MODE ?? "mock",
} as NodeJS.ProcessEnv);
