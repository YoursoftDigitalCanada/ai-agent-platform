import { IsIn } from "class-validator";

export class CreateCheckoutDto {
  @IsIn(["STARTER", "PRO", "AGENCY"])
  plan!: "STARTER" | "PRO" | "AGENCY";
}
