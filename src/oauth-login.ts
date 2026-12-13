/**
 * Signs an OpenClaw agent in to Filament with MCP OAuth: the device grant (RFC 8628) when the
 * server offers it, else authorization code + PKCE with a loopback callback. The token it returns
 * is the agent's `fmcp_` bearer, the same credential a connect token is. A port of the Hermes
 * plugin's `oauth_login.py`.
 *
 * Filament infers the agent type from `client_name`: the server binds the owner's newest pending
 * OpenClaw reservation to a client whose name matches /openclaw/i, so the name must keep it.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";

import { isSecureEndpoint } from "./endpoint.js";

export const SCOPE = "filament:agent:control";
export const CLIENT_NAME = "OpenClaw (Filament plugin)";
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const HTTP_TIMEOUT_MS = 20_000;

/**
 * Why a device sign-in ended without a token, where it matters to the caller: `transient` (the
 * server was unreachable or failed) is worth another poll.
 */
export type LoginErrorReason = "expired" | "denied" | "transient";

/** A login step failed; the message is fit to show the owner. */
export class LoginError extends Error {
  override name = "LoginError";
  constructor(
    message: string,
    readonly reason?: LoginErrorReason,
  ) {
    super(message);
  }
}

/** Filament supplied a reason for refusing approval of a bound sign-in. */
export class BindingApprovalError extends LoginError {
  constructor(message: string) {
    super(message, "denied");
  }
}

const RECONNECT_ERRORS = new Map([
  ["wrong_owner", "Approve this Reconnect with the Filament account that owns the agent."],
  ["connect_wrong_owner", "Approve this Connect with the Filament account that started it."],
  ["wrong_agent", "Start Reconnect again from the Filament agent you want to reconnect."],
  ["reconnect_expired", "This Reconnect request has ended. Start again from Filament."],
  ["connect_expired", "This Connect request has ended. Copy a new setup message from Filament."],
  ["reconnect_required", "Start device sign-in from the Reconnect link."],
]);

export interface ServerMetadata {
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
  deviceAuthorizationEndpoint?: string;
}

export type Fetch = typeof fetch;

/** Each line is written out before the promise settles: the caller may be a file being tailed. */
export type Out = (line: string) => void | Promise<void>;

interface HttpAnswer {
  status: number;
  doc: unknown;
}

async function request(
  fetchImpl: Fetch,
  url: string,
  opts: {
    form?: Record<string, string>;
    body?: unknown;
    redirect?: RequestInit["redirect"];
    signal?: AbortSignal;
  } = {},
): Promise<HttpAnswer> {
  const headers: Record<string, string> = { Accept: "application/json" };
  let body: string | undefined;
  if (opts.form !== undefined) {
    body = new URLSearchParams(opts.form).toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["Content-Type"] = "application/json";
  }
  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(url, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body,
      redirect: opts.redirect,
      signal: opts.signal
        ? AbortSignal.any([opts.signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)])
        : AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    throw new LoginError(`Could not reach ${url}: ${errorMessage(error)}`, "transient");
  }
  try {
    return { status: response.status, doc: JSON.parse(text || "null") };
  } catch {
    if (response.ok) throw new LoginError(`${url} did not answer with JSON.`);
    return { status: response.status, doc: { error: text.slice(0, 200) } };
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    return cause instanceof Error ? `${error.message} (${cause.message})` : error.message;
  }
  return String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(doc: Record<string, unknown>, key: string): string | undefined {
  const value = doc[key];
  return typeof value === "string" && value ? value : undefined;
}

function bindingApprovalError(doc: Record<string, unknown>): BindingApprovalError | undefined {
  const code = stringField(doc, "reconnect_error");
  const fallback = code && RECONNECT_ERRORS.get(code);
  if (!fallback) return undefined;
  const detail = stringField(doc, "error_description") ?? stringField(doc, "message") ?? fallback;
  return new BindingApprovalError(`Sign-in was refused: ${detail}`);
}

/** Where RFC 8414 / 9728 metadata for `base` may live, most specific first. */
export function wellKnownUrls(base: string, name: string): string[] {
  const url = new URL(base);
  const path = url.pathname.replace(/\/+$/, "");
  const urls = [
    `${url.origin}/.well-known/${name}${path}`,
    `${base.replace(/\/+$/, "")}/.well-known/${name}`,
  ];
  return [...new Set(urls)];
}

