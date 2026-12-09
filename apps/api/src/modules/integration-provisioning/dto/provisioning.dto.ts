import { Transform, Type } from "class-transformer";
import { isCleanableName } from "../names";
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  registerDecorator,
  ValidateNested,
  type ValidationOptions,
} from "class-validator";

const AGENT_LANGUAGES = ["en-US", "hi-IN", "es-ES", "fr-FR", "de-DE", "ar-SA"] as const;
const AGENT_VOICES = ["alloy", "echo", "fable", "onyx", "nova", "shimmer"] as const;

export const EXTERNAL_TENANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export function isIanaTimezone(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 64 || !/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function IsIanaTimezone(options?: ValidationOptions) {
  return (target: object, propertyName: string) =>
    registerDecorator({
      name: "isIanaTimezone",
      target: target.constructor,
      propertyName,
      options: { message: "timezone must be a valid IANA time zone such as America/Toronto", ...options },
      validator: { validate: isIanaTimezone },
    });
}

/** Names end up in a prompt and in screens: no NUL, and something must remain once flattened to one safe line. */
export const isSafeName = (value: unknown) => isCleanableName(value, 120);

function IsSafeName(options?: ValidationOptions) {
  return (target: object, propertyName: string) =>
    registerDecorator({
      name: "isSafeName",
      target: target.constructor,
      propertyName,
      options: { message: `${propertyName} must contain letters or digits and no control characters`, ...options },
      validator: { validate: isSafeName },
    });
}

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

export class ProvisionAgentDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @IsSafeName()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsIn(AGENT_VOICES)
  voice?: string;

  @IsOptional()
  @IsIn(AGENT_LANGUAGES)
  language?: string;

  /** The business name the agent says when it introduces itself. */
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @IsSafeName()
  @MaxLength(120)
  greetingBusinessName!: string;
}

export class ProvisionTenantDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @IsSafeName()
  @MaxLength(120)
  businessName!: string;

  @IsIanaTimezone()
  timezone!: string;

  @IsOptional()
  @IsIn(["CA", "IN"])
  country?: "CA" | "IN";

  /** `en`, `fr` or `hi`, optionally with a region (`en-CA`). */
  @IsOptional()
  @Matches(/^(en|fr|hi)([-_][A-Za-z]{2})?$/, { message: "language must be en, fr or hi (optionally with a region, for example en-CA)" })
  language?: string;

  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  webhookUrl!: string;

  /** Accepted for compatibility and ignored: it is personal data the platform has no use for, so it is not stored. */
  @IsOptional()
  @Transform(trim)
  @IsEmail()
  @MaxLength(254)
  ownerEmail?: string;

  @IsObject()
  @ValidateNested()
  @Type(() => ProvisionAgentDto)
  agent!: ProvisionAgentDto;

  /** Issue a new API key and webhook secret (the old ones stop working) and return them once. */
  @IsOptional()
  @IsBoolean()
  rotate?: boolean;
}

export class AssignPhoneNumberDto {
  /** Optional: a number from the platform allow-list. Omitted, the first free allow-listed number is used. */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(32)
  phoneNumber?: string;
}

/** The business's own Twilio account and the number it uses for AI calls. */
export class ConnectTwilioDto {
  @Transform(trim)
  @IsString()
  @Matches(/^AC[0-9a-fA-F]{32}$/, { message: "accountSid must be a Twilio Account SID (AC followed by 32 hex characters)" })
  accountSid!: string;

  @Transform(trim)
  @IsString()
  @Matches(/^[A-Za-z0-9]{16,64}$/, { message: "authToken must be 16 to 64 letters or digits" })
  authToken!: string;

  @Transform(trim)
  @IsString()
  @Matches(/^\+[1-9]\d{6,14}$/, { message: "phoneNumber must be in E.164 format, for example +16475550123" })
  phoneNumber!: string;
}

export class TestCallDto {
  @Transform(trim)
  @IsString()
  @Matches(/^\+[1-9]\d{6,14}$/, { message: "to must be in E.164 format, for example +16475550123" })
  to!: string;
}
