// Polyfill BigInt.toJSON for JSON.stringify compatibility (stacks.js uses BigInt extensively)
// This must be at the top before any other imports that might use BigInt
(BigInt.prototype as any).toJSON = function () {
  return this.toString();
};

/**
 * x402 Stacks API Host
 *
 * Cloudflare Worker exposing APIs on a pay-per-use basis using the x402 protocol.
 * Supports STX, sBTC, and USDCx payments via Stacks blockchain.
 */

import { fromHono } from "chanfana";
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Env, AppContext, AppVariables, TokenType, PricingTier } from "./types";
import type { MetricsRecord } from "./durable-objects/MetricsDO";
import { TIER_PRICING } from "./services/pricing";
import { loggerMiddleware } from "./utils/logger";
import { x402Middleware } from "./middleware/x402";
import { getPrePaymentValidator } from "./middleware/pre-payment-validation";

// Inference endpoints
import { OpenRouterListModels, OpenRouterChat } from "./endpoints/inference/openrouter";
import { CloudflareListModels, CloudflareChat } from "./endpoints/inference/cloudflare";

// Stacks endpoints
import {
  AddressConvert,
  DecodeClarity,
  DecodeTransaction,
  Profile,
  VerifyMessage,
  VerifySIP018,
} from "./endpoints/stacks";

// Hashing endpoints
import {
  HashSha256,
  HashSha512,
  HashSha512_256,
  HashKeccak256,
  HashHash160,
  HashRipemd160,
} from "./endpoints/hashing";

// Storage endpoints
import {
  KvGet,
  KvSet,
  KvDelete,
  KvList,
  PasteCreate,
  PasteGet,
  PasteDelete,
  DbQuery,
  DbExecute,
  DbSchema,
  SyncLock,
  SyncUnlock,
  SyncExtend,
  SyncStatus,
  SyncList,
  QueuePush,
  QueuePop,
  QueuePeek,
  QueueStatus,
  QueueClear,
  MemoryStore,
  MemorySearch,
  MemoryDelete,
  MemoryList,
  MemoryClear,
} from "./endpoints/storage";

// Dashboard endpoint
import { Dashboard } from "./endpoints/dashboard";

// AX discovery routes
import { axDiscoveryRouter } from "./endpoints/ax-discovery";

// x402 manifest generator
import { generateX402Manifest } from "./utils/x402-schema";
import {
  PAYMENT_LIFECYCLE_METADATA,
  PAYMENT_PUBLIC_LIFECYCLE,
} from "./utils/payment-contract";

// Durable Objects
export { UsageDO } from "./durable-objects/UsageDO";
export { StorageDO } from "./durable-objects/StorageDO";
export { MetricsDO } from "./durable-objects/MetricsDO";
export { PaymentPollingDO } from "./durable-objects/PaymentPollingDO";

// =============================================================================
// Hono App
// =============================================================================

const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

// CORS middleware (v2 headers)
app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: [
      // v2 headers
      "payment-signature",
      "payment-required",
      // Legacy headers (kept for backward compatibility during transition)
      "X-PAYMENT",
      "X-PAYMENT-TOKEN-TYPE",
      // Standard headers
      "Authorization",
      "Content-Type",
    ],
    exposeHeaders: [
      // v2 headers
      "payment-required",
      "payment-response",
      // Legacy headers
      "X-PAYMENT-RESPONSE",
      "X-PAYER-ADDRESS",
      "X-Request-ID",
    ],
  })
);

// Logger middleware (must be before x402)
app.use("*", loggerMiddleware);

// =============================================================================
// Endpoint Configuration (used by x402 and metrics middleware)
// =============================================================================