async function firstDocument(
  fetchImpl: Fetch,
  urls: string[],
): Promise<Record<string, unknown> | null> {
  for (const url of urls) {
    const { status, doc } = await request(fetchImpl, url);
    if (status === 200 && isRecord(doc)) return doc;
  }
  return null;
}

export async function discover(mcpUrl: string, fetchImpl: Fetch = fetch): Promise<ServerMetadata> {
  const prm = await firstDocument(fetchImpl, wellKnownUrls(mcpUrl, "oauth-protected-resource"));
  const servers = prm?.authorization_servers;
  const issuer = Array.isArray(servers) && typeof servers[0] === "string" ? servers[0] : undefined;
  if (!prm || !issuer) throw new LoginError(`${mcpUrl} does not offer OAuth sign-in.`);
  const meta = await firstDocument(fetchImpl, wellKnownUrls(issuer, "oauth-authorization-server"));
  if (!meta) throw new LoginError(`Could not read the sign-in settings of ${issuer}.`);
  const required = (key: string): string => {
    const value = stringField(meta, key);
    if (!value) throw new LoginError(`Filament's sign-in settings lack ${key}.`);
    return value;
  };
  const endpoints = {
    authorizationEndpoint: required("authorization_endpoint"),
    tokenEndpoint: required("token_endpoint"),
    registrationEndpoint: required("registration_endpoint"),
  };
  const device = stringField(meta, "device_authorization_endpoint");
  // The authorization endpoint ends up in the browser: never take one that is not a web address.
  const secure = new URL(mcpUrl).protocol === "https:";
  return {
    resource: stringField(prm, "resource") ?? mcpUrl,
    authorizationEndpoint: endpointUrl(
      endpoints.authorizationEndpoint,
      "authorization_endpoint",
      secure,
    ),
    tokenEndpoint: endpointUrl(endpoints.tokenEndpoint, "token_endpoint", secure),
    registrationEndpoint: endpointUrl(
      endpoints.registrationEndpoint,
      "registration_endpoint",
      secure,
    ),
    deviceAuthorizationEndpoint:
      device && endpointUrl(device, "device_authorization_endpoint", secure),
  };
}

/**
 * An endpoint from the sign-in settings, as an absolute web address. It must be `https:`; `http:`
 * only when the MCP URL is itself `http:` (a local cluster), so an HTTPS server cannot downgrade,
 * and only to an address that may carry a token (`isSecureEndpoint`).
 */
export function endpointUrl(value: string, key: string, secure: boolean): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new LoginError(`Filament's sign-in settings have an invalid ${key}.`);
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && !secure && isSecureEndpoint(url))
  ) {
    throw new LoginError(`Filament's sign-in settings have a ${key} that is not https.`);
  }
  return url.toString();
}

/** A public client: the device grant with no redirect, or a code grant to `redirectUri`. */
export async function registerClient(
  meta: ServerMetadata,
  redirectUri: string | null,
  fetchImpl: Fetch = fetch,
): Promise<string> {
  const body: Record<string, unknown> = {
    client_name: CLIENT_NAME,
    token_endpoint_auth_method: "none",
    ...(redirectUri === null
      ? { grant_types: [DEVICE_GRANT], redirect_uris: [], response_types: [] }
      : {
          grant_types: ["authorization_code"],
          redirect_uris: [redirectUri],
          response_types: ["code"],
        }),
  };
  const { status, doc } = await request(fetchImpl, meta.registrationEndpoint, {
    body,
  });
  const clientId = isRecord(doc) ? doc.client_id : undefined;
  if (
    (status !== 200 && status !== 201) ||
    (typeof clientId !== "string" && typeof clientId !== "number")
  ) {
    throw new LoginError(`Filament refused to register this agent (${status}).`);
  }
  return String(clientId);
}

/** `url` with `params` added to whatever query it already has. */
export function withQuery(url: string, params: Record<string, string>): string {
  const parsed = new URL(url);
  for (const [key, value] of Object.entries(params)) parsed.searchParams.append(key, value);
  return parsed.toString();
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
}

/** The query of a pasted redirect address (or a bare `code=...` query). */
export function parseRedirect(text: string): Record<string, string> {
  const trimmed = text.trim();
  const query = trimmed.includes("?") ? trimmed.slice(trimmed.indexOf("?") + 1) : trimmed;
  const result: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(query.split("#")[0])) {
    if (!(key in result) && value) result[key] = value;
  }
  return result;
}

