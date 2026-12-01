import { describe, expect, it } from "vitest";

import { HttpClientError, createHttpClient } from "./http.js";

// Note: end-to-end request tests would need either undici's
// MockAgent or a real server; both are heavier than is justified for
// this lift. These tests cover the configuration plumbing and the
// HttpClientError shape; the body behavior (redirects, 204, error
// path) is exercised by the bitbucket-mcp consumer tests against
// recorded fixtures.

describe("createHttpClient", () => {
  it("returns a client with the Client interface methods + getText", () => {
    const c = createHttpClient({
      baseUrl: "https://example.test",
      auth: { kind: "bearer", token: "xx" },
      userAgent: "test/1.0",
    });
    expect(typeof c.get).toBe("function");
    expect(typeof c.post).toBe("function");
    expect(typeof c.put).toBe("function");
    expect(typeof c.delete).toBe("function");
    expect(typeof c.getText).toBe("function");
  });

  it("accepts basic / bearer / custom auth without throwing", () => {
    expect(() =>
      createHttpClient({
        baseUrl: "https://x",
        auth: { kind: "basic", username: "u", password: "p" },
        userAgent: "ua",
      }),
    ).not.toThrow();
    expect(() =>
      createHttpClient({
        baseUrl: "https://x",
        auth: { kind: "bearer", token: "t" },
        userAgent: "ua",
      }),
    ).not.toThrow();
    expect(() =>
      createHttpClient({
        baseUrl: "https://x",
        auth: { kind: "custom", header: () => "X-Auth abc" },
        userAgent: "ua",
      }),
    ).not.toThrow();
  });
});

describe("HttpClientError", () => {
  it("carries status code and response payload", () => {
    const e = new HttpClientError("nope", 404, { error: { message: "nope" } });
    expect(e.name).toBe("HttpClientError");
    expect(e.statusCode).toBe(404);
    expect(e.response).toEqual({ error: { message: "nope" } });
    expect(e instanceof Error).toBe(true);
  });
});

describe("getText Accept header", () => {
  it("sends text/plain by default and the caller's accept when given", async () => {
    const { createServer } = await import("node:http");
    const seen: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      seen.push(req.headers.accept);
      // Mirrors Bitbucket's step-log endpoint: 406 unless the client
      // accepts octet-stream.
      if (!req.headers.accept?.includes("octet-stream")) {
        res.writeHead(406, { "Content-Type": "application/json" }).end('{"error":"not acceptable"}');
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream" }).end("line 1\nline 2\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      const c = createHttpClient({ baseUrl: `http://127.0.0.1:${port}`, userAgent: "test", auth: { kind: "bearer", token: "t" } });
      await expect(c.getText("/log")).rejects.toMatchObject({ statusCode: 406 });
      await expect(c.getText("/log", undefined, { accept: "application/octet-stream" })).resolves.toBe("line 1\nline 2\n");
      expect(seen).toEqual(["text/plain", "application/octet-stream"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
