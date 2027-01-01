import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import {
  awaitConfigApplied,
  configPatch,
  openclawCliArgv,
  patchConfig,
  writeGatewayConfig,
  type CliResult,
} from "./config-write.js";

test("openclawCliArgv: inside the gateway it is node plus the gateway's own entry", () => {
  assert.deepEqual(
    openclawCliArgv(["/usr/bin/node", "/x/node_modules/openclaw/dist/index.js", "gateway"], "/n"),
    ["/n", "/x/node_modules/openclaw/dist/index.js"],
  );
  assert.deepEqual(openclawCliArgv(["/usr/bin/node", "/x/tests.mjs"], "/n"), ["openclaw"]);
});

test("configPatch: changed keys only, removed keys as null, arrays whole, nothing when equal", () => {
  assert.equal(configPatch({ a: 1, b: [1] }, { a: 1, b: [1] }), undefined);
  assert.deepEqual(configPatch({ a: { x: 1, y: 2 }, b: [1] }, { a: { x: 1, z: 3 }, b: [1, 2] }), {
    a: { y: null, z: 3 },
    b: [1, 2],
  });
  assert.deepEqual(configPatch({ a: { x: 1 } }, { a: "s" }), { a: "s" });
});

function fakeCli(file: { pluginConfig: unknown; bindings: unknown }) {
  const calls: Array<{ args: string[]; stdin?: string }> = [];
  const ok = (stdout: string): CliResult => ({ code: 0, stdout, stderr: "" });
  const run = async (args: string[], stdin?: string): Promise<CliResult> => {
    calls.push({ args, stdin });
    if (args[1] === "get" && args[2] === "bindings") return ok(JSON.stringify(file.bindings));
    if (args[1] === "get") return ok(JSON.stringify(file.pluginConfig));
    if (args[1] === "patch") return ok("");
    return { code: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
  };
  return { run, calls };
}

test("writeGatewayConfig: reads the file's values, patches only what the mutation changed", async () => {
  const cli = fakeCli({
    pluginConfig: {
      mcpUrl: "https://x/mcp/agents",
      accounts: { "pending-abc": { connectToken: "fmcp_x", pending: true } },
    },
    bindings: [{ agentId: "other", match: { channel: "slack" } }],
  });
  const wrote = await writeGatewayConfig((draft) => {
    const cfg = (draft as any).plugins.entries["filament-openclaw"].config;
    delete cfg.accounts["pending-abc"];
    cfg.accounts.writer = { connectToken: "fmcp_x" };
    (draft as any).bindings.push({
      agentId: "writer",
      match: { channel: "filament", accountId: "writer" },
    });
  }, cli.run);
  assert.equal(wrote, true);
  const patchCall = cli.calls.find((c) => c.args[1] === "patch")!;
  assert.deepEqual(patchCall.args, ["config", "patch", "--stdin"]);
  assert.deepEqual(JSON.parse(patchCall.stdin!), {
    plugins: {
      entries: {
        "filament-openclaw": {
          config: { accounts: { "pending-abc": null, writer: { connectToken: "fmcp_x" } } },
        },
      },
    },
    bindings: [
      { agentId: "other", match: { channel: "slack" } },
      { agentId: "writer", match: { channel: "filament", accountId: "writer" } },
    ],
  });
  // The token reaches the CLI on stdin, never in argv.
  for (const call of cli.calls) assert.ok(!call.args.join(" ").includes("fmcp_x"));
});

test("writeGatewayConfig: a path the file does not set reads as empty, not as a failure", async () => {
  const unset = (path: string): CliResult => ({
    code: 1,
    stdout: JSON.stringify({
      ok: false,
      error: { type: "cli_error", message: `Config path is valid but unset: ${path}.` },
    }),
    stderr: "",
  });
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<CliResult> => {
    calls.push(args);
    if (args[1] === "get") return unset(args[2]!);
    return { code: 0, stdout: "", stderr: "" };
  };
  const wrote = await writeGatewayConfig((draft) => {
    (draft as any).bindings.push({ agentId: "w", match: { channel: "filament", accountId: "w" } });
  }, run);
  assert.equal(wrote, true);
  assert.ok(calls.some((args) => args[1] === "patch"));
});

test("writeGatewayConfig: writes queue, so the second one reads what the first one wrote", async () => {
  const file = { pluginConfig: { accounts: {} } as any, bindings: [] as unknown[] };
  let inFlight = 0;
  let overlapped = false;
  const run = async (args: string[], stdin?: string): Promise<CliResult> => {
    inFlight += 1;
    if (inFlight > 1) overlapped = true;
    await new Promise((resolve) => setTimeout(resolve, 2));
    inFlight -= 1;
    if (args[1] === "get" && args[2] === "bindings") {
      return { code: 0, stdout: JSON.stringify(file.bindings), stderr: "" };
    }
    if (args[1] === "get")
      return { code: 0, stdout: JSON.stringify(file.pluginConfig), stderr: "" };
    const patch = JSON.parse(stdin!);
    if (patch.bindings) file.bindings = patch.bindings;
    return { code: 0, stdout: "", stderr: "" };
  };
  const bind = (id: string) => (draft: any) => {
    draft.bindings.push({ agentId: id, match: { channel: "filament", accountId: id } });
  };
  await Promise.all([writeGatewayConfig(bind("a"), run), writeGatewayConfig(bind("b"), run)]);
  assert.deepEqual(
    file.bindings.map((b: any) => b.agentId),
    ["a", "b"],
  );
  // Each write's own two reads still run in parallel; only writes do not overlap each other.
  assert.equal(overlapped, true);
});

test("writeGatewayConfig: a mutation that changes nothing writes nothing", async () => {
  const cli = fakeCli({
    pluginConfig: { accounts: { writer: { connectToken: "t" } } },
    bindings: [],
  });
  assert.equal(await writeGatewayConfig(() => {}, cli.run), false);
  assert.equal(
    cli.calls.some((c) => c.args[1] === "patch"),
    false,
  );
});

test("writeGatewayConfig: a failed patch surfaces the CLI's stderr", async () => {
  const run = async (args: string[]): Promise<CliResult> =>
    args[1] === "patch"
      ? { code: 2, stdout: "", stderr: "schema: nope" }
      : { code: 0, stdout: "{}", stderr: "" };
  await assert.rejects(
    writeGatewayConfig((draft) => {
      (draft as any).bindings = [{ agentId: "w", match: { channel: "filament" } }];
    }, run),
    /openclaw config patch failed \(exit 2\): schema: nope/,
  );
});

test("awaitConfigApplied: applied once the predicate holds, timeout at the deadline, aborted on abort", async () => {
  let n = 0;
  const idle = new AbortController();
  assert.equal(
    await awaitConfigApplied({ applied: () => ++n >= 3, abortSignal: idle.signal, intervalMs: 1 }),
    "applied",
  );
  assert.equal(
    await awaitConfigApplied({
      applied: () => false,
      abortSignal: idle.signal,
      timeoutMs: 5,
      intervalMs: 1,
    }),
    "timeout",
  );
  const aborted = new AbortController();
  const waiting = awaitConfigApplied({
    applied: () => false,
    abortSignal: aborted.signal,
    timeoutMs: 10_000,
    intervalMs: 1_000,
  });
  aborted.abort();
  assert.equal(await waiting, "aborted");
});

/** A `config patch` that never answers by itself, as when the gateway defers its reload. */
function stuckPatchCli(file: { pluginConfig: unknown; bindings: unknown }, persists = true) {
  const state = { patchEnded: false, patches: 0, answer: (_r: CliResult) => {} };
  const ok = (stdout: string): CliResult => ({ code: 0, stdout, stderr: "" });
  const run = (args: string[], stdin?: string, signal?: AbortSignal): Promise<CliResult> => {
    if (args[1] === "get" && args[2] === "bindings")
      return Promise.resolve(ok(JSON.stringify(file.bindings)));
    if (args[1] === "get") return Promise.resolve(ok(JSON.stringify(file.pluginConfig)));
    state.patches++;
    // The gateway puts the change on file at once, then holds the answer.
    if (persists) {
      const patch = JSON.parse(stdin!);
      file.pluginConfig = patch.plugins.entries["filament-openclaw"].config;
    }
    return new Promise((resolve) => {
      state.answer = resolve;
      signal?.addEventListener("abort", () => {
        state.patchEnded = true;
        resolve({ code: 143, stdout: "", stderr: "" });
      });
    });
  };
  return { run, state };
}

test("writeGatewayConfig: a hand-off ends a patch the gateway holds once the file has it", async () => {
  const cli = stuckPatchCli({ pluginConfig: {}, bindings: [] });
  const wrote = await writeGatewayConfig(
    (draft) => {
      (draft as any).plugins.entries["filament-openclaw"].config.accounts = { main: { x: 1 } };
    },
    cli.run,
    { handOffAfterMs: 5 },
  );
  assert.equal(wrote, true);
  assert.equal(cli.state.patchEnded, true);
});

test("writeGatewayConfig: on the writer's abort it returns and leaves the patch running", async () => {
  const cli = stuckPatchCli({ pluginConfig: {}, bindings: [] });
  const abort = new AbortController();
  const writing = writeGatewayConfig(
    (draft) => {
      (draft as any).plugins.entries["filament-openclaw"].config.accounts = { main: { x: 1 } };
    },
    cli.run,
    { abortSignal: abort.signal },
  );
  setTimeout(() => abort.abort(), 5);
  assert.equal(await writing, true);
  assert.equal(cli.state.patchEnded, false);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test("patchConfig: an abort during the persistence check leaves the patch running", async () => {
  const abort = new AbortController();
  const patch = deferred<CliResult>();
  const checking = deferred<void>();
  const persisted = deferred<boolean>();
  let patchSignal: AbortSignal | undefined;
  const writing = patchConfig(
    {},
    (_args, _stdin, signal) => {
      patchSignal = signal;
      return patch.promise;
    },
    () => {
      checking.resolve();
      return persisted.promise;
    },
    { abortSignal: abort.signal, handOffAfterMs: 5 },
  );
  await checking.promise;
  abort.abort();
  try {
    assert.equal(await Promise.race([writing, setImmediate("still waiting")]), "handed-off");
    assert.equal(patchSignal?.aborted, false);
  } finally {
    persisted.reject(new Error("the file check failed after abort"));
    patch.resolve({ code: 0, stdout: "", stderr: "" });
    await writing;
  }
});

test("writeGatewayConfig: a hand-off keeps waiting while the file does not have the change", async () => {
  const cli = stuckPatchCli({ pluginConfig: {}, bindings: [] }, false);
  let settled = false;
  void writeGatewayConfig(
    (draft) => {
      (draft as any).plugins.entries["filament-openclaw"].config.accounts = { main: { x: 1 } };
    },
    cli.run,
    { handOffAfterMs: 2 },
  ).then(() => (settled = true));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(settled, false);
  assert.equal(cli.state.patchEnded, false);
  // The gateway answers in the end: the write returns then.
  cli.state.answer({ code: 0, stdout: "", stderr: "" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(settled, true);
});

/** A `config patch` that saves the change and then fails, as OpenClaw 2026.11.4 does for a deferred reload. */
function deferringPatchCli(file: { pluginConfig: unknown; bindings: unknown }, persists = true) {
  const ok = (stdout: string): CliResult => ({ code: 0, stdout, stderr: "" });
  return async (args: string[], stdin?: string): Promise<CliResult> => {
    if (args[1] === "get" && args[2] === "bindings") return ok(JSON.stringify(file.bindings));
    if (args[1] === "get") return ok(JSON.stringify(file.pluginConfig));
    if (persists) {
      file.pluginConfig = JSON.parse(stdin!).plugins.entries["filament-openclaw"].config;
    }
    return {
      code: 1,
      stdout: "",
      stderr:
        "config.patch saved but deferred: Plugin filament-openclaw reload is waiting for retained work, calls, or previous cleanup; the previous plugin configuration remains active.",
    };
  };
}

test("writeGatewayConfig: a patch the gateway saved but deferred counts as written", async () => {
  for (const opts of [{}, { handOffAfterMs: 50 }]) {
    const file = { pluginConfig: {}, bindings: [] };
    const wrote = await writeGatewayConfig(
      (draft) => {
        (draft as any).plugins.entries["filament-openclaw"].config.accounts = { main: { x: 1 } };
      },
      deferringPatchCli(file),
      opts,
    );
    assert.equal(wrote, true);
    assert.deepEqual(file.pluginConfig, { accounts: { main: { x: 1 } } });
  }
});

test("writeGatewayConfig: a failed patch whose change is not on file still fails", async () => {
  await assert.rejects(
    writeGatewayConfig(
      (draft) => {
        (draft as any).plugins.entries["filament-openclaw"].config.accounts = { main: { x: 1 } };
      },
      deferringPatchCli({ pluginConfig: {}, bindings: [] }, false),
    ),
    /openclaw config patch failed \(exit 1\): config.patch saved but deferred/,
  );
});
