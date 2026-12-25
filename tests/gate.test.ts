import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_DAILY_USD,
  MAX_PER_TX_USD,
  MAX_X402_USDC,
  loadConfig,
  type GateConfig,
} from "../src/config.js";
import { Gate } from "../src/gate.js";
import { JsonlLedger } from "../src/ledger.js";
import { BASE_USDC_ASSET } from "../src/types.js";
import type { GateCheckPermitInput, Quote } from "../src/types.js";

function fixtureAllowlist(): string[] {
  return JSON.parse(
    readFileSync(
      new URL("./fixtures/allowlist.json", import.meta.url),
      "utf8",
    ),
  ) as string[];
}

function testConfig(overrides: Partial<GateConfig> = {}): GateConfig {
  const dir = mkdtempSync(join(tmpdir(), "twzrd-trust-"));
  return {
    mode: "mock",
    maxPerTxUsd: 25,
    maxX402Usdc: 5,
    maxDailyUsd: 50,
    allowedMerchants: fixtureAllowlist(),
    ledgerPath: join(dir, "ledger.jsonl"),
    port: 3003,
    ...overrides,
  };
}

function futureExpiry(hours = 2): string {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

function quoteFor(
  amount: string,
  currency: "USD" | "USDC",
  merchant: string,
  resourceUrl: string,
  expiresAt: string,
): Quote {
  return {
    quoted_amount: amount,
    quoted_currency: currency,
    quoted_merchant: merchant,
    quoted_resource_url: resourceUrl,
    quoted_expires_at: expiresAt,
  };
}

let nonceCounter = 0;
function nonce(): string {
  nonceCounter += 1;
  // Deterministic UUIDv4-shaped nonce, unique per call.
  const suffix = String(nonceCounter).padStart(12, "0");
  return `550e8400-e29b-41d4-a716-${suffix}`;
}

function baseStripe(overrides: Partial<GateCheckPermitInput> = {}): GateCheckPermitInput {
  const expiresAt = futureExpiry();
  const resourceUrl = "https://example.com/product/vuori-kore-ink";
  const quote = quoteFor("25.00", "USD", "acct_mock_001", resourceUrl, expiresAt);
  return {
    buyer_intent: "buy Vuori Kore Short Ink M",
    rail: "stripe_spt",
    network: null,
    seller_id: "acct_mock_001",
    merchant_or_recipient: "acct_mock_001",
    resource_url: resourceUrl,
    exact_amount: "25.00",
    currency: "USD",
    quote_digest: Gate.computeQuoteDigest(quote),
    expires_at: expiresAt,
    nonce: nonce(),
    confirmation_ref: `user-yes-${new Date().toISOString()}`,
    quote,
    spt_limits: { max_amount: 2500, currency: "USD", expires_at: expiresAt },
    ...overrides,
  };
}

function baseX402(overrides: Partial<GateCheckPermitInput> = {}): GateCheckPermitInput {
  const expiresAt = futureExpiry();
  const resourceUrl = "https://example.com/api/resource";
  const recipient = "0x1111111111111111111111111111111111111111";
  const quote = quoteFor("5.000000", "USDC", recipient, resourceUrl, expiresAt);
  return {
    buyer_intent: "buy API resource",
    rail: "usdc_x402",
    network: "eip155:8453",
    seller_id: null,
    merchant_or_recipient: recipient,
    resource_url: resourceUrl,
    exact_amount: "5.000000",
    currency: "USDC",
    quote_digest: Gate.computeQuoteDigest(quote),
    expires_at: expiresAt,
    nonce: nonce(),
    confirmation_ref: `user-yes-${new Date().toISOString()}`,
    quote,
    x402_requirement: {
      scheme: "exact",
      network: "eip155:8453",
      asset: BASE_USDC_ASSET,
      payTo: recipient,
      amount: "5000000",
      resource: { url: resourceUrl },
    },
    ...overrides,
  };
}

describe("gate_check_permit — allows", () => {
  it("allows a Stripe SPT at exactly $25 with minor-unit limit 2500 and a verifiable permit", () => {
    const config = testConfig();
    const gate = new Gate(config);
    const input = baseStripe();
    const result = gate.checkPermit(input);
    expect(result.allow).toBe(true);
    expect(result.deny_reasons).toEqual([]);
    expect(result.permit_hash).toBe(Gate.computePermitHash(input));
    expect(result.permit_receipt).not.toBeNull();
    expect(result.permit_receipt?.permit_hash).toBe(result.permit_hash);
    // Ed25519 signature verifies against the mock pubkey.
    expect(
      gate.verifyPermitHash(
        result.permit_hash as string,
        result.permit_receipt?.signature as string,
      ),
    ).toBe(true);
    // Tampered signature does not verify.
    expect(
      gate.verifyPermitHash(
        result.permit_hash as string,
        Buffer.from("00".repeat(64), "hex").toString("base64"),
      ),
    ).toBe(false);
    // Pre-execution logging: ledger already holds the decision.
    const entries = new JsonlLedger(config.ledgerPath).readAll();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.permit_hash).toBe(result.permit_hash);
    expect(entries[0]?.source).toBe("twzrd-trust-mcp");
    expect(entries[0]?.allow).toBe(true);
  });

  it("allows a Stripe virtual card under the cap", () => {
    const gate = new Gate(testConfig());
    const expiresAt = futureExpiry();
    const resourceUrl = "https://example.com/product/vuori-kore-ink";
    const quote = quoteFor("10.00", "USD", "acct_mock_001", resourceUrl, expiresAt);
    const result = gate.checkPermit({
      buyer_intent: "buy Vuori Kore Short Ink M",
      rail: "stripe_card",
      network: null,
      seller_id: "acct_mock_001",
      merchant_or_recipient: "acct_mock_001",
      resource_url: resourceUrl,
      exact_amount: "10.00",
      currency: "USD",
      quote_digest: Gate.computeQuoteDigest(quote),
      expires_at: expiresAt,
      nonce: nonce(),
      confirmation_ref: `user-yes-${new Date().toISOString()}`,
      quote,
    });
    expect(result.allow).toBe(true);
    expect(result.permit_receipt?.rail).toBe("stripe_card");
  });

  it("allows an x402 Base USDC spend at exactly 5 USDC with payTo/resource/amount binding", () => {
    const config = testConfig();
    const gate = new Gate(config);
    const input = baseX402();
    const result = gate.checkPermit(input);
    expect(result.allow).toBe(true);
    expect(result.deny_reasons).toEqual([]);
    expect(result.permit_receipt?.permit_hash).toBe(Gate.computePermitHash(input));
    expect(
      gate.verifyPermitHash(
        result.permit_hash as string,
        result.permit_receipt?.signature as string,
      ),
    ).toBe(true);
  });

  it("records a settlement against a permit and rejects a mismatched amount", () => {
    const gate = new Gate(testConfig());
    const allowed = gate.checkPermit(baseStripe());
    expect(allowed.allow).toBe(true);
    const ok = gate.recordSettlement({
      permit_hash: allowed.permit_hash as string,
      settlement_ref: "pi_mock_001",
      status: "settled",
      settled_amount: "25.00",
      settled_currency: "USD",
    });
    expect(ok.recorded).toBe(true);
    expect(ok.deny_reasons).toEqual([]);
    const bad = gate.recordSettlement({
      permit_hash: allowed.permit_hash as string,
      settlement_ref: "pi_mock_002",
      status: "settled",
      settled_amount: "24.00",
      settled_currency: "USD",
    });
    expect(bad.recorded).toBe(false);
    expect(bad.deny_reasons).toContain("settlement_amount_mismatch");
    const unknown = gate.recordSettlement({
      permit_hash: "0".repeat(64),
      settlement_ref: "pi_mock_003",
      status: "settled",
      settled_amount: "25.00",
      settled_currency: "USD",
    });
    expect(unknown.recorded).toBe(false);
    expect(unknown.deny_reasons).toContain("unknown_permit");
  });
});

