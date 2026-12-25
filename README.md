# twzrd-trust-mcp

Unified preflight spend gate and cryptographic permit layer
covering Stripe (Agentic Commerce Protocol / Shared Payment
Tokens and virtual cards) and Crypto (USDC over x402 V2 on
Base and Solana).

Pattern B — local TypeScript Streamable HTTP MCP server on
port 3003, mock mode by default, append-before-execute
fail-closed JSONL ledger (`source: "twzrd-trust-mcp"`).

Pattern A — the credential-free skill — is the companion
`twzrd-trust-guardrail` skill.

## Tools

- `gate_status` — config, mode, clamps, daily spend (UTC day),
  ledger path/count, signer pubkey. Read-only.
- `gate_check_permit` — run the 16-check order (including
  check 15, `duplicate_intent`: a second allow for the same
  merchant + resource + amount is denied with
  `duplicate_intent_pending` while the first permit is still
  pending) and, on allow, issue a signed permit receipt
  (`permit_hash` + Ed25519 signature). Logs the decision to
  the ledger BEFORE returning. A deny never executes.
- `gate_record_settlement` — record a settlement outcome
  against a permit hash. Amount/currency must match the
  permit exactly.

## Hard clamps (never raisable by config)

- `MAX_PER_TX_USD = 25` — every rail.
- `MAX_X402_USDC = 5` — `usdc_x402` only.
- `MAX_DAILY_USD = 50` — combined across rails, UTC day.

Env can only lower a cap; anything above is clamped down.
A valid `confirmation_ref` does not override a clamp.

## Allowlist

Empty by default — unlisted merchant/recipient fails closed
with `unlisted_merchant`. Set `GATE_ALLOWLIST` (comma-separated)
or `GATE_ALLOWLIST_PATH` (JSON array file) to add merchants.
Test sellers live only in `tests/fixtures/allowlist.json`,
never in runtime defaults.

## Quote verification

The `quote` object is required on `gate_check_permit`. The
gate verifies `SHA256(JCS(quote)) == quote_digest` and that
the quote's amount, currency, merchant, resource, and expiry
equal the permit fields, pre-execution, before issuing any
signed permit.

## Permit hash

JCS (RFC 8785) canonical JSON, UTF-8, SHA-256 hex over
buyer intent, rail, network CAIP-2 ID (crypto) or seller ID
(Stripe), merchant/recipient, resource URL, exact amount,
currency, quote digest, expiry, nonce. See
`../twzrd-trust-guardrail/references/permit-schema.md`.

The mock Ed25519 key is ephemeral, generated at startup,
memory-only, never persisted. Dev signature only.

## x402 V2 binding

`accepts[].payTo == merchant_or_recipient` and
`resource.url == resource_url`, amount in 1e6 atomic units.
Scheme must be `"exact"`, asset must be the USDC contract /
mint for the network.

## Stripe SPT binding

`usage_limits.max_amount` in minor units
(`exact_amount * 100` cents for USD) must cover the exact
amount; currency and expiry must cover the permit.

## Run (mock, offline)

```bash
npm install
npm run typecheck
npm test
npm run build
npm start  # http://127.0.0.1:3003/mcp
```

No live Stripe keys, OAuth tokens, or wallet signers.
Nothing here touches release branches `0.20.1` / `0.2.0`
or any security-remediation branch.