function exchange(
  fetchImpl: Fetch,
  server: { tokenEndpoint: string; resource: string },
  form: Record<string, string>,
  signal?: AbortSignal,
): Promise<HttpAnswer> {
  return request(fetchImpl, server.tokenEndpoint, {
    form: { ...form, resource: server.resource },
    signal,
  });
}

function tokenFrom({ status, doc }: HttpAnswer): string {
  if (status === 200 && isRecord(doc)) {
    const token = stringField(doc, "access_token");
    if (token) return token;
  }
  const bindingError = isRecord(doc) ? bindingApprovalError(doc) : undefined;
  if (bindingError) throw bindingError;
  const error = isRecord(doc) ? stringField(doc, "error") : undefined;
  if (error === "access_denied") {
    throw new LoginError("Sign-in was declined (access_denied).", "denied");
  }
  if (error === "expired_token") {
    throw new LoginError(
      "The sign-in link expired (expired_token). Run the login again.",
      "expired",
    );
  }
  const detail = isRecord(doc)
    ? (stringField(doc, "error_description") ?? error ?? JSON.stringify(doc))
    : String(doc);
  throw new LoginError(
    `Filament did not issue a token (${status}): ${detail}`,
    status >= 500 ? "transient" : undefined,
  );
}

export interface DeviceLoginOptions {
  fetch?: Fetch;
  out?: Out;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  connectProof?: string;
  reconnectToken?: string;
}

/** Waits `ms`, or less when `signal` aborts. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** A device code the owner has yet to approve: what anyone who redeems it later needs. */
export interface DeviceAuthorization {
  tokenEndpoint: string;
  resource: string;
  clientId: string;
  deviceCode: string;
  /** Seconds between polls. */
  interval: number;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/** Registers a device client, asks for a code and prints the link and code on lines of their own. */
export async function startDeviceLogin(
  meta: ServerMetadata,
  opts: Omit<DeviceLoginOptions, "sleep"> = {},
): Promise<DeviceAuthorization> {
  const fetchImpl = opts.fetch ?? fetch;
  const out = opts.out ?? consoleOut;
  const now = opts.now ?? Date.now;
  if (!meta.deviceAuthorizationEndpoint) {
    throw new LoginError("Filament does not offer device sign-in.");
  }
  const clientId = await registerClient(meta, null, fetchImpl);
  const { connectProof, reconnectToken } = opts;
  const { status, doc } = await request(fetchImpl, meta.deviceAuthorizationEndpoint, {
    form: {
      client_id: clientId,
      scope: SCOPE,
      resource: meta.resource,
      ...(connectProof ? { connect_proof: connectProof } : {}),
      ...(reconnectToken ? { reconnect_token: reconnectToken } : {}),
    },
    // Keep the credentials on the advertised endpoint even if it returns a redirect.
    redirect: connectProof || reconnectToken ? "error" : undefined,
  });
  const deviceCode = isRecord(doc) ? stringField(doc, "device_code") : undefined;
  const userCode = isRecord(doc) ? stringField(doc, "user_code") : undefined;
  const verificationUri = isRecord(doc) ? stringField(doc, "verification_uri") : undefined;
  if (status !== 200 || !isRecord(doc) || !deviceCode || !userCode || !verificationUri) {
    if (isRecord(doc) && doc.error === "invalid_grant") {
      if (connectProof) {
        throw new LoginError(
          "this Connect request has ended; copy a new setup message from Filament",
        );
      }
      if (reconnectToken) {
        throw new LoginError("this Reconnect request has ended; start again from Filament");
      }
    }
    throw new LoginError(`Filament refused device sign-in (${status}).`);
  }
  const link = stringField(doc, "verification_uri_complete") ?? verificationUri;
  await out("To connect this agent, open this link on any device signed in to Filament:");
  await out(link);
  await out(`Code: ${userCode}`);
  return {
    tokenEndpoint: meta.tokenEndpoint,
    resource: meta.resource,
    clientId,
    deviceCode,
    interval: secondsField(doc.interval, 5),
    expiresAt: now() + secondsField(doc.expires_in, 600) * 1000,
  };
}

export interface PollOptions extends Pick<DeviceLoginOptions, "fetch" | "sleep" | "now"> {
  /** Ends the wait early with an AbortError. */
  signal?: AbortSignal;
  /** Given, an unreachable or failing server is reported here and polled again, not thrown. */
  onTransientError?: (error: LoginError) => void;
}

function abortError(): Error {
  return Object.assign(new Error("The sign-in wait was aborted."), {
    name: "AbortError",
  });
}

/**
 * Redeems an approved device code: polls every `interval` seconds, five more after each
 * `slow_down`, until a token, a refusal, or `expiresAt`.
 */
export async function pollDeviceToken(
  auth: DeviceAuthorization,
  opts: PollOptions = {},
): Promise<string> {
  const fetchImpl = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => abortableSleep(ms, opts.signal));
  const now = opts.now ?? Date.now;
  let intervalMs = auth.interval * 1000;
  while (now() < auth.expiresAt) {
    await sleep(intervalMs);
    if (opts.signal?.aborted) throw abortError();
    let answer: HttpAnswer;
    try {
      answer = await exchange(
        fetchImpl,
        auth,
        {
          grant_type: DEVICE_GRANT,
          device_code: auth.deviceCode,
          client_id: auth.clientId,
        },
        opts.signal,
      );
      const error = isRecord(answer.doc) ? answer.doc.error : undefined;
      if (error === "authorization_pending") continue;
      if (error === "slow_down") {
        intervalMs += 5000;
        continue;
      }
      return tokenFrom(answer);
    } catch (error) {
      if (opts.signal?.aborted) throw abortError();
      if (error instanceof LoginError && error.reason === "transient" && opts.onTransientError) {
        opts.onTransientError(error);
        continue;
      }
      throw error;
    }
  }
  throw new LoginError("The sign-in link expired. Run the login again.", "expired");
}

