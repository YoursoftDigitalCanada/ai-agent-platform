import { ForbiddenException, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { randomBytes } from "node:crypto";
import type { Prisma } from "../../../generated/prisma";
import { PrismaService } from "../../database/prisma.service";
import { AgentService } from "../agent/agent.service";
import { FeatureGateService } from "../billing/feature-gate.service";
import { generateIntegrationKey, generateWebhookSecret } from "../integration-client/integration-key";
import { validateWebhookUrl } from "../integration-client/webhook-url";
import { PortEncryptionService } from "../port-request/port-encryption.service";
import type { TenantContext } from "../tenant/tenant.service";
import { TelephonyProviderFactory } from "../telephony/telephony-provider.factory";
import { UsageService } from "../usage/usage.service";
import { normalizeE164 } from "../voice/e164";
import { CallRoutingService } from "../voice/call-routing.service";
import { VoiceWebhookUrlService } from "../voice/voice-webhook-url.service";
import { OrganizationProvisioningService } from "../organization-locale/organization-provisioning.service";
import { defaultSalesAgentPrompt } from "./default-sales-prompt";
import type { AssignPhoneNumberDto, ProvisionTenantDto } from "./dto/provisioning.dto";
import { ProvisioningError } from "./provisioning-errors";

export const CRM_CLIENT_NAME = "Sales CRM";
const TRIAL_DAYS = 14;
const LOCK_TIMEOUT_MS = 60_000;

export interface Readiness {
  organizationId: string;
  agentId: string | null;
  hasOutboundNumber: boolean;
  outboundNumber: string | null;
  usageOk: boolean;
  canPlaceCalls: boolean;
  connectionActive: boolean;
  plan: string;
  trialEndsAt: string | null;
  problems: string[];
}

type OrganizationRow = {
  id: string;
  name: string;
  timezone: string;
  language: string;
  country: string;
  deletedAt: Date | null;
  status: string;
};

const organizationSelect = {
  id: true,
  name: true,
  timezone: true,
  language: true,
  country: true,
  deletedAt: true,
  status: true,
} as const;

/**
 * Everything the CRM's one-click "switch on AI calling" needs, set up by the CRM server on its own.
 * Only organisations that carry an external tenant id are ever read or changed here.
 */
@Injectable()
export class CrmProvisioningService {
  private readonly logger = new Logger(CrmProvisioningService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly agents: AgentService,
    private readonly gates: FeatureGateService,
    private readonly encryption: PortEncryptionService,
    private readonly orgDefaults: OrganizationProvisioningService,
    private readonly telephony: TelephonyProviderFactory,
    private readonly webhookUrls: VoiceWebhookUrlService,
    private readonly routing: CallRoutingService,
    private readonly usage: UsageService,
  ) {}

  /** Idempotent. Secrets are returned only when the client is created now, or when `rotate` is true. */
  async provision(externalTenantId: string, input: ProvisionTenantDto) {
    // Validate before anything is created.
    const webhookUrl = validateWebhookUrl(input.webhookUrl);
    const businessName = input.businessName.trim();
    const language = organizationLanguage(input.language);

    return this.withTenantLock(externalTenantId, async () => {
      let organization = await this.findOrganization(externalTenantId);
      let organizationCreated = false;
      if (organization?.deletedAt) {
        throw new ProvisioningError("ORGANIZATION_DELETED", "The platform organization for this tenant was deleted. Contact support.");
      }
      if (!organization) {
        organization = await this.createOrganization(externalTenantId, input, businessName, language);
        organizationCreated = true;
      } else {
        await this.syncOrganization(organization, { name: businessName, timezone: input.timezone, language });
      }

      const agent = await this.ensureAgent(organization, input, businessName, language);
      const client = await this.ensureClient(organization.id, webhookUrl, input.rotate === true);
      await this.audit(organization.id, "provisioning.tenant_provisioned", "Organization", organization.id, {
        organizationCreated,
        agentCreated: agent.created,
        clientCreated: client.created,
        credentialsRotated: client.rotated,
      });

      return {
        organizationId: organization.id,
        agentId: agent.id,
        apiKey: client.apiKey,
        webhookSecret: client.webhookSecret,
        readiness: await this.readinessOf(organization.id),
      };
    });
  }

  async getReadiness(externalTenantId: string) {
    const organization = await this.requireOrganization(externalTenantId);
    return this.readinessOf(organization.id);
  }

  /** Revokes the CRM's client: its key stops working and queued webhooks are dropped. Organisation and data stay. */
  async revokeConnection(externalTenantId: string) {
    const organization = await this.requireOrganization(externalTenantId);
    const clients = await this.prisma.integrationClient.findMany({
      where: { organizationId: organization.id, active: true },
      select: { id: true },
    });
    const now = new Date();
    let droppedWebhooks = 0;
    for (const client of clients) {
      await this.prisma.integrationClient.update({ where: { id: client.id }, data: { active: false, revokedAt: now } });
      const dropped = await this.prisma.webhookDelivery.updateMany({
        where: { integrationClientId: client.id, organizationId: organization.id, status: "PENDING" },
        data: { status: "FAILED", lastError: "The integration client was revoked.", nextAttemptAt: null },
      });
      droppedWebhooks += dropped.count;
    }
    await this.audit(organization.id, "provisioning.connection_revoked", "IntegrationClient", clients[0]?.id, {
      revokedClients: clients.length,
      droppedWebhooks,
    });
    return { organizationId: organization.id, revoked: clients.length > 0, revokedClients: clients.length, droppedWebhooks };
  }

  /**
   * Gives the organisation an outbound caller number from the platform's own Twilio account.
   * Only numbers named in CRM_PROVISIONING_NUMBER_ALLOWLIST are ever considered; the platform's Twilio account
   * is checked to confirm the number is there and can carry voice.
   */
  async assignPhoneNumber(externalTenantId: string, input: AssignPhoneNumberDto) {
    const organization = await this.requireOrganization(externalTenantId);
    const agent = await this.activeAgent(organization.id);
    if (!agent) {
      throw new ProvisioningError("AGENT_MISSING", "This organization has no active AI agent. Provision the tenant first.");
    }

    const existing = await this.outboundNumberOf(organization.id, agent.id);
    const requested = input.phoneNumber ? normalizeE164(input.phoneNumber) : null;
    if (existing) {
      if (requested && requested !== existing.phoneNumber) {
        throw new ProvisioningError("PHONE_NUMBER_ALREADY_ASSIGNED", "This organization already has an outbound number. Only one is supported.");
      }
      return { organizationId: organization.id, assigned: false, outboundNumber: maskPhoneNumber(existing.phoneNumber), readiness: await this.readinessOf(organization.id) };
    }

    const allowList = this.allowList();
    if (!allowList.length) {
      throw new ProvisioningError("NO_PHONE_NUMBERS_CONFIGURED", "No outbound numbers are configured for the CRM on this platform.");
    }
    if (requested && !allowList.includes(requested)) {
      throw new ProvisioningError("PHONE_NUMBER_NOT_ALLOWED", "This number is not available for CRM calling.");
    }
    const candidates = requested ? [requested] : allowList;

    const provider = this.telephony.resolve({ organizationCountry: organization.country, provider: "TWILIO" });
    let platformNumbers;
    try {
      platformNumbers = await provider.listNumbers();
    } catch (error) {
      this.logger.warn(`Could not list platform numbers: ${error instanceof Error ? error.name : "error"}`);
      throw new ProvisioningError("TELEPHONY_UNAVAILABLE", "The phone provider could not be reached. Try again shortly.");
    }
    const onAccount = new Map(platformNumbers.map((number) => [safeE164(number.phoneNumber), number]));

    await this.assertPhoneCapacity(organization.id);

    let lastProblem: ProvisioningError | null = null;
    for (const candidate of candidates) {
      const owner = await this.prisma.phoneNumber.findUnique({ where: { phoneNumber: candidate }, select: { organizationId: true } });
      if (owner) {
        lastProblem = new ProvisioningError("PHONE_NUMBER_UNAVAILABLE", "This number is already in use.");
        continue;
      }
      const found = onAccount.get(candidate);
      if (!found) {
        lastProblem = new ProvisioningError("PHONE_NUMBER_NOT_ON_ACCOUNT", "This number is not on the platform's phone account.");
        continue;
      }
      if (!found.capabilities?.voice) {
        lastProblem = new ProvisioningError("PHONE_NUMBER_NOT_VOICE_CAPABLE", "This number cannot make voice calls.");
        continue;
      }

      const voiceWebhookUrl = this.webhookUrls.voiceUrl(found.provider);
      const smsWebhookUrl = this.webhookUrls.smsUrl(found.provider);
      try {
        if (found.providerSid) await provider.assignNumber(found.providerSid, { voiceWebhookUrl, smsWebhookUrl });
      } catch (error) {
        this.logger.warn(`Could not point the number at the platform: ${error instanceof Error ? error.name : "error"}`);
        throw new ProvisioningError("TELEPHONY_UNAVAILABLE", "The phone provider could not be reached. Try again shortly.");
      }

      try {
        const created = await this.prisma.phoneNumber.create({
          data: {
            organizationId: organization.id,
            agentId: agent.id,
            phoneNumber: candidate,
            friendlyName: found.friendlyName,
            country: found.country,
            countryCode: found.countryCode ?? found.country,
            capabilities: found.capabilities as Prisma.InputJsonValue,
            provider: found.provider,
            purchaseSource: "TWILIO",
            status: "ACTIVE",
            twilioSid: found.providerSid || null,
            voiceWebhookUrl,
            smsWebhookUrl,
          },
          select: { id: true },
        });
        this.routing.invalidate(candidate);
        await this.usage.increment({
          organizationId: organization.id,
          resourceType: "PHONE_NUMBERS",
          idempotencyKey: `phone-number:create:${created.id}`,
        });
        await this.audit(organization.id, "provisioning.phone_number_assigned", "PhoneNumber", created.id, {
          phoneNumber: maskPhoneNumber(candidate),
          agentId: agent.id,
        });
        return { organizationId: organization.id, assigned: true, outboundNumber: maskPhoneNumber(candidate), readiness: await this.readinessOf(organization.id) };
      } catch (error) {
        if ((error as { code?: string }).code === "P2002") {
          lastProblem = new ProvisioningError("PHONE_NUMBER_UNAVAILABLE", "This number is already in use.");
          continue;
        }
        throw error;
      }
    }
    if (requested && lastProblem) throw lastProblem;
    throw new ProvisioningError("NO_PHONE_NUMBER_AVAILABLE", "No free outbound number is available right now.");
  }

  // ----- readiness ---------------------------------------------------------------------------------------------

  private async readinessOf(organizationId: string): Promise<Readiness> {
    const organization = await this.prisma.organization.findFirst({
      where: { id: organizationId },
      select: { id: true, status: true, deletedAt: true, plan: true, trialEndsAt: true },
    });
    const problems: string[] = [];
    const agent = await this.activeAgent(organizationId);
    if (!agent) problems.push("There is no active AI agent for this organization.");

    const number = await this.outboundNumberOf(organizationId, agent?.id ?? null);
    if (!number) problems.push("No outbound phone number is set up yet, so calls cannot be placed.");

    const connection = await this.prisma.integrationClient.findFirst({
      where: { organizationId, active: true, name: CRM_CLIENT_NAME },
      select: { id: true, webhookUrl: true },
    });
    if (!connection) problems.push("The CRM connection is switched off (its key is revoked).");
    else if (!connection.webhookUrl) problems.push("The CRM connection has no webhook address, so call results cannot be delivered.");

    let usageOk = false;
    let plan: string = organization?.plan ?? "FREE";
    let trialEndsAt: string | null = organization?.trialEndsAt?.toISOString() ?? null;
    if (!organization || organization.deletedAt) {
      problems.push("The organization no longer exists.");
    } else {
      try {
        const entitlements = await this.gates.resolve(organizationId);
        plan = entitlements.plan;
        trialEndsAt = entitlements.trialEndsAt;
        if (!entitlements.allowed) {
          problems.push(entitlements.reason ? `Calling is blocked: ${entitlements.reason}` : "Calling is blocked for this organization.");
        } else {
          usageOk = await this.gates.canReceiveCalls(organizationId);
          if (!usageOk) {
            problems.push(`The voice-minute allowance of the ${entitlements.plan} plan for this period is used up. Upgrade the plan or wait for the next period.`);
          }
        }
      } catch (error) {
        this.logger.warn(`Could not resolve entitlements: ${error instanceof Error ? error.name : "error"}`);
        problems.push("The plan and usage of this organization could not be checked right now.");
      }
      if (!["ACTIVE", "TRIAL_EXPIRED"].includes(organization.status)) {
        problems.push("This organization is suspended or archived on the platform.");
      }
    }

    const canPlaceCalls =
      Boolean(agent) && Boolean(number) && usageOk && Boolean(connection?.webhookUrl) && organization?.status === "ACTIVE";
    return {
      organizationId,
      agentId: agent?.id ?? null,
      hasOutboundNumber: Boolean(number),
      outboundNumber: number ? maskPhoneNumber(number.phoneNumber) : null,
      usageOk,
      canPlaceCalls,
      connectionActive: Boolean(connection),
      plan,
      trialEndsAt,
      problems,
    };
  }

  // ----- pieces ------------------------------------------------------------------------------------------------

  private activeAgent(organizationId: string) {
    return this.prisma.agent.findFirst({
      where: { organizationId, status: "ACTIVE", deletedAt: null },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
  }

  /** The same selection the call endpoint uses: an active number that is this agent's or unassigned. */
  private outboundNumberOf(organizationId: string, agentId: string | null) {
    if (!agentId) return Promise.resolve(null);
    return this.prisma.phoneNumber.findFirst({
      where: { organizationId, status: "ACTIVE", deletedAt: null, OR: [{ agentId }, { agentId: null }] },
      orderBy: { createdAt: "asc" },
      select: { id: true, phoneNumber: true },
    });
  }

  private findOrganization(externalTenantId: string): Promise<OrganizationRow | null> {
    return this.prisma.organization.findUnique({ where: { externalTenantId }, select: organizationSelect });
  }

  private async requireOrganization(externalTenantId: string): Promise<OrganizationRow> {
    const organization = await this.findOrganization(externalTenantId);
    if (!organization || organization.deletedAt) {
      throw new ProvisioningError("TENANT_NOT_FOUND", "This tenant has not been provisioned.");
    }
    return organization;
  }

  private async createOrganization(
    externalTenantId: string,
    input: ProvisionTenantDto,
    businessName: string,
    language: "en" | "fr" | "hi",
  ): Promise<OrganizationRow> {
    const trialStartsAt = new Date();
    const trialEndsAt = new Date(trialStartsAt.getTime() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
    const country = input.country ?? "CA";
    const data = {
      ...this.orgDefaults.buildCreateData({
        name: businessName,
        slug: `${slugify(businessName)}-${randomBytes(4).toString("hex")}`,
        country,
        trialStartsAt,
        trialEndsAt,
      }),
      externalTenantId,
      timezone: input.timezone,
      businessHoursTimezone: input.timezone,
      language,
    };
    try {
      const organization = await this.prisma.organization.create({ data, select: organizationSelect });
      await this.prisma.auditEvent.createMany({
        data: [
          {
            organizationId: organization.id,
            action: "organization.created",
            entityType: "Organization",
            entityId: organization.id,
            metadata: { source: "CRM_PROVISIONING", country, ownerEmail: input.ownerEmail ?? null },
          },
          {
            organizationId: organization.id,
            action: "billing.trial_started",
            entityType: "Organization",
            entityId: organization.id,
            metadata: { plan: "STARTER", trialStartsAt, trialEndsAt, source: "TRIAL" },
          },
        ],
      });
      return organization;
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") {
        const raced = await this.findOrganization(externalTenantId);
        if (raced) return raced;
      }
      throw error;
    }
  }

  private async syncOrganization(
    organization: OrganizationRow,
    wanted: { name: string; timezone: string; language: "en" | "fr" | "hi" },
  ) {
    const data: Prisma.OrganizationUpdateInput = {};
    if (organization.name !== wanted.name) data.name = wanted.name;
    if (organization.timezone !== wanted.timezone) {
      data.timezone = wanted.timezone;
      data.businessHoursTimezone = wanted.timezone;
    }
    if (organization.language !== wanted.language) data.language = wanted.language;
    if (!Object.keys(data).length) return;
    await this.prisma.organization.update({ where: { id: organization.id }, data });
    await this.audit(organization.id, "provisioning.organization_updated", "Organization", organization.id, {
      changed: Object.keys(data),
    });
  }

  private async ensureAgent(
    organization: OrganizationRow,
    input: ProvisionTenantDto,
    businessName: string,
    orgLanguage: "en" | "fr" | "hi",
  ): Promise<{ id: string; created: boolean }> {
    const active = await this.activeAgent(organization.id);
    if (active) return { id: active.id, created: false };

    const context = this.systemContext(organization.id);
    // A parked (inactive or draft) agent is switched back on rather than adding a second one.
    const parked = await this.prisma.agent.findFirst({
      where: { organizationId: organization.id, deletedAt: null },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (parked) {
      await this.agents.update(context, parked.id, { status: "ACTIVE" } as never);
      await this.audit(organization.id, "provisioning.agent_reactivated", "Agent", parked.id, {});
      return { id: parked.id, created: false };
    }

    const name = input.agent.name?.trim() || "Sales Assistant";
    try {
      const agent = await this.agents.create(context, {
        name,
        description: "Outbound sales agent for the Sales CRM.",
        language: input.agent.language ?? defaultAgentLanguage(orgLanguage),
        voice: input.agent.voice ?? "alloy",
        systemPrompt: defaultSalesAgentPrompt({ agentName: name, businessName: input.agent.greetingBusinessName.trim() || businessName }),
        status: "ACTIVE",
      } as never);
      await this.audit(organization.id, "provisioning.agent_created", "Agent", agent.id, { name });
      return { id: agent.id, created: true };
    } catch (error) {
      if (error instanceof ForbiddenException) {
        throw new ProvisioningError("PLAN_LIMIT", `The AI agent could not be created: ${error.message}`);
      }
      throw error;
    }
  }

  private async ensureClient(organizationId: string, webhookUrl: string, rotate: boolean) {
    const active = await this.prisma.integrationClient.findMany({
      where: { organizationId, name: CRM_CLIENT_NAME, active: true },
      orderBy: { createdAt: "asc" },
      select: { id: true, webhookUrl: true, webhookSecretEncrypted: true },
    });
    const [keep, ...extra] = active;
    for (const client of extra) {
      await this.prisma.integrationClient.update({ where: { id: client.id }, data: { active: false, revokedAt: new Date() } });
      await this.prisma.webhookDelivery.updateMany({
        where: { integrationClientId: client.id, organizationId, status: "PENDING" },
        data: { status: "FAILED", lastError: "The integration client was revoked.", nextAttemptAt: null },
      });
      await this.audit(organizationId, "provisioning.duplicate_client_revoked", "IntegrationClient", client.id, {});
    }

    if (!keep) {
      const { key, keyPrefix, keyHash } = generateIntegrationKey();
      const webhookSecret = generateWebhookSecret();
      const created = await this.prisma.integrationClient.create({
        data: {
          organizationId,
          name: CRM_CLIENT_NAME,
          keyPrefix,
          keyHash,
          webhookUrl,
          webhookSecretEncrypted: this.encryption.encrypt(webhookSecret),
        },
        select: { id: true },
      });
      await this.audit(organizationId, "provisioning.client_created", "IntegrationClient", created.id, { name: CRM_CLIENT_NAME });
      return { id: created.id, created: true, rotated: false, apiKey: key, webhookSecret };
    }

    const data: Prisma.IntegrationClientUpdateInput = {};
    let apiKey: string | null = null;
    let webhookSecret: string | null = null;
    if (keep.webhookUrl !== webhookUrl) data.webhookUrl = webhookUrl;
    if (rotate) {
      const generated = generateIntegrationKey();
      apiKey = generated.key;
      data.keyPrefix = generated.keyPrefix;
      data.keyHash = generated.keyHash;
    }
    if (rotate || !keep.webhookSecretEncrypted) {
      webhookSecret = generateWebhookSecret();
      data.webhookSecretEncrypted = this.encryption.encrypt(webhookSecret);
    }
    if (Object.keys(data).length) {
      await this.prisma.integrationClient.update({ where: { id: keep.id }, data });
      if (rotate) await this.audit(organizationId, "provisioning.credentials_rotated", "IntegrationClient", keep.id, {});
      if (data.webhookUrl) await this.audit(organizationId, "provisioning.webhook_url_updated", "IntegrationClient", keep.id, {});
    }
    return { id: keep.id, created: false, rotated: rotate, apiKey, webhookSecret };
  }

  private async assertPhoneCapacity(organizationId: string) {
    try {
      await this.gates.assertAvailable(organizationId, "phoneNumbers");
    } catch (error) {
      if (error instanceof ForbiddenException) {
        throw new ProvisioningError("PLAN_LIMIT", `A phone number cannot be added: ${error.message}`);
      }
      throw error;
    }
  }

  private allowList(): string[] {
    const raw = this.config.get<string>("CRM_PROVISIONING_NUMBER_ALLOWLIST") ?? "";
    const numbers: string[] = [];
    for (const entry of raw.split(",")) {
      const value = safeE164(entry);
      if (value && !numbers.includes(value)) numbers.push(value);
    }
    return numbers;
  }

  /** The actor of agent creation and similar normal-path calls: no user, so the audit actor stays empty. */
  private systemContext(organizationId: string): TenantContext {
    return { userId: "", organizationId, email: "provisioning@system.local", role: "OWNER" };
  }

  private audit(
    organizationId: string,
    action: string,
    entityType: string,
    entityId: string | undefined,
    metadata: Prisma.InputJsonObject,
  ) {
    return this.prisma.auditEvent.create({
      data: { organizationId, action, entityType, entityId, metadata: { source: "CRM_PROVISIONING", ...metadata } },
    });
  }

  /**
   * One provisioning request per tenant at a time. A PostgreSQL advisory lock is held by an open transaction
   * on its own connection while the work runs on the normal pool.
   */
  private withTenantLock<T>(externalTenantId: string, work: () => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`crm-provisioning:${externalTenantId}`}))`;
        return work();
      },
      { timeout: LOCK_TIMEOUT_MS, maxWait: LOCK_TIMEOUT_MS },
    );
  }
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "workspace"
  );
}

function organizationLanguage(value: string | undefined): "en" | "fr" | "hi" {
  const code = value?.slice(0, 2).toLowerCase();
  return code === "fr" || code === "hi" ? code : "en";
}

function defaultAgentLanguage(language: "en" | "fr" | "hi") {
  return language === "fr" ? "fr-FR" : language === "hi" ? "hi-IN" : "en-US";
}

function safeE164(value: string): string {
  try {
    return normalizeE164(value);
  } catch {
    return "";
  }
}

/** `+16475550123` -> `+1******0123`: the country prefix and the last four digits. */
export function maskPhoneNumber(phoneNumber: string): string {
  if (phoneNumber.length <= 6) return "*".repeat(phoneNumber.length);
  return `${phoneNumber.slice(0, 2)}${"*".repeat(phoneNumber.length - 6)}${phoneNumber.slice(-4)}`;
}
