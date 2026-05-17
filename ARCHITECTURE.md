# Architecture — @dongzhisub/openclaw-node

Standalone openclaw node host. **Zero runtime dep on `openclaw`.** Speaks the
gateway WebSocket wire protocol directly.

## Module layout

```
src/
├── protocol.ts        — wire frame types + buildDeviceAuthPayloadV3 (mirrors
│                        openclaw/src/gateway/protocol/* and
│                        openclaw/src/gateway/device-auth.ts)
├── identity.ts        — ed25519 keypair generation + load/save + payload
│                        signing (sha256-of-raw-public-key deviceId)
├── gateway-client.ts  — WebSocket client: two-leg connect handshake,
│                        request/response correlation, event dispatch,
│                        reconnect with backoff
├── exec/
│   ├── policy.ts      — allowlist loading, normalization, ExecRule + ShellPolicy
│   │                    matching (matchPolicy, matchShell), regex compile-time
│   └── run.ts         — ExecHost: no-shell spawn, env/cwd/timeout/output
│                        guardrails, AbortSignal → SIGKILL. Shared
│                        spawnCaptured() helper used by both run() and
│                        runShell(); the latter spawns the interpreter
│                        directly with shell:false.
├── handlers.ts        — NodeInvokeDispatcher (system.which, system.notify,
│                        system.run when an ExecHost is provided,
│                        system.shell when policy.shell.enabled and
│                        disableShell is not set)
├── system-notify.ts   — OS notification via osascript (darwin) or
│                        notify-send (linux); win32 throws not_implemented
├── runner.ts          — wires client + dispatcher, public runNodeHost()
├── cli.ts             — arg parsing, signal handling, exit codes
└── index.ts           — public API surface
```

External deps at runtime: **`ws` only**.

## Wire-protocol contract

Mirrors `openclaw/src/gateway/protocol/` at commit `d74a12264a`
(`PROTOCOL_VERSION = 3`). The minimum-viable connect flow:

```
node                                                gateway
 │                                                     │
 ├──── WebSocket open ws://host:port ────────────────► │
 │                                                     │
 │ ◄─── event: connect.challenge { nonce }  ────────── │
 │                                                     │
 │      payload = buildDeviceAuthPayloadV3({           │
 │        deviceId, clientId, clientMode, role,        │
 │        scopes, signedAtMs, token, nonce,            │
 │        platform, deviceFamily })                    │
 │      signature = ed25519.sign(payload)              │
 │                                                     │
 ├──── req: connect {                                  │
 │       minProtocol:3, maxProtocol:3,                 │
 │       client, role:"node", scopes,                  │
 │       device:{ id, publicKey, signature,            │
 │                signedAt, nonce }                    │
 │     } ───────────────────────────────────────────►  │
 │                                                     │
 │ ◄─── res: { ok:true, payload: HelloOk } ─────────── │
 │                                                     │
 │      session loop:                                  │
 │ ◄──── event: node.invoke.request { id, command,     │
 │              paramsJSON, timeoutMs } ─────────────  │
 │                                                     │
 ├──── req: node.invoke.result { id, ok, payload }  ─► │
```

Frame validation is opportunistic (`isFrame()` checks the discriminator). We
do not run the full Typebox/AJV schema — we trust the gateway, which already
enforces it on its side. Trade-off: smaller bundle, but malformed gateway
events get silently dropped instead of throwing.

## Boundary discipline

This package is a **clean-room reimplementation** of openclaw's gateway client
contract — it copies the wire format, not the code. That means:

- Zero deep imports into `openclaw/src/**`. No coupling to the upstream
  refactor cadence.
- No need for maintainer approval on the `src/gateway/protocol/` or
  `src/plugin-sdk/` boundaries (CLAUDE.md restrictions apply to people
  *editing* those, not consumers of the wire format).
- Drift risk: if upstream bumps `PROTOCOL_VERSION` from 3 to 4 with breaking
  changes, this package must follow. See Phase 5 below.

The only shared concept is the **wire format** (frame shapes, signing payload
construction). Both sides need to agree on it; one breaks, both break.

## Phased roadmap

### Phase 1 — standalone wire client (DONE)

- ed25519 identity persisted at `~/.openclaw-node/identity.json` (mode 0600)
- Two-leg `connect` handshake with v3 signed device payload
- Request/response correlation by `id`
- Event dispatch (`node.invoke.request` → `node.invoke.result`)
- Exponential backoff reconnect (1s → 30s)
- Built-in commands: `system.info`, `system.which`

### Phase 2 — `system.run` + allowlist (DONE)

**What shipped:** `src/exec/policy.ts` + `src/exec/run.ts` + dispatcher
integration. `system.run` is registered **only** when the operator passes
`--exec-policy <path>` (or sets `OPENCLAW_NODE_EXEC_POLICY`).

