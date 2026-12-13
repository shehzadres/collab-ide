import test from "node:test";
import assert from "node:assert/strict";
import { hashRefreshToken } from "../src/utils/refresh-token";

test("refresh token hashes are deterministic SHA-256 hex digests", () => {
  const hash = hashRefreshToken("opaque-refresh-token");
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(hash, hashRefreshToken("opaque-refresh-token"));
});

test("different refresh tokens produce different stored values", () => {
  assert.notEqual(hashRefreshToken("token-one"), hashRefreshToken("token-two"));
});

test("stored refresh token value is not the original bearer token", () => {
  const token = "eyJhbGciOiJIUzI1NiJ9.example.signature";
  assert.notEqual(hashRefreshToken(token), token);
});
