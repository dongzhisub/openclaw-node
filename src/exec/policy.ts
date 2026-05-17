import { readFileSync, existsSync, realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";

/**
 * Single rule in an exec policy. Order matters: rules are evaluated top-down
 * and the first match wins. There is no implicit allow — if nothing matches,
 * the request is denied.
 */
export type ExecRule = {
  /**
   * Exact command name (basename) OR absolute path. We always resolve the
   * incoming command to an absolute path via $PATH before matching, so
   * basenames like "git" match a real binary on $PATH at policy-load time.
   */
  command: string;
  /**
   * Allowed argument vector.
   *  - "exact": args must equal this list element-for-element.
   *  - "prefix": this list must be a prefix of the incoming args.
   *  - omitted: any args are allowed (use sparingly).
   */
  args?: string[];
  argsMatch?: "exact" | "prefix";
  /** Allowlist of env var keys to copy from the parent process. */
  env?: string[];
  /**
   * Root directory the cwd must be inside (resolved with symlinks). If omitted
   * the rule defaults to "no cwd allowed" — gateway-provided cwd is rejected.
   */
  cwdRoot?: string;
  /** Hard cap for this rule. The effective limit is min(this, policy.timeoutMsMax). */
  timeoutMs?: number;
  /** Allow gateway to pipe stdin to the child. Default false. */
  allowStdin?: boolean;
};

export type ExecPolicy = {
  rules: ExecRule[];
  timeoutMsDefault: number;
  timeoutMsMax: number;
  /** Cap per-stream output (stdout, stderr) in bytes. */
  outputBytesMax: number;
  /** Optional shell-invocation block. system.shell is registered only when
   * shell?.enabled is true. */
  shell?: ShellPolicy;
};

export type ShellScriptMatcher =
  | { type: "exact"; value: string }
  | { type: "prefix"; value: string }
  | { type: "regex"; value: string; compiled: RegExp };

export type ShellPolicy = {
  enabled: boolean;
  /** Absolute path to the interpreter, e.g., "/bin/sh". */
  interpreter: string;
  /** Args before the script (default ["-c"]). */
  interpreterArgs: string[];
  /** Env allowlist (default ["PATH"]). */
  env: string[];
  /** Required cwd root for shell invocations (resolved with symlinks). */
  cwdRoot?: string;
  /** Per-shell timeout cap. Effective = min(request, this, policy.timeoutMsMax). */
  timeoutMs?: number;
  /** Allow request.stdin to be piped to the shell. Default false. */
  allowStdin: boolean;
  /** Per-shell output cap override (otherwise policy.outputBytesMax). */
  outputBytesMax?: number;
  /** If set, the request.script must satisfy at least one matcher. */
  scriptMatchers?: ShellScriptMatcher[];
};

export const DEFAULT_POLICY: ExecPolicy = {
  rules: [],
  timeoutMsDefault: 30_000,
  timeoutMsMax: 300_000,
  outputBytesMax: 1024 * 1024,
};

export type ExecRequest = {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  stdin?: string;
};

export type PolicyMatch =
  | {
      ok: true;
      rule: ExecRule;
      resolvedCommand: string;
      effectiveArgs: string[];
      effectiveCwd: string | undefined;
      effectiveEnv: Record<string, string>;
      effectiveTimeoutMs: number;
      stdin: string | undefined;
    }
  | { ok: false; code: string; message: string };

export function loadPolicy(path: string | undefined): ExecPolicy {
  if (!path) return DEFAULT_POLICY;
  if (!existsSync(path)) {
    throw new Error(`exec policy not found: ${path}`);
  }
  const raw = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`exec policy parse failed: ${(err as Error).message}`);
  }
  return normalizePolicy(parsed);
}

export function normalizePolicy(input: unknown): ExecPolicy {
  if (!input || typeof input !== "object") {
    throw new Error("exec policy must be an object");
  }
  const obj = input as Record<string, unknown>;
  const rulesRaw = Array.isArray(obj.rules) ? obj.rules : [];
  const rules: ExecRule[] = rulesRaw.map((r, i) => normalizeRule(r, i));
  const shell =
    obj.shell !== undefined && obj.shell !== null ? normalizeShell(obj.shell) : undefined;
  return {
    rules,
    timeoutMsDefault: clamp(
      asPositiveInt(obj.timeoutMsDefault) ?? DEFAULT_POLICY.timeoutMsDefault,
      1,
      DEFAULT_POLICY.timeoutMsMax,
    ),
    timeoutMsMax: clamp(
      asPositiveInt(obj.timeoutMsMax) ?? DEFAULT_POLICY.timeoutMsMax,
      1,
      60 * 60_000,
    ),
    outputBytesMax: clamp(
      asPositiveInt(obj.outputBytesMax) ?? DEFAULT_POLICY.outputBytesMax,
      1024,
      64 * 1024 * 1024,
    ),
    shell,
  };
}

