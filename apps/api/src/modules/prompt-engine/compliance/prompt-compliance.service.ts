import { Injectable } from "@nestjs/common";
import { compliancePrompt } from "../templates/shared/compliance.prompt";

@Injectable()
export class PromptComplianceService {
  readonly version = "compliance-v1";

  instructions() {
    return compliancePrompt();
  }
}

