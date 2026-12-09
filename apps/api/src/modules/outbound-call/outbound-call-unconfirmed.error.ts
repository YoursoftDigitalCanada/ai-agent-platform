import { ServiceUnavailableException } from "@nestjs/common";

/**
 * The call start got no readable answer from Twilio (timeout, broken connection, unreadable answer): Twilio may still have
 * placed the call. The outbound call is kept (status DIALING, marked unconfirmed) and settles later; it is not failed and
 * must not be retried under a new key. The same idempotency key returns this very call.
 */
export class OutboundCallUnconfirmedError extends ServiceUnavailableException {
  constructor(readonly outboundCallId: string) {
    super({
      code: "CALL_UNCONFIRMED",
      message:
        "The phone provider did not confirm the call start. The call may still be placed. Do not start another call: repeat the request with the same idempotency key to get this call.",
      details: { callId: outboundCallId, status: "DIALING" },
    });
  }
}
