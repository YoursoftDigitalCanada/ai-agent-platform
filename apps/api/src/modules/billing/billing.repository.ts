import { Injectable } from "@nestjs/common";
import type {
  PlanType,
  Prisma,
  SubscriptionStatus,
} from "../../../generated/prisma";
import { PrismaService } from "../../database/prisma.service";

@Injectable()
export class BillingRepository {
  constructor(private readonly prisma: PrismaService) {}

  findCustomer(organizationId: string) {
    return this.prisma.billingCustomer.findUnique({
      where: { organizationId_provider: { organizationId, provider: "STRIPE" } },
    });
  }

  findCustomerByProviderId(providerCustomerId: string) {
    return this.prisma.billingCustomer.findUnique({
      where: {
        provider_providerCustomerId: { provider: "STRIPE", providerCustomerId },
      },
    });
  }

  upsertCustomer(input: {
    organizationId: string;
    providerCustomerId: string;
    email: string;
  }) {
    return this.prisma.billingCustomer.upsert({
      where: {
        organizationId_provider: { organizationId: input.organizationId, provider: "STRIPE" },
      },
      update: {
        providerCustomerId: input.providerCustomerId,
        email: input.email,
        status: "ACTIVE",
      },
      create: { ...input, provider: "STRIPE", status: "ACTIVE" },
    });
  }

  currentSubscription(organizationId: string) {
    return this.prisma.subscription.findFirst({
      where: { organizationId, provider: "STRIPE" },
      include: { billingCustomer: true },
      orderBy: [{ currentPeriodEnd: "desc" }, { createdAt: "desc" }],
    });
  }

  findSubscriptionByProviderId(providerSubscriptionId: string) {
    return this.prisma.subscription.findUnique({
      where: {
        provider_providerSubscriptionId: {
          provider: "STRIPE",
          providerSubscriptionId,
        },
      },
    });
  }

  async usage(organizationId: string, periodStart: Date) {
    const [agents, calls, sms, knowledgeBases] = await this.prisma.$transaction([
      this.prisma.agent.count({ where: { organizationId, deletedAt: null } }),
      this.prisma.call.aggregate({
        where: { organizationId, startedAt: { gte: periodStart } },
        _sum: { durationSeconds: true },
      }),
      this.prisma.communicationMessage.count({
        where: {
          organizationId,
          direction: "OUTBOUND",
          createdAt: { gte: periodStart },
          status: { not: "FAILED" },
        },
      }),
      this.prisma.knowledgeBase.count({
        where: { organizationId, deletedAt: null },
      }),
    ]);
    return {
      agents,
      voiceMinutes: Math.ceil((calls._sum.durationSeconds ?? 0) / 60),
      sms,
      knowledgeBases,
    };
  }

  createAudit(input: {
    organizationId: string;
    actorUserId?: string;
    action: string;
    entityType: string;
    entityId?: string;
    metadata?: Prisma.InputJsonValue;
  }) {
    return this.prisma.auditEvent.create({ data: input });
  }

  reserveEvent(input: {
    organizationId: string;
    eventId: string;
    eventType: string;
    payload: Prisma.InputJsonValue;
  }) {
    return this.prisma.billingEvent.upsert({
      where: { provider_eventId: { provider: "STRIPE", eventId: input.eventId } },
      update: {},
      create: { ...input, provider: "STRIPE", processed: false },
    });
  }

  findEvent(eventId: string) {
    return this.prisma.billingEvent.findUnique({
      where: { provider_eventId: { provider: "STRIPE", eventId } },
    });
  }

  async processReservedEvent(
    eventId: string,
    handler: (
      tx: Prisma.TransactionClient,
      event: { id: string; organizationId: string; processed: boolean },
    ) => Promise<void>,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`stripe:${eventId}`}))`;
      const event = await tx.billingEvent.findUnique({
        where: { provider_eventId: { provider: "STRIPE", eventId } },
        select: { id: true, organizationId: true, processed: true },
      });
      if (!event) throw new Error("Reserved billing event was not found.");
      if (event.processed) return { duplicate: true };
      await handler(tx, event);
      await tx.billingEvent.update({
        where: { id: event.id },
        data: { processed: true, processedAt: new Date() },
      });
      return { duplicate: false };
    });
  }

  upsertSubscription(
    tx: Prisma.TransactionClient,
    input: {
      organizationId: string;
      billingCustomerId: string;
      providerSubscriptionId: string;
      providerPriceId: string;
      plan: PlanType;
      status: SubscriptionStatus;
      currentPeriodStart: Date;
      currentPeriodEnd: Date;
      cancelAtPeriodEnd: boolean;
      trialEndsAt?: Date;
      metadata: Prisma.InputJsonValue;
    },
  ) {
    return tx.subscription.upsert({
      where: {
        provider_providerSubscriptionId: {
          provider: "STRIPE",
          providerSubscriptionId: input.providerSubscriptionId,
        },
      },
      update: input,
      create: { ...input, provider: "STRIPE" },
    });
  }

  updateOrganizationPlan(
    tx: Prisma.TransactionClient,
    organizationId: string,
    plan: PlanType,
  ) {
    return tx.organization.update({ where: { id: organizationId }, data: { plan } });
  }

  auditInTransaction(
    tx: Prisma.TransactionClient,
    input: {
      organizationId: string;
      action: string;
      entityType: string;
      entityId?: string;
      metadata?: Prisma.InputJsonValue;
    },
  ) {
    return tx.auditEvent.create({ data: input });
  }
}
