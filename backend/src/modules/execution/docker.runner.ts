import Docker from "dockerode";
import { containerNameForSession, legacyContainerNameForSession } from "./container-name";
export { containerNameForSession } from "./container-name";
import { logger } from "../../utils/logger";
import { env } from "../../config/env";
import { redis } from "../../utils/redis";
import { getRuntime, RuntimeId } from "./runtimes";
import { workspaceService } from "./workspace.service";

const tarStream = require("tar-stream") as { pack: () => any };

// Lazy singleton — Docker is only instantiated when a function that actually
// needs it is called. In DEMO_MODE the execution controller and terminal
// socket return early before calling any function here, so this module is
// imported but Docker() is never constructed and the missing socket never
// causes a crash.
let _docker: Docker | null = null;
function getDocker(): Docker {
  if (!_docker) _docker = new Docker();
  return _docker;
}

export interface RunningSession {
  container: Docker.Container;
  // dockerode's attach() resolves to NodeJS.ReadWriteStream, not stream.Duplex
  // (per @types/dockerode) — using Duplex here caused a structural-typing
  // mismatch at the assignment in createTerminalSession below, since
  // ReadWriteStream doesn't expose Duplex's internal-only members.
  // ReadWriteStream is all we actually use (.on, .write, .end) so it's the
  // correct, narrower type.
  stream: NodeJS.ReadWriteStream;
  /** True if this call attached to an already-running persistent container rather than creating a new one. */
  resumed: boolean;
}

const ACTIVE_SESSIONS_KEY = "terminal:active_sessions";
const terminalSessionLocks = new Map<string, Promise<void>>();

async function acquireTerminalSessionLock(sessionId: string): Promise<() => void> {
  while (true) {
    const pending = terminalSessionLocks.get(sessionId);
    if (pending) {
      await pending;
      continue;
    }

    let release!: () => void;
    const lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    terminalSessionLocks.set(sessionId, lock);

    return () => {
      if (terminalSessionLocks.get(sessionId) === lock) {
        terminalSessionLocks.delete(sessionId);
      }
      release();
    };
  }
}

// IMPORTANT SCOPE NOTE: this counter is correct for "multiple Node processes
// sharing one Docker host" (e.g. a few backend replicas on the same VM all
// talking to the same Docker daemon over the same socket). It does NOT make
// terminal sessions schedulable across multiple *hosts* — a container
// created via this host's Docker daemon is only attachable from this host's
// process. True multi-host container scheduling is a container-orchestration
// problem (Kubernetes Jobs, Nomad, ECS tasks, etc.) and is out of scope here.
export async function getActiveSessionCount(): Promise<number> {
  const val = await redis.get(ACTIVE_SESSIONS_KEY);
  return val ? parseInt(val, 10) : 0;
}

async function incrementActiveSessions(): Promise<number> {
  return redis.incr(ACTIVE_SESSIONS_KEY);
}

async function decrementActiveSessions(): Promise<void> {
  const next = await redis.decr(ACTIVE_SESSIONS_KEY);
  if (next < 0) {
    // Guard against drift from any double-decrement (e.g. a kill call that
    // races with a failed-create cleanup) — never let the counter go
    // negative, which would otherwise let unlimited sessions through.
    await redis.set(ACTIVE_SESSIONS_KEY, "0");
  }
}

interface CreateOrAttachOptions {
  sessionId: string;
  runtime: RuntimeId;
  networkEnabled: boolean;
}

/**
 * Finds an existing, still-running container for this session and attaches
 * to it (persistent workspace reconnect), or creates a fresh one if none
 * exists. Containers are NOT auto-removed on stop (unlike the old
 * disposable-per-connection design) — they're only removed by the explicit
 * idle-reaper (see workspace.reaper.ts) or an explicit "reset workspace"
 * action, since the entire point is surviving a disconnect.
 */
