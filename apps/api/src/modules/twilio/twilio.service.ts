import { Injectable, Optional, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  accountProblemMessage,
  classifyTwilioFailure,
  destinationProblemMessage,
  cleanTwilioText,
  TwilioAccountProblemError,
  TwilioCallRejectedError,
  TwilioUnconfirmedError,
  callRejectionCode,
} from "./twilio-account-errors";
import { TwilioCredentialService, type TwilioCredentials } from "./twilio-credential.service";
import type {
  AvailablePhoneNumber,
  AvailablePhoneNumberSearchInput,
  OutboundCallInput,
  OutboundCallResult,
  PurchasedPhoneNumber,
  TelephonyAccount,
  TelephonyPhoneNumber,
  TelephonyProvider,
} from "./twilio.provider";

interface TwilioAccountResponse {
  sid: string;
  friendly_name?: string | null;
  status?: string | null;
}

interface TwilioIncomingPhoneNumbersResponse {
  incoming_phone_numbers?: TwilioIncomingPhoneNumber[];
}

interface TwilioIncomingPhoneNumber {
  sid: string;
  phone_number: string;
  friendly_name?: string | null;
  iso_country?: string | null;
  capabilities?: {
    voice?: boolean;
    sms?: boolean;
    mms?: boolean;
  };
  voice_url?: string | null;
  voice_method?: string | null;
  voice_application_sid?: string | null;
  status_callback?: string | null;
  status_callback_method?: string | null;
  trunk_sid?: string | null;
  sms_url?: string | null;
  date_created?: string | null;
}

interface TwilioIncomingPhoneNumberPage extends TwilioIncomingPhoneNumbersResponse {
  next_page_uri?: string | null;
}

/** A number on an account, with the webhook settings the platform needs to remember and restore. */
export interface TwilioOwnedNumber {
  providerSid: string;
  phoneNumber: string;
  friendlyName: string | null;
  country: string | null;
  capabilities: { voice: boolean; sms: boolean; mms: boolean };
  trunkSid: string | null;
  config: TwilioNumberVoiceConfig;
}

export interface TwilioNumberVoiceConfig {
  voiceUrl: string | null;
  voiceMethod: string | null;
  voiceApplicationSid: string | null;
  statusCallback: string | null;
  statusCallbackMethod: string | null;
}

interface TwilioAvailablePhoneNumbersResponse {
  available_phone_numbers?: TwilioAvailablePhoneNumber[];
}

interface TwilioAvailablePhoneNumber {
  phone_number: string;
  friendly_name?: string | null;
  iso_country?: string | null;
  region?: string | null;
  locality?: string | null;
  postal_code?: string | null;
  capabilities?: {
    voice?: boolean;
    sms?: boolean;
    mms?: boolean;
  };
}

interface TwilioMessageResponse {
  sid: string;
  status?: string;
}

interface TwilioCallResponse {
  sid: string;
  status?: string;
  duration?: string | null;
}

interface TwilioRecordingResponse {
  sid: string;
  call_sid: string;
  status?: string;
  duration?: string | null;
  uri?: string | null;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

class TwilioTimeout extends Error {}

const hasSid = (body: Record<string, unknown>) => typeof body.sid === "string" && body.sid.length > 0;

@Injectable()
export class TwilioService implements TelephonyProvider {
  /** Set only on an instance made by `scoped`: that instance talks to one business's own account. */
  private fixed?: TwilioCredentials;

  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly credentials?: TwilioCredentialService,
  ) {}

  /**
   * A client for exactly these credentials (a business's own account). The instance never reads the platform
   * account, so a request made through it can not leave under the wrong account.
   */
  scoped(credentials: TwilioCredentials): TwilioService {
    const client = new TwilioService(this.config, this.credentials);
    client.fixed = credentials;
    return client;
  }

  isConfigured(): boolean {
    return Boolean(this.accountSid && this.authSecret);
  }

  describe() {
    return {
      provider: "twilio" as const,
      configured: this.isConfigured(),
      accountSid: this.accountSid || null,
    };
  }

  async validateConnection(): Promise<TelephonyAccount> {
    const account = await this.request<TwilioAccountResponse>(
      `/2010-04-01/Accounts/${this.accountSid}.json`,
      { expect: hasSid },
    );
    return {
      accountSid: account.sid,
      friendlyName: account.friendly_name ?? null,
      status: account.status ?? null,
    };
  }

