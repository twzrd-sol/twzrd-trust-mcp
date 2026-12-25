// What the gate does when something has gone wrong. In every case here,
// allowing the payment could charge someone twice.
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { Gate } from "../src/gate.js";
import { JsonlLedger } from "../src/ledger.js";
import { createApp } from "../src/server.js";
import type { GateCheckPermitInput } from "../src/types.js";

const SELLER = "0x1111111111111111111111111111111111111111";
// Typed here rather than imported, so a typo in src cannot agree with
// itself. Checked on Base: symbol() at this address returns USDC.
const USDC_ON_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const newLedger = () => join(mkdtempSync(join(tmpdir(), "twzrd-trust-")), "ledger.jsonl");
const SELLER_ON_SOLANA = "So1anaSe11er1111111111111111111111111111111";
const SELLER_ON_STRIPE = "acct_seller";
const config = (path = newLedger()) =>
  loadConfig({
    GATE_ALLOWLIST: [SELLER, SELLER_ON_SOLANA, SELLER_ON_STRIPE].join(","),
    GATE_LEDGER_PATH: path,
  });

function purchase(asset = USDC_ON_BASE, url = "https://seller.example/credits"): GateCheckPermitInput {
  const expires_at = new Date(Date.now() + 600_000).toISOString();
  const quote = {
    quoted_amount: "5.000000",
    quoted_currency: "USDC" as const,
    quoted_merchant: SELLER,
    quoted_resource_url: url,
    quoted_expires_at: expires_at,
  };
  return {
    buyer_intent: `buy credits ${randomUUID()}`,
    rail: "usdc_x402",
    network: "eip155:8453",
    seller_id: null,
    merchant_or_recipient: SELLER,
    resource_url: url,
    exact_amount: "5.000000",
    currency: "USDC",
    quote_digest: Gate.computeQuoteDigest(quote),
    expires_at,
    nonce: randomUUID(),
    confirmation_ref: "user-yes-1",
    quote,
    x402_requirement: {
      scheme: "exact",
      network: "eip155:8453",
      asset,
      payTo: SELLER,
      amount: "5000000",
      resource: { url },
    },
  };
}

/** The same purchase, paid to the seller's Solana address. */
function onSolana(): GateCheckPermitInput {
  const p = purchase();
  const quote = { ...p.quote, quoted_merchant: SELLER_ON_SOLANA };
  const network = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  return {
    ...p,
    network,
    merchant_or_recipient: SELLER_ON_SOLANA,
    quote,
    quote_digest: Gate.computeQuoteDigest(quote),
    x402_requirement: {
      ...p.x402_requirement!,
      network,
      asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      payTo: SELLER_ON_SOLANA,
    },
  };
}

/** The same purchase, paid by card. */
function byCard(): GateCheckPermitInput {
  const { x402_requirement: _, ...p } = purchase();
  const quote = {
    ...p.quote,
    quoted_amount: "5.00",
    quoted_currency: "USD" as const,
    quoted_merchant: SELLER_ON_STRIPE,
  };
  return {
    ...p,
    rail: "stripe_card",
    network: null,
    seller_id: SELLER_ON_STRIPE,
    merchant_or_recipient: SELLER_ON_STRIPE,
    exact_amount: "5.00",
    currency: "USD",
    quote,
    quote_digest: Gate.computeQuoteDigest(quote),
  };
}

