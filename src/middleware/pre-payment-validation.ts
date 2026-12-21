/**
 * Pre-payment request validation for fixed-price routes (#158).
 *
 * #159 covers the hashing routes. This registry covers the remaining
 * fixed-price routes whose handlers reject a request for missing or
 * malformed input: stacks, storage, and the fixed-price Cloudflare chat
 * route. Each validator mirrors the required-field checks its handler
 * already performs, with the same error messages, so the x402 middleware
 * can run them before the 402 challenge and before settlement instead of
 * charging first and answering 400 after.
 *
 * Scope, honestly: this catches invalid JSON, missing/wrong-typed
 * required fields, missing required query parameters, and unparseable
 * Stacks addresses. It does not pre-run the work itself, so failures that
 * only the handler can know about still surface after settlement: hex
 * that fails to decode, SQL errors, unknown BNS names, 404s for missing
 * keys/pastes, and upstream AI errors. Handlers keep their own checks, so
 * they stay correct if ever mounted without this middleware.
 */

import { Address } from "@stacks/transactions";
import type { PrePaymentValidator } from "./x402";

type Body = Record<string, unknown>;

function asBody(body: unknown): Body {
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Body)
    : {};
}

/** Handler pattern: `if (!x || typeof x !== "string") 400 "<x> is required"`. */
function requiredString(body: Body, field: string, message?: string): string | null {
  const value = body[field];
  return !value || typeof value !== "string"
    ? (message ?? `${field} is required`)
    : null;
}

function bodyValidator(validate: (body: Body) => string | null): PrePaymentValidator {
  return { parseBody: true, validate: ({ body }) => validate(asBody(body)) };
}

const hexBody = bodyValidator((b) => requiredString(b, "hex", "hex field is required"));
const queryBody = bodyValidator((b) => requiredString(b, "query"));
const nameBody = bodyValidator((b) => requiredString(b, "name"));
const nameAndToken = bodyValidator(
  (b) =>
    !b.name || typeof b.name !== "string" || !b.token || typeof b.token !== "string"
      ? "name and token are required"
      : null
);

/** POST routes with a JSON body the handler validates. Exact paths only. */
const POST_VALIDATORS: Record<string, PrePaymentValidator> = {
  // Fixed-price inference (the dynamic OpenRouter route validates while pricing)
  "/inference/cloudflare/chat": bodyValidator((b) =>
    !Array.isArray(b.messages) || b.messages.length === 0
      ? "messages array is required"
      : null
  ),

  // Stacks
  "/stacks/decode/clarity": hexBody,
  "/stacks/decode/transaction": hexBody,
  "/stacks/verify/message": bodyValidator(
    (b) =>
      requiredString(b, "message") ??
      requiredString(b, "signature") ??
      requiredString(b, "publicKey")
  ),
  "/stacks/verify/sip018": bodyValidator((b) => {
    const missing = requiredString(b, "signature") ?? requiredString(b, "publicKey");
    if (missing) return missing;
    const domain = b.domain;
    if (!domain || typeof domain !== "object") return "domain object is required";
    const { name, version, chainId } = domain as Body;
    if (!name || !version || chainId === undefined) {
      return "domain must have name, version, and chainId";
    }
    return requiredString(b, "message");
  }),

  // Storage: kv / paste / db
  "/storage/kv": bodyValidator((b) => requiredString(b, "key") ?? requiredString(b, "value")),
  "/storage/paste": bodyValidator((b) => requiredString(b, "content")),
  "/storage/db/query": queryBody,
  "/storage/db/execute": queryBody,

  // Storage: sync
  "/storage/sync/lock": nameBody,
  "/storage/sync/unlock": nameAndToken,
  "/storage/sync/extend": nameAndToken,

  // Storage: queue
  "/storage/queue/push": bodyValidator((b) =>
    !b.name || typeof b.name !== "string" || !Array.isArray(b.items)
      ? "name and items array are required"
      : null
  ),
  "/storage/queue/pop": nameBody,
  "/storage/queue/clear": nameBody,

  // Storage: memory (clear takes no input, so it has no validator)
  "/storage/memory/store": bodyValidator((b) => {
    if (!Array.isArray(b.items) || b.items.length === 0) return "items array is required";
    for (const item of b.items) {
      const { id, text } = asBody(item);
      if (!id || !text) return "Each item must have id and text";
    }
    return null;
  }),
  "/storage/memory/search": queryBody,
  "/storage/memory/delete": bodyValidator((b) =>
    !Array.isArray(b.ids) || b.ids.length === 0 ? "ids array is required" : null
  ),
};

/** GET routes whose handler 400s on a missing `name` query parameter. */
const NAME_QUERY_PATHS = new Set(["/storage/queue/peek", "/storage/queue/status"]);

const nameQuery: PrePaymentValidator = {
  validate: ({ query }) => (query("name") ? null : "name is required"),
};

function addressValidator(allowBnsName: boolean): PrePaymentValidator {
  return {
    validate: ({ path }) => {
      const input = decodeURIComponent(path.split("/").pop() ?? "");
      if (!input) return "address parameter is required";
      // Profile also accepts BNS names; whether one exists is a 404 the
      // handler can only know after a lookup, so it is not checked here.
      if (allowBnsName && input.includes(".")) return null;
      try {
        Address.parse(input);
        return null;
      } catch {
        return allowBnsName ? "Invalid address format" : "Invalid Stacks address format";
      }
    },
  };
}

/**
 * The pre-payment validator for a request, or undefined when the route
 * takes no validated input (hashing is #159's, dynamic routes validate
 * while pricing, list/schema/clear routes take nothing required, and
 * required path parameters are guaranteed by the route match itself).
 */
export function getPrePaymentValidator(
  method: string,
  path: string
): PrePaymentValidator | undefined {
  if (method === "POST") return POST_VALIDATORS[path];
  if (method !== "GET") return undefined;
  if (NAME_QUERY_PATHS.has(path)) return nameQuery;
  if (/^\/stacks\/address\/[^/]+$/.test(path)) return addressValidator(false);
  if (/^\/stacks\/profile\/[^/]+$/.test(path)) return addressValidator(true);
  return undefined;
}
