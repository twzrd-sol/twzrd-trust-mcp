import type { Express, Request, Response } from "express";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig, type GateConfig } from "./config.js";
import { Gate } from "./gate.js";
import { JsonlLedger } from "./ledger.js";

function textResult(payload: unknown): {
  content: { type: "text"; text: string }[];
} {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

const quoteShape = z.object({
  quoted_amount: z.string(),
  quoted_currency: z.enum(["USD", "USDC"]),
  quoted_merchant: z.string(),
  quoted_resource_url: z.string(),
  quoted_expires_at: z.string(),
});

const x402Shape = z
  .object({
    scheme: z.literal("exact"),
    network: z.enum([
      "eip155:8453",
      "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    ]),
    asset: z.string(),
    payTo: z.string(),
    amount: z.string(),
    resource: z.object({ url: z.string() }),
  })
  .optional();

const sptShape = z
  .object({
    max_amount: z.number(),
    currency: z.enum(["USD", "USDC"]),
    expires_at: z.string(),
    // Must be absent/null; a set value is rejected by the gate.
    // It must be in the schema (not stripped) so the gate can see it.
    recurring_interval: z.string().nullable().optional(),
  })
  .optional();

export function createMcpServer(config: GateConfig, gate: Gate): McpServer {
  const server = new McpServer({
    name: "twzrd-trust-mcp",
    version: "0.1.1",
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
    "gate_check_permit",
    "Run input, confirmation, expiry, rail/network/currency, allowlist, quote binding, per-tx / x402 / daily caps, replay, rail-fallback, and duplicate-intent (same resource + amount already allowed, to any recipient, outcome not recorded) checks in order, then issue a signed permit receipt on allow. Logs the decision to the JSONL ledger BEFORE returning. A deny never executes. Quote object is required; SHA256(JCS(quote)) is verified pre-execution.",
    {
      buyer_intent: z.string(),
      rail: z.enum(["stripe_spt", "stripe_card", "usdc_x402"]),
      network: z
        .enum([
          "eip155:8453",
          "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        ])
        .nullable(),
      seller_id: z.string().nullable(),
      merchant_or_recipient: z.string(),
      resource_url: z.string(),
      exact_amount: z.string(),
      currency: z.enum(["USD", "USDC"]),
      quote_digest: z.string(),
      expires_at: z.string(),
      nonce: z.string(),
      confirmation_ref: z.string(),
      quote: quoteShape,
      x402_requirement: x402Shape,
      spt_limits: sptShape,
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
        quote_digest: args.quote_digest,
        expires_at: args.expires_at,
        nonce: args.nonce,
        confirmation_ref: args.confirmation_ref,
        quote: args.quote,
        x402_requirement: args.x402_requirement,
        spt_limits: args.spt_limits,
      });
      return textResult(result);
    },
  );

  server.tool(
    "gate_record_settlement",
    "Record what happened to an allowed payment. Until this is called, the same payment (resource + amount, to any recipient) stays blocked, even after its permit expires. Record 'failed' only after checking with the wallet or the seller that no money moved: a timeout or a lost reply is not a failure. Amount and currency must match the permit exactly, or the settlement is rejected.",
    {
      permit_hash: z.string(),
      settlement_ref: z.string(),
      status: z.enum(["settled", "failed", "refunded"]),
      settled_amount: z.string(),
      settled_currency: z.enum(["USD", "USDC"]),
      settled_at: z.string().optional(),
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
      return textResult(result);
    },
  );

  void config;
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

// Run only when executed directly, not when imported by tests.
const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  start();
}
