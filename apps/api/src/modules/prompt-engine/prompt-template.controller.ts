import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from "@nestjs/common";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import type { JwtPayload } from "../auth/auth.types";
import { TenantService } from "../tenant/tenant.service";
import {
  CreatePromptBlockDto,
  CreatePromptTemplateDto,
  ListPromptTemplatesDto,
  PreviewPromptTemplateDto,
  PreviewRealtimePromptDto,
  UpdatePromptBlockDto,
  UpdatePromptTemplateDto,
} from "./dto/prompt-template.dto";
import { RealtimePromptPreviewService } from "./preview/realtime-prompt-preview.service";
import { PromptTemplateService } from "./templates/prompt-template.service";

@UseGuards(JwtAuthGuard)
@Controller("prompt-templates")
export class PromptTemplateController {
  constructor(
    private readonly templates: PromptTemplateService,
    private readonly realtimePreview: RealtimePromptPreviewService,
    private readonly tenant: TenantService,
  ) {}

  @Get()
  list(@CurrentUser() user: JwtPayload, @Query() query: ListPromptTemplatesDto) {
    return this.templates.list(this.tenant.fromUser(user), query);
  }

  @Get("variables")
  variables() {
    return this.templates.variables();
  }

  @Post("preview/realtime")
  previewRealtime(@CurrentUser() user: JwtPayload, @Body() body: PreviewRealtimePromptDto) {
    return this.realtimePreview.preview(this.tenant.fromUser(user), body);
  }

  @Get(":id")
  get(@CurrentUser() user: JwtPayload, @Param("id") id: string) {
    return this.templates.get(this.tenant.fromUser(user), id);
  }

  @Post()
  create(@CurrentUser() user: JwtPayload, @Body() body: CreatePromptTemplateDto) {
    return this.templates.create(this.tenant.fromUser(user), body);
  }

  @Patch(":id")
  update(
    @CurrentUser() user: JwtPayload,
    @Param("id") id: string,
    @Body() body: UpdatePromptTemplateDto,
  ) {
    return this.templates.update(this.tenant.fromUser(user), id, body);
  }

  @Delete(":id")
  archive(@CurrentUser() user: JwtPayload, @Param("id") id: string) {
    return this.templates.archive(this.tenant.fromUser(user), id);
  }

  @Post(":id/publish")
  publish(@CurrentUser() user: JwtPayload, @Param("id") id: string) {
    return this.templates.publish(this.tenant.fromUser(user), id);
  }

  @Post(":id/clone")
  clone(@CurrentUser() user: JwtPayload, @Param("id") id: string) {
    return this.templates.clone(this.tenant.fromUser(user), id);
  }

  @Post(":id/rollback/:version")
  rollback(
    @CurrentUser() user: JwtPayload,
    @Param("id") id: string,
    @Param("version") version: string,
  ) {
    return this.templates.rollback(this.tenant.fromUser(user), id, Number(version));
  }

  @Post(":id/preview")
  preview(
    @CurrentUser() user: JwtPayload,
    @Param("id") id: string,
    @Body() body: PreviewPromptTemplateDto,
  ) {
    return this.templates.preview(this.tenant.fromUser(user), id, body);
  }

  @Post(":id/blocks")
  createBlock(
    @CurrentUser() user: JwtPayload,
    @Param("id") id: string,
    @Body() body: CreatePromptBlockDto,
  ) {
    return this.templates.createBlock(this.tenant.fromUser(user), id, body);
  }

  @Patch(":id/blocks/:blockId")
  updateBlock(
    @CurrentUser() user: JwtPayload,
    @Param("id") id: string,
    @Param("blockId") blockId: string,
    @Body() body: UpdatePromptBlockDto,
  ) {
    return this.templates.updateBlock(this.tenant.fromUser(user), id, blockId, body);
  }

  @Delete(":id/blocks/:blockId")
  deleteBlock(
    @CurrentUser() user: JwtPayload,
    @Param("id") id: string,
    @Param("blockId") blockId: string,
  ) {
    return this.templates.deleteBlock(this.tenant.fromUser(user), id, blockId);
  }
}
