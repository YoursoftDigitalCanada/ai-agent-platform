import { BadRequestException } from "@nestjs/common";
import { isIP } from "node:net";

/**
 * Webhook targets must be https and must not point at the platform's own
 * network. Plain http and loopback hosts are accepted only outside production,
 * so local CRM instances can be used for testing.
 */
export function validateWebhookUrl(value: string, production = process.env.NODE_ENV === "production") {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new BadRequestException("Webhook URL is not a valid URL.");
  }
  if (url.username || url.password) {
    throw new BadRequestException("Webhook URL must not contain credentials.");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && !production)) {
    throw new BadRequestException("Webhook URL must use https.");
  }
  if (production && isPrivateHost(url.hostname)) {
    throw new BadRequestException("Webhook URL must be a public address.");
  }
  return url.toString();
}

function isPrivateHost(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    return true;
  }
  const family = isIP(host);
  if (family === 4) {
    const [a, b] = host.split(".").map(Number);
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (family === 6) {
    return host === "::1" || host === "::" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80") || host.startsWith("::ffff:");
  }
  return false;
}
