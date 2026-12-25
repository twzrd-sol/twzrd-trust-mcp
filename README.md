# twzrd-trust-mcp

A small server your agent asks before it pays. It checks the quote, a list of
sellers you trust and your spending limits. Then it remembers what it allowed, so a
retry after a lost reply is refused instead of charged twice.

It runs on your computer and never pays, holds a wallet key or contacts a seller.
It answers yes or no, and your agent has to respect the answer. An agent that can
use the wallet without asking can still pay twice.

## Set it up

Needs Node 22.9 or newer. In Claude Code, with the address or id of a seller you
trust:

```sh
claude mcp add payment-gate -e GATE_ALLOWLIST=0xYourSeller -- npx -y twzrd-trust-mcp --stdio
```

For any other agent that starts MCP servers itself:

```json
{
  "mcpServers": {
    "payment-gate": {
      "command": "npx",
      "args": ["-y", "twzrd-trust-mcp", "--stdio"],
      "env": { "GATE_ALLOWLIST": "0xYourSeller" }
    }
  }
}
```

Separate several sellers with commas. With no `GATE_ALLOWLIST`, every payment is
refused. Then tell your agent, for example in `CLAUDE.md` or `AGENTS.md`: "Before you
pay for anything, ask payment-gate. If it says no, do not pay."

To run it as a server instead, start `npx twzrd-trust-mcp` and connect to
`http://127.0.0.1:3003/mcp` over Streamable HTTP.

## The tools

| Tool | What it does |
|---|---|
| `gate_check_x402` | Asks about a seller that answered `402 Payment Required` |
| `gate_check_permit` | Asks about a Stripe card or shared payment token |
| `gate_record_settlement` | Records what happened: `settled`, `failed` or `refunded` |
| `gate_status` | Shows limits, today's spending and where the record is kept |

For x402 the agent copies one entry of the seller's `accepts` list as it is:

```json
{
  "buying": "one weather report",
  "resource_url": "https://seller.example/weather",
  "payment_option": {
    "scheme": "exact",
    "network": "eip155:8453",
    "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "payTo": "0xYourSeller",
    "amount": "20000"
  },
  "approval": "yes, buy it"
}
```

`approval` is what you said. Without it the answer is no. If `allow` is true, the
agent pays once and records `settled` with the transaction id.

## How it stops a second payment

Once a payment is allowed, another one for the same resource and amount is refused
with `duplicate_intent_pending` until it is known what happened to the first. A new
nonce, a new quote or different wording does not get past this. Neither does waiting
for the first permit to expire, or switching to a card, another network or another
seller address.

Small differences in how the resource address is written do not matter either: letter
case in the host name, `:443`, a `#` part, a slash at the end or the order of the query
parameters.

Two things lift the block:

- **The payment went through.** The agent records `settled` with the transaction id
  from the wallet or the seller. For x402 it must look like one from that network. An
  id already given for another payment is refused, even if it was only in a note. The
  refusal says when the payment was allowed: an older one in the wallet is another
  purchase. If the agent also sends the date from the wallet, the gate refuses one that
  is clearly older than its permit.
- **You checked, and it did not.** Run the command from the refusal in a terminal. It
  shows the payment and asks you to type `allow again`. If the permit has not ended,
  stop the agent first: it may still be about to pay.

  ```sh
  npx twzrd-trust-mcp --release PERMIT_HASH
  ```

An agent can record `failed` or `refunded`, but only as a note. **A timeout is not a
failed payment**, and in our tests an agent that lost the reply often recorded `failed`
without looking, then paid again.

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
| `GATE_LEDGER_PATH` | `~/.twzrd/trust-mcp/ledger.jsonl`: a full path, starting at the root |
| `PORT` | 3003 |

Every gate that guards the same wallet must use the same record file, on a local
disk. Deleting it forgets every payment.

## Limits

- A retry at a different price, or with a different path or query value in the
  resource address, counts as a new payment. If a seller adds a fee for one way of
  paying, switching to it changes the price.