function normalizeShell(value: unknown): ShellPolicy {
  if (!value || typeof value !== "object") {
    throw new Error("exec policy .shell must be an object");
  }
  const s = value as Record<string, unknown>;
  const enabled = s.enabled === true;
  if (!enabled) {
    return {
      enabled: false,
      interpreter: "",
      interpreterArgs: ["-c"],
      env: [],
      allowStdin: false,
    };
  }
  if (typeof s.interpreter !== "string" || s.interpreter.trim().length === 0) {
    throw new Error("exec policy .shell.interpreter must be a non-empty string");
  }
  if (!isAbsolute(s.interpreter)) {
    throw new Error("exec policy .shell.interpreter must be an absolute path");
  }
  const interpreterArgs = Array.isArray(s.interpreterArgs)
    ? s.interpreterArgs.map((a, j) => {
        if (typeof a !== "string") {
          throw new Error(`exec policy .shell.interpreterArgs[${j}] must be a string`);
        }
        return a;
      })
    : ["-c"];
  const env = Array.isArray(s.env)
    ? s.env.map((e, j) => {
        if (typeof e !== "string" || !/^[A-Z_][A-Z0-9_]*$/i.test(e)) {
          throw new Error(`exec policy .shell.env[${j}] invalid var name`);
        }
        return e;
      })
    : ["PATH"];
  const cwdRoot =
    typeof s.cwdRoot === "string" && s.cwdRoot.trim().length > 0 ? s.cwdRoot : undefined;
  const matchersRaw = Array.isArray(s.scriptMatchers) ? s.scriptMatchers : undefined;
  const scriptMatchers = matchersRaw?.map((m, j) => normalizeMatcher(m, j));
  return {
    enabled: true,
    interpreter: s.interpreter,
    interpreterArgs,
    env,
    cwdRoot,
    timeoutMs: asPositiveInt(s.timeoutMs),
    allowStdin: s.allowStdin === true,
    outputBytesMax: asPositiveInt(s.outputBytesMax),
    scriptMatchers,
  };
}

function normalizeMatcher(value: unknown, index: number): ShellScriptMatcher {
  if (!value || typeof value !== "object") {
    throw new Error(`exec policy .shell.scriptMatchers[${index}] must be an object`);
  }
  const m = value as Record<string, unknown>;
  if (m.type !== "exact" && m.type !== "prefix" && m.type !== "regex") {
    throw new Error(
      `exec policy .shell.scriptMatchers[${index}].type must be exact|prefix|regex`,
    );
  }
  if (typeof m.value !== "string" || m.value.length === 0) {
    throw new Error(`exec policy .shell.scriptMatchers[${index}].value must be a non-empty string`);
  }
  if (m.type === "regex") {
    try {
      return { type: "regex", value: m.value, compiled: new RegExp(m.value) };
    } catch (err) {
      throw new Error(
        `exec policy .shell.scriptMatchers[${index}] bad regex: ${(err as Error).message}`,
      );
    }
  }
  return { type: m.type, value: m.value };
}

function normalizeRule(value: unknown, index: number): ExecRule {
  if (!value || typeof value !== "object") {
    throw new Error(`exec policy rule[${index}] must be an object`);
  }
  const r = value as Record<string, unknown>;
  if (typeof r.command !== "string" || r.command.trim().length === 0) {
    throw new Error(`exec policy rule[${index}].command must be a non-empty string`);
  }
  const argsMatch =
    r.argsMatch === "exact" || r.argsMatch === "prefix" ? r.argsMatch : undefined;
  const args = Array.isArray(r.args)
    ? r.args.map((a, j) => {
        if (typeof a !== "string") {
          throw new Error(`exec policy rule[${index}].args[${j}] must be a string`);
        }
        return a;
      })
    : undefined;
  if (args && !argsMatch) {
    throw new Error(`exec policy rule[${index}] sets args but no argsMatch`);
  }
  const env = Array.isArray(r.env)
    ? r.env.map((e, j) => {
        if (typeof e !== "string" || !/^[A-Z_][A-Z0-9_]*$/i.test(e)) {
          throw new Error(`exec policy rule[${index}].env[${j}] invalid var name`);
        }
        return e;
      })
    : undefined;
  const cwdRoot =
    typeof r.cwdRoot === "string" && r.cwdRoot.trim().length > 0 ? r.cwdRoot : undefined;
  return {
    command: r.command,
    args,
    argsMatch,
    env,
    cwdRoot,
    timeoutMs: asPositiveInt(r.timeoutMs),
    allowStdin: r.allowStdin === true,
  };
}

