import { describe, it, expect } from "vitest";

import { buildDeviceAuthPayloadV3, isFrame, PROTOCOL_VERSION } from "../src/protocol.js";

describe("PROTOCOL_VERSION", () => {
  it("matches openclaw gateway protocol version 3", () => {
    expect(PROTOCOL_VERSION).toBe(3);
  });
});

describe("buildDeviceAuthPayloadV3", () => {
  it("produces the canonical pipe-joined v3 format with all fields", () => {
    const payload = buildDeviceAuthPayloadV3({
      deviceId: "abc123",
      clientId: "openclaw-node",
      clientMode: "node",
      role: "node",
      scopes: ["node.invoke", "node.read"],
      signedAtMs: 1_700_000_000_000,
      token: "tok",
      nonce: "n-1",
      platform: "linux",
      deviceFamily: "build-host",
    });
    expect(payload).toBe(
      [
        "v3",
        "abc123",
        "openclaw-node",
        "node",
        "node",
        "node.invoke,node.read",
        "1700000000000",
        "tok",
        "n-1",
        "linux",
        "build-host",
      ].join("|"),
    );
  });

  it("normalizes null/undefined platform and deviceFamily to empty strings", () => {
    const payload = buildDeviceAuthPayloadV3({
      deviceId: "d",
      clientId: "c",
      clientMode: "node",
      role: "node",
      scopes: [],
      signedAtMs: 1,
      nonce: "n",
    });
    // scopes-empty → empty slot; token undefined → empty slot;
    // platform/deviceFamily undefined → empty slots
    expect(payload).toBe(["v3", "d", "c", "node", "node", "", "1", "", "n", "", ""].join("|"));
  });

  it("trims whitespace-only metadata to empty string", () => {
    const payload = buildDeviceAuthPayloadV3({
      deviceId: "d",
      clientId: "c",
      clientMode: "node",
      role: "node",
      scopes: ["s"],
      signedAtMs: 5,
      nonce: "n",
      platform: "   ",
      deviceFamily: "  host  ",
    });
    expect(payload.endsWith("|n||host")).toBe(true);
  });

  it("treats null token the same as missing token", () => {
    const a = buildDeviceAuthPayloadV3({
      deviceId: "d",
      clientId: "c",
      clientMode: "node",
      role: "node",
      scopes: [],
      signedAtMs: 1,
      nonce: "n",
      token: null,
    });
    const b = buildDeviceAuthPayloadV3({
      deviceId: "d",
      clientId: "c",
      clientMode: "node",
      role: "node",
      scopes: [],
      signedAtMs: 1,
      nonce: "n",
    });
    expect(a).toBe(b);
  });

  it("ASCII-lowercases platform and deviceFamily so signers and verifiers agree", () => {
    // Mirrors gateway upstream device-metadata-normalization.ts. A mixed-case
    // hostname like LPT004150 must be lowercased before signing.
    const payload = buildDeviceAuthPayloadV3({
      deviceId: "d",
      clientId: "c",
      clientMode: "node",
      role: "node",
      scopes: [],
      signedAtMs: 1,
      nonce: "n",
      platform: "Linux",
      deviceFamily: "LPT004150",
    });
    expect(payload.endsWith("|linux|lpt004150")).toBe(true);
  });
});

describe("isFrame", () => {
  it("accepts req/res/event frames", () => {
    expect(isFrame({ type: "req", id: "1", method: "x" })).toBe(true);
    expect(isFrame({ type: "res", id: "1", ok: true })).toBe(true);
    expect(isFrame({ type: "event", event: "x" })).toBe(true);
  });

  it("rejects non-frame values", () => {
    expect(isFrame(null)).toBe(false);
    expect(isFrame(undefined)).toBe(false);
    expect(isFrame("req")).toBe(false);
    expect(isFrame({})).toBe(false);
    expect(isFrame({ type: "nope" })).toBe(false);
    expect(isFrame({ type: 1 })).toBe(false);
  });
});
