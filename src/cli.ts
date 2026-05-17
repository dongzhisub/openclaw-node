import { runNodeHost } from "./runner.js";

const HELP = `openclaw-node — standalone openclaw node host

Connects to a remote openclaw gateway over WebSocket and exposes a local
command surface. No upstream \`openclaw\` CLI install required.

Usage:
  openclaw-node --host <gateway-host> [options]

Required:
  --host <host>                Gateway WebSocket host

Options:
  --port <port>                Gateway WebSocket port (default 18789)
  --tls                        Connect with wss:// instead of ws://
  --tls-fingerprint <sha256>   Pin expected gateway TLS cert fingerprint (Phase 3)
  --node-id <id>               Override the node id reported to the gateway
  --display-name <name>        Display name shown in the gateway node list
  --identity-path <path>       Where to persist the device keypair
                               (default ~/.openclaw-node/identity.json)
  --exec-policy <path>         Enable system.run with this policy file
                               (deny-all if omitted)
  --no-shell                   Force-disable system.shell even if the
                               policy enables it (kill switch)
  --auth-token <token>         Auth token for the gateway, if required
  --bootstrap-token <token>    Bootstrap token for first-pair flows
  --no-reconnect               Exit instead of auto-reconnecting on close
  -h, --help                   Show this help

Environment:
  OPENCLAW_NODE_GATEWAY_HOST   Default for --host
  OPENCLAW_NODE_GATEWAY_PORT   Default for --port
  OPENCLAW_NODE_AUTH_TOKEN     Default for --auth-token
  OPENCLAW_NODE_BOOTSTRAP      Default for --bootstrap-token
  OPENCLAW_NODE_IDENTITY       Default for --identity-path
  OPENCLAW_NODE_EXEC_POLICY    Default for --exec-policy

On first connect the gateway queues a device pairing request. Approve it
from the gateway host:

  openclaw devices list
  openclaw devices approve <requestId>
`;

type ParsedFlags = {
  host?: string;
  port?: number;
  tls?: boolean;
  tlsFingerprint?: string;
  nodeId?: string;
  displayName?: string;
  identityPath?: string;
  execPolicy?: string;
  noShell?: boolean;
  authToken?: string;
  bootstrapToken?: string;
  noReconnect?: boolean;
  help?: boolean;
};

function parseArgs(argv: readonly string[]): ParsedFlags {
  const out: ParsedFlags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = (): string => {
      const v = argv[i + 1];
      if (v === undefined) {
        throw new Error(`Missing value for ${a}`);
      }
      i += 1;
      return v;
    };
    switch (a) {
      case "-h":
      case "--help":
        out.help = true;
        break;
      case "--host":
        out.host = next();
        break;
      case "--port": {
        const v = Number(next());
        if (!Number.isInteger(v) || v <= 0 || v > 65535) {
          throw new Error(`--port must be an integer 1-65535`);
        }
        out.port = v;
        break;
      }
      case "--tls":
        out.tls = true;
        break;
      case "--tls-fingerprint":
        out.tlsFingerprint = next();
        break;
      case "--node-id":
        out.nodeId = next();
        break;
      case "--display-name":
        out.displayName = next();
        break;
      case "--identity-path":
        out.identityPath = next();
        break;
      case "--exec-policy":
        out.execPolicy = next();
        break;
      case "--no-shell":
        out.noShell = true;
        break;
      case "--auth-token":
        out.authToken = next();
        break;
      case "--bootstrap-token":
        out.bootstrapToken = next();
        break;
      case "--no-reconnect":
        out.noReconnect = true;
        break;
      default:
        throw new Error(`Unknown argument: ${a}`);
    }
  }
  return out;
}

export async function main(argv: readonly string[]): Promise<void> {
  let flags: ParsedFlags;
  try {
    flags = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n\n${HELP}`);
    process.exit(2);
    return;
  }

  if (flags.help) {
    process.stdout.write(HELP);
    return;
  }

  const host = flags.host ?? process.env.OPENCLAW_NODE_GATEWAY_HOST;
  if (!host) {
    process.stderr.write(`--host is required (or set OPENCLAW_NODE_GATEWAY_HOST)\n\n${HELP}`);
    process.exit(2);
    return;
  }

  const portEnv = process.env.OPENCLAW_NODE_GATEWAY_PORT;
  const port = flags.port ?? (portEnv ? Number(portEnv) : undefined);

  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    const result = await runNodeHost({
      gatewayHost: host,
      gatewayPort: port,
      gatewayTls: flags.tls,
      gatewayTlsFingerprint: flags.tlsFingerprint,
      nodeId: flags.nodeId,
      displayName: flags.displayName,
      identityPath: flags.identityPath ?? process.env.OPENCLAW_NODE_IDENTITY,
      execPolicyPath: flags.execPolicy ?? process.env.OPENCLAW_NODE_EXEC_POLICY,
      disableShell: flags.noShell,
      authToken: flags.authToken ?? process.env.OPENCLAW_NODE_AUTH_TOKEN,
      bootstrapToken: flags.bootstrapToken ?? process.env.OPENCLAW_NODE_BOOTSTRAP,
      noReconnect: flags.noReconnect,
      signal: controller.signal,
    });
    process.exit(result.exitCode);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