export function matchPolicy(
  policy: ExecPolicy,
  request: ExecRequest,
  resolveCommand: (cmd: string) => string | null,
): PolicyMatch {
  if (typeof request.command !== "string" || request.command.trim().length === 0) {
    return { ok: false, code: "invalid_params", message: "command is required" };
  }
  const args = Array.isArray(request.args) ? request.args.map(String) : [];

  const resolved = resolveCommand(request.command);
  if (!resolved) {
    return { ok: false, code: "not_found", message: `command not on PATH: ${request.command}` };
  }
  if (!isAbsolute(resolved)) {
    return { ok: false, code: "internal", message: "resolved command was not absolute" };
  }

  for (const rule of policy.rules) {
    if (!commandMatches(rule.command, request.command, resolved, resolveCommand)) continue;
    if (!argsMatchRule(rule, args)) continue;

    const cwdResult = resolveCwd(rule, request.cwd);
    if (!cwdResult.ok) return cwdResult;

    const envAllow = new Set(rule.env ?? []);
    const effectiveEnv: Record<string, string> = {};
    if (request.env) {
      for (const [k, v] of Object.entries(request.env)) {
        if (envAllow.has(k) && typeof v === "string") effectiveEnv[k] = v;
      }
    }
    // Always allow the env keys the rule lists, copied from the parent
    // process when the request does not override them.
    for (const k of envAllow) {
      if (!(k in effectiveEnv) && typeof process.env[k] === "string") {
        effectiveEnv[k] = process.env[k] as string;
      }
    }

    const requestedTimeout =
      typeof request.timeoutMs === "number" && Number.isFinite(request.timeoutMs)
        ? Math.max(1, Math.floor(request.timeoutMs))
        : policy.timeoutMsDefault;
    const ruleCap = rule.timeoutMs ?? policy.timeoutMsMax;
    const effectiveTimeoutMs = Math.min(requestedTimeout, ruleCap, policy.timeoutMsMax);

    const stdin =
      rule.allowStdin && typeof request.stdin === "string" ? request.stdin : undefined;
    if (!rule.allowStdin && typeof request.stdin === "string" && request.stdin.length > 0) {
      return { ok: false, code: "forbidden", message: "stdin not permitted by policy" };
    }

    return {
      ok: true,
      rule,
      resolvedCommand: resolved,
      effectiveArgs: args,
      effectiveCwd: cwdResult.cwd,
      effectiveEnv,
      effectiveTimeoutMs,
      stdin,
    };
  }
  return {
    ok: false,
    code: "forbidden",
    message: `no policy rule allows: ${request.command}${args.length ? " " + args.join(" ") : ""}`,
  };
}

function commandMatches(
  ruleCmd: string,
  requestedCmd: string,
  resolvedCmd: string,
  resolveCommand: (cmd: string) => string | null,
): boolean {
  if (isAbsolute(ruleCmd)) {
    return safeEqualPath(ruleCmd, resolvedCmd);
  }
  // Basename rules: the requested command must equal the rule basename, AND
  // resolve to the same absolute path that resolving the rule basename does.
  if (requestedCmd !== ruleCmd) return false;
  const ruleResolved = resolveCommand(ruleCmd);
  if (!ruleResolved) return false;
  return safeEqualPath(ruleResolved, resolvedCmd);
}

function safeEqualPath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

function argsMatchRule(rule: ExecRule, args: readonly string[]): boolean {
  if (!rule.args || !rule.argsMatch) return true; // any args
  const allowed = rule.args;
  if (rule.argsMatch === "exact") {
    if (allowed.length !== args.length) return false;
    return allowed.every((a, i) => a === args[i]);
  }
  // prefix
  if (allowed.length > args.length) return false;
  return allowed.every((a, i) => a === args[i]);
}

