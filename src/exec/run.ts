import { spawn, execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

import {
  loadPolicy,
  matchPolicy,
  matchShell,
  type ExecPolicy,
  type ExecRequest,
  type ShellRequest,
} from "./policy.js";

const execFileP = promisify(execFile);

export type RunResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
};

export type ExecHostOptions = {
  policy: ExecPolicy;
  /**
   * Override the PATH lookup used to resolve command names. Mainly for tests.
   */
  resolveCommand?: (cmd: string) => string | null;
};

export class ExecHost {
  constructor(private readonly opts: ExecHostOptions) {}

  static load(policyPath: string | undefined): ExecHost {
    return new ExecHost({ policy: loadPolicy(policyPath) });
  }

  get policy(): ExecPolicy {
    return this.opts.policy;
  }

  async run(request: ExecRequest, signal?: AbortSignal): Promise<RunResult> {
    const resolveCommand = this.opts.resolveCommand ?? defaultResolveCommand;
    const match = matchPolicy(this.opts.policy, request, resolveCommand);
    if (!match.ok) {
      throw new ExecForbiddenError(match.code, match.message);
    }
    return await this.spawnCaptured({
      command: match.resolvedCommand,
      args: match.effectiveArgs,
      cwd: match.effectiveCwd,
      env: match.effectiveEnv,
      timeoutMs: match.effectiveTimeoutMs,
      outputBytesMax: this.opts.policy.outputBytesMax,
      stdin: match.stdin,
      signal,
    });
  }

  async runShell(request: ShellRequest, signal?: AbortSignal): Promise<RunResult> {
    const match = matchShell(this.opts.policy, request);
    if (!match.ok) {
      throw new ExecForbiddenError(match.code, match.message);
    }
    return await this.spawnCaptured({
      command: match.interpreter,
      args: match.interpreterArgs,
      cwd: match.effectiveCwd,
      env: match.effectiveEnv,
      timeoutMs: match.effectiveTimeoutMs,
      outputBytesMax: match.effectiveOutputBytesMax,
      stdin: match.stdin,
      signal,
    });
  }

  private async spawnCaptured(args: {
    command: string;
    args: string[];
    cwd: string | undefined;
    env: Record<string, string>;
    timeoutMs: number;
    outputBytesMax: number;
    stdin: string | undefined;
    signal: AbortSignal | undefined;
  }): Promise<RunResult> {
    const started = Date.now();
    const cap = args.outputBytesMax;
    let truncated = false;
    return await new Promise<RunResult>((resolveP, rejectP) => {
      const child = spawn(args.command, args.args, {
        cwd: args.cwd,
        env: args.env,
        stdio: [args.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });

      const stdoutBufs: Buffer[] = [];
      const stderrBufs: Buffer[] = [];
      let stdoutLen = 0;
      let stderrLen = 0;

      const appendCapped = (buf: Buffer, bufs: Buffer[], curLen: number): number => {
        if (curLen >= cap) {
          truncated = true;
          return curLen;
        }
        const remaining = cap - curLen;
        if (buf.length > remaining) {
          bufs.push(buf.subarray(0, remaining));
          truncated = true;
          return cap;
        }
        bufs.push(buf);
        return curLen + buf.length;
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutLen = appendCapped(chunk, stdoutBufs, stdoutLen);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrLen = appendCapped(chunk, stderrBufs, stderrLen);
      });

      if (args.stdin !== undefined && child.stdin) {
        child.stdin.end(args.stdin);
      }

      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, args.timeoutMs);

      const onAbort = (): void => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      };
      args.signal?.addEventListener("abort", onAbort, { once: true });

      child.once("error", (err) => {
        clearTimeout(timer);
        args.signal?.removeEventListener("abort", onAbort);
        rejectP(err);
      });

      child.once("close", (code, sig) => {
        clearTimeout(timer);
        args.signal?.removeEventListener("abort", onAbort);
        resolveP({
          exitCode: code,
          signal: sig,
          stdout: Buffer.concat(stdoutBufs).toString("utf8"),
          stderr: Buffer.concat(stderrBufs).toString("utf8"),
          truncated,
          durationMs: Date.now() - started,
        });
      });
    });
  }
}

export class ExecForbiddenError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

let resolveCacheTtl = 0;
let resolveCache: Map<string, string | null> | undefined;

function defaultResolveCommand(cmd: string): string | null {
  if (cmd.includes("/") || cmd.includes("\\")) {
    // Absolute or relative path — trust the caller; spawn will fail otherwise.
    return cmd;
  }
  const now = Date.now();
  if (!resolveCache || now > resolveCacheTtl) {
    resolveCache = new Map();
    resolveCacheTtl = now + 5_000;
  }
  if (resolveCache.has(cmd)) return resolveCache.get(cmd) ?? null;

  const found = resolveOnPath(cmd);
  resolveCache.set(cmd, found);
  return found;
}

function resolveOnPath(cmd: string): string | null {
  try {
    const tool = process.platform === "win32" ? "where" : "which";
    const out = execFileSync(tool, [cmd], {
      stdio: ["ignore", "pipe", "ignore"],
    }).toString();
    const first = out.split(/\r?\n/).find((line) => line.trim().length > 0);
    return first ? first.trim() : null;
  } catch {
    return null;
  }
}

export async function asyncResolveCommand(cmd: string): Promise<string | null> {
  if (cmd.includes("/") || cmd.includes("\\")) return cmd;
  try {
    const tool = process.platform === "win32" ? "where" : "which";
    const { stdout } = await execFileP(tool, [cmd], { timeout: 5000 });
    const first = stdout.split(/\r?\n/).find((line) => line.trim().length > 0);
    return first ? first.trim() : null;
  } catch {
    return null;
  }
}
