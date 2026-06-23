import { Type } from "class-transformer";
import { IsEnum, IsInt, IsOptional, IsString, Max, Min } from "class-validator";

export enum OutboundCallStatusDto {
  PENDING = "PENDING",
  DIALING = "DIALING",
  RINGING = "RINGING",
  IN_PROGRESS = "IN_PROGRESS",
  COMPLETED = "COMPLETED",
  FAILED = "FAILED",
  BUSY = "BUSY",
  NO_ANSWER = "NO_ANSWER",
  VOICEMAIL = "VOICEMAIL",
  CANCELLED = "CANCELLED",
}

export class ListOutboundCallsDto {
  @IsOptional()
  @IsEnum(OutboundCallStatusDto)
  status?: OutboundCallStatusDto;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsString()
  cursor?: string;
}
