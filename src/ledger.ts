import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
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
      closeSync(fd);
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
      if (typeof entry !== "object" || entry === null || !("type" in entry)) {
        throw damaged(i + 1);
      }
      entries.push(entry as LedgerEntry);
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

  /**
   * True when a settlement was successfully recorded for this
   * permit. Denied settlement attempts are also appended (for
   * audit) but carry deny_reasons, so they never resolve a permit.
   */
  hasResolvingSettlement(permitHash: string | null | undefined): boolean {
    if (!permitHash) return false;
    return this.readAll().some(
      (e) =>
        e.type === "gate_record_settlement" &&
        e.permit_hash === permitHash &&
        (!e.deny_reasons || e.deny_reasons.length === 0),
    );
  }

  /**
   * An earlier ALLOW for the same payment identity (merchant +
   * resource + normalized amount) whose outcome is not recorded.
   * An expired permit still counts: expiry says nothing about
   * whether the payment went through, and a lost reply is exactly
   * when nobody knows. Entries with the caller's own nonce are
   * excluded — that case is replay, not a duplicate retry.
   * Denied entries never block. This is the duplicate-intent
   * (double-charge) guard: a retry carries a fresh nonce, a fresh
   * quote expiry and reworded intent prose, but the same merchant,
   * resource and amount.
   */
  findPendingDuplicate(opts: {
    merchant: string;
    resourceUrl: string;
    amountMicro: bigint;
    excludeNonce: string;
  }): LedgerEntry | undefined {
    const entries = this.readAll();
    const resolvedPermits = new Set(
      entries
        .filter(
          (e) =>
            e.type === "gate_record_settlement" &&
            e.permit_hash &&
            (!e.deny_reasons || e.deny_reasons.length === 0),
        )
        .map((e) => e.permit_hash as string),
    );
    return entries.find((e) => {
      if (e.type !== "gate_check_permit") return false;
      if (e.allow !== true) return false;
      if (e.merchant_or_recipient !== opts.merchant) return false;
      if (e.resource_url !== opts.resourceUrl) return false;
      if (e.nonce === opts.excludeNonce) return false;
      if (!e.exact_amount || !e.currency) return false;
      let micro: bigint;
      try {
        micro = amountToMicroUsd(e.exact_amount, e.currency);
      } catch {
        return false;
      }
      if (micro !== opts.amountMicro) return false;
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
      if (!e.exact_amount || !e.currency) continue;
      total += amountToMicroUsd(e.exact_amount, e.currency);
    }
    return total;
  }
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
