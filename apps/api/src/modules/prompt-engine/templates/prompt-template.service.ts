import { Injectable, NotFoundException } from "@nestjs/common";
import type {
  CallDirection,
  Language,
  Prisma,
  PromptBlockType,
  PromptTemplateCategory,
  PromptTemplateStatus,
} from "../../../../generated/prisma";
import { PrismaService } from "../../../database/prisma.service";
import type { TenantContext } from "../../tenant/tenant.service";
import type { PromptType, PromptVariables } from "../prompt-engine.types";
import type {
  CreatePromptBlockDto,
  CreatePromptTemplateDto,
  ListPromptTemplatesDto,
  UpdatePromptBlockDto,
  UpdatePromptTemplateDto,
} from "../dto/prompt-template.dto";

const PROMPT_TYPE_CATEGORY: Record<PromptType, PromptTemplateCategory> = {
  INBOUND_RECEPTIONIST: "RECEPTIONIST",
  INBOUND_SUPPORT: "SUPPORT",
  INBOUND_BOOKING: "BOOKING",
  OUTBOUND_LEAD_QUALIFICATION: "SALES",
  APPOINTMENT_REMINDER: "REMINDER",
  QUOTE_FOLLOW_UP: "SALES",
  REVIEW_REQUEST: "REVIEW",
  MISSED_CALL_CALLBACK: "CALLBACK",
  RE_ENGAGEMENT: "REENGAGEMENT",
  SALES_OUTREACH: "SALES",
  CUSTOMER_SATISFACTION: "SATISFACTION",
  GENERAL_CONVERSATION: "GENERAL",
};

const PROMPT_TYPE_TRIGGER: Partial<Record<PromptType, string>> = {
  OUTBOUND_LEAD_QUALIFICATION: "LEAD_FOLLOW_UP",
  APPOINTMENT_REMINDER: "APPOINTMENT_REMINDER",
  QUOTE_FOLLOW_UP: "QUOTE_FOLLOW_UP",
  REVIEW_REQUEST: "REVIEW_REQUEST",
  MISSED_CALL_CALLBACK: "MISSED_CALL_CALLBACK",
  RE_ENGAGEMENT: "REACTIVATION",
  SALES_OUTREACH: "SALES_OUTREACH",
};

@Injectable()
export class PromptTemplateService {
  constructor(private readonly prisma: PrismaService) {}

  async resolve(input: {
    organizationId: string;
    promptType: PromptType;
    variables: PromptVariables;
  }) {
    const category = PROMPT_TYPE_CATEGORY[input.promptType];
    const direction = directionForPrompt(input.promptType);
    const trigger = input.variables.callReasonType ?? PROMPT_TYPE_TRIGGER[input.promptType] ?? null;
    const language = languageFor(input.variables.language);
    const industry = input.variables.industry?.trim() || null;

    const whereBase = {
      category,
      status: "ACTIVE" as PromptTemplateStatus,
      language,
      ...(direction ? { callDirection: direction } : {}),
    };
    const resolutionCandidates: Prisma.PromptTemplateWhereInput[] = [
      { ...whereBase, organizationId: input.organizationId, trigger: null },
      { ...whereBase, organizationId: null, industry: null, trigger: null },
    ];
    if (trigger) {
      resolutionCandidates.unshift({ ...whereBase, organizationId: input.organizationId, trigger });
      resolutionCandidates.push({ ...whereBase, organizationId: null, industry: null, trigger });
    }
    if (industry) {
      resolutionCandidates.push({ ...whereBase, organizationId: null, industry, trigger: null });
      if (trigger) resolutionCandidates.push({ ...whereBase, organizationId: null, industry, trigger });
    }

    const candidates = await this.prisma.promptTemplate.findMany({
      where: {
        OR: resolutionCandidates,
      },
      include: { blocks: { where: { enabled: true }, orderBy: { sortOrder: "asc" } } },
      orderBy: [{ organizationId: "desc" }, { industry: "desc" }, { trigger: "desc" }, { updatedAt: "desc" }],
      take: 20,
    });

    const selected = candidates.sort((a, b) =>
      scoreTemplate(b, input.organizationId, industry, trigger) -
      scoreTemplate(a, input.organizationId, industry, trigger),
    )[0];

    if (!selected) {
      return {
        id: "emergency-fallback",
        version: 1,
        name: "Emergency fallback",
        rendered: interpolate(
          "You are {{agent_name}}, an AI employee for {{company_name}}. Agent-specific business instructions are the source of truth: {{agent_system_prompt}}. Help the customer naturally, do not fabricate facts, and ask one question at a time.",
          input.variables,
        ),
        blocks: [],
        fallback: true,
      };
    }

    const globalBlocks = await this.prisma.promptBlock.findMany({
      where: {
        templateId: null,
        enabled: true,
        OR: [{ organizationId: input.organizationId }, { organizationId: null, isDefault: true }],
      },
      orderBy: [{ organizationId: "desc" }, { sortOrder: "asc" }],
    });

    return {
      id: selected.id,
      version: selected.version,
      name: selected.name,
      rendered: [
        interpolate(selected.systemPrompt, input.variables),
        ...globalBlocks.map((block) => interpolate(block.content, input.variables)),
        ...selected.blocks.map((block) => interpolate(block.content, input.variables)),
      ].join("\n\n"),
      blocks: [...globalBlocks, ...selected.blocks],
      fallback: false,
    };
  }

