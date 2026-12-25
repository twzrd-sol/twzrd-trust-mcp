# twzrd-trust-mcp

A small server your agent asks before it pays. It checks the quote, a list of
sellers you trust and your spending limits. Then it remembers what it allowed, so a
retry after a lost reply is refused instead of charged twice.

It runs on your computer and never pays, holds a wallet key or contacts a seller.
It answers yes or no, and your agent has to respect the answer. An agent that can
use the wallet without asking can still pay twice.

## Start it

Needs Node 22.9 or newer.

```sh
GATE_ALLOWLIST=acct_your_seller npx twzrd-trust-mcp
```

It listens on `http://127.0.0.1:3003/mcp`. Add that address to your agent as a
Streamable HTTP MCP server. With no `GATE_ALLOWLIST`, every payment is refused.

## The three tools

| Tool | What it does |
|---|---|
| `gate_check_permit` | Checks one payment and answers allow or deny. Call it before paying |
| `gate_record_settlement` | Records what happened: `settled`, `failed` or `refunded` |
| `gate_status` | Shows limits, today's spending and where the record is kept |

Call `gate_check_permit`, pay only if `allow` is true, then call
`gate_record_settlement`.

## How it stops a second payment

Once a payment is allowed, another one for the same resource and amount is refused
with `duplicate_intent_pending` until an outcome is recorded. A new nonce, a new quote
or different wording does not get past this. Neither does waiting for the first permit
to expire, or switching to a card, another network or another seller address.

Small differences in how the resource address is written do not matter either: letter
case in the host name, `:443`, a `#` part, a slash at the end or the order of the query
parameters.

If the reply is lost, look in the wallet or ask the seller first. Then record what
you found. **A timeout is not a failed payment.** Recording `failed` allows the
payment again, and the gate cannot check whether you are right.

The answer is also no when:

- the record file is damaged (`ledger_unreadable`). A damaged line may be a payment
  that was allowed. Check the wallet for it before you repair or remove the line.
- another gate process is holding the record for more than two seconds
  (`ledger_locked`). If none is running, delete the `.lock` file it names. Deleting it
  while a gate is using it also gives this answer.

## What it can check

| Payment | Networks | Most per payment |
|---|---|---|
| Stripe shared payment token or virtual card | none | $25 |
| USDC over x402, `exact` scheme | Base, Solana | $5 |

All payments together are limited to $50 per UTC day. You can lower these limits but
not raise them.

It does not support other networks or tokens. That includes stablecoin payments on
Tempo, so it cannot check an OpenRouter top-up paid that way.

## Settings

| Variable | Default |
|---|---|
| `GATE_ALLOWLIST` | empty: comma-separated seller ids or addresses |
| `GATE_ALLOWLIST_PATH` | none: a JSON file with a list of them |
| `GATE_MAX_PER_TX_USD`, `GATE_MAX_X402_USDC`, `GATE_MAX_DAILY_USD` | 25, 5, 50 |
| `GATE_LEDGER_PATH` | `~/.twzrd/trust-mcp/ledger.jsonl` |
| `PORT` | 3003 |

Every gate that guards the same wallet must use the same record file, on a local
disk. Deleting it forgets every payment.

## Limits

- A retry at a different price, or with a different path or query value in the
  resource address, counts as a new payment. If a seller adds a fee for one way of
  paying, switching to it changes the price.
- Two sellers that use the same resource address and price block each other until the
  first outcome is recorded.
- An allowed payment counts toward the daily limit even if it later failed or was
  refunded.
- After `settled` is recorded, the same purchase is allowed again. The gate cannot
  tell a second purchase from an agent that forgot the first.
- `confirmation_ref` is taken on trust. The gate does not check that a person agreed.
- Permits are signed with a key made when the server starts and lost when it stops.
  Use them to match a permit to this run, not as lasting proof.
- It has been tested with made-up payments only.

## What is checked

In order: input, confirmation, expiry, payment type, network, currency, allowlist,
quote digest, quote match, per-payment limit, x402 limit, daily limit, reused nonce,
the same purchase refused on another payment type in the last 24 hours, and duplicate
payment. The decision is written to disk before the answer is given.

- `quote_digest` is the SHA-256 of the quote as RFC 8785 canonical JSON. The quote's
  amount, currency, seller, resource and expiry must equal the payment's.
- For x402, `payTo` must equal `merchant_or_recipient`, `resource.url` must equal
  `resource_url`, and `amount` is in millionths of a USDC.
- For a Stripe token, `max_amount` is in cents and must cover the amount. Recurring
  tokens are refused.

## Changes in 0.1.1

- Payments in USDC on Base work. 0.1.0 expected a wrong token address and refused
  every one.
- An expired permit no longer allows the same payment again.
- Neither does writing the resource address another way, or paying the same seller by
  card or on another network.
- Several gate processes can no longer allow the same payment at once.
- A damaged or incomplete record now stops payments. 0.1.0 skipped it.
- `npx twzrd-trust-mcp` starts the server.
- The record file moved from `./data/ledger.jsonl` to your home folder. To keep using
  the old one, set `GATE_LEDGER_PATH`.
- A mistyped limit is now an error. 0.1.0 used the highest limit instead.
- `gate_status` shows the key that signs permits, and requests addressed to another
  host name are refused.

## Work on it

```sh
npm ci
npm run typecheck
npm test
npm run build
```

## License

MIT. See `LICENSE`.