/** The device grant in the foreground: prints the link and code, then waits for the token. */
export async function deviceLogin(
  meta: ServerMetadata,
  opts: DeviceLoginOptions = {},
): Promise<string> {
  const auth = await startDeviceLogin(meta, opts);
  await (opts.out ?? consoleOut)("Waiting for approval ...");
  return pollDeviceToken(auth, opts);
}

function secondsField(raw: unknown, fallback: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** The loopback redirect for one login: only `/callback` with this state counts, once. */
function startCallbackServer(): Promise<{
  redirectUri: string;
  setState: (state: string) => void;
  result: Promise<Record<string, string>>;
  close: () => void;
}> {
  let state = "";
  let settled = false;
  let deliver: (got: Record<string, string>) => void = () => {};
  const result = new Promise<Record<string, string>>((resolve) => (deliver = resolve));
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "").split("?")[0];
    const got = parseRedirect(req.url ?? "");
    // A browser's stray request for / or /favicon.ico must not end or overwrite the login.
    if (path !== "/callback" || !state || got.state !== state || settled) {
      res.writeHead(404).end();
      return;
    }
    settled = true;
    const ok = "code" in got;
    res.writeHead(ok ? 200 : 400, {
      "Content-Type": "text/html; charset=utf-8",
      Connection: "close",
    });
    res.end(
      ok
        ? "<p>Signed in to Filament. You can close this tab.</p>"
        : "<p>Filament sign-in did not finish. Go back to the terminal.</p>",
    );
    deliver(got);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        redirectUri: `http://127.0.0.1:${port}/callback`,
        setState: (value) => (state = value),
        result,
        close: () => {
          server.close();
          server.closeAllConnections();
        },
      });
    });
  });
}

/**
 * How to open `url` in the default browser, with no shell in between: the URL is one argument,
 * never parsed as a command line. On Windows `cmd /c start` would read `&`, `|` and `^` in the
 * URL (every OAuth query has `&`) as command syntax, so the URL goes to the URL protocol handler.
 * Null for anything that is not an http(s) address.
 */
export function browserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): [string, string[]] | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const href = parsed.toString();
  if (platform === "darwin") return ["open", [href]];
  if (platform === "win32") return ["rundll32", ["url.dll,FileProtocolHandler", href]];
  return ["xdg-open", [href]];
}

