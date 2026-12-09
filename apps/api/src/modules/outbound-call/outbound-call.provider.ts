export interface StartOutboundCallInput {
  /** The organisation that places the call: decides which Twilio account is used. */
  organizationId: string;
  to: string;
  from: string;
  /** Put in the voice and status-callback URLs, so the provider's webhooks find exactly this call. */
  correlationId?: string;
}

export interface StartOutboundCallResult {
  providerCallSid: string;
  status: string;
}

export abstract class OutboundCallProvider {
  abstract startCall(input: StartOutboundCallInput): Promise<StartOutboundCallResult>;
  /** Looks for a call the account placed (used once to settle a start whose answer never arrived); oldest first. */
  abstract findCall(input: { organizationId: string; from: string; to: string; since: Date }): Promise<StartOutboundCallResult[]>;
  abstract cancelCall(providerCallSid: string): Promise<void>;
  abstract leaveVoicemailOrHangUp(input: {
    providerCallSid: string;
    mode: "LEAVE_MESSAGE" | "HANG_UP";
    message: string;
  }): Promise<void>;
}
