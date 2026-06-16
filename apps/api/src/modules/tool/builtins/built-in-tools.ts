import { Injectable } from "@nestjs/common";
import type { ToolDefinition } from "../tool.types";
import { ToolExecutionRepository } from "../repositories/tool-execution.repository";
import {
  bookAppointmentSchema,
  builtInJsonSchemas,
  createLeadSchema,
  sendEmailSchema,
  sendSmsSchema,
} from "./tool-schemas";
import type { z } from "zod";

type BookAppointmentInput = z.infer<typeof bookAppointmentSchema>;
type SendEmailInput = z.infer<typeof sendEmailSchema>;
type CreateLeadInput = z.infer<typeof createLeadSchema>;
type SendSmsInput = z.infer<typeof sendSmsSchema>;

@Injectable()
export class BuiltInToolsFactory {
  constructor(private readonly repository: ToolExecutionRepository) {}

  tools(): ToolDefinition[] {
    return [
      {
        name: "book_appointment",
        displayName: "Book Appointment",
        description:
          "Capture an appointment request from a customer. This stores the request only; calendar integration is not active yet.",
        schema: bookAppointmentSchema,
        jsonSchema: builtInJsonSchemas.bookAppointment,
        execute: async (input, context) => {
          const request = await this.repository.createAppointmentRequest({
            organizationId: context.organizationId,
            conversationId: context.conversationId,
            callId: context.callId,
            agentId: context.agentId,
            name: input.name,
            phone: input.phone,
            email: input.email,
            preferredDate: input.preferredDate ? new Date(input.preferredDate) : undefined,
            notes: input.notes,
          });
          return {
            success: true,
            message: "Appointment request captured.",
            data: { appointmentRequestId: request.id, status: request.status },
          };
        },
      } satisfies ToolDefinition<BookAppointmentInput>,
      {
        name: "send_email",
        displayName: "Queue Email",
        description:
          "Queue an email for future delivery. This does not send email yet; delivery workers will be added later.",
        schema: sendEmailSchema,
        jsonSchema: builtInJsonSchemas.sendEmail,
        execute: async (input, context) => {
          const queued = await this.repository.createEmailQueue({
            organizationId: context.organizationId,
            conversationId: context.conversationId,
            to: input.to,
            subject: input.subject,
            body: input.body,
          });
          return {
            success: true,
            message: "Email queued.",
            data: { emailQueueId: queued.id, status: queued.status },
          };
        },
      } satisfies ToolDefinition<SendEmailInput>,
      {
        name: "create_lead",
        displayName: "Create Lead",
        description:
          "Create or update a contact, then create a lead linked to the active conversation or call.",
        schema: createLeadSchema,
        jsonSchema: builtInJsonSchemas.createLead,
        execute: async (input, context) => {
          const { contact, lead } = await this.repository.upsertContactAndLead({
            organizationId: context.organizationId,
            conversationId: context.conversationId,
            callId: context.callId,
            agentId: context.agentId,
            name: input.name,
            phone: input.phone,
            email: input.email,
            company: input.company,
            notes: input.notes,
            source: input.source,
          });
          return {
            success: true,
            message: "Lead created.",
            data: { contactId: contact.id, leadId: lead.id, status: lead.status },
          };
        },
      } satisfies ToolDefinition<CreateLeadInput>,
      {
        name: "send_sms",
        displayName: "Queue SMS",
        description:
          "Queue an SMS message for future Twilio delivery. This does not send SMS yet.",
        schema: sendSmsSchema,
        jsonSchema: builtInJsonSchemas.sendSms,
        execute: async (input, context) => {
          const queued = await this.repository.createSmsQueue({
            organizationId: context.organizationId,
            conversationId: context.conversationId,
            phone: input.phone,
            message: input.message,
          });
          return {
            success: true,
            message: "SMS queued.",
            data: { smsQueueId: queued.id, status: queued.status },
          };
        },
      } satisfies ToolDefinition<SendSmsInput>,
    ];
  }
}
