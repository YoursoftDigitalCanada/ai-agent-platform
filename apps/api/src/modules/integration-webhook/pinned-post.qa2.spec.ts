/* eslint-disable @typescript-eslint/no-explicit-any */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const lookupMock = jest.fn(async (host: string): Promise<any> => (host ? [] : []));
jest.mock("node:dns", () => {
  const actual = jest.requireActual("node:dns");
  return { ...actual, promises: { ...actual.promises, lookup: (host: string) => lookupMock(host) } };
});

import { postPinned, resolvePublicAddress } from "./pinned-post";

/** QA round 2: pinned-post.ts as used in production mode. */
describe("QA2 resolvePublicAddress", () => {
  beforeEach(() => lookupMock.mockReset());

  it("refuses when ANY of several A/AAAA answers is private, whatever their order", async () => {
    for (const rows of [
      [{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }],
      [{ address: "127.0.0.1", family: 4 }, { address: "93.184.216.34", family: 4 }],
      [{ address: "93.184.216.34", family: 4 }, { address: "::1", family: 6 }],
      [{ address: "93.184.216.34", family: 4 }, { address: "::ffff:10.0.0.1", family: 6 }],
      [{ address: "2606:4700::1111", family: 6 }, { address: "fd00::1", family: 6 }],
      [{ address: "93.184.216.34", family: 4 }, { address: "169.254.169.254", family: 4 }],
      [{ address: "64:ff9b::7f00:1", family: 6 }],
    ]) {
      lookupMock.mockResolvedValueOnce(rows);
      await expect(resolvePublicAddress("hooks.example.com")).rejects.toThrow();
    }
  });
  it("accepts public answers and returns one of them; literals are checked without DNS", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1::1", family: 6 }]);
    await expect(resolvePublicAddress("hooks.example.com")).resolves.toMatchObject({ address: "93.184.216.34" });
    await expect(resolvePublicAddress("[::1]")).rejects.toThrow();
    await expect(resolvePublicAddress("127.0.0.1")).rejects.toThrow();
    await expect(resolvePublicAddress("localhost.")).rejects.toThrow();
    await expect(resolvePublicAddress("93.184.216.34")).resolves.toMatchObject({ family: 4 });
    expect(lookupMock).toHaveBeenCalledTimes(1);
  });
  it("refuses an empty answer and propagates DNS failure", async () => {
    lookupMock.mockResolvedValueOnce([]);
    await expect(resolvePublicAddress("nothing.example.com")).rejects.toThrow();
    lookupMock.mockRejectedValueOnce(new Error("ENOTFOUND"));
    await expect(resolvePublicAddress("nxdomain.example.com")).rejects.toThrow();
  });
});

