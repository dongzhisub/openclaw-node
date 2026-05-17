import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type {
  EventFrame,
  NodeInvokeRequestPayload,
  NodeInvokeResultParams,
} from "./protocol.js";
import { ExecForbiddenError, ExecHost } from "./exec/run.js";
import type { ExecRequest, ShellRequest } from "./exec/policy.js";
import { notify as defaultNotify, type NotifyFn, type NotifyParams } from "./system-notify.js";

const execFileP = promisify(execFile);

export type NodeInvokeHandler = (
  params: unknown,
  ctx: { command: string; nodeId: string; signal: AbortSignal },
) => Promise<unknown>;

export type DispatcherOptions = {
  execHost?: ExecHost;
  /** Disable system.shell even if the policy enables it. CLI --no-shell. */
  disableShell?: boolean;
  /** Override the OS-notify implementation; tests inject a mock. */
  notify?: NotifyFn;
};

export class NodeInvokeDispatcher {
  private readonly handlers = new Map<string, NodeInvokeHandler>();

  constructor(opts: DispatcherOptions = {}) {
    this.register("system.which", async (params) => {
      const command =
        typeof params === "object" && params && "command" in params
          ? String((params as { command: unknown }).command ?? "")
          : "";
      if (!command.trim()) {
        throw new InvokeError("invalid_params", "system.which requires { command: string }");
      }
      return resolveWhich(command.trim());
    });

    const notifyImpl = opts.notify ?? defaultNotify;
    this.register("system.notify", async (params) => {
      if (!params || typeof params !== "object") {
        throw new InvokeError("invalid_params", "system.notify requires an object body");
      }
      try {
        return await notifyImpl(params as NotifyParams);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Distinguish user error ("missing title/body") from environment error
        // ("notify-send not installed", "osascript timeout").
        if (/title or body/i.test(message)) {
          throw new InvokeError("invalid_params", message);
        }
        if (/not supported on/i.test(message)) {
          throw new InvokeError("not_implemented", message);
        }
        throw new InvokeError("notify_failed", message);
      }
    });

    if (opts.execHost) {
      const exec = opts.execHost;
      this.register("system.run", async (params, ctx) => {
        if (!params || typeof params !== "object") {
          throw new InvokeError("invalid_params", "system.run requires an object body");
        }
        try {
          return await exec.run(params as ExecRequest, ctx.signal);
        } catch (err) {
          if (err instanceof ExecForbiddenError) {
            throw new InvokeError(err.code, err.message);
          }
          throw err;
        }
      });

      // Three-layer disable for system.shell:
      //   1. exec host present (i.e. an exec policy was loaded)
      //   2. policy.shell.enabled === true
      //   3. opts.disableShell !== true (CLI --no-shell kill switch)
      if (exec.policy.shell?.enabled && !opts.disableShell) {
        this.register("system.shell", async (params, ctx) => {
          if (!params || typeof params !== "object") {
            throw new InvokeError("invalid_params", "system.shell requires an object body");
          }
          try {
            return await exec.runShell(params as ShellRequest, ctx.signal);
          } catch (err) {
            if (err instanceof ExecForbiddenError) {
              throw new InvokeError(err.code, err.message);
            }
            throw err;
          }
        });
      }
    }
  }

  register(command: string, handler: NodeInvokeHandler): void {
    this.handlers.set(command, handler);
  }

  registered(): string[] {
    return [...this.handlers.keys()];
  }

  async handleEvent(
    event: EventFrame,
    nodeId: string,
  ): Promise<NodeInvokeResultParams | undefined> {
    if (event.event !== "node.invoke.request") return undefined;
    const payload = event.payload as NodeInvokeRequestPayload | undefined;
    if (!payload || typeof payload.id !== "string" || typeof payload.command !== "string") {
      return undefined;
    }
    const handler = this.handlers.get(payload.command);
    if (!handler) {
      return {
        id: payload.id,
        nodeId,
        ok: false,
        error: { code: "unknown_command", message: `unknown command: ${payload.command}` },
      };
    }

    const params =
      typeof payload.paramsJSON === "string" && payload.paramsJSON.length > 0
        ? safeParse(payload.paramsJSON)
        : undefined;

    const controller = new AbortController();
    const timer =
      typeof payload.timeoutMs === "number" && payload.timeoutMs > 0
        ? setTimeout(() => controller.abort(), payload.timeoutMs)
        : undefined;

    try {
      const result = await handler(params, {
        command: payload.command,
        nodeId,
        signal: controller.signal,
      });
      return { id: payload.id, nodeId, ok: true, payload: result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = err instanceof InvokeError ? err.code : "handler_error";
      return { id: payload.id, nodeId, ok: false, error: { code, message } };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export class InvokeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

async function resolveWhich(command: string): Promise<{ path: string | null }> {
  const tool = process.platform === "win32" ? "where" : "which";
  try {
    const { stdout } = await execFileP(tool, [command], { timeout: 5000 });
    const first = stdout.split(/\r?\n/).find((line) => line.trim().length > 0);
    return { path: first ? first.trim() : null };
  } catch {
    return { path: null };
  }
}
