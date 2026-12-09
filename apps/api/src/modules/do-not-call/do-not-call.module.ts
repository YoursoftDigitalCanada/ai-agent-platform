import { Module } from "@nestjs/common";
import { DoNotCallService } from "./do-not-call.service";

@Module({
  providers: [DoNotCallService],
  exports: [DoNotCallService],
})
export class DoNotCallModule {}
