import { Injectable } from "@nestjs/common";
import { inboundBookingPrompt } from "./inbound/booking.prompt";
import { inboundReceptionistPrompt } from "./inbound/receptionist.prompt";
import { inboundSupportPrompt } from "./inbound/support.prompt";
import { appointmentReminderPrompt } from "./outbound/appointment-reminder.prompt";
import { customerSatisfactionPrompt } from "./outbound/customer-satisfaction.prompt";
import { outboundLeadQualificationPrompt } from "./outbound/lead-qualification.prompt";
import { missedCallCallbackPrompt } from "./outbound/missed-call-callback.prompt";
import { quoteFollowUpPrompt } from "./outbound/quote-followup.prompt";
import { reengagementPrompt } from "./outbound/reengagement.prompt";
import { reviewRequestPrompt } from "./outbound/review-request.prompt";
import { salesOutreachPrompt } from "./outbound/sales-outreach.prompt";
import type { PromptType, PromptVariables } from "../prompt-engine.types";

@Injectable()
export class PromptTemplateService {
  readonly version = "prompt-engine-v1";

  render(type: PromptType, variables: PromptVariables) {
    switch (type) {
      case "INBOUND_BOOKING":
        return inboundBookingPrompt(variables);
      case "INBOUND_SUPPORT":
        return inboundSupportPrompt(variables);
      case "OUTBOUND_LEAD_QUALIFICATION":
        return outboundLeadQualificationPrompt(variables);
      case "APPOINTMENT_REMINDER":
        return appointmentReminderPrompt(variables);
      case "QUOTE_FOLLOW_UP":
        return quoteFollowUpPrompt(variables);
      case "REVIEW_REQUEST":
        return reviewRequestPrompt(variables);
      case "MISSED_CALL_CALLBACK":
        return missedCallCallbackPrompt(variables);
      case "RE_ENGAGEMENT":
        return reengagementPrompt(variables);
      case "SALES_OUTREACH":
        return salesOutreachPrompt(variables);
      case "CUSTOMER_SATISFACTION":
        return customerSatisfactionPrompt(variables);
      case "GENERAL_CONVERSATION":
      case "INBOUND_RECEPTIONIST":
      default:
        return inboundReceptionistPrompt(variables);
    }
  }
}

