import { Module } from "@nestjs/common";
import { TwilioModule } from "../twilio/twilio.module";
import { ExotelProvider } from "./providers/exotel.provider";
import { TwilioProvider } from "./providers/twilio.provider";
import { TelephonyHealthService } from "./telephony-health.service";
import { TelephonyProviderFactory } from "./telephony-provider.factory";

@Module({
  imports: [TwilioModule],
  providers: [TwilioProvider, ExotelProvider, TelephonyProviderFactory, TelephonyHealthService],
  exports: [
    TwilioModule,
    TwilioProvider,
    ExotelProvider,
    TelephonyProviderFactory,
    TelephonyHealthService,
  ],
})
export class TelephonyModule {}
