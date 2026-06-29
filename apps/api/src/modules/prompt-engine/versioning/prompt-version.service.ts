import { Injectable } from "@nestjs/common";

@Injectable()
export class PromptVersionService {
  current() {
    return "prompt-engine-v1";
  }
}

