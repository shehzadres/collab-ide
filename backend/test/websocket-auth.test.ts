import test from "node:test";
import assert from "node:assert/strict";
import { createWebSocketProtocols, extractWebSocketToken } from "../src/utils/websocket-auth";

test("encodes and extracts a bearer token without placing it in the URL", () => {
  const token = "eyJhbGciOiJIUzI1NiJ9.payload.signature";
  const protocols = createWebSocketProtocols(token);
  assert.equal(protocols[0], "collab-ide");
  assert.match(protocols[1], /^auth\.[A-Za-z0-9_-]+$/);
  assert.equal(extractWebSocketToken(protocols.join(", ")), token);
});

test("accepts Node header arrays and rejects missing or malformed auth protocols", () => {
  const protocols = createWebSocketProtocols("sample-token");
  assert.equal(extractWebSocketToken(protocols), "sample-token");
  assert.equal(extractWebSocketToken("collab-ide"), null);
  assert.equal(extractWebSocketToken("collab-ide, auth.***"), null);
  assert.equal(extractWebSocketToken(undefined), null);
});

test("rejects oversized encoded bearer tokens", () => {
  const huge = "a".repeat(20_000);
  assert.equal(extractWebSocketToken(`auth.${huge}`), null);
});
