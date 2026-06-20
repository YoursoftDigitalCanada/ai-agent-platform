import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Job, Queue, Worker } from "bullmq";
import { SubscriptionService } from "./subscription.service";
import { BillingRepository } from "./billing.repository";
import { FeatureGateService } from "./feature-gate.service";
import { BILLING_PROVIDER, type BillingProvider } from "./billing.provider";
import { Inject } from "@nestjs/common";
import { Optional } from "@nestjs/common";
import { RealtimeMetricsService } from "../../common/metrics/realtime-metrics.service";

export type BillingJobName =
  | "RetryFailedWebhooks"
  | "SubscriptionSync"
  | "InvoiceSync"
  | "TrialExpirationCheck"
  | "ExpiredSubscriptionCheck"
  | "PauseResumeCheck"
  | "BillingCacheRefresh";
export interface BillingJobData {
  eventId?: string;
}

@Injectable()
export class BillingQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BillingQueueService.name);
  private queue?: Queue<BillingJobData, void, BillingJobName>;
  private worker?: Worker<BillingJobData, void, BillingJobName>;

  constructor(
    private readonly config: ConfigService,
    private readonly subscriptions: SubscriptionService,
    private readonly billing: BillingRepository,
    private readonly gates: FeatureGateService,
    @Inject(BILLING_PROVIDER) private readonly provider: BillingProvider,
    @Optional() private readonly metrics?: RealtimeMetricsService,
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
        if (job.name === "SubscriptionSync" && !job.data.eventId) {
          if (!this.provider.isConfigured()) return;
          await this.subscriptions.reconcileAll();
          return;
        }
        if (["RetryFailedWebhooks", "SubscriptionSync", "InvoiceSync"].includes(job.name)) {
          if (job.data.eventId) await this.subscriptions.retryStoredEvent(job.data.eventId);
          return;
        }
        if (job.name === "TrialExpirationCheck" || job.name === "ExpiredSubscriptionCheck") {
          const expired = await this.billing.expireTrials();
          this.metrics?.increment("billing_trials_expired", expired.length);
          await Promise.all(expired.map((organizationId) => this.gates.invalidate(organizationId)));
          return;
        }
        if (job.name === "PauseResumeCheck") {
          if (!this.provider.isConfigured()) return;
          const due = await this.billing.duePausedSubscriptions();
          for (const subscription of due) {
            await this.provider.resumeSubscription(subscription.providerSubscriptionId);
          }
          return;
        }
        if (job.name === "BillingCacheRefresh") {
          const organizations = await this.billing.organizationsForCacheRefresh();
          await Promise.all(organizations.map(({ id }) => this.gates.invalidate(id)));
        }
      },
      { connection, concurrency: 5 },
    );
    this.worker.on("failed", (job, error) => {
      this.metrics?.increment("billing_job_failures");
      this.logger.warn(`Billing job ${job?.id ?? "unknown"} failed: ${error.message}`);
    });
    void this.registerSchedulers();
  }

  async enqueue(name: BillingJobName, eventId?: string, delay = 0) {
    if (!this.queue) return;
    await this.queue.add(name, { eventId }, { delay, jobId: `${name}-${eventId}` });
  }

  private async registerSchedulers() {
    if (!this.queue) return;
    await Promise.all([
      this.queue.upsertJobScheduler(
        "TrialExpirationCheck",
        { pattern: "0 2 * * *" },
        { name: "TrialExpirationCheck", data: {} },
      ),
      this.queue.upsertJobScheduler(
        "ExpiredSubscriptionCheck",
        { every: 60 * 60 * 1_000 },
        { name: "ExpiredSubscriptionCheck", data: {} },
      ),
      this.queue.upsertJobScheduler(
        "PauseResumeCheck",
        { every: 5 * 60 * 1_000 },
        { name: "PauseResumeCheck", data: {} },
      ),
      this.queue.upsertJobScheduler(
        "SubscriptionSync",
        { every: 60 * 60 * 1_000 },
        { name: "SubscriptionSync", data: {} },
      ),
      this.queue.upsertJobScheduler(
        "BillingCacheRefresh",
        { every: 15 * 60 * 1_000 },
        { name: "BillingCacheRefresh", data: {} },
      ),
    ]).catch((error) => {
      this.logger.warn(
        `Billing schedulers unavailable: ${error instanceof Error ? error.message : "unknown"}`,
      );
    });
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