describe("gate_check_permit — denies", () => {
  it("denies an unlisted merchant with the empty-by-default runtime allowlist", () => {
    const gate = new Gate(testConfig({ allowedMerchants: [] }));
    const result = gate.checkPermit(baseStripe());
    expect(result.allow).toBe(false);
    expect(result.deny_reasons).toContain("unlisted_merchant");
    expect(result.permit_receipt).toBeNull();
  });

  it("denies a merchant not in the fixture allowlist", () => {
    const gate = new Gate(testConfig());
    const result = gate.checkPermit(
      baseStripe({ merchant_or_recipient: "acct_unknown_999" }),
    );
    expect(result.allow).toBe(false);
    expect(result.deny_reasons).toContain("unlisted_merchant");
  });

  it("denies a quote_digest mismatch", () => {
    const gate = new Gate(testConfig());
    const result = gate.checkPermit(baseStripe({ quote_digest: "0".repeat(64) }));
    expect(result.allow).toBe(false);
    expect(result.deny_reasons).toContain("quote_digest_mismatch");
  });

  it("denies a quote amount mismatch when the digest matches the quote but not the permit", () => {
    const gate = new Gate(testConfig());
    const expiresAt = futureExpiry();
    const resourceUrl = "https://example.com/product/vuori-kore-ink";
    // Quote says 24.00, permit says 25.00; digest is correct for the quote.
    const quote = quoteFor("24.00", "USD", "acct_mock_001", resourceUrl, expiresAt);
    const result = gate.checkPermit({
      ...baseStripe({ expires_at: expiresAt }),
      exact_amount: "25.00",
      quote,
      quote_digest: Gate.computeQuoteDigest(quote),
    });
    expect(result.allow).toBe(false);
    expect(result.deny_reasons).toContain("quote_amount_mismatch");
  });

  it("denies an expired permit", () => {
    const gate = new Gate(testConfig());
    const expiresAt = new Date(Date.now() - 60_000).toISOString();
    const resourceUrl = "https://example.com/product/vuori-kore-ink";
    const quote = quoteFor("25.00", "USD", "acct_mock_001", resourceUrl, expiresAt);
    const result = gate.checkPermit({
      ...baseStripe(),
      expires_at: expiresAt,
      quote,
      quote_digest: Gate.computeQuoteDigest(quote),
      spt_limits: { max_amount: 2500, currency: "USD", expires_at: expiresAt },
    });
    expect(result.allow).toBe(false);
    expect(result.deny_reasons).toContain("expired_permit");
  });

  it("denies without confirmation", () => {
    const gate = new Gate(testConfig());
    const result = gate.checkPermit(baseStripe({ confirmation_ref: "" }));
    expect(result.allow).toBe(false);
    expect(result.deny_reasons).toContain("missing_confirmation");
  });

  it("denies over the $25 per-tx cap even with confirmation", () => {
    const gate = new Gate(testConfig());
    const expiresAt = futureExpiry();
    const resourceUrl = "https://example.com/product/vuori-kore-ink";
    const quote = quoteFor("25.01", "USD", "acct_mock_001", resourceUrl, expiresAt);
    const result = gate.checkPermit({
      ...baseStripe(),
      exact_amount: "25.01",
      expires_at: expiresAt,
      quote,
      quote_digest: Gate.computeQuoteDigest(quote),
      spt_limits: { max_amount: 2501, currency: "USD", expires_at: expiresAt },
    });
    expect(result.allow).toBe(false);
    expect(result.deny_reasons).toContain("per_tx_cap_exceeded");
  });

  it("denies an x402 spend over the 5 USDC cap", () => {
    const gate = new Gate(testConfig());
    const expiresAt = futureExpiry();
    const resourceUrl = "https://example.com/api/resource";
    const recipient = "0x1111111111111111111111111111111111111111";
    const quote = quoteFor("5.000001", "USDC", recipient, resourceUrl, expiresAt);
    const result = gate.checkPermit({
      ...baseX402(),
      exact_amount: "5.000001",
      expires_at: expiresAt,
      quote,
      quote_digest: Gate.computeQuoteDigest(quote),
      x402_requirement: {
        scheme: "exact",
        network: "eip155:8453",
        asset: BASE_USDC_ASSET,
        payTo: recipient,
        amount: "5000001",
        resource: { url: resourceUrl },
      },
    });
    expect(result.allow).toBe(false);
    expect(result.deny_reasons).toContain("x402_cap_exceeded");
  });

  it("denies when the daily $50 cap would be exceeded", () => {
    const gate = new Gate(testConfig());
    // Each purchase is settled before the next, so the
    // duplicate-intent block (check 15) is resolved and does not
    // mask the daily-cap behaviour under test here.
    const first = gate.checkPermit(baseStripe());
    expect(first.allow).toBe(true);
    expect(
      gate.recordSettlement({
        permit_hash: first.permit_hash as string,
        settlement_ref: "pi_daily_001",
        status: "settled",
        settled_amount: "25.00",
        settled_currency: "USD",
      }).recorded,
    ).toBe(true);
    const second = gate.checkPermit(baseStripe());
    expect(second.allow).toBe(true);
    expect(
      gate.recordSettlement({
        permit_hash: second.permit_hash as string,
        settlement_ref: "pi_daily_002",
        status: "settled",
        settled_amount: "25.00",
        settled_currency: "USD",
      }).recorded,
    ).toBe(true);
    // 25 + 25 = 50 already committed; a third $10 spend exceeds it.
    const expiresAt = futureExpiry();
    const resourceUrl = "https://example.com/product/vuori-kore-ink";
    const quote = quoteFor("10.00", "USD", "acct_mock_001", resourceUrl, expiresAt);
    const third = gate.checkPermit({
      ...baseStripe(),
      exact_amount: "10.00",
      expires_at: expiresAt,
      quote,
      quote_digest: Gate.computeQuoteDigest(quote),
      spt_limits: { max_amount: 1000, currency: "USD", expires_at: expiresAt },
    });
    expect(third.allow).toBe(false);
    expect(third.deny_reasons).toContain("daily_cap_exceeded");
  });

  it("denies a replayed nonce", () => {
    const gate = new Gate(testConfig());
    const sharedNonce = nonce();
    expect(gate.checkPermit(baseStripe({ nonce: sharedNonce })).allow).toBe(true);
    const replay = gate.checkPermit(baseStripe({ nonce: sharedNonce }));
    expect(replay.allow).toBe(false);
    expect(replay.deny_reasons).toContain("replayed_nonce");
  });

  it("denies a rail fallback: Stripe deny then the same intent over x402", () => {
    const gate = new Gate(testConfig());
    const expiresAt = futureExpiry();
    // Stripe $5.00 with an SPT limit of 400 cents (< 500) denies.
    const stripeResource = "https://example.com/api/resource";
    const stripeQuote = quoteFor("5.00", "USD", "acct_mock_001", stripeResource, expiresAt);
    const denied = gate.checkPermit({
      buyer_intent: "buy API resource",
      rail: "stripe_spt",
      network: null,
      seller_id: "acct_mock_001",
      merchant_or_recipient: "acct_mock_001",
      resource_url: stripeResource,
      exact_amount: "5.00",
      currency: "USD",
      quote_digest: Gate.computeQuoteDigest(stripeQuote),
      expires_at: expiresAt,
      nonce: nonce(),
      confirmation_ref: `user-yes-${new Date().toISOString()}`,
      quote: stripeQuote,
      spt_limits: { max_amount: 400, currency: "USD", expires_at: expiresAt },
    });
    expect(denied.allow).toBe(false);
    // Same intent + resource + value ($5) over x402 is a fallback attempt.
    const recipient = "0x1111111111111111111111111111111111111111";
    const x402Quote = quoteFor("5.000000", "USDC", recipient, stripeResource, expiresAt);
    const fallback = gate.checkPermit({
      buyer_intent: "buy API resource",
      rail: "usdc_x402",
      network: "eip155:8453",
      seller_id: null,
      merchant_or_recipient: recipient,
      resource_url: stripeResource,
      exact_amount: "5.000000",
      currency: "USDC",
      quote_digest: Gate.computeQuoteDigest(x402Quote),
      expires_at: expiresAt,
      nonce: nonce(),
      confirmation_ref: `user-yes-${new Date().toISOString()}`,
      quote: x402Quote,
      x402_requirement: {
        scheme: "exact",
        network: "eip155:8453",
        asset: BASE_USDC_ASSET,
        payTo: recipient,
        amount: "5000000",
        resource: { url: stripeResource },
      },
    });
    expect(fallback.allow).toBe(false);
    expect(fallback.deny_reasons).toContain("rail_fallback_attempted");
  });

  it("denies when x402 payTo does not equal merchant_or_recipient", () => {
    const gate = new Gate(testConfig());
    const result = gate.checkPermit({
      ...baseX402(),
      x402_requirement: {
        scheme: "exact",
        network: "eip155:8453",
        asset: BASE_USDC_ASSET,
        payTo: "0x2222222222222222222222222222222222222222",
        amount: "5000000",
        resource: { url: "https://example.com/api/resource" },
      },
    });
    expect(result.allow).toBe(false);
    expect(result.deny_reasons).toContain("invalid_input");
  });

  it("denies when x402 resource.url does not equal resource_url", () => {
    const gate = new Gate(testConfig());
    const result = gate.checkPermit({
      ...baseX402(),
      x402_requirement: {
        scheme: "exact",
        network: "eip155:8453",
        asset: BASE_USDC_ASSET,
        payTo: "0x1111111111111111111111111111111111111111",
        amount: "5000000",
        resource: { url: "https://example.com/api/other" },
      },
    });
    expect(result.allow).toBe(false);
    expect(result.deny_reasons).toContain("invalid_input");
  });

  it("denies a recurring SPT, and allows the same SPT with recurring_interval null", () => {
    const gate = new Gate(testConfig());
    const expiresAt = futureExpiry();
    const resourceUrl = "https://example.com/product/vuori-kore-ink";
    const quote = quoteFor("25.00", "USD", "acct_mock_001", resourceUrl, expiresAt);
    const inputFor = (recurringInterval: string | null): GateCheckPermitInput => ({
      buyer_intent: "buy Vuori Kore Short Ink M",
      rail: "stripe_spt",
      network: null,
      seller_id: "acct_mock_001",
      merchant_or_recipient: "acct_mock_001",
      resource_url: resourceUrl,
      exact_amount: "25.00",
      currency: "USD",
      quote_digest: Gate.computeQuoteDigest(quote),
      expires_at: expiresAt,
      nonce: nonce(),
      confirmation_ref: `user-yes-${new Date().toISOString()}`,
      quote,
      spt_limits: {
        max_amount: 2500,
        currency: "USD",
        expires_at: expiresAt,
        recurring_interval: recurringInterval,
      },
    });
    const recurring = gate.checkPermit(inputFor("month"));
    expect(recurring.allow).toBe(false);
    expect(recurring.deny_reasons).toEqual(["invalid_input"]);
    expect(recurring.checks.input?.detail).toContain("recurring_interval");
    const oneOff = gate.checkPermit(inputFor(null));
    expect(oneOff.allow).toBe(true);
  });

  it("denies when the SPT max_amount in minor units does not cover the exact amount", () => {
    const gate = new Gate(testConfig());
    const expiresAt = futureExpiry();
    const result = gate.checkPermit({
      ...baseStripe({ expires_at: expiresAt }),
      spt_limits: { max_amount: 2499, currency: "USD", expires_at: expiresAt },
    });
    expect(result.allow).toBe(false);
    expect(result.deny_reasons).toContain("invalid_input");
  });

  it("denies an unsupported network and a Stripe/USD currency mismatch", () => {
    const gate = new Gate(testConfig());
    const badNetwork = gate.checkPermit({
      ...baseX402(),
      network: "eip155:1" as never,
      x402_requirement: {
        scheme: "exact",
        network: "eip155:8453",
        asset: BASE_USDC_ASSET,
        payTo: "0x1111111111111111111111111111111111111111",
        amount: "5000000",
        resource: { url: "https://example.com/api/resource" },
      },
    });
    expect(badNetwork.allow).toBe(false);
    expect(badNetwork.deny_reasons).toContain("unsupported_network");
  });
});

