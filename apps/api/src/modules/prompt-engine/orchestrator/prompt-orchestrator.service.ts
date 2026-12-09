import { Injectable } from "@nestjs/common";
import type { PromptBuildInput, PromptBuildResult, PromptLayer, PromptVariables } from "../prompt-engine.types";
import { PromptAuditService } from "../audit/prompt-audit.service";
import { PromptCacheService } from "../cache/prompt-cache.service";
import { PromptMemoryInjector } from "../memory/prompt-memory-injector.service";
import { PromptTemplateService } from "../templates/prompt-template.service";
import { PromptVariableService } from "../variables/prompt-variable.service";
import { PromptVersionService } from "../versioning/prompt-version.service";
import { PromptResolver } from "./prompt-resolver.service";
import { buildSalesCallBlock } from "./sales-call-prompt";

@Injectable()
export class PromptOrchestrator {
  constructor(
    private readonly resolver: PromptResolver,
    private readonly templates: PromptTemplateService,
    private readonly variables: PromptVariableService,
    private readonly memory: PromptMemoryInjector,
    private readonly cache: PromptCacheService,
    private readonly audit: PromptAuditService,
    private readonly versions: PromptVersionService,
  ) {}

  async build(input: PromptBuildInput): Promise<PromptBuildResult> {
    const promptType = this.resolver.resolve(input.context);
    const variables = this.variables.build(input.context);
    const selectedPrompt = await this.templates.resolve({
      organizationId: input.context.organizationId,
      promptType,
      variables,
    });
    const version = `${this.versions.current()}:${selectedPrompt.id}:v${selectedPrompt.version}`;
    const cacheKey = this.cache.key([
      input.context.organizationId,
      input.context.agentId,
      input.context.agentUpdatedAt ?? "agent",
      promptType,
      variables.language,
      variables.industry ?? "industry",
      this.variableFingerprint(variables),
      version,
    ]);

    const cacheEnabled = input.cache !== false;
    let cacheHit = false;
    let base = cacheEnabled ? await this.cache.get(cacheKey) : null;
    if (base && cacheEnabled) {
      cacheHit = true;
    } else {
      base = selectedPrompt.rendered;
      if (cacheEnabled) await this.cache.set(cacheKey, base);
    }

    const layers = this.buildLayers(
      input,
      variables,
      base,
      this.memory.inject({
        memoryInstructions: input.memoryInstructions,
        startupKnowledge: input.startupKnowledge,
      }),
    );
    const instructions = layers
      .filter((layer) => layer.enabled && layer.content.trim())
      .map((layer) => layer.content.trim())
      .join("\n\n");

    if (input.audit !== false) {
      void this.audit
        .record({
          organizationId: input.context.organizationId,
          callId: input.context.callId,
          promptType,
          version,
          cacheHit,
        })
        .catch(() => undefined);
    }

    return { promptType, version, instructions, cacheKey, cacheHit, layers };
  }