function resolveCwd(
  rule: ExecRule,
  requested: string | undefined,
): { ok: true; cwd: string | undefined } | { ok: false; code: string; message: string } {
  if (!requested) return { ok: true, cwd: undefined };
  if (!rule.cwdRoot) {
    return { ok: false, code: "forbidden", message: "policy rule does not permit a cwd" };
  }
  let resolvedCwd: string;
  let resolvedRoot: string;
  try {
    resolvedCwd = realpathSync(resolve(requested));
    resolvedRoot = realpathSync(resolve(rule.cwdRoot));
  } catch (err) {
    return { ok: false, code: "invalid_params", message: `cwd resolution failed: ${(err as Error).message}` };
  }
  const rootWithSep = resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep;
  if (resolvedCwd !== resolvedRoot && !resolvedCwd.startsWith(rootWithSep)) {
    return { ok: false, code: "forbidden", message: "cwd outside policy cwdRoot" };
  }
  return { ok: true, cwd: resolvedCwd };
}

function asPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.floor(value);
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value));
}

export type ShellRequest = {
  script: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  stdin?: string;
};

export type ShellMatch =
  | {
      ok: true;
      shell: ShellPolicy;
      interpreter: string;
      interpreterArgs: string[];
      script: string;
      effectiveCwd: string | undefined;
      effectiveEnv: Record<string, string>;
      effectiveTimeoutMs: number;
      effectiveOutputBytesMax: number;
      stdin: string | undefined;
    }
  | { ok: false; code: string; message: string };

export function matchShell(policy: ExecPolicy, request: ShellRequest): ShellMatch {
  const shell = policy.shell;
  if (!shell || !shell.enabled) {
    return { ok: false, code: "forbidden", message: "shell is not enabled in policy" };
  }
  if (typeof request.script !== "string" || request.script.length === 0) {
    return { ok: false, code: "invalid_params", message: "script is required" };
  }
  if (shell.scriptMatchers && shell.scriptMatchers.length > 0) {
    const passed = shell.scriptMatchers.some((m) => matchesScript(m, request.script));
    if (!passed) {
      return { ok: false, code: "forbidden", message: "script does not match any allowed pattern" };
    }
  }
  // cwd
  let effectiveCwd: string | undefined;
  if (request.cwd) {
    if (!shell.cwdRoot) {
      return { ok: false, code: "forbidden", message: "shell rule does not permit a cwd" };
    }
    try {
      const resolvedCwd = realpathSync(resolve(request.cwd));
      const resolvedRoot = realpathSync(resolve(shell.cwdRoot));
      const rootWithSep = resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep;
      if (resolvedCwd !== resolvedRoot && !resolvedCwd.startsWith(rootWithSep)) {
        return { ok: false, code: "forbidden", message: "cwd outside shell.cwdRoot" };
      }
      effectiveCwd = resolvedCwd;
    } catch (err) {
      return {
        ok: false,
        code: "invalid_params",
        message: `cwd resolution failed: ${(err as Error).message}`,
      };
    }
  }
  // env scrubbing
  const envAllow = new Set(shell.env);
  const effectiveEnv: Record<string, string> = {};
  if (request.env) {
    for (const [k, v] of Object.entries(request.env)) {
      if (envAllow.has(k) && typeof v === "string") effectiveEnv[k] = v;
    }
  }
  for (const k of envAllow) {
    if (!(k in effectiveEnv) && typeof process.env[k] === "string") {
      effectiveEnv[k] = process.env[k] as string;
    }
  }
  // timeout
  const requestedTimeout =
    typeof request.timeoutMs === "number" && Number.isFinite(request.timeoutMs)
      ? Math.max(1, Math.floor(request.timeoutMs))
      : policy.timeoutMsDefault;
  const shellCap = shell.timeoutMs ?? policy.timeoutMsMax;
  const effectiveTimeoutMs = Math.min(requestedTimeout, shellCap, policy.timeoutMsMax);
  const effectiveOutputBytesMax = Math.min(
    shell.outputBytesMax ?? policy.outputBytesMax,
    policy.outputBytesMax,
  );
  // stdin
  const stdin =
    shell.allowStdin && typeof request.stdin === "string" ? request.stdin : undefined;
  if (!shell.allowStdin && typeof request.stdin === "string" && request.stdin.length > 0) {
    return { ok: false, code: "forbidden", message: "stdin not permitted by shell policy" };
  }
  return {
    ok: true,
    shell,
    interpreter: shell.interpreter,
    interpreterArgs: [...shell.interpreterArgs, request.script],
    script: request.script,
    effectiveCwd,
    effectiveEnv,
    effectiveTimeoutMs,
    effectiveOutputBytesMax,
    stdin,
  };
}

function matchesScript(m: ShellScriptMatcher, script: string): boolean {
  switch (m.type) {
    case "exact":
      return script === m.value;
    case "prefix":
      return script.startsWith(m.value);
    case "regex":
      return m.compiled.test(script);
  }
}
