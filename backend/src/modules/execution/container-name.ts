import { createHash } from "node:crypto";

function sanitizeSessionId(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "session";
}

export function containerNameForSession(sessionId: string): string {
  const readable = sanitizeSessionId(sessionId);
  const identity = createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 24);
  return `ws-${readable}-${identity}`;
}

export function legacyContainerNameForSession(sessionId: string): string | null {
  if (!/^[a-z0-9_-]{1,64}$/.test(sessionId)) return null;
  return `ws-${sessionId}`;
}
