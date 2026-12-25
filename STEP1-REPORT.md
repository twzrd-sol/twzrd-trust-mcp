# Step 1 — intent-scoped duplicate block (local, unreviewed)

> Changed in 0.1.1: an expired permit no longer lifts the block. Only a recorded
> outcome does. The rest of this report describes 0.1.0.

Date: 2026-12-24 ~21:31 CST. Scope of the GO: local build only.
No money, no publish, no live wiring. Held at review.

## Reproduction (before the fix)

Offline script, mock gate, fixture allowlist, $10 OpenRouter credit
attempt (stripe_spt, acct_mock_001, https://openrouter.ai/api/v1/credits):

    first attempt (fresh nonce):   allow = true   deny = []
    retry, same intent, new nonce: allow = true   deny = []
    BUG REPRODUCED: double-approve — agent would be charged twice

## After the fix

    first attempt (fresh nonce):   allow = true   deny = []
    retry, same intent, new nonce: allow = false  deny = [ 'duplicate_intent_pending' ]
    BLOCKED: duplicate-intent block is working

## What changed

New check 15, `duplicate_intent`, after replay (13) and rail-fallback (14):

- Payment identity = merchant_or_recipient + resource_url + amount
  normalized to micro-USD (`Gate.computeDuplicateIntentHash`).
  Deliberately excludes nonce, quote digest/expiry and buyer_intent
  prose — all of which change on a retry after a lost reply.
- Blocks only when an earlier ALLOW for that identity is still
  pending: no resolving settlement recorded for its permit, and its
  permit has not expired (`JsonlLedger.findPendingDuplicate`).
- Resolution: a successfully recorded settlement (settled / failed /
  refunded) lifts the block. A *denied* settlement attempt (appended
  for audit, carries deny_reasons) does not lift it.
- Expiry: once the first permit's `expires_at` passes, it no longer
  blocks.
- Scoped: different merchant, resource or amount is unaffected.
  Same-nonce retries stay with check 13 (`replayed_nonce`) — the
  duplicate scan excludes the caller's own nonce.
- Deny detail names the pending permit_hash and decision_id.
- Ledger rows now also store `duplicate_intent_hash`.

## Files changed

- `src/gate.ts` — `computeDuplicateIntentHash`, check 15, ledger field
- `src/ledger.ts` — `findPendingDuplicate`, `hasResolvingSettlement`
- `src/types.ts` — deny reason `duplicate_intent_pending`, ledger field
- `src/server.ts` — tool description lists the new check
- `tests/gate.test.ts` — 7 new tests (see below); daily-cap test now
  settles each purchase before the next, so check 15 does not mask
  the cap behaviour it tests
- `~/workspace/twzrd-trust-guardrail/SKILL.md` + `references/guardrails.md`
  — check list updated to match (15 = duplicate_intent_pending,
  ledger_append renumbered 16)

## Tests

31/31 pass (was 24), `tsc --noEmit` clean, `npm run build` clean.

New tests:
1. Fresh-nonce retry blocked while first permit pending (deny_reasons
   exactly `["duplicate_intent_pending"]`, detail names first permit).
2. Scoped: different amount and different resource pass while pending.
3. Lifts after a recorded `settled` settlement.
4. Lifts after a recorded `failed` settlement.
5. Denied (amount-mismatched) settlement does not lift the block.
6. Lifts once the first permit has expired (seeded expired allow).
7. Denied first attempt does not block the retry.

## Limits / not done

- Local mock gate only (`~/workspace/twzrd-trust-mcp`, not a git repo,
  nothing pushed). Not wired into any live path.
- Cross-rail duplicate to a *different* recipient string for the same
  merchant entity is not matched (recipient is part of the key).
- Steps 2–4 (real $5 OpenRouter top-up, publish, outside-dev
  distribution) are separate GOs, not authorized by step 1.
