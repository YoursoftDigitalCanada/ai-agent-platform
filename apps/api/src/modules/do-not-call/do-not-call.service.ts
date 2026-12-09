import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../database/prisma.service";

@Injectable()
export class DoNotCallService {
  constructor(private readonly prisma: PrismaService) {}

  async isBlocked(organizationId: string, phone: string | null | undefined) {
    if (!phone) return false;
    const entry = await this.prisma.doNotCall.findUnique({
      where: { organizationId_phone: { organizationId, phone } },
      select: { id: true },
    });
    return Boolean(entry);
  }
}