describe("QA2 postPinned", () => {
  const servers: Server[] = [];
  afterAll(() => Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); }))));
  const listen = (server: Server, host = "127.0.0.1") => new Promise<number>((resolve) => { servers.push(server); server.listen(0, host, () => resolve((server.address() as AddressInfo).port)); });

  it("connects to the pinned address with the original Host header, not the one DNS would give", async () => {
    let seenHost = "";
    const port = await listen(createHttpServer((req, res) => { seenHost = String(req.headers.host); res.end("ok"); }));
    const result = await postPinned(new URL(`http://hooks.invalid:${port}/x`), { address: "127.0.0.1", family: 4 }, { "content-type": "application/json" }, "{}", 3000);
    expect(result.status).toBe(200);
    expect(seenHost).toBe(`hooks.invalid:${port}`);
  });

  it("works over IPv6", async () => {
    const port = await listen(createHttpServer((_req, res) => res.end("ok")), "::1");
    expect((await postPinned(new URL(`http://[::1]:${port}/x`), { address: "::1", family: 6 }, {}, "{}", 3000)).status).toBe(200);
  });

  it("does not follow a redirect and reports the 3xx status", async () => {
    let hits = 0;
    const port = await listen(createHttpServer((req, res) => { hits += 1; if (req.url === "/x") { res.statusCode = 302; res.setHeader("location", "/elsewhere"); } res.end(); }));
    expect((await postPinned(new URL(`http://127.0.0.1:${port}/x`), { address: "127.0.0.1", family: 4 }, {}, "{}", 3000)).status).toBe(302);
    expect(hits).toBe(1);
  });

  it("times out a server that never answers", async () => {
    const port = await listen(createHttpServer(() => undefined));
    await expect(postPinned(new URL(`http://127.0.0.1:${port}/x`), { address: "127.0.0.1", family: 4 }, {}, "{}", 600)).rejects.toThrow();
  });

  it("does not buffer a huge response body (memory stays flat while 200 MB is streamed and discarded)", async () => {
    const chunk = Buffer.alloc(1024 * 1024, 1);
    const port = await listen(createHttpServer((_req, res) => { res.statusCode = 200; let n = 0; const push = () => { while (n < 200) { n += 1; if (!res.write(chunk)) return void res.once("drain", push); } res.end(); }; push(); }));
    const before = process.memoryUsage().rss;
    const result = await postPinned(new URL(`http://127.0.0.1:${port}/x`), { address: "127.0.0.1", family: 4 }, {}, "{}", 20000);
    expect(result.status).toBe(200);
    expect(process.memoryUsage().rss - before).toBeLessThan(120 * 1024 * 1024);
  });

  it("R2-BUG-8: the timeout covers the whole request: a server that answers and then drips bytes forever is cut off", async () => {
    const port = await listen(createHttpServer((_req, res) => { res.statusCode = 200; res.write("a"); const t = setInterval(() => res.write("a"), 100); res.on("close", () => clearInterval(t)); }));
    const started = Date.now();
    const outcome = await Promise.race([
      postPinned(new URL(`http://127.0.0.1:${port}/x`), { address: "127.0.0.1", family: 4 }, {}, "{}", 1000).then(() => "resolved", () => "rejected"),
      new Promise<string>((resolve) => setTimeout(() => resolve("still hanging"), 4000)),
    ]);
    expect(outcome).not.toBe("still hanging");
    expect(Date.now() - started).toBeLessThan(3500);
  }, 15000);

  it("R2-BUG-8b: a request body drip (server never reads the request, slow accept) is also bounded", async () => {
    const port = await listen(createHttpServer((_req, res) => setTimeout(() => res.end("late"), 3000)));
    const started = Date.now();
    await postPinned(new URL(`http://127.0.0.1:${port}/x`), { address: "127.0.0.1", family: 4 }, {}, "{}", 800).catch(() => undefined);
    expect(Date.now() - started).toBeLessThan(2500);
  }, 15000);

  describe("TLS", () => {
    let cert = "";
    let key = "";
    beforeAll(() => {
      const dir = mkdtempSync(join(tmpdir(), "qa2-tls-"));
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=hooks.example.com", "-addext", "subjectAltName=DNS:hooks.example.com"], { stdio: "ignore" });
      cert = readFileSync(join(dir, "c.pem"), "utf8");
      key = readFileSync(join(dir, "k.pem"), "utf8");
    });
    it("still verifies the certificate against the host name when the address is pinned (self-signed is refused)", async () => {
      const server = createHttpsServer({ cert, key }, (_req, res) => res.end("ok"));
      const port = await listen(server as unknown as Server);
      await expect(postPinned(new URL(`https://hooks.example.com:${port}/x`), { address: "127.0.0.1", family: 4 }, {}, "{}", 3000)).rejects.toThrow(/self[- ]signed|certificate|unable to verify/i);
    });
    it("is also refused when the certificate name does not match the URL host", async () => {
      const server = createHttpsServer({ cert, key }, (_req, res) => res.end("ok"));
      const port = await listen(server as unknown as Server);
      await expect(postPinned(new URL(`https://other.example.org:${port}/x`), { address: "127.0.0.1", family: 4 }, {}, "{}", 3000)).rejects.toThrow();
    });
  });
});

describe("QA3 postPinned deadline hygiene", () => {
  const servers: Server[] = [];
  afterAll(() => Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); }))));
  const listen = (server: Server) => new Promise<number>((resolve) => { servers.push(server); server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)); });
  const target = { address: "127.0.0.1", family: 4 as const };

  it("clears its deadline timer after success and after failure, and raises no unhandled error after destroy", async () => {
    const problems: unknown[] = [];
    const onProblem = (e: unknown) => problems.push(e);
    process.on("unhandledRejection", onProblem);
    process.on("uncaughtException", onProblem);
    const deadlines: Array<{ _destroyed?: boolean }> = [];
    const realSetTimeout = global.setTimeout;
    const spy = jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      const timer = realSetTimeout(fn, ms, ...rest);
      if (ms === 61_234 || ms === 401) deadlines.push(timer as unknown as { _destroyed?: boolean });
      return timer;
    }) as never);
    try {
      const ok = await listen(createHttpServer((_q, r) => r.end("ok")));
      await postPinned(new URL(`http://127.0.0.1:${ok}/x`), target, {}, "{}", 61_234);
      const drip = await listen(createHttpServer((_q, r) => { r.statusCode = 200; r.write("a"); const t = setInterval(() => r.write("a"), 50); r.on("close", () => clearInterval(t)); }));
      await expect(postPinned(new URL(`http://127.0.0.1:${drip}/x`), target, {}, "{}", 401)).rejects.toThrow();
      const refused = await new Promise<number>((resolve) => { const s = createHttpServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => resolve(p)); }); });
      await expect(postPinned(new URL(`http://127.0.0.1:${refused}/x`), target, {}, "{}", 61_234)).rejects.toThrow();
      await new Promise((r) => realSetTimeout(r, 300));
      expect(deadlines).toHaveLength(3);
      expect(deadlines.map((t) => t._destroyed)).toEqual([true, true, true]);
      expect(problems).toEqual([]);
    } finally {
      process.off("unhandledRejection", onProblem);
      process.off("uncaughtException", onProblem);
      spy.mockRestore();
    }
  }, 20000);

  it("a response that finishes just before the deadline still resolves", async () => {
    const port = await listen(createHttpServer((_q, r) => setTimeout(() => r.end("late"), 300)));
    await expect(postPinned(new URL(`http://127.0.0.1:${port}/x`), target, {}, "{}", 2000)).resolves.toMatchObject({ status: 200 });
  });
});
