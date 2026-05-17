import { describe, it, expect } from "vitest";

import { NodeInvokeDispatcher, InvokeError } from "../src/handlers.js";
import { ExecHost } from "../src/exec/run.js";
import { normalizePolicy } from "../src/exec/policy.js";
import type { EventFrame } from "../src/protocol.js";

function makeInvokeEvent(
  command: string,
  opts: { id?: string; paramsJSON?: string; timeoutMs?: number } = {},
): EventFrame {
  return {
    type: "event",
    event: "node.invoke.request",
    payload: {
      id: opts.id ?? "req-1",
      nodeId: "node-1",
      command,
      paramsJSON: opts.paramsJSON,
      timeoutMs: opts.timeoutMs,
    },
  };
}

describe("NodeInvokeDispatcher.handleEvent", () => {
  it("returns undefined for non-invoke events", async () => {
    const d = new NodeInvokeDispatcher();
    const result = await d.handleEvent(
      { type: "event", event: "something.else", payload: {} },
      "node-1",
    );
    expect(result).toBeUndefined();
  });

  it("returns undefined for malformed payloads", async () => {
    const d = new NodeInvokeDispatcher();
    expect(
      await d.handleEvent(
        { type: "event", event: "node.invoke.request", payload: { id: "x" } },
        "node-1",
      ),
    ).toBeUndefined();
    expect(
      await d.handleEvent(
        { type: "event", event: "node.invoke.request", payload: undefined },
        "node-1",
      ),
    ).toBeUndefined();
  });

  it("rejects unknown commands with unknown_command", async () => {
    const d = new NodeInvokeDispatcher();
    const result = await d.handleEvent(makeInvokeEvent("not.a.command"), "node-1");
    expect(result).toEqual({
      id: "req-1",
      nodeId: "node-1",
      ok: false,
      error: { code: "unknown_command", message: "unknown command: not.a.command" },
    });
  });

  it("dispatches a registered handler and returns its payload", async () => {
    const d = new NodeInvokeDispatcher();
    d.register("echo", async (params) => ({ echoed: params }));
    const result = await d.handleEvent(
      makeInvokeEvent("echo", { paramsJSON: JSON.stringify({ a: 1 }) }),
      "node-1",
    );
    expect(result).toEqual({
      id: "req-1",
      nodeId: "node-1",
      ok: true,
      payload: { echoed: { a: 1 } },
    });
  });

  it("passes undefined params when paramsJSON is invalid", async () => {
    const d = new NodeInvokeDispatcher();
    let observed: unknown = "untouched";
    d.register("snoop", async (params) => {
      observed = params;
      return null;
    });
    await d.handleEvent(makeInvokeEvent("snoop", { paramsJSON: "{not-json" }), "node-1");
    expect(observed).toBeUndefined();
  });

  it("maps thrown InvokeError to its code in the result", async () => {
    const d = new NodeInvokeDispatcher();
    d.register("boom", async () => {
      throw new InvokeError("custom_code", "boom");
    });
    const result = await d.handleEvent(makeInvokeEvent("boom"), "node-1");
    expect(result?.ok).toBe(false);
    expect(result?.error).toEqual({ code: "custom_code", message: "boom" });
  });

  it("maps generic errors to handler_error", async () => {
    const d = new NodeInvokeDispatcher();
    d.register("fail", async () => {
      throw new Error("oops");
    });
    const result = await d.handleEvent(makeInvokeEvent("fail"), "node-1");
    expect(result?.ok).toBe(false);
    expect(result?.error).toEqual({ code: "handler_error", message: "oops" });
  });

  it("registered() lists the builtin commands plus any added handlers", () => {
    const d = new NodeInvokeDispatcher();
    d.register("custom.cmd", async () => null);
    const cmds = d.registered();
    expect(cmds).toContain("system.info");
    expect(cmds).toContain("system.which");
    expect(cmds).toContain("custom.cmd");
  });
});