  async listPhoneNumbers(): Promise<TelephonyPhoneNumber[]> {
    const result = await this.request<TwilioIncomingPhoneNumbersResponse>(
      `/2010-04-01/Accounts/${this.accountSid}/IncomingPhoneNumbers.json?PageSize=1000`,
    );
    return (result.incoming_phone_numbers ?? []).map((number) => ({
      providerSid: number.sid,
      phoneNumber: number.phone_number,
      friendlyName: number.friendly_name ?? null,
      country: number.iso_country ?? null,
      capabilities: {
        voice: Boolean(number.capabilities?.voice),
        sms: Boolean(number.capabilities?.sms),
        mms: Boolean(number.capabilities?.mms),
      },
      voiceWebhookUrl: number.voice_url ?? null,
      smsWebhookUrl: number.sms_url ?? null,
    }));
  }

  async searchAvailablePhoneNumbers(
    input: AvailablePhoneNumberSearchInput,
  ): Promise<AvailablePhoneNumber[]> {
    const countryCode = normalizeCountryCode(input.countryCode);
    const typePath = availableNumberTypePath(input.type);
    const query = new URLSearchParams();
    query.set("PageSize", String(Math.min(Math.max(input.limit ?? 20, 1), 50)));
    if (input.areaCode) query.set("AreaCode", input.areaCode);
    if (input.contains) query.set("Contains", input.contains);
    if (input.voice !== undefined) query.set("VoiceEnabled", String(input.voice));
    if (input.sms !== undefined) query.set("SmsEnabled", String(input.sms));

    const result = await this.request<TwilioAvailablePhoneNumbersResponse>(
      `/2010-04-01/Accounts/${this.accountSid}/AvailablePhoneNumbers/${countryCode}/${typePath}.json?${query.toString()}`,
    );

    return (result.available_phone_numbers ?? []).map((number) => ({
      phoneNumber: number.phone_number,
      friendlyName: number.friendly_name ?? null,
      countryCode: number.iso_country ?? countryCode,
      region: number.region ?? null,
      locality: number.locality ?? null,
      postalCode: number.postal_code ?? null,
      capabilities: {
        voice: Boolean(number.capabilities?.voice),
        sms: Boolean(number.capabilities?.sms),
        mms: Boolean(number.capabilities?.mms),
      },
    }));
  }

  async purchasePhoneNumber(
    phoneNumber: string,
    input: { friendlyName?: string; voiceWebhookUrl?: string; smsWebhookUrl?: string },
  ): Promise<PurchasedPhoneNumber> {
    const body = new URLSearchParams();
    body.set("PhoneNumber", phoneNumber);
    if (input.friendlyName) body.set("FriendlyName", input.friendlyName);
    if (input.voiceWebhookUrl) body.set("VoiceUrl", input.voiceWebhookUrl);
    if (input.smsWebhookUrl) body.set("SmsUrl", input.smsWebhookUrl);

    const number = await this.request<TwilioIncomingPhoneNumber>(
      `/2010-04-01/Accounts/${this.accountSid}/IncomingPhoneNumbers.json`,
      { method: "POST", body },
    );

    return toTelephonyPhoneNumber(number);
  }

  async assignNumber(
    phoneNumberSid: string,
    input: { voiceWebhookUrl?: string; smsWebhookUrl?: string },
  ): Promise<void> {
    const body = new URLSearchParams();
    if (input.voiceWebhookUrl) {
      body.set("VoiceUrl", input.voiceWebhookUrl);
    }
    if (input.smsWebhookUrl) {
      body.set("SmsUrl", input.smsWebhookUrl);
    }
    if (body.size === 0) {
      return;
    }
    await this.request(
      `/2010-04-01/Accounts/${this.accountSid}/IncomingPhoneNumbers/${phoneNumberSid}.json`,
      {
        method: "POST",
        body,
      },
    );
  }

  async removeNumber(phoneNumberSid: string): Promise<void> {
    const body = new URLSearchParams();
    body.set("VoiceUrl", "");
    body.set("SmsUrl", "");
    await this.request(
      `/2010-04-01/Accounts/${this.accountSid}/IncomingPhoneNumbers/${phoneNumberSid}.json`,
      {
        method: "POST",
        body,
      },
    );
  }

