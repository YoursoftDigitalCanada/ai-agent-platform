import type { AutomationTriggerType, Prisma } from "../../../generated/prisma";

export interface AutomationTrigger {
  organizationId: string;
  triggerType: AutomationTriggerType;
  customerProfileId?: string;
  contactId?: string;
  sourceEntityType: "Lead" | "Appointment" | "CommunicationMessage" | "CustomerProfile" | "Quote";
  sourceEntityId: string;
  triggerId?: string;
  followUpReason: string;
  occurredAt?: Date;
  metadata?: Prisma.InputJsonValue;
}

export function automationTriggerId(
  input: Pick<
    AutomationTrigger,
    "triggerType" | "sourceEntityType" | "sourceEntityId" | "triggerId"
  >,
) {
  return (
    input.triggerId ?? `${input.triggerType}:${input.sourceEntityType}:${input.sourceEntityId}`
  );
}

export interface AutomationJobData {
  organizationId: string;
  executionId: string;
}

export type AutomationConditions = {
  leadStatuses?: string[];
  appointmentStatuses?: string[];
  customerStatuses?: string[];
  maxPreviousFollowUps?: number;
  lastContactBeforeMinutes?: number;
  noAppointmentBooked?: boolean;
};
