import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  getRuntime,
  isValidRuntimeId,
  listRuntimes,
} from "../src/modules/execution/runtimes";
import { containerNameForSession, legacyContainerNameForSession } from "../src/modules/execution/container-name";

test("registers all four supported execution runtimes", () => {
  assert.deepEqual(
    listRuntimes().map((runtime) => runtime.id).sort(),
    ["go", "node", "python", "shell"]
  );
});

test("builds workspace-scoped commands for each runtime", () => {
  assert.deepEqual(getRuntime("node").runCommand("src/index.js"), [
    "node",
    "/workspace/src/index.js",
  ]);
  assert.deepEqual(getRuntime("python").runCommand("main.py"), [
    "python3",
    "/workspace/main.py",
  ]);
  assert.deepEqual(getRuntime("go").runCommand("cmd/app/main.go"), [
    "go",
    "run",
    "/workspace/cmd/app/main.go",
  ]);
  assert.deepEqual(getRuntime("shell").runCommand("scripts/check.sh"), [
    "/bin/sh",
    "/workspace/scripts/check.sh",
  ]);
});

test("rejects workspace path traversal and malformed paths", () => {
  for (const path of [
    "../secrets.txt",
    "src/../../secrets.txt",
    "src//main.js",
    "src/./main.js",
    "",
  ]) {
    assert.throws(
      () => getRuntime("node").runCommand(path),
      /Invalid workspace file path/
    );
  }
});

test("validates runtime identifiers and falls back to shell for unknown values", () => {
  assert.equal(isValidRuntimeId("node"), true);
  assert.equal(isValidRuntimeId("python"), true);
  assert.equal(isValidRuntimeId("ruby"), false);
  assert.equal(getRuntime("unknown" as never).id, "shell");
});

test("generates collision-resistant container names from the full session id", () => {
  const first = containerNameForSession("tenant/session");
  const second = containerNameForSession("tenantsession");
  assert.notEqual(first, second);
  assert.equal(first, containerNameForSession("tenant/session"));
  assert.match(first, /^ws-[a-zA-Z0-9_-]+-[a-f0-9]{24}$/);
});

test("migrates only unambiguous legacy session names", () => {
  assert.equal(legacyContainerNameForSession("lowercase-session_123"), "ws-lowercase-session_123");
  assert.equal(legacyContainerNameForSession("session/123"), null);
  assert.equal(legacyContainerNameForSession("A-session"), null);
  assert.equal(legacyContainerNameForSession("x".repeat(65)), null);
});

test("allocates enough bounded memory for Go compilation", () => {
  assert.equal(getRuntime("go").memoryBytes, 512 * 1024 * 1024);
  assert.deepEqual(getRuntime("go").env, ["GOMAXPROCS=1", "GOFLAGS=-p=1", "GOGC=50"]);
  assert.equal(getRuntime("node").memoryBytes, 256 * 1024 * 1024);
  assert.equal(getRuntime("python").memoryBytes, 256 * 1024 * 1024);
});
