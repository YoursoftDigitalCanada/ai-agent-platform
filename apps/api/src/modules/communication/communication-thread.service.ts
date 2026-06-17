import { Injectable } from "@nestjs/common";
import type {
  CommunicationChannel,
  CommunicationDirection,
} from "../../../generated/prisma";
import { CommunicationThreadRepository } from "./repositories/communication-thread.repository";

@Injectable()
export class CommunicationThreadService {
  constructor(private readonly threads: CommunicationThreadRepository) {}

  recordMessage(input: {
    organizationId: string;
    contactId: string;
    channel: CommunicationChannel;
    direction: CommunicationDirection;
    messageAt?: Date;
  }) {
    return this.threads.upsertThread({
      ...input,
      incrementUnread: input.direction === "INBOUND",
    });
  }

  markRead(organizationId: string, threadId: string) {
    return this.threads.markRead(organizationId, threadId);
  }
}
