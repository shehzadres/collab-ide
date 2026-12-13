const AUTH_PROTOCOL_PREFIX = "auth.";
const MAX_ENCODED_TOKEN_LENGTH = 16_384;

export function extractWebSocketToken(header: string | string[] | undefined): string | null {
  const values = Array.isArray(header) ? header : typeof header === "string" ? header.split(",") : [];
  const protocol = values.map((value) => value.trim()).find((value) => value.startsWith(AUTH_PROTOCOL_PREFIX));
  if (!protocol) return null;

  const encoded = protocol.slice(AUTH_PROTOCOL_PREFIX.length);
  if (!encoded || encoded.length > MAX_ENCODED_TOKEN_LENGTH || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    return null;
  }

  try {
    const base64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const token = Buffer.from(padded, "base64").toString("utf8");
    return token && token.length <= 8192 ? token : null;
  } catch {
    return null;
  }
}

export function createWebSocketProtocols(token: string): string[] {
  const encoded = Buffer.from(token, "utf8").toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
  return ["collab-ide", `${AUTH_PROTOCOL_PREFIX}${encoded}`];
}
