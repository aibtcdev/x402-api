import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { x402Middleware } from "../src/middleware/x402";
import { validateHashingBody } from "../src/middleware/pre-payment-validation";

// Issue #158: fixed-price routes settled before the handler checked the body, so an
// invalid request was charged and then got a 400. Hashing routes now check first.

const noop = () => {};
const logger = { debug: noop, info: noop, warn: noop, error: noop };

function makeApp(handlerCalls: { n: number }) {
  const app = new Hono<any>();
  app.use("*", async (c, next) => {
    c.set("logger", logger);
    await next();
  });
  app.use("/hashing/*", x402Middleware({ tier: "standard" }));
  app.post("/hashing/sha256", (c) => {
    handlerCalls.n++;
    return c.json({ ok: true });
  });
  return app;
}

const env = {
  ENVIRONMENT: "production",
  X402_SERVER_ADDRESS: "SP20GPDS5RYB2DV03KG4W08EG6HD11KYPK6FQJE1",
  X402_NETWORK: "mainnet",
  X402_FACILITATOR_URL: "https://x402-relay.aibtc.com",
};

function post(app: Hono<any>, body: string) {
  return app.request("/hashing/sha256", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  }, env);
}

describe("pre-payment validation on hashing routes", () => {
  const invalid: Array<[string, string, string]> = [
    ["empty body", "", "Invalid JSON body"],
    ["empty object", "{}", "data field is required"],
    ["non-string data", JSON.stringify({ data: 42 }), "data field is required"],
    ["unknown encoding", JSON.stringify({ data: "68656c6c6f", encoding: "bogus" }), "encoding must be 'hex' or 'base64'"],
  ];

  for (const [name, body, error] of invalid) {
    test(`${name}: 400 before any payment challenge`, async () => {
      const calls = { n: 0 };
      const res = await post(makeApp(calls), body);
      expect(res.status).toBe(400);
      expect(res.headers.get("payment-required")).toBeNull();
      const json = (await res.json()) as { ok: boolean; error: string };
      expect(json.ok).toBe(false);
      expect(json.error).toBe(error);
      expect(calls.n).toBe(0);
    });
  }

  test("valid body without payment still gets the 402 challenge", async () => {
    const calls = { n: 0 };
    const res = await post(makeApp(calls), JSON.stringify({ data: "68656c6c6f" }));
    expect(res.status).toBe(402);
    expect(res.headers.get("payment-required")).not.toBeNull();
    expect(calls.n).toBe(0);
  });
});

describe("validateHashingBody", () => {
  test("accepts hex (default) and base64 encodings", () => {
    expect(validateHashingBody({ data: "00" })).toBeNull();
    expect(validateHashingBody({ data: "00", encoding: "base64" })).toBeNull();
  });
  test("rejects non-object bodies", () => {
    expect(validateHashingBody(null)).toBe("data field is required");
    expect(validateHashingBody([])).toBe("data field is required");
    expect(validateHashingBody("x")).toBe("data field is required");
  });
});
