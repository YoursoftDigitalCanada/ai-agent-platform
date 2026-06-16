import { z } from "zod";

const defaultAppUrl =
  process.env.NODE_ENV === "production" ? undefined : "http://localhost:3000";
const defaultApiUrl =
  process.env.NODE_ENV === "production" ? undefined : "http://localhost:4000";

const webEnvSchema = z.object({
  NEXT_PUBLIC_APP_URL: z.string().url(),
  NEXT_PUBLIC_API_URL: z.string().url(),
});

export const webEnv = webEnvSchema.parse({
  NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL ?? defaultAppUrl,
  NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL ?? defaultApiUrl,
});
