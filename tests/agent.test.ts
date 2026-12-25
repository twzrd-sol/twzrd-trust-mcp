// What an agent and a person see: the tools as published, the stdio
// command, and the one way to lift a block without a transaction id.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
import { atTerminal, release } from "../src/release.js";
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

  it("does not tell a client that the seller's extra fields are forbidden", async () => {
    const { client } = await agent();
    const tool = (await client.listTools()).tools.find((t) => t.name === "gate_check_x402")!;
    const option = tool.inputSchema.properties!.payment_option as { required: string[]; additionalProperties?: boolean };
    expect(option.required).toEqual(["scheme", "network", "asset", "payTo", "amount"]);
    expect(option.additionalProperties).not.toBe(false);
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
    for (const ref of [" ", "timeout", "paid ch_1", "ch_1,ch_2"]) {
      expect(await settle(ref)).toMatchObject({ recorded: false, deny_reasons: ["settlement_ref_invalid"] });
    }
    expect(await settle("ch_1")).toMatchObject({ recorded: true, still_blocked: false });
  });

  it("knows a charge id again with spaces around it", async () => {
    const { call } = await agent();
    const settle = (permit_hash: string, settlement_ref: string) =>
      call("gate_record_settlement", { permit_hash, settlement_ref, status: "settled", settled_amount: "5.00", settled_currency: "USD" });
    const first = await call("gate_check_permit", card);
    expect((await settle(first.permit_hash, " ch_1\n")).recorded).toBe(true);
    const second = await call("gate_check_permit", card);
    expect(second.allow).toBe(true);
    for (const ref of ["ch_1", "ch_1 ", "\tch_1"]) {
      expect((await settle(second.permit_hash, ref)).deny_reasons).toEqual(["settlement_ref_reused"]);
    }
    // Card ids are case-sensitive, and an id that contains another is not that one.
    expect((await settle(second.permit_hash, "ch_12")).recorded).toBe(true);
    const third = await call("gate_check_permit", card);
    expect((await settle(third.permit_hash, "h_12")).recorded).toBe(true);
    const fourth = await call("gate_check_permit", card);
    expect((await settle(fourth.permit_hash, "CH_1")).recorded).toBe(true);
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
    for (const wrong of [63, 89]) {
      expect((await outcome(first.permit_hash, "settled", "5".repeat(wrong))).deny_reasons).toEqual(["settlement_ref_invalid"]);
    }
    expect((await outcome(first.permit_hash, "settled", "5".repeat(88))).recorded).toBe(true);
  });

  it("a later note does not block a payment that is already settled", async () => {
    const { call, outcome } = await agent();
    const first = await call("gate_check_x402", buy());
    await outcome(first.permit_hash, "settled", TX);
    expect(await outcome(first.permit_hash, "refunded", "money came back")).toMatchObject({ recorded: true, still_blocked: false });
  });
});

