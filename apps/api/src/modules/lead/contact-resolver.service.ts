import { BadRequestException, Injectable } from "@nestjs/common";
import type { Prisma } from "../../../generated/prisma";
import { normalizeLeadEmail, normalizeLeadPhone, splitContactName } from "./lead-normalization";
import { LeadRepository } from "./repositories/lead.repository";

@Injectable()
export class ContactResolver {
  constructor(private readonly leads: LeadRepository) {}

  async resolve(input: {
    organizationId: string;
    name: string;
    phone?: string | null;
    email?: string | null;
    company?: string | null;
    notes?: string | null;
    metadata?: Prisma.InputJsonValue;
  }) {
    const phone = normalizeLeadPhone(input.phone);
    const email = normalizeLeadEmail(input.email);
    if (!phone && !email) {
      throw new BadRequestException("Lead capture requires a phone number or email.");
    }

    const { firstName, lastName } = splitContactName(input.name);
    const payload = {
      organizationId: input.organizationId,
      name: input.name.trim(),
      firstName,
      lastName,
      phone,
      email,
      company: input.company?.trim() || null,
      notes: input.notes?.trim() || null,
      metadata: input.metadata ?? {},
    };

    const existing = await this.leads.findContactByPhoneOrEmail(input.organizationId, phone, email);
    if (existing) {
      return this.leads.updateContact(existing.id, payload);
    }

    try {
      return await this.leads.createContact(payload);
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      const raced = await this.leads.findContactByPhoneOrEmail(input.organizationId, phone, email);
      if (!raced) throw error;
      return this.leads.updateContact(raced.id, payload);
    }
  }
}

function isUniqueConstraintError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    String((error as { code?: unknown }).code) === "P2002"
  );
}
