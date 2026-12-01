import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type UIEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowDown,
  Check,
  CheckSquare,
  Clock,
  ExternalLink,
  FileText,
  FolderOpen,
  Hash,
  MessageSquare,
  RefreshCw,
  Trash2,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useCopiedFeedback } from "@/hooks/useCopiedFeedback";
import { sessionsApi } from "@/lib/api/sessions";
import { isMac } from "@/lib/platform";
import { clearSessionImageCache } from "@/lib/query/sessions";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import type { SessionMessage, SessionMeta } from "@/types";
import { extractErrorMessage } from "@/utils/errorUtils";
import { getAgentReaderStyle } from "./reader/agentStyles";
import { ReaderContext, type ReaderContextValue } from "./reader/context";
import {
  prepareMarkdownTurns,
  saveMarkdownFile,
  transcriptToMarkdown,
  turnToMarkdown,
} from "./reader/exportMarkdown";
import { useReaderT } from "./reader/i18n";
import {
  agentTurnTs,
  SessionAgentAvatar,
  SessionAgentHeader,
} from "./reader/SessionAgentAvatar";
import { SessionChapterRow } from "./reader/SessionChapterRow";
import { SessionEventRow } from "./reader/SessionEventRow";
import { SessionFinalReply } from "./reader/SessionFinalReply";
import { SessionOutline } from "./reader/SessionOutline";
import { SessionQuestion } from "./reader/SessionQuestion";
import { SessionStep } from "./reader/SessionStep";
import { SessionTimeline } from "./reader/SessionTimeline";
import { isFailureStep } from "./reader/toolSummary";
import {
  buildTurns,
  chapterRowKey,
  estimateRowHeight,
  findMatchPositionForMessage,
  findMatchRowIndex,
  findSearchHits,
  findTurnRowIndex,
  flattenRows,
  isChangeStep,
  type ReaderFilter,
  type ReaderRow,
  type SearchMatch,
  type SessionTurn,
  type TurnChapter,
} from "./reader/turns";
import { SessionDetailFindBar } from "./SessionDetailFindBar";
import { SessionDetailToolbar } from "./SessionDetailToolbar";
import { SessionStatusBadges } from "./SessionStatusBadges";
import type { SessionReaderViewMode } from "./types";
import {
  extractRevealableLocalPath,
  formatMessageTimestamp,
  formatSessionTitle,
  getBaseName,
  getProviderLabel,
  resolveParentLabel,
} from "./utils";

const OUTLINE_OPEN_STORAGE_KEY = "agent-session-manager.outlineOpen";
const LEGACY_EXPAND_ALL_STORAGE_KEY = "cc-switch.sessionReader.expandTimelines";
const SCROLL_MEMORY_LIMIT = 24;