describe("the id of an earlier payment", () => {
  // The first payment is written down some way, a person lifts the block,
  // and the agent then offers the first payment's id for the second.
  it.each([
    ["was noted as refunded", "refunded", TX, "0.020000"],
    ["was noted as failed", "failed", TX.toUpperCase().replace("0X", "0x"), "0.020000"],
    ["is inside a longer note", "failed", `wallet shows ${TX}, no reply`, "0.020000"],
    ["is joined to a word in a note", "failed", `txhash_${TX}`, "0.020000"],
    ["is in a link in a note", "failed", `https://basescan.org/tx/${TX}`, "0.020000"],
    ["is noted without the 0x", "failed", TX.slice(2), "0.020000"],
    ["was sent with the wrong amount", "settled", TX, "0.030000"],
    ["was sent with other words", "settled", `tx ${TX}`, "0.020000"],
  ])("does not settle the next one when it %s", async (_name, status, ref, amount) => {
    const { call, outcome, ledger } = await agent();
    const first = await call("gate_check_x402", buy());
    expect((await outcome(first.permit_hash, status, ref, amount)).still_blocked).toBe(true);
    expect((await release(ledger, first.permit_hash, async () => "allow again")).released).toBe(true);
    const second = await call("gate_check_x402", buy());
    expect(second.allow).toBe(true);
    expect(await outcome(second.permit_hash, "settled", TX)).toMatchObject({
      recorded: false, still_blocked: true, blocked_by: second.permit_hash, deny_reasons: ["settlement_ref_reused"],
    });
    expect((await call("gate_check_x402", buy())).deny_reasons).toEqual(["duplicate_intent_pending"]);
    // Its own id still works.
    expect((await outcome(second.permit_hash, "settled", `0x${"b2".repeat(32)}`)).recorded).toBe(true);
  });

  it("does not settle the next one when 0.1.1 wrote it down", async () => {
    const { call, outcome, ledger } = await agent();
    const first = await call("gate_check_x402", buy());
    ledger.append({
      decision_id: "old", timestamp: new Date().toISOString(), type: "gate_record_settlement", permit_hash: first.permit_hash,
      settlement_ref: TX, settlement_status: "refunded", settled_amount: "0.020000", settled_currency: "USDC", mode: "mock", source: "twzrd-trust-mcp",
    });
    await release(ledger, first.permit_hash, async () => "allow again");
    const second = await call("gate_check_x402", buy());
    expect((await outcome(second.permit_hash, "settled", TX)).deny_reasons).toEqual(["settlement_ref_reused"]);
  });

  it("does not settle the next one on Solana either, when joined to a word in a note", async () => {
    const { call, outcome, ledger } = await agent();
    const [ask, id] = [buy({ payment_option: onSolana }), "5".repeat(88)];
    const first = await call("gate_check_x402", ask);
    await outcome(first.permit_hash, "failed", `sig_${id}`);
    await release(ledger, first.permit_hash, async () => "allow again");
    const second = await call("gate_check_x402", ask);
    expect((await outcome(second.permit_hash, "settled", id)).deny_reasons).toEqual(["settlement_ref_reused"]);
  });

  it("goes to the payment whose amount it had even after a person lifted that one", async () => {
    const { call, outcome, ledger } = await agent();
    const unknown = await call("gate_check_x402", buy());
    const lifted = await call("gate_check_x402", buy({ resource_url: "https://seller.example/other", payment_option: { ...onBase, amount: "50000" } }));
    await outcome(unknown.permit_hash, "settled", TX, "0.050000");
    await release(ledger, lifted.permit_hash, async () => "allow again");
    expect((await outcome(unknown.permit_hash, "settled", TX)).deny_reasons).toEqual(["settlement_ref_reused"]);
  });

  it("goes to the payment whose amount it had, not to the permit named by mistake", async () => {
    const { call, outcome } = await agent();
    const unknown = await call("gate_check_x402", buy());
    const paid = await call("gate_check_x402", buy({ resource_url: "https://seller.example/other", payment_option: { ...onBase, amount: "50000" } }));
    // The agent has the id of the second payment and names the first permit.
    const mixed = await outcome(unknown.permit_hash, "settled", TX, "0.050000");
    expect(mixed.deny_reasons).toEqual(["settlement_amount_mismatch"]);
    expect(mixed.next).toContain("it belongs to another permit: check permit_hash. Never change the amount to make it fit.");
    // Changing the amount to fit does not work.
    expect(await outcome(unknown.permit_hash, "settled", TX)).toMatchObject({
      recorded: false, still_blocked: true, deny_reasons: ["settlement_ref_reused"],
    });
    expect((await call("gate_check_x402", buy())).allow).toBe(false);
    // Naming the right permit does.
    expect(await outcome(paid.permit_hash, "settled", TX, "0.050000")).toMatchObject({ recorded: true, still_blocked: false });
  });

  // Each of these was seen before the second payment was allowed.
  it.each([
    ["an unknown permit", (_other: string) => "0".repeat(64)],
    ["the permit of another purchase", (other: string) => other],
  ])("does not settle a later one when it was sent with %s", async (_name, under) => {
    const { call, outcome, ledger } = await agent();
    const other = await call("gate_check_x402", buy({ resource_url: "https://seller.example/other", payment_option: { ...onBase, amount: "50000" } }));
    const first = await call("gate_check_x402", buy());
    expect((await outcome(under(other.permit_hash), "settled", TX)).recorded).toBe(false);
    await release(ledger, first.permit_hash, async () => "allow again");
    const second = await call("gate_check_x402", buy());
    expect((await outcome(second.permit_hash, "settled", TX)).deny_reasons).toEqual(["settlement_ref_reused"]);
  });

  it("stays with its own payment after a wrong currency, which can be corrected", async () => {
    const { call, outcome } = await agent();
    const paid = await call("gate_check_x402", buy({ resource_url: "https://seller.example/other" }));
    const unknown = await call("gate_check_x402", buy());
    const slip = { permit_hash: paid.permit_hash, status: "settled", settlement_ref: TX, settled_amount: "0.020000", settled_currency: "USD" };
    expect((await call("gate_record_settlement", slip)).deny_reasons).toEqual(["settlement_amount_mismatch"]);
    // The same price, but another purchase.
    expect((await outcome(unknown.permit_hash, "settled", TX)).deny_reasons).toEqual(["settlement_ref_reused"]);
    expect((await call("gate_check_x402", buy())).allow).toBe(false);
    expect((await outcome(paid.permit_hash, "settled", TX)).recorded).toBe(true);
  });

  it("still settles its own payment after the amount was copied wrongly", async () => {
    const { call, outcome } = await agent();
    const first = await call("gate_check_x402", buy());
    // 0.030000 was refused, and 0.050000 is settled: neither can own the id.
    const at = (n: string, amount: string, over = {}) =>
      call("gate_check_x402", buy({ resource_url: `https://seller.example/${n}`, payment_option: { ...onBase, amount }, ...over }));
    expect((await at("refused", "30000", { approval: "" })).allow).toBe(false);
    const done = await at("done", "50000");
    expect((await outcome(done.permit_hash, "settled", `0x${"d4".repeat(32)}`, "0.050000")).recorded).toBe(true);
    for (const wrong of ["0.02", "0.030000", "0.050000"]) {
      expect((await outcome(first.permit_hash, "settled", TX, wrong)).deny_reasons).toEqual(["settlement_amount_mismatch"]);
    }
    expect((await outcome(first.permit_hash, "settled", TX)).recorded).toBe(true);
  });

  describe("with the date the wallet shows", () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const day = 24 * 60;
    async function paid() {
      const a = await agent();
      const { permit_hash } = await a.call("gate_check_x402", buy());
      const settle = (settled_at?: string, hash = permit_hash, over: Record<string, unknown> = {}) =>
        a.call("gate_record_settlement", { permit_hash: hash, status: "settled", settlement_ref: TX, settled_amount: "0.020000", settled_currency: "USDC", settled_at, ...over });
      return { ...a, settle, permit_hash };
    }

    it.each([
      ["days ago", ago(2 * day)],
      ["ten minutes ago", ago(10)],
      ["in another zone", ago(10 - 330).replace("Z", "+05:30")],
      ["in a zone without a colon", ago(10 + 300).replace("Z", "-0500")],
      ["in a zone of hours only", ago(10 + 300).replace("Z", "-05")],
      ["with a space and UTC", ago(10).replace("T", " ").replace(/\..*/, " UTC")],
      ["without a zone", ago(2 * day).slice(0, 19)],
      ["a day alone", ago(3 * day).slice(0, 10)],
    ])("is another purchase if it is older than the permit: %s", async (_name, at) => {
      const { settle, call } = await paid();
      const r = await settle(at);
      expect(r).toMatchObject({ recorded: false, still_blocked: true, deny_reasons: ["settlement_before_permit"] });
      expect(r.next).toContain("that date is before this payment was allowed");
      expect((await call("gate_check_x402", buy())).allow).toBe(false);
    });

    it.each([
      ["now", ago(0)],
      ["a clock that is a little behind", ago(4)],
      ["only the minute", ago(0).slice(0, 16) + "Z"],
      ["local time without a zone, in the far west", ago(11 * 60).slice(0, 19)],
      ["today, a day alone", ago(0).slice(0, 10)],
      ["left out", undefined],
      ["not a time", "just now"],
      ["not a day", "2026-02-31T99:00:00Z"],
      ["now, in a zone without a colon", ago(300).replace("Z", "-0500")],
    ])("settles its own payment: %s", async (_name, at) => {
      const { settle } = await paid();
      expect(await settle(at)).toMatchObject({ recorded: true, still_blocked: false });
    });

    it("stays too old when the date is left out, and can be corrected", async () => {
      const { settle } = await paid();
      await settle(ago(2 * day));
      expect((await settle()).deny_reasons).toEqual(["settlement_before_permit"]);
      expect((await settle("yesterday")).deny_reasons).toEqual(["settlement_before_permit"]);
      expect((await settle("2026-02-31T99:00:00Z")).deny_reasons).toEqual(["settlement_before_permit"]);
      expect((await settle(ago(0))).recorded).toBe(true);
    });

    it("goes by the last date given", async () => {
      const { settle, permit_hash } = await paid();
      await settle(ago(2 * day));
      expect((await settle(ago(0), permit_hash, { settled_amount: "0.02" })).deny_reasons).toEqual(["settlement_amount_mismatch"]);
      expect((await settle()).recorded).toBe(true);
    });

    it("says nothing about another id", async () => {
      const { settle, permit_hash } = await paid();
      await settle(ago(2 * day));
      expect((await settle(undefined, permit_hash, { settlement_ref: `0x${"b2".repeat(32)}` })).recorded).toBe(true);
    });

    it("still settles the older payment that it belongs to", async () => {
      const { settle, call, path } = await paid();
      const older = await call("gate_check_x402", buy({ resource_url: "https://seller.example/other" }));
      const rows = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      rows.find((e) => e.permit_hash === older.permit_hash).timestamp = ago(3 * day);
      writeFileSync(path, rows.map((e) => JSON.stringify(e) + "\n").join(""));
      expect((await settle(ago(2 * day))).deny_reasons).toEqual(["settlement_before_permit"]);
      expect((await settle(undefined, older.permit_hash)).recorded).toBe(true);
    });

    it("ignores a date in the record file that is not text", async () => {
      const { settle, path } = await paid();
      await settle(ago(2 * day));
      const rows = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      rows.at(-1).settled_at = 1766000000;
      writeFileSync(path, rows.map((e) => JSON.stringify(e) + "\n").join(""));
      expect((await settle()).recorded).toBe(true);
    });

    it("does not take a date from a note", async () => {
      const { settle, call, permit_hash } = await paid();
      await call("gate_record_settlement", { permit_hash, status: "failed", settlement_ref: `no reply, maybe ${TX}`, settled_amount: "0.020000", settled_currency: "USDC", settled_at: ago(2 * day) });
      expect((await settle()).recorded).toBe(true);
    });
  });

  it("is not one of the hashes the gate gave out", async () => {
    const { call, outcome } = await agent();
    const answer = await call("gate_check_x402", buy());
    const { permit_hash } = answer;
    const refused = await call("gate_check_x402", buy({ resource_url: "https://seller.example/other", approval: "" }));
    const hashes: string[] = JSON.stringify([answer, refused]).match(/\b[0-9a-f]{64}\b/g)!;
    expect(new Set(hashes)).toEqual(new Set([permit_hash, refused.permit_hash]));
    for (const hash of hashes) {
      for (const ref of [`0x${hash}`, `0x${hash.toUpperCase()}`]) {
        expect((await outcome(permit_hash, "settled", ref)).deny_reasons).toEqual(["settlement_ref_invalid"]);
      }
    }
  });

  it("still settles its own payment after a mistyped permit or a refused reuse", async () => {
    const { call, outcome } = await agent();
    const first = await call("gate_check_x402", buy());
    const second = await call("gate_check_x402", buy({ resource_url: "https://seller.example/other" }));
    expect((await outcome("0".repeat(64), "settled", TX)).deny_reasons).toEqual(["unknown_permit"]);
    await outcome(first.permit_hash, "refunded", TX);
    expect((await outcome(second.permit_hash, "settled", TX)).deny_reasons).toEqual(["settlement_ref_reused"]);
    expect((await outcome(first.permit_hash, "settled", TX)).recorded).toBe(true);
  });
});