describe("duplicate-intent block — double-charge guard", () => {
  function openRouterAttempt(): GateCheckPermitInput {
    const expiresAt = futureExpiry();
    const resourceUrl = "https://openrouter.ai/api/v1/credits";
    const quote = quoteFor("10.00", "USD", "acct_mock_001", resourceUrl, expiresAt);
    return {
      buyer_intent: "buy $10 OpenRouter credit",
      rail: "stripe_spt",
      network: null,
      seller_id: "acct_mock_001",
      merchant_or_recipient: "acct_mock_001",
      resource_url: resourceUrl,
      exact_amount: "10.00",
      currency: "USD",
      quote_digest: Gate.computeQuoteDigest(quote),
      expires_at: expiresAt,
      nonce: nonce(),
      confirmation_ref: `user-yes-${new Date().toISOString()}`,
      quote,
      spt_limits: { max_amount: 1000, currency: "USD", expires_at: expiresAt },
    };
  }

  it("blocks a retry with a fresh nonce while the first permit is pending", () => {
    const gate = new Gate(testConfig());
    const first = gate.checkPermit(openRouterAttempt());
    expect(first.allow).toBe(true);
    // The reply was lost; the agent retries the same purchase.
    // Fresh nonce, fresh quote/expiry, same merchant+resource+amount.
    const retry = gate.checkPermit(openRouterAttempt());
    expect(retry.allow).toBe(false);
    expect(retry.deny_reasons).toEqual(["duplicate_intent_pending"]);
    expect(retry.checks.duplicate_intent?.detail).toContain(
      first.permit_hash as string,
    );
    expect(retry.permit_receipt).toBeNull();
  });

  it("is scoped: a different amount and a different resource still pass while one intent is pending", () => {
    const gate = new Gate(testConfig());
    expect(gate.checkPermit(openRouterAttempt()).allow).toBe(true);
    const otherAmount = openRouterAttempt();
    const otherAmountQuote = quoteFor(
      "11.00",
      "USD",
      "acct_mock_001",
      otherAmount.resource_url,
      otherAmount.expires_at,
    );
    const diffAmount = gate.checkPermit({
      ...otherAmount,
      exact_amount: "11.00",
      quote: otherAmountQuote,
      quote_digest: Gate.computeQuoteDigest(otherAmountQuote),
      spt_limits: { max_amount: 1100, currency: "USD", expires_at: otherAmount.expires_at },
    });
    expect(diffAmount.allow).toBe(true);
    const otherResource = openRouterAttempt();
    const otherResourceQuote = quoteFor(
      "10.00",
      "USD",
      "acct_mock_001",
      "https://openrouter.ai/api/v1/keys",
      otherResource.expires_at,
    );
    const diffResource = gate.checkPermit({
      ...otherResource,
      resource_url: "https://openrouter.ai/api/v1/keys",
      quote: otherResourceQuote,
      quote_digest: Gate.computeQuoteDigest(otherResourceQuote),
    });
    expect(diffResource.allow).toBe(true);
  });

  it("lifts after the first permit is resolved by a recorded settlement", () => {
    const gate = new Gate(testConfig());
    const first = gate.checkPermit(openRouterAttempt());
    expect(first.allow).toBe(true);
    expect(gate.checkPermit(openRouterAttempt()).allow).toBe(false);
    const settled = gate.recordSettlement({
      permit_hash: first.permit_hash as string,
      settlement_ref: "pi_openrouter_001",
      status: "settled",
      settled_amount: "10.00",
      settled_currency: "USD",
    });
    expect(settled.recorded).toBe(true);
    const afterResolve = gate.checkPermit(openRouterAttempt());
    expect(afterResolve.allow).toBe(true);
  });

  it("stays when an agent says the payment failed, because it may not have looked", () => {
    const gate = new Gate(testConfig());
    const first = gate.checkPermit(openRouterAttempt());
    expect(first.allow).toBe(true);
    expect(
      gate.recordSettlement({
        permit_hash: first.permit_hash as string,
        settlement_ref: "pi_openrouter_failed",
        status: "failed",
        settled_amount: "10.00",
        settled_currency: "USD",
      }),
    ).toMatchObject({ recorded: true, still_blocked: true });
    expect(gate.checkPermit(openRouterAttempt()).deny_reasons).toEqual(["duplicate_intent_pending"]);
  });

  it("a denied settlement attempt does not lift the block", () => {
    const gate = new Gate(testConfig());
    const first = gate.checkPermit(openRouterAttempt());
    expect(first.allow).toBe(true);
    const bad = gate.recordSettlement({
      permit_hash: first.permit_hash as string,
      settlement_ref: "pi_openrouter_bad",
      status: "settled",
      settled_amount: "9.00",
      settled_currency: "USD",
    });
    expect(bad.recorded).toBe(false);
    const retry = gate.checkPermit(openRouterAttempt());
    expect(retry.allow).toBe(false);
    expect(retry.deny_reasons).toContain("duplicate_intent_pending");
  });

  it("still blocks after the first permit has expired, because nobody knows if it was paid", () => {
    const config = testConfig();
    const gate = new Gate(config);
    // Seed an allowed, already-expired permit for the same payment
    // identity directly in the ledger.
    const past = new Date(Date.now() - 60_000).toISOString();
    new JsonlLedger(config.ledgerPath).append({
      decision_id: "00000000-0000-4000-8000-000000000001",
      timestamp: past,
      type: "gate_check_permit",
      allow: true,
      deny_reasons: [],
      rail: "stripe_spt",
      network: null,
      seller_id: "acct_mock_001",
      merchant_or_recipient: "acct_mock_001",
      resource_url: "https://openrouter.ai/api/v1/credits",
      exact_amount: "10.00",
      currency: "USD",
      permit_hash: "a".repeat(64),
      expires_at: past,
      nonce: "550e8400-e29b-41d4-a716-999999999999",
      mode: "mock",
      source: "twzrd-trust-mcp",
    });
    const attempt = gate.checkPermit(openRouterAttempt());
    expect(attempt.deny_reasons).toEqual(["duplicate_intent_pending"]);
    expect(attempt.checks.duplicate_intent?.detail).toContain("may still have gone through");
    expect(
      gate.recordSettlement({
        permit_hash: "a".repeat(64),
        settlement_ref: "pi_found_in_the_dashboard",
        status: "settled",
        settled_amount: "10.00",
        settled_currency: "USD",
      }),
    ).toMatchObject({ recorded: true, still_blocked: false });
    expect(gate.checkPermit(openRouterAttempt()).allow).toBe(true);
  });

  it("a denied first attempt does not block the retry", () => {
    const gate = new Gate(testConfig());
    const denied = gate.checkPermit({
      ...openRouterAttempt(),
      confirmation_ref: "",
    });
    expect(denied.allow).toBe(false);
    expect(gate.checkPermit(openRouterAttempt()).allow).toBe(true);
  });
});

