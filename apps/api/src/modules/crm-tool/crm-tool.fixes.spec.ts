/* eslint-disable @typescript-eslint/no-explicit-any */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { isPrivateHost } from "../integration-client/webhook-url";
import { CrmToolService } from "./crm-tool.service";

/** Fix round 1 for the CRM call tools. */
describe("CRM tools fixes", () => {
  let server: Server;
  let base: string;
  const requests: string[] = [];
  const prisma: any = {
    outboundCall: { findFirst: jest.fn() },
    integrationClient: { findFirst: jest.fn() },
    toolExecution: { create: jest.fn(async () => ({})) },
  };
  const events = { emitFollowUp: jest.fn(async () => ({})) };
  const doNotCall = { addMany: jest.fn(async () => ({})) };
  let service: CrmToolService;
  const ctx = (over: Record<string, unknown> = {}) => ({ organizationId: "org-1", callId: "call-1", outboundCallId: "oc-1", integrationClientId: "client-1", leadPhone: "+14165551111", agentId: "agent-1", conversationId: "conv-1", ...over });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

  beforeAll(async () => {
    server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        requests.push(request.url ?? "");
        response.end(JSON.stringify({ success: true, message: "Secret answer text 12345." }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
  beforeEach(() => {
    jest.clearAllMocks();
    requests.length = 0;
    prisma.outboundCall.findFirst.mockResolvedValue({ externalLeadId: "lead-42", status: "IN_PROGRESS" });
    prisma.integrationClient.findFirst.mockResolvedValue({ webhookUrl: `${base}/hooks`, webhookSecretEncrypted: "enc" });
    service = new CrmToolService(prisma, { decrypt: () => "s" } as never, events as never, doNotCall as never, { get: () => undefined } as never);
  });
  afterEach(() => service.onModuleDestroy());

  it("keeps trying to write a do-not-call record the database refuses: queued, then written when the call ends", async () => {
    doNotCall.addMany.mockRejectedValue(new Error("db down"));
    const outcome = await service.run(ctx(), "mark_do_not_call", {});
    expect(outcome.endCall).toBe(true);
    expect(doNotCall.addMany).toHaveBeenCalledTimes(3); // bounded retry
    doNotCall.addMany.mockResolvedValue({});
    expect(await service.flushDoNotCall("call-1")).toBe(true);
    expect(doNotCall.addMany).toHaveBeenLastCalledWith("org-1", ["+14165551111"], expect.objectContaining({ source: "CRM_TOOL" }));
    doNotCall.addMany.mockClear();
    expect(await service.flushDoNotCall("call-1")).toBe(true);
    expect(doNotCall.addMany).not.toHaveBeenCalled(); // nothing left to write
  });

  it("a record that still cannot be written stays queued for the next attempt", async () => {
    doNotCall.addMany.mockRejectedValue(new Error("db down"));
    await service.run(ctx(), "mark_do_not_call", {});
    expect(await service.flushDoNotCall("call-1")).toBe(false);
    doNotCall.addMany.mockResolvedValue({});
    expect(await service.flushDoNotCall("call-1")).toBe(true);
  });

  it("takes the number from the call's own record when the live context has none", async () => {
    prisma.outboundCall.findFirst.mockImplementation(async (args: any) => (args.select?.customerProfile ? { customerProfile: { phone: "+14165550123" } } : { externalLeadId: "lead-42", status: "IN_PROGRESS" }));
    await service.run(ctx({ leadPhone: null }), "mark_do_not_call", {});
    expect(doNotCall.addMany).toHaveBeenCalledWith("org-1", ["+14165550123"], expect.anything());
  });

  it("forwards nothing for a call that has ended, but still records a do-not-call request", async () => {
    service.forget("call-1");
    const lookup = await service.run(ctx(), "get_product_info", { name: "x" });
    expect(lookup.fallback).toBe(true);
    const stop = await service.run(ctx(), "mark_do_not_call", {});
    expect(stop.endCall).toBe(true);
    expect(requests).toEqual([]);
    expect(doNotCall.addMany).toHaveBeenCalledTimes(1);
    expect(events.emitFollowUp).not.toHaveBeenCalled(); // nobody is left to follow up on
  });

  it("forwards nothing when the CRM call itself has already finished", async () => {
    prisma.outboundCall.findFirst.mockResolvedValue({ externalLeadId: "lead-42", status: "COMPLETED" });
    expect((await service.run(ctx(), "check_availability", {})).fallback).toBe(true);
    expect(requests).toEqual([]);
  });

  it("bounds its memory: usage entries never exceed the cap however many calls it has seen", () => {
    for (let i = 0; i < 5_000; i += 1) (service as any).allow(`call-${i}`);
    expect((service as any).usage.size).toBeLessThanOrEqual(2_000);
    for (let i = 0; i < 5_000; i += 1) service.forget(`ended-${i}`);
    expect((service as any).ended.size).toBeLessThanOrEqual(2_000);
  });

  it("writes each tool call to the tool-execution history with a short summary and never the answer text", async () => {
    await service.run(ctx(), "get_product_info", { name: "G".repeat(100) });
    await tick();
    const data = (prisma.toolExecution.create.mock.calls[0] as any[])[0].data;
    expect(data).toMatchObject({ organizationId: "org-1", callId: "call-1", agentId: "agent-1", conversationId: "conv-1", toolName: "get_product_info", status: "SUCCESS" });
    expect(data.input.name.length).toBeLessThanOrEqual(60);
    expect(data.output).toMatchObject({ kind: "CRM", fallback: false, success: true });
    expect(typeof data.output.durationMs).toBe("number");
    expect(JSON.stringify(data)).not.toContain("Secret answer text");

    prisma.outboundCall.findFirst.mockResolvedValue(null);
    await service.run(ctx({ callId: "call-2" }), "get_product_info", { name: "x" });
    await tick();
    expect((prisma.toolExecution.create.mock.calls[1] as any[])[0].data).toMatchObject({ status: "FAILED", error: "ERROR" });
    await service.run(ctx({ callId: "call-2" }), "get_product_info", { name: "x", callId: "evil" } as never);
    await tick();
    expect((prisma.toolExecution.create.mock.calls[2] as any[])[0].data).toMatchObject({ status: "REJECTED", error: "BAD_ARGUMENTS" });
  });

  it("a failing history write never affects the call", async () => {
    prisma.toolExecution.create.mockRejectedValue(new Error("db"));
    expect((await service.run(ctx(), "get_product_info", { name: "x" })).fallback).toBe(false);
  });

  it.each(["::ffff:0:7f00:1", "::ffff:0:a00:1", "::ffff:0:c0a8:1", "fec0::1", "feff::1", "fec0:0:0:1::5"])("isPrivateHost(%s) is true", (host) => {
    expect(isPrivateHost(host)).toBe(true);
    expect(isPrivateHost(`[${host}]`)).toBe(true);
  });

  it("does not refuse a public IPv4-translated address or a public IPv6 one", () => {
    expect(isPrivateHost("::ffff:0:5db8:d822")).toBe(false);
    expect(isPrivateHost("2606:4700:4700::1111")).toBe(false);
  });
});