  async releaseNumber(phoneNumberSid: string): Promise<void> {
    await this.request(
      `/2010-04-01/Accounts/${this.accountSid}/IncomingPhoneNumbers/${phoneNumberSid}.json`,
      { method: "DELETE" },
    );
  }

  async endCallWithMessage(callSid: string, message: string): Promise<void> {
    const body = new URLSearchParams();
    body.set("Twiml", `<Response><Say>${escapeXml(message)}</Say><Hangup/></Response>`);
    await this.request(`/2010-04-01/Accounts/${this.accountSid}/Calls/${callSid}.json`, {
      method: "POST",
      body,
    });
  }

  async sendVerificationSms(input: { to: string; from: string; code: string }) {
    return this.sendSms({
      to: input.to,
      from: input.from,
      body: `Your Zodo phone verification code is ${input.code}. It expires in 10 minutes.`,
    });
  }

  async sendSms(input: { to: string; from: string; body: string; statusCallbackUrl?: string }) {
    const body = new URLSearchParams();
    body.set("To", input.to);
    body.set("From", input.from);
    body.set("Body", input.body);
    if (input.statusCallbackUrl) body.set("StatusCallback", input.statusCallbackUrl);
    const result = await this.request<TwilioMessageResponse>(
      `/2010-04-01/Accounts/${this.accountSid}/Messages.json`,
      { method: "POST", body, expect: hasSid },
    );
    return { providerMessageId: result.sid, status: result.status ?? "queued" };
  }

  async sendVerificationCall(input: { to: string; from: string; code: string }) {
    const digits = input.code.split("").join(", ");
    const body = new URLSearchParams();
    body.set("To", input.to);
    body.set("From", input.from);
    body.set(
      "Twiml",
      `<Response><Say>Your Zodo verification code is ${escapeXml(digits)}. I repeat, ${escapeXml(digits)}.</Say></Response>`,
    );
    const result = await this.request<TwilioCallResponse>(
      `/2010-04-01/Accounts/${this.accountSid}/Calls.json`,
      { method: "POST", body, expect: hasSid },
    );
    return { providerCallId: result.sid, status: result.status ?? "queued" };
  }

  async startOutboundCall(input: OutboundCallInput): Promise<OutboundCallResult> {
    const body = new URLSearchParams();
    body.set("To", input.to);
    body.set("From", input.from);
    body.set("Url", input.voiceUrl);
    body.set("Method", "POST");
    body.set("StatusCallback", input.statusCallbackUrl);
    body.set("StatusCallbackMethod", "POST");
    body.set("StatusCallbackEvent", "initiated ringing answered completed");
    if (this.config.get<string>("TWILIO_ENABLE_SYNC_AMD") === "true") {
      body.set("MachineDetection", "Enable");
      body.set("MachineDetectionTimeout", this.config.get<string>("TWILIO_MACHINE_DETECTION_TIMEOUT") ?? "3");
    }
    const result = await this.request<TwilioCallResponse>(
      `/2010-04-01/Accounts/${this.accountSid}/Calls.json`,
      { method: "POST", body, expect: hasSid },
    );
    return { providerCallSid: result.sid, status: result.status ?? "queued" };
  }

  /**
   * The outbound calls this account placed from `from` to `to` since `since`, oldest first. Used once to settle a call
   * start whose answer never arrived. Exact numbers only; anything unexpected throws (the caller then waits and retries).
   */
  async findRecentCall(input: { from: string; to: string; since: Date }): Promise<Array<{ providerCallSid: string; status: string }>> {
    const query = new URLSearchParams();
    query.set("From", input.from);
    query.set("To", input.to);
    query.set("StartTime>", input.since.toISOString().slice(0, 10));
    query.set("PageSize", "20");
    const result = await this.request<{ calls?: Array<Record<string, unknown>> }>(
      `/2010-04-01/Accounts/${this.accountSid}/Calls.json?${query.toString()}`,
      { expect: (answer) => Array.isArray(answer.calls) },
    );
    const earliest = input.since.getTime() - 2 * 60_000;
    const created = (call: Record<string, unknown>) => Date.parse(String(call.date_created ?? ""));
    return (result.calls ?? [])
      .filter((call) => call.from === input.from && call.to === input.to && typeof call.sid === "string")
      .filter((call) => String(call.direction ?? "outbound-api").startsWith("outbound"))
      .filter((call) => Number.isNaN(created(call)) || created(call) >= earliest)
      .sort((a, b) => (created(a) || 0) - (created(b) || 0))
      .map((call) => ({ providerCallSid: String(call.sid), status: String(call.status ?? "queued") }));
  }

