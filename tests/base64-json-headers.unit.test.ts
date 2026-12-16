#!/usr/bin/env bun
/**
 * Unit tests for the x402 header base64 JSON helpers (issue #153).
 *
 * The payment-required challenge embeds the decoded request path in its
 * description. Paths with characters above U+00FF made btoa() throw, so the
 * unpaid request got 500 instead of 402. Latin-1 characters encoded as single
 * bytes, which x402-stacks (UTF-8 decode) read as U+FFFD.
 */

import { describe, expect, test } from "bun:test";
import { encodeBase64Json, decodeBase64Json } from "../src/utils/encoding";

const utf8Decode = (header: string) =>
  JSON.parse(Buffer.from(header, "base64").toString("utf-8"));

describe("encodeBase64Json", () => {
  test("does not throw on characters above U+00FF", () => {
    const obj = { description: "x402 API - /storage/kv/—" };
    expect(() => encodeBase64Json(obj)).not.toThrow();
    expect(utf8Decode(encodeBase64Json(obj))).toEqual(obj);
  });

  test("Latin-1 characters round-trip through a UTF-8 decoder", () => {
    const obj = { description: "x402 API - /storage/kv/café" };
    expect(utf8Decode(encodeBase64Json(obj)).description).toBe(obj.description);
  });

  test("matches Buffer base64 of the UTF-8 JSON (what x402-stacks emits)", () => {
    const obj = { a: "\u{1F600} é —", n: 1 };
    expect(encodeBase64Json(obj)).toBe(
      Buffer.from(JSON.stringify(obj)).toString("base64")
    );
  });

  test("ASCII output is unchanged from plain btoa", () => {
    const obj = { x402Version: 2, resource: { url: "/hashing/sha256" } };
    expect(encodeBase64Json(obj)).toBe(btoa(JSON.stringify(obj)));
  });

  test("bigint values serialize as strings", () => {
    expect(utf8Decode(encodeBase64Json({ amount: 1000n }))).toEqual({ amount: "1000" });
  });
});

describe("decodeBase64Json", () => {
  test("decodes a UTF-8 header written by Buffer", () => {
    const obj = { payload: { memo: "café —" } };
    const header = Buffer.from(JSON.stringify(obj)).toString("base64");
    expect(decodeBase64Json(header)).toEqual(obj);
  });

  test("round-trips with encodeBase64Json", () => {
    const obj = { s: "—é\u{1F600}" };
    expect(decodeBase64Json(encodeBase64Json(obj))).toEqual(obj);
  });

  test("returns null for invalid base64 or non-JSON", () => {
    expect(decodeBase64Json("%%%not-base64")).toBeNull();
    expect(decodeBase64Json(btoa("not json"))).toBeNull();
  });
});
