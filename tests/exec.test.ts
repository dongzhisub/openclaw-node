import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_POLICY,
  loadPolicy,
  matchPolicy,
  normalizePolicy,
  type ExecPolicy,
} from "../src/exec/policy.js";
import { ExecForbiddenError, ExecHost } from "../src/exec/run.js";

// Helper: build an ExecHost that resolves commands deterministically without
// touching $PATH, so unit tests do not depend on the host system.
function withFakeResolver(rules: ExecPolicy["rules"]): ExecHost {
  return new ExecHost({
    policy: normalizePolicy({ rules }),
    resolveCommand: (cmd) => {
      if (cmd.startsWith("/")) return cmd;
      return `/usr/bin/${cmd}`;
    },
  });
}

describe("normalizePolicy", () => {
  it("returns DEFAULT_POLICY shape when given empty input", () => {
    const p = normalizePolicy({});
    expect(p.rules).toEqual([]);
    expect(p.timeoutMsDefault).toBe(DEFAULT_POLICY.timeoutMsDefault);
    expect(p.timeoutMsMax).toBe(DEFAULT_POLICY.timeoutMsMax);
    expect(p.outputBytesMax).toBe(DEFAULT_POLICY.outputBytesMax);
  });

  it("rejects non-object inputs", () => {
    expect(() => normalizePolicy(null)).toThrow(/object/);
    expect(() => normalizePolicy("hi")).toThrow(/object/);
  });

  it("clamps absurd timeout/output values to safe bounds", () => {
    const p = normalizePolicy({
      timeoutMsDefault: 0.0001,
      timeoutMsMax: 9_999_999_999,
      outputBytesMax: 1,
    });
    expect(p.timeoutMsDefault).toBeGreaterThanOrEqual(1);
    expect(p.timeoutMsMax).toBeLessThanOrEqual(60 * 60_000);
    expect(p.outputBytesMax).toBeGreaterThanOrEqual(1024);
  });

  it("rejects rule without command", () => {
    expect(() => normalizePolicy({ rules: [{}] })).toThrow(/command/);
  });

  it("rejects rule with args but no argsMatch", () => {
    expect(() =>
      normalizePolicy({ rules: [{ command: "git", args: ["status"] }] }),
    ).toThrow(/argsMatch/);
  });

  it("rejects bad env var names", () => {
    expect(() =>
      normalizePolicy({
        rules: [{ command: "git", env: ["bad name"] }],
      }),
    ).toThrow(/env/);
  });
});

describe("loadPolicy", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "openclaw-policy-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns DEFAULT_POLICY when no path is given", () => {
    expect(loadPolicy(undefined)).toEqual(DEFAULT_POLICY);
  });

  it("throws when the path does not exist", () => {
    expect(() => loadPolicy(join(dir, "nope.json"))).toThrow(/not found/);
  });

  it("loads + normalizes a valid policy file", () => {
    const p = join(dir, "policy.json");
    writeFileSync(
      p,
      JSON.stringify({
        timeoutMsDefault: 5000,
        rules: [{ command: "ls", args: [], argsMatch: "exact" }],
      }),
    );
    const policy = loadPolicy(p);
    expect(policy.timeoutMsDefault).toBe(5000);
    expect(policy.rules).toHaveLength(1);
    expect(policy.rules[0]?.command).toBe("ls");
  });
});