const ENDPOINT_CONFIG: Record<string, { tier: PricingTier; category: string }> = {
  // Inference - dynamic pricing for OpenRouter, standard for Cloudflare
  "/inference/openrouter/chat": { tier: "dynamic", category: "inference" },
  "/inference/cloudflare/chat": { tier: "standard", category: "inference" },
  // Stacks
  "/stacks/address": { tier: "standard", category: "stacks" },
  "/stacks/decode/clarity": { tier: "standard", category: "stacks" },
  "/stacks/decode/transaction": { tier: "standard", category: "stacks" },
  "/stacks/profile": { tier: "standard", category: "stacks" },
  "/stacks/verify/message": { tier: "standard", category: "stacks" },
  "/stacks/verify/sip018": { tier: "standard", category: "stacks" },
  // Hashing
  "/hashing/sha256": { tier: "standard", category: "hashing" },
  "/hashing/sha512": { tier: "standard", category: "hashing" },
  "/hashing/sha512-256": { tier: "standard", category: "hashing" },
  "/hashing/keccak256": { tier: "standard", category: "hashing" },
  "/hashing/hash160": { tier: "standard", category: "hashing" },
  "/hashing/ripemd160": { tier: "standard", category: "hashing" },
  // Storage - all standard
  "/storage/kv": { tier: "standard", category: "storage" },
  "/storage/paste": { tier: "standard", category: "storage" },
  "/storage/db/query": { tier: "standard", category: "storage" },
  "/storage/db/execute": { tier: "standard", category: "storage" },
  "/storage/db/schema": { tier: "standard", category: "storage" },
  "/storage/sync/lock": { tier: "standard", category: "storage" },
  "/storage/sync/unlock": { tier: "standard", category: "storage" },
  "/storage/sync/extend": { tier: "standard", category: "storage" },
  "/storage/sync/status": { tier: "standard", category: "storage" },
  "/storage/sync/list": { tier: "standard", category: "storage" },
  "/storage/queue/push": { tier: "standard", category: "storage" },
  "/storage/queue/pop": { tier: "standard", category: "storage" },
  "/storage/queue/peek": { tier: "standard", category: "storage" },
  "/storage/queue/status": { tier: "standard", category: "storage" },
  "/storage/queue/clear": { tier: "standard", category: "storage" },
  "/storage/memory/store": { tier: "standard", category: "storage" },
  "/storage/memory/search": { tier: "standard", category: "storage" },
  "/storage/memory/delete": { tier: "standard", category: "storage" },
  "/storage/memory/list": { tier: "standard", category: "storage" },
  "/storage/memory/clear": { tier: "standard", category: "storage" },
};

function normalizeEndpoint(path: string): string {
  // Remove dynamic path parameters (Stacks addresses, UUIDs, etc.)
  // Only strip segments that look like parameters, not endpoint names
  // Stacks addresses: S[PT][A-Z0-9]{38,40}
  // UUIDs: 8-4-4-4-12 hex
  return path
    .replace(/\/S[PT][A-Z0-9]{38,40}$/i, "") // Stacks addresses
    .replace(/\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i, "") // UUIDs
    .replace(/\/:[^/]+/g, ""); // Route params like :address
}

function getEndpointConfig(path: string): { tier: PricingTier; category: string } {
  // Try exact match first (before any normalization)
  if (ENDPOINT_CONFIG[path]) {
    return ENDPOINT_CONFIG[path];
  }

  // Try normalized path (strips dynamic parameters like addresses)
  const normalized = normalizeEndpoint(path);
  if (normalized !== path && ENDPOINT_CONFIG[normalized]) {
    return ENDPOINT_CONFIG[normalized];
  }

  // Try prefix match on original path
  for (const [key, config] of Object.entries(ENDPOINT_CONFIG)) {
    if (path.startsWith(key)) {
      return config;
    }
  }

  // Default
  return { tier: "standard", category: "other" };
}

function getAmountCharged(tier: PricingTier, tokenType: TokenType): number {
  const pricing = TIER_PRICING[tier];
  if (!pricing) return 0;

  switch (tokenType) {
    case "STX":
      return Math.round(pricing.stx * 1_000_000);
    case "sBTC":
      return Math.round(pricing.stx * 100_000_000 * 0.00005);
    case "USDCx":
      return Math.round(pricing.usd * 1_000_000);
    default:
      return 0;
  }
}

function classifyError(statusCode: number): string {
  if (statusCode >= 500) return "server_error";
  if (statusCode === 402) return "payment_required";
  if (statusCode === 401 || statusCode === 403) return "auth_error";
  if (statusCode === 404) return "not_found";
  if (statusCode === 429) return "rate_limited";
  if (statusCode >= 400) return "client_error";
  return "unknown";
}

// =============================================================================
// x402 Payment Middleware
// =============================================================================

// Routes that don't require payment
const FREE_ROUTES = new Set([
  // Info/docs
  "/",
  "/health",
  "/docs",
  "/openapi.json",
  "/x402.json",
  "/dashboard",
  // AX discovery chain
  "/llms.txt",
  "/llms-full.txt",
  "/topics",
  "/.well-known/agent.json",
  // Free endpoints
  "/inference/openrouter/models",
  "/inference/cloudflare/models",
]);

