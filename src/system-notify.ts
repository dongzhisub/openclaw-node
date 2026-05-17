import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export type NotifyParams = {
  title?: string;
  body?: string;
  sound?: string;
  priority?: "passive" | "active" | "timeSensitive";
  delivery?: "system" | "overlay" | "auto";
};

export type NotifyResult = {
  delivered: boolean;
  method: "osascript" | "notify-send" | "noop";
};

export type NotifyFn = (params: NotifyParams) => Promise<NotifyResult>;

export async function notify(p: NotifyParams): Promise<NotifyResult> {
  const title = (p.title ?? "").trim();
  const body = (p.body ?? "").trim();
  if (!title && !body) {
    throw new Error("system.notify requires at least one of title or body");
  }
  if (process.platform === "darwin") {
    return await macNotify(title, body, p.sound);
  }
  if (process.platform === "linux") {
    return await linuxNotify(title, body);
  }
  // Windows OS notifications need WinRT/BurntToast and I don't have a way to
  // verify it here. Surface a clear not_implemented to the caller instead of
  // shipping untested code that pretends to work.
  throw new Error(`system.notify not supported on ${process.platform}`);
}

function escapeAppleString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function macNotify(
  title: string,
  body: string,
  sound: string | undefined,
): Promise<NotifyResult> {
  // Use osascript's `display notification` — no shell, args passed via -e.
  // Strings are AppleScript double-quoted; we escape backslashes and quotes.
  const parts: string[] = [];
  parts.push(`display notification "${escapeAppleString(body || title)}"`);
  if (title) {
    parts.push(`with title "${escapeAppleString(title)}"`);
  }
  if (typeof sound === "string" && sound.trim()) {
    parts.push(`sound name "${escapeAppleString(sound.trim())}"`);
  }
  await execFileP("osascript", ["-e", parts.join(" ")], { timeout: 5_000 });
  return { delivered: true, method: "osascript" };
}

async function linuxNotify(title: string, body: string): Promise<NotifyResult> {
  // notify-send <summary> [body] — args, no shell. Requires libnotify-bin.
  const args = title ? [title, body] : [body];
  await execFileP("notify-send", args, { timeout: 5_000 });
  return { delivered: true, method: "notify-send" };
}
