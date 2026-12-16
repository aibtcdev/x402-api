/**
 * Encoding Utilities
 *
 * Shared functions for hex/bytes/base64 conversions used across endpoints.
 */

/**
 * Remove "0x" prefix from hex string if present
 * @param hex - Hex string with or without "0x" prefix
 * @returns Hex string without "0x" prefix
 */
export function stripHexPrefix(hex: string): string {
  return hex.startsWith("0x") ? hex.slice(2) : hex;
}

/**
 * Convert a hex string (with optional 0x prefix) to Uint8Array
 */
export function hexToBytes(hex: string): Uint8Array {
  const cleanHex = stripHexPrefix(hex);
  const matches = cleanHex.match(/.{1,2}/g);
  if (!matches) return new Uint8Array(0);
  return new Uint8Array(matches.map((byte) => parseInt(byte, 16)));
}

/**
 * Convert a Uint8Array to hex string (without 0x prefix)
 */
export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Convert a Uint8Array to base64 string
 */
export function bytesToBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

/**
 * Parse input data - handles both hex (0x prefixed) and text input
 * Returns the data as Uint8Array for processing
 */
export function parseInputData(data: string): Uint8Array {
  if (data.startsWith("0x")) {
    return hexToBytes(data);
  }
  return new TextEncoder().encode(data);
}

/**
 * Encode bytes to the specified output format
 */
export function encodeOutput(bytes: Uint8Array, encoding: "hex" | "base64"): string {
  if (encoding === "base64") {
    return bytesToBase64(bytes);
  }
  return `0x${bytesToHex(bytes)}`;
}

/**
 * Encode a value as base64 of its UTF-8 JSON, for x402 headers
 * (payment-required, payment-response).
 *
 * btoa() alone takes code points only up to U+00FF: it throws on anything
 * above (e.g. an em dash in a decoded request path) and writes Latin-1, not
 * UTF-8, for the rest. x402-stacks decodes these headers as UTF-8
 * (Buffer.from(header, "base64").toString("utf-8")), so encode the UTF-8
 * bytes. Output is unchanged for ASCII JSON.
 */
export function encodeBase64Json(obj: unknown): string {
  const json = JSON.stringify(obj, (_, value) =>
    typeof value === "bigint" ? value.toString() : value
  );
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/**
 * Decode a base64 UTF-8 JSON header (payment-signature). Returns null when
 * the header is not valid base64 or not JSON. Clients such as x402-stacks
 * encode with Buffer.from(json).toString("base64"), i.e. UTF-8 bytes.
 */
export function decodeBase64Json<T>(base64: string): T | null {
  try {
    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}
