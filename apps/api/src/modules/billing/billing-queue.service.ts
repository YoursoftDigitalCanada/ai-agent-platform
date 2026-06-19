import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Job, Queue, Worker } from "bullmq";
import { SubscriptionService } from "./subscription.service";

export type BillingJobName = "RetryFailedWebhooks" | "SubscriptionSync" | "InvoiceSync";
export interface BillingJobData {
  eventId: string;
}

@Injectable()
export class BillingQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BillingQueueService.name);
  private queue?: Queue<BillingJobData, void, BillingJobName>;
  private worker?: Worker<BillingJobData, void, BillingJobName>;

  constructor(
    private readonly config: ConfigService,
    private readonly subscriptions: SubscriptionService,
  ) {}

  onModuleInit() {
    const redisUrl = this.config.get<string>("redis.url");
    if (!redisUrl) return;
    const connection = { url: redisUrl, maxRetriesPerRequest: null };
    this.queue = new Queue("stripe-billing", {
      connection,
      defaultJobOptions: {
        attempts: 8,
        backoff: { type: "exponential", delay: 5_000 },
        removeOnComplete: { count: 1_000 },
        removeOnFail: { count: 1_000 },
      },
    });
    this.worker = new Worker(
      "stripe-billing",
      async (job: Job<BillingJobData, void, BillingJobName>) => {
        await this.subscriptions.retryStoredEvent(job.data.eventId);
      },
      { connection, concurrency: 5 },
    );
    this.worker.on("failed", (job, error) => {
      this.logger.warn(`Billing job ${job?.id ?? "unknown"} failed: ${error.message}`);
    });
  }

  async enqueue(name: BillingJobName, eventId: string, delay = 0) {
    if (!this.queue) return;
    await this.queue.add(name, { eventId }, { delay, jobId: `${name}-${eventId}` });
  }

  async depth() {
    if (!this.queue) return { available: false, waiting: 0, delayed: 0, failed: 0 };
    const [waiting, delayed, failed] = await Promise.all([
      this.queue.getWaitingCount(),
      this.queue.getDelayedCount(),
      this.queue.getFailedCount(),
    ]);
    return { available: true, waiting, delayed, failed };
  }

  async onModuleDestroy() {
    await this.worker?.close();
    await this.queue?.close();
  }
}
