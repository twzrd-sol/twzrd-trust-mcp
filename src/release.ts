/**
 * Lifts the block on a payment after a person has checked it.
 *
 * An agent that lost a reply tends to record the payment as failed and
 * pay again, so its word is not enough. This runs in a terminal, shows
 * the payment, and waits for a person to type the answer.
 */
import { randomUUID } from "node:crypto";
import { releaseCommand } from "./gate.js";
import { amountToMicroUsd, type JsonlLedger } from "./ledger.js";

export const RELEASE_WORDS = "allow again";

/** A person can only answer if both ends are a terminal. A pipe on either side means a program. */
export function atTerminal(p: { stdin: { isTTY?: boolean }; stdout: { isTTY?: boolean } }): boolean {
  return p.stdin.isTTY === true && p.stdout.isTTY === true;
}

/** These strings come from an agent or a seller. Keep them from moving the cursor or hiding text. */
const plain = (s: unknown): string => String(s).replace(/[^\x20-\x7e]/g, "?");

export async function release(
  ledger: JsonlLedger,
  permitHash: string,
  ask: (question: string) => Promise<string>,
): Promise<{ released: boolean; message: string }> {
  const permit = ledger.withLock(() => ledger.findPermit(permitHash));
  if (!permit) return { released: false, message: `No allowed payment with that permit in ${ledger.path}` };
  /** Another payment for the same purchase that nobody has accounted for. */
  const other = (): string => {
    const open = ledger.findPendingDuplicate({
      resourceUrl: permit.resource_url!,
      amountMicro: amountToMicroUsd(permit.exact_amount!, permit.currency!),
    });
    return open
      ? `\nThe same purchase is still blocked by another payment. Check that one too:\n  ${releaseCommand(ledger.path, open.permit_hash!)}`
      : "";
  };
  const known = ledger.withLock(() => (ledger.isResolved(permitHash) ? other() : null));
  if (known !== null) {
    return { released: false, message: `Nothing changed: it is already known what happened to this payment.${known}` };
  }
  const running = !(Date.parse(permit.expires_at ?? "") <= Date.now());
  const answer = await ask(
    [
      `Payment:  ${plain(permit.exact_amount)} ${plain(permit.currency)}`,
      `To:       ${plain(permit.merchant_or_recipient)}`,
      `For:      ${plain(permit.resource_url)}`,
      `Allowed:  ${plain(permit.timestamp)}`,
      `Until:    ${plain(permit.expires_at)}`,
      "",
      ...(running ? ["This permit has not ended. The agent may still be about to pay. Stop it, or wait.", ""] : []),
      "Look in the wallet, or ask the seller, before you answer. A payment made",
      "before the time it was allowed is another one.",
      "If this payment went through, allowing it again can charge you twice.",
      `Type "${RELEASE_WORDS}" to lift the block, or press Enter to keep it: `,
    ].join("\n"),
  );
  if (answer.trim().toLowerCase() !== RELEASE_WORDS) return { released: false, message: "Kept blocked." };
  return ledger.withLock(() => {
    // The agent may have found and recorded the payment in the meantime.
    if (ledger.isResolved(permitHash)) {
      return { released: false, message: `Nothing changed: the payment was recorded while you were looking.${other()}` };
    }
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
    });
    const open = other();
    return { released: true, message: open ? `Lifted.${open}` : "Lifted. The same payment can be allowed again." };
  });
}
