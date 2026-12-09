import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { OrganizationTwilioCredential } from "../../../generated/prisma";
import { PrismaService } from "../../database/prisma.service";
import { PortEncryptionService } from "../port-request/port-encryption.service";
import { cleanTwilioText, TwilioAccountProblemError } from "./twilio-account-errors";

/** What a Twilio request is signed and authorised with. */
export interface TwilioCredentials {
  /** ORGANIZATION: the business's own account. PLATFORM: the account from the environment. */
  source: "ORGANIZATION" | "PLATFORM";
  /** Set for ORGANIZATION credentials that are saved (null while they are only being verified). */
  organizationId: string | null;
  credentialId: string | null;
  accountSid: string;
  /** The account auth token: what Twilio signs webhooks with. */
  authToken: string;
  /** REST basic-auth user and secret (an API key pair when one is stored, else the account SID and token). */
  username: string;
  secret: string;
}

/**
 * The single place that decides which Twilio account an organisation uses.
 * An organisation with a saved credential row ALWAYS gets its own account; callers never fall back to the platform
 * account for it. An organisation without a row gets the platform account exactly as before.
 */
@Injectable()
export class TwilioCredentialService {
  private readonly logger = new Logger(TwilioCredentialService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: PortEncryptionService,
    private readonly config: ConfigService,
  ) {}

  /** The platform account from the environment, or null when it is not configured. */
  platform(): TwilioCredentials | null {
    const accountSid = this.config.get<string>("twilio.accountSid") ?? "";
    const authToken = this.config.get<string>("twilio.authToken") ?? "";
    const apiKey = this.config.get<string>("twilio.apiKey") ?? "";
    const apiSecret = this.config.get<string>("twilio.apiSecret") ?? "";
    const secret = apiSecret || authToken;
    if (!accountSid || !secret) return null;
    return {
      source: "PLATFORM",
      organizationId: null,
      credentialId: null,
      accountSid,
      authToken,
      username: apiKey || accountSid,
      secret,
    };
  }

  /** The saved row (encrypted values included, never to be returned from an API). */
  findRow(organizationId: string): Promise<OrganizationTwilioCredential | null> {
    return this.prisma.organizationTwilioCredential.findUnique({ where: { organizationId } });
  }

  findRowById(id: string): Promise<OrganizationTwilioCredential | null> {
    return this.prisma.organizationTwilioCredential.findUnique({ where: { id } });
  }

  /** The organisation's own credentials, or null when it has none (it then uses the platform account). */
  async forOrganization(organizationId: string): Promise<TwilioCredentials | null> {
    const row = await this.findRow(organizationId);
    return row ? this.toCredentials(row) : null;
  }

  /** The Twilio account that numbers of this organisation must belong to: its account SID, or null for the platform account. */
  async accountScope(organizationId: string): Promise<string | null> {
    const row = await this.prisma.organizationTwilioCredential.findUnique({
      where: { organizationId },
      select: { accountSid: true },
    });
    return row?.accountSid ?? null;
  }

  /** Throws the distinct account-problem error when the owner's account is known to be unusable. Contacts nobody. */
  async assertUsable(organizationId: string): Promise<void> {
    const row = await this.prisma.organizationTwilioCredential.findUnique({
      where: { organizationId },
      select: { status: true, lastError: true },
    });
    if (row?.status === "PROBLEM") {
      throw new TwilioAccountProblemError(
        row.lastError ?? "The Twilio account of this business has a problem. Reconnect Twilio in the settings.",
      );
    }
  }

  toCredentials(row: OrganizationTwilioCredential): TwilioCredentials {
    const authToken = this.encryption.decrypt(row.authTokenEncrypted);
    const apiSecret = row.apiKeySecretEncrypted ? this.encryption.decrypt(row.apiKeySecretEncrypted) : null;
    return {
      source: "ORGANIZATION",
      organizationId: row.organizationId,
      credentialId: row.id,
      accountSid: row.accountSid,
      authToken,
      username: row.apiKeySid && apiSecret ? row.apiKeySid : row.accountSid,
      secret: apiSecret ?? authToken,
    };
  }

  /** Credentials that are being checked and not yet saved: never tied to an organisation row. */
  unsaved(accountSid: string, authToken: string): TwilioCredentials {
    return {
      source: "ORGANIZATION",
      organizationId: null,
      credentialId: null,
      accountSid,
      authToken,
      username: accountSid,
      secret: authToken,
    };
  }

  async save(organizationId: string, input: { accountSid: string; authToken: string }) {
    const authTokenEncrypted = this.encryption.encrypt(input.authToken);
    const now = new Date();
    return this.prisma.organizationTwilioCredential.upsert({
      where: { organizationId },
      create: {
        organizationId,
        accountSid: input.accountSid,
        authTokenEncrypted,
        status: "ACTIVE",
        lastVerifiedAt: now,
      },
      update: {
        accountSid: input.accountSid,
        authTokenEncrypted,
        apiKeySid: null,
        apiKeySecretEncrypted: null,
        status: "ACTIVE",
        lastVerifiedAt: now,
        lastError: null,
        lastErrorAt: null,
      },
    });
  }

  async remove(organizationId: string): Promise<boolean> {
    const result = await this.prisma.organizationTwilioCredential.deleteMany({ where: { organizationId } });
    return result.count > 0;
  }

  /** An account-level failure on a call or a number change. Later calls refuse until Twilio is reconnected. */
  async markProblem(organizationId: string, accountSid: string, message: string): Promise<void> {
    try {
      await this.prisma.organizationTwilioCredential.updateMany({
        // Only the credentials that failed: a reconnect with another account in between must not be marked.
        where: { organizationId, accountSid },
        data: { status: "PROBLEM", lastError: cleanTwilioText(message), lastErrorAt: new Date() },
      });
    } catch (error) {
      this.logger.warn(`Could not record a Twilio account problem: ${error instanceof Error ? error.name : "error"}`);
    }
  }

  /** True when this account SID is some organisation's own account. */
  async isOrganizationAccount(accountSid: string): Promise<boolean> {
    const row = await this.prisma.organizationTwilioCredential.findFirst({ where: { accountSid }, select: { id: true } });
    return Boolean(row);
  }
}
