import { ForbiddenException, Injectable } from "@nestjs/common";
import type { PlanType } from "../../../generated/prisma";
import { BillingRepository } from "./billing.repository";

export type BillableFeature = "agents" | "voiceMinutes" | "sms" | "knowledgeBases";
export type PlanLimits = Record<BillableFeature, number | null>;

export const PLAN_LIMITS: Record<PlanType, PlanLimits> = {
  FREE: { agents: 1, voiceMinutes: 50, sms: 20, knowledgeBases: 1 },
  STARTER: { agents: 5, voiceMinutes: 500, sms: 500, knowledgeBases: null },
  PRO: { agents: 25, voiceMinutes: 5_000, sms: 5_000, knowledgeBases: null },
  AGENCY: { agents: null, voiceMinutes: null, sms: null, knowledgeBases: null },
};

@Injectable()
export class FeatureGateService {
  constructor(private readonly billing: BillingRepository) {}

  limits(plan: PlanType) {
    return PLAN_LIMITS[plan];
  }

  async usage(organizationId: string, plan: PlanType, periodStart: Date) {
    const used = await this.billing.usage(organizationId, periodStart);
    return Object.fromEntries(
      Object.entries(used).map(([feature, value]) => [
        feature,
        { used: value, limit: PLAN_LIMITS[plan][feature as BillableFeature] },
      ]),
    ) as Record<BillableFeature, { used: number; limit: number | null }>;
  }

  async assertAvailable(
    organizationId: string,
    plan: PlanType,
    feature: BillableFeature,
    periodStart: Date,
    amount = 1,
  ) {
    const limit = PLAN_LIMITS[plan][feature];
    if (limit === null) return;
    const usage = await this.billing.usage(organizationId, periodStart);
    if (usage[feature] + amount > limit) {
      throw new ForbiddenException(`${feature} usage limit reached for the ${plan} plan.`);
    }
  }
}
