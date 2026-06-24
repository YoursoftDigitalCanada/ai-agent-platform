import { Module } from "@nestjs/common";
import { PerformanceController } from "./performance.controller";
import { LatencyMetricsService } from "./latency-metrics.service";
import { PerformanceAuditService } from "./performance-audit.service";

@Module({
  controllers: [PerformanceController],
  providers: [LatencyMetricsService, PerformanceAuditService],
  exports: [LatencyMetricsService, PerformanceAuditService],
})
export class PerformanceModule {}