  async cancelOutboundCall(callSid: string): Promise<void> {
    const path = `/2010-04-01/Accounts/${this.accountSid}/Calls/${encodeURIComponent(callSid)}.json`;
    const cancel = new URLSearchParams();
    cancel.set("Status", "canceled");
    try {
      await this.request<TwilioCallResponse>(path, { method: "POST", body: cancel });
    } catch {
      const complete = new URLSearchParams();
      complete.set("Status", "completed");
      await this.request<TwilioCallResponse>(path, { method: "POST", body: complete });
    }
  }

  async completeCall(callSid: string): Promise<void> {
    const body = new URLSearchParams();
    body.set("Status", "completed");
    await this.request<TwilioCallResponse>(
      `/2010-04-01/Accounts/${this.accountSid}/Calls/${encodeURIComponent(callSid)}.json`,
      { method: "POST", body },
    );
  }

  async getCall(callSid: string) {
    const call = await this.request<TwilioCallResponse>(
      `/2010-04-01/Accounts/${this.accountSid}/Calls/${encodeURIComponent(callSid)}.json`,
    );
    return {
      providerCallSid: call.sid,
      status: call.status ?? "unknown",
      durationSeconds: numberOrNull(call.duration),
    };
  }

  async getRecording(recordingSid: string) {
    const recording = await this.request<TwilioRecordingResponse>(
      `/2010-04-01/Accounts/${this.accountSid}/Recordings/${encodeURIComponent(recordingSid)}.json`,
    );
    return {
      providerRecordingSid: recording.sid,
      callSid: recording.call_sid,
      status: recording.status ?? "unknown",
      durationSeconds: numberOrNull(recording.duration),
      mediaUrl: recording.uri
        ? `https://api.twilio.com${recording.uri.replace(/\.json$/, ".mp3")}`
        : null,
    };
  }

  /** The account itself (status "active", "suspended" or "closed"). */
  async fetchAccount(): Promise<TelephonyAccount> {
    return this.validateConnection();
  }

  /**
   * The incoming number with exactly this E.164 value on this account, or null when the account has none.
   * Twilio treats the filter as a pattern, so the result is compared exactly here. Follows pagination within the
   * account's own number list only; anything unexpected throws and the caller refuses (fail closed).
   */
  async findIncomingNumber(e164: string): Promise<TwilioOwnedNumber | null> {
    const listPath = `/2010-04-01/Accounts/${this.accountSid}/IncomingPhoneNumbers.json`;
    const query = new URLSearchParams();
    query.set("PhoneNumber", e164);
    query.set("PageSize", "50");
    let next: string | null = `${listPath}?${query.toString()}`;
    for (let page = 0; page < 20 && next; page += 1) {
      const result: TwilioIncomingPhoneNumberPage = await this.request<TwilioIncomingPhoneNumberPage>(next, {
        expect: (answer) => Array.isArray(answer.incoming_phone_numbers),
      });
      for (const number of result.incoming_phone_numbers ?? []) {
        if (number.phone_number === e164) return toOwnedNumber(number);
      }
      const uri: string | null = result.next_page_uri ?? null;
      if (uri && !uri.startsWith(`${listPath}?`)) throw new ServiceUnavailableException("Twilio returned an unexpected page address.");
      next = uri;
    }
    if (next) throw new ServiceUnavailableException("Twilio has too many numbers to check.");
    return null;
  }

  /** Points the number's voice and status webhooks at the given addresses. Touches nothing else on the number. */
  async setNumberVoiceConfig(
    phoneNumberSid: string,
    config: { voiceUrl: string; statusCallback: string },
  ): Promise<void> {
    const body = new URLSearchParams();
    body.set("VoiceUrl", config.voiceUrl);
    body.set("VoiceMethod", "POST");
    body.set("StatusCallback", config.statusCallback);
    body.set("StatusCallbackMethod", "POST");
    await this.request(
      `/2010-04-01/Accounts/${this.accountSid}/IncomingPhoneNumbers/${encodeURIComponent(phoneNumberSid)}.json`,
      { method: "POST", body, expect: hasSid },
    );
  }