function readInitialOutlineOpen(): boolean {
  try {
    return window.localStorage.getItem(OUTLINE_OPEN_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

const sanitizeMarkdownFilename = (title: string, fallbackId: string) => {
  const cleaned = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return `${cleaned || fallbackId}.md`;
};

const AGENT_ROW_KINDS: ReadonlySet<ReaderRow["kind"]> = new Set([
  "timeline",
  "step",
  "final",
]);

const hasTimelineRow = (turn: SessionTurn) =>
  turn.steps.length > 1 ||
  (turn.steps.length === 1 && isFailureStep(turn.steps[0]));

const matchAt = (matches: SearchMatch[], position: number) => {
  let remaining = position;
  for (const match of matches) {
    if (remaining <= match.count) return match;
    remaining -= match.count;
  }
  return undefined;
};

const mapViewModeToFilter = (mode: SessionReaderViewMode): ReaderFilter => {
  if (mode === "dialogue") return "conversation";
  if (mode === "changes") return "changes";
  return "all";
};

const rowPrimaryMessageIndex = (
  row: ReaderRow,
  turns: SessionTurn[],
): number | null => {
  const turn = turns[row.turn];
  switch (row.kind) {
    case "question":
      return row.messageIndex;
    case "final":
      return row.messageIndex;
    case "event":
      return row.messageIndex;
    case "injected":
      return row.messageIndex;
    case "chapter":
      return row.chapter.messageIndex;
    case "step":
      return row.step.kind === "merged"
        ? (row.step.children[0]?.messageIndex ?? null)
        : row.step.messageIndex;
    case "timeline":
      return turn?.steps[0]
        ? turn.steps[0].kind === "merged"
          ? (turn.steps[0].children[0]?.messageIndex ?? null)
          : turn.steps[0].messageIndex
        : (turn?.firstMessageIndex ?? null);
    default:
      return null;
  }
};

export interface PendingSnippetJump {
  sessionKey: string;
  transcriptIndex: number;
  query: string;
  nonce: number;
}

export interface SessionDetailPaneProps {
  selectedSession: SessionMeta | null;
  selectedKey: string | null;
  selectedSessionChildCount: number;
  sessionTitles: Map<string, string>;
  rawMessages?: SessionMessage[];
  visibleMessages: SessionMessage[];
  isLoadingMessages: boolean;
  isFetchingMessages: boolean;
  messageRevision: number;
  messagesError: unknown;
  onRefetchMessages: () => void;
  onLoadFullContent: (message: SessionMessage) => Promise<string>;
  hasBatchSelection: boolean;
  selectionMode?: boolean;
  deletableFilteredCount?: number;
  allFilteredSelected?: boolean;
  selectedDeletableCount: number;
  isDeleting: boolean;
  onEnterSelectionMode?: () => void;
  onExitSelectionMode?: () => void;
  onToggleSelectAll?: () => void;
  onBatchDelete: () => void;
  onSingleDelete: (session: SessionMeta) => void;
  onCopy: (text: string, successMessage: string) => boolean | Promise<boolean>;
  onCopyMessage: (content: string) => void;
  onCopyCode: (code: string) => Promise<void> | void;
  onOpenUrl?: (url: string) => void;
  onRevealPath?: (path: string) => void;
  onNotifyExport?: (filename: string) => void;
  pendingJumpTarget?: PendingSnippetJump | null;
  onConsumeJumpTarget?: () => void;
}

export function SessionDetailPane({
  selectedSession,
  selectedKey,
  selectedSessionChildCount,
  sessionTitles,
  visibleMessages,
  isLoadingMessages,
  isFetchingMessages,
  messageRevision,
  messagesError,
  onRefetchMessages,
  onLoadFullContent,
  hasBatchSelection,
  selectionMode = false,
  deletableFilteredCount = 0,
  allFilteredSelected = false,
  selectedDeletableCount,
  isDeleting,
  onEnterSelectionMode,
  onExitSelectionMode,
  onToggleSelectAll,
  onBatchDelete,
  onSingleDelete,
  onCopy,
  onOpenUrl,
  onRevealPath,
  onNotifyExport,
  pendingJumpTarget,
  onConsumeJumpTarget,
}: SessionDetailPaneProps) {
  const { t } = useTranslation();
  const rt = useReaderT();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const scrollMemoryRef = useRef<Map<string, number>>(new Map());
  const pendingScrollRestoreKeyRef = useRef<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const detailSearchInputRef = useRef<HTMLInputElement>(null);
  const navigatedCursorRef = useRef<number | null>(null);

  const [flashRowKey, setFlashRowKey] = useState<string | null>(null);
  const [readerViewMode, setReaderViewMode] =
    useState<SessionReaderViewMode>("all");
  const [expandAllTimelines, setExpandAllTimelines] = useState(false);
  const [turnOverrides, setTurnOverrides] = useState<Map<string, boolean>>(
    () => new Map(),
  );
  const [stepOverrides, setStepOverrides] = useState<Map<string, boolean>>(
    () => new Map(),
  );
  const [detailSearchOpen, setDetailSearchOpen] = useState(false);
  const [detailSearchQuery, setDetailSearchQuery] = useState("");
  const [activeMatchCursor, setActiveMatchCursor] = useState(0);
  const [searchNavNonce, setSearchNavNonce] = useState(0);
  const [outlineOpen, setOutlineOpen] = useState(readInitialOutlineOpen);
  const [atBottom, setAtBottom] = useState(true);

  useEffect(() => {
    try {
      window.localStorage.removeItem(LEGACY_EXPAND_ALL_STORAGE_KEY);
    } catch {
      // ignore storage access errors
    }
    return () => clearSessionImageCache();
  }, []);

  const handleToggleOutline = useCallback(() => {
    setOutlineOpen((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(OUTLINE_OPEN_STORAGE_KEY, String(next));
      } catch {
        // ignore storage quota/privacy mode
      }
      return next;
    });
  }, []);

  const handleToggleTurn = useCallback((turnKey: string, expanded: boolean) => {
    setTurnOverrides((prev) => new Map(prev).set(turnKey, !expanded));
  }, []);

  const handleToggleStep = useCallback((stepId: string, expanded: boolean) => {
    setStepOverrides((prev) => new Map(prev).set(stepId, !expanded));
  }, []);

  const sessionScopeKey = `${selectedKey ?? ""}\u0000${messageRevision}`;
  const idCopied = useCopiedFeedback(sessionScopeKey);
  const dirCopied = useCopiedFeedback(sessionScopeKey);
  const srcCopied = useCopiedFeedback(sessionScopeKey);
  const currentSessionScopeRef = useRef(sessionScopeKey);
  currentSessionScopeRef.current = sessionScopeKey;
  const markdownRequest = useRef<{
    scope: string;
    controller: AbortController;
  } | null>(null);
  const [markdownBusyScope, setMarkdownBusyScope] = useState<string | null>(
    null,
  );
  useEffect(
    () => () => {
      if (markdownRequest.current?.scope === sessionScopeKey) {
        markdownRequest.current.controller.abort();
        markdownRequest.current = null;
      }
    },
    [sessionScopeKey],
  );

  const [expandedContentState, setExpandedContentState] = useState<{
    scope: string;
    contents: Map<number, string>;
  }>(() => ({ scope: sessionScopeKey, contents: new Map() }));

  const expandedContents = useMemo(
    () =>
      expandedContentState.scope === sessionScopeKey
        ? expandedContentState.contents
        : new Map<number, string>(),
    [expandedContentState, sessionScopeKey],
  );

  const handleLoadMessageFullContent = useCallback(
    async (message: SessionMessage): Promise<string> => {
      const scopeAtRequest = sessionScopeKey;
      const fullText = await onLoadFullContent(message);
      const tIdx = message.transcriptIndex ?? message.index;
      if (
        tIdx !== undefined &&
        currentSessionScopeRef.current === scopeAtRequest
      ) {
        setExpandedContentState((prev) => {
          const base =
            prev.scope === scopeAtRequest
              ? prev.contents
              : new Map<number, string>();
          if (base.get(tIdx) === fullText) {
            return prev.scope === scopeAtRequest
              ? prev
              : { scope: scopeAtRequest, contents: base };
          }
          const next = new Map(base);
          next.set(tIdx, fullText);
          return { scope: scopeAtRequest, contents: next };
        });
      }
      return fullText;
    },
    [onLoadFullContent, sessionScopeKey],
  );

  const displayedMessages = useMemo(() => {
    if (expandedContents.size === 0) return visibleMessages;
    return visibleMessages.map((msg) => {
      const tIdx = msg.transcriptIndex ?? msg.index;
      const full = tIdx !== undefined ? expandedContents.get(tIdx) : undefined;
      if (full === undefined) return msg;
      return {
        ...msg,
        content: full,
        truncated: false,
      };
    });
  }, [expandedContents, visibleMessages]);

  const baseMessages = displayedMessages;

  const style = useMemo(
    () => getAgentReaderStyle(selectedSession?.providerId ?? ""),
    [selectedSession?.providerId],
  );

  const selectedProviderLabel = useMemo(
    () =>
      selectedSession ? getProviderLabel(selectedSession.providerId, t) : "",
    [selectedSession, t],
  );

  const displayedTurns = useMemo(
    () => buildTurns(displayedMessages, { style }),
    [displayedMessages, style],
  );

  const fullTurns = displayedTurns;

  const hasAnyChanges = useMemo(
    () =>
      fullTurns.some((turn) =>
        turn.steps.some(
          (step) =>
            isChangeStep(step) ||
            (step.kind === "merged" && step.children.some(isChangeStep)),
        ),
      ),
    [fullTurns],
  );

  const collapsibleTurnCount = useMemo(
    () => displayedTurns.filter(hasTimelineRow).length,
    [displayedTurns],
  );

  const activeQuery = detailSearchOpen ? detailSearchQuery.trim() : "";
  const hasTruncatedLegacyMessages = useMemo(
    () =>
      displayedMessages.some(
        (msg) =>
          (!msg.blocks || msg.blocks.length === 0) && Boolean(msg.truncated),
      ),
    [displayedMessages],
  );

  const searchRequestScopeKey = `${sessionScopeKey}\u0000${activeQuery.toLocaleLowerCase()}`;
  const [serverSearchState, setServerSearchState] = useState<{
    key: string;
    indexes: Set<number>;
  } | null>(null);

  const providerId = selectedSession?.providerId;
  const sourcePath = selectedSession?.sourcePath;

  useEffect(() => {
    if (
      !activeQuery ||
      !hasTruncatedLegacyMessages ||
      !providerId ||
      !sourcePath
    ) {
      return;
    }
    let cancelled = false;
    void sessionsApi
      .searchMessages(providerId, sourcePath, activeQuery)
      .then((indices) => {
        if (cancelled || !indices) return;
        setServerSearchState({
          key: searchRequestScopeKey,
          indexes: new Set(indices),
        });
        // 自动预拉取后端命中的被截断旧消息全文，使搜索计数与高亮精确
        for (const msg of displayedMessages) {
          const tIdx = msg.transcriptIndex ?? msg.index;
          if (
            tIdx !== undefined &&
            indices.includes(tIdx) &&
            msg.truncated &&
            !expandedContents.has(tIdx)
          ) {
            void handleLoadMessageFullContent(msg).catch(() => undefined);
          }
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    activeQuery,
    displayedMessages,
    expandedContents,
    handleLoadMessageFullContent,
    hasTruncatedLegacyMessages,
    providerId,
    searchRequestScopeKey,
    sourcePath,
  ]);

  const filter = mapViewModeToFilter(readerViewMode);

  const search = useMemo(
    () => findSearchHits(displayedTurns, activeQuery, filter),
    [activeQuery, displayedTurns, filter],
  );

  // 若后端已确认某条未展开的截断消息命中但当前前端尚未拉完其全文，补入占位匹配以保证计数立即响应
  const serverExtraMatches = useMemo(() => {
    if (
      filter === "changes" ||
      !activeQuery ||
      !serverSearchState ||
      serverSearchState.key !== searchRequestScopeKey
    ) {
      return [] as number[];
    }
    const extra: number[] = [];
    displayedMessages.forEach((msg, displayedIdx) => {
      const role = msg.role.toLowerCase();
      if (
        filter === "conversation" &&
        role !== "user" &&
        role !== "assistant"
      ) {
        return;
      }
      const tIdx = msg.transcriptIndex ?? msg.index;
      if (
        tIdx !== undefined &&
        msg.truncated &&
        serverSearchState.indexes.has(tIdx) &&
        !msg.content
          .toLocaleLowerCase()
          .includes(activeQuery.toLocaleLowerCase())
      ) {
        extra.push(displayedIdx);
      }
    });
    return extra;
  }, [
    activeQuery,
    displayedMessages,
    filter,
    searchRequestScopeKey,
    serverSearchState,
  ]);

  const rows = useMemo(
    () =>
      flattenRows(displayedTurns, {
        filter,
        expandAll: expandAllTimelines,
        forceCollapseAll: !expandAllTimelines,
        turnOverrides,
        stepOverrides,
        search,
      }),
    [
      displayedTurns,
      expandAllTimelines,
      filter,
      search,
      stepOverrides,
      turnOverrides,
    ],
  );

  const outlineTurns = useMemo(() => {
    if (filter !== "changes") return displayedTurns;
    const visibleTurnIndexes = new Set(rows.map((row) => row.turn));
    return displayedTurns.filter((turn) => visibleTurnIndexes.has(turn.index));
  }, [displayedTurns, filter, rows]);

  const areAllTimelinesExpanded = useMemo(() => {
    const timelineRows = rows.filter(
      (row): row is Extract<ReaderRow, { kind: "timeline" }> =>
        row.kind === "timeline",
    );
    return timelineRows.length > 0 && timelineRows.every((row) => row.expanded);
  }, [rows]);

  const handleToggleExpandAllTimelines = useCallback(() => {
    const nextExpanded = !areAllTimelinesExpanded;
    setTurnOverrides(new Map());
    setStepOverrides(new Map());
    setExpandAllTimelines(nextExpanded);
  }, [areAllTimelinesExpanded]);

  const agentStartKeys = useMemo(() => {
    const keys = new Set<string>();
    const seen = new Set<number>();
    for (const row of rows) {
      if (seen.has(row.turn) || !AGENT_ROW_KINDS.has(row.kind)) continue;
      seen.add(row.turn);
      keys.add(row.key);
    }
    return keys;
  }, [rows]);

  const totalMatchCount = (search?.total ?? 0) + serverExtraMatches.length;
  const safeMatchCursor =
    totalMatchCount > 0 ? Math.min(activeMatchCursor, totalMatchCount - 1) : 0;

  const activeMatch = useMemo(() => {
    if (!search || totalMatchCount === 0) return undefined;
    if (safeMatchCursor < search.total) {
      return matchAt(search.matches, safeMatchCursor + 1);
    }
    return undefined;
  }, [safeMatchCursor, search, totalMatchCount]);

  const activeMatchRowIndex = useMemo(() => {
    if (activeMatch) {
      return findMatchRowIndex(rows, activeMatch);
    }
    if (
      totalMatchCount > 0 &&
      safeMatchCursor >= (search?.total ?? 0) &&
      serverExtraMatches.length > 0
    ) {
      const targetMsgIdx =
        serverExtraMatches[safeMatchCursor - (search?.total ?? 0)];
      if (targetMsgIdx !== undefined) {
        return rows.findIndex(
          (row) => rowPrimaryMessageIndex(row, displayedTurns) === targetMsgIdx,
        );
      }
    }
    return -1;
  }, [
    activeMatch,
    displayedTurns,
    rows,
    safeMatchCursor,
    search?.total,
    serverExtraMatches,
    totalMatchCount,
  ]);

  const activeSearchKey =
    activeMatchRowIndex >= 0 ? (rows[activeMatchRowIndex]?.key ?? null) : null;

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: (index) =>
      rows[index] ? estimateRowHeight(rows[index]) : 48,
    initialRect: { width: 800, height: 600 },
    getItemKey: (index) =>
      `${selectedKey}:${messageRevision}:${rows[index]?.key ?? index}`,
    overscan: 8,
    paddingStart: 18,
    paddingEnd: 44,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const viewportStart = virtualizer.scrollOffset ?? 0;

  const activeTurn = useMemo(() => {
    if (rows.length === 0) return 0;
    const firstVisible = virtualItems.find(
      (item) => item.end > viewportStart + 8,
    );
    return firstVisible ? (rows[firstVisible.index]?.turn ?? 0) : 0;
  }, [rows, viewportStart, virtualItems]);

  const clearHighlightTimer = useCallback(() => {
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, []);

  const flashRow = useCallback(
    (key: string) => {
      clearHighlightTimer();
      setFlashRowKey(key);
      highlightTimerRef.current = setTimeout(() => {
        setFlashRowKey((cur) => (cur === key ? null : cur));
        highlightTimerRef.current = null;
      }, 2000);
    },
    [clearHighlightTimer],
  );

  useEffect(() => {
    clearHighlightTimer();
    navigatedCursorRef.current = null;
    setFlashRowKey(null);
    setTurnOverrides(new Map());
    setStepOverrides(new Map());
    setExpandAllTimelines(false);
    setReaderViewMode("all");
    setDetailSearchOpen(false);
    setDetailSearchQuery("");
    setActiveMatchCursor(0);

    const rememberedTop = selectedKey
      ? (scrollMemoryRef.current.get(selectedKey) ?? 0)
      : 0;
    pendingScrollRestoreKeyRef.current =
      selectedKey && rememberedTop > 0 ? selectedKey : null;
    setAtBottom(rememberedTop <= 0);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = rememberedTop;
    }
  }, [selectedKey, clearHighlightTimer]);

  useEffect(() => {
    if (
      !selectedKey ||
      pendingScrollRestoreKeyRef.current !== selectedKey ||
      isLoadingMessages ||
      isFetchingMessages ||
      rows.length === 0
    ) {
      return;
    }
    const rememberedTop = scrollMemoryRef.current.get(selectedKey) ?? 0;
    pendingScrollRestoreKeyRef.current = null;
    const el = scrollContainerRef.current;
    if (el && rememberedTop > 0) {
      el.scrollTop = rememberedTop;
      const nextAtBottom =
        el.scrollHeight <= el.clientHeight + 32 ||
        el.scrollTop + el.clientHeight >= el.scrollHeight - 32;
      setAtBottom(nextAtBottom);
    }
  }, [isFetchingMessages, isLoadingMessages, rows.length, selectedKey]);

  useEffect(() => clearHighlightTimer, [clearHighlightTimer]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        selectedSession &&
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "f"
      ) {
        event.preventDefault();
        setDetailSearchOpen(true);
        detailSearchInputRef.current?.focus();
        detailSearchInputRef.current?.select();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [selectedSession]);

  useEffect(() => {
    if (!detailSearchOpen) return;
    const frame = requestAnimationFrame(() => {
      detailSearchInputRef.current?.focus();
      detailSearchInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [detailSearchOpen]);

  const scrollToRowIndex = useCallback(
    (rowIndex: number) => {
      if (rowIndex < 0 || !rows[rowIndex]) return;
      virtualizer.scrollToIndex(rowIndex, {
        align: "center",
        behavior: "auto",
      });
      flashRow(rows[rowIndex].key);
    },
    [flashRow, rows, virtualizer],
  );

  const scrollToDisplayedMessage = useCallback(
    (displayedIndex: number) => {
      let rowIndex = rows.findIndex(
        (row) => rowPrimaryMessageIndex(row, displayedTurns) === displayedIndex,
      );
      if (rowIndex < 0) {
        const turn = displayedTurns.find(
          (item) =>
            displayedIndex >= item.firstMessageIndex &&
            displayedIndex <= item.lastMessageIndex,
        );
        if (turn) {
          rowIndex = findTurnRowIndex(rows, displayedTurns, turn.key);
        }
      }
      if (rowIndex >= 0) {
        scrollToRowIndex(rowIndex);
      }
    },
    [displayedTurns, rows, scrollToRowIndex],
  );

  const jumpToQuestion = useCallback(
    (turn: SessionTurn) => {
      const idx = rows.findIndex(
        (row) => row.turn === turn.index && row.kind === "question",
      );
      scrollToRowIndex(
        idx >= 0 ? idx : findTurnRowIndex(rows, displayedTurns, turn.key),
      );
    },
    [displayedTurns, rows, scrollToRowIndex],
  );

  const jumpToReply = useCallback(
    (turn: SessionTurn) => {
      let idx = rows.findIndex(
        (row) => row.turn === turn.index && row.kind === "final",
      );
      if (idx < 0) {
        idx = rows.findIndex(
          (row) => row.turn === turn.index && AGENT_ROW_KINDS.has(row.kind),
        );
      }
      scrollToRowIndex(
        idx >= 0 ? idx : findTurnRowIndex(rows, displayedTurns, turn.key),
      );
    },
    [displayedTurns, rows, scrollToRowIndex],
  );

  const jumpToChapter = useCallback(
    (turn: SessionTurn, chapter: TurnChapter) => {
      const key = chapterRowKey(turn, chapter);
      const idx = rows.findIndex((row) => row.key === key);
      scrollToRowIndex(
        idx >= 0 ? idx : findTurnRowIndex(rows, displayedTurns, turn.key),
      );
    },
    [displayedTurns, rows, scrollToRowIndex],
  );

  // 跨会话正文搜索点击摘录后跳转到对应消息
  useEffect(() => {
    if (!pendingJumpTarget || pendingJumpTarget.sessionKey !== selectedKey) {
      return;
    }
    pendingScrollRestoreKeyRef.current = null;
    if (pendingJumpTarget.query) {
      setDetailSearchOpen(true);
      setDetailSearchQuery(pendingJumpTarget.query);
    }
    if (readerViewMode !== "all") {
      setReaderViewMode("all");
      return;
    }
    const targetDisplayedIdx = displayedMessages.findIndex(
      (msg, idx) =>
        (msg.transcriptIndex ?? msg.index ?? idx) ===
        pendingJumpTarget.transcriptIndex,
    );
    if (targetDisplayedIdx >= 0) {
      if (search && pendingJumpTarget.query) {
        const pos = findMatchPositionForMessage(
          displayedTurns,
          search,
          targetDisplayedIdx,
        );
        setActiveMatchCursor(Math.max(0, pos - 1));
      }
      scrollToDisplayedMessage(targetDisplayedIdx);
      onConsumeJumpTarget?.();
    } else if (!isLoadingMessages && !isFetchingMessages) {
      onConsumeJumpTarget?.();
    }
  }, [
    displayedMessages,
    displayedTurns,
    isFetchingMessages,
    isLoadingMessages,
    onConsumeJumpTarget,
    pendingJumpTarget,
    readerViewMode,
    scrollToDisplayedMessage,
    search,
    selectedKey,
  ]);

  useEffect(() => {
    if (activeMatchRowIndex >= 0 && activeQuery) {
      virtualizer.scrollToIndex(activeMatchRowIndex, { align: "center" });
      if (searchNavNonce > 0 && rows[activeMatchRowIndex]) {
        flashRow(rows[activeMatchRowIndex].key);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeMatchRowIndex, activeQuery, safeMatchCursor, searchNavNonce]);

  const navigateMatch = useCallback(
    (delta: number) => {
      if (totalMatchCount === 0) return;
      const nextCursor =
        (safeMatchCursor + delta + totalMatchCount) % totalMatchCount;
      navigatedCursorRef.current = nextCursor;
      setActiveMatchCursor(nextCursor);
      setSearchNavNonce((n) => n + 1);
    },
    [safeMatchCursor, totalMatchCount],
  );

  const closeDetailSearch = useCallback(() => {
    navigatedCursorRef.current = null;
    setDetailSearchOpen(false);
    setDetailSearchQuery("");
    setActiveMatchCursor(0);
    setSearchNavNonce(0);
  }, []);

  const handleSelectReaderViewMode = useCallback(
    (mode: SessionReaderViewMode) => {
      navigatedCursorRef.current = null;
      setActiveMatchCursor(0);
      setReaderViewMode(mode);
    },
    [],
  );

  const handleToggleDetailSearch = useCallback(() => {
    if (detailSearchOpen) {
      closeDetailSearch();
    } else {
      setDetailSearchOpen(true);
    }
  }, [closeDetailSearch, detailSearchOpen]);

  const handleFindQueryChange = useCallback((nextQuery: string) => {
    navigatedCursorRef.current = null;
    setDetailSearchQuery(nextQuery);
    setActiveMatchCursor(0);
  }, []);

  const handleFindInputKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeDetailSearch();
        return;
      }
      if (event.key === "Enter" && totalMatchCount > 0) {
        event.preventDefault();
        if (event.shiftKey) {
          navigateMatch(-1);
        } else if (navigatedCursorRef.current === safeMatchCursor) {
          navigateMatch(1);
        } else {
          navigatedCursorRef.current = safeMatchCursor;
          if (activeMatchRowIndex >= 0) {
            scrollToRowIndex(activeMatchRowIndex);
          }
        }
      }
    },
    [
      activeMatchRowIndex,
      closeDetailSearch,
      navigateMatch,
      safeMatchCursor,
      scrollToRowIndex,
      totalMatchCount,
    ],
  );

  useEffect(() => {
    if (!detailSearchOpen) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (document.querySelector('[role="dialog"], [role="listbox"]')) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        target !== detailSearchInputRef.current &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      closeDetailSearch();
    };
    window.addEventListener("keydown", handleEscape, true);
    return () => window.removeEventListener("keydown", handleEscape, true);
  }, [closeDetailSearch, detailSearchOpen]);

  const exportOptions = useMemo(
    () => ({
      style,
      appName: selectedProviderLabel,
      youLabel: t("sessionManager.you", { defaultValue: "你" }),
      projectDir: selectedSession?.projectDir ?? undefined,
      t: rt,
      filter,
    }),
    [filter, rt, selectedProviderLabel, selectedSession?.projectDir, style, t],
  );

  const handleCopyTurn = useCallback(
    async (turnKey: string) => {
      if (isFetchingMessages || !selectedSession) return false;
      const turn = displayedTurns.find((item) => item.key === turnKey);
      if (!turn) return false;
      const turnMessages = displayedMessages.slice(
        turn.firstMessageIndex,
        turn.lastMessageIndex + 1,
      );
      const needsHydration = turnMessages.some(
        (msg) =>
          Boolean(msg.truncated) ||
          Boolean(
            msg.blocks?.some(
              (b) =>
                (b.type === "text" ||
                  b.type === "event" ||
                  b.type === "thinking") &&
                Boolean(b.full || ("fullSnapshot" in b && b.fullSnapshot)),
            ),
          ),
      );
      if (!needsHydration) {
        return onCopy(
          turnToMarkdown(turn, exportOptions),
          t("sessionManager.turnCopied", { defaultValue: "已复制本轮对话" }),
        );
      }

      const scope = sessionScopeKey;
      const controller = new AbortController();
      try {
        const [hydratedTurn] = await prepareMarkdownTurns(
          turnMessages,
          [turn],
          exportOptions,
          {
            providerId: selectedSession.providerId,
            sourcePath: selectedSession.sourcePath ?? undefined,
            loadMessage: onLoadFullContent,
            signal: controller.signal,
          },
        );
        if (currentSessionScopeRef.current !== scope || !hydratedTurn) {
          return false;
        }
        return await onCopy(
          turnToMarkdown(hydratedTurn, exportOptions),
          t("sessionManager.turnCopied", { defaultValue: "已复制本轮对话" }),
        );
      } catch (error) {
        if (currentSessionScopeRef.current === scope) {
          toast.error(
            t("sessionManager.copyMarkdownFailed", {
              defaultValue: "复制 Markdown 失败：{{error}}",
              error: extractErrorMessage(error),
            }),
          );
        }
        return false;
      }
    },
    [
      displayedMessages,
      displayedTurns,
      exportOptions,
      isFetchingMessages,
      onCopy,
      onLoadFullContent,
      selectedSession,
      sessionScopeKey,
      t,
    ],
  );

  const revealableProjectDir = useMemo(
    () => extractRevealableLocalPath(selectedSession?.projectDir),
    [selectedSession?.projectDir],
  );
  const revealableSourcePath = useMemo(
    () => extractRevealableLocalPath(selectedSession?.sourcePath),
    [selectedSession?.sourcePath],
  );

  const handleMarkdown = useCallback(
    async (action: "copy" | "save") => {
      if (
        isFetchingMessages ||
        !selectedSession ||
        displayedTurns.length === 0 ||
        markdownRequest.current?.scope === sessionScopeKey
      )
        return false;

      markdownRequest.current?.controller.abort();
      const request = {
        scope: sessionScopeKey,
        controller: new AbortController(),
      };
      markdownRequest.current = request;
      setMarkdownBusyScope(request.scope);
      const { signal } = request.controller;
      const isCurrent = () =>
        !signal.aborted && currentSessionScopeRef.current === request.scope;
      try {
        const turns = await prepareMarkdownTurns(
          displayedMessages,
          displayedTurns,
          exportOptions,
          {
            providerId: selectedSession.providerId,
            sourcePath: selectedSession.sourcePath ?? undefined,
            loadMessage: onLoadFullContent,
            signal,
          },
        );
        if (!isCurrent()) return false;
        const title = formatSessionTitle(selectedSession);
        const content = transcriptToMarkdown(title, turns, exportOptions);
        if (action === "copy") {
          return await onCopy(
            content,
            t("sessionManager.markdownCopied", {
              defaultValue: "已复制会话 Markdown",
            }),
          );
        }
        const filename = sanitizeMarkdownFilename(
          title,
          selectedSession.sessionId,
        );
        const saved = await saveMarkdownFile(
          filename,
          content,
          revealableProjectDir ?? undefined,
        );
        if (saved) onNotifyExport?.(saved);
        return Boolean(saved);
      } catch (error) {
        if (isCurrent()) {
          const detail = extractErrorMessage(error);
          toast.error(
            action === "save"
              ? t("sessionManager.exportFailed", {
                  defaultValue: "导出失败：{{error}}",
                  error: detail,
                })
              : t("sessionManager.copyMarkdownFailed", {
                  defaultValue: "复制 Markdown 失败：{{error}}",
                  error: detail,
                }),
          );
        }
        return false;
      } finally {
        if (markdownRequest.current === request) {
          markdownRequest.current = null;
          setMarkdownBusyScope(null);
        }
      }
    },
    [
      displayedMessages,
      displayedTurns,
      exportOptions,
      isFetchingMessages,
      onCopy,
      onLoadFullContent,
      onNotifyExport,
      revealableProjectDir,
      selectedSession,
      sessionScopeKey,
      t,
    ],
  );

  const handleScrollContainerScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      const el = event.currentTarget;
      if (selectedKey) {
        const memory = scrollMemoryRef.current;
        memory.delete(selectedKey);
        memory.set(selectedKey, el.scrollTop);
        while (memory.size > SCROLL_MEMORY_LIMIT) {
          const oldest = memory.keys().next().value;
          if (oldest === undefined) break;
          memory.delete(oldest);
        }
      }
      if (el.scrollHeight <= el.clientHeight + 32) {
        setAtBottom(true);
        return;
      }
      const nextAtBottom =
        el.scrollTop + el.clientHeight >= el.scrollHeight - 32;
      setAtBottom((prev) => (prev === nextAtBottom ? prev : nextAtBottom));
    },
    [selectedKey],
  );

  const handleJumpToLatest = useCallback(() => {
    if (rows.length === 0) return;
    virtualizer.scrollToIndex(rows.length - 1, {
      align: "end",
      behavior: "auto",
    });
    const el = scrollContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
    setAtBottom(true);
  }, [rows.length, virtualizer]);

  const readerContext = useMemo<ReaderContextValue>(
    () => ({
      providerId: selectedSession?.providerId ?? "",
      sourcePath: selectedSession?.sourcePath ?? undefined,
      projectDir: selectedSession?.projectDir ?? undefined,
      style,
      appName: selectedProviderLabel,
      searchQuery: activeQuery || undefined,
      sessionScope: sessionScopeKey,
      onCopy,
      onOpenUrl,
      onRevealPath,
    }),
    [
      activeQuery,
      onCopy,
      onOpenUrl,
      onRevealPath,
      selectedProviderLabel,
      selectedSession?.projectDir,
      selectedSession?.providerId,
      selectedSession?.sourcePath,
      sessionScopeKey,
      style,
    ],
  );

  const renderLegacyTruncatedFooter = (msgIndex: number | null): ReactNode => {
    if (msgIndex === null) return null;
    const msg = displayedMessages[msgIndex];
    if (!msg || (msg.blocks && msg.blocks.length > 0) || !msg.truncated) {
      return null;
    }
    const tIdx = msg.transcriptIndex ?? msg.index;
    if (tIdx !== undefined && expandedContents.has(tIdx)) return null;
    return (
      <div className="mt-1.5">
        <button
          type="button"
          onClick={() => {
            void handleLoadMessageFullContent(msg).catch(() => undefined);
          }}
          className="rounded-[2px] text-caption text-fg-2 underline decoration-border-strong underline-offset-[3px] transition-colors hover:text-fg-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t("sessionManager.expandContent", { defaultValue: "展开完整内容" })}
        </button>
      </div>
    );
  };

  const renderAgentRow = (row: ReaderRow, content: ReactNode): ReactNode => {
    const start = agentStartKeys.has(row.key);
    const turn = displayedTurns[row.turn];
    return (
      <div className="relative pe-8 ps-10">
        {start && turn && (
          <>
            <span className="absolute start-0 top-0">
              <SessionAgentAvatar />
            </span>
            <SessionAgentHeader
              ts={agentTurnTs(turn, displayedMessages)}
              model={turn.final?.model}
            />
          </>
        )}
        {content}
      </div>
    );
  };

  const renderRowContent = (row: ReaderRow): ReactNode => {
    const turn = displayedTurns[row.turn];
    if (!turn) return null;
    switch (row.kind) {
      case "question":
        return turn.question ? (
          <div className="flex justify-end pb-3 ps-14">
            <div className="min-w-0 max-w-[76%]">
              <SessionQuestion
                question={turn.question}
                forceExpanded={row.forceExpanded}
              />
              {renderLegacyTruncatedFooter(row.messageIndex)}
            </div>
          </div>
        ) : null;
      case "timeline":
        return (
          <div className="py-0.5">
            <SessionTimeline
              turnKey={turn.key}
              summary={row.summary}
              stepTotal={turn.steps.length}
              expanded={row.expanded}
              hiddenFailures={row.hiddenFailures}
              noFinal={!turn.final && !turn.aborted}
              onToggle={handleToggleTurn}
              onCopyTurn={handleCopyTurn}
            />
          </div>
        );
      case "step": {
        const inTimeline = filter === "all" && hasTimelineRow(turn);
        const stepMsgIdx =
          row.step.kind === "merged" ? null : row.step.messageIndex;
        const legacyMsg =
          stepMsgIdx !== null ? displayedMessages[stepMsgIdx] : undefined;
        const legacyTIdx = legacyMsg?.transcriptIndex ?? legacyMsg?.index;
        const isLegacyExpanded =
          Boolean(
            legacyMsg &&
              (!legacyMsg.blocks || legacyMsg.blocks.length === 0) &&
              legacyTIdx !== undefined &&
              expandedContents.has(legacyTIdx),
          ) && !stepOverrides.has(row.step.id);
        return (
          <div
            className={cn(
              inTimeline && "ms-[13px] border-s border-border ps-2",
              row.depth === 1 && "ps-7",
            )}
          >
            <SessionStep
              step={row.step}
              expanded={row.expanded || isLegacyExpanded}
              previewLines={
                isLegacyExpanded ? Number.MAX_SAFE_INTEGER : row.previewLines
              }
              onToggle={handleToggleStep}
            />
            {renderLegacyTruncatedFooter(stepMsgIdx)}
          </div>
        );
      }
      case "final":
        return turn.final ? (
          <div className="pb-1 pt-2">
            <SessionFinalReply
              final={turn.final}
              forceExpanded={row.forceExpanded}
              hasTimeline={hasTimelineRow(turn)}
              turnKey={turn.key}
              onCopyTurn={handleCopyTurn}
            />
            {renderLegacyTruncatedFooter(row.messageIndex)}
          </div>
        ) : null;
      case "chapter":
        return <SessionChapterRow chapter={row.chapter} />;
      case "event":
        return <SessionEventRow block={row.block} body={row.body} />;
      case "injected":
        return null;
      case "turn_divider":
        return (
          <div aria-hidden className="py-4">
            <div className="h-px bg-border" />
          </div>
        );
    }
  };

  const renderRow = (row: ReaderRow): ReactNode => {
    const content = renderRowContent(row);
    return AGENT_ROW_KINDS.has(row.kind) && content
      ? renderAgentRow(row, content)
      : content;
  };

  const renderBatchActionControls = () => (
    <>
      {onToggleSelectAll && deletableFilteredCount > 0 && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="asm-batch-action-secondary h-7 px-2.5 text-xs"
          disabled={isDeleting}
          onClick={onToggleSelectAll}
        >
          {allFilteredSelected
            ? t("sessionManager.unselectAllCurrentList", {
                defaultValue: "全不选",
              })
            : t("sessionManager.selectAllCurrentList", {
                defaultValue: "全选列表",
              })}
        </Button>
      )}
      {onExitSelectionMode && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="asm-batch-action-secondary h-7 px-2.5 text-xs"
          disabled={isDeleting}
          onClick={onExitSelectionMode}
        >
          {t("sessionManager.cancelMultiSelect", {
            defaultValue: "取消多选",
          })}
        </Button>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="asm-delete-btn is-batch-primary h-7 gap-1.5 px-2.5 text-xs"
            onClick={onBatchDelete}
            disabled={isDeleting || selectedDeletableCount === 0}
          >
            <Trash2 className="size-3.5" />
            <span>
              {isDeleting
                ? t("sessionManager.deleting", {
                    defaultValue: "删除中...",
                  })
                : t("sessionManager.deleteSelectedCount", {
                    defaultValue: "删除已勾选的 {{count}} 条",
                    count: selectedDeletableCount,
                  })}
            </span>
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          {t("sessionManager.deleteSelectedTooltip", {
            defaultValue: "永久删除已勾选的 {{count}} 条本地会话记录",
            count: selectedDeletableCount,
          })}
        </TooltipContent>
      </Tooltip>
    </>
  );

  return (
    <ReaderContext.Provider value={readerContext}>
      <div
        className="asm-detail"
        data-reader-style={style.id}
        style={
          {
            "--reader-accent": `var(${style.accentVar})`,
          } as CSSProperties
        }
      >
        <SessionDetailToolbar
          selectedSession={selectedSession}
          selectionMode={selectionMode}
          deletableFilteredCount={deletableFilteredCount}
          hasMessages={baseMessages.length > 0}
          markdownDisabled={
            isFetchingMessages ||
            (markdownBusyScope === sessionScopeKey &&
              markdownRequest.current?.scope === sessionScopeKey)
          }
          markdownScope={sessionScopeKey}
          hasAnyChanges={hasAnyChanges}
          collapsibleTurnCount={collapsibleTurnCount}
          areAllTimelinesExpanded={areAllTimelinesExpanded}
          readerViewMode={readerViewMode}
          detailSearchOpen={detailSearchOpen}
          hasOutlineTurns={outlineTurns.length > 0}
          outlineOpen={outlineOpen}
          batchActionControls={
            !selectedSession && selectionMode
              ? renderBatchActionControls()
              : null
          }
          onEnterSelectionMode={onEnterSelectionMode}
          onSelectReaderViewMode={handleSelectReaderViewMode}
          onToggleExpandAllTimelines={handleToggleExpandAllTimelines}
          onCopyMarkdown={() => handleMarkdown("copy")}
          onExportMarkdown={() => void handleMarkdown("save")}
          onToggleDetailSearch={handleToggleDetailSearch}
          onToggleOutline={handleToggleOutline}
        />

        {!selectedSession ? (
          <div className="asm-empty-studio">
            <div className="asm-empty-orb" aria-hidden="true">
              <MessageSquare className="size-6" />
            </div>
            <p className="text-sm font-medium text-foreground/85">
              {t("sessionManager.selectSession")}
            </p>
            <div className="asm-empty-shortcuts" aria-hidden="true">
              <span>
                <kbd className="asm-search-kbd">↑ ↓</kbd> 切换会话
              </span>
              <span>
                <kbd className="asm-search-kbd">
                  {isMac() ? "⌘K" : "Ctrl K"}
                </kbd>{" "}
                搜索列表
              </span>
              <span>
                <kbd className="asm-search-kbd">
                  {isMac() ? "⌘F" : "Ctrl F"}
                </kbd>{" "}
                全文检索
              </span>
            </div>
          </div>
        ) : (
          <>
            {/* 详情头部 */}
            <div className="asm-detail-head">
              <div className="asm-detail-titlerow">
                <h2 className="asm-detail-title">
                  {formatSessionTitle(selectedSession)}
                </h2>
                <SessionStatusBadges
                  session={selectedSession}
                  parentLabel={resolveParentLabel(
                    selectedSession,
                    sessionTitles,
                  )}
                />

                {/* 操作按钮组（右方案 1：紧挨并排双按钮） */}
                <div className="asm-detail-actions">
                  {selectionMode || hasBatchSelection ? (
                    renderBatchActionControls()
                  ) : (
                    <>
                      {onEnterSelectionMode && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="asm-batch-enter-btn h-7 gap-1.5 px-2.5 text-xs"
                              onClick={onEnterSelectionMode}
                              disabled={
                                isDeleting || deletableFilteredCount === 0
                              }
                            >
                              <CheckSquare
                                className="size-3.5"
                                aria-hidden="true"
                              />
                              <span>
                                {t("sessionManager.multiSelectDelete", {
                                  defaultValue: "多选删除",
                                })}
                              </span>
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>
                            {t("sessionManager.multiSelectDeleteTooltip", {
                              defaultValue: "勾选多条会话进行批量删除",
                            })}
                          </TooltipContent>
                        </Tooltip>
                      )}
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="asm-delete-btn h-7 gap-1.5 px-2.5 text-xs"
                            onClick={() => onSingleDelete(selectedSession)}
                            disabled={!selectedSession.sourcePath || isDeleting}
                          >
                            <Trash2 className="size-3.5" />
                            <span>
                              {isDeleting
                                ? t("sessionManager.deleting", {
                                    defaultValue: "删除中...",
                                  })
                                : selectedSession.cleanupPending
                                  ? t("sessionManager.continueCleanup", {
                                      defaultValue: "继续清理",
                                    })
                                  : selectedSessionChildCount > 0
                                    ? t(
                                        "sessionManager.deleteThisWithChildren",
                                        {
                                          defaultValue:
                                            "删除此会话及其 {{count}} 个子会话",
                                          count: selectedSessionChildCount,
                                        },
                                      )
                                    : t("sessionManager.deleteThisOnly", {
                                        defaultValue: "仅删除此会话",
                                      })}
                            </span>
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>
                          {selectedSession.cleanupPending
                            ? t("sessionManager.resumeCleanupMessage")
                            : selectedSessionChildCount > 0
                              ? t("sessionManager.deleteWithChildrenTooltip", {
                                  defaultValue:
                                    "永久删除右侧这一条会话及其 {{count}} 个子会话；范围可以在确认框里改",
                                  count: selectedSessionChildCount,
                                })
                              : t("sessionManager.deleteTooltip", {
                                  defaultValue: "仅永久删除右侧这一条会话记录",
                                })}
                        </TooltipContent>
                      </Tooltip>
                    </>
                  )}
                </div>
              </div>

              {/* 时间、ID、目录与源文件 */}
              <div className="asm-detail-meta">
                <span className="asm-chip">
                  <Clock className="size-3" />
                  {formatMessageTimestamp(
                    selectedSession.lastActiveAt ?? selectedSession.createdAt,
                  )}
                </span>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() =>
                        void idCopied.confirmCopy(() =>
                          onCopy(
                            selectedSession.sessionId,
                            t("sessionManager.sessionIdCopied", {
                              defaultValue: "已复制会话 ID",
                            }),
                          ),
                        )
                      }
                      className="asm-chip asm-chip-mono"
                    >
                      {idCopied.copied ? (
                        <Check className="size-3 shrink-0 text-success-text" />
                      ) : (
                        <Hash className="size-3 shrink-0" />
                      )}
                      <span className="asm-chip-truncate asm-chip-id">
                        {selectedSession.sessionId}
                      </span>
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-xs">
                    <p className="font-mono text-xs break-all">
                      {selectedSession.sessionId}
                    </p>
                    <p className="text-muted-foreground mt-1">
                      {t("sessionManager.clickToCopySessionId", {
                        defaultValue: "点击复制会话 ID",
                      })}
                    </p>
                  </TooltipContent>
                </Tooltip>
                {selectedSession.projectDir && (
                  <span className="asm-chip-group">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={() =>
                            void dirCopied.confirmCopy(() =>
                              onCopy(
                                selectedSession.projectDir!,
                                t("sessionManager.projectDirCopied", {
                                  defaultValue: "目录已复制",
                                }),
                              ),
                            )
                          }
                          className={cn(
                            "asm-chip asm-chip-mono",
                            revealableProjectDir &&
                              onRevealPath &&
                              "has-reveal-sibling",
                          )}
                        >
                          {dirCopied.copied ? (
                            <Check className="size-3 shrink-0 text-success-text" />
                          ) : (
                            <FolderOpen className="size-3" />
                          )}
                          <span className="asm-chip-truncate">
                            {selectedSession.projectName ||
                              getBaseName(selectedSession.projectDir)}
                          </span>
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom" className="max-w-xs">
                        <p className="font-mono text-xs break-all">
                          {selectedSession.projectDir}
                        </p>
                        <p className="text-muted-foreground mt-1">
                          {t("sessionManager.clickToCopyPath")}
                        </p>
                      </TooltipContent>
                    </Tooltip>
                    {revealableProjectDir && onRevealPath && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            className="asm-chip-reveal"
                            aria-label="在文件管理器中定位项目目录"
                            onClick={() => onRevealPath(revealableProjectDir)}
                          >
                            <ExternalLink className="size-3" />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent side="bottom">
                          {t("sessionManager.revealInFileManager", {
                            defaultValue: "在文件管理器中定位",
                          })}
                        </TooltipContent>
                      </Tooltip>
                    )}
                  </span>
                )}
                {selectedSession.sourcePath && (
                  <span className="asm-chip-group">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={() =>
                            void srcCopied.confirmCopy(() =>
                              onCopy(
                                revealableSourcePath ??
                                  selectedSession.sourcePath!,
                                t("sessionManager.sourcePathCopied", {
                                  defaultValue: "原始文件已复制",
                                }),
                              ),
                            )
                          }
                          className={cn(
                            "asm-chip asm-chip-mono asm-chip-source",
                            revealableSourcePath &&
                              onRevealPath &&
                              "has-reveal-sibling",
                          )}
                        >
                          {srcCopied.copied ? (
                            <Check className="size-3 shrink-0 text-success-text" />
                          ) : (
                            <FileText className="size-3 shrink-0" />
                          )}
                          <span className="asm-chip-truncate">
                            {getBaseName(selectedSession.sourcePath)}
                          </span>
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom" className="max-w-xs">
                        <p className="font-mono text-xs break-all">
                          {revealableSourcePath ?? selectedSession.sourcePath}
                        </p>
                        <p className="text-muted-foreground mt-1">
                          {t("sessionManager.clickToCopyPath")}
                        </p>
                      </TooltipContent>
                    </Tooltip>
                    {revealableSourcePath && onRevealPath && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            className="asm-chip-reveal"
                            aria-label="在文件管理器中定位源存储文件"
                            onClick={() => onRevealPath(revealableSourcePath)}
                          >
                            <ExternalLink className="size-3" />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent side="bottom">
                          {t("sessionManager.revealInFileManager", {
                            defaultValue: "在文件管理器中定位",
                          })}
                        </TooltipContent>
                      </Tooltip>
                    )}
                  </span>
                )}
              </div>
            </div>

            {detailSearchOpen && (
              <SessionDetailFindBar
                inputRef={detailSearchInputRef}
                query={detailSearchQuery}
                activeQuery={activeQuery}
                totalMatchCount={totalMatchCount}
                safeMatchCursor={safeMatchCursor}
                onQueryChange={handleFindQueryChange}
                onInputKeyDown={handleFindInputKeyDown}
                onNavigateMatch={navigateMatch}
                onClose={closeDetailSearch}
              />
            )}

            {/* 消息流（结构化阅读引擎）+ 对话目录 */}
            <div className="asm-detail-content">
              <div className="asm-detail-scroll-stage">
                <div
                  ref={scrollContainerRef}
                  onScroll={handleScrollContainerScroll}
                  className="asm-detail-scroll"
                >
                  {(isLoadingMessages || isFetchingMessages) &&
                  displayedMessages.length === 0 ? (
                    <div role="status" className="asm-detail-skeleton">
                      <div className="asm-skeleton-caption">
                        <RefreshCw className="size-3.5 animate-spin" />
                        <span>
                          {t("sessionManager.loadingMessages", {
                            defaultValue: "正在读取会话…",
                          })}
                        </span>
                      </div>
                      <div className="asm-skeleton-turn is-user">
                        <div className="asm-skeleton-bubble w-48" />
                      </div>
                      <div className="asm-skeleton-turn">
                        <div className="asm-skeleton-line w-3/4" />
                        <div className="asm-skeleton-line w-full" />
                        <div className="asm-skeleton-line w-5/6" />
                      </div>
                      <div className="asm-skeleton-turn is-user">
                        <div className="asm-skeleton-bubble w-64" />
                      </div>
                      <div className="asm-skeleton-turn">
                        <div className="asm-skeleton-line w-2/3" />
                        <div className="asm-skeleton-line w-11/12" />
                      </div>
                    </div>
                  ) : messagesError &&
                    !(
                      (selectedSession.cleanupPending ||
                        selectedSession.residual) &&
                      /^session source not found:/i.test(
                        extractErrorMessage(messagesError),
                      )
                    ) ? (
                    <div role="alert" className="asm-error-panel m-6">
                      <p>
                        {t("sessionManager.messagesLoadFailed", {
                          defaultValue: "会话读取失败，不能据此判断会话为空。",
                        })}
                      </p>
                      <p className="mt-2 break-all">
                        {extractErrorMessage(messagesError)}
                      </p>
                      <Button
                        variant="outline"
                        size="sm"
                        className="mt-3"
                        onClick={onRefetchMessages}
                      >
                        {t("sessionManager.retryLoadMessages", {
                          defaultValue: "重试读取",
                        })}
                      </Button>
                    </div>
                  ) : rows.length === 0 || messagesError ? (
                    <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
                      <MessageSquare className="mb-2 size-8 text-muted-foreground/50" />
                      <p className="max-w-md text-sm text-muted-foreground">
                        {selectedSession.sourcePath?.startsWith(
                          "codex-index:",
                        ) ||
                        selectedSession.cleanupPending ||
                        messagesError
                          ? selectedSession.summary ||
                            t("sessionManager.indexOnlyGhostHint", {
                              defaultValue:
                                "原始会话日志文件已不存在，当前仅保留残留索引记录；可点击右上角清理。",
                            })
                          : readerViewMode === "changes" &&
                              baseMessages.length > 0
                            ? rt("noChanges")
                            : t("sessionManager.emptySession")}
                      </p>
                    </div>
                  ) : (
                    <div className="asm-messages">
                      {isFetchingMessages && (
                        <div
                          role="status"
                          className="mx-auto flex w-full max-w-[820px] items-center gap-2 py-2 text-xs text-muted-foreground"
                        >
                          <RefreshCw className="size-3.5 animate-spin" />
                          {t("sessionManager.loadingMoreMessages", {
                            defaultValue: "正在继续读取会话…",
                          })}
                        </div>
                      )}
                      <div
                        className="relative w-full"
                        style={{ height: virtualizer.getTotalSize() }}
                      >
                        {virtualItems.map((virtualRow) => {
                          const row = rows[virtualRow.index];
                          if (!row) return null;
                          const isHighlighted =
                            row.key === activeSearchKey ||
                            row.key === flashRowKey;
                          return (
                            <div
                              key={virtualRow.key}
                              data-index={virtualRow.index}
                              data-row-kind={row.kind}
                              ref={virtualizer.measureElement}
                              className="absolute left-0 top-0 w-full"
                              style={{
                                transform: `translateY(${virtualRow.start}px)`,
                              }}
                            >
                              <div
                                className={cn(
                                  "mx-auto w-full max-w-[820px] rounded-panel transition-shadow motion-reduce:transition-none",
                                  isHighlighted &&
                                    "ring-2 ring-ring ring-offset-2 ring-offset-background",
                                )}
                              >
                                {renderRow(row)}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
                {!atBottom && rows.length > 0 && (
                  <button
                    type="button"
                    aria-label={t("sessionManager.jumpToLatest", {
                      defaultValue: "跳到最新消息",
                    })}
                    onClick={handleJumpToLatest}
                    className="asm-ccs-jump-latest"
                  >
                    <ArrowDown className="size-3.5" aria-hidden="true" />
                    <span>
                      {t("sessionManager.latestLabel", {
                        defaultValue: "最新",
                      })}
                    </span>
                  </button>
                )}
              </div>
              {outlineTurns.length > 0 && outlineOpen && (
                <SessionOutline
                  turns={outlineTurns}
                  activeTurn={activeTurn}
                  onJumpQuestion={jumpToQuestion}
                  onJumpReply={jumpToReply}
                  onJumpChapter={jumpToChapter}
                  onClose={handleToggleOutline}
                />
              )}
            </div>
          </>
        )}
      </div>
    </ReaderContext.Provider>
  );
}
