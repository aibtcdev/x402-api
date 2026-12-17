/**
 * Hashing Endpoint Base
 *
 * Factory function to create hashing endpoint classes with shared
 * schema, validation, and response logic.
 */

import { SimpleEndpoint } from "../base";
import { tokenTypeParam, response400, response402 } from "../schema";
import { parseInputData, encodeOutput } from "../../utils/encoding";
import type { AppContext } from "../../types";
import { validateHashingBody } from "../../middleware/pre-payment-validation";

/**
 * Configuration for creating a hashing endpoint
 */
export interface HashingEndpointConfig {
  /** Algorithm name (e.g., "SHA-256") - used in response */
  algorithm: string;
  /** Summary for OpenAPI schema */
  summary: string;
  /** Description for OpenAPI schema */
  description: string;
  /** Function to compute the hash */
  computeHash: (input: Uint8Array) => Promise<Uint8Array> | Uint8Array;
}

/**
 * Creates a hashing endpoint class with the given configuration
 */
export function createHashingEndpoint(config: HashingEndpointConfig) {
  return class extends SimpleEndpoint {
    schema = {
      tags: ["Hashing"],
      summary: config.summary,
      description: config.description,
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object" as const,
              required: ["data"],
              properties: {
                data: {
                  type: "string" as const,
                  description: "Data to hash (text or hex with 0x prefix)",
                },
                encoding: {
                  type: "string" as const,
                  enum: ["hex", "base64"],
                  default: "hex",
                },
              },
            },
          },
        },
      },
      parameters: [tokenTypeParam],
      responses: {
        "200": {
          description: `${config.algorithm} hash`,
          content: {
            "application/json": {
              schema: {
                type: "object" as const,
                properties: {
                  ok: { type: "boolean" as const },
                  hash: { type: "string" as const },
                  algorithm: { type: "string" as const },
                  encoding: { type: "string" as const },
                  inputLength: { type: "integer" as const },
                  tokenType: { type: "string" as const },
                },
              },
            },
          },
        },
        "400": response400,
        "402": response402,
      },
    };

    async handle(c: AppContext) {
      const tokenType = this.getTokenType(c);

      const body = await this.parseBody<{ data?: string; encoding?: string }>(c);
      if (body instanceof Response) return body;

      // Same check the x402 middleware runs before payment (pre-payment-validation.ts).
      const invalid = validateHashingBody(body);
      if (invalid) {
        return this.errorResponse(c, invalid, 400);
      }

      const { data, encoding = "hex" } = body as { data: string; encoding?: "hex" | "base64" };

      const inputBytes = parseInputData(data);
      const hashBytes = await config.computeHash(inputBytes);
      const hash = encodeOutput(hashBytes, encoding);

      return c.json({
        ok: true,
        hash,
        algorithm: config.algorithm,
        encoding,
        inputLength: inputBytes.length,
        tokenType,
      });
    }
  };
}
