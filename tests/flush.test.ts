// A power cut right after the answer must not lose the record of it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const order: string[] = [];
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    writeSync: (...a: Parameters<typeof fs.writeSync>) => (order.push("write"), fs.writeSync(...a)),
    fsyncSync: (fd: number) => (order.push("flush"), fs.fsyncSync(fd)),
  };
});

it("flushes a record to disk before returning", async () => {
  const { JsonlLedger } = await import("../src/ledger.js");
  const ledger = new JsonlLedger(join(mkdtempSync(join(tmpdir(), "twzrd-flush-")), "ledger.jsonl"));
  ledger.append({ decision_id: "a", timestamp: "2026-01-01T00:00:00.000Z", type: "gate_record_settlement", mode: "mock", source: "test" });
  expect(order).toEqual(["write", "flush"]);
});
