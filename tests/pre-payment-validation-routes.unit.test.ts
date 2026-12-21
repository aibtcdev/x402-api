/**
 * Regression tests for #158 (non-hashing routes; hashing is #159):
 * fixed-price routes must reject missing/malformed required input before
 * the 402 challenge and before settlement. Settlement is a local mock;
 * no network, no real payment.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { X402PaymentVerifier } from "x402-stacks";
import type { Env } from "../src/types";

mock.module("cloudflare:workers", () => ({ DurableObject: class {} }));
const { default: app } = await import("../src/index");

const events: string[] = [];
const originalSettle = X402PaymentVerifier.prototype.settle;
(X402PaymentVerifier.prototype as { settle: unknown }).settle = async () => {
  events.push("settle");
  return { success: true, transaction: "mock-tx", network: "stacks:1", payer: "SPMOCKPAYER" };
};
afterAll(() => { X402PaymentVerifier.prototype.settle = originalSettle; });
beforeEach(() => { events.length = 0; });

const env = {
  ENVIRONMENT: "test",
  X402_SERVER_ADDRESS: "SPMOCKSERVER",
  X402_NETWORK: "testnet",
  X402_FACILITATOR_URL: "http://127.0.0.1:9",
  PAYMENT_POLLING_DO: { idFromName: (n: string) => n, get: () => ({ track: async () => {} }) },
} as unknown as Env;

const payment = btoa(JSON.stringify({ x402Version: 2, scheme: "exact", payload: { mock: true } }));

function request(path: string, init: { method?: string; body?: string; paid?: boolean } = {}) {
  return app.request(path, {
    method: init.method ?? "POST",
    headers: { "content-type": "application/json", ...(init.paid ? { "payment-signature": payment } : {}) },
    body: init.body,
  }, env);
}

const VALID_BODIES: Record<string, unknown> = {
  "/inference/cloudflare/chat": { messages: [{ role: "user", content: "hi" }] },
  "/stacks/decode/clarity": { hex: "0x03" },
  "/stacks/decode/transaction": { hex: "0x00" },
  "/stacks/verify/message": { message: "m", signature: "ab", publicKey: "cd" },
  "/stacks/verify/sip018": { signature: "ab", publicKey: "cd", domain: { name: "app", version: "1", chainId: 1 }, message: "0x00" },
  "/storage/kv": { key: "k", value: "v" },
  "/storage/paste": { content: "hello" },
  "/storage/db/query": { query: "SELECT 1" },
  "/storage/db/execute": { query: "CREATE TABLE t (id INT)" },
  "/storage/sync/lock": { name: "lock-1" },
  "/storage/sync/unlock": { name: "lock-1", token: "t" },
  "/storage/sync/extend": { name: "lock-1", token: "t" },
  "/storage/queue/push": { name: "q", items: [1] },
  "/storage/queue/pop": { name: "q" },
  "/storage/queue/clear": { name: "q" },
  "/storage/memory/store": { items: [{ id: "a", text: "hello" }] },
  "/storage/memory/search": { query: "hello" },
  "/storage/memory/delete": { ids: ["a"] },
};

describe("pre-payment validation, non-hashing fixed-price routes (#158)", () => {
  for (const [path, validBody] of Object.entries(VALID_BODIES)) {
    test(`POST ${path}: paid {} is 400, settle never called`, async () => {
      const res = await request(path, { body: "{}", paid: true });
      expect(res.status).toBe(400);
      expect(events).toEqual([]);
      expect(res.headers.get("payment-response")).toBeNull();
    });
    test(`POST ${path}: unpaid valid body still gets the 402 challenge`, async () => {
      const res = await request(path, { body: JSON.stringify(validBody) });
      expect(res.status).toBe(402);
      expect(events).toEqual([]);
    });
  }

  test("error messages match the handlers'", async () => {
    const cases: Array<[string, unknown, string]> = [
      ["/stacks/decode/clarity", {}, "hex field is required"],
      ["/stacks/verify/message", { message: "m" }, "signature is required"],
      ["/stacks/verify/sip018", { signature: "a", publicKey: "b", domain: { name: "x" }, message: "m" }, "domain must have name, version, and chainId"],
      ["/storage/kv", { key: "k" }, "value is required"],
      ["/storage/queue/push", { name: "q" }, "name and items array are required"],
      ["/storage/sync/unlock", { name: "l" }, "name and token are required"],
      ["/storage/memory/store", { items: [{ id: "a" }] }, "Each item must have id and text"],
      ["/inference/cloudflare/chat", { messages: [] }, "messages array is required"],
    ];
    for (const [path, body, error] of cases) {
      const res = await request(path, { body: JSON.stringify(body), paid: true });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error });
    }
    expect(events).toEqual([]);
  });

  test("malformed JSON and non-object bodies are 400 before payment", async () => {
    for (const body of ["not-json", "[]", '"text"', "null"]) {
      expect((await request("/storage/kv", { body, paid: true })).status).toBe(400);
    }
    expect(events).toEqual([]);
  });

  test("wrong-typed required fields are 400 before payment", async () => {
    const res = await request("/storage/db/query", { body: JSON.stringify({ query: 42 }), paid: true });
    expect(res.status).toBe(400);
    expect(events).toEqual([]);
  });

  test("GET queue peek/status without name: 400, settle never called", async () => {
    for (const path of ["/storage/queue/peek", "/storage/queue/status"]) {
      const res = await request(path, { method: "GET", paid: true });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "name is required" });
    }
    expect(events).toEqual([]);
    expect((await request("/storage/queue/status?name=q", { method: "GET" })).status).toBe(402);
  });

  test("unparseable Stacks address: 400 before payment; valid and BNS pass", async () => {
    const bad = await request("/stacks/address/not-an-address", { method: "GET", paid: true });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "Invalid Stacks address format" });
    expect((await request("/stacks/profile/not-an-address", { method: "GET", paid: true })).status).toBe(400);
    expect(events).toEqual([]);
    expect((await request("/stacks/address/SP2PABAF9FTAJYNFZH93XENAJ8FVY99RRM50D2JG9", { method: "GET" })).status).toBe(402);
    expect((await request("/stacks/profile/example.btc", { method: "GET" })).status).toBe(402);
  });

  test("paid valid request settles once, then serves the real handler", async () => {
    const res = await request("/stacks/decode/clarity", { body: JSON.stringify({ hex: "0x03" }), paid: true });
    expect(res.status).toBe(200);
    expect(events).toEqual(["settle"]);
    expect(await res.json()).toMatchObject({ ok: true, value: { type: "bool", value: true } });
  });

  test("routes with no required input are untouched", async () => {
    expect((await request("/storage/memory/clear")).status).toBe(402);
  });
});
