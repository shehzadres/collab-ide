import { useEffect, useCallback, useRef } from "react";
import { filesApi } from "../lib/api/files.api";
import { useFileStore } from "../store/fileStore";
import { CreateFilePayload } from "../types/file.types";

const FILE_TREE_REFRESH_MS = 2000;

export function useFileTree(sessionId: string) {
  const { tree, setTree, upsertNode, removeNode } = useFileStore();
  const sessionIdRef = useRef(sessionId);
  const revisionRef = useRef(0);
  sessionIdRef.current = sessionId;

  const load = useCallback(async () => {
    const requestedSessionId = sessionId;
    const requestedRevision = revisionRef.current;
    const data = await filesApi.getTree(requestedSessionId);
    if (
      sessionIdRef.current === requestedSessionId &&
      revisionRef.current === requestedRevision
    ) {
      setTree(data);
    }
  }, [sessionId, setTree]);

  useEffect(() => {
    let active = true;
    const refresh = () => {
      if (active && document.visibilityState === "visible") {
        void load().catch(() => undefined);
      }
    };

    refresh();
    const interval = window.setInterval(refresh, FILE_TREE_REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);

    return () => {
      active = false;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);

  const createNode = useCallback(
    async (payload: CreateFilePayload) => {
      const node = await filesApi.create(payload);
      revisionRef.current += 1;
      upsertNode(node);
      return node;
    },
    [upsertNode]
  );

  const deleteNode = useCallback(
    async (id: string) => {
      await filesApi.remove(id);
      revisionRef.current += 1;
      removeNode(id);
    },
    [removeNode]
  );

  const renameNode = useCallback(
    async (id: string, name: string) => {
      await filesApi.rename(id, name);
      revisionRef.current += 1;
      await load();
    },
    [load]
  );

  return { tree, createNode, deleteNode, renameNode, reload: load };
}
