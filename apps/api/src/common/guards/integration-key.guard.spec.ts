import { UnauthorizedException } from "@nestjs/common";
import { hashIntegrationKey } from "../../modules/integration-client/integration-key";
import { IntegrationKeyGuard } from "./integration-key.guard";

const VALID_KEY = "zak_live_testkey-valid-0123456789abcdefghijklmnop";

describe("IntegrationKeyGuard", () => {
  const prisma = {
    integrationClient: { findUnique: jest.fn(), update: jest.fn() },
  };
  const guard = new IntegrationKeyGuard(prisma as never);

  function row(overrides: Record<string, unknown> = {}) {
    return {
      id: "client-1",
      organizationId: "org-1",
      active: true,
      lastUsedAt: new Date(),
      organization: { status: "ACTIVE", deletedAt: null },
      ...overrides,
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.integrationClient.update.mockResolvedValue({});
  });

  it("accepts a valid key, looks it up by hash and sets the tenant context", async () => {
    prisma.integrationClient.findUnique.mockResolvedValue(row());
    const request = requestWith(`Bearer ${VALID_KEY}`);

    await expect(guard.canActivate(contextFor(request) as never)).resolves.toBe(true);

    expect(prisma.integrationClient.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { keyHash: hashIntegrationKey(VALID_KEY) } }),
    );
    expect(request.integration).toEqual({ clientId: "client-1", organizationId: "org-1" });
    expect(request.user).toEqual(expect.objectContaining({ organizationId: "org-1" }));
  });

  it("rejects a wrong key", async () => {
    prisma.integrationClient.findUnique.mockResolvedValue(null);
    await expect(
      guard.canActivate(contextFor(requestWith("Bearer zak_live_wrong")) as never),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("rejects a revoked key", async () => {
    prisma.integrationClient.findUnique.mockResolvedValue(row({ active: false }));
    await expect(
      guard.canActivate(contextFor(requestWith(`Bearer ${VALID_KEY}`)) as never),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("rejects a key whose organisation is suspended or deleted", async () => {
    prisma.integrationClient.findUnique.mockResolvedValue(
      row({ organization: { status: "SUSPENDED", deletedAt: null } }),
    );
    await expect(
      guard.canActivate(contextFor(requestWith(`Bearer ${VALID_KEY}`)) as never),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    prisma.integrationClient.findUnique.mockResolvedValue(
      row({ organization: { status: "ACTIVE", deletedAt: new Date() } }),
    );
    await expect(
      guard.canActivate(contextFor(requestWith(`Bearer ${VALID_KEY}`)) as never),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("rejects missing headers, user JWTs and non-integration tokens without a database lookup", async () => {
    for (const header of [undefined, "Bearer ", "Bearer eyJhbGciOi.user.jwt", "Basic abc", VALID_KEY]) {
      await expect(guard.canActivate(contextFor(requestWith(header)) as never)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    }
    expect(prisma.integrationClient.findUnique).not.toHaveBeenCalled();
  });

  it("takes the organisation only from the key, ignoring organisation hints in the request", async () => {
    prisma.integrationClient.findUnique.mockResolvedValue(row({ organizationId: "org-1" }));
    const request = requestWith(`Bearer ${VALID_KEY}`, {
      "x-organization-id": "org-2",
      "x-tenant-id": "org-2",
    });
    (request as { body?: unknown }).body = { organizationId: "org-2" };

    await guard.canActivate(contextFor(request) as never);

    expect(request.integration?.organizationId).toBe("org-1");
    expect(request.user?.organizationId).toBe("org-1");
  });

  it("only refreshes lastUsedAt when it is stale", async () => {
    prisma.integrationClient.findUnique.mockResolvedValue(row({ lastUsedAt: new Date() }));
    await guard.canActivate(contextFor(requestWith(`Bearer ${VALID_KEY}`)) as never);
    expect(prisma.integrationClient.update).not.toHaveBeenCalled();

    prisma.integrationClient.findUnique.mockResolvedValue(row({ lastUsedAt: new Date(Date.now() - 120_000) }));
    await guard.canActivate(contextFor(requestWith(`Bearer ${VALID_KEY}`)) as never);
    expect(prisma.integrationClient.update).toHaveBeenCalledTimes(1);
  });
});

function requestWith(authorization?: string, extra: Record<string, string> = {}) {
  return {
    user: undefined as unknown as { organizationId: string } | undefined,
    integration: undefined as { clientId: string; organizationId: string } | undefined,
    headers: { ...(authorization === undefined ? {} : { authorization }), ...extra },
  };
}

function contextFor(request: unknown) {
  return { switchToHttp: () => ({ getRequest: () => request }) };
}
