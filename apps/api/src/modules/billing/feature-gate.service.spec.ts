import { ForbiddenException } from "@nestjs/common";
import { FeatureGateService, PLAN_LIMITS } from "./feature-gate.service";

describe("FeatureGateService", () => {
  const billing = { usage: jest.fn() };
  const service = new FeatureGateService(billing as never);

  it("exposes the requested plan limits", () => {
    expect(PLAN_LIMITS.FREE).toEqual({
      agents: 1,
      voiceMinutes: 50,
      sms: 20,
      knowledgeBases: 1,
    });
    expect(PLAN_LIMITS.AGENCY.sms).toBeNull();
  });

  it("blocks usage above a tenant plan limit", async () => {
    billing.usage.mockResolvedValue({ agents: 1, voiceMinutes: 0, sms: 0, knowledgeBases: 0 });
    await expect(
      service.assertAvailable("org-1", "FREE", "agents", new Date(), 1),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
