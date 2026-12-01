import assert from "node:assert/strict";
import { test } from "node:test";

import { type FilamentChannelApi, registerFilamentChannel } from "./channel.js";

// oxlint-disable-next-line typescript/no-explicit-any
function registeredPlugin(): any {
  // oxlint-disable-next-line typescript/no-explicit-any
  let plugin: any;
  const api = {
    config: {},
    logger: { info: () => {}, warn: () => {} },
    registerTool: () => {},
    registerChannel: ({ plugin: registered }: { plugin: unknown }) => {
      plugin = registered;
    },
  } as unknown as FilamentChannelApi;
  registerFilamentChannel(api);
  assert.ok(plugin, "the channel registers a plugin");
  return plugin;
}

// What OpenClaw's target resolver does before it searches a directory: normalize the raw
// target with the channel's normalizer, then ask whether the result is an explicit id. When it
// is, the normalized target becomes the send's `to`.
function resolveAsId(raw: string): string | undefined {
  const messaging = registeredPlugin().messaging;
  const trimmed = raw.trim();
  const normalized = messaging.normalizeTarget?.(trimmed) ?? trimmed;
  return messaging.targetResolver.looksLikeId(trimmed, normalized) ? normalized : undefined;
}

test("channel: the message tool can target a Filament room by its id", () => {
  assert.equal(
    resolveAsId("!IXKAmRowlsOlckrgIV:api.filament.dm"),
    "!IXKAmRowlsOlckrgIV:api.filament.dm",
  );
  assert.equal(resolveAsId(" !room:localhost:8448 "), "!room:localhost:8448");
});

test("channel: a channel-prefixed room id is sent without the prefix", () => {
  assert.equal(resolveAsId("filament:!room:example.test"), "!room:example.test");
  assert.equal(resolveAsId("Filament: !room:example.test"), "!room:example.test");
});

test("channel: names and other Matrix ids are not taken as rooms", () => {
  assert.equal(resolveAsId("Engineering"), undefined);
  assert.equal(resolveAsId("@u_brock:example.test"), undefined);
  assert.equal(resolveAsId("filament:@u_brock:example.test"), undefined);
  assert.equal(resolveAsId("$event:example.test"), undefined);
});

test("channel: a target that is not an id gets a hint naming the expected form", () => {
  assert.match(registeredPlugin().messaging.targetResolver.hint, /!abc123:api\.filament\.dm/);
});
