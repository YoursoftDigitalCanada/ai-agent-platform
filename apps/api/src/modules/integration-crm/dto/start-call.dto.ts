import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsDefined,
  IsEmail,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  registerDecorator,
  ValidateNested,
  type ValidationOptions,
} from "class-validator";
import { isValidTimezone } from "../calling-hours";

export const MAX_TEXT = 2000;
export const MAX_FAQS = 20;
export const MAX_OBJECTIONS = 10;
export const MAX_LIST_ITEMS = 20;

function IsTimezone(options?: ValidationOptions) {
  return (target: object, propertyName: string) =>
    registerDecorator({
      name: "isTimezone",
      target: target.constructor,
      propertyName,
      options: { message: "timezone must be a valid IANA timezone, for example America/Toronto", ...options },
      validator: { validate: (value: unknown) => typeof value === "string" && isValidTimezone(value) },
    });
}

export class CrmLeadDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/\S/, { message: "name must not be blank" })
  @MaxLength(200)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  company?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(320)
  email?: string;

  @IsOptional()
  @IsTimezone()
  timezone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  language?: string;
}

export class CrmFaqDto {
  @IsString()
  @MaxLength(MAX_TEXT)
  question!: string;

  @IsString()
  @MaxLength(MAX_TEXT)
  answer!: string;
}

export class CrmObjectionDto {
  @IsString()
  @MaxLength(MAX_TEXT)
  objection!: string;

  @IsString()
  @MaxLength(MAX_TEXT)
  answer!: string;
}

export class CrmCallContextDto {
  @IsOptional()
  @IsString()
  @MaxLength(MAX_TEXT)
  product?: string;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_TEXT)
  productDetails?: string;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_TEXT)
  pitch?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_LIST_ITEMS)
  @IsString({ each: true })
  @MaxLength(MAX_TEXT, { each: true })
  offers?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_FAQS)
  @ValidateNested({ each: true })
  @Type(() => CrmFaqDto)
  faqs?: CrmFaqDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_OBJECTIONS)
  @ValidateNested({ each: true })
  @Type(() => CrmObjectionDto)
  objections?: CrmObjectionDto[];

  @IsOptional()
  @IsString()
  @MaxLength(MAX_TEXT)
  callToAction?: string;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_TEXT)
  history?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_LIST_ITEMS)
  @IsString({ each: true })
  @MaxLength(MAX_TEXT, { each: true })
  neverSay?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(MAX_TEXT)
  callerName?: string;
}

export class StartCrmCallDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  idempotencyKey!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  externalLeadId!: string;

  @Matches(/^\+[1-9]\d{7,14}$/, { message: "to must be an E.164 phone number, for example +14165550123" })
  to!: string;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => CrmLeadDto)
  lead!: CrmLeadDto;

  @IsUUID()
  agentId!: string;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => CrmCallContextDto)
  context!: CrmCallContextDto;
}

export class AddDoNotCallDto {
  /** One or more E.164 numbers. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @Matches(/^\+[1-9]\d{7,14}$/, { each: true, message: "each number must be E.164, for example +14165550123" })
  numbers?: string[];

  /** Shorthand for a single number. */
  @IsOptional()
  @Matches(/^\+[1-9]\d{7,14}$/, { message: "phone must be E.164, for example +14165550123" })
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
