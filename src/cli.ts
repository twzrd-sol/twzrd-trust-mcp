#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { loadConfig } from "./config.js";
import { JsonlLedger } from "./ledger.js";
import { atTerminal, release } from "./release.js";
import { start, startStdio } from "./server.js";

const args = process.argv.slice(2);

async function releaseCommand(permitHash: string): Promise<void> {
  if (!atTerminal(process.stdin, process.stdout)) {
    throw new Error("--release needs a person at a terminal. Run it there yourself.");
  }
  const io = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const r = await release(new JsonlLedger(loadConfig().ledgerPath), permitHash, (q) => io.question(q));
    console.log(r.message);
  } finally {
    io.close();
  }
}

try {
  if (args.length === 0) start();
  else if (args.length === 1 && args[0] === "--stdio") await startStdio();
  else if (args.length === 2 && args[0] === "--release") await releaseCommand(args[1]!);
  else throw new Error("usage: twzrd-trust-mcp [--stdio | --release PERMIT_HASH]");
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