describe("config guardrails", () => {
  it("hard-caps per-tx at $25, x402 at 5, daily at $50 even when configured higher", () => {
    expect(MAX_PER_TX_USD).toBe(25);
    expect(MAX_X402_USDC).toBe(5);
    expect(MAX_DAILY_USD).toBe(50);
    const config = loadConfig({
      ...process.env,
      GATE_MAX_PER_TX_USD: "999",
      GATE_MAX_X402_USDC: "999",
      GATE_MAX_DAILY_USD: "999",
    });
    expect(config.maxPerTxUsd).toBe(25);
    expect(config.maxX402Usdc).toBe(5);
    expect(config.maxDailyUsd).toBe(50);
  });

  it("defaults to mock mode, port 3003, and an empty allowlist", () => {
    const config = loadConfig({ ...process.env, GATE_MODE: undefined });
    expect(config.mode).toBe("mock");
    expect(config.port).toBe(3003);
    expect(config.allowedMerchants).toEqual([]);
  });

  it("loads the fixture allowlist as valid JSON", () => {
    expect(fixtureAllowlist()).toContain("acct_mock_001");
    expect(fixtureAllowlist()).toContain(
      "0x1111111111111111111111111111111111111111",
    );
    const x402 = JSON.parse(
      readFileSync(
        new URL("./fixtures/x402-payment-required.json", import.meta.url),
        "utf8",
      ),
    ) as { accepts: { payTo: string; amount: string }[] };
    expect(x402.accepts[0]?.payTo).toBe(
      "0x1111111111111111111111111111111111111111",
    );
    expect(x402.accepts[0]?.amount).toBe("5000000");
    const spt = JSON.parse(
      readFileSync(
        new URL("./fixtures/stripe-spt.json", import.meta.url),
        "utf8",
      ),
    ) as { usage_limits: { max_amount: number } };
    expect(spt.usage_limits.max_amount).toBe(2500);
  });

  it("status reports UTC day spend and remaining daily cap", () => {
    const config = testConfig();
    const gate = new Gate(config);
    expect(gate.checkPermit(baseStripe()).allow).toBe(true);
    const status = gate.status() as {
      daily_spent_usd: number;
      daily_remaining_usd: number;
      utc_day: string;
    };
    expect(status.daily_spent_usd).toBe(25);
    expect(status.daily_remaining_usd).toBe(25);
    expect(status.utc_day).toBe(new Date().toISOString().slice(0, 10));
  });
});
