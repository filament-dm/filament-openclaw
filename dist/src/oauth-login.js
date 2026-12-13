import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { isSecureEndpoint } from "./endpoint.js";
const SCOPE = "filament:agent:control";
const CLIENT_NAME = "OpenClaw (Filament plugin)";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const HTTP_TIMEOUT_MS = 2e4;
class LoginError extends Error {
  constructor(message, reason) {
    super(message);
    this.reason = reason;
  }
  name = "LoginError";
}
class BindingApprovalError extends LoginError {
  constructor(message) {
    super(message, "denied");
  }
}
const RECONNECT_ERRORS = /* @__PURE__ */ new Map([
  ["wrong_owner", "Approve this Reconnect with the Filament account that owns the agent."],
  ["connect_wrong_owner", "Approve this Connect with the Filament account that started it."],
  ["wrong_agent", "Start Reconnect again from the Filament agent you want to reconnect."],
  ["reconnect_expired", "This Reconnect request has ended. Start again from Filament."],
  ["connect_expired", "This Connect request has ended. Copy a new setup message from Filament."],
  ["reconnect_required", "Start device sign-in from the Reconnect link."]
]);
async function request(fetchImpl, url, opts = {}) {
  const headers = { Accept: "application/json" };
  let body;
  if (opts.form !== void 0) {
    body = new URLSearchParams(opts.form).toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  } else if (opts.body !== void 0) {
    body = JSON.stringify(opts.body);
    headers["Content-Type"] = "application/json";
  }
  let response;
  let text;
  try {
    response = await fetchImpl(url, {
      method: body === void 0 ? "GET" : "POST",
      headers,
      body,
      redirect: opts.redirect,
      signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]) : AbortSignal.timeout(HTTP_TIMEOUT_MS)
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
function errorMessage(error) {
  if (error instanceof Error) {
    const cause = error.cause;
    return cause instanceof Error ? `${error.message} (${cause.message})` : error.message;
  }
  return String(error);
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function stringField(doc, key) {
  const value = doc[key];
  return typeof value === "string" && value ? value : void 0;
}
function bindingApprovalError(doc) {
  const code = stringField(doc, "reconnect_error");
  const fallback = code && RECONNECT_ERRORS.get(code);
  if (!fallback) return void 0;
  const detail = stringField(doc, "error_description") ?? stringField(doc, "message") ?? fallback;
  return new BindingApprovalError(`Sign-in was refused: ${detail}`);
}
function wellKnownUrls(base, name) {
  const url = new URL(base);
  const path = url.pathname.replace(/\/+$/, "");
  const urls = [
    `${url.origin}/.well-known/${name}${path}`,
    `${base.replace(/\/+$/, "")}/.well-known/${name}`
  ];
  return [...new Set(urls)];
}
async function firstDocument(fetchImpl, urls) {
  for (const url of urls) {
    const { status, doc } = await request(fetchImpl, url);
    if (status === 200 && isRecord(doc)) return doc;
  }
  return null;
}
async function discover(mcpUrl, fetchImpl = fetch) {
  const prm = await firstDocument(fetchImpl, wellKnownUrls(mcpUrl, "oauth-protected-resource"));
  const servers = prm?.authorization_servers;
  const issuer = Array.isArray(servers) && typeof servers[0] === "string" ? servers[0] : void 0;
  if (!prm || !issuer) throw new LoginError(`${mcpUrl} does not offer OAuth sign-in.`);
  const meta = await firstDocument(fetchImpl, wellKnownUrls(issuer, "oauth-authorization-server"));
  if (!meta) throw new LoginError(`Could not read the sign-in settings of ${issuer}.`);
  const required = (key) => {
    const value = stringField(meta, key);
    if (!value) throw new LoginError(`Filament's sign-in settings lack ${key}.`);
    return value;
  };
  const endpoints = {
    authorizationEndpoint: required("authorization_endpoint"),
    tokenEndpoint: required("token_endpoint"),
    registrationEndpoint: required("registration_endpoint")
  };
  const device = stringField(meta, "device_authorization_endpoint");
  const secure = new URL(mcpUrl).protocol === "https:";
  return {
    resource: stringField(prm, "resource") ?? mcpUrl,
    authorizationEndpoint: endpointUrl(
      endpoints.authorizationEndpoint,
      "authorization_endpoint",
      secure
    ),
    tokenEndpoint: endpointUrl(endpoints.tokenEndpoint, "token_endpoint", secure),
    registrationEndpoint: endpointUrl(
      endpoints.registrationEndpoint,
      "registration_endpoint",
      secure
    ),
    deviceAuthorizationEndpoint: device && endpointUrl(device, "device_authorization_endpoint", secure)
  };
}
function endpointUrl(value, key, secure) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new LoginError(`Filament's sign-in settings have an invalid ${key}.`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && !secure && isSecureEndpoint(url))) {
    throw new LoginError(`Filament's sign-in settings have a ${key} that is not https.`);
  }
  return url.toString();
}
async function registerClient(meta, redirectUri, fetchImpl = fetch) {
  const body = {
    client_name: CLIENT_NAME,
    token_endpoint_auth_method: "none",
    ...redirectUri === null ? { grant_types: [DEVICE_GRANT], redirect_uris: [], response_types: [] } : {
      grant_types: ["authorization_code"],
      redirect_uris: [redirectUri],
      response_types: ["code"]
    }
  };
  const { status, doc } = await request(fetchImpl, meta.registrationEndpoint, {
    body
  });
  const clientId = isRecord(doc) ? doc.client_id : void 0;
  if (status !== 200 && status !== 201 || typeof clientId !== "string" && typeof clientId !== "number") {
    throw new LoginError(`Filament refused to register this agent (${status}).`);
  }
  return String(clientId);
}
function withQuery(url, params) {
  const parsed = new URL(url);
  for (const [key, value] of Object.entries(params)) parsed.searchParams.append(key, value);
  return parsed.toString();
}
function pkcePair() {
  const verifier = randomBytes(48).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url")
  };
}
function parseRedirect(text) {
  const trimmed = text.trim();
  const query = trimmed.includes("?") ? trimmed.slice(trimmed.indexOf("?") + 1) : trimmed;
  const result = {};
  for (const [key, value] of new URLSearchParams(query.split("#")[0])) {
    if (!(key in result) && value) result[key] = value;
  }
  return result;
}
function exchange(fetchImpl, server, form, signal) {
  return request(fetchImpl, server.tokenEndpoint, {
    form: { ...form, resource: server.resource },
    signal
  });
}
function tokenFrom({ status, doc }) {
  if (status === 200 && isRecord(doc)) {
    const token = stringField(doc, "access_token");
    if (token) return token;
  }
  const bindingError = isRecord(doc) ? bindingApprovalError(doc) : void 0;
  if (bindingError) throw bindingError;
  const error = isRecord(doc) ? stringField(doc, "error") : void 0;
  if (error === "access_denied") {
    throw new LoginError("Sign-in was declined (access_denied).", "denied");
  }
  if (error === "expired_token") {
    throw new LoginError(
      "The sign-in link expired (expired_token). Run the login again.",
      "expired"
    );
  }
  const detail = isRecord(doc) ? stringField(doc, "error_description") ?? error ?? JSON.stringify(doc) : String(doc);
  throw new LoginError(
    `Filament did not issue a token (${status}): ${detail}`,
    status >= 500 ? "transient" : void 0
  );
}
function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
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
async function startDeviceLogin(meta, opts = {}) {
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
      ...connectProof ? { connect_proof: connectProof } : {},
      ...reconnectToken ? { reconnect_token: reconnectToken } : {}
    },
    // Keep the credentials on the advertised endpoint even if it returns a redirect.
    redirect: connectProof || reconnectToken ? "error" : void 0
  });
  const deviceCode = isRecord(doc) ? stringField(doc, "device_code") : void 0;
  const userCode = isRecord(doc) ? stringField(doc, "user_code") : void 0;
  const verificationUri = isRecord(doc) ? stringField(doc, "verification_uri") : void 0;
  if (status !== 200 || !isRecord(doc) || !deviceCode || !userCode || !verificationUri) {
    if (isRecord(doc) && doc.error === "invalid_grant") {
      if (connectProof) {
        throw new LoginError(
          "this Connect request has ended; copy a new setup message from Filament"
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
    expiresAt: now() + secondsField(doc.expires_in, 600) * 1e3
  };
}
function abortError() {
  return Object.assign(new Error("The sign-in wait was aborted."), {
    name: "AbortError"
  });
}
async function pollDeviceToken(auth, opts = {}) {
  const fetchImpl = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms) => abortableSleep(ms, opts.signal));
  const now = opts.now ?? Date.now;
  let intervalMs = auth.interval * 1e3;
  while (now() < auth.expiresAt) {
    await sleep(intervalMs);
    if (opts.signal?.aborted) throw abortError();
    let answer;
    try {
      answer = await exchange(
        fetchImpl,
        auth,
        {
          grant_type: DEVICE_GRANT,
          device_code: auth.deviceCode,
          client_id: auth.clientId
        },
        opts.signal
      );
      const error = isRecord(answer.doc) ? answer.doc.error : void 0;
      if (error === "authorization_pending") continue;
      if (error === "slow_down") {
        intervalMs += 5e3;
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
async function deviceLogin(meta, opts = {}) {
  const auth = await startDeviceLogin(meta, opts);
  await (opts.out ?? consoleOut)("Waiting for approval ...");
  return pollDeviceToken(auth, opts);
}
function secondsField(raw, fallback) {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
function startCallbackServer() {
  let state = "";
  let settled = false;
  let deliver = () => {
  };
  const result = new Promise((resolve) => deliver = resolve);
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    const got = parseRedirect(req.url ?? "");
    if (path !== "/callback" || !state || got.state !== state || settled) {
      res.writeHead(404).end();
      return;
    }
    settled = true;
    const ok = "code" in got;
    res.writeHead(ok ? 200 : 400, {
      "Content-Type": "text/html; charset=utf-8",
      Connection: "close"
    });
    res.end(
      ok ? "<p>Signed in to Filament. You can close this tab.</p>" : "<p>Filament sign-in did not finish. Go back to the terminal.</p>"
    );
    deliver(got);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        redirectUri: `http://127.0.0.1:${port}/callback`,
        setState: (value) => state = value,
        result,
        close: () => {
          server.close();
          server.closeAllConnections();
        }
      });
    });
  });
}
function browserCommand(url, platform = process.platform) {
  let parsed;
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
function openInBrowser(url) {
  const command = browserCommand(url);
  if (!command) return;
  try {
    const child = spawn(command[0], command[1], {
      stdio: "ignore",
      detached: true,
      shell: false
    });
    child.on("error", () => {
    });
    child.unref();
  } catch {
  }
}
function pastedRedirect(input) {
  const lines = createInterface({ input });
  const result = new Promise((resolve) => {
    lines.on("line", (line) => {
      const pasted = parseRedirect(line);
      if ("code" in pasted || "error" in pasted || RECONNECT_ERRORS.has(pasted.reconnect_error ?? "")) {
        resolve(pasted);
      }
    });
  });
  return { result, close: () => lines.close() };
}
async function authorizationCodeLogin(meta, opts = {}) {
  const fetchImpl = opts.fetch ?? fetch;
  const out = opts.out ?? consoleOut;
  const pasteInput = opts.pasteInput !== void 0 ? opts.pasteInput : process.stdin.isTTY ? process.stdin : null;
  const callback = await startCallbackServer();
  const paste = pasteInput ? pastedRedirect(pasteInput) : null;
  let timer;
  let clientId;
  let verifier;
  let state;
  let got;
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
      resource: meta.resource
    });
    await out("Sign in to Filament to connect this agent:");
    await out(url);
    await out(
      "If the browser is on another machine, sign in there, then paste the address it ends up on (it starts with http://127.0.0.1) here."
    );
    if (opts.openBrowser ?? true) openInBrowser(url);
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new LoginError("Sign-in timed out. Run the login again.")),
        opts.timeoutMs ?? 6e5
      );
    });
    got = await Promise.race([callback.result, timeout, ...paste ? [paste.result] : []]);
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
      code_verifier: verifier
    })
  );
}
async function login(mcpUrl, opts = {}) {
  const meta = await discover(mcpUrl, opts.fetch ?? fetch);
  const flow = opts.flow ?? "auto";
  if (flow === "device" || flow === "auto" && meta.deviceAuthorizationEndpoint) {
    return deviceLogin(meta, opts);
  }
  return authorizationCodeLogin(meta, opts);
}
const consoleOut = (line) => new Promise((resolve) => {
  process.stdout.write(`${line}
`, () => resolve());
});
export {
  BindingApprovalError,
  CLIENT_NAME,
  DEVICE_GRANT,
  LoginError,
  SCOPE,
  authorizationCodeLogin,
  browserCommand,
  consoleOut,
  deviceLogin,
  discover,
  endpointUrl,
  login,
  parseRedirect,
  pkcePair,
  pollDeviceToken,
  registerClient,
  startDeviceLogin,
  wellKnownUrls,
  withQuery
};
