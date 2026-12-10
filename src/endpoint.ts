/**
 * Which addresses may carry the agent's Filament token. The token is reusable, so it only travels
 * over HTTPS, or over plain HTTP to this machine (a local cluster). Any other plain-HTTP host needs
 * FILAMENT_ALLOW_INSECURE_HTTP=1, meant for a development cluster on another name.
 */

export const ALLOW_INSECURE_HTTP_ENV = "FILAMENT_ALLOW_INSECURE_HTTP";

/** `localhost`, `*.localhost`, 127.0.0.0/8 and ::1: names that never leave this machine. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "[::1]" || host === "::1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function insecureHttpAllowed(env: NodeJS.ProcessEnv): boolean {
  return env[ALLOW_INSECURE_HTTP_ENV]?.trim() === "1";
}

/** HTTPS anywhere; plain HTTP only to this machine, unless the development opt-in is set. */
export function isSecureEndpoint(url: string | URL, env: NodeJS.ProcessEnv = process.env): boolean {
  let parsed: URL;
  try {
    parsed = typeof url === "string" ? new URL(url) : url;
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol !== "http:") return false;
  return isLoopbackHost(parsed.hostname) || insecureHttpAllowed(env);
}

/** A configured Filament address that would send the token in the clear. */
export class InsecureEndpointError extends Error {
  constructor(readonly url: string) {
    super(
      `${url} is plain HTTP to another machine, which would send the Filament token unencrypted. ` +
        `Use https://, or http:// to localhost; for a development cluster set ${ALLOW_INSECURE_HTTP_ENV}=1.`,
    );
    this.name = "InsecureEndpointError";
  }
}
