import os from "node:os";

import { GatewayClient } from "./gateway-client.js";
import { NodeInvokeDispatcher } from "./handlers.js";
import { ExecHost } from "./exec/run.js";

export type NodeHostOptions = {
  /** Gateway WebSocket host (e.g. "gateway.example.com"). */
  gatewayHost: string;
  /** Gateway WebSocket port. Defaults to 18789. */
  gatewayPort?: number;
  /** Use wss:// instead of ws://. */
  gatewayTls?: boolean;
  /** Expected SHA-256 fingerprint of the gateway TLS cert (hex). Phase 3. */
  gatewayTlsFingerprint?: string;
  /** Optional node id override. By default the persisted device id is used. */
  nodeId?: string;
  /** Display name shown in the gateway node list. */
  displayName?: string;
  /** Path to persist the ed25519 device identity (default ~/.openclaw-node/identity.json). */
  identityPath?: string;
  /** Auth token if the gateway requires one. */
  authToken?: string;
  /** Bootstrap token for first-pairing flows. */
  bootstrapToken?: string;
  /** Path to the exec policy JSON. If omitted, system.run is not registered. */
  execPolicyPath?: string;
  /** Force-disable system.shell even if the policy enables it (--no-shell). */
  disableShell?: boolean;
  /** Disable auto-reconnect (default: enabled). */
  noReconnect?: boolean;
  /** AbortSignal to stop the node host. */
  signal?: AbortSignal;
};

export type NodeHostResult = {
  /** Process-style exit code. 0 = clean stop, non-zero = error. */
  exitCode: number;
};

const DEFAULT_PORT = 18789;
const PACKAGE_VERSION = "0.1.0";

/**
 * Run the openclaw node host: connects to a remote gateway over WebSocket,
 * registers as role:"node", and dispatches incoming `node.invoke.request`
 * events to the local handler registry. Resolves when the signal aborts or
 * after a fatal error if reconnect is disabled.
 */
export async function runNodeHost(opts: NodeHostOptions): Promise<NodeHostResult> {
  if (!opts.gatewayHost?.trim()) {
    throw new Error("runNodeHost: gatewayHost is required");
  }

  const scheme = opts.gatewayTls ? "wss" : "ws";
  const url = `${scheme}://${opts.gatewayHost}:${opts.gatewayPort ?? DEFAULT_PORT}`;
  const execHost = opts.execPolicyPath ? ExecHost.load(opts.execPolicyPath) : undefined;
  const dispatcher = new NodeInvokeDispatcher({
    execHost,
    disableShell: opts.disableShell,
  });
  const displayName = opts.displayName?.trim() || os.hostname() || "openclaw-node";

  let client!: GatewayClient;
  client = new GatewayClient({
    url,
    identityPath: opts.identityPath,
    clientId: "openclaw-node",
    clientVersion: PACKAGE_VERSION,
    displayName,
    role: "node",
    scopes: ["node.invoke"],
    caps: ["node.invoke"],
    commands: dispatcher.registered(),
    auth: {
      token: opts.authToken,
      bootstrapToken: opts.bootstrapToken,
    },
    reconnect: !opts.noReconnect,
    signal: opts.signal,
    onEvent: async (event) => {
      const result = await dispatcher.handleEvent(event, opts.nodeId ?? client.deviceId);
      if (!result) return;
      try {
        await client.sendRequest("node.invoke.result", result);
      } catch (err) {
        process.stderr.write(
          `node.invoke.result failed: ${(err as Error).message}\n`,
        );
      }
    },
    onClose: (code, reason) => {
      process.stderr.write(`gateway closed: ${code}${reason ? ` ${reason}` : ""}\n`);
    },
    onError: (err) => {
      process.stderr.write(`gateway error: ${err.message}\n`);
    },
  });

  process.stderr.write(
    `openclaw-node v${PACKAGE_VERSION}\n` +
      `  url=${url}\n` +
      `  deviceId=${client.deviceId}\n` +
      `  displayName=${displayName}\n` +
      `  commands=${dispatcher.registered().join(", ")}\n` +
      (execHost
        ? `  exec-policy=${opts.execPolicyPath} (${execHost.policy.rules.length} rules)\n` +
          `  shell=${describeShellStatus(execHost.policy.shell, opts.disableShell)}\n`
        : `  exec-policy=<none>; system.run disabled\n`),
  );

  try {
    await client.run();
    return { exitCode: 0 };
  } catch (err) {
    process.stderr.write(`node host stopped: ${(err as Error).message}\n`);
    return { exitCode: 1 };
  }
}

function describeShellStatus(
  shell: { enabled: boolean; interpreter?: string } | undefined,
  disabled: boolean | undefined,
): string {
  if (!shell || !shell.enabled) return "disabled (policy)";
  if (disabled) return "disabled (--no-shell, policy would have enabled)";
  return `enabled via ${shell.interpreter ?? "<unknown>"}`;
}
