# @dongzhisub/openclaw-node

Standalone **openclaw node host** — installable independently on any PC
(macOS/Linux/Windows). Connects to a remote **openclaw gateway** over
WebSocket and exposes a local command surface.

**Zero dependency on the upstream `openclaw` CLI.** Speaks the gateway wire
protocol (version 3) directly.

## What it does

A node host is a peripheral. The gateway sends `node.invoke.request` events;
the node host runs them locally and replies with `node.invoke.result`.

Built-in commands:

| Command | Default | Description |
|---------|---------|-------------|
| `system.which` | enabled | Resolves a binary on `$PATH` |
| `system.notify` | enabled (darwin/linux) | Sends an OS notification via `osascript` (mac) or `notify-send` (linux); throws `not_implemented` on Windows |
| `system.run` | **deny-all** unless `--exec-policy` is given | Spawns a binary with strict allowlist + timeout + output cap |
| `system.shell` | **off** — needs `--exec-policy` + `policy.shell.enabled` + not `--no-shell` | Runs a script through an allowlisted interpreter (sh/bash) |

## Install

```bash
npm i -g @dongzhisub/openclaw-node
```

That's it — no other installs needed on the node machine.

## Run

```bash
openclaw-node --host gateway.example.com --port 18789 --tls \
  --display-name "Build Node 1"
```

| Flag | Description |
|------|-------------|
| `--host <host>` | Gateway WebSocket host (required) |
| `--port <port>` | Gateway WebSocket port (default `18789`) |
| `--tls` | Use `wss://` |
| `--tls-fingerprint <sha256>` | Pin gateway TLS cert fingerprint (Phase 3) |
| `--node-id <id>` | Override the node id reported to the gateway |
| `--display-name <name>` | Display name shown in the gateway node list |
| `--identity-path <path>` | Override `~/.openclaw-node/identity.json` |
| `--exec-policy <path>` | Enable `system.run` with this allowlist file |
| `--no-shell` | Force-disable `system.shell` even if the policy enables it |
| `--auth-token <token>` | Auth token (if your gateway requires one) |
| `--bootstrap-token <token>` | Bootstrap token for first-pair flows |
| `--no-reconnect` | Exit instead of auto-reconnecting on close |
| `-h`, `--help` | Show help |

Environment overrides: `OPENCLAW_NODE_GATEWAY_HOST`,
`OPENCLAW_NODE_GATEWAY_PORT`, `OPENCLAW_NODE_AUTH_TOKEN`,
`OPENCLAW_NODE_BOOTSTRAP`, `OPENCLAW_NODE_IDENTITY`.

On first connect, the gateway will queue a **device pairing request**. Approve
it on the gateway host:

```bash
openclaw devices list
openclaw devices approve <requestId>
```

## `system.run` and the exec policy

`system.run` is **off by default**. To enable it, pass `--exec-policy
<path-to-policy.json>` (or set `OPENCLAW_NODE_EXEC_POLICY`). The policy is an
explicit allowlist; anything not matched is rejected.

Example policy:

```json
{
  "timeoutMsDefault": 30000,
  "timeoutMsMax": 300000,
  "outputBytesMax": 1048576,
  "rules": [
    {
      "command": "git",
      "args": ["status"],
      "argsMatch": "prefix",
      "env": ["HOME", "PATH"],
      "cwdRoot": "/srv/repos",
      "timeoutMs": 10000
    },
    {
      "command": "/usr/bin/uname",
      "args": ["-a"],
      "argsMatch": "exact"
    }
  ]
}
```

Rule semantics:

- `command` is matched by basename (resolved through `$PATH` at request time)
  **or** by absolute path. Both sides are canonicalized via `realpath` to
  defeat symlink/`$PATH` tricks.
- `args` + `argsMatch`:
  - `"exact"` — the request's args must equal the rule's args.
  - `"prefix"` — the rule's args must be a prefix of the request's args.
  - omitted — any args are allowed (use sparingly).
- `env` — allowlist of env var names. Anything else is dropped; if the
  request supplies a value for an allowed key it overrides the parent
  process's value, otherwise we copy from `process.env`.
- `cwdRoot` — if set, the request's `cwd` must be inside this directory (after
  `realpath`). If omitted, `cwd` requests are rejected.
- `timeoutMs` — per-rule cap. Effective timeout =
  `min(request.timeoutMs, rule.timeoutMs, policy.timeoutMsMax)`.
- `allowStdin: true` — required to accept `request.stdin`. Default false.

Security guarantees:

- **No shell.** `child_process.spawn` with `shell: false` always. Never
  `sh -c`. Argument injection isn't possible because args are an array.
- **No env passthrough by default.** Empty env unless a rule declares an
  `env` allowlist.
- **Output cap.** Per-stream limit (default 1 MiB); `result.truncated: true`
  when hit.
