import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import WebSocket from "ws";

import {
  buildDeviceAuthPayloadV3,
  isFrame,
  PROTOCOL_MIN,
  PROTOCOL_VERSION,
  type AnyFrame,
  type ConnectParams,
  type EventFrame,
  type ReqFrame,
  type ResFrame,
} from "./protocol.js";
import {
  loadOrCreateIdentity,
  publicKeyBase64Url,
  signPayload,
  type DeviceIdentity,
} from "./identity.js";

export type GatewayClientOptions = {
  url: string;
  identityPath?: string;
  clientId?: string;
  clientVersion?: string;
  displayName?: string;
  nodeId?: string;
  role?: string;
  scopes?: string[];
  caps?: string[];
  commands?: string[];
  auth?: {
    token?: string;
    bootstrapToken?: string;
    deviceToken?: string;
    password?: string;
  };
  onEvent?: (event: EventFrame) => void | Promise<void>;
  onClose?: (code: number, reason: string) => void;
  onError?: (err: Error) => void;
  reconnect?: boolean;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  signal?: AbortSignal;
};

type Pending = {
  resolve: (frame: ResFrame) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

const CONNECT_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 30_000;

export class GatewayClient {
  private ws: WebSocket | undefined;
  private pending = new Map<string, Pending>();
  private connectNonce: string | undefined;
  private connectResolve: ((ok: boolean) => void) | undefined;
  private readonly identity: DeviceIdentity;
  private stopped = false;

  constructor(private readonly opts: GatewayClientOptions) {
    this.identity = loadOrCreateIdentity(opts.identityPath);
  }

  get deviceId(): string {
    return this.identity.deviceId;
  }

  async run(): Promise<void> {
    const base = this.opts.reconnectBaseMs ?? 1000;
    const max = this.opts.reconnectMaxMs ?? 30_000;
    let attempt = 0;
    while (!this.stopped && !this.opts.signal?.aborted) {
      try {
        await this.connectOnce();
        attempt = 0; // reset backoff after a clean session
      } catch (err) {
        this.opts.onError?.(err instanceof Error ? err : new Error(String(err)));
        if (!this.opts.reconnect) throw err;
      }
      if (!this.opts.reconnect || this.stopped) break;
      const wait = Math.min(max, base * 2 ** Math.min(attempt, 6));
      attempt += 1;
      try {
        await delay(wait, undefined, { signal: this.opts.signal });
      } catch {
        break;
      }
    }
  }

  stop(): void {
    this.stopped = true;
    try {
      this.ws?.close(1000, "client stop");
    } catch {
      // ignore
    }
  }

  async sendRequest(method: string, params?: unknown): Promise<ResFrame> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("gateway client not connected");
    }
    const id = randomUUID();
    const frame: ReqFrame = { type: "req", id, method, params };
    const pending = new Promise<ResFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`request ${method} timed out`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
    });
    this.ws.send(JSON.stringify(frame));
    return pending;
  }

  private async connectOnce(): Promise<void> {
    // Match upstream openclaw's payload cap so large node.invoke results (e.g.
    // screen snapshots, large stdout from system.run) don't get rejected by
    // the ws library's default 1 MiB limit.
    const ws = new WebSocket(this.opts.url, { maxPayload: 25 * 1024 * 1024 });
    this.ws = ws;

    const settled = new Promise<void>((resolveSession, rejectSession) => {
      let helloOk = false;
      let aborted = false;

      const abort = (reason: string): void => {
        if (aborted) return;
        aborted = true;
        try {
          ws.close(1000, "client abort");
        } catch {
          // ignore
        }
        rejectSession(new Error(reason));
      };

      this.opts.signal?.addEventListener("abort", () => abort("aborted"), { once: true });

      ws.once("open", () => {
        // Wait for the connect.challenge event before sending the signed connect.
      });

      ws.on("message", (data) => {
        let frame: AnyFrame;
        try {
          const parsed = JSON.parse(String(data));
          if (!isFrame(parsed)) return;
          frame = parsed as AnyFrame;
        } catch {
          return;
        }
        if (frame.type === "event") {
          if (frame.event === "connect.challenge") {
            const payload = frame.payload as { nonce?: unknown } | undefined;
            const nonce = typeof payload?.nonce === "string" ? payload.nonce.trim() : "";
            if (!nonce) {
              abort("connect.challenge missing nonce");
              return;
            }
            this.connectNonce = nonce;
            this.sendConnect()
              .then(() => {
                helloOk = true;
                resolveSession();
              })
              .catch((err) => abort((err as Error).message));
            return;
          }
          this.opts.onEvent?.(frame);
          return;
        }
        if (frame.type === "res") {
          const p = this.pending.get(frame.id);
          if (p) {
            clearTimeout(p.timer);
            this.pending.delete(frame.id);
            p.resolve(frame);
          }
        }
      });

      ws.once("error", (err) => {
        if (!helloOk) abort(err.message);
        else this.opts.onError?.(err);
      });

      ws.once("close", (code, reasonBuf) => {
        const reason = reasonBuf.toString("utf8");
        for (const [id, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error(`connection closed (${code})`));
          this.pending.delete(id);
        }
        if (!helloOk) abort(`closed before hello-ok (${code} ${reason})`);
        else {
          this.opts.onClose?.(code, reason);
          resolveSession();
        }
      });

      const challengeTimer = setTimeout(() => {
        if (!this.connectNonce) abort("connect challenge timeout");
      }, CONNECT_TIMEOUT_MS);
      ws.once("close", () => clearTimeout(challengeTimer));
    });

    await settled;
  }

  private async sendConnect(): Promise<void> {
    const nonce = this.connectNonce;
    if (!nonce) throw new Error("internal: connect nonce missing");

    const clientId = this.opts.clientId ?? "node-host";
    const clientMode = "node";
    const role = this.opts.role ?? "node";
    const scopes = this.opts.scopes ?? ["node.invoke"];
    const platform = process.platform;
    const deviceFamily = os.hostname();
    const signedAtMs = Date.now();
    const token = this.opts.auth?.token ?? this.opts.auth?.bootstrapToken ?? null;

    const payload = buildDeviceAuthPayloadV3({
      deviceId: this.identity.deviceId,
      clientId,
      clientMode,
      role,
      scopes,
      signedAtMs,
      token,
      nonce,
      platform,
      deviceFamily,
    });
    const signature = signPayload(this.identity, payload);

    const params: ConnectParams = {
      minProtocol: PROTOCOL_MIN,
      maxProtocol: PROTOCOL_VERSION,
      client: {
        id: clientId,
        displayName: this.opts.displayName,
        version: this.opts.clientVersion ?? "0.1.0",
        platform,
        deviceFamily,
        mode: clientMode,
      },
      caps: this.opts.caps ?? [],
      commands: this.opts.commands,
      role,
      scopes,
      device: {
        id: this.identity.deviceId,
        publicKey: publicKeyBase64Url(this.identity),
        signature,
        signedAt: signedAtMs,
        nonce,
      },
      auth: this.opts.auth,
    };

    const res = await this.sendRequest("connect", params);
    if (!res.ok) {
      const e = res.error;
      const code = e?.code ?? "unknown";
      const message = e?.message ?? "(no message)";
      const details = e?.details !== undefined ? ` details=${JSON.stringify(e.details)}` : "";
      throw new Error(`connect rejected by gateway: ${code}: ${message}${details}`);
    }
  }
}