describe("a retry that looks different", () => {
  const first = "https://seller.example/a/credits?plan=1&unit=usd";
  const same = [
    "https://SELLER.example/a/credits?plan=1&unit=usd",
    "https://seller.example:443/a/credits?plan=1&unit=usd",
    "https://seller.example./a/credits?plan=1&unit=usd",
    "https://me@seller.example/a/credits?plan=1&unit=usd",
    "https://seller.example/a/credits?plan=1&unit=usd#top",
    "https://seller.example/a/credits/?plan=1&unit=usd",
    "https://seller.example/a/b/../credits?plan=1&unit=usd",
    "https://seller.example/a/%63redits?plan=1&unit=usd",
    "https://seller.example/a/credits?unit=usd&plan=1",
    "https://seller.example/a/credits?plan=%31&unit=usd",
  ];
  for (const url of same) {
    it(`is refused when the address is spelled ${url}`, () => {
      const gate = new Gate(config());
      expect(gate.checkPermit(purchase(USDC_ON_BASE, first)).allow).toBe(true);
      const retry = gate.checkPermit(purchase(USDC_ON_BASE, url));
      expect(retry.deny_reasons).toEqual(["duplicate_intent_pending"]);
    });
  }

  it("treats an empty query and a bare host slash as the same address", () => {
    const gate = new Gate(config());
    expect(gate.checkPermit(purchase(USDC_ON_BASE, "https://seller.example")).allow).toBe(true);
    const retry = gate.checkPermit(purchase(USDC_ON_BASE, "https://seller.example/?"));
    expect(retry.deny_reasons).toEqual(["duplicate_intent_pending"]);
  });

  it("does not refuse a different address", () => {
    const gate = new Gate(config());
    for (const url of [
      first,
      "https://seller.example/a/credits?plan=2&unit=usd",
      "https://seller.example/a/Credits?plan=1&unit=usd",
      "https://seller.example/a%2Fcredits?plan=1&unit=usd",
      "https://seller.example:8443/a/credits?plan=1&unit=usd",
      "https://other.example/a/credits?plan=1&unit=usd",
    ]) {
      const r = gate.checkPermit(purchase(USDC_ON_BASE, url));
      expect(r.deny_reasons, url).toEqual([]);
    }
  });

  it("refuses an address that cannot be read", () => {
    const r = new Gate(config()).checkPermit(purchase(USDC_ON_BASE, "https://[seller"));
    expect(r.deny_reasons).toEqual(["invalid_input"]);
  });

  const ways = { "USDC on Base": purchase, "USDC on Solana": onSolana, "a card": byCard };
  for (const [from, pay] of Object.entries(ways)) {
    for (const [to, retryWith] of Object.entries(ways)) {
      it(`is refused when ${from} is followed by ${to}, until the outcome is recorded`, () => {
        const gate = new Gate(config());
        const paid = pay();
        const allowed = gate.checkPermit(paid);
        expect(allowed.deny_reasons).toEqual([]);
        expect(gate.checkPermit(retryWith()).deny_reasons).toEqual(["duplicate_intent_pending"]);
        gate.recordSettlement({
          permit_hash: allowed.permit_hash as string,
          settlement_ref: paid.rail !== "usdc_x402" ? "pi_1" : paid.network === "eip155:8453" ? `0x${"a".repeat(64)}` : "5".repeat(88),
          status: "settled",
          settled_amount: paid.exact_amount,
          settled_currency: paid.currency,
        });
        expect(gate.checkPermit(retryWith()).deny_reasons).toEqual([]);
      });
    }
  }
});

describe("USDC on Base", () => {
  it("accepts the real token, in either letter case", () => {
    expect(new Gate(config()).checkPermit(purchase()).allow).toBe(true);
    expect(new Gate(config()).checkPermit(purchase(USDC_ON_BASE.toLowerCase())).allow).toBe(true);
  });

  it("refuses the address 0.1.0 expected, which has no contract", () => {
    const r = new Gate(config()).checkPermit(
      purchase("0x833589fCD6eDb6E08f4c7C32D4f71b54bd029029"),
    );
    expect(r.deny_reasons).toEqual(["invalid_input"]);
  });
});

describe("a damaged ledger", () => {
  const damage: [string, (path: string) => void][] = [
    ["a line cut short", (p) => writeFileSync(p, readFileSync(p, "utf8").slice(0, -40) + "\n")],
    ["a last line with no line end", (p) => writeFileSync(p, readFileSync(p, "utf8").slice(0, -1))],
    ["a line that is not a record", (p) => appendFileSync(p, "null\n")],
  ];
  for (const [name, hurt] of damage) {
    it(`refuses every payment and settlement after ${name}`, () => {
      const c = config();
      const gate = new Gate(c);
      const first = gate.checkPermit(purchase());
      expect(first.allow).toBe(true);
      hurt(c.ledgerPath);
      const before = readFileSync(c.ledgerPath, "utf8");
      const retry = gate.checkPermit(purchase());
      expect(retry.allow).toBe(false);
      expect(retry.deny_reasons).toEqual(["ledger_unreadable"]);
      expect(retry.permit_receipt).toBeNull();
      const settled = gate.recordSettlement({
        permit_hash: first.permit_hash as string,
        settlement_ref: "tx",
        status: "settled",
        settled_amount: "5.000000",
        settled_currency: "USDC",
      });
      expect(settled.recorded).toBe(false);
      expect(settled.deny_reasons).toEqual(["ledger_unreadable"]);
      expect(() => gate.status()).toThrow(/damaged/);
      expect(readFileSync(c.ledgerPath, "utf8")).toBe(before);
    });
  }
});

