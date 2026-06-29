import { Injectable } from "@nestjs/common";
import type { Prisma } from "../../../../generated/prisma";
import { PrismaService } from "../../../database/prisma.service";

@Injectable()
export class PromptAuditService {
  constructor(private readonly prisma: PrismaService) {}

  record(input: {
    organizationId: string;
    callId: string;
    promptType: string;
    version: string;
    cacheHit: boolean;
  }) {
    return this.prisma.auditEvent.create({
      data: {
        organizationId: input.organizationId,
        action: "prompt.generated",
        entityType: "Call",
        entityId: input.callId,
        metadata: {
          promptType: input.promptType,
          version: input.version,
          cacheHit: input.cacheHit,
        } satisfies Prisma.InputJsonObject,
      },
    });
  }
}

