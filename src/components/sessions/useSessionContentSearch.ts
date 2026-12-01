import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { sessionsApi } from "@/lib/api/sessions";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/utils";
import { extractErrorMessage } from "@/utils/errorUtils";
import type { SessionContentHit, SessionIndexStatus } from "@/types";

const SEARCH_DEBOUNCE_MS = 220;
const CONTENT_SEARCH_STORAGE_KEY = "agent-session-manager.contentSearchEnabled";
const CLEANUP_PENDING = "cleanup-pending";

interface IndexPermission {
  request: Promise<number>;
  generation?: number;
}

interface IndexProgressEvent {
  generation: number;
  status: SessionIndexStatus;
}

export const sessionContentKeys = {
  all: ["sessionContentSearch"] as const,
  search: (query: string, providerId: string) =>
    ["sessionContentSearch", query, providerId] as const,
};

export const getContentHitKey = (
  providerId: string,
  sourcePath?: string | null,
) => `${providerId}:${sourcePath ?? ""}`;

interface UseSessionContentSearchOptions {
  query: string;
  providerFilter: string;
  listIsSuccess: boolean;
  listUpdatedAt: number;
}

export function useSessionContentSearch({
  query,
  providerFilter,
  listIsSuccess,
  listUpdatedAt,
}: UseSessionContentSearchOptions) {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const [enabled, setEnabledState] = useState<boolean>(
    () => safeLocalStorageGet(CONTENT_SEARCH_STORAGE_KEY) === "true",
  );
  const enabledRef = useRef(enabled);
  const [status, setStatus] = useState<SessionIndexStatus | null>(null);
  const [debounced, setDebounced] = useState(() => query.trim());
  const resumedCleanup = useRef(false);
  const permissionRef = useRef<IndexPermission | null>(null);
  const {
    mutate: clearIndex,
    reset: resetCleanup,
    isPending: isClearing,
    isError: hasCleanupError,
    error: cleanupError,
  } = useMutation({
    networkMode: "always",
    mutationFn: () => sessionsApi.clearContentIndex(),
    onSuccess: () => {
      if (safeLocalStorageGet(CONTENT_SEARCH_STORAGE_KEY) === CLEANUP_PENDING) {
        safeLocalStorageSet(CONTENT_SEARCH_STORAGE_KEY, "false");
      }
    },
  });

  const syncIndex = useCallback(async () => {
    if (!enabledRef.current) return;
    const permission = (permissionRef.current ??= {
      request: sessionsApi.getContentIndexGeneration(),
    });
    let generation: number;
    try {
      generation = await permission.request;
    } catch (error) {
      if (permissionRef.current === permission) permissionRef.current = null;
      throw error;
    }
    if (!enabledRef.current || permissionRef.current !== permission) return;
    permission.generation = generation;
    const next = await sessionsApi.syncContentIndex(generation);
    if (permissionRef.current === permission) return next;
  }, []);

  useEffect(
    () => () => {
      permissionRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (
      !resumedCleanup.current &&
      safeLocalStorageGet(CONTENT_SEARCH_STORAGE_KEY) === CLEANUP_PENDING
    ) {
      resumedCleanup.current = true;
      clearIndex();
    }
  }, [clearIndex]);

  const setEnabled = useCallback(
    (next: boolean) => {
      if (isClearing) return;
      enabledRef.current = next;
      setEnabledState(next);
      if (next) {
        resetCleanup();
        safeLocalStorageSet(CONTENT_SEARCH_STORAGE_KEY, "true");
        return;
      }

      resumedCleanup.current = true;
      safeLocalStorageSet(CONTENT_SEARCH_STORAGE_KEY, CLEANUP_PENDING);
      permissionRef.current = null;
      setStatus(null);
      queryClient.removeQueries({ queryKey: sessionContentKeys.all });
      clearIndex();
    },
    [clearIndex, isClearing, queryClient, resetCleanup],
  );

  useEffect(() => {
    const next = query.trim();
    if (!next) {
      setDebounced("");
      return;
    }
    const timer = window.setTimeout(
      () => setDebounced(next),
      SEARCH_DEBOUNCE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!enabled) return;
    let unlisten: UnlistenFn | undefined;
    let disposed = false;

    void (async () => {
      try {
        const off = await listen<IndexProgressEvent>(
          "session-index-status",
          ({ payload }) => {
            if (
              disposed ||
              permissionRef.current?.generation !== payload.generation
            )
              return;
            setStatus(payload.status);
            void queryClient.invalidateQueries({
              queryKey: sessionContentKeys.all,
            });
          },
        );
        if (disposed) {
          off();
        } else {
          unlisten = off;
        }
      } catch {
        // 非 Tauri 原生环境（如单元测试或浏览器预览）忽略事件监听失败
      }
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [enabled, queryClient]);

  useEffect(() => {
    if (!enabled || !listIsSuccess || listUpdatedAt === 0) return;
    let cancelled = false;
    void syncIndex()
      .then((next) => {
        if (!cancelled && next) setStatus(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [enabled, listIsSuccess, listUpdatedAt, syncIndex]);

  const trimmedQuery = enabled ? query.trim() : "";

  const search = useQuery({
    queryKey: sessionContentKeys.search(trimmedQuery, providerFilter),
    queryFn: ({ signal }) =>
      sessionsApi.searchContent(trimmedQuery, providerFilter, signal),
    enabled: enabled && trimmedQuery !== "" && debounced === trimmedQuery,
    staleTime: 0,
    retry: false,
  });

  const hits = useMemo(() => {
    const map = new Map<string, SessionContentHit>();
    if (!enabled || !debounced || debounced !== query.trim()) return map;
    search.data?.hits.forEach((hit) => {
      map.set(getContentHitKey(hit.providerId, hit.sourcePath), hit);
    });
    return map;
  }, [debounced, enabled, query, search.data]);

  const settled = enabled && debounced !== "" && debounced === query.trim();
  const error =
    !enabled && hasCleanupError
      ? t("sessionManager.clearContentIndexFailed", {
          defaultValue: "清理正文索引失败：{{error}}",
          error: extractErrorMessage(cleanupError) || t("common.unknown"),
        })
      : settled && search.isError
        ? extractErrorMessage(search.error) || "正文搜索失败"
        : null;

  const retry = useCallback(() => {
    if (!enabled) {
      if (!isClearing) clearIndex();
      return;
    }
    void search.refetch();
    void syncIndex()
      .then((next) => {
        if (next) setStatus(next);
      })
      .catch(() => undefined);
  }, [clearIndex, enabled, isClearing, search, syncIndex]);

  return {
    enabled,
    setEnabled,
    hits,
    status: enabled ? (status ?? search.data?.status ?? null) : null,
    isSearching: enabled && query.trim() !== "" && search.isFetching,
    isClearing,
    error,
    retry,
  };
}
