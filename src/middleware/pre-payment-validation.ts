/**
 * Request checks that run before a fixed-price route issues its 402 or settles.
 *
 * The x402 middleware settles a payment before the route handler runs. A check
 * that only lives in the handler therefore rejects a request the buyer has
 * already paid for (issue #158). A route listed here has its body checked first:
 * an invalid request gets a 400 and is never offered a payment challenge.
 *
 * Each validator is also called by its handler, so the two checks cannot drift.
 */

/** Returns an error message for an invalid body, or null when the body is valid. */
export type PrePaymentValidator = (body: unknown) => string | null;

/** Body checks for the hashing endpoints (src/endpoints/hashing/base.ts). */
export function validateHashingBody(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "data field is required";
  }
  const { data, encoding = "hex" } = body as { data?: unknown; encoding?: unknown };
  if (!data || typeof data !== "string") {
    return "data field is required";
  }
  if (encoding !== "hex" && encoding !== "base64") {
    return "encoding must be 'hex' or 'base64'";
  }
  return null;
}

const PRE_PAYMENT_VALIDATORS: Record<string, PrePaymentValidator> = {
  "/hashing/sha256": validateHashingBody,
  "/hashing/sha512": validateHashingBody,
  "/hashing/sha512-256": validateHashingBody,
  "/hashing/keccak256": validateHashingBody,
  "/hashing/hash160": validateHashingBody,
  "/hashing/ripemd160": validateHashingBody,
};

export function getPrePaymentValidator(path: string): PrePaymentValidator | undefined {
  return PRE_PAYMENT_VALIDATORS[path];
}