  private buildLayers(
    input: PromptBuildInput,
    variables: PromptVariables,
    workflowPrompt: string,
    memoryKnowledge: string,
  ): PromptLayer[] {
    const agentRolePrompt = this.shouldAddAgentRoleLayer(workflowPrompt, input.context.systemPrompt)
      ? input.context.systemPrompt
      : "";
    const organizationPrompt = this.buildOrganizationLayer(variables);
    const campaignPrompt = this.buildCampaignLayer(variables);
    const salesCallPrompt = buildSalesCallBlock(input.context.crmSalesCall, input.availableToolNames ?? []);
    const leadCustomerContext = this.buildLeadCustomerLayer(variables);
    const toolInstructions = this.buildToolInstructionLayer(input, variables);
    const finalOutputRules = [
      "Current task: continue this live conversation naturally and accomplish the selected prompt objective.",
      "Output rules: speak only what the customer should hear. Never narrate internal actions.",
    ].join("\n");

    return [
      this.layer("base_platform", "Base Platform Prompt", "", "platform", false),
      this.layer("organization", "Organization Prompt", organizationPrompt, "organization"),
      this.layer("agent_role", "Agent Role Prompt", agentRolePrompt, "agent.systemPrompt"),
      this.layer("workflow", "Workflow Prompt", workflowPrompt, "prompt_template"),
      this.layer("campaign", "Campaign Prompt", campaignPrompt, "campaign"),
      // Only present for calls started through the CRM integration; other calls keep their exact layers.
      ...(salesCallPrompt ? [this.layer("sales_call", "Sales Call", salesCallPrompt, "crm_integration")] : []),
      this.layer("lead_customer_context", "Lead / Customer Context", leadCustomerContext, "crm"),
      this.layer("tool_instructions", "Tool Instructions", toolInstructions, "tool_registry"),
      this.layer("memory_knowledge", "Memory / Knowledge", memoryKnowledge, "memory_injector"),
      this.layer("final_output_rules", "Final Realtime Output Rules", finalOutputRules, "platform"),
    ];
  }

  private layer(
    key: PromptLayer["key"],
    title: string,
    content: string,
    source: string,
    enabled = Boolean(content.trim()),
  ): PromptLayer {
    return { key, title, content, source, enabled };
  }

  private shouldAddAgentRoleLayer(workflowPrompt: string, systemPrompt?: string | null) {
    const agentPrompt = this.normalize(systemPrompt);
    if (!agentPrompt) return false;
    return !this.normalize(workflowPrompt).includes(agentPrompt);
  }

  private buildOrganizationLayer(variables: PromptVariables) {
    return this.formatContextLines([
      ["Company name", variables.companyName],
      ["Industry", variables.industry],
      ["Country", variables.country],
      ["Timezone", variables.timezone],
      ["Business description", variables.businessDescription],
      ["Brand voice", variables.brandVoice],
      ["Value proposition", variables.valueProposition],
      ["Organization prompt instructions", variables.organizationPromptInstructions],
    ]);
  }

  private buildCampaignLayer(variables: PromptVariables) {
    return this.formatContextLines([
      ["Campaign", variables.campaignName],
      ["Campaign type", variables.campaignType],
      ["Description", variables.campaignDescription],
      ["Objective", variables.campaignObjective],
      ["Offer", variables.campaignOffer],
      ["Target audience", variables.campaignTargetAudience],
      ["Qualification questions", this.formatList(variables.campaignQualificationQuestions)],
      ["Objection handling", this.formatRecord(variables.campaignObjectionHandling)],
      ["Call to action", variables.campaignCallToAction],
      ["Campaign instructions", variables.campaignPromptInstructions],
    ]);
  }

  private buildLeadCustomerLayer(variables: PromptVariables) {
    return this.formatContextLines([
      ["Customer name", variables.customerName],
      ["Customer company", variables.customerCompany],
      ["Customer notes", variables.customerNotes],
      ["Lead name", variables.leadName],
      ["Lead company", variables.leadCompany],
      ["Lead phone", variables.leadPhone],
      ["Lead email", variables.leadEmail],
      ["Lead source", variables.leadSource],
      ["Lead status", variables.leadStatus],
      ["Lead notes", variables.leadNotes],
      ["Call reason", variables.callReasonDescription],
      ["Appointment time", variables.appointmentTime],
    ]);
  }

