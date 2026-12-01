import { createInboundEnvelopeBuilder } from "openclaw/plugin-sdk/inbound-envelope";
import { createChannelMessageReplyPipeline } from "openclaw/plugin-sdk/channel-outbound";
import {
  buildChannelInboundMediaPayload,
  runPreparedInboundReply,
  toInboundMediaFacts
} from "openclaw/plugin-sdk/channel-inbound";
import {
  normalizeOutboundReplyPayload,
  resolveOutboundMediaUrls
} from "openclaw/plugin-sdk/reply-payload";
import { resolveThreadSessionKeys } from "openclaw/plugin-sdk/routing";
function hostReplyKind(payload) {
  if (!payload || typeof payload !== "object") return null;
  const p = payload;
  if (p.isError === true) return "error";
  if (p.isStatusNotice === true || p.isFallbackNotice === true || p.isCompactionNotice === true) {
    return "notice";
  }
  return null;
}
function requestedReplyMode(cfg, peerKind) {
  if (peerKind !== "direct") return void 0;
  const messages = cfg?.messages;
  return messages?.visibleReplies === void 0 ? "automatic" : void 0;
}
function inboundMediaFields(media) {
  if (!media?.length) return {};
  const facts = toInboundMediaFacts(media);
  return { media: facts, ...buildChannelInboundMediaPayload(facts) };
}
function senderLabel(sender, names) {
  const name = names?.[sender];
  return name ? `${name} (${sender})` : sender;
}
function inboundMessageFields(messages, senderNames) {
  const current = messages[messages.length - 1];
  let start = messages.length - 1;
  while (start > 0 && messages[start - 1].sender === current?.sender) start--;
  const run = current ? messages.slice(start) : [];
  return {
    body: run.map((m) => m.body).join("\n\n"),
    current,
    history: messages.slice(0, Math.max(start, 0)).map((m) => ({
      sender: senderLabel(m.sender, senderNames),
      body: m.body,
      timestamp: m.ts,
      messageId: m.event_id
    }))
  };
}
async function dispatchWorkItemTurn(params) {
  const runtime = params.channelRuntime;
  const peer = { kind: params.peerKind, id: params.channelId };
  const route = runtime.routing.resolveAgentRoute({
    cfg: params.cfg,
    channel: params.channel,
    accountId: params.accountId,
    peer
  });
  const childKey = params.sideSession ?? params.threadId;
  const sessionKey = childKey ? resolveThreadSessionKeys({
    baseSessionKey: route.sessionKey,
    threadId: childKey,
    normalizeThreadId: (id) => id.toLowerCase()
  }).sessionKey : route.sessionKey;
  const effectiveRoute = { ...route, sessionKey };
  params.onSessionKey?.(sessionKey);
  const accountId = effectiveRoute.accountId ?? params.accountId;
  const buildEnvelope = createInboundEnvelopeBuilder({
    cfg: params.cfg,
    route: effectiveRoute,
    sessionStore: params.cfg.session?.store,
    resolveStorePath: runtime.session.resolveStorePath,
    readSessionUpdatedAt: runtime.session.readSessionUpdatedAt,
    resolveEnvelopeFormatOptions: runtime.reply.resolveEnvelopeFormatOptions,
    formatAgentEnvelope: runtime.reply.formatAgentEnvelope
  });
  const {
    body: rawBody,
    current: lastMessage,
    history
  } = inboundMessageFields(params.messages, params.senderNames);
  const senderName = lastMessage ? params.senderNames?.[lastMessage.sender] : void 0;
  const isGroup = params.peerKind === "group";
  const { storePath, body } = buildEnvelope({
    channel: params.channelLabel,
    from: params.conversationLabel,
    body: rawBody
  });
  const ctxPayload = runtime.reply.finalizeInboundContext({
    Body: body,
    BodyForAgent: rawBody,
    RawBody: rawBody,
    // A command is the last message alone: an earlier line in the same run must not hide it.
    CommandBody: lastMessage?.body ?? rawBody,
    From: lastMessage?.sender ?? "unknown",
    To: params.recipientAddress,
    SessionKey: effectiveRoute.sessionKey,
    AccountId: accountId,
    ChatType: params.peerKind === "direct" ? "direct" : "group",
    ConversationLabel: params.conversationLabel,
    ...params.groupSubject && isGroup ? { GroupSubject: params.groupSubject } : {},
    ...params.channelName && isGroup ? { GroupChannel: params.channelName } : {},
    ...params.loopName && isGroup ? { GroupSpace: params.loopName } : {},
    ...isGroup && params.wasMentioned !== void 0 ? { WasMentioned: params.wasMentioned } : {},
    SenderId: lastMessage?.sender ?? "unknown",
    ...senderName ? { SenderName: senderName } : {},
    ...lastMessage ? { Timestamp: lastMessage.ts } : {},
    ...history.length > 0 ? { InboundHistory: history } : {},
    Provider: params.channel,
    Surface: params.channel,
    MessageSid: lastMessage?.event_id ?? params.channelId,
    MessageSidFull: lastMessage?.event_id ?? params.channelId,
    OriginatingChannel: params.channel,
    OriginatingTo: params.channelId,
    CommandAuthorized: params.commandAuthorized,
    // The gateway, not the principal, wrote a side session's prompt.
    ...params.sideSession ? {
      InputProvenance: {
        kind: "internal_system",
        sourceTool: `filament:${params.sideSession}`
      }
    } : {},
    // Despite the name, the gateway adds this to the system prompt of direct turns too.
    ...params.systemPrompt ? { GroupSystemPrompt: params.systemPrompt } : {},
    // Channel metadata that OpenClaw keeps out of the system prompt (2026.8.1 and newer).
    ...params.serverGuidance ? { ChannelPromptContext: [params.serverGuidance] } : {},
    ...inboundMediaFields(params.media)
  });
  const { onModelSelected, ...replyPipeline } = createChannelMessageReplyPipeline({
    cfg: params.cfg,
    agentId: effectiveRoute.agentId,
    channel: params.channel,
    accountId
  });
  const replyMode = requestedReplyMode(params.cfg, params.peerKind);
  const finals = [];
  const mediaUrls = [];
  let sawSkip = false;
  let sawError = false;
  let errorDetail;
  let errorReplyText;
  await runPreparedInboundReply({
    channel: params.channel,
    accountId,
    routeSessionKey: effectiveRoute.sessionKey,
    storePath,
    ctxPayload,
    recordInboundSession: runtime.session.recordInboundSession,
    ...params.onProgress ? {
      log: (event) => params.onProgress?.(`${event.stage}:${event.event}`)
    } : {},
    record: {
      onRecordError: (error) => params.log(`record error (continuing): ${String(error)}`)
    },
    runDispatch: async () => await runtime.reply.dispatchReplyWithBufferedBlockDispatcher({
      ctx: ctxPayload,
      cfg: params.cfg,
      dispatcherOptions: {
        ...replyPipeline,
        // Only "final" text is collected; "tool" and "block" callbacks are intermediate.
        deliver: async (payload, info) => {
          params.onProgress?.(`deliver:${info?.kind ?? "?"}`);
          if (info?.kind !== "final") return;
          const host = hostReplyKind(payload);
          if (host) {
            const text2 = payload.text;
            const said = typeof text2 === "string" ? text2.trim() : "";
            if (host === "error") {
              sawError = true;
              errorReplyText = said || void 0;
              errorDetail = `OpenClaw error reply: ${said || "(no text)"}`;
            }
            params.log(`OpenClaw ${host} reply kept out of the answer: ${said || "(no text)"}`);
            return;
          }
          const normalized = payload && typeof payload === "object" ? normalizeOutboundReplyPayload(payload) : {};
          const text = normalized.text;
          if (typeof text === "string" && text.trim()) finals.push(text);
          mediaUrls.push(...resolveOutboundMediaUrls(normalized));
        },
        onSkip: () => {
          params.onProgress?.("skip");
          sawSkip = true;
        },
        // oxlint-disable-next-line typescript/no-explicit-any
        onError: (error, info) => {
          params.onProgress?.("error");
          sawError = true;
          errorDetail = `${info?.kind ?? "?"}: ${String(error)}`;
          params.log(`dispatch error (${info?.kind ?? "?"}): ${String(error)}`);
        }
      },
      replyOptions: {
        onModelSelected: (ctx) => {
          params.onProgress?.("model:selected");
          onModelSelected(ctx);
        },
        onAgentRunStart: () => params.onProgress?.("run:start"),
        ...replyMode ? { sourceReplyDeliveryMode: replyMode } : {},
        ...params.abortSignal ? { abortSignal: params.abortSignal } : {}
      }
    })
  });
  return {
    finalText: finals.join("\n\n"),
    mediaUrls,
    agentId: effectiveRoute.agentId,
    sawFinal: finals.length > 0 || mediaUrls.length > 0,
    sawSkip,
    sawError,
    errorDetail,
    ...errorReplyText ? { errorReplyText } : {}
  };
}
export {
  dispatchWorkItemTurn,
  hostReplyKind,
  inboundMessageFields,
  requestedReplyMode,
  senderLabel
};
