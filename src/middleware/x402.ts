/**
 * x402 Payment Middleware (V2 Protocol)
 *
 * Verifies x402 payments for API requests using the x402-stacks library.
 * Implements Coinbase-compatible x402 v2 protocol.
 *
 * Payment lifecycle events emitted:
 *   payment.initiated  — paymentId minted, about to submit to relay
 *   payment.pending    — relay accepted but payment is still in-flight
 *   payment.confirmed  — relay settled successfully
 *   payment.failed     — relay rejected with a terminal failure reason
 *   payment.replaced   — payment was replaced by another tx (nonce race)
 */

import type { Context, MiddlewareHandler } from "hono";
import {
  X402PaymentVerifier,
  networkToCAIP2,
  X402_HEADERS,
  X402_ERROR_CODES,
} from "x402-stacks";
import type {
  NetworkV2,
  PaymentRequiredV2,
  PaymentRequirementsV2,
  PaymentPayloadV2,
} from "x402-stacks";
import type { SettleResult } from "../services/payment-contract";
import type {
  Env,
  AppVariables,
  Logger,
  TokenType,
  TokenContract,
  PricingTier,
  PriceEstimate,
  X402Context,
  ChatCompletionRequest,
} from "../types";
import {
  validateTokenType,
  getFixedTierEstimate,
  estimateChatPayment,
} from "../services/pricing";
import { lookupModel } from "../services/model-cache";
import { getEndpointMetadata, buildBazaarExtension } from "../bazaar";
import {
  derivePaymentInstability,
  logPaymentEvent,
} from "../utils/payment-observability";
import { computeDerivedHints } from "../utils/payment-hints";
import type { DerivedHints } from "../utils/payment-hints";

// =============================================================================
// Types
// =============================================================================

export interface X402MiddlewareOptions {
  /** Pricing tier for fixed pricing endpoints */
  tier?: PricingTier;
  /** Set to true for dynamic pricing (LLM endpoints) */
  dynamic?: boolean;
  /** Custom price estimator for dynamic pricing */
  estimator?: (body: unknown, tokenType: TokenType, log: Logger) => PriceEstimate;
  /**
   * Pre-payment request validation for fixed-price routes. Runs before the
   * 402 challenge and before settlement, so an invalid request is rejected
   * with 400 instead of being charged first (#158). Dynamic routes already
   * validate their body while pricing and ignore this hook.
   */
  prePaymentValidation?: PrePaymentValidator;
}

/** See src/middleware/pre-payment-validation.ts for the route registry. */
export interface PrePaymentValidator {
  /** Parse the JSON body first; malformed JSON is a 400 before payment. */
  parseBody?: boolean;
  /** Return an error message to reject with 400, or null to accept. */
  validate: (input: {
    body: unknown;
    query: (name: string) => string | undefined;
    path: string;
  }) => string | null;
}

// =============================================================================
// Token Contracts
// =============================================================================

const TOKEN_CONTRACTS: Record<"mainnet" | "testnet", Record<"sBTC" | "USDCx", TokenContract>> = {
  mainnet: {
    sBTC: { address: "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4", name: "sbtc-token" },
    USDCx: { address: "SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE", name: "usdcx" },
  },
  testnet: {
    sBTC: { address: "ST1F7QA2MDF17S807EPA36TSS8AMEFY4KA9TVGWXT", name: "sbtc-token" },
    USDCx: { address: "ST1PQHQKV0RJXZFY1DGX8MNSNYVE3VGZJSRTPGZGM", name: "usdcx" },
  },
};

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Encode object to base64 JSON for headers
 */
function encodeBase64Json(obj: unknown): string {
  const json = JSON.stringify(obj, (_, value) =>
    typeof value === "bigint" ? value.toString() : value
  );
  return btoa(json);
}

/**
 * Decode base64 JSON from header
 */