- Two sellers that use the same resource address and price block each other until the
  gate knows what happened to the first payment.
- If Stripe declines a payment and the retry keeps the same `pi_` id, that id cannot
  settle the retry once it was noted for the first try. Use the `ch_` id, or lift it.
- Two purchases from the same seller at the same price look alike in a wallet. While
  both are open, an agent that gives the id of one for the other frees the wrong one.
- An allowed payment counts toward the daily limit even if it later failed or was
  refunded.
- After `settled` is recorded, the same purchase is allowed again. The gate cannot
  tell a second purchase from an agent that forgot the first.
- The gate does not look up a transaction id or when it was paid. An invented one with
  the right form gets past it. So does the id of an older payment that the gate has
  not seen, unless the agent sends a date that shows it, and the second id Stripe gives
  the same payment (`pi_` and `ch_`). For Stripe it accepts any single word with a
  digit in it.
- The date of a payment is what the agent says. A date the gate cannot read is ignored.
  One without a time zone is read as UTC with 12 hours to spare, so it can pass when it
  is up to 26 hours too old. A day alone passes until 12 hours after that day ends in
  UTC. If this computer's clock is more than 5 minutes
  fast, the date of a real payment can be refused.
- `approval` and `confirmation_ref` are taken on trust. The gate does not check that a
  person agreed.
- An agent that can run any command or edit the record file can lift a block itself.
- Permits are signed with a key made when the server starts and lost when it stops.
  Use them to match a permit to this run, not as lasting proof.
- No real payment has been made through it yet. It has been tested on 1,388 real
  quotes from 244 sellers in Coinbase's public x402 list (December 2026), without
  paying: 1,347 were allowed. The other 41 cost more than $5 or asked for a coin other
  than USDC.

## What is checked

In order: input, confirmation, expiry, payment type, network, currency, allowlist,
quote digest, quote match, per-payment limit, x402 limit, daily limit, reused nonce,
the same purchase refused on another payment type in the last 24 hours, and duplicate
payment. The decision is written to disk before the answer is given.

These are the fields of `gate_check_permit`. `gate_check_x402` fills them in for you.

- `quote_digest` is the SHA-256 of the quote as RFC 8785 canonical JSON. Leave it and
  `nonce` out and the gate fills them in. `confirmation_ref` starts with `user-yes-`. The
  quote's amount, currency, seller, resource and expiry must equal the payment's.
- For x402, `payTo` must equal `merchant_or_recipient`, `resource.url` must equal
  `resource_url`, and `amount` is in millionths of a USDC.
- For a Stripe token, `max_amount` is in cents and must cover the amount. Recurring
  tokens are refused.

## Changes in 0.2.2

- `settled_at` is now checked and written down. An id with a date clearly before its
  permit is refused with `settlement_before_permit`. Before, the date was dropped.

## Changes in 0.2.1

- Uses `zod` 4, because `npm install` warned about version 3. No payment rule changed.
- The tool definitions no longer forbid extra fields, because a seller's payment option
  can have them. The gate ignores any field it does not know, as before, so a misspelt
  or misplaced field is not checked.

## Changes in 0.2.0

**Stop every older gate before you upgrade.** One that is still running on the same
record file follows the old rules and lets an agent lift a block.

- An agent can no longer lift a block by recording `failed` or `refunded`. A person
  does it with `--release`. Blocks that 0.1.1 lifted that way are back.
- `settled` needs a transaction id that fits the network and was not given for another
  payment.
- `GATE_LEDGER_PATH` must be a full path. A relative one gave each folder its own record.
- `gate_check_x402` takes the seller's payment option as it is. Before, an agent had to
  compute a SHA-256 and know an undocumented prefix.
- `--stdio` lets the agent start the gate itself.
- Base addresses in the allowlist match in any letter case.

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
  the old one, set `GATE_LEDGER_PATH` to its full path.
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
