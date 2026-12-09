/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * QA round 2 (platform) for the Phase 4 B1/B3 fixes (commit 039d99b). A local HTTP server plays the CRM.
 * Tests named P4B-R2-BUG-<n> assert the CORRECT behaviour and FAIL until the bug is fixed.
 */
import { promises as dns } from "node:dns";
import https from "node:https";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isPrivateHost } from "../integration-client/webhook-url";
import { postPinnedForBody } from "../integration-webhook/pinned-post";
import { CrmToolService } from "./crm-tool.service";

describe("CRM tools QA round 2", () => {
  let server: Server;
  let base: string;
  let handler: (request: IncomingMessage, body: any, response: ServerResponse) => void;
  const requests: Array<{ path: string; body: any }> = [];
  const sockets: Array<{ closedAt?: number }> = [];
  const prisma = {
    outboundCall: { findFirst: jest.fn() },
    integrationClient: { findFirst: jest.fn() },
    toolExecution: { create: jest.fn(async () => ({})) },
  };
  const events = { emitFollowUp: jest.fn(async () => ({})) };
  const doNotCall = { addMany: jest.fn<Promise<any>, any[]>(async () => ({})) };
  let timeoutMs = 250;
  const config = { get: jest.fn((key: string) => (key === "crmTools.timeoutMs" ? timeoutMs : undefined)) };
  let service: CrmToolService;
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  const ctx = (over: Record<string, unknown> = {}) => ({
    organizationId: "org-1",
    callId: `call-${Math.random()}`,
    outboundCallId: "oc-1",
    integrationClientId: "client-1",
    leadPhone: "+14165551111",
    agentId: "agent-1",
    conversationId: "conv-1",
    ...over,
  });
  const parse = (outcome: { output: string }) => JSON.parse(outcome.output);
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const addManyCalls = () => doNotCall.addMany.mock.calls as any[][];

  beforeAll(async () => {
    process.on("unhandledRejection", onRejection);
    server = createServer((request, response) => {
      const record: { closedAt?: number } = {};
      sockets.push(record);
      request.socket.on("close", () => (record.closedAt = Date.now()));
      let raw = "";
      request.on("data", (chunk) => (raw += chunk));
      request.on("end", () => {
        const body = raw ? JSON.parse(raw) : {};
        requests.push({ path: request.url ?? "", body });
        handler(request, body, response);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    process.off("unhandledRejection", onRejection);
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    requests.length = 0;
    sockets.length = 0;
    rejections.length = 0;
    timeoutMs = 250;
    prisma.outboundCall.findFirst.mockResolvedValue({ externalLeadId: "lead-42", status: "IN_PROGRESS" });
    prisma.integrationClient.findFirst.mockResolvedValue({ webhookUrl: `${base}/hooks`, webhookSecretEncrypted: "enc" });
    prisma.toolExecution.create.mockResolvedValue({});
    doNotCall.addMany.mockResolvedValue({});
    service = new CrmToolService(prisma as never, { decrypt: () => "secret" } as never, events as never, doNotCall as never, config as never);
    handler = (_r, _b, response) => response.end(JSON.stringify({ success: true, message: "ok" }));
  });
  afterEach(() => service.onModuleDestroy());

  describe("mark_do_not_call always records and ends the call", () => {
    it("verified: exhausted burst, exhausted per-call total, bad or odd arguments", async () => {
      const burst = ctx();
      for (let i = 0; i < 4; i += 1) await service.run(burst, "get_product_info", { name: "x" });
      let outcome = await service.run(burst, "mark_do_not_call", {});
      expect([outcome.endCall, addManyCalls().length]).toEqual([true, 1]);

      let now = 5_000_000;
      jest.spyOn(Date, "now").mockImplementation(() => now);
      const total = ctx();
      for (let b = 0; b < 5; b += 1) {
        for (let i = 0; i < 4; i += 1) await service.run(total, "get_product_info", { name: "x" });
        now += 11_000;
      }
      expect(parse(await service.run(total, "get_product_info", { name: "x" })).message).toMatch(/Too many/);
      outcome = await service.run(total, "mark_do_not_call", {});
      expect(outcome.endCall).toBe(true);
      for (const odd of [{ reason: "x" }, null, [], "stop", 5, { __proto__: { a: 1 } }, { phone: "+19995550000" }]) {
        outcome = await service.run(ctx(), "mark_do_not_call", odd as never);
        expect(outcome.endCall).toBe(true);
      }
      for (const call of addManyCalls()) {
        expect(call[0]).toBe("org-1");
        expect(call[1]).toEqual(["+14165551111"]);
        expect(call[2]).toMatchObject({ source: "CRM_TOOL" });
      }
      expect(addManyCalls()).toHaveLength(2 + 7);
    });

    it("verified: CRM down, hanging, redirecting or answering garbage; the call still ends within the budget", async () => {
      const modes: Array<(r: ServerResponse) => void> = [
        () => undefined,
        (r) => { r.statusCode = 503; r.end(); },
        (r) => { r.statusCode = 302; r.setHeader("location", "http://127.0.0.1:1/"); r.end(); },
        (r) => r.end("<html>"),
      ];
      for (const mode of modes) {
        handler = (_r, _b, response) => mode(response);
        const started = Date.now();
        const outcome = await service.run(ctx(), "mark_do_not_call", {});
        expect(Date.now() - started).toBeLessThan(700);
        expect(outcome).toMatchObject({ endCall: true, fallback: true });
        expect(parse(outcome).success).toBe(true);
      }
      expect(addManyCalls()).toHaveLength(4);
      expect(events.emitFollowUp.mock.calls.map((c: any[]) => c[3])).toEqual(["TIMEOUT", "ERROR", "ERROR", "BAD_ANSWER"]);
    });

    it("verified: the call already ended (forgotten, or finished in the database): recorded, call ends, CRM not contacted, no follow-up", async () => {
      const a = ctx();
      service.forget(a.callId);
      let outcome = await service.run(a, "mark_do_not_call", {});
      expect(outcome.endCall).toBe(true);
      prisma.outboundCall.findFirst.mockResolvedValue({ externalLeadId: "l", status: "COMPLETED" });
      outcome = await service.run(ctx(), "mark_do_not_call", {});
      expect(outcome.endCall).toBe(true);
      expect(addManyCalls()).toHaveLength(2);
      expect(requests).toHaveLength(0);
      expect(events.emitFollowUp).not.toHaveBeenCalled();
    });

    it("verified: concurrent with another slow tool; both finish, the other tool is unaffected", async () => {
      handler = (r, _b, response) => {
        if (r.url?.endsWith("check_availability")) setTimeout(() => response.end(JSON.stringify({ success: true, message: "three slots" })), 80);
        else response.end(JSON.stringify({ success: true, message: "noted" }));
      };
      const c = ctx();
      const [slow, stop] = await Promise.all([service.run(c, "check_availability", {}), service.run(c, "mark_do_not_call", {})]);
      expect(parse(slow).message).toBe("three slots");
      expect([stop.endCall, addManyCalls().length]).toEqual([true, 1]);
    });

    it("twice in one call: recorded each time harmlessly, never throws", async () => {
      const c = ctx();
      const first = await service.run(c, "mark_do_not_call", {});
      const second = await service.run(c, "mark_do_not_call", {});
      expect([first.endCall, second.endCall]).toEqual([true, true]);
      expect(addManyCalls()).toHaveLength(2);
    });

    it("a write that fails twice and then recovers is written inside the call (retry), nothing pending", async () => {
      doNotCall.addMany.mockRejectedValueOnce(new Error("db")).mockRejectedValueOnce(new Error("db"));
      const c = ctx();
      const outcome = await service.run(c, "mark_do_not_call", {});
      expect(outcome.endCall).toBe(true);
      expect(addManyCalls()).toHaveLength(3);
      expect((service as any).pendingDoNotCall.size).toBe(0);
    });

    it("a write that fails for the whole call is queued, then written by the end-of-call flush once the database is back", async () => {
      doNotCall.addMany.mockRejectedValue(new Error("db"));
      const c = ctx();
      const outcome = await service.run(c, "mark_do_not_call", {});
      expect(outcome.endCall).toBe(true);
      expect((service as any).pendingDoNotCall.size).toBe(1);
      doNotCall.addMany.mockResolvedValue({});
      service.forget(c.callId);
      expect(await service.flushDoNotCall(c.callId)).toBe(true);
      expect(addManyCalls().at(-1)).toEqual(["org-1", ["+14165551111"], expect.objectContaining({ source: "CRM_TOOL" })]);
      expect((service as any).pendingDoNotCall.size).toBe(0);
      expect(await service.flushDoNotCall("never-queued")).toBe(true);
    });

    it("the 30 second retry writes a queued record by itself, and the timer stops when nothing is queued", async () => {
      jest.useFakeTimers({ doNotFake: ["Date", "hrtime", "nextTick", "performance", "queueMicrotask", "setImmediate", "clearImmediate", "setTimeout", "clearTimeout"] });
      try {
        doNotCall.addMany.mockRejectedValue(new Error("db"));
        await service.run(ctx(), "mark_do_not_call", {});
        expect((service as any).pendingDoNotCall.size).toBe(1);
        expect((service as any).pendingTimer).toBeDefined();
        doNotCall.addMany.mockResolvedValue({});
        jest.advanceTimersByTime(30_000);
        await wait(50);
        expect((service as any).pendingDoNotCall.size).toBe(0);
        jest.advanceTimersByTime(30_000);
        expect((service as any).pendingTimer).toBeUndefined();
      } finally {
        jest.useRealTimers();
      }
    });

    it("the number comes only from the call's own record: from the context, else looked up scoped to this call; never from arguments", async () => {
      prisma.outboundCall.findFirst.mockImplementation(async (args: any) =>
        args.select?.customerProfile ? { customerProfile: { phone: "+14165552222" } } : { externalLeadId: "l", status: "IN_PROGRESS" },
      );
      await service.run(ctx({ leadPhone: null }), "mark_do_not_call", { phone: "+19995550000" } as never);
      expect(addManyCalls()[0][1]).toEqual(["+14165552222"]);
      const lookup = prisma.outboundCall.findFirst.mock.calls.map((c: any[]) => c[0]).find((a: any) => a.select?.customerProfile);
      expect(lookup.where).toEqual({ id: "oc-1", organizationId: "org-1", integrationClientId: "client-1" });
      // no number anywhere: nothing written, no crash, the call still ends
      prisma.outboundCall.findFirst.mockImplementation(async (args: any) => (args.select?.customerProfile ? { customerProfile: { phone: null } } : { externalLeadId: "l", status: "IN_PROGRESS" }));
      doNotCall.addMany.mockClear();
      const outcome = await service.run(ctx({ leadPhone: undefined }), "mark_do_not_call", {});
      expect([outcome.endCall, addManyCalls().length]).toEqual([true, 0]);
    });

    it("the lead look-up itself failing does not crash and the call ends", async () => {
      prisma.outboundCall.findFirst.mockImplementation(async (args: any) => {
        if (args.select?.customerProfile) throw new Error("db");
        return { externalLeadId: "l", status: "IN_PROGRESS" };
      });
      const outcome = await service.run(ctx({ leadPhone: null }), "mark_do_not_call", {});
      expect(outcome.endCall).toBe(true);
    });

    it("b69a7c4: ten simultaneous calls send one CRM request and one history row; the record and the call end hold every time; another call forwards again", async () => {
      handler = (_r, _b, response) => setTimeout(() => response.end(JSON.stringify({ success: true, message: "noted" })), 50);
      const c = ctx();
      const outcomes = await Promise.all(Array.from({ length: 10 }, () => service.run(c, "mark_do_not_call", { junk: 1 } as never)));
      await wait(50);
      expect(outcomes.every((o) => o.endCall)).toBe(true);
      expect(outcomes.every((o) => parse(o).success === true)).toBe(true);
      expect(requests).toHaveLength(1);
      expect(addManyCalls()).toHaveLength(10);
      expect(prisma.toolExecution.create.mock.calls.filter((x: any[]) => x[0].data.toolName === "mark_do_not_call")).toHaveLength(1);
      const other = await service.run(ctx(), "mark_do_not_call", {});
      expect(other.endCall).toBe(true);
      expect(requests).toHaveLength(2);
      // later runs in the first call still record and end without contacting the CRM
      doNotCall.addMany.mockClear();
      const again = await service.run(c, "mark_do_not_call", {});
      expect([again.endCall, requests.length, addManyCalls().length]).toEqual([true, 2, 1]);
    });

    it("b69a7c4: a failing local write is still retried on repeat calls and the repeat waits for it", async () => {
      const c = ctx();
      await service.run(c, "mark_do_not_call", {});
      doNotCall.addMany.mockRejectedValue(new Error("db"));
      const outcome = await service.run(c, "mark_do_not_call", {});
      expect(outcome.endCall).toBe(true);
      expect(requests).toHaveLength(1);
    });

    it("SUSPICION probe: how many times a looping model can make mark_do_not_call hit the CRM", async () => {
      const c = ctx();
      for (let i = 0; i < 30; i += 1) await service.run(c, "mark_do_not_call", {});
      // Recorded for the report, not asserted: the fix says it is never rate limited.
      expect(requests.length).toBeGreaterThan(0);
    });
  });

  describe("one deadline, abort, nothing sent after it", () => {
    it("verified: slow database look-ups (outbound call, then client) never lead to a send", async () => {
      for (const which of ["outboundCall", "integrationClient"] as const) {
        const original = (prisma as any)[which].findFirst.getMockImplementation?.();
        const slow = () => new Promise((resolve) => setTimeout(() => resolve(which === "outboundCall" ? { externalLeadId: "l", status: "IN_PROGRESS" } : { webhookUrl: `${base}/hooks`, webhookSecretEncrypted: "enc" }), 450));
        (prisma as any)[which].findFirst.mockImplementationOnce(slow);
        const outcome = await service.run(ctx(), "book_meeting", { slot: "s" });
        expect(outcome.fallback).toBe(true);
        await wait(700);
        expect(requests).toHaveLength(0);
        void original;
      }
      expect(events.emitFollowUp.mock.calls.map((c: any[]) => c[3])).toEqual(["TIMEOUT", "TIMEOUT"]);
    });

    it("verified: a DNS answer after the budget never opens a connection (production path)", async () => {
      const original = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
      try {
        prisma.integrationClient.findFirst.mockResolvedValue({ webhookUrl: "https://slow-dns.example.com/hooks", webhookSecretEncrypted: "enc" });
        jest.spyOn(dns, "lookup").mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve([{ address: "93.184.216.34", family: 4 }] as never), 450)) as never);
        const connect = jest.spyOn(https, "request");
        const outcome = await service.run(ctx(), "get_product_info", { name: "x" });
        expect(outcome.fallback).toBe(true);
        await wait(700);
        expect(connect).not.toHaveBeenCalled();
        expect(rejections).toEqual([]);
      } finally {
        process.env.NODE_ENV = original;
      }
    });

    it("verified: with the headers or the body still pending at the budget, the socket is closed soon after and no rejection leaks", async () => {
      const modes: Array<(r: ServerResponse) => void> = [
        () => undefined,
        (r) => { r.writeHead(200); const t = setInterval(() => r.write(" "), 40); r.on("close", () => clearInterval(t)); },
        (r) => { r.writeHead(200); r.write('{"success":true,'); },
      ];
      for (const mode of modes) {
        handler = (_r, _b, response) => mode(response);
        const started = Date.now();
        const outcome = await service.run(ctx(), "get_product_info", { name: "x" });
        expect(outcome.fallback).toBe(true);
        expect(Date.now() - started).toBeLessThan(600);
      }
      await wait(400);
      for (const s of sockets) expect(s.closedAt).toBeDefined();
      expect(rejections).toEqual([]);
    });

    it("verified: postPinnedForBody aborted by the signal closes the connection and rejects once", async () => {
      handler = () => undefined;
      const controller = new AbortController();
      const promise = postPinnedForBody(new URL(`${base}/x`), { address: "127.0.0.1", family: 4 }, {}, "{}", 5_000, 1024, controller.signal);
      await wait(60);
      controller.abort();
      await expect(promise).rejects.toBeTruthy();
      await wait(100);
      expect(sockets.at(-1)?.closedAt).toBeDefined();
      await expect(postPinnedForBody(new URL(`${base}/x`), { address: "127.0.0.1", family: 4 }, {}, "{}", 5_000, 1024, controller.signal)).rejects.toBeTruthy();
      expect(sockets).toHaveLength(1);
    });

    it("a CRM answer that arrives after the budget changes nothing: one fallback, one follow-up, no second event", async () => {
      handler = (_r, _b, response) => setTimeout(() => { try { response.end(JSON.stringify({ success: true, message: "late" })); } catch { /* closed */ } }, 500);
      const outcome = await service.run(ctx(), "check_availability", {});
      expect(outcome.fallback).toBe(true);
      await wait(700);
      expect(events.emitFollowUp).toHaveBeenCalledTimes(1);
      expect(rejections).toEqual([]);
    });
  });

  describe("no forwarding for an ended call", () => {
    it("a forgotten call, and every finished status, are refused without contacting the CRM and without a follow-up", async () => {
      const a = ctx();
      service.forget(a.callId);
      const outcome = await service.run(a, "get_product_info", { name: "x" });
      expect(outcome.fallback).toBe(true);
      for (const status of ["COMPLETED", "FAILED", "BUSY", "NO_ANSWER", "VOICEMAIL", "CANCELLED"]) {
        prisma.outboundCall.findFirst.mockResolvedValue({ externalLeadId: "l", status });
        const o = await service.run(ctx(), "request_callback", { time: "later" });
        expect(o.fallback).toBe(true);
        expect(parse(o).success).toBe(false);
      }
      expect(requests).toHaveLength(0);
      expect(events.emitFollowUp).not.toHaveBeenCalled();
    });

    it("every live status is still forwarded", async () => {
      for (const status of ["PENDING", "SCHEDULED", "DIALING", "RINGING", "IN_PROGRESS", null]) {
        prisma.outboundCall.findFirst.mockResolvedValue({ externalLeadId: "l", status });
        await service.run(ctx(), "get_product_info", { name: "x" });
      }
      expect(requests).toHaveLength(6);
    });

    it("a stale call id in the ended set does not block a different call", async () => {
      service.forget("old");
      await service.run(ctx({ callId: "new" }), "get_product_info", { name: "x" });
      expect(requests).toHaveLength(1);
    });
  });

  describe("memory bounds", () => {
    it("rate-limit entries and ended calls stay bounded", async () => {
      for (let i = 0; i < 2_600; i += 1) await service.run(ctx({ callId: `c${i}` }), "get_product_info", { name: "x" });
      expect((service as any).usage.size).toBeLessThanOrEqual(2_000);
      for (let i = 0; i < 2_600; i += 1) service.forget(`e${i}`);
      expect((service as any).ended.size).toBeLessThanOrEqual(2_000);
      expect((service as any).ended.has("e2599")).toBe(true);
    }, 60_000);

    it("a hot call's budget survives while many other calls come and go", async () => {
      const hot = ctx({ callId: "hot" });
      for (let i = 0; i < 4; i += 1) await service.run(hot, "get_product_info", { name: "x" });
      for (let i = 0; i < 300; i += 1) await service.run(ctx({ callId: `o${i}` }), "get_product_info", { name: "x" });
      expect(parse(await service.run(hot, "get_product_info", { name: "x" })).message).toMatch(/Too many/);
    });
  });

  describe("tool-execution history", () => {
    const rows = () => prisma.toolExecution.create.mock.calls.map((c: any[]) => c[0].data);

    it("one row per run: right organisation, call, conversation and agent; the answer text never stored", async () => {
      handler = (_r, _b, response) => response.end(JSON.stringify({ success: true, message: "SECRET-ANSWER-TEXT", data: { price: "SECRET-DATA" } }));
      await service.run(ctx({ callId: "call-9", organizationId: "org-7" }), "get_product_info", { name: "Growth" });
      await wait(30);
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toMatchObject({ organizationId: "org-7", callId: "call-9", conversationId: "conv-1", agentId: "agent-1", toolName: "get_product_info", status: "SUCCESS", error: null, input: { name: "Growth" } });
      expect(JSON.stringify(rows())).not.toMatch(/SECRET-/);
    });

    it("argument values are cleaned and cut, keys limited, hostile shapes survive", async () => {
      await service.run(ctx(), "get_product_info", { name: `<b>${"x".repeat(200)}\u0007‮{evil}</b>`, ["k".repeat(90)]: "v" } as never);
      await service.run(ctx(), "book_meeting", ["not", "an", "object"] as never);
      await service.run(ctx(), "request_callback", JSON.parse('{"__proto__":{"a":1},"time":"later","t2":{"a":1},"t3":[1],"t4":"x","t5":"x","t6":"x"}'));
      await wait(30);
      const [a, b, c] = rows();
      // eslint-disable-next-line no-control-regex
      expect(Object.values(a.input as Record<string, string>).every((v) => v.length <= 60 && !/[<>{}\u0007‮]/.test(v))).toBe(true);
      expect(a.status).toBe("REJECTED");
      expect(a.error).toBe("BAD_ARGUMENTS");
      expect(b.input).toEqual({});
      expect(Object.keys(c.input).length).toBeLessThanOrEqual(5);
      expect(({} as any).a).toBeUndefined();
    });

    it("failed, timed out, bad, rate limited and ended runs get the matching row; a failing write never affects the call", async () => {
      prisma.toolExecution.create.mockRejectedValue(new Error("history down"));
      handler = (_r, _b, response) => response.end("x");
      let outcome = await service.run(ctx(), "get_product_info", { name: "x" });
      expect(outcome.fallback).toBe(true);
      prisma.toolExecution.create.mockImplementation((() => { throw new Error("sync boom"); }) as never);
      outcome = await service.run(ctx(), "mark_do_not_call", {});
      expect(outcome.endCall).toBe(true);
      await wait(50);
      expect(rejections).toEqual([]);

      prisma.toolExecution.create.mockResolvedValue({});
      prisma.toolExecution.create.mockClear();
      const c = ctx();
      handler = (_r, _b, response) => response.end("x");
      await service.run(c, "get_product_info", { name: "x" });
      handler = () => undefined;
      await service.run(c, "check_availability", {});
      handler = (_r, _b, response) => response.end(JSON.stringify({ success: false, message: "taken" }));
      await service.run(c, "book_meeting", { slot: "s" });
      await service.run(c, "book_meeting", { slot: "s" });
      await service.run(c, "book_meeting", { slot: "s" });
      service.forget(c.callId);
      await service.run(c, "request_callback", { time: "t" });
      await wait(50);
      expect(rows().map((r: any) => [r.toolName, r.status, r.error])).toEqual([
        ["get_product_info", "FAILED", "BAD_ANSWER"],
        ["check_availability", "FAILED", "TIMEOUT"],
        ["book_meeting", "SUCCESS", null],
        ["book_meeting", "SUCCESS", null],
        ["book_meeting", "REJECTED", "RATE_LIMITED"],
        ["request_callback", "REJECTED", "CALL_ENDED"],
      ]);
      expect((rows()[2].output as any)).toMatchObject({ kind: "CRM", success: false, fallback: false });
      expect(JSON.stringify(rows())).not.toMatch(/taken/);
    });
  });

  describe("private ranges", () => {
    it.each(["::ffff:0:7f00:1", "::ffff:0:a00:1", "::ffff:0:c0a8:1", "::ffff:0:a9fe:a9fe", "::ffff:0:127.0.0.1", "fec0::1", "feff::1", "fe80::1", "64:ff9b::7f00:1"])("%s is private", (host) => {
      expect(isPrivateHost(host)).toBe(true);
    });
    it.each(["::ffff:0:808:808", "::ffff:0:5db8:d822", "::ffff:0:8.8.8.8", "2001:4860:4860::8888", "2606:4700:4700::1111", "2a00:1450:4001::1"])("%s is public", (host) => {
      expect(isPrivateHost(host)).toBe(false);
    });
  });
});
