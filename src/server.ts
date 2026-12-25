import type { Express, Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { sha256CanonicalHex } from "./canonical.js";
import { loadConfig, type GateConfig } from "./config.js";
import { Gate, releaseCommand } from "./gate.js";
import { JsonlLedger } from "./ledger.js";
import type { GateCheckResult, SettlementResult } from "./types.js";
import { permitInputFor } from "./x402.js";

export const VERSION = "0.2.2";

function textResult(payload: unknown): {
  content: { type: "text"; text: string }[];
} {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

/** The decision, plus what to do about it in words an agent can follow. */
function decisionResult(r: GateCheckResult): ReturnType<typeof textResult> {
  const permit = r.permit_receipt;
  const next = permit
    ? `Allowed. Pay ${permit.exact_amount} ${permit.currency} to ${permit.merchant_or_recipient} once. Then call gate_record_settlement with this permit_hash. If the reply is lost, do not pay again: look in the wallet for a payment made after ${r.timestamp}.`
    : "Not allowed. Do not pay. The reason is under checks.";
  return textResult({ ...r, next });
}

/** Why an outcome was not recorded, and what would make it right. */
const NOT_RECORDED: Record<string, string> = {
  unknown_permit:
    "Not recorded: no allowed payment has this permit_hash. Copy it from the answer that allowed the payment.",
  settlement_amount_mismatch:
    "Not recorded: the amount or currency is not what this permit allowed. If they are what the payment shows, it belongs to another permit: check permit_hash. Never change the amount to make it fit. If they were copied wrongly, take both from permit_receipt.",
  settlement_ref_invalid:
    "Not recorded: that is not a transaction or charge id for this payment. On Base it is 0x and 64 hex digits, on Solana 64 to 88 letters and digits, for Stripe one word such as pi_123, without # or /. Take it from the wallet or the seller. Never guess one. If you have none, tell the person what happened and stop.",
  settlement_ref_reused:
    "Not recorded: that id was already given for another payment, or with another payment's amount. Look for this payment's own id in the wallet. If there is none, tell the person what happened and stop.",
  settlement_before_permit:
    "Not recorded: that date is before this payment was allowed. First check that the date and its time zone are copied exactly. If they are, it is another purchase: look for a later one in the wallet. If there is none, tell the person what happened and stop. Never change the date to make it fit.",
};

function outcomeResult(
  r: SettlementResult,
  status: "settled" | "failed" | "refunded",
  ledgerPath: string,
): ReturnType<typeof textResult> {
  const said: string[] = [];
  if (!r.recorded) {
    said.push(
      NOT_RECORDED[r.deny_reasons.at(-1) ?? ""] ??
        "Not recorded: the gate could not use its ledger, so it allows nothing. Do not pay again. Tell the person.",
    );
  } else said.push(status === "settled" ? "Recorded as paid." : "Noted.");

  if (r.blocked_by !== null) {
    said.push(
      r.blocked_by === r.permit_hash
        ? "The same payment stays blocked, because this one may have gone through."
        : `The same payment stays blocked, because another one for it, permit ${r.blocked_by}, may have gone through.`,
      `Do not pay again. Ask the person to look in the wallet for a payment made after ${r.blocked_since}: an older one is another purchase. If there is none, only they can lift this, in a terminal: ${releaseCommand(ledgerPath, r.blocked_by)}`,
    );
  } else if (r.still_blocked === false) {
    if (r.recorded && status === "settled") {
      said.push("If you did not get what was bought, ask the seller about this transaction.");
    }
    said.push("Paying again is a second purchase and needs the person's agreement.");
  }
  return textResult({ ...r, next: said.join(" ") });
}

const networkShape = z.enum([
  "eip155:8453",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
]);

/** One entry of a seller's `accepts` list. Members the gate does not read are dropped. */
const paymentOptionShape = z.object({
  scheme: z.literal("exact"),
  network: networkShape.describe("eip155:8453 is Base, the other is Solana"),
  asset: z.string().describe("The coin's address, as the seller sent it"),
  payTo: z.string().describe("The seller's address, as the seller sent it"),
  amount: z.string().describe("As the seller sent it: whole millionths of a USDC, so 10000 is one cent"),
});

const quoteShape = z.object({
  quoted_amount: z.string(),
  quoted_currency: z.enum(["USD", "USDC"]),
  quoted_merchant: z.string(),
  quoted_resource_url: z.string(),
  quoted_expires_at: z.string(),
});

const x402Shape = paymentOptionShape
  .extend({ resource: z.object({ url: z.string() }) })
  .optional();

const sptShape = z
  .object({
    max_amount: z.number().describe("In cents"),
    currency: z.enum(["USD", "USDC"]),
    expires_at: z.string(),
    // Must be absent/null; a set value is rejected by the gate.
    // It must be in the schema (not stripped) so the gate can see it.
    recurring_interval: z.string().nullable().optional(),
  })
  .optional();

const approvalRule =
  "Only after the person agreed to this exact payment. Never make one up";

export function createMcpServer(config: GateConfig, gate: Gate): McpServer {
  const server = new McpServer({
    name: "twzrd-trust-mcp",
    version: VERSION,
  });

  server.tool(
    "gate_status",
    "Gate config, mode, hard clamps, daily spend (UTC day), and ledger counts. Read-only.",
    {},
    async () => {
      return textResult(gate.status());
    },
  );

  server.tool(
    "gate_check_x402",
    "Ask before paying a seller that answered 402 Payment Required (x402 version 2, USDC on Base or Solana). Copy the seller's payment option as it is. Pay only if allow is true, once, then call gate_record_settlement. The same purchase is refused until it is known what happened to this one.",
    {
      buying: z.string().describe("What is being bought, in a few words"),
      resource_url: z.string().describe("The https address being paid for: resource.url in the seller's answer"),
      payment_option: paymentOptionShape.describe("The entry of the seller's accepts list you would pay, copied unchanged"),
      approval: z
        .string()
        .optional()
        .describe(`What the person said to approve it. ${approvalRule}. Leave it out if nobody agreed: the answer is then no`),
    },
    async (args) => decisionResult(gate.checkPermit(permitInputFor(args))),
  );

  server.tool(
    "gate_check_permit",
    "Ask before paying by Stripe card or shared payment token. Also takes USDC over x402, but gate_check_x402 is simpler for that. The amount, seller, resource and expiry must be the same everywhere they appear. Pay only if allow is true, once, then call gate_record_settlement. The same purchase is refused until it is known what happened to this one.",
    {
      buyer_intent: z.string().describe("What is being bought, in up to 500 characters"),
      rail: z.enum(["stripe_spt", "stripe_card", "usdc_x402"]).describe("stripe_spt is a shared payment token"),
      network: networkShape.nullable().describe("null for Stripe"),
      seller_id: z.string().nullable().describe("The Stripe seller id. null for x402"),
      merchant_or_recipient: z.string().describe("Who gets the money: the seller id, or the payTo address for x402"),
      resource_url: z.string().describe("The https address of what is being bought"),
      exact_amount: z.string().describe('In whole units: "5.00" for USD, "5.000000" for USDC'),
      currency: z.enum(["USD", "USDC"]),
      quote_digest: z
        .string()
        .optional()
        .describe("SHA-256 of the quote as RFC 8785 canonical JSON. Leave it out and the gate computes it"),
      expires_at: z.string().describe("When the permit ends, ISO 8601, at most 24 hours ahead. The same as quoted_expires_at"),
      nonce: z.string().optional().describe("A new random UUID v4. Leave it out and the gate makes one"),
      confirmation_ref: z.string().describe(`user-yes- followed by what the person said to approve it. ${approvalRule}`),
      quote: quoteShape.describe("What the seller asked for"),
      x402_requirement: x402Shape.describe("Required for x402: the seller's payment option, plus resource.url"),
      spt_limits: sptShape.describe("Required for stripe_spt: the token's own limits"),
    },
    async (args) => {
      const result = gate.checkPermit({
        buyer_intent: args.buyer_intent,
        rail: args.rail,
        network: args.network,
        seller_id: args.seller_id,
        merchant_or_recipient: args.merchant_or_recipient,
        resource_url: args.resource_url,
        exact_amount: args.exact_amount,
        currency: args.currency,
        quote_digest: args.quote_digest ?? sha256CanonicalHex(args.quote),
        expires_at: args.expires_at,
        nonce: args.nonce ?? randomUUID(),
        confirmation_ref: args.confirmation_ref,
        quote: args.quote,
        x402_requirement: args.x402_requirement,
        spt_limits: args.spt_limits,
      });
      return decisionResult(result);
    },
  );

  server.tool(
    "gate_record_settlement",
    "Record what happened to an allowed payment. Record settled with the transaction id from the wallet or the seller: that frees the same purchase for another time. It must be a payment made after the permit was allowed: an older one is another purchase. Never guess an id. A timeout or a lost reply tells you nothing: look in the wallet, and if you cannot, tell the person. failed and refunded are kept as a note, and only a person can then lift the block.",
    {
      permit_hash: z.string().describe("From the answer that allowed the payment"),
      settlement_ref: z.string().describe("settled: only the transaction id. For Stripe use the pi_ id if there is one, so that a payment always has the same id. Otherwise: what you know and how, naming no other payment's id"),
      status: z.enum(["settled", "failed", "refunded"]),
      settled_amount: z.string().describe("Exactly as in permit_receipt.exact_amount"),
      settled_currency: z.enum(["USD", "USDC"]),
      settled_at: z.string().optional().describe("When it was paid, copied from the wallet or the seller, as ISO 8601 with the time zone. Leave it out if they do not say"),
    },
    async (args) => {
      const result = gate.recordSettlement({
        permit_hash: args.permit_hash,
        settlement_ref: args.settlement_ref,
        status: args.status,
        settled_amount: args.settled_amount,
        settled_currency: args.settled_currency,
        settled_at: args.settled_at,
      });
      return outcomeResult(result, args.status, config.ledgerPath);
    },
  );

  return server;
}

export function createApp(config: GateConfig): Express {
  // Also refuses requests whose Host is not this machine, so a web
  // page open in the user's browser cannot reach the gate.
  const app = createMcpExpressApp();
  // One gate for the life of the server: a new one per request would
  // sign every permit with a key that gate_status never shows.
  const gate = new Gate(config, new JsonlLedger(config.ledgerPath));

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ ok: true, service: "twzrd-trust-mcp", mode: config.mode });
  });

  // Stateless Streamable HTTP: one transport per request.
  app.post("/mcp", async (req: Request, res: Response) => {
    const server = createMcpServer(config, gate);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on("close", () => {
      void transport.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : "Internal error",
          },
          id: null,
        });
      }
    }
  });

  app.get("/mcp", (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed. Use POST /mcp." },
      id: null,
    });
  });

  return app;
}

export function start(): void {
  const config = loadConfig();
  const app = createApp(config);
  app.listen(config.port, "127.0.0.1", (err?: Error) => {
    if (err) {
      console.error(`twzrd-trust-mcp could not start: ${err.message}`);
      process.exitCode = 1;
      return;
    }
    // eslint-disable-next-line no-console
    console.log(
      `twzrd-trust-mcp listening on http://127.0.0.1:${config.port}/mcp (mode=${config.mode})`,
    );
  });
}

/** The agent starts the gate itself and talks to it over stdin and stdout. */
export async function startStdio(): Promise<void> {
  const config = loadConfig();
  const gate = new Gate(config, new JsonlLedger(config.ledgerPath));
  // Nothing else may write to stdout: it carries the protocol.
  await createMcpServer(config, gate).connect(new StdioServerTransport());
}

// Run only when executed directly, not when imported by tests.
const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  start();
}
