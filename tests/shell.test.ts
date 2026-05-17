import { describe, it, expect } from "vitest";

import {
  matchShell,
  normalizePolicy,
  type ExecPolicy,
} from "../src/exec/policy.js";
import { ExecForbiddenError, ExecHost } from "../src/exec/run.js";
import { NodeInvokeDispatcher } from "../src/handlers.js";
import type { EventFrame } from "../src/protocol.js";

const minimalShell = {
  enabled: true,
  interpreter: "/bin/sh",
  interpreterArgs: ["-c"],
  env: ["PATH"],
};

describe("normalizePolicy shell block", () => {
  it("treats omitted shell as undefined (shell disabled)", () => {
    const p = normalizePolicy({});
    expect(p.shell).toBeUndefined();
  });

  it("normalizes a disabled shell block without requiring interpreter", () => {
    const p = normalizePolicy({ shell: { enabled: false } });
    expect(p.shell?.enabled).toBe(false);
  });

  it("requires an absolute interpreter when enabled", () => {
    expect(() => normalizePolicy({ shell: { enabled: true } })).toThrow(/interpreter/);
    expect(() =>
      normalizePolicy({ shell: { enabled: true, interpreter: "sh" } }),
    ).toThrow(/absolute/);
  });

  it("compiles regex matchers at load time and rejects bad regex", () => {
    expect(() =>
      normalizePolicy({
        shell: {
          ...minimalShell,
          scriptMatchers: [{ type: "regex", value: "[" }],
        },
      }),
    ).toThrow(/bad regex/);
  });

  it("rejects matchers of unknown type", () => {
    expect(() =>
      normalizePolicy({
        shell: {
          ...minimalShell,
          scriptMatchers: [{ type: "glob", value: "*" }],
        },
      }),
    ).toThrow(/exact\|prefix\|regex/);
  });

  it("defaults interpreterArgs to ['-c'] and env to ['PATH']", () => {
    const p = normalizePolicy({
      shell: { enabled: true, interpreter: "/bin/sh" },
    });
    expect(p.shell?.interpreterArgs).toEqual(["-c"]);
    expect(p.shell?.env).toEqual(["PATH"]);
  });
});