describe("builtin handlers", () => {
  it("system.info returns the expected shape", async () => {
    const d = new NodeInvokeDispatcher();
    const result = await d.handleEvent(makeInvokeEvent("system.info"), "node-1");
    expect(result?.ok).toBe(true);
    const payload = result?.payload as Record<string, unknown>;
    expect(typeof payload.platform).toBe("string");
    expect(typeof payload.arch).toBe("string");
    expect(typeof payload.hostname).toBe("string");
    expect(typeof payload.nodeVersion).toBe("string");
    expect(typeof payload.uptime).toBe("number");
    expect(typeof payload.cpus).toBe("number");
    expect(typeof payload.totalMem).toBe("number");
    expect(typeof payload.freeMem).toBe("number");
  });

  it("system.which rejects empty command params with invalid_params", async () => {
    const d = new NodeInvokeDispatcher();
    const result = await d.handleEvent(
      makeInvokeEvent("system.which", { paramsJSON: JSON.stringify({}) }),
      "node-1",
    );
    expect(result?.ok).toBe(false);
    expect(result?.error?.code).toBe("invalid_params");
  });

  it("system.which resolves a real binary to a path", async () => {
    const d = new NodeInvokeDispatcher();
    // `node` is always on $PATH inside the test runner
    const result = await d.handleEvent(
      makeInvokeEvent("system.which", { paramsJSON: JSON.stringify({ command: "node" }) }),
      "node-1",
    );
    expect(result?.ok).toBe(true);
    const payload = result?.payload as { path: string | null };
    expect(payload.path).not.toBeNull();
    expect(payload.path).toMatch(/node(\.exe)?$/);
  });

  it("system.which returns null for a binary that does not exist", async () => {
    const d = new NodeInvokeDispatcher();
    const result = await d.handleEvent(
      makeInvokeEvent("system.which", {
        paramsJSON: JSON.stringify({ command: "definitely-not-a-real-binary-xyzzy" }),
      }),
      "node-1",
    );
    expect(result?.ok).toBe(true);
    expect((result?.payload as { path: string | null }).path).toBeNull();
  });
});

describe("system.run wiring", () => {
  it("is not registered when no exec host is provided", () => {
    const d = new NodeInvokeDispatcher();
    expect(d.registered()).not.toContain("system.run");
  });

  it("is registered when an exec host is provided", () => {
    const exec = new ExecHost({
      policy: normalizePolicy({ rules: [] }),
      resolveCommand: () => null,
    });
    const d = new NodeInvokeDispatcher({ execHost: exec });
    expect(d.registered()).toContain("system.run");
  });

  it("returns the policy code (e.g. forbidden) when denied", async () => {
    const exec = new ExecHost({
      policy: normalizePolicy({ rules: [] }),
      resolveCommand: (cmd) => `/usr/bin/${cmd}`,
    });
    const d = new NodeInvokeDispatcher({ execHost: exec });
    const event: EventFrame = {
      type: "event",
      event: "node.invoke.request",
      payload: {
        id: "r1",
        nodeId: "n1",
        command: "system.run",
        paramsJSON: JSON.stringify({ command: "ls" }),
      },
    };
    const result = await d.handleEvent(event, "n1");
    expect(result?.ok).toBe(false);
    expect(result?.error?.code).toBe("forbidden");
  });

  it("runs an allowlisted command end-to-end", async () => {
    if (process.platform === "win32") return;
    const exec = new ExecHost({
      policy: normalizePolicy({
        rules: [{ command: "/bin/echo", args: [], argsMatch: "prefix" }],
      }),
      resolveCommand: (cmd) => cmd,
    });
    const d = new NodeInvokeDispatcher({ execHost: exec });
    const event: EventFrame = {
      type: "event",
      event: "node.invoke.request",
      payload: {
        id: "r2",
        nodeId: "n1",
        command: "system.run",
        paramsJSON: JSON.stringify({ command: "/bin/echo", args: ["from-policy"] }),
      },
    };
    const result = await d.handleEvent(event, "n1");
    expect(result?.ok).toBe(true);
    const payload = result?.payload as { stdout: string; exitCode: number };
    expect(payload.exitCode).toBe(0);
    expect(payload.stdout.trim()).toBe("from-policy");
  });
});