export async function createOrAttachTerminalSession(opts: CreateOrAttachOptions): Promise<RunningSession> {
  const releaseLock = await acquireTerminalSessionLock(opts.sessionId);

  try {
    const docker = getDocker();
    const containerName = containerNameForSession(opts.sessionId);
    // dockerode expects attach query parameters at the top level. Nesting them
    // under `_query` omits `stream=1`, causing the attach request to wait for
    // the long-running shell to exit instead of returning its live stream.
    const attachOptions = {
      stream: true,
      stdin: true,
      stdout: true,
      stderr: true,
      hijack: true,
    };

    const existing = await findOrMigrateContainer(opts.sessionId, containerName);
    if (existing) {
      const info = await existing.inspect();
      if (info.State.Running) {
        const stream = await existing.attach(attachOptions);
        await workspaceService.setContainerName(opts.sessionId, containerName);
        await incrementActiveSessions();
        logger.info(`Reattached to persistent workspace container for session ${opts.sessionId}`);
        return { container: existing, stream, resumed: true };
      }

      try {
        await existing.start();
        const stream = await existing.attach(attachOptions);
        await workspaceService.setContainerName(opts.sessionId, containerName);
        await incrementActiveSessions();
        logger.info(`Restarted stopped persistent workspace container for session ${opts.sessionId}`);
        return { container: existing, stream, resumed: true };
      } catch (err) {
        logger.warn(`Failed to restart stopped container for session ${opts.sessionId}, recreating`, err);
        await existing.remove({ force: true }).catch(() => {});
      }
    }

    const current = await getActiveSessionCount();
    if (current >= env.MAX_TERMINAL_SESSIONS) {
      throw new Error("Server at maximum terminal session capacity, try again shortly");
    }

    const runtimeDef = getRuntime(opts.runtime);
    const createOptions: Docker.ContainerCreateOptions = {
      Image: runtimeDef.image,
      name: containerName,
      Tty: true,
      OpenStdin: true,
      StdinOnce: false,
      Cmd: runtimeDef.shellCmd,
      Env: runtimeDef.env ?? [],
      HostConfig: {
        Memory: runtimeDef.memoryBytes,
        MemorySwap: runtimeDef.memoryBytes,
        NanoCpus: 500_000_000,
        NetworkMode: opts.networkEnabled ? "bridge" : "none",
        AutoRemove: false,
        ReadonlyRootfs: false,
        PidsLimit: 128,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges"],
      },
    };

    let container: Docker.Container;
    try {
      container = await docker.createContainer(createOptions);
    } catch (err) {
      const statusCode = typeof err === "object" && err !== null && "statusCode" in err
        ? Number((err as { statusCode: unknown }).statusCode)
        : 0;

      if (statusCode !== 409) throw err;

      // Another backend process may have created this deterministic
      // workspace name between our lookup and create request. Attach to that
      // container instead of failing the terminal connection.
      const racedContainer = await findContainerByName(containerName);
      if (!racedContainer) throw err;

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const state = await racedContainer.inspect();
        if (state.State.Running) {
          const stream = await racedContainer.attach(attachOptions);
          await workspaceService.setContainerName(opts.sessionId, containerName);
          await incrementActiveSessions();
          logger.info(`Attached to workspace created concurrently for session ${opts.sessionId}`);
          return { container: racedContainer, stream, resumed: true };
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      throw new Error(`Workspace container ${containerName} was created but did not start`);
    }

    try {
      await container.start();
      logger.info(`Started terminal container ${containerName}; attaching stream`);
      const stream = await container.attach(attachOptions);
      logger.info(`Attached terminal stream ${containerName}`);
      await workspaceService.setContainerName(opts.sessionId, containerName);
      await incrementActiveSessions();
      logger.info(`Created persistent workspace container for session ${opts.sessionId} (runtime=${opts.runtime})`);
      return { container, stream, resumed: false };
    } catch (err) {
      try {
        await container.remove({ force: true });
      } catch {
        // already gone
      }
      throw err;
    }
  } finally {
    releaseLock();
  }
}

async function findContainerByName(name: string): Promise<Docker.Container | null> {
  try {
    const docker = getDocker();
    const list = await docker.listContainers({ all: true, filters: JSON.stringify({ name: [name] }) });
    // Docker's name filter is a substring match, not exact — verify exact
    // match ourselves (names are prefixed with "/" in the API response).
    const match = list.find((c) => c.Names.some((n) => n === `/${name}`));
    if (!match) return null;
    return docker.getContainer(match.Id);
  } catch (err) {
    logger.error(`Failed to look up container by name ${name}`, err);
    return null;
  }
}

async function findOrMigrateContainer(sessionId: string, containerName: string): Promise<Docker.Container | null> {
  const current = await findContainerByName(containerName);
  if (current) return current;

  const legacyName = legacyContainerNameForSession(sessionId);
  if (!legacyName || legacyName === containerName) return null;

  const legacy = await findContainerByName(legacyName);
  if (!legacy) return null;

  try {
    await legacy.rename({ name: containerName });
    await workspaceService.setContainerName(sessionId, containerName);
    logger.info(`Migrated legacy workspace container for session ${sessionId}`);
    return legacy;
  } catch (error) {
    // Another backend replica may have completed the same rename first.
    const migrated = await findContainerByName(containerName);
    if (migrated) return migrated;
    throw error;
  }
}

/**
 * Ensures a persistent workspace container exists without opening a terminal
 * attachment or incrementing the active-terminal counter. HTTP Run/Install
 * actions use this path so they work even when the terminal panel was never
 * opened.
 */
export async function ensureWorkspaceContainer(opts: CreateOrAttachOptions): Promise<void> {
  const releaseLock = await acquireTerminalSessionLock(opts.sessionId);

  try {
    const docker = getDocker();
    const containerName = containerNameForSession(opts.sessionId);
    const existing = await findOrMigrateContainer(opts.sessionId, containerName);

    if (existing) {
      const info = await existing.inspect();
      if (info.State.Running) {
        await workspaceService.setContainerName(opts.sessionId, containerName);
        await workspaceService.touchLastActive(opts.sessionId);
        return;
      }

      try {
        await existing.start();
        await workspaceService.setContainerName(opts.sessionId, containerName);
        await workspaceService.touchLastActive(opts.sessionId);
        return;
      } catch (err) {
        logger.warn(`Failed to restart workspace container for session ${opts.sessionId}, recreating`, err);
        await existing.remove({ force: true }).catch(() => {});
      }
    }

    const runtimeDef = getRuntime(opts.runtime);
    const createOptions: Docker.ContainerCreateOptions = {
      Image: runtimeDef.image,
      name: containerName,
      Tty: true,
      OpenStdin: true,
      StdinOnce: false,
      Cmd: runtimeDef.shellCmd,
      Env: runtimeDef.env ?? [],
      HostConfig: {
        Memory: runtimeDef.memoryBytes,
        MemorySwap: runtimeDef.memoryBytes,
        NanoCpus: 500_000_000,
        NetworkMode: opts.networkEnabled ? "bridge" : "none",
        AutoRemove: false,
        ReadonlyRootfs: false,
        PidsLimit: 128,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges"],
      },
    };

    let container: Docker.Container;
    try {
      container = await docker.createContainer(createOptions);
    } catch (err) {
      const statusCode = typeof err === "object" && err !== null && "statusCode" in err
        ? Number((err as { statusCode: unknown }).statusCode)
        : 0;

      if (statusCode !== 409) throw err;

      const racedContainer = await findContainerByName(containerName);
      if (!racedContainer) throw err;

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const state = await racedContainer.inspect();
        if (state.State.Running) {
          await workspaceService.setContainerName(opts.sessionId, containerName);
          await workspaceService.touchLastActive(opts.sessionId);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      throw new Error(`Workspace container ${containerName} was created but did not start`);
    }

    try {
      await container.start();
      await workspaceService.setContainerName(opts.sessionId, containerName);
      await workspaceService.touchLastActive(opts.sessionId);
      logger.info(`Ensured workspace container for session ${opts.sessionId} (runtime=${opts.runtime})`);
    } catch (err) {
      await container.remove({ force: true }).catch(() => {});
      throw err;
    }
  } finally {
    releaseLock();
  }
}

export async function syncWorkspaceFiles(
  sessionId: string,
  files: Array<{ path: string; content: string }>
): Promise<void> {
  if (files.length > 500) throw new Error("Workspace contains too many files to sync at once");

  const entries = files.map((file) => {
    let relativePath = file.path.split(String.fromCharCode(92)).join("/");
    while (relativePath.startsWith("/")) relativePath = relativePath.slice(1);
    const segments = relativePath.split("/");
    if (!relativePath || segments.some((part) => !part || part === "." || part === "..")) {
      throw new Error(`Invalid workspace path: ${file.path}`);
    }
    return { name: relativePath, content: Buffer.from(file.content, "utf8") };
  });

  const totalBytes = entries.reduce((total, entry) => total + entry.content.byteLength, 0);
  if (totalBytes > 20 * 1024 * 1024) {
    throw new Error("Workspace files exceed the 20 MB execution sync limit");
  }

  const config = await workspaceService.getOrCreate(sessionId);
  await ensureWorkspaceContainer({
    sessionId,
    runtime: config.runtime,
    networkEnabled: config.networkEnabled,
  });
  if (entries.length === 0) return;

  const containerName = containerNameForSession(sessionId);
  const container = await findContainerByName(containerName);
  if (!container) throw new Error("No active workspace container for this session.");

  const info = await container.inspect();
  if (!info.State.Running) throw new Error("Workspace container is not running.");

  const pack = tarStream.pack();
  const archive = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    pack.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    pack.once("error", reject);
    pack.once("end", () => resolve(Buffer.concat(chunks)));

    for (const entry of entries) {
      pack.entry({ name: entry.name, mode: 0o644 }, entry.content);
    }
    pack.finalize();
  });

  await container.putArchive(archive, { path: "/workspace" });
}