function openInBrowser(url: string): void {
  const command = browserCommand(url);
  if (!command) return;
  try {
    const child = spawn(command[0], command[1], {
      stdio: "ignore",
      detached: true,
      shell: false,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // No browser here: the printed link is the way in.
  }
}

/** A redirect address pasted at the terminal, for a browser on another machine. */
function pastedRedirect(input: NodeJS.ReadableStream): {
  result: Promise<Record<string, string>>;
  close: () => void;
} {
  const lines = createInterface({ input });
  const result = new Promise<Record<string, string>>((resolve) => {
    lines.on("line", (line) => {
      const pasted = parseRedirect(line);
      if (
        "code" in pasted ||
        "error" in pasted ||
        RECONNECT_ERRORS.has(pasted.reconnect_error ?? "")
      ) {
        resolve(pasted);
      }
    });
  });
  return { result, close: () => lines.close() };
}

export interface BrowserLoginOptions {
  fetch?: Fetch;
  out?: Out;
  openBrowser?: boolean;
  timeoutMs?: number;
  /** Where a pasted redirect is read from; by default stdin when it is a terminal. */
  pasteInput?: NodeJS.ReadableStream | null;
}

export async function authorizationCodeLogin(
  meta: ServerMetadata,
  opts: BrowserLoginOptions = {},
): Promise<string> {
  const fetchImpl = opts.fetch ?? fetch;
  const out = opts.out ?? consoleOut;
  const pasteInput =
    opts.pasteInput !== undefined ? opts.pasteInput : process.stdin.isTTY ? process.stdin : null;
  const callback = await startCallbackServer();
  const paste = pasteInput ? pastedRedirect(pasteInput) : null;
  let timer: NodeJS.Timeout | undefined;
  let clientId: string;
  let verifier: string;
  let state: string;
  let got: Record<string, string>;
  try {
    clientId = await registerClient(meta, callback.redirectUri, fetchImpl);
    const pkce = pkcePair();
    verifier = pkce.verifier;
    state = randomBytes(16).toString("base64url");
    callback.setState(state);
    const url = withQuery(meta.authorizationEndpoint, {
      response_type: "code",
      client_id: clientId,
      redirect_uri: callback.redirectUri,
      scope: SCOPE,
      state,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      resource: meta.resource,
    });
    await out("Sign in to Filament to connect this agent:");
    await out(url);
    await out(
      "If the browser is on another machine, sign in there, then paste the address it ends up on (it starts with http://127.0.0.1) here.",
    );
    if (opts.openBrowser ?? true) openInBrowser(url);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new LoginError("Sign-in timed out. Run the login again.")),
        opts.timeoutMs ?? 600_000,
      );
    });
    got = await Promise.race([callback.result, timeout, ...(paste ? [paste.result] : [])]);
  } finally {
    clearTimeout(timer);
    callback.close();
    paste?.close();
  }
  const bindingError = bindingApprovalError(got);
  if (bindingError) throw bindingError;
  if (got.error) {
    throw new LoginError(`Sign-in was refused: ${got.error_description ?? got.error}`);
  }
  if (got.state !== state) {
    throw new LoginError("Sign-in answered a different request. Run the login again.");
  }
  if (!got.code)
    throw new LoginError("Sign-in returned no authorization code. Run the login again.");
  return tokenFrom(
    await exchange(fetchImpl, meta, {
      grant_type: "authorization_code",
      code: got.code,
      redirect_uri: callback.redirectUri,
      client_id: clientId,
      code_verifier: verifier,
    }),
  );
}

export type LoginFlow = "auto" | "device" | "browser";

export interface LoginOptions extends DeviceLoginOptions, BrowserLoginOptions {
  flow?: LoginFlow;
}

/**
 * Runs the sign-in and returns the agent's `fmcp_` token. `auto` takes the device grant when the
 * server offers it, otherwise the browser.
 */
export async function login(mcpUrl: string, opts: LoginOptions = {}): Promise<string> {
  const meta = await discover(mcpUrl, opts.fetch ?? fetch);
  const flow = opts.flow ?? "auto";
  if (flow === "device" || (flow === "auto" && meta.deviceAuthorizationEndpoint)) {
    return deviceLogin(meta, opts);
  }
  return authorizationCodeLogin(meta, opts);
}

/** Resolves once the line is handed to the OS, so a tailed output file shows it right away. */
export const consoleOut: Out = (line) =>
  new Promise<void>((resolve) => {
    process.stdout.write(`${line}\n`, () => resolve());
  });