function decodeBase64Json<T>(base64: string): T | null {
  try {
    const json = atob(base64);
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

/**
 * Convert token type and contract to v2 asset string
 */
function getAssetV2(
  tokenType: TokenType,
  network: "mainnet" | "testnet"
): string {
  if (tokenType === "STX") {
    return "STX";
  }
  const contract = TOKEN_CONTRACTS[network][tokenType];
  return `${contract.address}.${contract.name}`;
}

/**
 * Extract checkStatusUrl from settle result extensions, or construct from relay URL + paymentId.
 * The relay returns checkStatusUrl in extensions when the payment is tracked.
 */
function extractCheckStatusUrl(
  settleResult: SettleResult,
  relayBaseUrl: string,
  paymentId: string
): string {
  const ext = (settleResult as Record<string, unknown>).extensions as Record<string, unknown> | undefined;
  if (ext && typeof ext.checkStatusUrl === "string" && ext.checkStatusUrl.length > 0) {
    return ext.checkStatusUrl;
  }
  // Fallback: construct from known relay URL pattern
  const base = relayBaseUrl.replace(/\/$/, "");
  return `${base}/payment/${paymentId}`;
}

/**
 * Classify payment errors for appropriate response
 */
export function classifyPaymentError(error: unknown, settleResult?: Partial<SettleResult>): {
  code: string;
  message: string;
  httpStatus: number;
  retryAfter?: number;
} {
  // Canonical status check — use tx-schemas status field when present (boring-tx relay).
  // This takes precedence over string heuristics so the response is accurate.
  const canonicalStatus = settleResult && "status" in settleResult
    ? (settleResult as { status?: string }).status
    : undefined;

  if (canonicalStatus === "failed") {
    return { code: X402_ERROR_CODES.TRANSACTION_FAILED, message: "Payment failed in settlement relay", httpStatus: 402 };
  }
  if (canonicalStatus === "replaced") {
    return { code: X402_ERROR_CODES.TRANSACTION_FAILED, message: "Payment was replaced, start a new payment flow", httpStatus: 402 };
  }
  if (canonicalStatus === "not_found") {
    return { code: X402_ERROR_CODES.INVALID_TRANSACTION_STATE, message: "Payment identity expired or was not found, start a new payment flow", httpStatus: 402 };
  }

  // Legacy string-heuristic fallback — used when relay does not return canonical status.
  const errorStr = String(error).toLowerCase();
  // errorReason is only present on the failure branch of the discriminated union
  const errorReason = settleResult && "errorReason" in settleResult
    ? (settleResult as { errorReason?: string }).errorReason
    : undefined;
  const resultError = errorReason?.toLowerCase() || "";
  const combined = `${errorStr} ${resultError}`;

  if (combined.includes("fetch") || combined.includes("network") || combined.includes("timeout")) {
    return { code: X402_ERROR_CODES.UNEXPECTED_SETTLE_ERROR, message: "Network error with settlement relay", httpStatus: 502, retryAfter: 5 };
  }

  if (combined.includes("503") || combined.includes("unavailable")) {
    return { code: X402_ERROR_CODES.UNEXPECTED_SETTLE_ERROR, message: "Settlement relay temporarily unavailable", httpStatus: 503, retryAfter: 30 };
  }

  if (combined.includes("insufficient") || combined.includes("balance")) {
    return { code: X402_ERROR_CODES.INSUFFICIENT_FUNDS, message: "Insufficient funds in wallet", httpStatus: 402 };
  }

  // Relay-specific errors — check before broad "invalid"/"signature" to avoid misclassification
  if (combined.includes("broadcast_failed") || combined.includes("broadcast failed")) {
    return { code: X402_ERROR_CODES.BROADCAST_FAILED, message: "Settlement relay broadcast failed, please retry", httpStatus: 502, retryAfter: 5 };
  }

  if (combined.includes("transaction_failed") || combined.includes("transaction failed")) {
    return { code: X402_ERROR_CODES.TRANSACTION_FAILED, message: "Transaction failed in settlement relay", httpStatus: 402 };
  }

  if (combined.includes("transaction_pending") || combined.includes("transaction pending")) {
    return { code: X402_ERROR_CODES.TRANSACTION_PENDING, message: "Transaction pending in settlement relay, please retry", httpStatus: 402, retryAfter: 10 };
  }

  if (combined.includes("amount") && (combined.includes("low") || combined.includes("minimum"))) {
    return { code: X402_ERROR_CODES.AMOUNT_INSUFFICIENT, message: "Payment amount below minimum required", httpStatus: 402 };
  }

  if (combined.includes("expired") || combined.includes("nonce")) {
    return { code: X402_ERROR_CODES.INVALID_TRANSACTION_STATE, message: "Payment expired, please sign a new payment", httpStatus: 402 };
  }

  if (combined.includes("sender_mismatch") || combined.includes("sender mismatch")) {
    return { code: X402_ERROR_CODES.SENDER_MISMATCH, message: "Payment sender does not match expected address", httpStatus: 400 };
  }

  if (combined.includes("unsupported_scheme") || combined.includes("unsupported scheme")) {
    return { code: X402_ERROR_CODES.UNSUPPORTED_SCHEME, message: "Unsupported payment scheme", httpStatus: 400 };
  }

  // Broad matches last — catch generic "invalid"/"signature" errors not matched above
  if (combined.includes("invalid") || combined.includes("signature")) {
    return { code: X402_ERROR_CODES.INVALID_PAYLOAD, message: "Invalid payment signature", httpStatus: 400 };
  }

  if (combined.includes("recipient")) {
    return { code: X402_ERROR_CODES.RECIPIENT_MISMATCH, message: "Payment recipient mismatch", httpStatus: 400 };
  }

  return { code: X402_ERROR_CODES.UNEXPECTED_SETTLE_ERROR, message: "Payment processing error", httpStatus: 500, retryAfter: 5 };
}

/**
 * Derive DerivedHints for exception-path errors (no canonical status from relay).
 * Maps classified error code → hints using the same stable token vocabulary.
 */
function hintsFromClassifiedCode(classified: { code: string; retryAfter?: number }): DerivedHints {
  switch (classified.code) {
    case X402_ERROR_CODES.TRANSACTION_PENDING:
      return { retryable: true, retryAfter: classified.retryAfter ?? 10, nextSteps: "retry_later" };
    case X402_ERROR_CODES.BROADCAST_FAILED:
    case X402_ERROR_CODES.UNEXPECTED_SETTLE_ERROR:
      return { retryable: true, retryAfter: classified.retryAfter ?? 5, nextSteps: "retry_later" };
    case X402_ERROR_CODES.TRANSACTION_FAILED:
      return { retryable: false, nextSteps: "start_new_payment" };
    case X402_ERROR_CODES.INVALID_TRANSACTION_STATE:
      return { retryable: true, nextSteps: "rebuild_and_resign" };
    default:
      return { retryable: false, nextSteps: "start_new_payment" };
  }
}

function getRetryAction(code: string): string {
  switch (code) {
    case X402_ERROR_CODES.TRANSACTION_PENDING:
      return "reuse_same_payment";
    case X402_ERROR_CODES.INVALID_TRANSACTION_STATE:
      return "rebuild_and_resign";
    case X402_ERROR_CODES.BROADCAST_FAILED:
    case X402_ERROR_CODES.UNEXPECTED_SETTLE_ERROR:
      return "retry_later";
    case X402_ERROR_CODES.TRANSACTION_FAILED:
      return "start_new_payment";
    default:
      return "do_not_retry";
  }
}

// =============================================================================
// Middleware Factory
// =============================================================================

/**
 * Create x402 v2 payment middleware
 *
 * @param options - Configuration for the middleware
 * @returns Hono middleware handler
 *
 * @example Fixed tier pricing:
 * ```ts
 * app.post("/hash/sha256", x402Middleware({ tier: "standard" }), handleHash);
 * ```
 *
 * @example Dynamic pricing for LLM:
 * ```ts
 * app.post("/inference/chat", x402Middleware({ dynamic: true }), handleChat);
 * ```
 */
export function x402Middleware(
  options: X402MiddlewareOptions = {}
): MiddlewareHandler<{ Bindings: Env; Variables: AppVariables }> {
  const { tier = "standard", dynamic = false, estimator, prePaymentValidation } = options;

  return async (c, next) => {
    const log = c.var.logger;

    // Check if x402 is configured. Skip is allowed only in local development —
    // staging/production deploys must have X402_SERVER_ADDRESS or all paid routes
    // silently become free.
    if (!c.env.X402_SERVER_ADDRESS) {
      if (c.env.ENVIRONMENT === "development") {
        log.warn("X402_SERVER_ADDRESS not configured (local dev), skipping payment verification");
        return next();
      }
      log.error("X402_SERVER_ADDRESS not configured outside local dev — refusing request", {
        environment: c.env.ENVIRONMENT,
      });
      return c.json(
        { error: "x402 misconfiguration", code: "NOT_CONFIGURED" },
        503
      );
    }

    // Get token type from header or query
    const tokenTypeStr = c.req.header("X-PAYMENT-TOKEN-TYPE") || c.req.query("tokenType") || "STX";
    let tokenType: TokenType;
    try {
      tokenType = validateTokenType(tokenTypeStr);
    } catch (err) {
      return c.json({ error: String(err) }, 400);
    }

    // Calculate price estimate based on pricing type
    let priceEstimate: PriceEstimate;
    let parsedBody: unknown = undefined;

    if (dynamic) {
      // Dynamic pricing - need to parse body for estimation
      try {
        parsedBody = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON in request body" }, 400);
      }

      if (estimator) {
        priceEstimate = estimator(parsedBody, tokenType, log);
      } else {
        // Default: assume chat completion request
        const chatRequest = parsedBody as ChatCompletionRequest;

        // Validate model field before any downstream calls that assume a string
        if (typeof chatRequest.model !== "string" || chatRequest.model.length === 0) {
          return c.json({ error: "Missing or invalid 'model' field", code: "invalid_request" }, 400);
        }

        // Validate messages field before calling estimateChatPayment, which expects a non-empty
        // array. This is request validation; downstream token estimation now guards non-array/empty
        // values and returns a safe default instead of throwing.
        if (!Array.isArray(chatRequest.messages) || chatRequest.messages.length === 0) {
          return c.json({ error: "Missing or invalid 'messages' field: must be a non-empty array", code: "invalid_request" }, 400);
        }

        // Pre-payment model validation: reject unknown models before issuing 402
        if (c.env.OPENROUTER_API_KEY) {
          const modelResult = await lookupModel(chatRequest.model, c.env.OPENROUTER_API_KEY, log);
          if (modelResult.valid && modelResult.degraded) {
            // Cache was empty after refresh attempt — allow the request but warn operators
            log.warn("Model cache degraded at middleware — skipping pre-payment model validation", {
              model: chatRequest.model,
            });
            logPaymentEvent(log, "warn", "payment.fallback_used", {
              route: c.req.path,
              status: "requires_payment",
              action: "fallback_pricing_estimate",
            }, {
              instability: "fee_estimation_issue",
              model: chatRequest.model,
              fallback_source: "model_cache_degraded",
            });
          } else if (!modelResult.valid) {
            return c.json(
              { error: modelResult.error, code: "invalid_model", model: chatRequest.model },
              400
            );
          }
          // Use live registry pricing if available, otherwise fall through to hardcoded table
          priceEstimate = estimateChatPayment(chatRequest, tokenType, log, modelResult.pricing);
        } else {
          priceEstimate = estimateChatPayment(chatRequest, tokenType, log);
        }
      }
    } else {
      // Fixed tier pricing
      priceEstimate = getFixedTierEstimate(tier, tokenType);

      // Validate the request before issuing a 402 or settling, when the
      // route provides a validator. Without this, settlement runs
      // first and the handler's 400 arrives after the payer was charged
      // (#158). Hono caches the parsed JSON, so the handler can still
      // call c.req.json() itself.
      if (prePaymentValidation) {
        if (prePaymentValidation.parseBody) {
          try {
            parsedBody = await c.req.json();
          } catch {
            return c.json({ ok: false, tokenType, error: "Invalid JSON body" }, 400);
          }
        }
        const validationError = prePaymentValidation.validate({
          body: parsedBody,
          query: (name) => c.req.query(name),
          path: c.req.path,
        });
        if (validationError) {
          return c.json({ ok: false, tokenType, error: validationError }, 400);
        }
      }
    }

    // Skip payment for free tier
    if (tier === "free" && !dynamic) {
      c.set("x402", {
        payerAddress: "anonymous",
        settleResult: { success: true, transaction: "", network: networkToCAIP2(c.env.X402_NETWORK), payer: "anonymous" },
        // No payment data for free tier
        paymentPayload: undefined,
        paymentRequirements: undefined,
        priceEstimate,
        parsedBody,
      } as X402Context);
      return next();
    }

    const networkV2 = networkToCAIP2(c.env.X402_NETWORK);
    const asset = getAssetV2(tokenType, c.env.X402_NETWORK);

    // Build payment requirements for v2
    const paymentRequirements: PaymentRequirementsV2 = {
      scheme: "exact",
      network: networkV2,
      amount: priceEstimate.amountInToken.toString(),
      asset,
      payTo: c.env.X402_SERVER_ADDRESS,
      maxTimeoutSeconds: 300,
      extra: {
        pricing: dynamic
          ? {
              type: "dynamic",
              estimate: {
                model: priceEstimate.model,
                estimatedInputTokens: priceEstimate.estimatedInputTokens,
                estimatedOutputTokens: priceEstimate.estimatedOutputTokens,
                estimatedCostUsd: priceEstimate.costWithMarginUsd.toFixed(6),
              },
            }
          : {
              type: "fixed",
              tier,
            },
      },
    };

    // Check for v2 payment header
    const paymentSignature = c.req.header(X402_HEADERS.PAYMENT_SIGNATURE);

    if (!paymentSignature) {
      // Return 402 with v2 payment requirements
      log.info("No payment header, returning 402", {
        tier: dynamic ? "dynamic" : tier,
        amountRequired: paymentRequirements.amount,
        asset,
        network: networkV2,
      });
      logPaymentEvent(log, "info", "payment.required", {
        route: c.req.path,
        status: "requires_payment",
        action: "return_402",
      }, {
        tier: dynamic ? "dynamic" : tier,
        amountRequired: paymentRequirements.amount,
        asset,
        network: networkV2,
      });

      const paymentRequired: PaymentRequiredV2 = {
        x402Version: 2,
        resource: {
          url: c.req.path,
          description: `x402 API - ${c.req.path}`,
          mimeType: "application/json",
        },
        accepts: [paymentRequirements],
      };

      // Add Bazaar discovery extension if metadata exists for this endpoint
      const endpointMetadata = getEndpointMetadata(c.req.path, c.req.method);
      if (endpointMetadata) {
        paymentRequired.extensions = {
          bazaar: buildBazaarExtension(endpointMetadata).bazaar,
        };
        log.debug("Added Bazaar extension to 402 response", { path: c.req.path });
      }

      // Set payment-required header (base64 encoded)
      c.header(X402_HEADERS.PAYMENT_REQUIRED, encodeBase64Json(paymentRequired));

      return c.json(paymentRequired, 402);
    }

    // Parse v2 payment payload from base64
    const paymentPayload = decodeBase64Json<PaymentPayloadV2>(paymentSignature);

    if (!paymentPayload || paymentPayload.x402Version !== 2) {
      log.error("Invalid payment payload", { paymentSignature: paymentSignature.substring(0, 50) });
      return c.json({
        error: "Invalid payment-signature header",
        code: X402_ERROR_CODES.INVALID_PAYLOAD,
      }, 400);
    }

    // Mint paymentId for this payment attempt. Sent to relay as idempotency input via
    // payment-identifier extension — the relay echoes it back in checkStatusUrl.
    const paymentId = "pay_" + crypto.randomUUID();
    paymentPayload.extensions = {
      ...(paymentPayload.extensions ?? {}),
      "payment-identifier": { info: { id: paymentId } },
    };

    // Verify payment with settlement relay using v2 API
    const verifier = new X402PaymentVerifier(c.env.X402_FACILITATOR_URL);

    logPaymentEvent(log, "info", "payment.initiated", {
      route: c.req.path,
      paymentId,
      status: "requires_payment",
      action: "submit_to_relay",
    }, {
      relayUrl: c.env.X402_FACILITATOR_URL,
      asset,
      network: networkV2,
    });

    log.debug("Settling payment via settlement relay", {
      relayUrl: c.env.X402_FACILITATOR_URL,
      paymentId,
      expectedRecipient: c.env.X402_SERVER_ADDRESS,
      minAmount: paymentRequirements.amount,
      asset,
      network: networkV2,
    });

    let settleResult: SettleResult;
    try {
      // x402-stacks settle() returns SettlementResponseV2; cast to SettleResult
      // (HttpSettleResponse from tx-schemas). Structurally compatible.
      settleResult = await verifier.settle(paymentPayload, {
        paymentRequirements,
      }) as unknown as SettleResult;

      log.debug("Settle result", { ...settleResult });
    } catch (error) {
      const errorStr = String(error);
      log.error("Payment settlement exception", { error: errorStr });

      const classified = classifyPaymentError(error);
      logPaymentEvent(log, "error", "payment.failed", {
        route: c.req.path,
        paymentId,
        status: "failed",
        action: getRetryAction(classified.code),
      }, {
        classification_code: classified.code,
        http_status: classified.httpStatus,
        retry_after: classified.retryAfter ?? null,
        instability: derivePaymentInstability({
          classifiedCode: classified.code,
          error: errorStr,
        }),
        relay_failure: true,
        exceptionMessage: errorStr,
      });
      if (classified.retryAfter) {
        c.header("Retry-After", String(classified.retryAfter));
      }

      // Derive hints from classified code (no canonical status available on exception path)
      const exceptionHints = hintsFromClassifiedCode(classified);
      c.header(X402_HEADERS.PAYMENT_RESPONSE, encodeBase64Json(exceptionHints));

      return c.json(
        {
          error: classified.message,
          code: classified.code,
          retryable: exceptionHints.retryable,
          nextSteps: exceptionHints.nextSteps,
          ...(exceptionHints.retryAfter !== undefined ? { retryAfter: exceptionHints.retryAfter } : {}),
          asset,
          network: networkV2,
          resource: c.req.path,
          details: {
            exceptionMessage: errorStr,
          },
        },
        classified.httpStatus as 400 | 402 | 500 | 502 | 503
      );
    }

    if (!settleResult.success) {
      log.error("Payment settlement failed", { ...settleResult });

      const errorReason = (settleResult as { errorReason?: string }).errorReason;
      const canonicalStatus = (settleResult as { status?: string }).status;
      const terminalReason = (settleResult as { terminalReason?: string }).terminalReason;
      const classified = classifyPaymentError(errorReason || "settlement_failed", settleResult);
      const instability = derivePaymentInstability({
        classifiedCode: classified.code,
        errorReason,
      });

      // Derive checkStatusUrl even on failure — relay may still track the payment
      const checkStatusUrl = extractCheckStatusUrl(settleResult, c.env.X402_FACILITATOR_URL, paymentId);

      // Emit the appropriate native payment lifecycle event
      if (classified.code === X402_ERROR_CODES.TRANSACTION_PENDING) {
        logPaymentEvent(log, "info", "payment.pending", {
          route: c.req.path,
          paymentId,
          status: "queued",
          checkStatusUrl,
          action: "reuse_same_payment",
        }, {
          classification_code: classified.code,
          http_status: classified.httpStatus,
          retry_after: classified.retryAfter ?? null,
          errorReason: errorReason ?? null,
          instability,
        });
      } else if (
        classified.code === X402_ERROR_CODES.TRANSACTION_FAILED &&
        (errorReason === "nonce_replacement" || errorReason === "superseded")
      ) {
        logPaymentEvent(log, "warn", "payment.replaced", {
          route: c.req.path,
          paymentId,
          status: "replaced",
          checkStatusUrl,
          action: "start_new_payment",
        }, {
          classification_code: classified.code,
          errorReason: errorReason ?? null,
        });
      } else {
        logPaymentEvent(log, classified.httpStatus >= 500 ? "error" : "warn", "payment.failed", {
          route: c.req.path,
          paymentId,
          status: "failed",
          checkStatusUrl,
          action: getRetryAction(classified.code),
        }, {
          classification_code: classified.code,
          http_status: classified.httpStatus,
          retry_after: classified.retryAfter ?? null,
          errorReason: errorReason ?? null,
          instability,
        });
      }

      if (classified.retryAfter) {
        c.header("Retry-After", String(classified.retryAfter));
      }

      // Compute hints: prefer canonical status/terminalReason from relay, else fall back
      // to classified code. computeDerivedHints handles non-terminal status gracefully.
      const settleHints: DerivedHints =
        computeDerivedHints(canonicalStatus ?? "failed", terminalReason) ??
        hintsFromClassifiedCode(classified);
      c.header(X402_HEADERS.PAYMENT_RESPONSE, encodeBase64Json(settleHints));

      return c.json(
        {
          error: classified.message,
          code: classified.code,
          retryable: settleHints.retryable,
          nextSteps: settleHints.nextSteps,
          ...(settleHints.retryAfter !== undefined ? { retryAfter: settleHints.retryAfter } : {}),
          paymentId,
          checkStatusUrl,
          asset,
          network: networkV2,
          resource: c.req.path,
          details: {
            errorReason: errorReason ?? undefined,
          },
        },
        classified.httpStatus as 400 | 402 | 500 | 502 | 503
      );
    }

    // Extract payer address from settle result
    const payerAddress = settleResult.payer;

    if (!payerAddress) {
      log.error("Could not extract payer address from valid payment");
      return c.json(
        { error: "Could not identify payer from payment", code: X402_ERROR_CODES.SENDER_MISMATCH },
        500
      );
    }

    // Extract checkStatusUrl for the confirmed payment
    const checkStatusUrl = extractCheckStatusUrl(settleResult, c.env.X402_FACILITATOR_URL, paymentId);

    log.info("Payment verified successfully", {
      txId: settleResult.transaction,
      paymentId,
      payerAddress,
      asset,
      network: networkV2,
      amount: paymentRequirements.amount,
      tier: dynamic ? "dynamic" : tier,
    });
    logPaymentEvent(log, "info", "payment.confirmed", {
      route: c.req.path,
      paymentId,
      status: "confirmed",
      checkStatusUrl,
      action: "allow_request",
    }, {
      txid: settleResult.transaction,
      payerAddress,
      asset,
      network: networkV2,
      amount: paymentRequirements.amount,
      tier: dynamic ? "dynamic" : tier,
    });

    // Register payment with PaymentPollingDO for async status tracking.
    // Fire-and-forget: middleware does not wait on DO startup.
    {
      const doId = c.env.PAYMENT_POLLING_DO.idFromName(paymentId);
      c.env.PAYMENT_POLLING_DO.get(doId).track({
        paymentId,
        checkStatusUrl,
        payerAddress,
        route: c.req.path,
        tokenType,
      }).catch((err: unknown) => {
        log.warn("PaymentPollingDO.track failed (non-blocking)", {
          paymentId,
          err: String(err),
        });
      });
    }

    // Store payment context for downstream use
    c.set("x402", {
      payerAddress,
      settleResult,
      paymentPayload,
      paymentRequirements,
      priceEstimate,
      parsedBody,
    } as X402Context);

    // Add v2 response headers (base64 encoded)
    c.header(X402_HEADERS.PAYMENT_RESPONSE, encodeBase64Json(settleResult));
    c.header("X-PAYER-ADDRESS", payerAddress);
    c.header("X-PAYMENT-ID", paymentId);

    return next();
  };
}

// No exported convenience functions - use x402Middleware directly
