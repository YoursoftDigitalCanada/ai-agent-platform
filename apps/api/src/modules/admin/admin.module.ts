import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { SecurityModule } from "../../security/security.module";
import { AdminAuditService } from "./admin-audit.service";
import { AdminAuthGuard } from "./admin-auth.guard";
import { AdminBootstrapService } from "./admin-bootstrap.service";
import { AdminAuthController, AdminController } from "./admin.controller";
import { AdminService } from "./admin.service";

@Module({
  imports: [JwtModule.register({}), SecurityModule],
  controllers: [AdminAuthController, AdminController],
  providers: [AdminService, AdminAuditService, AdminAuthGuard, AdminBootstrapService],
  exports: [AdminAuditService],
})
export class AdminModule {}