// Payment status polling route (free, no payment required)
// Must be registered before x402 middleware and added to FREE_ROUTES via prefix check.
app.get("/payment-status/:paymentId", async (c) => {
  const paymentId = c.req.param("paymentId");

  if (!paymentId?.startsWith("pay_")) {
    return c.json(
      { error: "Invalid paymentId — expected a relay payment identifier (pay_ prefix)" },
      400
    );
  }

  if (!c.env.PAYMENT_POLLING_DO) {
    return c.json(
      { error: "Payment polling unavailable — PAYMENT_POLLING_DO binding not configured" },
      503
    );
  }

  const id = c.env.PAYMENT_POLLING_DO.idFromName(paymentId);
  const stub = c.env.PAYMENT_POLLING_DO.get(id);
  const snapshot = await stub.status();

  if (!snapshot) {
    return c.json({ error: "Payment not found" }, 404);
  }

  return c.json(snapshot);
});

// Unified x402 payment middleware
app.use("*", async (c, next) => {
  const path = c.req.path;

  // Skip free routes
  if (FREE_ROUTES.has(path)) {
    return next();
  }

  // Skip free route prefixes (AX discovery topic docs, payment status)
  if (path.startsWith("/topics/") || path.startsWith("/payment-status/")) {
    return next();
  }

  // Skip is allowed only in local development — staging/production deploys must
  // have X402_SERVER_ADDRESS or all paid routes silently become free.
  if (!c.env.X402_SERVER_ADDRESS) {
    if (c.env.ENVIRONMENT === "development") {
      c.var.logger.warn("X402_SERVER_ADDRESS not configured (local dev), skipping payment verification");
      return next();
    }
    c.var.logger.error("X402_SERVER_ADDRESS not configured outside local dev — refusing request", {
      environment: c.env.ENVIRONMENT,
    });
    return c.json(
      { error: "x402 misconfiguration", code: "NOT_CONFIGURED" },
      503
    );
  }

  // Get tier from endpoint config
  const { tier } = getEndpointConfig(path);

  // Skip free tier
  if (tier === "free") {
    return next();
  }

  // Apply x402 middleware based on tier
  const isDynamic = tier === "dynamic";
  const middleware = x402Middleware({
    tier: isDynamic ? "standard" : tier,
    dynamic: isDynamic,
    // #158: validate fixed-price input before the 402/settlement.
    // Hashing routes are covered by #159; this registry covers stacks,
    // storage, and fixed-price Cloudflare chat. Dynamic routes validate
    // while pricing and get no validator here.
    prePaymentValidation: isDynamic
      ? undefined
      : getPrePaymentValidator(c.req.method, path),
  });

  return middleware(c, next);
});

// =============================================================================
// Global Metrics Middleware
// =============================================================================

// Global metrics tracking middleware
app.use("*", async (c, next) => {
  const startTime = Date.now();

  await next();

  // Only track metrics for paid requests (check both v2 and legacy headers)
  const paymentSignature = c.req.header("payment-signature") || c.req.header("X-PAYMENT");
  if (!paymentSignature) return;

  // Skip metrics for free endpoints
  const path = c.req.path;
  if (path === "/" || path === "/health" || path === "/docs" || path === "/dashboard") {
    return;
  }

  const durationMs = Date.now() - startTime;
  const statusCode = c.res?.status || 500;
  const isSuccess = statusCode >= 200 && statusCode < 300;

  const tokenTypeStr = c.req.header("X-PAYMENT-TOKEN-TYPE") || c.req.query("tokenType") || "STX";
  const tokenType = (["STX", "sBTC", "USDCx"].includes(tokenTypeStr) ? tokenTypeStr : "STX") as TokenType;

  const endpoint = normalizeEndpoint(c.req.routePath || path);
  const { tier, category } = getEndpointConfig(endpoint);

  const requestId = c.req.header("cf-ray") || crypto.randomUUID();
  const cfData = (c.req.raw as unknown as { cf?: { colo?: string } })?.cf;
  const colo = cfData?.colo || "UNK";

  const responseBytes = parseInt(c.res?.headers.get("content-length") || "0", 10);

  const x402Context = c.get("x402");
  const payerAddress = x402Context?.payerAddress;
  const model = x402Context?.priceEstimate?.model;
  const inputTokens = x402Context?.priceEstimate?.estimatedInputTokens;
  const outputTokens = x402Context?.priceEstimate?.estimatedOutputTokens;

  const record: MetricsRecord = {
    requestId,
    endpoint,
    category,
    method: c.req.method,
    statusCode,
    isSuccess,
    errorType: isSuccess ? undefined : classifyError(statusCode),
    pricingType: tier === "dynamic" ? "dynamic" : "fixed",
    tier: tier === "dynamic" ? undefined : tier,
    amountCharged: getAmountCharged(tier, tokenType),
    token: tokenType,
    durationMs,
    responseBytes,
    colo,
    payerAddress,
    model,
    inputTokens,
    outputTokens,
  };

  // Fire-and-forget metrics recording
  if (c.env.METRICS_DO) {
    c.executionCtx.waitUntil(
      (async () => {
        try {
          const id = c.env.METRICS_DO.idFromName("global-metrics");
          const metricsDO = c.env.METRICS_DO.get(id);
          await metricsDO.recordMetrics(record);
        } catch (error) {
          c.var.logger.error("Failed to record metrics", { error: String(error) });
        }
      })()
    );
  }
});

