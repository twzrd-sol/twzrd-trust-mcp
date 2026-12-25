/**
 * Shared types. Amounts are decimal strings to preserve exact
 * precision; gate arithmetic uses BigInt minor units, never Number.
 * USD: cents (exact_amount * 100). USDC: 1e6 atomic units.
 */

export type Rail = "stripe_spt" | "stripe_card" | "usdc_x402";

export type Network =
  | "eip155:8453"
  | "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

export type Currency = "USD" | "USDC";

export const BASE_USDC_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const SOLANA_USDC_ASSET = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export function usdcAssetForNetwork(network: Network): string {
  return network === "eip155:8453" ? BASE_USDC_ASSET : SOLANA_USDC_ASSET;
}

export interface Quote {
  quoted_amount: string;
  quoted_currency: Currency;
  quoted_merchant: string;
  quoted_resource_url: string;
  quoted_expires_at: string;
}

export interface X402Requirement {
  scheme: "exact";
  network: Network;
  asset: string;
  /** Must equal merchant_or_recipient (accepts[].payTo). */
  payTo: string;
  /** Atomic integer string: exact_amount * 1e6. */
  amount: string;
  /** resource.url must equal resource_url. */
  resource: { url: string };
}

export interface SptLimits {
  /** Minor units: exact_amount * 100 cents for USD. Must cover exact_amount. */
  max_amount: number;
  currency: Currency;
  /** Must cover the permit expires_at. */
  expires_at: string;
  /**
   * Must be absent or null. A set value means the SPT is recurring,
   * which a single-use permit must never authorize (invalid_input).
   */
  recurring_interval?: string | null;
}

export interface GateCheckPermitInput {
  buyer_intent: string;
  rail: Rail;
  network: Network | null;
  seller_id: string | null;
  merchant_or_recipient: string;
  resource_url: string;
  exact_amount: string;
  currency: Currency;
  quote_digest: string;
  expires_at: string;
  nonce: string;
  confirmation_ref: string;
  quote: Quote;
  x402_requirement?: X402Requirement;
  spt_limits?: SptLimits;
}

export interface PermitReceipt {
  allow: true;
  permit_hash: string;
  signature: string;
  signer_pubkey: string;
  issued_at: string;
  expires_at: string;
  rail: Rail;
  network: Network | null;
  merchant_or_recipient: string;
  exact_amount: string;
  currency: string;
  nonce: string;
}

export type DenyReason =
  | "invalid_input"
  | "missing_confirmation"
  | "expired_permit"
  | "unsupported_rail"
  | "unsupported_network"
  | "unsupported_currency"
  | "unlisted_merchant"
  | "quote_digest_mismatch"
  | "quote_amount_mismatch"
  | "per_tx_cap_exceeded"
  | "x402_cap_exceeded"
  | "daily_cap_exceeded"
  | "replayed_nonce"
  | "rail_fallback_attempted"
  | "duplicate_intent_pending"
  | "ledger_append_failed"
  | "ledger_unreadable"
  | "ledger_locked"
  | "unknown_permit"
  | "settlement_ref_invalid"
  | "settlement_ref_reused"
  | "settlement_before_permit"
  | "settlement_amount_mismatch";

export interface CheckResult {
  pass: boolean;
  /** Exact failure code from the failure-code list. */
  reason?: string;
  /** Human-readable detail; never used as a deny reason. */
  detail?: string;
}

export interface GateCheckResult {
  decision_id: string;
  timestamp: string;
  allow: boolean;
  /** Exact failure codes, one per failing check, in check order. */
  deny_reasons: string[];
  permit_hash: string | null;
  permit_receipt: PermitReceipt | null;
  checks: Record<string, CheckResult>;
  mode: string;
}

export interface SettlementInput {
  permit_hash: string;
  settlement_ref: string;
  status: "settled" | "failed" | "refunded";
  settled_amount: string;
  settled_currency: Currency;
  settled_at?: string;
}

export interface SettlementResult {
  decision_id: string;
  timestamp: string;
  recorded: boolean;
  /** Whether the same payment is still refused after this call. Null when there is no such permit. */
  still_blocked: boolean | null;
  /** The permit whose unknown outcome blocks it: this one, or another for the same purchase. */
  blocked_by: string | null;
  /** When that permit was allowed. A payment made before then is another one. */
  blocked_since: string | null;
  deny_reasons: string[];
  permit_hash: string;
  mode: string;
}

export interface LedgerEntry {
  decision_id: string;
  timestamp: string;
  type: "gate_check_permit" | "gate_record_settlement";
  allow?: boolean;
  deny_reasons?: string[];
  rail?: Rail;
  network?: Network | null;
  seller_id?: string | null;
  merchant_or_recipient?: string;
  resource_url?: string;
  exact_amount?: string;
  currency?: Currency;
  quote_digest?: string;
  permit_hash?: string | null;
  intent_hash?: string;
  /** Resource + amount, both normalized. Excludes the recipient, nonce,
   *  quote expiry and buyer_intent, all of which can change on a retry. */
  duplicate_intent_hash?: string;
  expires_at?: string;
  nonce?: string;
  confirmation_ref?: string | null;
  checks?: Record<string, CheckResult>;
  settlement_ref?: string;
  settlement_status?: string;
  /** When the agent says it was paid, as it wrote it. */
  settled_at?: string;
  settled_amount?: string;
  settled_currency?: Currency;
  /** Written only by the --release command, never by a tool call. */
  released_by_person?: boolean;
  mode: string;
  source: string;
}
