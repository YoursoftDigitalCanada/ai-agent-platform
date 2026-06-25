import { Injectable } from "@nestjs/common";
import { randomBytes } from "crypto";
import type { Prisma } from "../../../../generated/prisma";
import { PrismaService } from "../../../database/prisma.service";
import { defaultsForCountry } from "../../organization-locale/organization-locale.defaults";

@Injectable()
export class UserRepository {
  constructor(private readonly prisma: PrismaService) {}

  findByEmail(email: string) {
    return this.prisma.user.findFirst({
      where: {
        email,
        deletedAt: null,
      },
    });
  }

  findById(userId: string) {
    return this.prisma.user.findFirst({
      where: {
        id: userId,
        deletedAt: null,
      },
      include: {
        memberships: {
          where: { deletedAt: null },
          orderBy: { createdAt: "asc" },
          take: 1,
        },
      },
    });
  }

  createWithDefaultOrganization(input: {
    firstName: string;
    lastName: string;
    email: string;
    passwordHash: string;
    country: "CA" | "IN";
  }) {
    return this.prisma.$transaction(async (tx) => {
      const organizationName = `${input.firstName}'s Workspace`;
      const trialStartsAt = new Date();
      const trialEndsAt = new Date(trialStartsAt.getTime() + 14 * 24 * 60 * 60 * 1_000);
      const locale = defaultsForCountry(input.country);
      const organization = await tx.organization.create({
        data: {
          name: organizationName,
          slug: `${slugify(organizationName)}-${cryptoRandomSuffix()}`,
          plan: "STARTER",
          trialStartsAt,
          trialEndsAt,
          trialStatus: "ACTIVE",
          country: locale.country,
          countryCode: locale.countryCode,
          currency: locale.currency,
          timezone: locale.timezone,
          language: locale.language,
          telephonyProvider: locale.telephonyProvider,
          paymentProvider: locale.paymentProvider,
          dateFormat: locale.dateFormat,
          timeFormat: locale.timeFormat,
          numberFormat: locale.numberFormat,
          businessHoursTimezone: locale.businessHoursTimezone,
          taxRegion: locale.taxRegion,
        },
      });

      const user = await tx.user.create({
        data: {
          firstName: input.firstName,
          lastName: input.lastName,
          email: input.email,
          passwordHash: input.passwordHash,
          status: "ACTIVE",
        },
      });

      await tx.organizationMember.create({
        data: {
          organizationId: organization.id,
          userId: user.id,
          role: "OWNER",
        },
      });

      await tx.auditEvent.create({
        data: {
          organizationId: organization.id,
          actorUserId: user.id,
          action: "billing.trial_started",
          entityType: "Organization",
          entityId: organization.id,
          metadata: {
            plan: "STARTER",
            trialStartsAt,
            trialEndsAt,
            country: locale.country,
            currency: locale.currency,
            telephonyProvider: locale.telephonyProvider,
            paymentProvider: locale.paymentProvider,
          },
        },
      });

      return { user, organization };
    });
  }

  updatePassword(userId: string, passwordHash: string, tx?: Prisma.TransactionClient) {
    const client = tx ?? this.prisma;

    return client.user.update({
      where: { id: userId },
      data: { passwordHash },
    });
  }
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "workspace"
  );
}

function cryptoRandomSuffix(): string {
  return randomBytes(4).toString("hex");
}
