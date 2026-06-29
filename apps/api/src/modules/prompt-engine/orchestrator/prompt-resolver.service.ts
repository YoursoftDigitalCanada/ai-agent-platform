import { Injectable } from "@nestjs/common";
import type { RealtimeAgentContext } from "../../realtime/realtime.types";
import type { PromptType } from "../prompt-engine.types";

@Injectable()
export class PromptResolver {
  resolve(context: RealtimeAgentContext): PromptType {
    const reason = normalize(context.outboundReasonType);
    const campaignType = normalize(context.campaignType);

    if (context.callDirection === "OUTBOUND") {
      if (reason.includes("APPOINTMENT_REMINDER")) return "APPOINTMENT_REMINDER";
      if (reason.includes("REVIEW_REQUEST")) return "REVIEW_REQUEST";
      if (reason.includes("QUOTE")) return "QUOTE_FOLLOW_UP";
      if (reason.includes("MISSED")) return "MISSED_CALL_CALLBACK";
      if (reason.includes("REACTIVATION") || campaignType.includes("RE_ENGAGEMENT")) {
        return "RE_ENGAGEMENT";
      }
      if (campaignType.includes("SALES_OUTREACH")) return "SALES_OUTREACH";
      if (reason.includes("LEAD") || context.leadId) return "OUTBOUND_LEAD_QUALIFICATION";
      return "SALES_OUTREACH";
    }

    if (context.leadStatus === "BOOKED" || context.upcomingAppointmentAt) {
      return "INBOUND_BOOKING";
    }
    if (context.customerRecognized) return "INBOUND_SUPPORT";
    return "INBOUND_RECEPTIONIST";
  }
}

function normalize(value?: string | null) {
  return (value ?? "").trim().toUpperCase();
}