// =============================================================================
// chanfana OpenAPI Registry
// =============================================================================

const openapi = fromHono(app, {
  docs_url: "/docs",
  schema: {
    info: {
      title: "x402 Stacks API",
      // x402 protocol version (not package version)
      version: "2.0.0",
      description: `
Pay-per-use API powered by x402 v2 protocol on Stacks blockchain.

## Payment (x402 v2)
All paid endpoints use the Coinbase-compatible x402 v2 protocol:
- Request without payment returns 402 with \`payment-required\` header (base64 JSON)
- Client signs transaction and sends \`payment-signature\` header (base64 JSON)
- Successful response includes \`payment-response\` header (base64 JSON)
- Optionally specify token via \`X-PAYMENT-TOKEN-TYPE\` (STX, sBTC, USDCx)
- Canonical lifecycle: \`${PAYMENT_PUBLIC_LIFECYCLE}\`
- \`submitted\` is internal relay telemetry only and never caller-facing
- This service keeps immediate pay-per-call behavior during rollout; if a payment remains in-flight, errors surface canonical \`status\`, \`terminalReason\`, relay-owned \`paymentId\`, and \`checkStatusUrl\` when available

## Pricing
| Tier | STX | Description |
|------|-----|-------------|
| free | 0 | Model listings, health, docs |
| standard | 0.001 | All paid endpoints |
| dynamic | varies | OpenRouter LLM (pass-through + 20%) |
      `.trim(),
    },
    tags: [
      { name: "Info", description: "Service information" },
      { name: "Inference - OpenRouter", description: "OpenRouter LLM API (100+ models)" },
      { name: "Inference - Cloudflare", description: "Cloudflare AI models" },
      { name: "Stacks", description: "Stacks blockchain utilities" },
      { name: "Hashing", description: "Clarity-compatible hashing functions" },
      { name: "Storage - KV", description: "Key-value storage" },
      { name: "Storage - Paste", description: "Text paste bin" },
      { name: "Storage - DB", description: "SQL database" },
      { name: "Storage - Sync", description: "Distributed locks" },
      { name: "Storage - Queue", description: "Job queue" },
      { name: "Storage - Memory", description: "Vector memory with embeddings" },
    ],
    servers: [
      { url: "https://x402.aibtc.com", description: "Production (mainnet)" },
      { url: "https://x402.aibtc.dev", description: "Staging (testnet)" },
    ],
  },
});

// =============================================================================
// Info Endpoints
// =============================================================================

app.get("/", (c) => {
  return c.json({
    service: "x402-stacks-api",
    // x402 protocol version (not package version)
    version: "2.0.0",
    description: "Pay-per-use API powered by x402 v2 protocol on Stacks blockchain",
    docs: "/docs",
    categories: {
      inference: "/inference/* - LLM chat completions",
      stacks: "/stacks/* - Blockchain utilities",
      hashing: "/hashing/* - Clarity-compatible hashing",
      storage: "/storage/* - Stateful operations (KV, paste, DB, sync, queue, memory)",
    },
    payment: {
      version: 2,
      tokens: ["STX", "sBTC", "USDCx"],
      headers: {
        request: "payment-signature",
        response: "payment-response",
        required: "payment-required",
      },
      tokenTypeHeader: "X-PAYMENT-TOKEN-TYPE",
      lifecycle: PAYMENT_LIFECYCLE_METADATA,
    },
  });
});

