import { Injectable } from "@nestjs/common";
import type { OutboundCallStatus } from "../../../generated/prisma";
import { PrismaService } from "../../database/prisma.service";
import { formatWithOffset } from "../call-summary/sales-outcome";

const MAX_SEGMENTS = 3000;

export interface CrmCallBody {
  callId: string;
  externalLeadId: string | null;
  idempotencyKey: string | null;
  status: OutboundCallStatus;
  durationSeconds: number | null;
  salesOutcome: string | null;
  callbackAt: string | null;
  summary: string | null;
  nextAction: string | null;
  sentiment: string | null;
  transcript: Array<{ speaker: "agent" | "lead"; text: string; at: number }>;
  hasRecording: boolean;
}

/** Builds the call body shared by webhook events and GET /calls/:id. */
@Injectable()
export class CrmCallBodyService {
  constructor(private readonly prisma: PrismaService) {}

  async build(organizationId: string, outboundCallId: string): Promise<CrmCallBody | null> {
    const outbound = await this.prisma.outboundCall.findFirst({
      where: { id: outboundCallId, organizationId },
      select: {
        id: true,
        callId: true,
        externalLeadId: true,
        idempotencyKey: true,
        status: true,
        durationSeconds: true,
        metadata: true,
        organization: { select: { timezone: true } },
      },
    });
    if (!outbound) return null;

    const [summary, segments, recording] = outbound.callId
      ? await Promise.all([
          this.prisma.callSummary.findFirst({
            where: { callId: outbound.callId, organizationId },
            select: { summary: true, nextAction: true, sentiment: true, salesOutcome: true, callbackAt: true },
          }),
          this.prisma.callTranscriptSegment.findMany({
            where: {
              transcript: { callId: outbound.callId, organizationId, status: "COMPLETED" },
            },
            orderBy: [{ transcriptId: "asc" }, { sequence: "asc" }],
            take: MAX_SEGMENTS,
            select: { speaker: true, text: true, startMs: true },
          }),
          this.prisma.callRecording.findFirst({
            where: { callId: outbound.callId, organizationId, status: "AVAILABLE" },
            select: { id: true },
          }),
        ])
      : [null, [], null];

    const timezone = leadTimezone(outbound.metadata) ?? outbound.organization.timezone ?? "America/Toronto";
    return {
      callId: outbound.id,
      externalLeadId: outbound.externalLeadId,
      idempotencyKey: outbound.idempotencyKey,
      status: outbound.status,
      durationSeconds: outbound.durationSeconds,
      salesOutcome: summary?.salesOutcome ?? null,
      callbackAt: summary?.callbackAt ? formatWithOffset(summary.callbackAt, timezone) : null,
      summary: summary?.summary ?? null,
      nextAction: summary?.nextAction ?? null,
      sentiment: summary?.sentiment ?? null,
      transcript: segments.flatMap((segment) =>
        segment.speaker === "SYSTEM" || !segment.text.trim()
          ? []
          : [
              {
                speaker: segment.speaker === "ASSISTANT" ? ("agent" as const) : ("lead" as const),
                text: segment.text,
                at: Math.round(segment.startMs / 100) / 10,
              },
            ],
      ),
      hasRecording: Boolean(recording),
    };
  }
}

function leadTimezone(metadata: unknown): string | null {
  const crm = record(record(metadata)?.crm);
  const lead = record(crm?.lead);
  const value = lead?.timezone;
  return typeof value === "string" && value ? value : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
