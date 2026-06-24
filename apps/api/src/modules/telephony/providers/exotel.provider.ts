import { Injectable, NotImplementedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { RealtimeMetricsService } from "../../../common/metrics/realtime-metrics.service";
import type {
  CallResult,
  PhoneNumberResult,
  RecordingResult,
  SmsResult,
  TelephonyHealthResult,
  TelephonyProvider,
  VerificationResult,
} from "./telephony-provider.interface";

@Injectable()
export class ExotelProvider implements TelephonyProvider {
  readonly name = "EXOTEL" as const;

  constructor(
    private readonly config: ConfigService,
    private readonly metrics: RealtimeMetricsService,
  ) {}

  isConfigured() {
    return Boolean(
      this.config.get<string>("exotel.accountSid") && this.config.get<string>("exotel.apiKey"),
    );
  }

  async health(): Promise<TelephonyHealthResult> {
    const startedAt = this.metrics.now();
    return {
      provider: this.name,
      configured: this.isConfigured(),
      healthy: false,
      latencyMs: Math.round(this.metrics.now() - startedAt),
      status: this.isConfigured() ? "CONFIGURED_NOT_ENABLED" : "NOT_CONFIGURED",
      error: "Exotel provider is registered but not implemented yet.",
    };
  }

  listNumbers(): Promise<PhoneNumberResult[]> {
    throw this.notImplemented();
  }

  searchNumbers(): Promise<PhoneNumberResult[]> {
    throw this.notImplemented();
  }

  purchaseNumber(): Promise<PhoneNumberResult> {
    throw this.notImplemented();
  }

  releaseNumber(): Promise<void> {
    throw this.notImplemented();
  }

  disableNumber(): Promise<void> {
    throw this.notImplemented();
  }

  assignNumber(): Promise<void> {
    throw this.notImplemented();
  }

  createInboundCall(): Promise<CallResult> {
    throw this.notImplemented();
  }

  createOutboundCall(): Promise<CallResult> {
    throw this.notImplemented();
  }

  endCall(): Promise<void> {
    throw this.notImplemented();
  }

  getCall(): Promise<CallResult> {
    throw this.notImplemented();
  }

  getRecording(): Promise<RecordingResult> {
    throw this.notImplemented();
  }

  sendSms(): Promise<SmsResult> {
    throw this.notImplemented();
  }

  verifyNumber(): Promise<VerificationResult> {
    throw this.notImplemented();
  }

  createVerification(): Promise<VerificationResult> {
    throw this.notImplemented();
  }

  lookupNumber(): Promise<PhoneNumberResult | null> {
    throw this.notImplemented();
  }

  private notImplemented() {
    return new NotImplementedException("Exotel provider is registered but not implemented yet.");
  }
}
