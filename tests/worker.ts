// One gate process racing others for the same purchase. Waits for "go".
import { randomUUID } from "node:crypto";
import { loadConfig } from "../src/config.js";
import { Gate } from "../src/gate.js";

const gate = new Gate(
  loadConfig({ GATE_ALLOWLIST: "seller", GATE_LEDGER_PATH: process.argv[2] }),
);
process.on("message", () => {
  const expires_at = new Date(Date.now() + 600_000).toISOString();
  const quote = {
    quoted_amount: "5.00",
    quoted_currency: "USD" as const,
    quoted_merchant: "seller",
    quoted_resource_url: "https://seller.example/credits",
    quoted_expires_at: expires_at,
  };
  const result = gate.checkPermit({
    buyer_intent: "buy credits",
    rail: "stripe_card",
    network: null,
    seller_id: "seller",
    merchant_or_recipient: "seller",
    resource_url: quote.quoted_resource_url,
    exact_amount: "5.00",
    currency: "USD",
    quote_digest: Gate.computeQuoteDigest(quote),
    expires_at,
    nonce: randomUUID(),
    confirmation_ref: "user-yes-1",
    quote,
  });
  process.send?.({ allow: result.allow, reasons: result.deny_reasons });
  process.disconnect();
});
process.send?.("ready");
