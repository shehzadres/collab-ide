import { WebSocketServer, WebSocket } from "ws";
import { IncomingMessage } from "http";
import { Server as HttpServer } from "http";
import {
  createOrAttachTerminalSession,
  resizeTerminal,
  detachTerminalSession,
  RunningSession,
} from "../modules/execution/docker.runner";
import { workspaceService } from "../modules/execution/workspace.service";
import { TerminalClientMessage } from "../modules/execution/execution.types";
import { sessionsService } from "../modules/sessions/sessions.service";
import { verifyAccessToken } from "../utils/jwt";
import { extractWebSocketToken } from "../utils/websocket-auth";
import { logger } from "../utils/logger";
import { env } from "../config/env";
import { permissionsService } from "../modules/permissions/permissions.service";
import { onMembershipChanged } from "../modules/permissions/membership.events";

const sessions = new Map<WebSocket, RunningSession>();
const activeTerminalConnections = new Map<WebSocket, { sessionId: string; userId: string }>();
const MAX_INPUT_BYTES = 64 * 1024;

onMembershipChanged((sessionId, userId) => {
  for (const [socket, connection] of activeTerminalConnections) {
    if (
      connection.sessionId === sessionId &&
      connection.userId === userId &&
      socket.readyState === WebSocket.OPEN
    ) {
      socket.close(1008, "session membership changed");
    }
  }
});

export function attachTerminalSocket(httpServer: HttpServer, path = "/terminal") {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_INPUT_BYTES,
    handleProtocols: (protocols) => protocols.has("collab-ide") ? "collab-ide" : false,
  });

  httpServer.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith(path)) return;

    // In demo mode, reject terminal WebSocket upgrades gracefully before any
    // Docker interaction — the frontend checks env.DEMO_MODE and hides the
    // terminal panel entirely, so this is a belt-and-suspenders guard.
    if (env.DEMO_MODE) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nX-Demo-Mode: true\r\n\r\n");
      socket.destroy();
      return;
    }

    const token = extractWebSocketToken(req.headers["sec-websocket-protocol"]);

    try {
      if (!token) throw new Error("Missing token");
      verifyAccessToken(token);
    } catch {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", async (ws: WebSocket, req: IncomingMessage) => {
    logger.info("Terminal WebSocket connection accepted");
    const url = new URL(req.url || "", "http://localhost");
    const sessionId = url.searchParams.get("sessionId");

    let connectedUserId = "";
    if (!sessionId || sessionId.length > 128) {
      ws.send(JSON.stringify({ type: "exit", code: 1 }));
      ws.close();
      return;
    }

    try {
      const token = extractWebSocketToken(req.headers["sec-websocket-protocol"]) || "";
      const payload = verifyAccessToken(token);
      connectedUserId = payload.userId;
      await permissionsService.ensureMembership(sessionId, payload.userId, "VIEWER");
      await permissionsService.requireRole(sessionId, payload.userId, "EDITOR");
    } catch (error) {
      logger.warn("Terminal access denied for session " + sessionId, error);
      ws.send(JSON.stringify({ type: "exit", code: 1, message: "Editor access is required to use the terminal" }));
      ws.close(1008, "insufficient session role");
      return;
    }
    activeTerminalConnections.set(ws, { sessionId, userId: connectedUserId });
    let closed = false;
    let running: RunningSession | null = null;
    let idleTimer: NodeJS.Timeout | null = null;

    ws.on("close", () => {
      closed = true;
      activeTerminalConnections.delete(ws);
      if (idleTimer) clearTimeout(idleTimer);
    });

    try {
      // Recheck after registration to close the narrow race where a role
      // change lands between the initial check and socket tracking.
      await permissionsService.requireRole(sessionId, connectedUserId, "EDITOR");
    } catch (error) {
      activeTerminalConnections.delete(ws);
      ws.close(1008, "insufficient session role");
      return;
    }

    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        // This only closes the WebSocket connection on inactivity — it does
        // NOT destroy the underlying container (that's the whole point of
        // persistent workspaces). The container is reaped separately, much
        // later, by workspace.reaper.ts if truly abandoned.
        logger.info(`Terminal connection for session ${sessionId} idle timeout — disconnecting`);
        ws.close();
      }, env.TERMINAL_IDLE_TIMEOUT_MS);
    };

    try {
      const config = await workspaceService.getOrCreate(sessionId);
      logger.info(`Terminal container attach starting for session ${sessionId}`);
      running = await createOrAttachTerminalSession({
        sessionId,
        runtime: config.runtime,
        networkEnabled: config.networkEnabled,
      });
      logger.info(`Terminal container attached for session ${sessionId}`);
      await workspaceService.touchLastActive(sessionId);
    } catch (err) {
      logger.error("Failed to start or attach terminal container", err);
      if (ws.readyState === ws.OPEN) {
        const message = err instanceof Error ? err.message : "Failed to start terminal";
        ws.send(JSON.stringify({ type: "exit", code: 1, message }));
        ws.close();
      }
      return;
    }

    if (closed) {
      // Connection dropped while we were attaching — detach (don't destroy;
      // the container may be shared by the next reconnect attempt or other
      // viewers of the same session).
      await detachTerminalSession();
      return;
    }

    sessions.set(ws, running);
    const activeSession = running;
    resetIdleTimer();

    if (activeSession.resumed) {
      ws.send(JSON.stringify({ type: "output", data: "\r\n\x1b[2m[reattached to existing workspace]\x1b[0m\r\n" }));
    }

    activeSession.stream.on("data", (chunk: Buffer) => {
      if (sessionsService.isRecording(sessionId)) {
        sessionsService.recordEvent(sessionId, "TERMINAL_OUTPUT", Buffer.from(chunk));
      }
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: "output", data: chunk.toString("utf8") }));
      }
    });

    activeSession.stream.on("end", () => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: "exit", code: 0 }));
        ws.close();
      }
    });

    activeSession.stream.on("error", (err) => {
      logger.error(`Terminal stream error for session ${sessionId}`, err);
    });

    ws.on("message", async (raw) => {
      resetIdleTimer();
      try {
        const msg: TerminalClientMessage = JSON.parse(raw.toString());
        if (msg.type === "input") {
          if (typeof msg.data !== "string" || msg.data.length > MAX_INPUT_BYTES) return;
          if (sessionsService.isRecording(sessionId)) {
            sessionsService.recordEvent(sessionId, "TERMINAL_INPUT", Buffer.from(msg.data));
          }
          activeSession.stream.write(msg.data);
          await workspaceService.touchLastActive(sessionId);
        } else if (msg.type === "resize") {
          await resizeTerminal(activeSession.container, msg.cols, msg.rows);
        }
      } catch (err) {
        logger.error("Bad terminal message", err);
      }
    });

    ws.on("close", async () => {
      sessions.delete(ws);
      // Detach only — the container keeps running so the next connection
      // (this tab reopening, or another collaborator) resumes the same
      // shell state instead of starting from scratch.
      await detachTerminalSession();
    });

    ws.on("error", (err) => {
      logger.warn(`Terminal WS error for session ${sessionId}`, err);
    });

    // Signal readiness only after the container stream and client message
    // handler are both attached, so the first keystroke cannot be lost.
    if (ws.readyState === WebSocket.OPEN) {
      logger.info(`Terminal ready for session ${sessionId}`);
      ws.send(JSON.stringify({ type: "ready", resumed: activeSession.resumed }));
    } else {
      logger.warn(`Terminal socket closed before ready for session ${sessionId} (state=${ws.readyState})`);
    }
  });

  logger.info(`Terminal WebSocket server attached at ${path}`);
}