  async list(context: TenantContext, query: ListPromptTemplatesDto) {
    const data = await this.prisma.promptTemplate.findMany({
      where: {
        OR: [{ organizationId: context.organizationId }, { organizationId: null, isDefault: true }],
        ...(query.category ? { category: query.category as PromptTemplateCategory } : {}),
        ...(query.callDirection ? { callDirection: query.callDirection as CallDirection } : {}),
      },
      include: {
        blocks: { orderBy: { sortOrder: "asc" } },
        versions: { orderBy: { version: "desc" }, take: 10 },
      },
      orderBy: [{ organizationId: "desc" }, { category: "asc" }, { name: "asc" }],
    });
    return data.map(toResponse);
  }

  async get(context: TenantContext, id: string) {
    const template = await this.prisma.promptTemplate.findFirst({
      where: {
        id,
        OR: [{ organizationId: context.organizationId }, { organizationId: null, isDefault: true }],
      },
      include: {
        blocks: { orderBy: { sortOrder: "asc" } },
        versions: { orderBy: { version: "desc" }, take: 25 },
      },
    });
    if (!template) throw new NotFoundException("Prompt template not found.");
    return toResponse(template);
  }

  async create(context: TenantContext, input: CreatePromptTemplateDto) {
    const status: PromptTemplateStatus = input.publish ? "ACTIVE" : "DRAFT";
    const template = await this.prisma.promptTemplate.create({
      data: {
        organizationId: context.organizationId,
        name: input.name.trim(),
        description: input.description?.trim() || null,
        category: input.category as PromptTemplateCategory,
        industry: input.industry?.trim() || null,
        callDirection: input.callDirection as CallDirection | undefined,
        trigger: input.trigger?.trim() || null,
        language: (input.language ?? "en") as Language,
        status,
        systemPrompt: input.systemPrompt.trim(),
        createdBy: context.userId,
        publishedAt: status === "ACTIVE" ? new Date() : null,
      },
      include: { blocks: true, versions: true },
    });
    await this.snapshot(template.id, context.userId, "Initial version");
    await this.audit(context, "prompt_template.created", template.id, { status });
    return toResponse(template);
  }

  async clone(context: TenantContext, id: string) {
    const source = await this.prisma.promptTemplate.findFirst({
      where: {
        id,
        OR: [{ organizationId: context.organizationId }, { organizationId: null, isDefault: true }],
      },
      include: { blocks: { orderBy: { sortOrder: "asc" } } },
    });
    if (!source) throw new NotFoundException("Prompt template not found.");

    const template = await this.prisma.promptTemplate.create({
      data: {
        organizationId: context.organizationId,
        name: `${source.name} Custom`,
        description: source.description,
        category: source.category,
        industry: source.industry,
        callDirection: source.callDirection,
        trigger: source.trigger,
        language: source.language,
        version: 1,
        status: "DRAFT",
        systemPrompt: source.systemPrompt,
        createdBy: context.userId,
        blocks: {
          create: source.blocks.map((block) => ({
            organizationId: context.organizationId,
            type: block.type,
            name: block.name,
            content: block.content,
            sortOrder: block.sortOrder,
            enabled: block.enabled,
            isDefault: false,
          })),
        },
      },
      include: { blocks: { orderBy: { sortOrder: "asc" } }, versions: true },
    });
    await this.snapshot(template.id, context.userId, `Cloned from ${source.name}`);
    await this.audit(context, "prompt_template.cloned", template.id, { sourceTemplateId: id });
    return toResponse(template);
  }

