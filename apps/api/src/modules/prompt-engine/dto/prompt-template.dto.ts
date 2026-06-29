import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, IsUUID, MaxLength, Min, MinLength } from "class-validator";
import { CallDirection, Language, PromptTemplateCategory, PromptTemplateStatus } from "../../../../generated/prisma";

export class ListPromptTemplatesDto {
  @IsOptional()
  @IsEnum(PromptTemplateCategory)
  category?: PromptTemplateCategory;

  @IsOptional()
  @IsEnum(CallDirection)
  callDirection?: CallDirection;
}

export class CreatePromptTemplateDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsEnum(PromptTemplateCategory)
  category!: PromptTemplateCategory;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  industry?: string;

  @IsOptional()
  @IsEnum(CallDirection)
  callDirection?: CallDirection;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  trigger?: string;

  @IsOptional()
  @IsEnum(Language)
  language?: Language;

  @IsString()
  @MinLength(20)
  systemPrompt!: string;

  @IsOptional()
  @IsBoolean()
  publish?: boolean;
}

export class UpdatePromptTemplateDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsOptional()
  @IsEnum(PromptTemplateCategory)
  category?: PromptTemplateCategory;

  @IsOptional()
  @IsEnum(CallDirection)
  callDirection?: CallDirection | null;

  @IsOptional()
  @IsEnum(Language)
  language?: Language;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  industry?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  trigger?: string | null;

  @IsOptional()
  @IsString()
  @MinLength(20)
  systemPrompt?: string;

  @IsOptional()
  @IsEnum(PromptTemplateStatus)
  status?: PromptTemplateStatus;
}

export class CreatePromptBlockDto {
  @IsEnum({
    GREETING: "GREETING",
    BUSINESS: "BUSINESS",
    SALES_RULES: "SALES_RULES",
    BOOKING_RULES: "BOOKING_RULES",
    MEMORY_RULES: "MEMORY_RULES",
    COMPLIANCE: "COMPLIANCE",
    TONE: "TONE",
    OUTPUT_RULES: "OUTPUT_RULES",
    CUSTOM: "CUSTOM",
  })
  type!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @IsString()
  @MinLength(5)
  content!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class UpdatePromptBlockDto {
  @IsOptional()
  @IsEnum({
    GREETING: "GREETING",
    BUSINESS: "BUSINESS",
    SALES_RULES: "SALES_RULES",
    BOOKING_RULES: "BOOKING_RULES",
    MEMORY_RULES: "MEMORY_RULES",
    COMPLIANCE: "COMPLIANCE",
    TONE: "TONE",
    OUTPUT_RULES: "OUTPUT_RULES",
    CUSTOM: "CUSTOM",
  })
  type?: string;

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MinLength(5)
  content?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class PreviewPromptTemplateDto {
  @IsOptional()
  @IsString()
  @MinLength(20)
  systemPrompt?: string;

  @IsOptional()
  variables?: Record<string, string>;
}

export class PreviewRealtimePromptDto {
  @IsUUID()
  agentId!: string;

  @IsOptional()
  @IsUUID()
  campaignId?: string;

  @IsOptional()
  @IsUUID()
  leadId?: string;

  @IsOptional()
  @IsUUID()
  customerProfileId?: string;

  @IsEnum(CallDirection)
  callDirection!: CallDirection;

  @IsOptional()
  @IsString()
  outboundReasonType?: string;

  @IsOptional()
  @IsString()
  campaignType?: string;
}
