import { promises as dns } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { isPrivateHost } from "../integration-client/webhook-url";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/**
 * Resolves a webhook host and refuses it when ANY answer is a private, loopback, link-local or
 * otherwise non-routable address. Returns the checked address that the connection must use.
 */
export async function resolvePublicAddress(hostname: string): Promise<ResolvedAddress> {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (isPrivateHost(host)) throw new Error("PrivateAddress");
  const literal = isIP(host);
  if (literal) return { address: host, family: literal === 6 ? 6 : 4 };
  const answer = (await dns.lookup(host, { all: true, verbatim: true })) as unknown;
  const rows = (Array.isArray(answer) ? answer : [answer]) as Array<{ address: string; family: number }>;
  if (!rows.length) throw new Error("NoAddress");
  for (const row of rows) {
    if (isPrivateHost(row.address)) throw new Error("PrivateAddress");
  }
  return { address: rows[0].address, family: rows[0].family === 6 ? 6 : 4 };
}

/**
 * POSTs through a connection pinned to an address that was already checked, so a second DNS answer
 * cannot send the request somewhere else. The host name is still used for TLS (SNI and certificate check)
 * and for the Host header. Redirects are never followed.
 */
export function postPinned(
  url: URL,
  target: ResolvedAddress,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === "https:";
    const send = secure ? httpsRequest : httpRequest;
    const request = send(
      {
        protocol: url.protocol,
        host: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port || (secure ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: { ...headers, "content-length": Buffer.byteLength(body) },
        servername: secure && !isIP(url.hostname) ? url.hostname : undefined,
        timeout: timeoutMs,
        lookup: (_host, options, callback) => {
          const cb = callback as (error: Error | null, address: unknown, family?: number) => void;
          if ((options as { all?: boolean }).all) cb(null, [{ address: target.address, family: target.family }]);
          else cb(null, target.address, target.family);
        },
      },
      (response) => {
        response.resume();
        response.on("end", () => resolve({ status: response.statusCode ?? 0 }));
        response.on("error", reject);
      },
    );
    // An overall deadline: a receiver that drips bytes forever cannot hold a worker slot.
    const deadline = setTimeout(() => request.destroy(new Error("Timeout")), timeoutMs);
    const clear = () => clearTimeout(deadline);
    request.on("close", clear);
    request.on("timeout", () => request.destroy(new Error("Timeout")));
    request.on("error", reject);
    request.end(body);
  });
}

/**
 * Like `postPinned`, but also reads the answer (at most `maxBytes`; a longer answer is cut and reported). Used for CRM
 * tool calls made during a live call. Same pinned address, no redirects, one overall deadline.
 */
export function postPinnedForBody(
  url: URL,
  target: ResolvedAddress,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ status: number; body: string; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Timeout"));
      return;
    }
    const secure = url.protocol === "https:";
    const send = secure ? httpsRequest : httpRequest;
    const request = send(
      {
        protocol: url.protocol,
        host: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port || (secure ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: { ...headers, "content-length": Buffer.byteLength(body) },
        servername: secure && !isIP(url.hostname) ? url.hostname : undefined,
        timeout: timeoutMs,
        lookup: (_host, options, callback) => {
          const cb = callback as (error: Error | null, address: unknown, family?: number) => void;
          if ((options as { all?: boolean }).all) cb(null, [{ address: target.address, family: target.family }]);
          else cb(null, target.address, target.family);
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        response.on("data", (chunk: Buffer) => {
          if (truncated) return;
          size += chunk.length;
          if (size > maxBytes) {
            truncated = true;
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on("close", () =>
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), truncated }),
        );
        response.on("error", () =>
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), truncated }),
        );
      },
    );
    const deadline = setTimeout(() => request.destroy(new Error("Timeout")), timeoutMs);
    const clear = () => clearTimeout(deadline);
    request.on("close", clear);
    const onAbort = () => request.destroy(new Error("Timeout"));
    signal?.addEventListener("abort", onAbort, { once: true });
    request.on("close", () => signal?.removeEventListener("abort", onAbort));
    request.on("timeout", () => request.destroy(new Error("Timeout")));
    request.on("error", reject);
    request.end(body);
  });
}
