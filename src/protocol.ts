// Wire-protocol types for the openclaw gateway WebSocket protocol.
// Mirrors src/gateway/protocol/schema/frames.ts (PROTOCOL_VERSION = 3).
// Kept narrow: only the fields a node host actually reads or writes.

export const PROTOCOL_VERSION = 3;
export const PROTOCOL_MIN = 3;

export type ClientInfo = {
  id: string;
  displayName?: string;
  version: string;
  platform: string;
  deviceFamily?: string;
  mode: string;
  instanceId?: string;
};

export type DeviceSignature = {
  id: string;
  publicKey: string;
  signature: string;
  signedAt: number;
  nonce: string;
};

export type ConnectAuth = {
  token?: string;
  bootstrapToken?: string;
  deviceToken?: string;
  password?: string;
};

export type ConnectParams = {
  minProtocol: number;
  maxProtocol: number;
  client: ClientInfo;
  caps?: string[];
  commands?: string[];
  permissions?: Record<string, boolean>;
  pathEnv?: string;
  role?: string;
  scopes?: string[];
  device?: DeviceSignature;
  auth?: ConnectAuth;
  locale?: string;
  userAgent?: string;
};

export type ReqFrame = {
  type: "req";
  id: string;
  method: string;
  params?: unknown;
};

export type ResFrame = {
  type: "res";
  id: string;
  ok: boolean;
  payload?: unknown;
  error?: {
    code: string;
    message: string;
    details?: unknown;
    retryable?: boolean;
    retryAfterMs?: number;
  };
};

export type EventFrame = {
  type: "event";
  event: string;
  payload?: unknown;
  seq?: number;
  stateVersion?: unknown;
};

export type AnyFrame = ReqFrame | ResFrame | EventFrame;

export type NodeInvokeRequestPayload = {
  id: string;
  nodeId: string;
  command: string;
  paramsJSON?: string;
  timeoutMs?: number;
  idempotencyKey?: string;
};

export type NodeInvokeResultParams = {
  id: string;
  nodeId: string;
  ok: boolean;
  payload?: unknown;
  payloadJSON?: string;
  error?: { code?: string; message?: string };
};

/**
 * Build the v3 device-auth payload that the connect signature covers.
 * Mirrors src/gateway/device-auth.ts buildDeviceAuthPayloadV3 exactly so the
 * gateway can verify our signature.
 */
export function buildDeviceAuthPayloadV3(params: {
  deviceId: string;
  clientId: string;
  clientMode: string;
  role: string;
  scopes: string[];
  signedAtMs: number;
  token?: string | null;
  nonce: string;
  platform?: string | null;
  deviceFamily?: string | null;
}): string {
  const scopes = params.scopes.join(",");
  const token = params.token ?? "";
  const platform = normalizeMetadata(params.platform);
  const deviceFamily = normalizeMetadata(params.deviceFamily);
  return [
    "v3",
    params.deviceId,
    params.clientId,
    params.clientMode,
    params.role,
    scopes,
    String(params.signedAtMs),
    token,
    params.nonce,
    platform,
    deviceFamily,
  ].join("|");
}

function normalizeMetadata(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  // Match upstream src/gateway/device-metadata-normalization.ts: the auth
  // payload deterministically ASCII-lowercases platform and deviceFamily so
  // signers and verifiers across runtimes (TS/Swift/Kotlin) agree on the bytes.
  return trimmed.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

export function isFrame(value: unknown): value is AnyFrame {
  if (!value || typeof value !== "object") return false;
  const t = (value as { type?: unknown }).type;
  return t === "req" || t === "res" || t === "event";
}
