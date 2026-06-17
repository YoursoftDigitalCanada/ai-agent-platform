import { IsEnum, IsOptional, IsString, IsUUID, Max, Min } from "class-validator";
import { Transform } from "class-transformer";

export enum LeadStatusDto {
  NEW = "NEW",
  CONTACTED = "CONTACTED",
  QUALIFIED = "QUALIFIED",
  BOOKED = "BOOKED",
  CUSTOMER = "CUSTOMER",
  LOST = "LOST",
  CLOSED = "CLOSED",
}

export enum LeadSourceDto {
  VOICE = "VOICE",
  CHAT = "CHAT",
  WIDGET = "WIDGET",
  MANUAL = "MANUAL",
  IMPORT = "IMPORT",
  AI_AGENT = "AI_AGENT",
}

export class ListLeadsQueryDto {
  @IsOptional()
  @Transform(({ value }) => Number(value))
  @Min(1)
  @Max(100)
  limit?: number = 25;

  @IsOptional()
  @IsUUID()
  cursor?: string;

  @IsOptional()
  @IsEnum(LeadStatusDto)
  status?: LeadStatusDto;

  @IsOptional()
  @IsEnum(LeadSourceDto)
  source?: LeadSourceDto;

  @IsOptional()
  @IsString()
  search?: string;
}
