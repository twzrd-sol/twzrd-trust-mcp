/**
 * Lifts the block on a payment after a person has checked it.
 *
 * An agent that lost a reply tends to record the payment as failed and
 * pay again, so its word is not enough. This runs in a terminal, shows
 * the payment, and waits for a person to type the answer.
 */
import { randomUUID } from "node:crypto";
import type { JsonlLedger } from "./ledger.js";
import type { LedgerEntry } from "./types.js";

export const RELEASE_WORDS = "allow again";

/** These strings come from an agent or a seller. Keep them from moving the cursor or hiding text. */
const plain = (s: unknown): string => String(s).replace(/[^\x20-\x7e]/g, "?");

export async function release(
  ledger: JsonlLedger,
  permitHash: string,
  ask: (question: string) => Promise<string>,
): Promise<{ released: boolean; message: string }> {
  const find = (): LedgerEntry | undefined => ledger.withLock(() => ledger.findPermit(permitHash));
  const permit = find();
  if (!permit) return { released: false, message: `No allowed payment with that permit in ${ledger.path}` };
  if (ledger.withLock(() => ledger.isResolved(permitHash))) {
    return { released: false, message: "This payment is not blocked. Nothing changed." };
  }
  const answer = await ask(
    [
      `Payment:  ${plain(permit.exact_amount)} ${plain(permit.currency)}`,
      `To:       ${plain(permit.merchant_or_recipient)}`,
      `For:      ${plain(permit.resource_url)}`,
      `Allowed:  ${plain(permit.timestamp)}`,
      "",
      "Look in the wallet, or ask the seller, before you answer.",
      "If this payment went through, allowing it again can charge you twice.",
      `Type "${RELEASE_WORDS}" to lift the block, or press Enter to keep it: `,
    ].join("\n"),
  );
  if (answer.trim().toLowerCase() !== RELEASE_WORDS) return { released: false, message: "Kept blocked." };
  ledger.withLock(() =>
    ledger.append({
      decision_id: randomUUID(),
      timestamp: new Date().toISOString(),
      type: "gate_record_settlement",
      permit_hash: permitHash,
      settlement_ref: "lifted by a person in the terminal",
      settlement_status: "failed",
      settled_amount: permit.exact_amount,
      settled_currency: permit.currency,
      released_by_person: true,
      deny_reasons: [],
      mode: permit.mode,
      source: "twzrd-trust-mcp",
    }),
  );
  return { released: true, message: "Lifted. The same payment can be allowed again." };
}
