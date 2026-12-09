import type { OutboundCallStatus } from "../../../generated/prisma";

export interface CrmCallRow {
  id: string;
  externalLeadId: string | null;
  idempotencyKey: string | null;
  status: OutboundCallStatus;
  durationSeconds: number | null;
  startedAt: Date | null;
  endedAt: Date | null;
}

/** Body returned by GET /calls/:id. P6 extends it to match the webhook event body. */
export function presentCrmCall(row: CrmCallRow) {
  return {
    callId: row.id,
    externalLeadId: row.externalLeadId,
    idempotencyKey: row.idempotencyKey,
    status: row.status,
    durationSeconds: row.durationSeconds,
    startedAt: row.startedAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
  };
}
