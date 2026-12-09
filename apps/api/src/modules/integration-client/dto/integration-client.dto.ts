import { IsNotEmpty, Matches, IsOptional, IsString, MaxLength, ValidateIf } from "class-validator";

export class CreateIntegrationClientDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/\S/, { message: "name must not be blank" })
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  webhookUrl?: string;
}

export class UpdateIntegrationClientDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @Matches(/\S/, { message: "name must not be blank" })
  @MaxLength(120)
  name?: string;

  /** A string sets the URL; null clears it. */
  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  @MaxLength(2048)
  webhookUrl?: string | null;
}