  async update(context: TenantContext, id: string, input: UpdatePromptTemplateDto) {
    const existing = await this.owned(context, id);
    const nextVersion = existing.version + (input.systemPrompt !== undefined ? 1 : 0);
    const template = await this.prisma.promptTemplate.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
        ...(input.industry !== undefined ? { industry: input.industry?.trim() || null } : {}),
        ...(input.trigger !== undefined ? { trigger: input.trigger?.trim() || null } : {}),
        ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt.trim(), version: nextVersion } : {}),
        ...(input.status !== undefined ? { status: input.status as PromptTemplateStatus } : {}),
        ...(input.status === "ACTIVE" ? { publishedAt: new Date() } : {}),
      },
      include: { blocks: { orderBy: { sortOrder: "asc" } }, versions: { orderBy: { version: "desc" }, take: 10 } },
    });
    if (input.systemPrompt !== undefined) await this.snapshot(id, context.userId, "Prompt updated");
    await this.audit(context, "prompt_template.updated", id, { version: template.version });
    return toResponse(template);
  }

  async publish(context: TenantContext, id: string) {
    await this.owned(context, id);
    const template = await this.prisma.promptTemplate.update({
      where: { id },
      data: { status: "ACTIVE", publishedAt: new Date() },
      include: { blocks: { orderBy: { sortOrder: "asc" } }, versions: { orderBy: { version: "desc" }, take: 10 } },
    });
    await this.audit(context, "prompt_template.published", id, { version: template.version });
    return toResponse(template);
  }

  async rollback(context: TenantContext, id: string, version: number) {
    const existing = await this.owned(context, id);
    const snapshot = await this.prisma.promptTemplateVersion.findFirst({ where: { templateId: id, version } });
    if (!snapshot) throw new NotFoundException("Prompt version not found.");
    const template = await this.prisma.promptTemplate.update({
      where: { id },
      data: { systemPrompt: snapshot.systemPrompt, version: existing.version + 1 },
      include: { blocks: { orderBy: { sortOrder: "asc" } }, versions: { orderBy: { version: "desc" }, take: 10 } },
    });
    await this.snapshot(id, context.userId, `Rollback to version ${version}`);
    await this.audit(context, "prompt_template.rollback", id, { version });
    return toResponse(template);
  }

  async createBlock(context: TenantContext, templateId: string, input: CreatePromptBlockDto) {
    await this.owned(context, templateId);
    const block = await this.prisma.promptBlock.create({
      data: {
        organizationId: context.organizationId,
        templateId,
        type: input.type as PromptBlockType,
        name: input.name.trim(),
        content: input.content.trim(),
        sortOrder: input.sortOrder ?? 500,
        enabled: input.enabled ?? true,
      },
    });
    const template = await this.bumpTemplate(context, templateId, "Prompt block created");
    await this.audit(context, "prompt_block.created", block.id, { templateId, version: template.version });
    return toResponse(template);
  }

  async updateBlock(context: TenantContext, templateId: string, blockId: string, input: UpdatePromptBlockDto) {
    await this.owned(context, templateId);
    const block = await this.prisma.promptBlock.findFirst({
      where: { id: blockId, templateId, organizationId: context.organizationId },
    });
    if (!block) throw new NotFoundException("Prompt block not found.");
    await this.prisma.promptBlock.update({
      where: { id: blockId },
      data: {
        ...(input.type !== undefined ? { type: input.type as PromptBlockType } : {}),
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.content !== undefined ? { content: input.content.trim() } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      },
    });
    const template = await this.bumpTemplate(context, templateId, "Prompt block updated");
    await this.audit(context, "prompt_block.updated", blockId, { templateId, version: template.version });
    return toResponse(template);
  }

  private async owned(context: TenantContext, id: string) {
    const template = await this.prisma.promptTemplate.findFirst({
      where: { id, organizationId: context.organizationId },
      include: { blocks: { orderBy: { sortOrder: "asc" } } },
    });
    if (!template) throw new NotFoundException("Editable prompt template not found.");
    return template;
  }

  private async snapshot(templateId: string, userId: string, changeDescription: string) {
    const template = await this.prisma.promptTemplate.findUnique({
      where: { id: templateId },
      include: { blocks: { orderBy: { sortOrder: "asc" } } },
    });
    if (!template) return;
    await this.prisma.promptTemplateVersion.upsert({
      where: { templateId_version: { templateId, version: template.version } },
      create: {
        templateId,
        version: template.version,
        systemPrompt: template.systemPrompt,
        blocksSnapshot: template.blocks.map(blockToSnapshot),
        changeDescription,
        createdBy: userId,
      },
      update: { systemPrompt: template.systemPrompt, blocksSnapshot: template.blocks.map(blockToSnapshot) },
    });
  }

  private async bumpTemplate(context: TenantContext, templateId: string, changeDescription: string) {
    const current = await this.owned(context, templateId);
    const template = await this.prisma.promptTemplate.update({
      where: { id: templateId },
      data: { version: current.version + 1 },
      include: { blocks: { orderBy: { sortOrder: "asc" } }, versions: { orderBy: { version: "desc" }, take: 10 } },
    });
    await this.snapshot(templateId, context.userId, changeDescription);
    return template;
  }

  private audit(context: TenantContext, action: string, entityId: string, metadata?: Prisma.InputJsonValue) {
    return this.prisma.auditEvent.create({
      data: {
        organizationId: context.organizationId,
        actorUserId: context.userId,
        action,
        entityType: "PromptTemplate",
        entityId,
        metadata,
      },
    });
  }
}

