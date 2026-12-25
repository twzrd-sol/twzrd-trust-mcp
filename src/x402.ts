/**
 * Turns the payment option a seller sends into the full gate input.
 *
 * An agent copies the option as it is. Everything the gate can work
 * out for itself is worked out here: a language model cannot compute
 * a SHA-256, and it gets unit conversions and random ids wrong.
 * This only builds the input. Every check still happens in the gate.
 */
import { randomUUID } from "node:crypto";
import { sha256CanonicalHex } from "./canonical.js";
import type { GateCheckPermitInput, Network } from "./types.js";

/** How long a permit made this way lasts. Expiry never lifts the duplicate block. */
export const PERMIT_SECONDS = 300;

export interface X402Purchase {
  buying: string;
  resource_url: string;
  payment_option: {
    scheme: "exact";
    network: Network;
    asset: string;
    payTo: string;
    amount: string;
  };
  approval?: string;
}

/** Millionths to USDC: "10000" is "0.010000". Anything else is passed on for the gate to refuse. */
export function usdcFromMillionths(amount: string): string {
  if (!/^\d+$/.test(amount)) return amount;
  const digits = amount.padStart(7, "0");
  return `${digits.slice(0, -6)}.${digits.slice(-6)}`;
}

export function permitInputFor(p: X402Purchase, nowMs = Date.now()): GateCheckPermitInput {
  const { scheme, network, asset, payTo, amount } = p.payment_option;
  const exact_amount = usdcFromMillionths(amount);
  const expires_at = new Date(nowMs + PERMIT_SECONDS * 1000).toISOString();
  const quote = {
    quoted_amount: exact_amount,
    quoted_currency: "USDC" as const,
    quoted_merchant: payTo,
    quoted_resource_url: p.resource_url,
    quoted_expires_at: expires_at,
  };
  const approval = p.approval?.trim();
  return {
    buyer_intent: p.buying,
    rail: "usdc_x402",
    network,
    seller_id: null,
    merchant_or_recipient: payTo,
    resource_url: p.resource_url,
    exact_amount,
    currency: "USDC",
    quote_digest: sha256CanonicalHex(quote),
    expires_at,
    nonce: randomUUID(),
    // Without an approval this stays empty, which the gate refuses.
    confirmation_ref: approval ? `user-yes-${approval}` : "",
    quote,
    x402_requirement: { scheme, network, asset, payTo, amount, resource: { url: p.resource_url } },
  };
}
