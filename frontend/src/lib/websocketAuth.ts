export function createWebSocketAuthProtocols(token: string): string[] {
  const encoded = btoa(token)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");

  return ["collab-ide", `auth.${encoded}`];
}