describe("matchPolicy", () => {
  const fakeResolve = (cmd: string): string | null =>
    cmd.startsWith("/") ? cmd : `/usr/bin/${cmd}`;

  it("denies when no rules match", () => {
    const policy = normalizePolicy({ rules: [] });
    const result = matchPolicy(policy, { command: "ls" }, fakeResolve);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("forbidden");
  });

  it("denies a request whose command does not resolve", () => {
    const policy = normalizePolicy({ rules: [{ command: "ls" }] });
    const result = matchPolicy(policy, { command: "ls" }, () => null);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("not_found");
  });

  it("allows when basename rule matches and args are unrestricted", () => {
    const policy = normalizePolicy({ rules: [{ command: "ls" }] });
    const result = matchPolicy(policy, { command: "ls", args: ["-la"] }, fakeResolve);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.resolvedCommand).toBe("/usr/bin/ls");
      expect(result.effectiveArgs).toEqual(["-la"]);
    }
  });

  it("argsMatch=exact requires identical args", () => {
    const policy = normalizePolicy({
      rules: [{ command: "git", args: ["status"], argsMatch: "exact" }],
    });
    expect(matchPolicy(policy, { command: "git", args: ["status"] }, fakeResolve).ok).toBe(true);
    expect(
      matchPolicy(policy, { command: "git", args: ["status", "--porcelain"] }, fakeResolve).ok,
    ).toBe(false);
    expect(matchPolicy(policy, { command: "git" }, fakeResolve).ok).toBe(false);
  });

  it("argsMatch=prefix allows extra trailing args", () => {
    const policy = normalizePolicy({
      rules: [{ command: "git", args: ["log"], argsMatch: "prefix" }],
    });
    expect(
      matchPolicy(policy, { command: "git", args: ["log", "--oneline"] }, fakeResolve).ok,
    ).toBe(true);
    expect(matchPolicy(policy, { command: "git", args: ["push"] }, fakeResolve).ok).toBe(false);
  });

  it("rejects stdin if rule does not allow it", () => {
    const policy = normalizePolicy({ rules: [{ command: "cat" }] });
    const result = matchPolicy(policy, { command: "cat", stdin: "hi" }, fakeResolve);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("forbidden");
  });

  it("allows stdin when rule sets allowStdin", () => {
    const policy = normalizePolicy({ rules: [{ command: "cat", allowStdin: true }] });
    const result = matchPolicy(policy, { command: "cat", stdin: "hi" }, fakeResolve);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.stdin).toBe("hi");
  });

  it("blocks env vars not in the rule allowlist", () => {
    const policy = normalizePolicy({ rules: [{ command: "env", env: ["FOO"] }] });
    const result = matchPolicy(
      policy,
      { command: "env", env: { FOO: "1", BAR: "2" } },
      fakeResolve,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.effectiveEnv.FOO).toBe("1");
      expect(result.effectiveEnv.BAR).toBeUndefined();
    }
  });

  it("rejects cwd when no cwdRoot is set", () => {
    const policy = normalizePolicy({ rules: [{ command: "ls" }] });
    const result = matchPolicy(policy, { command: "ls", cwd: "/tmp" }, fakeResolve);
    expect(result.ok).toBe(false);
  });

  it("rejects cwd outside the cwdRoot", () => {
    const tmp = mkdtempSync(join(tmpdir(), "openclaw-cwd-"));
    try {
      mkdirSync(join(tmp, "inside"));
      const policy = normalizePolicy({
        rules: [{ command: "ls", cwdRoot: join(tmp, "inside") }],
      });
      const outsideResult = matchPolicy(
        policy,
        { command: "ls", cwd: tmp },
        fakeResolve,
      );
      expect(outsideResult.ok).toBe(false);
      const insideResult = matchPolicy(
        policy,
        { command: "ls", cwd: join(tmp, "inside") },
        fakeResolve,
      );
      expect(insideResult.ok).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("clamps the effective timeout to min(request, rule, policyMax)", () => {
    const policy = normalizePolicy({
      timeoutMsDefault: 1000,
      timeoutMsMax: 60_000,
      rules: [{ command: "ls", timeoutMs: 5_000 }],
    });
    const r1 = matchPolicy(policy, { command: "ls", timeoutMs: 99_000 }, fakeResolve);
    if (!r1.ok) throw new Error("expected ok");
    expect(r1.effectiveTimeoutMs).toBe(5_000);

    const r2 = matchPolicy(policy, { command: "ls", timeoutMs: 250 }, fakeResolve);
    if (!r2.ok) throw new Error("expected ok");
    expect(r2.effectiveTimeoutMs).toBe(250);
  });
});

describe("ExecHost.run", () => {
  it("denies a request that does not match any rule", async () => {
    const host = withFakeResolver([]);
    await expect(host.run({ command: "ls" })).rejects.toBeInstanceOf(ExecForbiddenError);
  });

  it("actually spawns and captures stdout (no shell) — /bin/echo", async () => {
    // Skip on Windows: /bin/echo is unix-only.
    if (process.platform === "win32") return;
    const host = new ExecHost({
      policy: normalizePolicy({
        rules: [{ command: "/bin/echo", args: ["hello"], argsMatch: "exact" }],
      }),
      resolveCommand: (cmd) => cmd, // absolute already
    });
    const result = await host.run({ command: "/bin/echo", args: ["hello"] });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("hello");
    expect(result.truncated).toBe(false);
  });

  it("captures non-zero exit code", async () => {
    if (process.platform === "win32") return;
    const host = new ExecHost({
      policy: normalizePolicy({
        rules: [{ command: "/bin/sh", args: ["-c", "exit 7"], argsMatch: "exact" }],
      }),
      resolveCommand: (cmd) => cmd,
    });
    const result = await host.run({ command: "/bin/sh", args: ["-c", "exit 7"] });
    expect(result.exitCode).toBe(7);
  });

  it("kills the child when the timeout fires", async () => {
    if (process.platform === "win32") return;
    const host = new ExecHost({
      policy: normalizePolicy({
        timeoutMsDefault: 100,
        rules: [{ command: "/bin/sleep", args: ["5"], argsMatch: "exact" }],
      }),
      resolveCommand: (cmd) => cmd,
    });
    const start = Date.now();
    const result = await host.run({ command: "/bin/sleep", args: ["5"] });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(2000);
    expect(result.signal).toBe("SIGKILL");
  });

  it("truncates stdout when the cap is exceeded", async () => {
    if (process.platform === "win32") return;
    const host = new ExecHost({
      // outputBytesMax floor is 1024 (clamped by normalizePolicy)
      policy: normalizePolicy({
        outputBytesMax: 1024,
        rules: [{ command: "/bin/sh", args: ["-c"], argsMatch: "prefix" }],
      }),
      resolveCommand: (cmd) => cmd,
    });
    const result = await host.run({
      command: "/bin/sh",
      args: ["-c", "printf 'x%.0s' $(seq 1 4096)"],
    });
    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(1024);
  });

  it("does NOT pass through process.env when rule has no env allowlist", async () => {
    if (process.platform === "win32") return;
    process.env.OPENCLAW_LEAK_TEST = "leaked-value";
    try {
      const host = new ExecHost({
        policy: normalizePolicy({
          rules: [{ command: "/usr/bin/env", args: [], argsMatch: "exact" }],
        }),
        resolveCommand: (cmd) => cmd,
      });
      const result = await host.run({ command: "/usr/bin/env" });
      expect(result.stdout).not.toContain("OPENCLAW_LEAK_TEST");
    } finally {
      delete process.env.OPENCLAW_LEAK_TEST;
    }
  });

  it("does pass through env keys that are explicitly allowed", async () => {
    if (process.platform === "win32") return;
    process.env.OPENCLAW_ALLOW_TEST = "allowed-value";
    try {
      const host = new ExecHost({
        policy: normalizePolicy({
          rules: [
            {
              command: "/usr/bin/env",
              args: [],
              argsMatch: "exact",
              env: ["OPENCLAW_ALLOW_TEST"],
            },
          ],
        }),
        resolveCommand: (cmd) => cmd,
      });
      const result = await host.run({ command: "/usr/bin/env" });
      expect(result.stdout).toContain("OPENCLAW_ALLOW_TEST=allowed-value");
    } finally {
      delete process.env.OPENCLAW_ALLOW_TEST;
    }
  });

  it("pipes stdin when rule allows it", async () => {
    if (process.platform === "win32") return;
    const host = new ExecHost({
      policy: normalizePolicy({
        rules: [{ command: "/bin/cat", args: [], argsMatch: "exact", allowStdin: true }],
      }),
      resolveCommand: (cmd) => cmd,
    });
    const result = await host.run({ command: "/bin/cat", args: [], stdin: "ping\n" });
    expect(result.stdout).toBe("ping\n");
  });
});