  /** Puts back the webhook settings the number had before the platform took it over. */
  async restoreNumberVoiceConfig(phoneNumberSid: string, previous: TwilioNumberVoiceConfig): Promise<void> {
    const body = new URLSearchParams();
    body.set("VoiceUrl", previous.voiceUrl ?? "");
    if (previous.voiceMethod) body.set("VoiceMethod", previous.voiceMethod);
    body.set("StatusCallback", previous.statusCallback ?? "");
    if (previous.statusCallbackMethod) body.set("StatusCallbackMethod", previous.statusCallbackMethod);
    if (previous.voiceApplicationSid) body.set("VoiceApplicationSid", previous.voiceApplicationSid);
    await this.request(
      `/2010-04-01/Accounts/${this.accountSid}/IncomingPhoneNumbers/${encodeURIComponent(phoneNumberSid)}.json`,
      { method: "POST", body, expect: hasSid },
    );
  }

  async lookupPhoneNumber(phoneNumber: string): Promise<TelephonyPhoneNumber | null> {
    const numbers = await this.listPhoneNumbers();
    return numbers.find((number) => number.phoneNumber === phoneNumber) ?? null;
  }

  private requestTimeoutMs(): number {
    const configured = Number(this.config.get<number | string>("twilio.requestTimeoutMs"));
    return Number.isFinite(configured) && configured >= 1000 ? configured : DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private async request<T = unknown>(
    path: string,
    options: { method?: string; body?: URLSearchParams; expect?: (body: Record<string, unknown>) => boolean } = {},
  ): Promise<T> {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException("Twilio credentials are not configured.");
    }

    // One deadline for the whole exchange (connect, headers and body), so a silent Twilio can never hold a caller or a lock.
    const controller = new AbortController();
    const timeoutMs = this.requestTimeoutMs();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new TwilioTimeout());
      }, timeoutMs);
    });
    deadline.catch(() => undefined);
    try {
      return await Promise.race([this.exchange<T>(path, options, controller.signal), deadline]);
    } catch (error) {
      if (error instanceof TwilioTimeout) {
        throw new TwilioUnconfirmedError("Twilio did not answer in time. Try again shortly.");
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async exchange<T>(
    path: string,
    options: { method?: string; body?: URLSearchParams; expect?: (body: Record<string, unknown>) => boolean },
    signal: AbortSignal,
  ): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`https://api.twilio.com${path}`, {
        method: options.method ?? "GET",
        signal,
        headers: {
          Authorization: `Basic ${Buffer.from(`${this.authUsername}:${this.authSecret}`).toString(
            "base64",
          )}`,
          ...(options.body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        body: options.body,
      });
    } catch (error) {
      if (signal.aborted) throw new TwilioTimeout();
      // The platform account keeps its exact old behaviour; a business account never shows a network error text.
      if (!this.fixed) throw error;
      throw new TwilioUnconfirmedError("Twilio could not be reached. Try again shortly.");
    }

    if (!response.ok) {
      const failure = await readTwilioFailure(response);
      if (this.fixed) throw await this.failureForOwnAccount(response.status, failure);
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        // The platform account keeps its exact message; the 400 only gains a stable code.
        throw new TwilioCallRejectedError(
          callRejectionCode(classifyTwilioFailure(response.status, failure.code, failure.raw), failure.code),
          failure.message,
          failure.code,
        );
      }
      throw new ServiceUnavailableException(failure.message);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    if (!this.fixed) return (await response.json()) as T;

    // A business's own account: the answer must have the expected shape before anything is acted on.
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      if (signal.aborted) throw new TwilioTimeout();
      throw new TwilioUnconfirmedError("Twilio gave an unexpected answer. Try again shortly.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new TwilioUnconfirmedError("Twilio gave an unexpected answer. Try again shortly.");
    }
    const record = body as Record<string, unknown>;
    if (typeof record.code === "number" && typeof record.status === "number" && record.status >= 400) {
      // An error object delivered with a success status: treat it as the failure it describes.
      throw await this.failureForOwnAccount(record.status, {
        message: typeof record.message === "string" ? record.message : "",
        code: record.code,
        raw: typeof record.message === "string" ? record.message : "",
      });
    }
    if (options.expect && !options.expect(record)) {
      throw new TwilioUnconfirmedError("Twilio gave an unexpected answer. Try again shortly.");
    }
    return record as T;
  }

  /** A business's own account failed: account-level reasons are their own distinct error and are recorded. */
  private async failureForOwnAccount(status: number, failure: TwilioFailure): Promise<Error> {
    const kind = classifyTwilioFailure(status, failure.code, failure.raw);
    if (kind === "ACCOUNT") {
      const message = accountProblemMessage(status, failure.code, failure.raw);
      const owner = this.fixed;
      if (owner?.organizationId) await this.credentials?.markProblem(owner.organizationId, owner.accountSid, message);
      return new TwilioAccountProblemError(message, failure.code);
    }
    if (kind === "DESTINATION") {
      return new TwilioCallRejectedError("DESTINATION_NOT_ALLOWED", destinationProblemMessage(failure.code), failure.code);
    }
    const message = cleanTwilioText(failure.message);
    if (kind === "UNAVAILABLE") return new ServiceUnavailableException(message);
    const rejection = callRejectionCode(kind, failure.code);
    return new TwilioCallRejectedError(
      rejection,
      rejection === "INVALID_DESTINATION" ? "This phone number is not a valid destination." : message,
      failure.code,
    );
  }

  private get accountSid(): string {
    if (this.fixed) return this.fixed.accountSid;
    return this.config.get<string>("twilio.accountSid") ?? "";
  }

  private get authUsername(): string {
    if (this.fixed) return this.fixed.username;
    return this.config.get<string>("twilio.apiKey") || this.accountSid;
  }

  private get authSecret(): string {
    if (this.fixed) return this.fixed.secret;
    return (
      this.config.get<string>("twilio.apiSecret") ||
      this.config.get<string>("twilio.authToken") ||
      ""
    );
  }
}

