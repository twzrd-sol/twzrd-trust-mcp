// What an agent and a person see: the tools as published, the stdio
// command, and the one way to lift a block without a transaction id.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { Gate, releaseCommand } from "../src/gate.js";
import { JsonlLedger } from "../src/ledger.js";
import { release } from "../src/release.js";
import { createMcpServer, VERSION } from "../src/server.js";
import { usdcFromMillionths } from "../src/x402.js";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const BASE_SELLER = "0x7284D41b5b852F2bd4c99bDf95043D84452d299C";
const SOLANA_SELLER = "So1anaSe11er1111111111111111111111111111111";
const TX = `0x${"a1".repeat(32)}`;
// Typed here, not imported, so a typo in src cannot agree with itself.
const onBase = {
  scheme: "exact",
  network: "eip155:8453",
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  payTo: BASE_SELLER,
  amount: "20000",
  maxTimeoutSeconds: 300,
  extra: { name: "USD Coin", version: "2" },
};
const onSolana = {
  ...onBase,
  network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  payTo: SOLANA_SELLER,
};
const buy = (over: Record<string, unknown> = {}) => ({
  buying: "one report",
  resource_url: "https://seller.example/report",
  payment_option: onBase,
  approval: "yes, buy it",
  ...over,
});

const newPath = () => join(mkdtempSync(join(tmpdir(), "twzrd-agent-")), "ledger.jsonl");

async function agent(allow = [BASE_SELLER, SOLANA_SELLER, "acct_shop"], path = newPath()) {
  const config = loadConfig({ GATE_ALLOWLIST: allow.join(","), GATE_LEDGER_PATH: path });
  const ledger = new JsonlLedger(path);
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(config, new Gate(config, ledger)).connect(a);
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return r.isError ? { error: r.content[0]!.text } : JSON.parse(r.content[0]!.text);
  };
  const outcome = (permit_hash: string, status: string, settlement_ref: string, settled_amount = "0.020000") =>
    call("gate_record_settlement", { permit_hash, status, settlement_ref, settled_amount, settled_currency: "USDC" });
  return { call, outcome, ledger, path, client };
}

describe("asking about a seller's payment option, copied unchanged", () => {
  it.each([["Base", onBase], ["Solana", onSolana]])("allows it on %s", async (_name, payment_option) => {
    const { call } = await agent();
    const r = await call("gate_check_x402", buy({ payment_option }));
    expect(r.deny_reasons).toEqual([]);
    expect(r.permit_receipt).toMatchObject({ merchant_or_recipient: payment_option.payTo, exact_amount: "0.020000" });
    expect(r.next).toContain(`Pay 0.020000 USDC to ${payment_option.payTo} once`);
  });

  it.each([
    ["nobody approved it", { approval: undefined }, "missing_confirmation"],
    ["the approval is blank", { approval: "  " }, "missing_confirmation"],
    ["it costs more than $5", { payment_option: { ...onBase, amount: "5000001" } }, "x402_cap_exceeded"],
    ["the coin is not USDC", { payment_option: { ...onBase, asset: SOLANA_SELLER } }, "invalid_input"],
    ["the seller is not on the list", { payment_option: { ...onBase, payTo: `0x${"9".repeat(40)}` } }, "unlisted_merchant"],
    ["the amount is not in millionths", { payment_option: { ...onBase, amount: "0.02" } }, "invalid_input"],
    ["the amount is zero", { payment_option: { ...onBase, amount: "0" } }, "invalid_input"],
    ["the address is not https", { resource_url: "http://seller.example/report" }, "invalid_input"],
  ])("refuses when %s", async (_name, over, reason) => {
    const r = await (await agent()).call("gate_check_x402", buy(over));
    expect(r.allow).toBe(false);
    expect(r.deny_reasons).toContain(reason);
    expect(r.next).toMatch(/^Not allowed\. Do not pay\./);
  });

  it("refuses other networks and other ways of paying", async () => {
    const { call } = await agent();
    for (const change of [{ network: "eip155:137" }, { scheme: "upto" }]) {
      expect((await call("gate_check_x402", buy({ payment_option: { ...onBase, ...change } }))).error).toBeTruthy();
    }
  });

  it("converts millionths without rounding", () => {
    expect(["1", "20000", "1000000", "123456789012345678901"].map(usdcFromMillionths)).toEqual([
      "0.000001", "0.020000", "1.000000", "123456789012345.678901",
    ]);
  });

  it("matches a Base address on the list in any letter case, and no other id", async () => {
    const lower = await agent([BASE_SELLER.toLowerCase(), SOLANA_SELLER.toLowerCase()]);
    expect((await lower.call("gate_check_x402", buy())).allow).toBe(true);
    expect((await lower.call("gate_check_x402", buy({ payment_option: onSolana, resource_url: "https://seller.example/2" }))).deny_reasons)
      .toEqual(["unlisted_merchant"]);
  });
});

