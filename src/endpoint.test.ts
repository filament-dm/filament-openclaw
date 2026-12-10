import assert from "node:assert/strict";
import { test } from "node:test";

import { InsecureEndpointError, isLoopbackHost, isSecureEndpoint } from "./endpoint.js";

test("isLoopbackHost: localhost, *.localhost, 127.0.0.0/8 and ::1, nothing else", () => {
  for (const host of [
    "localhost",
    "LOCALHOST",
    "app.localhost",
    "127.0.0.1",
    "127.8.9.10",
    "[::1]",
  ]) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of [
    "filament-dev.local",
    "localhost.evil.test",
    "127.0.0.1.evil.test",
    "10.0.0.1",
    "169.254.169.254",
    "[::2]",
    "api.filament.dm",
  ]) {
    assert.equal(isLoopbackHost(host), false, host);
  }
});

test("isSecureEndpoint: https anywhere, http only to this machine", () => {
  assert.equal(isSecureEndpoint("https://api.filament.dm/mcp/agents", {}), true);
  assert.equal(isSecureEndpoint("http://localhost:8448/mcp/agents", {}), true);
  assert.equal(isSecureEndpoint("http://127.0.0.1:8448/mcp/agents", {}), true);
  assert.equal(isSecureEndpoint("http://[::1]:8448/mcp/agents", {}), true);
  assert.equal(isSecureEndpoint(new URL("http://app.localhost/x"), {}), true);
  assert.equal(isSecureEndpoint("http://filament-dev.local:8448/mcp/agents", {}), false);
  assert.equal(isSecureEndpoint("http://api.filament.dm/mcp/agents", {}), false);
  assert.equal(isSecureEndpoint("ftp://localhost/x", {}), false);
  assert.equal(isSecureEndpoint("not a url", {}), false);
});

test("isSecureEndpoint: FILAMENT_ALLOW_INSECURE_HTTP=1 lets a development cluster use http", () => {
  const dev = "http://filament-dev.local:8448/mcp/agents";
  assert.equal(isSecureEndpoint(dev, { FILAMENT_ALLOW_INSECURE_HTTP: "1" }), true);
  assert.equal(isSecureEndpoint(dev, { FILAMENT_ALLOW_INSECURE_HTTP: "true" }), false);
  assert.equal(isSecureEndpoint(dev, { FILAMENT_ALLOW_INSECURE_HTTP: "" }), false);
  // The opt-in is about http only: other schemes stay refused.
  assert.equal(isSecureEndpoint("ftp://x/y", { FILAMENT_ALLOW_INSECURE_HTTP: "1" }), false);
});

test("InsecureEndpointError names the address and the way out", () => {
  const error = new InsecureEndpointError("http://x.test/mcp/agents");
  assert.match(error.message, /http:\/\/x\.test\/mcp\/agents/);
  assert.match(error.message, /https:\/\//);
  assert.match(error.message, /FILAMENT_ALLOW_INSECURE_HTTP=1/);
});
