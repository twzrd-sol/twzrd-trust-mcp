import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import type { LedgerEntry } from "./types.js";

/** How long to wait for another process to finish its decision. */
const LOCK_WAIT_MS = 2_000;

/** The ledger could not be used, so nothing may be allowed. */
export class LedgerError extends Error {
  constructor(
    readonly code: "ledger_unreadable" | "ledger_locked",
    message: string,
  ) {
    super(message);
    this.name = "LedgerError";
  }
}

/**
 * Append-only JSONL ledger. Entries are appended, never edited or
 * deleted by this server. One JSON object per line.
 * source is always "twzrd-trust-mcp".
 */
export class JsonlLedger {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
  }

  /**
   * Run fn while no other process can decide on this ledger. Without
   * this, two processes can both read "no duplicate" and both allow.
   * A lock left by a process that died is not removed here: guessing
   * wrong would let two payments through, so a person removes it.
   */
  withLock<T>(fn: () => T): T {
    const lock = `${this.path}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    let fd: number | undefined;
    while (fd === undefined) {
      try {
        fd = openSync(lock, "wx");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        if (Date.now() >= deadline) {
          throw new LedgerError(
            "ledger_locked",
            `another gate process holds ${lock}; if none is running, delete that file`,
          );
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    try {
      return fn();
    } finally {
      // Remove only the lock taken here. If someone deleted it while it
      // was in use, the file there now may belong to another process.
      const mine = fstatSync(fd).ino;
      const now = statSync(lock, { throwIfNoEntry: false })?.ino;
      closeSync(fd);
      if (now !== mine) {
        throw new LedgerError("ledger_locked", `${lock} was deleted while this gate was using it`);
      }
      unlinkSync(lock);
    }
  }

  /** Returns only once the entry has been flushed to disk. */
  append(entry: LedgerEntry): LedgerEntry {
    const bytes = Buffer.from(JSON.stringify(entry) + "\n", "utf8");
    const fd = openSync(this.path, "a");
    try {
      for (let n = 0; n < bytes.length; ) n += writeSync(fd, bytes, n);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return entry;
  }

  readAll(): LedgerEntry[] {
    if (!existsSync(this.path)) return [];
    const text = readFileSync(this.path, "utf8");
    const entries: LedgerEntry[] = [];
    // A damaged line may be the record of a payment that was allowed.
    // Skipping it would allow that payment again, so refuse instead.
    const damaged = (line: number): LedgerError =>
      new LedgerError(
        "ledger_unreadable",
        `${this.path} line ${line} is damaged; it may record an allowed payment, so a person must repair it`,
      );
    const lines = text.split("\n");
    if (lines.pop() !== "") throw damaged(lines.length + 1);
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        throw damaged(i + 1);
      }
      if (!isEntry(entry)) throw damaged(i + 1);
      entries.push(entry);
    });
    return entries;
  }

  hasNonce(nonce: string): boolean {
    return this.readAll().some(
      (e) => e.type === "gate_check_permit" && e.nonce === nonce,
    );
  }

  findPermit(permitHash: string): LedgerEntry | undefined {
    return this.readAll().find(
      (e) =>
        e.type === "gate_check_permit" &&
        e.allow === true &&
        e.permit_hash === permitHash,
    );
  }

  /**
   * A denied permit with the same intent hash on a different rail
   * in the last 24h. Used for rail_fallback_attempted.
   */
  intentDeniedOnOtherRail(
    intentHash: string,
    rail: string,
    nowMs: number,
  ): boolean {
    return this.readAll().some((e) => {
      if (e.type !== "gate_check_permit") return false;
      if (e.allow !== false) return false;
      if (e.intent_hash !== intentHash) return false;
      if (e.rail === rail) return false;
      const ts = Date.parse(e.timestamp);
      if (!Number.isFinite(ts)) return false;
      return nowMs - ts < 24 * 60 * 60 * 1000;
    });
  }

  /** Whether the outcome of this permit is known. See `resolves`. */
  isResolved(permitHash: string): boolean {
    return this.readAll().some((e) => e.permit_hash === permitHash && resolves(e));
  }

  /**
   * Whether this transaction or charge id was already given for another
   * payment. Notes and refused attempts count too: the id of a payment
   * that was refunded, or written down wrongly, says nothing about a
   * later one. An attempt that named no payment does not count, and
   * neither does one refused here, because the id belongs to the first,
   * or one refused for its date, because it is not that permit's.
   */
  refUsedElsewhere(ref: string, permit: LedgerEntry): boolean {
    const all = this.readAll();
    const allowedAt = all.findIndex((e) => e.allow === true && e.permit_hash === permit.permit_hash);
    const settled = (p: LedgerEntry): boolean =>
      all.some((e) => e.permit_hash === p.permit_hash && resolves(e) && !e.released_by_person);
    return all.some((e, i) => {
      if (e.type !== "gate_record_settlement" || !mentions(String(e.settlement_ref ?? ""), ref)) return false;
      // A payment has no id before it is allowed.
      if (i < allowedAt) return true;
      if (e.deny_reasons?.some((r) => r === "unknown_permit" || r === "settlement_ref_reused" || r === "settlement_before_permit")) return false;
      // Sent with the amount of another open payment, it is that payment's
      // id under a mistaken permit hash. Correcting the amount to fit must
      // not make it settle this one.
      if (e.deny_reasons?.includes("settlement_amount_mismatch")) {
        const paid = (p: LedgerEntry): boolean =>
          p.exact_amount === e.settled_amount && p.currency === e.settled_currency;
        if (paid(permit)) return false;
        if (all.some((p) => p.allow === true && paid(p) && !settled(p))) return true;
      }
      return e.permit_hash !== permit.permit_hash;
    });
  }

  /** When the agent said the payment with this id was made, newest first. */
  datesGiven(ref: string): (string | undefined)[] {
    return this.readAll()
      .filter((e) => e.settlement_status === "settled" && mentions(String(e.settlement_ref ?? ""), ref))
      .map((e) => e.settled_at)
      .reverse();
  }

  /** Whether the gate made this hash itself. It has the same shape as a transaction id on Base. */
  isOwnHash(hash: string): boolean {
    return this.readAll().some((e) => e.type === "gate_check_permit" && Object.values(e).includes(hash));
  }

  /**
   * An earlier ALLOW for the same payment identity (resource +
   * amount, both normalized) whose outcome is not known.
   * The recipient is left out on purpose: a seller has a different
   * address on each network and another id for cards, so a retry that
   * switches between them would otherwise look like a new payment.
   * An expired permit still counts: expiry says nothing about
   * whether the payment went through, and a lost reply is exactly
   * when nobody knows. Entries with the caller's own nonce are
   * excluded — that case is replay, not a duplicate retry.
   * Denied entries never block. This is the duplicate-intent
   * (double-charge) guard: a retry carries a fresh nonce, a fresh
   * quote expiry and reworded intent prose, but the same resource
   * and amount.
   */
  findPendingDuplicate(opts: {
    resourceUrl: string;
    amountMicro: bigint;
    excludeNonce?: string;
    /** A permit to treat as resolved, for the answer to the call that resolves it. */
    resolvedNow?: string;
  }): LedgerEntry | undefined {
    const entries = this.readAll();
    const resolvedPermits = new Set(
      entries
        .filter((e) => e.permit_hash && resolves(e))
        .map((e) => e.permit_hash as string),
    );
    if (opts.resolvedNow) resolvedPermits.add(opts.resolvedNow);
    const resource = resourceKey(opts.resourceUrl);
    return entries.find((e) => {
      if (e.type !== "gate_check_permit") return false;
      if (e.allow !== true) return false;
      if (resourceKey(e.resource_url!) !== resource) return false;
      if (opts.excludeNonce !== undefined && e.nonce === opts.excludeNonce) return false;
      if (amountToMicroUsd(e.exact_amount!, e.currency!) !== opts.amountMicro) return false;
      if (e.permit_hash && resolvedPermits.has(e.permit_hash)) return false;
      return true;
    });
  }

  /**
   * Allowed spend for a UTC calendar day, in micro-USD (1e6 per
   * USD). USDC counts 1:1 with USD. Denied rows do not count.
   * Settlement rows do not add to it.
   */
  spendTodayMicroUsd(day: string): bigint {
    let total = 0n;
    for (const e of this.readAll()) {
      if (e.type !== "gate_check_permit") continue;
      if (e.allow !== true) continue;
      if (e.timestamp.slice(0, 10) !== day) continue;
      total += amountToMicroUsd(e.exact_amount!, e.currency!);
    }
    return total;
  }
}

/**
 * Whether a record settles what happened to a payment, so that the same
 * payment may be allowed again. "settled" does. "failed" and "refunded"
 * do only when a person said so: after a lost reply an agent tends to
 * record "failed" without looking, and then pays a second time.
 * Refused attempts are kept for audit and never count.
 */
function resolves(e: LedgerEntry): boolean {
  return (
    e.type === "gate_record_settlement" &&
    (!e.deny_reasons || e.deny_reasons.length === 0) &&
    (e.settlement_status === "settled" || e.released_by_person === true)
  );
}

/**
 * Whether the text contains the id. A transaction id is long enough to be
 * found in any text, and on Base it is hex, so neither its letter case nor
 * the 0x matters. A short card id only counts as a whole word.
 */
function mentions(text: string, id: string): boolean {
  if (/^0x[0-9a-fA-F]{64}$/.test(id)) return text.toLowerCase().includes(id.slice(2).toLowerCase());
  if (id.length >= 64) return text.includes(id);
  const joins = (char: string | undefined): boolean => char !== undefined && /\w/.test(char);
  for (let i = text.indexOf(id); i !== -1; i = text.indexOf(id, i + 1)) {
    if (!joins(text[i - 1]) && !joins(text[i + id.length])) return true;
  }
  return false;
}

/**
 * Whether a parsed line is a record this server could have written. An
 * allowed payment must carry what the duplicate check and the daily
 * limit read: a record they cannot read must not count as no payment.
 */
function isEntry(value: unknown): value is LedgerEntry {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Partial<LedgerEntry>;
  if (e.type === "gate_record_settlement") return true;
  if (e.type !== "gate_check_permit" || typeof e.allow !== "boolean") return false;
  if (!e.allow) return true;
  const amount = e.currency === "USD" ? /^\d+\.\d{2}$/ : e.currency === "USDC" ? /^\d+\.\d{6}$/ : null;
  return (
    amount !== null &&
    typeof e.exact_amount === "string" &&
    amount.test(e.exact_amount) &&
    typeof e.resource_url === "string" &&
    // Printed in a command that a person pastes into a shell.
    typeof e.permit_hash === "string" &&
    /^[0-9a-f]{64}$/.test(e.permit_hash) &&
    typeof e.timestamp === "string" &&
    Number.isFinite(Date.parse(e.timestamp))
  );
}

/**
 * One spelling for a resource URL, so writing the same address another
 * way does not make a payment look new. Ignores the letter case of the
 * host, a default port, a login, a fragment, a trailing slash, needless
 * percent-encoding and the order of query parameters. Path case and
 * query values still count. Used only to compare, never to pay.
 */
export function resourceKey(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const path = u.pathname
    .replace(/%[0-9a-f]{2}/gi, (code) => {
      const char = String.fromCharCode(parseInt(code.slice(1), 16));
      return /[A-Za-z0-9\-._~]/.test(char) ? char : code.toUpperCase();
    })
    .replace(/\/+$/, "");
  u.searchParams.sort();
  return `${u.protocol}//${u.hostname.replace(/\.$/, "")}:${u.port}${path}?${u.searchParams}`;
}

/**
 * Convert a decimal-string amount to micro-USD (BigInt).
 * USD "25.00" -> 25_000_000n. USDC "5.000000" -> 5_000_000n.
 * Caller validates the format first; this throws on bad input.
 */
export function amountToMicroUsd(amount: string, currency: "USD" | "USDC"): bigint {
  const [whole, frac = ""] = amount.split(".");
  if (whole === undefined) throw new Error("invalid amount");
  const wholeBig = BigInt(whole);
  if (currency === "USD") {
    const cents = BigInt(frac.padEnd(2, "0").slice(0, 2));
    // USD micro = dollars * 1e6 + cents * 1e4.
    return wholeBig * 1_000_000n + cents * 10_000n;
  }
  // USDC: 6dp, micro-USD == atomic USDC units.
  const micro = BigInt(frac.padEnd(6, "0").slice(0, 6));
  return wholeBig * 1_000_000n + micro;
}