function directionForPrompt(promptType: PromptType): CallDirection | null {
  if (promptType.startsWith("INBOUND")) return "INBOUND";
  if (promptType === "GENERAL_CONVERSATION") return null;
  return "OUTBOUND";
}

function languageFor(language: string): Language {
  return language.toLowerCase().startsWith("hi") ? "hi" : language.toLowerCase().startsWith("fr") ? "fr" : "en";
}

function scoreTemplate(
  template: { organizationId: string | null; industry: string | null; trigger: string | null },
  organizationId: string,
  industry: string | null,
  trigger: string | null,
) {
  return (
    (template.organizationId === organizationId ? 100 : 0) +
    (template.industry && industry && template.industry.toLowerCase() === industry.toLowerCase() ? 20 : 0) +
    (template.trigger && trigger && template.trigger === trigger ? 10 : 0)
  );
}

function interpolate(template: string, vars: PromptVariables) {
  const values: Record<string, string> = {
    company_name: vars.companyName,
    agent_name: vars.agentName,
    agent_system_prompt: vars.agentSystemPrompt || "Follow the business instructions configured for this agent.",
    customer_name: vars.customerName ?? "",
    lead_name: vars.leadName ?? vars.customerName ?? "the right person",
    lead_status: vars.leadStatus ?? "",
    industry: vars.industry ?? "",
    campaign_name: vars.campaignName ?? "",
    appointment_time: vars.appointmentTime ?? "",
    call_reason: vars.callReasonDescription ?? "",
    country: vars.country ?? "",
    timezone: vars.timezone ?? "",
    phone_number: vars.phoneNumber ?? "",
  };
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => values[key] ?? "");
}

function blockToSnapshot(block: {
  id: string;
  type: PromptBlockType;
  name: string;
  content: string;
  sortOrder: number;
  enabled: boolean;
  isDefault: boolean;
}) {
  return {
    id: block.id,
    type: block.type,
    name: block.name,
    content: block.content,
    sortOrder: block.sortOrder,
    enabled: block.enabled,
    isDefault: block.isDefault,
  };
}

function toResponse(template: {
  id: string;
  organizationId: string | null;
  name: string;
  description: string | null;
  category: PromptTemplateCategory;
  industry: string | null;
  callDirection: CallDirection | null;
  trigger: string | null;
  language: Language;
  version: number;
  status: PromptTemplateStatus;
  systemPrompt: string;
  isDefault: boolean;
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  blocks?: Array<{ id: string; type: string; name: string; content: string; sortOrder: number; enabled: boolean; isDefault: boolean }>;
  versions?: Array<{ id: string; version: number; changeDescription: string | null; createdAt: Date }>;
}) {
  return {
    ...template,
    publishedAt: template.publishedAt?.toISOString() ?? null,
    createdAt: template.createdAt.toISOString(),
    updatedAt: template.updatedAt.toISOString(),
    blocks: template.blocks ?? [],
    versions: (template.versions ?? []).map((version) => ({
      ...version,
      createdAt: version.createdAt.toISOString(),
    })),
  };
}