describe("gate_check_permit", () => {
  const expires_at = new Date(Date.now() + 600_000).toISOString();
  const card = {
    buyer_intent: "one shirt", rail: "stripe_card", network: null, seller_id: "acct_shop", merchant_or_recipient: "acct_shop",
    resource_url: "https://shop.example/shirt", exact_amount: "5.00", currency: "USD", expires_at, confirmation_ref: "user-yes-ok",
    quote: { quoted_amount: "5.00", quoted_currency: "USD", quoted_merchant: "acct_shop", quoted_resource_url: "https://shop.example/shirt", quoted_expires_at: expires_at },
  };

  it("works out the digest and the nonce when they are left out", async () => {
    const r = await (await agent()).call("gate_check_permit", card);
    expect(r.deny_reasons).toEqual([]);
    expect(r.permit_receipt.nonce).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("needs a charge id to call a card payment settled", async () => {
    const { call } = await agent();
    const { permit_hash } = await call("gate_check_permit", card);
    const settle = (settlement_ref: string) =>
      call("gate_record_settlement", { permit_hash, settlement_ref, status: "settled", settled_amount: "5.00", settled_currency: "USD" });
    expect(await settle(" ")).toMatchObject({ recorded: false, deny_reasons: ["settlement_ref_invalid"] });
    expect(await settle("ch_1")).toMatchObject({ recorded: true, still_blocked: false });
  });

  it("still refuses a digest that does not match the quote", async () => {
    const r = await (await agent()).call("gate_check_permit", { ...card, quote_digest: "0".repeat(64) });
    expect(r.deny_reasons).toEqual(["quote_digest_mismatch"]);
  });

  it("still refuses a quote that differs from the payment", async () => {
    const r = await (await agent()).call("gate_check_permit", { ...card, quote: { ...card.quote, quoted_amount: "4.00" } });
    expect(r.deny_reasons).toContain("quote_amount_mismatch");
  });
});

describe("after a lost reply", () => {
  it.each(["failed", "refunded"])("an agent that records %s does not get to pay again", async (status) => {
    const { call, outcome, path } = await agent();
    const first = await call("gate_check_x402", buy());
    const noted = await outcome(first.permit_hash, status, "timeout");
    expect(noted).toMatchObject({ recorded: true, still_blocked: true });
    expect(noted.next).toContain(releaseCommand(path, first.permit_hash));
    const retry = await call("gate_check_x402", buy({ approval: "yes, try again" }));
    expect(retry.deny_reasons).toEqual(["duplicate_intent_pending"]);
    expect(retry.checks.duplicate_intent.detail).toContain(releaseCommand(path, first.permit_hash));
  });

  it.each(["timeout", "", "0x", "unknown", TX.slice(0, -1), `${TX}0`, "5".repeat(88)])(
    "%j does not count as proof of a payment on Base", async (ref) => {
      const { call, outcome } = await agent();
      const first = await call("gate_check_x402", buy());
      const r = await outcome(first.permit_hash, "settled", ref);
      expect(r).toMatchObject({ recorded: false, still_blocked: true, deny_reasons: ["settlement_ref_invalid"] });
      expect((await call("gate_check_x402", buy())).deny_reasons).toEqual(["duplicate_intent_pending"]);
    });

  it("a transaction id frees the purchase, once, and only for its own payment", async () => {
    const { call, outcome } = await agent();
    const first = await call("gate_check_x402", buy());
    expect(await outcome(first.permit_hash, "settled", TX)).toMatchObject({ recorded: true, still_blocked: false });
    const second = await call("gate_check_x402", buy());
    expect(second.allow).toBe(true);
    // The same id in capitals is the same transaction on Base.
    const reused = await outcome(second.permit_hash, "settled", `0x${TX.slice(2).toUpperCase()}`);
    expect(reused).toMatchObject({ recorded: false, deny_reasons: ["settlement_ref_reused"] });
    expect((await call("gate_check_x402", buy())).deny_reasons).toEqual(["duplicate_intent_pending"]);
  });

  it("takes a Solana signature for a payment on Solana, and not a Base one", async () => {
    const { call, outcome } = await agent();
    const first = await call("gate_check_x402", buy({ payment_option: onSolana }));
    expect((await outcome(first.permit_hash, "settled", TX)).deny_reasons).toEqual(["settlement_ref_invalid"]);
    expect((await outcome(first.permit_hash, "settled", "5".repeat(88))).recorded).toBe(true);
  });

  it("a later note does not block a payment that is already settled", async () => {
    const { call, outcome } = await agent();
    const first = await call("gate_check_x402", buy());
    await outcome(first.permit_hash, "settled", TX);
    expect(await outcome(first.permit_hash, "refunded", "money came back")).toMatchObject({ recorded: true, still_blocked: false });
  });
});

describe("a person lifts the block", () => {
  it("only by typing the words, after seeing the payment", async () => {
    const { call, ledger } = await agent();
    const first = await call("gate_check_x402", buy());
    let shown = "";
    for (const answer of ["", "y", "yes", "allow"]) {
      const r = await release(ledger, first.permit_hash, async (q) => ((shown = q), answer));
      expect(r).toEqual({ released: false, message: "Kept blocked." });
    }
    for (const part of ["0.020000 USDC", BASE_SELLER, "https://seller.example/report"]) expect(shown).toContain(part);
    expect((await call("gate_check_x402", buy())).allow).toBe(false);
    expect((await release(ledger, first.permit_hash, async () => "Allow again ")).released).toBe(true);
    expect((await call("gate_check_x402", buy())).allow).toBe(true);
  });

  it("does nothing for an unknown or already settled payment", async () => {
    const { call, outcome, ledger, path } = await agent();
    const never = async () => { throw new Error("asked"); };
    expect((await release(ledger, "0".repeat(64), never)).released).toBe(false);
    const first = await call("gate_check_x402", buy());
    await outcome(first.permit_hash, "settled", TX);
    const before = readFileSync(path, "utf8");
    expect((await release(ledger, first.permit_hash, never)).released).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("shows no control characters from the agent or the seller", async () => {
    const { call, ledger } = await agent();
    const first = await call("gate_check_x402", buy({ resource_url: "https://seller.example/\u001b[2Ja\u202eb" }));
    expect(first.allow).toBe(true);
    let shown = "";
    await release(ledger, first.permit_hash, async (q) => ((shown = q), ""));
    expect(shown.replace(/\n/g, "")).toMatch(/^[\x20-\x7e]+$/);
  });

  it("gives a command that names a ledger kept elsewhere, safely quoted", () => {
    const quoted = releaseCommand("/tmp/it's here/l.jsonl", "ab").match(/^GATE_LEDGER_PATH=(.*) npx twzrd-trust-mcp --release ab$/)![1]!;
    expect(spawnSync("sh", ["-c", `printf %s ${quoted}`], { encoding: "utf8" }).stdout).toBe("/tmp/it's here/l.jsonl");
  });
});

describe("the command", () => {
  const run = (args: string[], env = {}) =>
    spawnSync(process.execPath, ["--import", "tsx", CLI, ...args], { encoding: "utf8", input: "allow again\n", env: { ...process.env, ...env } });

  it("answers over stdio, and leaves when the agent does", async () => {
    const path = newPath();
    const transport = new StdioClientTransport({
      command: process.execPath, args: ["--import", "tsx", CLI, "--stdio"], stderr: "pipe",
      env: { ...process.env as Record<string, string>, GATE_ALLOWLIST: BASE_SELLER, GATE_LEDGER_PATH: path },
    });
    const client = new Client({ name: "test", version: "0" });
    await client.connect(transport);
    expect(client.getServerVersion()?.version).toBe(VERSION);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["gate_status", "gate_check_x402", "gate_check_permit", "gate_record_settlement"]);
    const r = (await client.callTool({ name: "gate_check_x402", arguments: buy() })) as { content: { text: string }[] };
    expect(JSON.parse(r.content[0]!.text).allow).toBe(true);
    const pid = transport.pid!;
    await client.close();
    expect(() => process.kill(pid, 0)).toThrow();
    expect(existsSync(`${path}.lock`)).toBe(false);
  }, 20_000);

  it("does not lift a block for a program that pipes in the words", async () => {
    const { call, path } = await agent();
    const first = await call("gate_check_x402", buy());
    const r = run(["--release", first.permit_hash], { GATE_LEDGER_PATH: path });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("needs a person at a terminal");
    expect((await call("gate_check_x402", buy())).allow).toBe(false);
  }, 20_000);

  it("explains a wrong option", () => {
    const r = run(["--sdtio"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("usage:");
  }, 20_000);

  it("reports the version in package.json", () => {
    expect(VERSION).toBe(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  });
});