describe("matchShell", () => {
  const policy = (overrides: Partial<ExecPolicy["shell"]> = {}): ExecPolicy =>
    normalizePolicy({
      shell: { ...minimalShell, ...overrides },
    });

  it("denies when shell is not enabled", () => {
    const p = normalizePolicy({});
    const r = matchShell(p, { script: "echo hi" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("forbidden");
  });

  it("denies an empty script", () => {
    const r = matchShell(policy(), { script: "" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("invalid_params");
  });

  it("allows any script when no matchers are configured", () => {
    const r = matchShell(policy(), { script: "rm -rf /tmp/anything" });
    expect(r.ok).toBe(true);
  });

  it("enforces prefix matchers", () => {
    const p = policy({
      scriptMatchers: [{ type: "prefix", value: "git " }],
    });
    expect(matchShell(p, { script: "git status" }).ok).toBe(true);
    expect(matchShell(p, { script: "rm -rf /" }).ok).toBe(false);
  });

  it("enforces regex matchers", () => {
    const p = policy({
      scriptMatchers: [{ type: "regex", value: "^echo " }],
    });
    expect(matchShell(p, { script: "echo hi" }).ok).toBe(true);
    expect(matchShell(p, { script: "; echo hi" }).ok).toBe(false);
  });

  it("rejects stdin if allowStdin is false", () => {
    const r = matchShell(policy(), { script: "cat", stdin: "x" });
    expect(r.ok).toBe(false);
  });

  it("clamps the effective timeout to min(request, shell, policyMax)", () => {
    const p = normalizePolicy({
      timeoutMsMax: 60_000,
      shell: { ...minimalShell, timeoutMs: 5_000 },
    });
    const r1 = matchShell(p, { script: "x", timeoutMs: 99_000 });
    if (!r1.ok) throw new Error("expected ok");
    expect(r1.effectiveTimeoutMs).toBe(5_000);
    const r2 = matchShell(p, { script: "x", timeoutMs: 250 });
    if (!r2.ok) throw new Error("expected ok");
    expect(r2.effectiveTimeoutMs).toBe(250);
  });

  it("builds interpreterArgs from policy + script", () => {
    const p = policy({ interpreterArgs: ["-eu", "-c"] });
    const r = matchShell(p, { script: "echo $HOME" });
    if (!r.ok) throw new Error("expected ok");
    expect(r.interpreterArgs).toEqual(["-eu", "-c", "echo $HOME"]);
    expect(r.interpreter).toBe("/bin/sh");
  });
});

describe("ExecHost.runShell", () => {
  it("denies a request when policy.shell is undefined", async () => {
    const host = new ExecHost({
      policy: normalizePolicy({}),
      resolveCommand: () => null,
    });
    await expect(host.runShell({ script: "echo hi" })).rejects.toBeInstanceOf(
      ExecForbiddenError,
    );
  });

  it("executes a script via /bin/sh -c and captures stdout", async () => {
    if (process.platform === "win32") return;
    const host = new ExecHost({
      policy: normalizePolicy({
        shell: { ...minimalShell },
      }),
      resolveCommand: (c) => c,
    });
    const result = await host.runShell({ script: "echo from-shell && exit 0" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("from-shell");
  });

  it("rejects scripts that fail to match script matchers", async () => {
    const host = new ExecHost({
      policy: normalizePolicy({
        shell: {
          ...minimalShell,
          scriptMatchers: [{ type: "prefix", value: "echo " }],
        },
      }),
      resolveCommand: (c) => c,
    });
    await expect(host.runShell({ script: "rm -rf /" })).rejects.toBeInstanceOf(
      ExecForbiddenError,
    );
  });

  it("kills the shell process on timeout", async () => {
    if (process.platform === "win32") return;
    const host = new ExecHost({
      policy: normalizePolicy({
        timeoutMsDefault: 100,
        shell: { ...minimalShell, timeoutMs: 100 },
      }),
      resolveCommand: (c) => c,
    });
    const start = Date.now();
    const r = await host.runShell({ script: "sleep 5" });
    expect(Date.now() - start).toBeLessThan(2000);
    expect(r.signal).toBe("SIGKILL");
  });

  it("scrubs env vars not in the policy allowlist", async () => {
    if (process.platform === "win32") return;
    process.env.OPENCLAW_SHELL_LEAK = "leaked";
    try {
      const host = new ExecHost({
        policy: normalizePolicy({
          shell: { ...minimalShell, env: ["PATH"] },
        }),
        resolveCommand: (c) => c,
      });
      const result = await host.runShell({ script: "env" });
      expect(result.stdout).not.toContain("OPENCLAW_SHELL_LEAK");
    } finally {
      delete process.env.OPENCLAW_SHELL_LEAK;
    }
  });
});

describe("system.shell dispatcher wiring (three-layer disable)", () => {
  const enabledHost = (): ExecHost =>
    new ExecHost({
      policy: normalizePolicy({ shell: { ...minimalShell } }),
      resolveCommand: (c) => c,
    });

  it("layer 1: no exec host → system.shell not registered", () => {
    const d = new NodeInvokeDispatcher();
    expect(d.registered()).not.toContain("system.shell");
  });

  it("layer 2: exec host but policy.shell missing → system.shell not registered", () => {
    const exec = new ExecHost({
      policy: normalizePolicy({ rules: [] }),
      resolveCommand: () => null,
    });
    const d = new NodeInvokeDispatcher({ execHost: exec });
    expect(d.registered()).not.toContain("system.shell");
  });

  it("layer 3: --no-shell wins even when policy enables it", () => {
    const d = new NodeInvokeDispatcher({ execHost: enabledHost(), disableShell: true });
    expect(d.registered()).not.toContain("system.shell");
  });

  it("all three layers cleared → system.shell registered", () => {
    const d = new NodeInvokeDispatcher({ execHost: enabledHost() });
    expect(d.registered()).toContain("system.shell");
  });

  it("returns forbidden via node.invoke.result when disabled and gateway tries anyway", async () => {
    const d = new NodeInvokeDispatcher({ execHost: enabledHost(), disableShell: true });
    const event: EventFrame = {
      type: "event",
      event: "node.invoke.request",
      payload: {
        id: "s1",
        nodeId: "n1",
        command: "system.shell",
        paramsJSON: JSON.stringify({ script: "echo hi" }),
      },
    };
    const result = await d.handleEvent(event, "n1");
    expect(result?.ok).toBe(false);
    expect(result?.error?.code).toBe("unknown_command");
  });

  it("runs an allowed shell script end-to-end via dispatcher", async () => {
    if (process.platform === "win32") return;
    const d = new NodeInvokeDispatcher({ execHost: enabledHost() });
    const event: EventFrame = {
      type: "event",
      event: "node.invoke.request",
      payload: {
        id: "s2",
        nodeId: "n1",
        command: "system.shell",
        paramsJSON: JSON.stringify({ script: "echo wired" }),
      },
    };
    const result = await d.handleEvent(event, "n1");
    expect(result?.ok).toBe(true);
    expect((result?.payload as { stdout: string }).stdout.trim()).toBe("wired");
  });
});
