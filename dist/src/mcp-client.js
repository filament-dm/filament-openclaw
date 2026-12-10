import { InsecureEndpointError, isSecureEndpoint } from "./endpoint.js";
import { PLUGIN_VERSION } from "./version.js";
const MCP_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_TIMEOUT_MS = 15e3;
const MEDIA_TIMEOUT_MS = 12e4;
const POLL_TIMEOUT_MARGIN_MS = 15e3;
async function readCapped(res, maxBytes) {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (; ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`media is over ${maxBytes} bytes (limit ${maxBytes})`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
function parseToolResult(result) {
  if (!result || typeof result !== "object") return result;
  const asTextJson = (text) => {
    if (typeof text !== "string") return void 0;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
  const content = result.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (item && typeof item === "object" && item.type === "text") {
        const parsed = asTextJson(item.text);
        if (parsed !== void 0) return parsed;
      }
    }
  }
  if (result.type === "text") {
    const parsed = asTextJson(result.text);
    if (parsed !== void 0) return parsed;
  }
  return result;
}
const MAX_TOOL_ERROR_CHARS = 500;
function toolResultText(result) {
  if (!result || typeof result !== "object") return void 0;
  const isText = (item) => !!item && typeof item === "object" && item.type === "text" && typeof item.text === "string";
  const content = result.content;
  const block = Array.isArray(content) ? content.find(isText) : isText(result) ? result : void 0;
  const text = block?.text.trim();
  if (!text) return void 0;
  return text.length > MAX_TOOL_ERROR_CHARS ? `${text.slice(0, MAX_TOOL_ERROR_CHARS)}\u2026` : text;
}
function isAbortError(error) {
  return error instanceof Error && error.name === "AbortError" || typeof error === "object" && error !== null && error.name === "AbortError";
}
function classifyJsonRpcError(error) {
  if (error.code === -32001) return "auth";
  if (error.code <= -32003 && error.code >= -32006 || error.code === -32602) return "tool";
  if (error.code === -32601) return "tool";
  const message = error.message?.toLowerCase() ?? "";
  if (message.includes("revoked") || message.includes("unauthorized") || message.includes("invalid_grant")) {
    return "auth";
  }
  if (message.includes("unknown tool") || message.includes("not found")) return "tool";
  return "protocol";
}
class FilamentMcpClient {
  constructor(mcpUrl, token, clientInfo = {
    name: "filament-openclaw",
    version: PLUGIN_VERSION
  }, fetchImpl = fetch, mediaOrigins = []) {
    this.mcpUrl = mcpUrl;
    this.token = token;
    this.clientInfo = clientInfo;
    this.fetchImpl = fetchImpl;
    this.mediaOrigins = mediaOrigins;
    if (!isSecureEndpoint(mcpUrl)) throw new InsecureEndpointError(mcpUrl);
  }
  sessionId = null;
  nextId = 1;
  initialized = false;
  /** From the initialize response; carries the server's first-contact directive. */
  instructions = null;
  /** The tools the server listed, from the last successful `tools/list`; null before one. */
  toolNames = null;
  /**
   * A signed download stays on the Filament server the agent signed in to: the server signs it on
   * its own public origin, which is `mcpUrl`'s. Anything else needs an administrator's opt-in.
   */
  isAllowedMediaUrl(url) {
    let origin;
    try {
      const parsed = new URL(url);
      if (!isSecureEndpoint(parsed)) return false;
      origin = parsed.origin;
    } catch {
      return false;
    }
    return origin === new URL(this.mcpUrl).origin || this.mediaOrigins.includes(origin);
  }
  /** Our own timeout resolves as status 0 with no json; throws only on network failure or abort. */
  async post(url, body, expectJson, opts) {
    const controller = new AbortController();
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (opts?.signal?.aborted) {
      controller.abort();
    } else {
      opts?.signal?.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      let response;
      try {
        response = await this.fetchImpl(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            authorization: `Bearer ${this.token}`,
            ...this.sessionId ? { "mcp-session-id": this.sessionId } : {}
          },
          body: body === void 0 ? void 0 : JSON.stringify(body),
          signal: controller.signal
        });
      } catch (error) {
        if (opts?.signal?.aborted) throw error;
        if (isAbortError(error) && timedOut) {
          return { status: 0, json: null, parseError: false };
        }
        throw error;
      }
      const headerSid = response.headers.get("mcp-session-id");
      if (headerSid) this.sessionId = headerSid;
      if (!expectJson || response.status === 204) {
        return { status: response.status, json: null, parseError: false };
      }
      try {
        const json = await response.json();
        return { status: response.status, json, parseError: false };
      } catch {
        return { status: response.status, json: null, parseError: true };
      }
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener("abort", onExternalAbort);
    }
  }
  async initialize(opts) {
    if (this.initialized) return;
    const { status, json } = await this.post(
      this.mcpUrl,
      {
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: this.clientInfo
        }
      },
      true,
      opts
    );
    if (status !== 200 || !json?.result) return;
    const bodySid = json?.result && typeof json.result === "object" ? json.result._sessionId : void 0;
    if (typeof bodySid === "string" && bodySid) this.sessionId = bodySid;
    const instr = json?.result && typeof json.result === "object" ? json.result.instructions : void 0;
    this.instructions = typeof instr === "string" ? instr : null;
    await this.post(
      this.mcpUrl,
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      false,
      opts
    );
    this.initialized = true;
  }
  async callTool(name, args = {}, opts) {
    await this.initialize(opts);
    const { status, json, parseError } = await this.post(
      this.mcpUrl,
      {
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "tools/call",
        params: { name, arguments: args }
      },
      true,
      opts
    );
    if (status === 0 && !json) {
      return {
        ok: false,
        httpStatus: 0,
        kind: "transient",
        error: { code: -1, message: "request timed out" }
      };
    }
    if (status === 401 || status === 403) {
      return {
        ok: false,
        httpStatus: status,
        kind: "auth",
        error: { code: -32001, message: `HTTP ${status}` }
      };
    }
    if (status === 429 || status >= 500) {
      return {
        ok: false,
        httpStatus: status,
        kind: "transient",
        error: { code: -32e3, message: `HTTP ${status}` }
      };
    }
    if (parseError) {
      return {
        ok: false,
        httpStatus: status,
        kind: "protocol",
        error: { code: -32700, message: "invalid JSON in response body" }
      };
    }
    if (json?.error) {
      return {
        ok: false,
        httpStatus: status,
        kind: classifyJsonRpcError(json.error),
        error: json.error
      };
    }
    if (status < 200 || status >= 300) {
      return {
        ok: false,
        httpStatus: status,
        kind: "protocol",
        error: { code: -1, message: `unexpected HTTP ${status}` }
      };
    }
    const rawResult = json?.result;
    const rawIsError = rawResult && typeof rawResult === "object" && rawResult.isError === true;
    const data = parseToolResult(rawResult);
    if (rawIsError) {
      const message = data && typeof data === "object" && typeof data.error === "string" ? data.error : toolResultText(rawResult) ?? "tool reported an error";
      return {
        ok: false,
        httpStatus: status,
        kind: "tool",
        data,
        error: { code: -32e3, message }
      };
    }
    return { ok: true, httpStatus: status, data };
  }
  async listTools(opts) {
    await this.initialize(opts);
    const { status, json, parseError } = await this.post(
      this.mcpUrl,
      { jsonrpc: "2.0", id: this.nextId++, method: "tools/list", params: {} },
      true,
      opts
    );
    if (status === 0 && !json) {
      return { ok: false, kind: "transient", error: { code: -1, message: "request timed out" } };
    }
    if (status === 401 || status === 403) {
      return { ok: false, kind: "auth", error: { code: -32001, message: `HTTP ${status}` } };
    }
    if (status === 429 || status >= 500) {
      return { ok: false, kind: "transient", error: { code: -32e3, message: `HTTP ${status}` } };
    }
    if (parseError) {
      return {
        ok: false,
        kind: "protocol",
        error: { code: -32700, message: "invalid JSON in response body" }
      };
    }
    if (json?.error) {
      return { ok: false, kind: classifyJsonRpcError(json.error), error: json.error };
    }
    if (status < 200 || status >= 300) {
      return {
        ok: false,
        kind: "protocol",
        error: { code: -1, message: `unexpected HTTP ${status}` }
      };
    }
    const tools = json?.result?.tools;
    if (!Array.isArray(tools)) {
      return {
        ok: false,
        kind: "protocol",
        error: { code: -1, message: "tools/list result missing a tools[] array" }
      };
    }
    const parsed = tools.filter((t) => !!t && typeof t === "object").filter((t) => typeof t.name === "string" && t.name.length > 0).map((t) => ({
      name: t.name,
      description: typeof t.description === "string" ? t.description : void 0,
      inputSchema: t.inputSchema,
      annotations: t.annotations && typeof t.annotations === "object" ? t.annotations : void 0
    }));
    this.toolNames = new Set(parsed.map((t) => t.name));
    return { ok: true, tools: parsed };
  }
  getSelf(opts) {
    return this.callTool("get_self", {}, opts);
  }
  /** Each report replaces the agent's previous one in `agent_runtime`; `get_self` returns it. */
  reportRuntime(args, opts) {
    return this.callTool("report_runtime", args, opts);
  }
  listPendingInvites(opts) {
    return this.callTool("list_pending_invites", {}, opts);
  }
  acceptInvite(loopId, opts) {
    return this.callTool("accept_invite", { loop_id: loopId }, opts);
  }
  listVouches(opts) {
    return this.callTool("list_vouches", {}, opts);
  }
  acceptVouch(loopId, opts) {
    return this.callTool("accept_vouch", { loop_id: loopId }, opts);
  }
  /** Blocks server-side up to `wait_seconds`: callers must pass a longer `timeoutMs`. */
  pollWork(args, opts) {
    return this.callTool(
      "poll_work",
      {
        cursor: args.cursor ?? null,
        ...args.ack && args.ack.length > 0 ? { ack: args.ack } : {},
        wait_seconds: args.wait_seconds,
        max_items: args.max_items
      },
      opts
    );
  }
  /** `reply_with` only names `post_message` or `reply_in_thread`; both take `markdown_body`. */
  replyWith(replyWithSpec, markdownBody, opts, attachments = []) {
    return this.callTool(
      replyWithSpec.tool,
      {
        ...replyWithSpec.args,
        markdown_body: markdownBody,
        ...attachments.length ? { attachments } : {}
      },
      opts
    );
  }
  async sideChannelPost(path, body, opts) {
    const { status } = await this.post(`${this.mcpUrl}${path}`, body, false, opts);
    return status;
  }
  /** GET or POST on a side-channel that moves raw bytes; the timeout aborts it. */
  async sideChannelBytes(path, init, opts) {
    const signals = [AbortSignal.timeout(opts?.timeoutMs ?? MEDIA_TIMEOUT_MS)];
    if (opts?.signal) signals.push(opts.signal);
    return await this.fetchImpl(`${this.mcpUrl}${path}`, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${this.token}` },
      signal: AbortSignal.any(signals)
    });
  }
  /**
   * An attachment's bytes. Throws on HTTP errors, refusals and oversize. Given the message it came
   * from, and a server that lists `get_media_download_url`, from a short-lived URL that tool mints
   * once the server has checked the agent can read that message's room, applied that room's
   * capability grant and found the mxc among its attachments; fetched with no bearer. Otherwise
   * from the `/media` side-channel, which applies only the agent's default grant.
   */
  async downloadMedia(mxcUrl, maxBytes, opts) {
    const res = opts?.messageId && this.toolNames?.has("get_media_download_url") ? await this.signedMedia(mxcUrl, opts.messageId, opts) : await this.sideChannelBytes(
      `/media?mxc_url=${encodeURIComponent(mxcUrl)}`,
      { method: "GET" },
      opts
    );
    if (!res.ok) throw new Error(`media download returned HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length"));
    if (declared > maxBytes) {
      await res.body?.cancel();
      throw new Error(`media is ${declared} bytes (limit ${maxBytes})`);
    }
    return { bytes: await readCapped(res, maxBytes), contentType: res.headers.get("content-type") };
  }
  /** The response for an attachment's signed download URL; the URL itself is never logged. */
  async signedMedia(mxcUrl, messageId, opts) {
    const minted = await this.callTool(
      "get_media_download_url",
      { mxc_url: mxcUrl, message_id: messageId },
      { signal: opts?.signal }
    );
    if (!minted.ok) {
      throw new Error(
        `get_media_download_url failed (${minted.kind ?? "?"}: ${minted.error?.message ?? "?"})`
      );
    }
    const data = minted.data ?? {};
    if (typeof data.error === "string") throw new Error(`get_media_download_url: ${data.error}`);
    const url = typeof data.download_url === "string" ? data.download_url : "";
    if (!/^https?:\/\//.test(url))
      throw new Error("get_media_download_url returned no download_url");
    if (!this.isAllowedMediaUrl(url)) {
      throw new Error(
        "get_media_download_url returned a URL outside this Filament server's origin; an administrator can allow its origin with mediaOrigins"
      );
    }
    const signals = [AbortSignal.timeout(opts?.timeoutMs ?? MEDIA_TIMEOUT_MS)];
    if (opts?.signal) signals.push(opts.signal);
    return await this.fetchImpl(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.any(signals)
    });
  }
  /**
   * Uploads bytes through the `/upload` side-channel and returns their `mxc://` url. Not through
   * `create_media_upload`: the server authorizes an upload the same way on both, and this is one
   * request instead of two.
   */
  async uploadMedia(bytes, contentType, filename, opts) {
    const query = filename ? `?filename=${encodeURIComponent(filename)}` : "";
    const res = await this.sideChannelBytes(
      `/upload${query}`,
      { method: "POST", headers: { "content-type": contentType }, body: bytes },
      opts
    );
    if (!res.ok) throw new Error(`media upload returned HTTP ${res.status}`);
    const json = await res.json().catch(() => null);
    if (typeof json?.mxc_url !== "string") throw new Error("media upload returned no mxc_url");
    return json.mxc_url;
  }
  heartbeat(opts) {
    return this.sideChannelPost("/heartbeat", void 0, opts);
  }
  pong(nonce, opts) {
    return this.sideChannelPost("/pong", { nonce }, opts);
  }
}
export {
  FilamentMcpClient,
  MCP_PROTOCOL_VERSION,
  POLL_TIMEOUT_MARGIN_MS,
  parseToolResult
};