describe("an allowed payment the gate cannot read back", () => {
  const cases: [string, unknown][] = [
    ["currency", undefined],
    ["currency", "EUR"],
    ["exact_amount", undefined],
    ["exact_amount", "5"],
    ["resource_url", undefined],
    ["permit_hash", null],
    ["permit_hash", "$(touch oops)"],
    ["permit_hash", "A".repeat(64)],
    ["timestamp", "yesterday"],
    ["allow", "true"],
    ["type", "payment"],
  ];
  for (const [field, value] of cases) {
    it(`refuses everything when ${field} is ${String(value)}`, () => {
      const c = config();
      const gate = new Gate(c);
      expect(gate.checkPermit(purchase()).allow).toBe(true);
      const row = JSON.parse(readFileSync(c.ledgerPath, "utf8"));
      writeFileSync(c.ledgerPath, JSON.stringify({ ...row, [field]: value }) + "\n");
      expect(gate.checkPermit(purchase()).deny_reasons).toEqual(["ledger_unreadable"]);
    });
  }
});

describe("a lock deleted while it is in use", () => {
  it("refuses, and leaves another process's lock alone", () => {
    const ledger = new JsonlLedger(newLedger());
    const lock = `${ledger.path}.lock`;
    expect(() => ledger.withLock(() => unlinkSync(lock))).toThrow(/was deleted/);
    expect(() =>
      ledger.withLock(() => {
        unlinkSync(lock);
        writeFileSync(lock, "");
      }),
    ).toThrow(/was deleted/);
    expect(existsSync(lock)).toBe(true);
  });
});

describe("several gates on one ledger", () => {
  it("allows a payment once when four processes ask together", async () => {
    for (let round = 0; round < 5; round++) {
      const path = newLedger();
      const workers = [0, 1, 2, 3].map(() =>
        fork(fileURLToPath(new URL("./worker.ts", import.meta.url)), [path], {
          execArgv: ["--import", "tsx"],
        }),
      );
      let ready = 0;
      const results = await Promise.all(
        workers.map(
          (w) =>
            new Promise<{ allow: boolean; reasons: string[] }>((resolve, reject) => {
              w.on("error", reject);
              w.on("message", (m) => {
                if (m !== "ready") return resolve(m as { allow: boolean; reasons: string[] });
                if (++ready === workers.length) workers.forEach((x) => x.send("go"));
              });
            }),
        ),
      );
      expect(results.filter((r) => r.allow)).toHaveLength(1);
      for (const r of results.filter((x) => !x.allow)) {
        expect(r.reasons).toEqual(["duplicate_intent_pending"]);
      }
    }
  }, 30_000);

  it("refuses, and says which file to look at, when a lock is left behind", () => {
    const c = config();
    const gate = new Gate(c);
    const first = gate.checkPermit(purchase());
    writeFileSync(`${c.ledgerPath}.lock`, "");
    const r = gate.checkPermit(purchase());
    expect(r.deny_reasons).toEqual(["ledger_locked"]);
    expect(r.checks.ledger?.detail).toContain(`${c.ledgerPath}.lock`);
    const settled = gate.recordSettlement({
      permit_hash: first.permit_hash as string,
      settlement_ref: "tx",
      status: "failed",
      settled_amount: "5.000000",
      settled_currency: "USDC",
    });
    expect(settled.recorded).toBe(false);
    expect(settled.deny_reasons).toEqual(["ledger_locked"]);
    expect(() => gate.status()).toThrow(/another gate process/);
  }, 15_000);
});

describe("settings", () => {
  it("refuses a mistyped limit instead of using the highest one", () => {
    expect(() => loadConfig({ GATE_MAX_PER_TX_USD: "$5" })).toThrow(/GATE_MAX_PER_TX_USD/);
  });

  it("keeps the ledger in one place wherever the gate is started", () => {
    expect(isAbsolute(loadConfig({}).ledgerPath)).toBe(true);
  });
});

describe("over HTTP", () => {
  it("signs permits with the key gate_status shows, and refuses other hosts", async () => {
    const http = createApp(config()).listen(0, "127.0.0.1");
    await new Promise((r) => http.once("listening", r));
    const { port } = http.address() as AddressInfo;
    const call = async (name: string, args: Record<string, unknown>) => {
      const client = new Client({ name: "test", version: "0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)),
      );
      const r = (await client.callTool({ name, arguments: args })) as {
        content: { text: string }[];
      };
      await client.close();
      return JSON.parse(r.content[0]?.text ?? "null");
    };
    try {
      const permit = await call("gate_check_permit", { ...purchase() });
      expect(permit.allow).toBe(true);
      const status = await call("gate_status", {});
      expect(permit.permit_receipt.signer_pubkey).toBe(status.signer_pubkey);
      const code = await new Promise((resolve, reject) => {
        request(
          { port, host: "127.0.0.1", path: "/mcp", method: "POST", headers: { host: "evil.example" } },
          (res) => resolve(res.resume().statusCode),
        )
          .on("error", reject)
          .end();
      });
      expect(code).toBe(403);
    } finally {
      http.close();
    }
  });
});
