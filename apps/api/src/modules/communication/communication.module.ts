import { Module } from "@nestjs/common";
import { CommunicationThreadService } from "./communication-thread.service";
import { CommunicationThreadRepository } from "./repositories/communication-thread.repository";

@Module({
  providers: [CommunicationThreadRepository, CommunicationThreadService],
  exports: [CommunicationThreadService],
})
export class CommunicationModule {}
