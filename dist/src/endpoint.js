const ALLOW_INSECURE_HTTP_ENV = "FILAMENT_ALLOW_INSECURE_HTTP";
function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "[::1]" || host === "::1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}
function insecureHttpAllowed(env) {
  return env[ALLOW_INSECURE_HTTP_ENV]?.trim() === "1";
}
function isSecureEndpoint(url, env = process.env) {
  let parsed;
  try {
    parsed = typeof url === "string" ? new URL(url) : url;
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol !== "http:") return false;
  return isLoopbackHost(parsed.hostname) || insecureHttpAllowed(env);
}
class InsecureEndpointError extends Error {
  constructor(url) {
    super(
      `${url} is plain HTTP to another machine, which would send the Filament token unencrypted. Use https://, or http:// to localhost; for a development cluster set ${ALLOW_INSECURE_HTTP_ENV}=1.`
    );
    this.url = url;
    this.name = "InsecureEndpointError";
  }
}
export {
  ALLOW_INSECURE_HTTP_ENV,
  InsecureEndpointError,
  isLoopbackHost,
  isSecureEndpoint
};