**Approach taken:** option (3) from the original menu — explicit allowlist,
deny-by-default. We did *not* port `openclaw/src/infra/exec-*` to keep this
work in-scope and to avoid forking security-critical upstream code.

**Guarantees:**

- `child_process.spawn` with `shell: false` (never `sh -c` / `exec`).
- Command resolution canonicalized via `realpath` on both sides of the match.
- Env is empty by default; per-rule `env: [...]` allowlist for passthrough.
- `cwd` rejected unless rule has `cwdRoot` and the resolved cwd is inside it.
- Timeout enforced via `setTimeout(() => child.kill("SIGKILL"))`. Effective =
  `min(request, rule, policyMax)`. Defaults: 30s / 5min ceiling.
- Per-stream output capped (default 1 MiB), `result.truncated: true` flagged.
- `stdin` only honored when `allowStdin: true` on the matched rule.
- AbortSignal (from gateway cancel) → `SIGKILL`.

**What we did NOT do (deferred):**

- **Approval binding** (`src/infra/system-run-approval-binding.ts`). Upstream
  binds each exec to a concrete file operand so a TOCTOU rename can't escape
  approval. To match that semantic we'd need to vendor the binding code +
  the approval store; left for a future phase if/when maintainers approve
  extracting them as `@openclaw/exec-host`.
- **Safe-bin runtime policy** (`src/infra/exec-safe-bin-runtime-policy.ts`).
  Upstream has per-binary policies for interpreters (python/node/bash) that
  detect inline-eval and require a concrete script operand. Our allowlist
  approach is coarser — operators are responsible for not allowlisting
  interpreters with arbitrary args.
- **CODEOWNERS-protected files were NOT touched** in the openclaw repo.

### Phase 2b — `system.shell` with three-layer disable (DONE)

`system.shell` is the dangerous primitive `system.run` was designed *not* to
be — it deliberately invokes an interpreter with a single script argument.
Disable controls:

1. **Default off.** If no `--exec-policy` is given, `system.shell` is not
   registered at all.
2. **Policy must opt in.** `policy.shell.enabled === true` with an absolute
   `interpreter` path. Matchers compiled at policy load time so bad regex
   fails immediately.
3. **CLI kill switch.** `--no-shell` (or `disableShell: true` in the
   programmatic API) wins even if the policy enables it. This lets operators
   ship a shared policy file and gate shell per-deployment.

Shell shares `system.run`'s spawn/timeout/output/AbortSignal logic via a
single `ExecHost.spawnCaptured()` helper. The only behavior unique to shell
is that we `spawn(interpreter, [...interpreterArgs, script])` directly with
`shell: false` — Node never invokes a shell on our behalf; we explicitly
invoke the interpreter.

### Phase 3 — TLS fingerprint pinning

`--tls-fingerprint` is currently parsed but not enforced. Upstream uses a
`tls.checkServerIdentity` override + a `secureContext` hook. Port that pattern
once we move past the MVP.

### Phase 4 — Optional capability plugins

Browser/canvas/camera surfaces are heavy and only useful on some nodes.
Expose them as **optional peer dependencies** that users install when needed:

```
npm i -g @dongzhisub/openclaw-node @dongzhisub/openclaw-node-browser
```

Each plugin registers its own handlers via `NodeInvokeDispatcher.register()`.

### Phase 5 — Protocol parity

Track upstream `PROTOCOL_VERSION` bumps. Two failure modes:

1. **Additive** (new optional fields, new events): no action needed; we ignore
   what we don't understand.
2. **Breaking** (renamed fields, new required fields, new connect-challenge
   format): the gateway will refuse our connect frame. Bump our
   `PROTOCOL_VERSION`, update `buildDeviceAuthPayloadV3` to match, ship a new
   release.

Subscribe to upstream `src/gateway/protocol/index.ts` changes via the
`openclaw/openclaw` repo (CODEOWNERS file lists the protocol owners).

## Drift detection

Recommended: add a CI job that runs once a week against a known-good gateway
docker image (when one exists upstream) and verifies the handshake still
succeeds. Falls back to a release smoke test in `pnpm test:docker:live-gateway`
on the openclaw side once we coordinate with the maintainers.

## Why not just publish openclaw smaller

We considered re-exporting from `openclaw` (the Option A wrapper). Three
reasons it failed:

1. `runNodeHost` lives at `openclaw/src/node-host/runner.ts`, which is not in
   the openclaw package's `exports` map. Deep-importing `openclaw/dist/...`
   would break on any internal refactor.
2. Installing the full `openclaw` CLI on every node defeats the point — same
   disk and install footprint.
3. The Phase 2 work (`system.run` + approvals) is the actual hard part, and
   it's the same work whether we wrap or implement from scratch. Implementing
   gives us a clean place to land it.
