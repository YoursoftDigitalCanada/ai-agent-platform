import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { TenantModule } from "../tenant/tenant.module";
import { UsageModule } from "../usage/usage.module";
import { CustomerController } from "./customer.controller";
import { CustomerResolverService } from "./customer-resolver.service";

@Module({ imports: [AuthModule, TenantModule, UsageModule], controllers: [CustomerController], providers: [CustomerResolverService], exports: [CustomerResolverService] })
export class CustomerModule {}