export async function resizeTerminal(container: Docker.Container, cols: number, rows: number): Promise<void> {
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) {
    return;
  }
  await container.resize({ w: Math.floor(cols), h: Math.floor(rows) });
}

/**
 * Detaches from a persistent workspace's container WITHOUT killing it — the
 * normal path on a client disconnect, since the whole point is the
 * container survives to be reattached later. The active-session counter is
 * still decremented because it tracks *connections*, not containers.
 */
export async function detachTerminalSession(): Promise<void> {
  await decrementActiveSessions();
}

/** Actually stops and removes a workspace's container — used by the idle reaper and explicit "reset workspace". */
export async function destroyWorkspaceContainer(sessionId: string): Promise<void> {
  const containerName = containerNameForSession(sessionId);
  const container = await findContainerByName(containerName);
  if (!container) return;

  try {
    await container.kill().catch(() => {
      // already stopped — fine, proceed to remove
    });
    await container.remove({ force: true });
    logger.info(`Destroyed persistent workspace container for session ${sessionId}`);
  } catch (err) {
    logger.warn(`Failed to destroy workspace container for session ${sessionId}`, err);
  }
}

/**
 * Runs a one-off command inside a session's running workspace container
 * (used for the "Run file" and "Install packages" actions) and streams
 * output back via callback. Does not replace or interfere with the
 * interactive shell stream — uses Docker `exec`, a separate process inside
 * the same container/namespace.
 */
export async function execInWorkspace(
  sessionId: string,
  command: string[],
  onOutput: (chunk: Buffer) => void
): Promise<{ exitCode: number }> {
  const containerName = containerNameForSession(sessionId);
  const container = await findContainerByName(containerName);
  if (!container) {
    throw new Error("No active workspace container for this session.");
  }

  const info = await container.inspect();
  if (!info.State.Running) {
    throw new Error("Workspace container is not running.");
  }

  const exec = await container.exec({
    Cmd: command,
    AttachStdout: true,
    AttachStderr: true,
    Tty: true,
    WorkingDir: "/workspace",
  });

  const stream = await exec.start({ hijack: true, stdin: false, _body: {} } as any);

  return new Promise((resolve, reject) => {
    stream.on("data", (chunk: Buffer) => onOutput(chunk));
    stream.on("error", reject);
    stream.on("end", async () => {
      try {
        const inspectResult = await exec.inspect();
        resolve({ exitCode: inspectResult.ExitCode ?? 0 });
      } catch (err) {
        reject(err);
      }
    });
  });
}
