export const SMS_PROVIDER = Symbol("SMS_PROVIDER");

export interface SendSmsProviderInput {
  to: string;
  from: string;
  body: string;
  statusCallbackUrl: string;
}

export interface SendSmsProviderResult {
  provider: "TWILIO";
  providerMessageId: string;
  status: string;
}

export interface SMSProvider {
  readonly name: "TWILIO";
  send(input: SendSmsProviderInput): Promise<SendSmsProviderResult>;
}
