import { ConflictException, Injectable } from "@nestjs/common";
import { PrismaService } from "../../database/prisma.service";
import { normalizeE164 } from "../voice/e164";

@Injectable()
export class DoNotCallService {
  constructor(private readonly prisma: PrismaService) {}

  async isBlocked(organizationId: string, phone: string | null | undefined) {
    const normalized = normalize(phone);
    if (!normalized) return false;
    const entry = await this.prisma.doNotCall.findUnique({
      where: { organizationId_phone: { organizationId, phone: normalized } },
      select: { id: true },
    });
    return Boolean(entry);
  }

  /** Second barrier for every outbound path: refuses a listed number with 409 DO_NOT_CALL. */
  async assertCallable(organizationId: string, phone: string | null | undefined) {
    if (await this.isBlocked(organizationId, phone)) {
      throw new ConflictException({
        code: "DO_NOT_CALL",
        message: "This number is on the do-not-call list.",
      });
    }
  }

  async addMany(
    organizationId: string,
    numbers: string[],
    options: { reason?: string | null; source: string },
  ) {
    const unique = [...new Set(numbers.map((number) => normalize(number)).filter((n): n is string => Boolean(n)))];
    if (!unique.length) return { added: 0, alreadyListed: 0 };
    const result = await this.prisma.doNotCall.createMany({
      data: unique.map((phone) => ({
        organizationId,
        phone,
        reason: options.reason?.trim() || null,
        source: options.source,
      })),
      skipDuplicates: true,
    });
    return { added: result.count, alreadyListed: unique.length - result.count };
  }
}

function normalize(phone: string | null | undefined) {
  if (!phone?.trim()) return null;
  try {
    return normalizeE164(phone);
  } catch {
    return null;
  }
}
