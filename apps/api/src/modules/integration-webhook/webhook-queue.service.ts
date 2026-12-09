import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Queue, Worker } from "bullmq";

export const INTEGRATION_WEBHOOK_QUEUE = "integration-webhooks";

type Processor = (deliveryId: string) => Promise<void>;

/**
 * BullMQ queue `integration-webhooks`. Without Redis (local or test runs) it falls back to in-process timers.
 * Jobs carry only the delivery id, never the payload.
 */
@Injectable()
export class WebhookQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookQueueService.name);
  private queue?: Queue<{ deliveryId: string }>;
  private worker?: Worker<{ deliveryId: string }>;
  private processor?: Processor;
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(private readonly config: ConfigService) {}

  setProcessor(processor: Processor) {
    this.processor = processor;
  }

  onModuleInit() {
    const redisUrl = this.config.get<string>("redis.url");
    if (!redisUrl) return;
    const connection = { url: redisUrl, maxRetriesPerRequest: null };
    this.queue = new Queue(INTEGRATION_WEBHOOK_QUEUE, {
      connection,
      defaultJobOptions: { removeOnComplete: { count: 1000 }, removeOnFail: { count: 1000 } },
    });
    this.worker = new Worker(
      INTEGRATION_WEBHOOK_QUEUE,
      async (job) => {
        await this.processor?.(job.data.deliveryId);
      },
      { connection, concurrency: 3 },
    );
    this.worker.on("failed", (job, error) => {
      this.logger.warn(`Webhook job ${job?.id ?? "unknown"} failed: ${error.name}`);
    });
  }

  async onModuleDestroy() {
    for (const timer of this.timers) clearTimeout(timer);
    await this.worker?.close();
    await this.queue?.close();
  }

  /** The same delivery attempt is only ever queued once (job id = delivery id + attempt number). */
  async enqueue(deliveryId: string, attempt: number, delayMs: number) {
    if (this.queue) {
      await this.queue.add(
        "deliver",
        { deliveryId },
        { jobId: `${deliveryId}-${attempt}`, delay: Math.max(0, delayMs) },
      );
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      void this.processor?.(deliveryId).catch((error) =>
        this.logger.warn(`Webhook delivery failed: ${error instanceof Error ? error.name : "error"}`),
      );
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.timers.add(timer);
  }
}