interface TwilioFailure {
  /** The message exactly as the platform account has always reported it. */
  message: string;
  code: number | null;
  raw: string | null;
}

async function readTwilioFailure(response: Response): Promise<TwilioFailure> {
  const fallback =
    "Twilio request failed. The selected number or country may require additional Twilio verification, regulatory documents, or account permissions.";
  try {
    const payload = (await response.json()) as {
      message?: unknown;
      code?: unknown;
      more_info?: unknown;
    };
    const raw = typeof payload.message === "string" ? payload.message : null;
    const code =
      typeof payload.code === "string" || typeof payload.code === "number"
        ? String(payload.code)
        : null;
    const numeric = code !== null && Number.isFinite(Number(code)) ? Number(code) : null;
    if (!raw) return { message: fallback, code: numeric, raw: null };
    return {
      message: code ? `Twilio request failed (${code}): ${raw}` : `Twilio request failed: ${raw}`,
      code: numeric,
      raw,
    };
  } catch {
    return { message: fallback, code: null, raw: null };
  }
}

function toOwnedNumber(number: TwilioIncomingPhoneNumber): TwilioOwnedNumber {
  return {
    providerSid: number.sid,
    phoneNumber: number.phone_number,
    friendlyName: number.friendly_name ?? null,
    country: number.iso_country ?? null,
    capabilities: {
      voice: Boolean(number.capabilities?.voice),
      sms: Boolean(number.capabilities?.sms),
      mms: Boolean(number.capabilities?.mms),
    },
    trunkSid: number.trunk_sid || null,
    config: {
      voiceUrl: number.voice_url || null,
      voiceMethod: number.voice_method || null,
      voiceApplicationSid: number.voice_application_sid || null,
      statusCallback: number.status_callback || null,
      statusCallbackMethod: number.status_callback_method || null,
    },
  };
}

function toTelephonyPhoneNumber(number: TwilioIncomingPhoneNumber): PurchasedPhoneNumber {
  return {
    providerSid: number.sid,
    phoneNumber: number.phone_number,
    friendlyName: number.friendly_name ?? null,
    country: number.iso_country ?? null,
    capabilities: {
      voice: Boolean(number.capabilities?.voice),
      sms: Boolean(number.capabilities?.sms),
      mms: Boolean(number.capabilities?.mms),
    },
    voiceWebhookUrl: number.voice_url ?? null,
    smsWebhookUrl: number.sms_url ?? null,
    dateCreated: number.date_created ?? null,
  };
}

function normalizeCountryCode(countryCode: string): string {
  return countryCode.trim().toUpperCase();
}

function availableNumberTypePath(type: AvailablePhoneNumberSearchInput["type"]): string {
  switch (type) {
    case "toll-free":
      return "TollFree";
    case "mobile":
      return "Mobile";
    case "local":
    default:
      return "Local";
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function numberOrNull(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
