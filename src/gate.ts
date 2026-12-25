import { generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { randomUUID } from "node:crypto";
import { canonicalize, sha256CanonicalHex, sha256Hex } from "./canonical.js";
import {
  DEFAULT_LEDGER_PATH,
  MAX_DAILY_USD,
  MAX_PER_TX_USD,
  MAX_X402_USDC,
  type GateConfig,
} from "./config.js";
import { JsonlLedger, LedgerError, amountToMicroUsd, resourceKey } from "./ledger.js";
import {
  usdcAssetForNetwork,
  type CheckResult,
  type GateCheckPermitInput,
  type GateCheckResult,
  type LedgerEntry,
  type PermitReceipt,
  type SettlementInput,
  type SettlementResult,
} from "./types.js";

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const USD_AMOUNT = /^\d+\.\d{2}$/;
const USDC_AMOUNT = /^\d+\.\d{6}$/;
const HEX_64 = /^[0-9a-f]{64}$/;

/**
 * Deterministic gate. Check order matches
 * ../twzrd-trust-guardrail/references/guardrails.md.
 *
 * Every decision is appended to the ledger BEFORE the result is
 * returned (pre-execution logging). If the append throws, the
 * spend is denied — no unlogged spend is allowed.
 *
 * Amounts are compared with BigInt minor units, never Number.
 * USD: cents. USDC: 1e6 atomic units. Daily sums are micro-USD.
 */
/**
 * The command a person runs to lift a block. It names the ledger when
 * that is not the default one: an agent's settings are not set in the
 * person's terminal.
 */
export function releaseCommand(ledgerPath: string, permitHash: string): string {
  const path = ledgerPath === DEFAULT_LEDGER_PATH ? "" : `GATE_LEDGER_PATH='${ledgerPath.replace(/'/g, `'\\''`)}' `;
  return `${path}npx twzrd-trust-mcp --release ${permitHash}`;
}

/**
 * Whether this could be the id of the payment. The gate does not look
 * it up. It stops "timeout" or "unknown" from passing as proof.
 */
function looksLikeRef(ref: string, permit: LedgerEntry): boolean {
  // Stripe ids and order numbers are one word with a digit in it.
  if (permit.rail !== "usdc_x402") return /^(?=.*\d)[A-Za-z0-9_-]+$/.test(ref);
  return permit.network === "eip155:8453"
    ? /^0x[0-9a-fA-F]{64}$/.test(ref)
    : /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(ref);
}

/**
 * The latest moment this can mean, or null if it is not a time. Clocks
 * differ by a little. Without a zone it can be local time anywhere, and
 * a date alone is the whole day.
 */
function latestPaidAt(text: unknown): number | null {
  const m = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d+)?)?) ?(Z|UTC|GMT|([+-]\d\d):?(\d\d)?)?)?$/i.exec(String(text).trim());
  if (!m) return null;
  const [, day, time = "23:59:59", zone, hours, minutes = "00"] = m;
  const at = Date.parse(`${day}T${time}${hours ? `${hours}:${minutes}` : "Z"}`);
  return Number.isFinite(at) ? at + (zone ? 5 : 12 * 60) * 60_000 : null;
}

/** Base addresses are hex, so letter case carries no meaning. In every other id it does. */
function samePayee(listed: string, asked: string): boolean {
  const hex = /^0x[0-9a-fA-F]{40}$/;
  return listed === asked || (hex.test(listed) && hex.test(asked) && listed.toLowerCase() === asked.toLowerCase());
}

export class Gate {
  readonly config: GateConfig;
  readonly ledger: JsonlLedger;
  private readonly privateKey: KeyObject;
  private readonly publicKey: KeyObject;
  readonly signerPubkeyBase64: string;

  constructor(config: GateConfig, ledger?: JsonlLedger) {
    this.config = config;
    this.ledger = ledger ?? new JsonlLedger(config.ledgerPath);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    this.publicKey = publicKey;
    this.privateKey = privateKey;
    // DER SPKI, base64 — returned in gate_status and the receipt.
    this.signerPubkeyBase64 = publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64");
  }

  /** Canonical permit_hash payload, per permit-schema.md. */
  static permitPayload(input: GateCheckPermitInput): Record<string, unknown> {
    return {
      buyer_intent: input.buyer_intent,
      rail: input.rail,
      network: input.network,
      seller_id: input.seller_id,
      merchant_or_recipient: input.merchant_or_recipient,
      resource_url: input.resource_url,
      exact_amount: input.exact_amount,
      currency: input.currency,
      quote_digest: input.quote_digest,
      expires_at: input.expires_at,
      nonce: input.nonce,
    };
  }

  static computePermitHash(input: GateCheckPermitInput): string {
    return sha256CanonicalHex(Gate.permitPayload(input));
  }

  static computeQuoteDigest(quote: unknown): string {
    return sha256CanonicalHex(quote);
  }

  static computeIntentHash(input: GateCheckPermitInput): string {
    // Normalized to micro-USD value, not the raw decimal string or
    // currency, so a $5.00 Stripe retry as 5.000000 USDC x402 is
    // still the same intent for rail-fallback detection.
    let amountKey = input.exact_amount;
    try {
      amountKey = amountToMicroUsd(
        input.exact_amount,
        input.currency as "USD" | "USDC",
      ).toString();
    } catch {
      // Keep the raw string; the input check will deny it anyway.
    }
    return sha256Hex(
      `${input.buyer_intent}\n${input.resource_url}\n${amountKey}`,
    );
  }

  /**
   * Payment identity for the duplicate-intent block. Deliberately
   * excludes the nonce, the quote digest/expiry, the buyer_intent
   * prose and the recipient: a retry after a lost reply can change
   * all of those, but it pays for the same resource at the same
   * amount — and that is the double-charge to stop.
   */
  static computeDuplicateIntentHash(input: GateCheckPermitInput): string {
    let amountKey = input.exact_amount;
    try {
      amountKey = amountToMicroUsd(
        input.exact_amount,
        input.currency as "USD" | "USDC",
      ).toString();
    } catch {
      // Keep the raw string; the input check will deny it anyway.
    }
    return sha256Hex(`${resourceKey(input.resource_url)}\n${amountKey}`);
  }

  signPermitHash(permitHash: string): string {
    const sig = sign(null, Buffer.from(permitHash, "hex"), this.privateKey);
    return sig.toString("base64");
  }

  verifyPermitHash(permitHash: string, signatureBase64: string): boolean {
    try {
      return verify(
        null,
        Buffer.from(permitHash, "hex"),
        this.publicKey,
        Buffer.from(signatureBase64, "base64"),
      );
    } catch {
      return false;
    }
  }

  private static amountMicro(
    amount: string,
    currency: string,
  ): bigint | null {
    try {
      if (currency === "USD") {
        if (!USD_AMOUNT.test(amount)) return null;
      } else if (currency === "USDC") {
        if (!USDC_AMOUNT.test(amount)) return null;
      } else {
        return null;
      }
      const micro = amountToMicroUsd(amount, currency as "USD" | "USDC");
      return micro > 0n ? micro : null;
    } catch {
      return null;
    }
  }

  /**
   * Reading the ledger, deciding and recording the decision happen
   * under one lock, so two processes cannot both allow a payment.
   * If the ledger cannot be used, the answer is a deny.
   */
  checkPermit(input: GateCheckPermitInput): GateCheckResult {
    try {
      return this.ledger.withLock(() => this.decide(input));
    } catch (err) {
      const reason = err instanceof LedgerError ? err.code : "ledger_unreadable";
      return {
        decision_id: randomUUID(),
        timestamp: new Date().toISOString(),
        allow: false,
        deny_reasons: [reason],
        permit_hash: null,
        permit_receipt: null,
        checks: {
          ledger: {
            pass: false,
            reason,
            detail: err instanceof Error ? err.message : String(err),
          },
        },
        mode: this.config.mode,
      };
    }
  }

  private decide(input: GateCheckPermitInput): GateCheckResult {
    const decisionId = randomUUID();
    const timestamp = new Date().toISOString();
    const nowMs = Date.now();
    const day = timestamp.slice(0, 10);
    const checks: Record<string, CheckResult> = {};
    const fail = (name: string, reason: string, detail?: string) => {
      checks[name] = { pass: false, reason, detail };
    };
    const pass = (name: string, detail?: string) => {
      checks[name] = { pass: true, detail };
    };

    const rail = input.rail as string;
    const network = input.network as string | null;
    const currency = input.currency as string;

    // ---- 1. Input validation ----
    const inputErrors: string[] = [];
    if (typeof input.buyer_intent !== "string" || input.buyer_intent.length < 1 || input.buyer_intent.length > 500) {
      inputErrors.push("buyer_intent must be 1-500 chars");
    }
    if (!["stripe_spt", "stripe_card", "usdc_x402"].includes(rail)) {
      inputErrors.push(`rail ${rail} is not supported`);
    }
    if (typeof input.merchant_or_recipient !== "string" || input.merchant_or_recipient.length === 0) {
      inputErrors.push("merchant_or_recipient is required");
    }
    if (typeof input.resource_url !== "string" || !input.resource_url.startsWith("https://") || !URL.canParse(input.resource_url)) {
      inputErrors.push("resource_url must be an https URL");
    }
    if (typeof input.exact_amount !== "string" || Gate.amountMicro(input.exact_amount, currency) === null) {
      inputErrors.push("exact_amount must be a positive decimal string (USD 2dp, USDC 6dp)");
    }
    if (typeof input.quote_digest !== "string" || !HEX_64.test(input.quote_digest)) {
      inputErrors.push("quote_digest must be 64-char lower hex");
    }
    if (typeof input.nonce !== "string" || !UUID_V4.test(input.nonce)) {
      inputErrors.push("nonce must be a UUIDv4");
    }
    if (typeof input.expires_at !== "string" || !Number.isFinite(Date.parse(input.expires_at))) {
      inputErrors.push("expires_at must be ISO8601");
    } else if (Date.parse(input.expires_at) > nowMs + 24 * 60 * 60 * 1000) {
      inputErrors.push("expires_at exceeds the 24h permit TTL");
    }
    // Rail / currency / network pairing is also input shape.
    if (rail === "stripe_spt" || rail === "stripe_card") {
      if (network !== null) inputErrors.push("Stripe rails must carry network: null");
      if (typeof input.seller_id !== "string" || input.seller_id.length === 0) {
        inputErrors.push("seller_id is required for Stripe rails");
      }
    }
    if (rail === "usdc_x402") {
      if (input.seller_id !== null) inputErrors.push("seller_id must be null for usdc_x402");
      if (network !== "eip155:8453" && network !== "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp") {
        inputErrors.push("usdc_x402 requires a supported network CAIP-2 ID");
      }
    }
    // Quote object is required.
    if (!input.quote || typeof input.quote !== "object") {
      inputErrors.push("quote object is required");
    }
    // Protocol bindings are part of input validation.
    if (rail === "usdc_x402") {
      const req = input.x402_requirement;
      if (!req || typeof req !== "object") {
        inputErrors.push("x402_requirement is required for usdc_x402");
      } else {
        if (req.scheme !== "exact") inputErrors.push('x402 scheme must be "exact"');
        if (req.network !== network) inputErrors.push("x402 network must equal permit network");
        if (network === "eip155:8453" || network === "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp") {
          // Base addresses are hex, so letter case carries no meaning.
          // Solana mints are base58, where it does.
          const asset = usdcAssetForNetwork(network);
          const sameAsset =
            network === "eip155:8453"
              ? String(req.asset).toLowerCase() === asset.toLowerCase()
              : req.asset === asset;
          if (!sameAsset) {
            inputErrors.push("x402 asset must be the USDC asset for the network");
          }
        }
        if (req.payTo !== input.merchant_or_recipient) {
          inputErrors.push("x402 accepts[].payTo must equal merchant_or_recipient");
        }
        if (req.resource?.url !== input.resource_url) {
          inputErrors.push("x402 resource.url must equal resource_url");
        }
        const micro = Gate.amountMicro(input.exact_amount, currency);
        if (micro !== null) {
          // x402 amount is atomic integer string: exact_amount * 1e6.
          // For USDC micro-USD == atomic units.
          if (req.amount !== micro.toString()) {
            inputErrors.push("x402 amount must equal exact_amount * 1e6 atomic units");
          }
        }
        if (!/^\d+$/.test(req.amount ?? "")) inputErrors.push("x402 amount must be an atomic integer string");
      }
    }
    if (rail === "stripe_spt") {
      const limits = input.spt_limits;
      if (!limits || typeof limits !== "object") {
        inputErrors.push("spt_limits is required for stripe_spt");
      } else {
        // Single-use permit: a recurring SPT must never be authorized.
        if (
          limits.recurring_interval !== undefined &&
          limits.recurring_interval !== null &&
          limits.recurring_interval !== ""
        ) {
          inputErrors.push(
            "spt usage_limits.recurring_interval must be absent/null: single-use permits cannot authorize recurring charges",
          );
        }
        const micro = Gate.amountMicro(input.exact_amount, currency);
        if (micro !== null && currency === "USD") {
          // usage_limits.max_amount is minor units: exact_amount * 100 cents.
          const requiredMinor = micro / 10_000n; // micro-USD -> cents
          if (!Number.isInteger(limits.max_amount) || BigInt(limits.max_amount) < requiredMinor) {
            inputErrors.push(
              `spt usage_limits.max_amount must cover exact_amount in minor units (${requiredMinor} cents)`,
            );
          }
        }
        if (limits.currency !== currency) {
          inputErrors.push("spt currency must equal permit currency");
        }
        if (
          typeof limits.expires_at !== "string" ||
          !Number.isFinite(Date.parse(limits.expires_at)) ||
          Date.parse(limits.expires_at) < Date.parse(input.expires_at)
        ) {
          inputErrors.push("spt expires_at must cover the permit expires_at");
        }
      }
    }
    if (inputErrors.length > 0) fail("input", "invalid_input", inputErrors.join("; "));
    else pass("input");

    // ---- 2. Explicit confirmation ----
    if (
      typeof input.confirmation_ref !== "string" ||
      !input.confirmation_ref.startsWith("user-yes-") ||
      input.confirmation_ref.length <= "user-yes-".length
    ) {
      fail("confirmation", "missing_confirmation", "no valid confirmation_ref for this exact offer");
    } else pass("confirmation");

    // ---- 3. Expiry ----
    const expiresMs = Date.parse(input.expires_at);
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
      fail("expiry", "expired_permit", `expires_at ${input.expires_at} is in the past`);
    } else if (Number.isFinite(expiresMs)) pass("expiry");
    else fail("expiry", "invalid_input", "expires_at could not be parsed");

    // ---- 4/5/6. Rail / network / currency allowlist ----
    if (!["stripe_spt", "stripe_card", "usdc_x402"].includes(rail)) {
      fail("rail", "unsupported_rail", `rail ${rail} is not supported`);
    } else pass("rail");
    if (rail === "usdc_x402") {
      if (network === "eip155:8453" || network === "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp") pass("network");
      else fail("network", "unsupported_network", `network ${String(network)} is not supported`);
    } else if (rail === "stripe_spt" || rail === "stripe_card") {
      if (network === null) pass("network");
      else fail("network", "unsupported_network", "Stripe rails must carry network: null");
    } else {
      fail("network", "unsupported_network", `network ${String(network)} is not supported for rail ${rail}`);
    }
    if ((rail === "stripe_spt" || rail === "stripe_card") && currency === "USD") pass("currency");
    else if (rail === "usdc_x402" && currency === "USDC") pass("currency");
    else fail("currency", "unsupported_currency", `currency ${currency} is not supported for rail ${rail}`);

    // ---- 7. Merchant / recipient allowlist (empty by default) ----
    const allowed = this.config.allowedMerchants;
    const merchantOk =
      typeof input.merchant_or_recipient === "string" &&
      allowed.some((id) => samePayee(id, input.merchant_or_recipient));
    const sellerOk =
      input.seller_id === null ||
      input.seller_id === input.merchant_or_recipient ||
      allowed.some((id) => samePayee(id, input.seller_id as string));
    if (merchantOk && sellerOk) pass("allowlist");
    else {
      fail(
        "allowlist",
        "unlisted_merchant",
        `merchant_or_recipient ${input.merchant_or_recipient} is not allowlisted`,
      );
    }

    // ---- 8/9. Quote binding ----
    if (!input.quote || typeof input.quote !== "object") {
      fail("quote_digest", "invalid_input", "quote object is required");
      fail("quote_amount", "invalid_input", "quote object is required");
    } else {
      let recomputed: string | null = null;
      try {
        recomputed = Gate.computeQuoteDigest(input.quote);
      } catch {
        recomputed = null;
      }
      if (recomputed === null || recomputed !== input.quote_digest) {
        fail(
          "quote_digest",
          "quote_digest_mismatch",
          "recomputed SHA256(JCS(quote)) does not equal quote_digest",
        );
      } else pass("quote_digest");
      const q = input.quote;
      const quoteMismatches: string[] = [];
      if (q.quoted_amount !== input.exact_amount) quoteMismatches.push("quoted_amount != exact_amount");
      if (q.quoted_currency !== currency) quoteMismatches.push("quoted_currency != currency");
      if (q.quoted_merchant !== input.merchant_or_recipient) quoteMismatches.push("quoted_merchant != merchant_or_recipient");
      if (q.quoted_resource_url !== input.resource_url) quoteMismatches.push("quoted_resource_url != resource_url");
      if (q.quoted_expires_at !== input.expires_at) quoteMismatches.push("quoted_expires_at != expires_at");
      if (quoteMismatches.length > 0) fail("quote_amount", "quote_amount_mismatch", quoteMismatches.join("; "));
      else pass("quote_amount");
    }

    // ---- 10/11/12. Caps (BigInt) ----
    const micro = Gate.amountMicro(input.exact_amount, currency);
    const maxPerTxMicro = BigInt(Math.round(this.config.maxPerTxUsd * 1_000_000));
    const maxX402Micro = BigInt(Math.round(this.config.maxX402Usdc * 1_000_000));
    const maxDailyMicro = BigInt(Math.round(this.config.maxDailyUsd * 1_000_000));
    if (micro === null) {
      fail("per_tx_cap", "invalid_input", "exact_amount could not be parsed for cap checks");
      fail("x402_cap", "invalid_input", "exact_amount could not be parsed for cap checks");
      fail("daily_cap", "invalid_input", "exact_amount could not be parsed for cap checks");
    } else {
      if (micro > maxPerTxMicro) {
        fail("per_tx_cap", "per_tx_cap_exceeded", `exact_amount exceeds MAX_PER_TX_USD ${this.config.maxPerTxUsd}`);
      } else pass("per_tx_cap");
      if (rail === "usdc_x402") {
        if (micro > maxX402Micro) {
          fail("x402_cap", "x402_cap_exceeded", `exact_amount exceeds MAX_X402_USDC ${this.config.maxX402Usdc}`);
        } else pass("x402_cap");
      } else pass("x402_cap");
      const spentToday = this.ledger.spendTodayMicroUsd(day);
      if (spentToday + micro > maxDailyMicro) {
        fail(
          "daily_cap",
          "daily_cap_exceeded",
          `spent today ${spentToday} micro-USD + this ${micro} exceeds MAX_DAILY_USD ${this.config.maxDailyUsd}`,
        );
      } else pass("daily_cap");
    }

    // ---- 13. Replay ----
    if (typeof input.nonce === "string" && this.ledger.hasNonce(input.nonce)) {
      fail("replay", "replayed_nonce", `nonce ${input.nonce} is already in the ledger`);
    } else if (typeof input.nonce === "string") pass("replay");
    else fail("replay", "invalid_input", "nonce is required");

    // ---- 14. Rail fallback ----
    let intentHash: string | null = null;
    try {
      intentHash = Gate.computeIntentHash(input);
    } catch {
      intentHash = null;
    }
    if (intentHash && this.ledger.intentDeniedOnOtherRail(intentHash, rail, nowMs)) {
      fail(
        "rail_fallback",
        "rail_fallback_attempted",
        "same intent + resource + amount was denied on another rail in the last 24h",
      );
    } else pass("rail_fallback");

    // ---- 15. Duplicate intent (same payment already pending) ----
    // Scoped to this one payment identity only: other resources and
    // amounts are unaffected. The block lifts only when the first
    // permit is recorded as settled with its transaction id, or when a
    // person lifts it. Expiry does not lift it.
    let duplicateIntentHash: string | null = null;
    try {
      duplicateIntentHash = Gate.computeDuplicateIntentHash(input);
    } catch {
      duplicateIntentHash = null;
    }
    if (micro === null) {
      fail("duplicate_intent", "invalid_input", "exact_amount could not be parsed for duplicate check");
    } else {
      const pending = this.ledger.findPendingDuplicate({
        resourceUrl: input.resource_url,
        amountMicro: micro,
        excludeNonce: input.nonce,
      });
      if (pending) {
        const expired = !(Date.parse(pending.expires_at ?? "") > nowMs);
        fail(
          "duplicate_intent",
          "duplicate_intent_pending",
          `the same resource + amount was already allowed at ${pending.timestamp} in permit ${pending.permit_hash} (decision ${pending.decision_id}) and it is not known what happened to it${expired ? "; that permit has expired, but the payment may still have gone through" : ""}. Look in the wallet for ${pending.exact_amount} ${pending.currency} to ${pending.merchant_or_recipient}, sent after that time: an older payment is another purchase. Make sure it is not for something else from the same seller at the same price. If it is there, call gate_record_settlement with its transaction id. If it is not, only a person can lift this: ${releaseCommand(this.ledger.path, pending.permit_hash!)}`,
        );
      } else pass("duplicate_intent");
    }

    // Permit hash: computed when the payload fields are strings,
    // even on deny, so the ledger row is attributable. Null only
    // when the payload cannot be formed.
    let permitHash: string | null = null;
    try {
      permitHash = Gate.computePermitHash(input);
    } catch {
      permitHash = null;
    }
    // Canonicalize check: if JCS itself throws, the payload is invalid.
    try {
      canonicalize(Gate.permitPayload(input));
    } catch {
      permitHash = null;
    }

    const denyReasons: string[] = [];
    for (const c of Object.values(checks)) {
      if (!c.pass && c.reason && !denyReasons.includes(c.reason)) {
        denyReasons.push(c.reason);
      }
    }
    const allow = denyReasons.length === 0;

    let permitReceipt: PermitReceipt | null = null;
    if (allow && permitHash) {
      permitReceipt = {
        allow: true,
        permit_hash: permitHash,
        signature: this.signPermitHash(permitHash),
        signer_pubkey: this.signerPubkeyBase64,
        issued_at: timestamp,
        expires_at: input.expires_at,
        rail: input.rail,
        network: input.network,
        merchant_or_recipient: input.merchant_or_recipient,
        exact_amount: input.exact_amount,
        currency: input.currency,
        nonce: input.nonce,
      };
    }

    const entry: LedgerEntry = {
      decision_id: decisionId,
      timestamp,
      type: "gate_check_permit",
      allow,
      deny_reasons: denyReasons,
      rail: input.rail,
      network: input.network,
      seller_id: input.seller_id,
      merchant_or_recipient: input.merchant_or_recipient,
      resource_url: input.resource_url,
      exact_amount: input.exact_amount,
      currency: input.currency,
      quote_digest: input.quote_digest,
      permit_hash: permitHash,
      intent_hash: intentHash ?? undefined,
      duplicate_intent_hash: duplicateIntentHash ?? undefined,
      expires_at: input.expires_at,
      nonce: input.nonce,
      confirmation_ref: input.confirmation_ref ?? null,
      checks,
      mode: this.config.mode,
      source: "twzrd-trust-mcp",
    };

    // Pre-execution logging: append first. If this throws, deny.
    try {
      this.ledger.append(entry);
    } catch (err) {
      return {
        decision_id: decisionId,
        timestamp,
        allow: false,
        deny_reasons: ["ledger_append_failed"],
        permit_hash: null,
        permit_receipt: null,
        checks: {
          ...checks,
          ledger: {
            pass: false,
            reason: "ledger_append_failed",
            detail: `ledger append failed: ${err instanceof Error ? err.message : String(err)}`,
          },
        },
        mode: this.config.mode,
      };
    }

    return {
      decision_id: decisionId,
      timestamp,
      allow,
      deny_reasons: denyReasons,
      permit_hash: allow ? permitHash : permitHash,
      permit_receipt: permitReceipt,
      checks,
      mode: this.config.mode,
    };
  }

  recordSettlement(input: SettlementInput): SettlementResult {
    try {
      return this.ledger.withLock(() => this.settle(input));
    } catch (err) {
      return {
        decision_id: randomUUID(),
        timestamp: new Date().toISOString(),
        recorded: false,
        still_blocked: true,
        blocked_by: null,
        blocked_since: null,
        deny_reasons: [err instanceof LedgerError ? err.code : "ledger_unreadable"],
        permit_hash: input.permit_hash,
        mode: this.config.mode,
      };
    }
  }

  private settle(input: SettlementInput): SettlementResult {
    const decisionId = randomUUID();
    const timestamp = new Date().toISOString();
    const denyReasons: string[] = [];
    const ref = String(input.settlement_ref).trim();

    const permit = this.ledger.findPermit(input.permit_hash);
    if (!permit) denyReasons.push("unknown_permit");
    else if (
      permit.exact_amount !== input.settled_amount ||
      permit.currency !== input.settled_currency
    ) {
      denyReasons.push("settlement_amount_mismatch");
    } else if (input.status === "settled") {
      if (!looksLikeRef(ref, permit) || (ref.startsWith("0x") && this.ledger.isOwnHash(ref.slice(2).toLowerCase()))) {
        denyReasons.push("settlement_ref_invalid");
      }
      else if (this.ledger.refUsedElsewhere(ref, permit)) denyReasons.push("settlement_ref_reused");
      else {
        // Leaving the date out does not undo one that was given before.
        const paidAt = [input.settled_at, ...this.ledger.datesGiven(ref)].map(latestPaidAt).find((t) => t !== null) ?? Infinity;
        if (paidAt < Date.parse(permit.timestamp)) denyReasons.push("settlement_before_permit");
      }
    }

    // An agent's "failed" or "refunded" is kept as a note. It lifts nothing.
    // Another payment for the same purchase can also be open, so ask the
    // same question the next check will ask.
    const blocking = permit
      ? this.ledger.findPendingDuplicate({
          resourceUrl: permit.resource_url!,
          amountMicro: amountToMicroUsd(permit.exact_amount!, permit.currency!),
          resolvedNow: input.status === "settled" && denyReasons.length === 0 ? input.permit_hash : undefined,
        })
      : undefined;

    const entry: LedgerEntry = {
      decision_id: decisionId,
      timestamp,
      type: "gate_record_settlement",
      permit_hash: input.permit_hash,
      settlement_ref: ref,
      settlement_status: input.status,
      settled_at: input.settled_at,
      settled_amount: input.settled_amount,
      settled_currency: input.settled_currency,
      deny_reasons: denyReasons,
      mode: this.config.mode,
      source: "twzrd-trust-mcp",
    };

    // A refused attempt is written down too, for audit.
    let written = true;
    try {
      this.ledger.append(entry);
    } catch {
      written = false;
      denyReasons.push("ledger_append_failed");
    }

    return {
      decision_id: decisionId,
      timestamp,
      recorded: denyReasons.length === 0,
      still_blocked: !written || (permit ? blocking !== undefined : null),
      blocked_by: (written && blocking?.permit_hash) || null,
      blocked_since: (written && blocking?.timestamp) || null,
      deny_reasons: denyReasons,
      permit_hash: input.permit_hash,
      mode: this.config.mode,
    };
  }

  /** Throws a LedgerError when the ledger cannot be used. */
  status(): Record<string, unknown> {
    return this.ledger.withLock(() => this.report());
  }

  private report(): Record<string, unknown> {
    const now = new Date().toISOString();
    const day = now.slice(0, 10);
    const spentMicro = this.ledger.spendTodayMicroUsd(day);
    const maxDailyMicro = BigInt(Math.round(this.config.maxDailyUsd * 1_000_000));
    return {
      mode: this.config.mode,
      max_per_tx_usd: this.config.maxPerTxUsd,
      max_x402_usdc: this.config.maxX402Usdc,
      max_daily_usd: this.config.maxDailyUsd,
      hard_max_per_tx_usd: MAX_PER_TX_USD,
      hard_max_x402_usdc: MAX_X402_USDC,
      hard_max_daily_usd: MAX_DAILY_USD,
      allowed_merchants_count: this.config.allowedMerchants.length,
      daily_spent_usd: Number(spentMicro) / 1_000_000,
      daily_spent_micro_usd: spentMicro.toString(),
      daily_remaining_usd: Number(maxDailyMicro - spentMicro) / 1_000_000,
      utc_day: day,
      signer_pubkey: this.signerPubkeyBase64,
      ledger_path: this.ledger.path,
      ledger_entries: this.ledger.readAll().length,
    };
  }
}
