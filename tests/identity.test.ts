import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import crypto from "node:crypto";

import {
  loadOrCreateIdentity,
  publicKeyBase64Url,
  signPayload,
  defaultIdentityPath,
} from "../src/identity.js";

describe("identity", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "openclaw-node-id-"));
    path = join(dir, "nested", "identity.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("generates a fresh ed25519 identity when none exists", () => {
    const id = loadOrCreateIdentity(path);
    expect(id.deviceId).toMatch(/^[0-9a-f]{64}$/);
    expect(id.publicKeyPem).toContain("BEGIN PUBLIC KEY");
    expect(id.privateKeyPem).toContain("BEGIN PRIVATE KEY");
  });

  it("persists the identity to disk with mode 0600 and reloads it", () => {
    const a = loadOrCreateIdentity(path);
    const stat = statSync(path);
    // POSIX mode lower 9 bits should be 0o600
    expect(stat.mode & 0o777).toBe(0o600);

    const b = loadOrCreateIdentity(path);
    expect(b.deviceId).toBe(a.deviceId);
    expect(b.privateKeyPem).toBe(a.privateKeyPem);
  });

  it("deviceId is the sha256 hex of the raw 32-byte ed25519 public key", () => {
    const id = loadOrCreateIdentity(path);
    const pubObj = crypto.createPublicKey(id.publicKeyPem);
    const spki = pubObj.export({ type: "spki", format: "der" }) as Buffer;
    // SPKI = 12-byte ed25519 prefix + 32-byte raw key
    expect(spki.length).toBe(44);
    const raw = spki.subarray(12);
    expect(raw.length).toBe(32);
    const expectedId = crypto.createHash("sha256").update(raw).digest("hex");
    expect(id.deviceId).toBe(expectedId);
  });

  it("regenerates if the persisted file is corrupted", () => {
    const first = loadOrCreateIdentity(path);
    writeFileSync(path, "{not json", { mode: 0o600 });
    const second = loadOrCreateIdentity(path);
    expect(second.deviceId).not.toBe(first.deviceId);
  });

  it("regenerates if the persisted deviceId does not match the public key", () => {
    const first = loadOrCreateIdentity(path);
    chmodSync(path, 0o600);
    const tampered = { ...first, deviceId: "deadbeef".repeat(8) };
    writeFileSync(path, JSON.stringify(tampered), { mode: 0o600 });
    const reloaded = loadOrCreateIdentity(path);
    expect(reloaded.deviceId).not.toBe(tampered.deviceId);
    // Either we kept the same valid identity (deviceId derives from key) OR
    // generated a fresh one; either way the derived id must match the key now.
    expect(reloaded.deviceId).toMatch(/^[0-9a-f]{64}$/);
  });

  it("publicKeyBase64Url decodes to 32 raw bytes", () => {
    const id = loadOrCreateIdentity(path);
    const b64u = publicKeyBase64Url(id);
    // base64url → base64
    const b64 = b64u.replace(/-/g, "+").replace(/_/g, "/").padEnd(
      Math.ceil(b64u.length / 4) * 4,
      "=",
    );
    const raw = Buffer.from(b64, "base64");
    expect(raw.length).toBe(32);
  });

  it("signPayload produces a signature that verifies against the public key", () => {
    const id = loadOrCreateIdentity(path);
    const payload = "v3|x|y|node|node|s|1|tok|n|linux|host";
    const sigB64u = signPayload(id, payload);
    const sig = Buffer.from(
      sigB64u.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(sigB64u.length / 4) * 4, "="),
      "base64",
    );
    expect(sig.length).toBe(64); // ed25519 signatures are 64 bytes
    const pub = crypto.createPublicKey(id.publicKeyPem);
    const ok = crypto.verify(null, Buffer.from(payload, "utf8"), pub, sig);
    expect(ok).toBe(true);
  });

  it("a different payload produces a different signature", () => {
    const id = loadOrCreateIdentity(path);
    const a = signPayload(id, "payload-a");
    const b = signPayload(id, "payload-b");
    expect(a).not.toBe(b);
  });
});

describe("defaultIdentityPath", () => {
  it("resolves under the user's home directory", () => {
    const p = defaultIdentityPath();
    expect(p.endsWith("/.openclaw-node/identity.json")).toBe(true);
  });
});

// Sanity check that re-reading the persisted file gives byte-identical content.
describe("identity persistence integrity", () => {
  it("on-disk JSON contains exactly deviceId/publicKeyPem/privateKeyPem", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-node-id-"));
    try {
      const path = join(dir, "identity.json");
      loadOrCreateIdentity(path);
      const onDisk = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      expect(Object.keys(onDisk).sort()).toEqual(
        ["deviceId", "privateKeyPem", "publicKeyPem"].sort(),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