describe("which payment to look for in the wallet", () => {
  it("is named by time, amount and seller wherever the agent is sent there", async () => {
    const { call, outcome, ledger } = await agent();
    const first = await call("gate_check_x402", buy());
    const since = ledger.findPermit(first.permit_hash)!.timestamp;
    expect(first.next).toContain(`look in the wallet for a payment made after ${since}`);
    const { detail } = (await call("gate_check_x402", buy())).checks.duplicate_intent;
    for (const part of [`allowed at ${since}`, `0.020000 USDC to ${BASE_SELLER}, sent after that time`, "an older payment is another purchase", "not for something else from the same seller at the same price"]) {
      expect(detail).toContain(part);
    }
    const noted = await outcome(first.permit_hash, "failed", "timeout");
    expect(noted.blocked_since).toBe(since);
    expect(noted.next).toContain(`a payment made after ${since}: an older one is another purchase`);
    let shown = "";
    await release(ledger, first.permit_hash, async (q) => ((shown = q), ""));
    expect(shown).toContain(`Allowed:  ${since}`);
    expect(shown).toContain("before the time it was allowed is another one.");
  });
});

describe("what the agent is told after recording an outcome", () => {
  const STOP = "Do not pay again.";
  const AGAIN = "Paying again is a second purchase and needs the person's agreement.";

  it("names what was wrong, and says blocked only when it is", async () => {
    const { call, outcome, path } = await agent();
    const unknown = await outcome("0".repeat(64), "settled", `0x${"c3".repeat(32)}`);
    expect(unknown).toMatchObject({ recorded: false, still_blocked: null, blocked_by: null, blocked_since: null });
    expect(unknown.next).toMatch(/^Not recorded: no allowed payment has this permit_hash\./);
    expect(unknown.next).not.toContain("blocked");

    const { permit_hash } = await call("gate_check_x402", buy());
    for (const [ref, amount, says] of [
      [TX, "0.030000", "the amount or currency is not what this permit allowed"],
      ["timeout", "0.020000", "that is not a transaction or charge id"],
    ] as const) {
      const r = await outcome(permit_hash, "settled", ref, amount);
      expect(r).toMatchObject({ recorded: false, still_blocked: true, blocked_by: permit_hash });
      for (const part of [says, STOP, releaseCommand(path, permit_hash)]) expect(r.next).toContain(part);
    }

    const paid = await outcome(permit_hash, "settled", TX);
    expect(paid).toMatchObject({ recorded: true, still_blocked: false, blocked_by: null });
    expect(paid.next).toMatch(/^Recorded as paid\./);
    expect(paid.next).toContain(AGAIN);
    // Once it is settled, neither a mistake nor a note blocks it again.
    for (const [status, ref, amount] of [["settled", TX, "0.030000"], ["refunded", "money came back", "0.020000"]] as const) {
      const r = await outcome(permit_hash, status, ref, amount);
      expect(r).toMatchObject({ still_blocked: false, blocked_by: null });
      expect(r.next).toContain(AGAIN);
      expect(r.next).not.toContain("stays blocked");
    }
  });

  it("names the other payment when that is the one that blocks", async () => {
    const { call, outcome, ledger, path } = await agent();
    const first = await call("gate_check_x402", buy());
    // 0.1.1 allowed a second payment after an agent said "failed".
    const row = ledger.findPermit(first.permit_hash)!;
    const other = "c".repeat(64);
    ledger.append({ ...row, decision_id: "old", nonce: "other", permit_hash: other });
    const r = await outcome(first.permit_hash, "settled", TX);
    expect(r).toMatchObject({ recorded: true, still_blocked: true, blocked_by: other });
    expect(r.next).toMatch(/^Recorded as paid\. The same payment stays blocked, because another one/);
    for (const part of [STOP, releaseCommand(path, other)]) expect(r.next).toContain(part);
    expect((await call("gate_check_x402", buy())).checks.duplicate_intent.detail).toContain(other);

    const never = async () => { throw new Error("asked"); };
    expect((await release(ledger, first.permit_hash, never)).message).toContain(releaseCommand(path, other));
    expect((await release(ledger, other, async () => "allow again")).message).toBe("Lifted. The same payment can be allowed again.");
  });

  it("says to stop when the ledger cannot be used", async () => {
    const { call, outcome, path } = await agent();
    const { permit_hash } = await call("gate_check_x402", buy());
    appendFileSync(path, "{half a line");
    const r = await outcome(permit_hash, "settled", TX);
    expect(r).toMatchObject({ recorded: false, still_blocked: true, blocked_by: null, deny_reasons: ["ledger_unreadable"] });
    expect(r.next).toContain("could not use its ledger");
    expect(r.next).toContain(STOP);
  });

  it.each([["0.020000", ["ledger_append_failed"]], ["0.030000", ["settlement_amount_mismatch", "ledger_append_failed"]]])(
    "says to stop when an outcome of %s cannot be written", async (amount, reasons) => {
      const { call, outcome, ledger } = await agent();
      const { permit_hash } = await call("gate_check_x402", buy());
      ledger.append = () => { throw new Error("disk full"); };
      const r = await outcome(permit_hash, "settled", TX, amount);
      expect(r).toMatchObject({ recorded: false, still_blocked: true, blocked_by: null, deny_reasons: reasons });
      expect(r.next).toContain("could not use its ledger");
    });
});