- **Timeout always enforced.** Default 30s, hard ceiling 5min, policy ceiling
  wins if lower.
- **SIGKILL on AbortSignal** (so gateway cancel kills the child).

## `system.shell` (off by default)

Three independent layers must all clear for `system.shell` to register:

1. **An exec policy is loaded** (`--exec-policy <path>`).
2. **The policy enables shell** (`policy.shell.enabled: true`) and declares an
   absolute interpreter path.
3. **The CLI did NOT pass `--no-shell`**. This flag is a kill switch — operators
   can ship a policy that defines shell and still gate it per-deployment.

If any layer is missing, the dispatcher never registers the command and the
gateway gets `unknown_command` if it tries to call it.

Example policy with shell enabled:

```json
{
  "shell": {
    "enabled": true,
    "interpreter": "/bin/sh",
    "interpreterArgs": ["-c"],
    "env": ["PATH", "HOME"],
    "cwdRoot": "/srv/repos",
    "timeoutMs": 30000,
    "allowStdin": false,
    "scriptMatchers": [
      { "type": "prefix", "value": "git " },
      { "type": "regex",  "value": "^echo " }
    ]
  }
}
```

Shell semantics:

- `interpreter` **must be absolute** and is invoked directly via
  `spawn(interpreter, [...interpreterArgs, script])` with `shell: false`.
  We never let Node spawn a shell — we spawn the interpreter and pass the
  script as a single argument, so there's no nested shell evaluation.
- `scriptMatchers` — if present, the request's `script` string must satisfy
  at least one. Match types: `exact`, `prefix`, `regex` (compiled at policy
  load time; bad regex fails immediately, not at request time).
- All `system.run` guardrails apply: env allowlist, cwdRoot pinning, timeout
  clamping, output cap, stdin gating, AbortSignal → SIGKILL.

Runtime kill switch:

```bash
openclaw-node --host gateway --exec-policy policy.json --no-shell
```

The startup banner reports the exact shell status:

```
shell=enabled via /bin/sh
shell=disabled (policy)
shell=disabled (--no-shell, policy would have enabled)
```

Shell is genuinely the dangerous primitive: a single permissive
`scriptMatchers` entry (or no matchers at all) gives the gateway full shell
access on the node. Keep matchers tight, prefer `system.run` where you can
express the call as `(binary, args[])`.

On first run, `@dongzhisub/openclaw-node` generates an ed25519 keypair and stores it at
`~/.openclaw-node/identity.json` (mode `0600`). The SHA-256 fingerprint of the
public key is your **deviceId** — this is what the gateway identifies the node
by. Delete the file to rotate the identity (you'll need to re-approve pairing
on the gateway).

The wire protocol matches openclaw's `buildDeviceAuthPayloadV3` exactly so the
gateway verifies our signature.

## Programmatic use

```ts
import { runNodeHost, NodeInvokeDispatcher } from "@dongzhisub/openclaw-node";

const ctrl = new AbortController();
process.on("SIGINT", () => ctrl.abort());

const { exitCode } = await runNodeHost({
  gatewayHost: "gateway.example.com",
  gatewayPort: 18789,
  gatewayTls: true,
  displayName: "Build Node 1",
  signal: ctrl.signal,
});
process.exit(exitCode);
```

Register custom commands:

```ts
import { GatewayClient, NodeInvokeDispatcher } from "@dongzhisub/openclaw-node";

const dispatcher = new NodeInvokeDispatcher();
dispatcher.register("myapp.ping", async (params) => ({ pong: Date.now() }));

const client = new GatewayClient({
  url: "wss://gateway.example.com:18789",
  role: "node",
  scopes: ["node.invoke"],
  caps: ["node.invoke"],
  commands: dispatcher.registered(),
  onEvent: async (event) => {
    const result = await dispatcher.handleEvent(event, client.deviceId);
    if (result) await client.sendRequest("node.invoke.result", result);
  },
});
await client.run();
```

## Status

| Phase | Status | Description |
|-------|--------|-------------|
| 1 — standalone wire client | **shipped** | ed25519 identity, v3 handshake, request/response correlation, `system.info` + `system.which` |
| 2 — `system.run` + allowlist | **shipped** | Deny-by-default `system.run` with no-shell exec, env scrub, cwdRoot pinning, timeout, output cap |
| 2b — `system.shell` | **shipped** | Opt-in shell via `policy.shell.enabled` + `--no-shell` kill switch + script matchers |
| 3 — TLS fingerprint pinning | planned | Currently flag accepted but not enforced |
| 4 — Browser/canvas plugins | planned | Optional peer-dep plugin loading |
| 5 — Subprotocol parity | ongoing | Track openclaw protocol bumps |

See `ARCHITECTURE.md` for the full plan.

## License

MIT.