app.get("/health", (c) => {
  return c.json({
    status: "ok",
    environment: c.env.ENVIRONMENT,
    timestamp: new Date().toISOString(),
  });
});

// x402 discovery manifest (V2 protocol)
app.get("/x402.json", (c) => {
  const manifest = generateX402Manifest({
    network: c.env.X402_NETWORK === "mainnet" ? "mainnet" : "testnet",
    payTo: c.env.X402_SERVER_ADDRESS || "",
    baseUrl: new URL(c.req.url).origin,
  });
  return c.json(manifest);
});

// Dashboard (free, HTML)
openapi.get("/dashboard", Dashboard);

// =============================================================================
// AX Discovery Routes (free, plaintext/JSON)
// =============================================================================

app.route("/", axDiscoveryRouter);

// =============================================================================
// Inference Routes
// =============================================================================

// OpenRouter (free list, dynamic chat)
openapi.get("/inference/openrouter/models", OpenRouterListModels);
openapi.post("/inference/openrouter/chat", OpenRouterChat);

// Cloudflare AI (free list, ai tier chat)
openapi.get("/inference/cloudflare/models", CloudflareListModels);
openapi.post("/inference/cloudflare/chat", CloudflareChat);

// =============================================================================
// Stacks Routes
// =============================================================================

openapi.get("/stacks/address/:address", AddressConvert);
openapi.post("/stacks/decode/clarity", DecodeClarity);
openapi.post("/stacks/decode/transaction", DecodeTransaction);
openapi.get("/stacks/profile/:address", Profile);
openapi.post("/stacks/verify/message", VerifyMessage);
openapi.post("/stacks/verify/sip018", VerifySIP018);

// =============================================================================
// Hashing Routes
// =============================================================================

openapi.post("/hashing/sha256", HashSha256);
openapi.post("/hashing/sha512", HashSha512);
openapi.post("/hashing/sha512-256", HashSha512_256);
openapi.post("/hashing/keccak256", HashKeccak256);
openapi.post("/hashing/hash160", HashHash160);
openapi.post("/hashing/ripemd160", HashRipemd160);

// =============================================================================
// Storage Routes
// =============================================================================

// KV (read/write tiers)
openapi.get("/storage/kv/:key", KvGet);
openapi.post("/storage/kv", KvSet);
openapi.delete("/storage/kv/:key", KvDelete);
openapi.get("/storage/kv", KvList);

// Paste (read/write tiers)
openapi.post("/storage/paste", PasteCreate);
openapi.get("/storage/paste/:id", PasteGet);
openapi.delete("/storage/paste/:id", PasteDelete);

// DB (read/write tiers)
openapi.post("/storage/db/query", DbQuery);
openapi.post("/storage/db/execute", DbExecute);
openapi.get("/storage/db/schema", DbSchema);

// Sync/Locks (read/write tiers)
openapi.post("/storage/sync/lock", SyncLock);
openapi.post("/storage/sync/unlock", SyncUnlock);
openapi.post("/storage/sync/extend", SyncExtend);
openapi.get("/storage/sync/status/:name", SyncStatus);
openapi.get("/storage/sync/list", SyncList);

// Queue (read/write tiers)
openapi.post("/storage/queue/push", QueuePush);
openapi.post("/storage/queue/pop", QueuePop);
openapi.get("/storage/queue/peek", QueuePeek);
openapi.get("/storage/queue/status", QueueStatus);
openapi.post("/storage/queue/clear", QueueClear);

// Memory/Vector (read/write_large tiers)
openapi.post("/storage/memory/store", MemoryStore);
openapi.post("/storage/memory/search", MemorySearch);
openapi.post("/storage/memory/delete", MemoryDelete);
openapi.get("/storage/memory/list", MemoryList);
openapi.post("/storage/memory/clear", MemoryClear);

// =============================================================================
// Error Handling
// =============================================================================

app.onError((err, c) => {
  c.var.logger.error("Unhandled error", { error: err.message, stack: err.stack });
  return c.json(
    {
      ok: false,
      error: "Internal server error",
      message: err.message,
    },
    500
  );
});

app.notFound((c) => {
  return c.json(
    {
      ok: false,
      error: "Not found",
      path: c.req.path,
      hint: "Visit /docs for API documentation",
    },
    404
  );
});

// =============================================================================
// Export
// =============================================================================

export default app;