describe("a person lifts the block", () => {
  it("only by typing the words, after seeing the payment", async () => {
    const { call, ledger } = await agent();
    const first = await call("gate_check_x402", buy());
    let shown = "";
    for (const answer of ["", "y", "yes", "allow", "allow a", "allow again please", "not allow again"]) {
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

  it("warns while the agent may still be about to pay, and not after", async () => {
    const { call, ledger } = await agent();
    const first = await call("gate_check_x402", buy());
    const row = ledger.findPermit(first.permit_hash)!;
    const ended = "d".repeat(64);
    ledger.append({ ...row, permit_hash: ended, nonce: "ended", expires_at: new Date(Date.now() - 1000).toISOString() });
    let shown = "";
    const keep = async (q: string) => ((shown = q), "");
    await release(ledger, first.permit_hash, keep);
    expect(shown).toContain("This permit has not ended.");
    expect(shown).toContain(row.expires_at!);
    await release(ledger, ended, keep);
    expect(shown).not.toContain("has not ended");
  });

  it("says so when another payment for the same purchase is still open", async () => {
    const { call, ledger, path } = await agent();
    const first = await call("gate_check_x402", buy());
    const other = "e".repeat(64);
    ledger.append({ ...ledger.findPermit(first.permit_hash)!, permit_hash: other, nonce: "other" });
    const r = await release(ledger, first.permit_hash, async () => "allow again");
    expect(r.released).toBe(true);
    expect(r.message).toContain("still blocked by another payment");
    expect(r.message).toContain(releaseCommand(path, other));
    expect((await call("gate_check_x402", buy())).allow).toBe(false);
  });

  it("writes nothing if the payment was recorded while the person was looking", async () => {
    const { call, outcome, ledger, path } = await agent();
    const first = await call("gate_check_x402", buy());
    let before = "";
    const r = await release(ledger, first.permit_hash, async () => {
      await outcome(first.permit_hash, "settled", TX);
      before = readFileSync(path, "utf8");
      return "allow again";
    });
    expect(r.released).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("does not write while another gate is deciding", async () => {
    const { call, ledger, path } = await agent();
    const first = await call("gate_check_x402", buy());
    const before = readFileSync(path, "utf8");
    await expect(release(ledger, first.permit_hash, async () => (writeFileSync(`${path}.lock`, ""), "allow again")))
      .rejects.toThrow("another gate process holds");
    expect(readFileSync(path, "utf8")).toBe(before);
  }, 10_000);

  it("needs a terminal on both sides", () => {
    const [yes, no] = [{ isTTY: true }, {}];
    const at = (stdin: object, stdout: object) => atTerminal({ stdin, stdout });
    expect([at(yes, yes), at(yes, no), at(no, yes), at(no, no)]).toEqual([true, false, false, false]);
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

  it("writes nothing but protocol messages to stdout", () => {
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
    const r = spawnSync(process.execPath, ["--import", "tsx", CLI, "--stdio"], {
      encoding: "utf8", input: `${JSON.stringify(init)}\n`, env: { ...process.env, GATE_LEDGER_PATH: newPath() },
    });
    const lines = r.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ jsonrpc: "2.0", id: 1 });
  }, 20_000);

  it("refuses a ledger path that depends on the folder it starts in", () => {
    for (const path of ["ledger.jsonl", "./data/ledger.jsonl", "~/ledger.jsonl"]) {
      expect(() => loadConfig({ GATE_LEDGER_PATH: path })).toThrow("must be a full path");
    }
    const r = run(["--stdio"], { GATE_LEDGER_PATH: "./ledger.jsonl" });
    expect(r.status).toBe(1);
    // One line, not a stack trace.
    expect(r.stderr.trim()).toMatch(/^GATE_LEDGER_PATH must be a full path[^\n]*$/);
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