  private buildToolInstructionLayer(input: PromptBuildInput, variables: PromptVariables) {
    const available = new Set(input.availableToolNames ?? []);
    const intentText = [
      variables.campaignObjective,
      variables.campaignPromptInstructions,
      variables.campaignCallToAction,
      variables.callReasonDescription,
      variables.appointmentTime,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    const wantsBooking = /\b(book|booking|appointment|schedule|demo)\b/.test(intentText);
    const isOutboundLeadOrCampaign = input.context.callDirection === "OUTBOUND" && Boolean(input.context.leadId || input.context.campaignName);
    const wantsFollowUp = /\b(follow[- ]?up|callback|call back|reminder)\b/.test(intentText);
    const lines = [
      available.has("book_appointment") || wantsBooking
        ? "Appointment booking: Ask for explicit confirmation before booking. Never claim the appointment is booked unless the booking tool confirms success. After confirmation, summarize the confirmed date, time, timezone, and any confirmation number the tool returns."
        : "",
      available.has("create_lead") && isOutboundLeadOrCampaign
        ? "Lead status updates: Update lead details only from confirmed customer statements. Do not tell the caller about CRM, databases, or internal statuses."
        : "",
      available.has("create_lead") && (isOutboundLeadOrCampaign || variables.customerName || variables.leadName)
        ? "CRM notes: Capture useful customer preferences, objections, next steps, and contact corrections as notes when the conversation makes them clear. Do not expose internal CRM details."
        : "",
      wantsFollowUp
        ? "Follow-up scheduling: If the customer asks for a follow-up, confirm the preferred channel and timing before scheduling or noting it."
        : "",
      available.has("send_sms")
        ? "SMS confirmation: Send SMS confirmations only when the customer agrees or the workflow explicitly requires it. Never claim the message was sent unless the SMS tool confirms success."
        : "",
      available.has("transfer_call")
        ? "Call transfer: Transfer only when the caller asks for a human or the workflow requires escalation. Explain the transfer simply without mentioning internal routing."
        : "",
      available.has("end_call")
        ? "Call completion: When the objective is complete, confirmed actions have finished, and the customer says they need nothing else, use the end-call capability. Never end while waiting for an answer or a tool result. The platform will deliver the final goodbye before disconnecting."
        : "",
      available.size
        ? "General tool rule: Never claim a tool action succeeded unless the tool confirms success. Summarize successful tool outcomes clearly to the caller. Do not expose internal tool names, APIs, CRM, or database details."
        : "",
    ];
    return lines.filter(Boolean).join("\n");
  }

  private formatContextLines(lines: Array<[string, string | null | undefined]>) {
    return lines
      .filter(([, value]) => Boolean(value?.trim()))
      .map(([label, value]) => `${label}: ${value?.trim()}`)
      .join("\n");
  }

  private variableFingerprint(variables: PromptVariables) {
    return [
      variables.customerName,
      variables.customerCompany,
      variables.customerNotes,
      variables.businessDescription,
      variables.brandVoice,
      variables.valueProposition,
      variables.organizationPromptInstructions,
      variables.leadName,
      variables.leadCompany,
      variables.leadPhone,
      variables.leadEmail,
      variables.leadSource,
      variables.leadNotes,
      variables.leadStatus,
      variables.campaignName,
      variables.campaignType,
      variables.campaignDescription,
      variables.campaignPromptInstructions,
      variables.campaignOffer,
      variables.campaignObjective,
      variables.campaignTargetAudience,
      variables.campaignCallToAction,
      this.formatList(variables.campaignQualificationQuestions),
      this.formatRecord(variables.campaignObjectionHandling),
      variables.appointmentTime,
      variables.callReasonDescription,
      variables.country,
      variables.timezone,
      variables.phoneNumber,
    ]
      .map((value) => this.normalize(value))
      .join("|");
  }

  private normalize(value?: string | null) {
    return value?.replace(/\s+/g, " ").trim() ?? "";
  }

  private formatList(values?: string[] | null) {
    return values?.filter((value) => value.trim()).join("; ") ?? "";
  }

  private formatRecord(value?: Record<string, unknown> | null) {
    if (!value) return "";
    return Object.entries(value)
      .filter(([, response]) => response !== undefined && response !== null && String(response).trim())
      .map(([objection, response]) => `${objection}: ${String(response).trim()}`)
      .join("; ");
  }
}
