import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import * as core from "@tauri-apps/api/core";
import { deliverChannelMessage } from "../msw/tauriMocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManagerPage } from "@/components/sessions/SessionManagerPage";
import { AGENT_READER_STYLES } from "@/components/sessions/reader/agentStyles";
import {
  prepareMarkdownTurns,
  turnToMarkdown,
} from "@/components/sessions/reader/exportMarkdown";
import { buildTurns } from "@/components/sessions/reader/turns";
import { ThemeProvider } from "@/components/theme-provider";
import * as clipboard from "@/lib/clipboard";
import { sessionsApi } from "@/lib/api/sessions";
import { toast } from "@/lib/toast";
import type { SessionMessage } from "@/types";
import {
  contentIdentityHex,
  getExportedMarkdownRecords,
  setBlockContentFixture,
  setExportSaveOutcome,
  setSessionFixtures,
} from "../msw/state";

// jsdom has no layout: expose rows deterministically to test page wiring.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({
    count,
    getItemKey,
  }: {
    count: number;
    getItemKey?: (index: number) => string | number;
  }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: getItemKey ? getItemKey(index) : index,
        start: index * 120,
        end: (index + 1) * 120,
      })),
    getTotalSize: () => count * 120,
    measureElement: () => undefined,
    scrollToIndex: () => undefined,
    scrollOffset: 0,
    scrollRect: { height: 600 },
  }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/lib/githubRelease", async (original) => ({
  ...(await original<typeof import("@/lib/githubRelease")>()),
  checkForAvailableUpdate: vi.fn(async () => null),
}));

const clients: QueryClient[] = [];
afterEach(() => {
  clients.forEach((client) => client.clear());
  clients.length = 0;
  window.localStorage.removeItem("agent-session-manager.outlineOpen");
  vi.restoreAllMocks();
});

const preview: SessionMessage = {
  role: "tool",
  content: "same preview",
  index: 0,
  truncated: true,
  contentChars: 6000,
};
function renderReader(providerId = "claude") {
  setSessionFixtures(
    [
      {
        providerId,
        sessionId: "read-1",
        title: "Reading fixture",
        sourcePath: "/mock/reading.jsonl",
      },
    ],
    {},
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider defaultTheme="light" storageKey="reading-test-theme">
        <SessionManagerPage appId={providerId} />
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe("session reading integration", () => {
  it("keeps delayed Codex messages and navigation after invoke finishes before Channel fetch", async () => {
    const originalInvoke = core.invoke;
    let channel: unknown;
    let invoked = false;
    vi.spyOn(core, "invoke").mockImplementation(async (command, args) => {
      if (command !== "stream_session_messages")
        return originalInvoke(command, args);
      channel = (args as { onChunk: unknown }).onChunk;
      deliverChannelMessage(channel, 0, {
        kind: "header",
        total: 3,
        approxBytes: 10_000,
      });
      // Small Done arrives first on the wire, but waits behind payload index 1.
      deliverChannelMessage(channel, 2, { kind: "done", delivered: 3 });
      invoked = true;
      return undefined as never;
    });
    renderReader("codex");
    await waitFor(() => expect(invoked).toBe(true));
    expect(screen.getByText("正在读取会话…")).toBeInTheDocument();
    const key = ["sessionMessages", "codex", "/mock/reading.jsonl"];
    expect(clients[0].getQueryData(key)).toBeUndefined();
    const messages = [
      {
        role: "user",
        content:
          "# AGENTS.md instructions for hidden workspace\n" + "x".repeat(9000),
      },
      { role: "user", content: "Codex delayed visible question" },
      { role: "assistant", content: "Codex delayed visible answer" },
    ];
    expect(
      new TextEncoder().encode(JSON.stringify(messages)).length,
    ).toBeGreaterThanOrEqual(8192);
    await act(async () =>
      deliverChannelMessage(channel, 1, {
        kind: "messages",
        start: 0,
        messages,
      }),
    );
    expect(
      await screen.findByText("Codex delayed visible question"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Codex delayed visible answer"),
    ).toBeInTheDocument();
    const outlineToggle = screen.getByRole("button", { name: "切换对话目录" });
    fireEvent.click(outlineToggle);
    const outlineNav = screen.getByRole("navigation", { name: "对话目录" });
    expect(outlineNav.querySelectorAll("ol > li")).toHaveLength(1);
    expect(
      screen.queryByText(/# AGENTS.md instructions/),
    ).not.toBeInTheDocument();
    await waitFor(() =>
      expect(clients[0].getQueryState(key)?.fetchStatus).toBe("idle"),
    );
    expect(clients[0].getQueryData(key)).toMatchObject({ messages });
    expect(screen.queryByText("正在读取会话…")).not.toBeInTheDocument();
    fireEvent.click(outlineNav.querySelector("ol button")!);
    expect(
      screen.getAllByText("Codex delayed visible answer").length,
    ).toBeGreaterThan(0);
    fireEvent.click(outlineToggle);
  });

  it("aborts the stream on unmount and ignores later Channel callbacks", async () => {
    const originalInvoke = core.invoke;
    let channel: unknown;
    vi.spyOn(core, "invoke").mockImplementation(async (command, args) => {
      if (command !== "stream_session_messages")
        return originalInvoke(command, args);
      channel = (args as { onChunk: unknown }).onChunk;
      deliverChannelMessage(channel, 0, {
        kind: "header",
        total: 1,
        approxBytes: 0,
      });
      return undefined as never;
    });
    const spy = vi.spyOn(sessionsApi, "streamMessages");
    const view = renderReader();
    await waitFor(() => expect(channel).toBeDefined());
    const signal = spy.mock.calls[0][3]!;
    view.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => {
      deliverChannelMessage(channel, 1, {
        kind: "messages",
        start: 0,
        messages: [{ role: "user", content: "late data" }],
      });
      deliverChannelMessage(channel, 2, { kind: "done", delivered: 1 });
    });
    expect(
      clients[0].getQueryData([
        "sessionMessages",
        "claude",
        "/mock/reading.jsonl",
      ]),
    ).toBeUndefined();
  });

  it("shows the first chunk immediately and waits for the complete transcript before exporting", async () => {
    let progress!: (messages: SessionMessage[]) => void;
    let finish!: (messages: SessionMessage[]) => void;
    vi.spyOn(sessionsApi, "streamMessages").mockImplementation(
      (_p, _s, onProgress) => {
        progress = onProgress!;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    );
    renderReader();
    await screen.findByText("正在读取会话…");
    const first = [{ role: "assistant", content: "first chunk body" }];
    act(() => progress(first));
    expect(await screen.findByText("first chunk body")).toBeInTheDocument();
    expect(screen.getByText("正在继续读取会话…")).toBeInTheDocument();
    expect(screen.queryByText("正在读取会话…")).not.toBeInTheDocument();
    const exportButton = screen.getByRole("button", { name: "导出 .md" });
    const copyButton = screen.getByRole("button", { name: "复制 Markdown" });
    expect(exportButton).toBeDisabled();
    expect(copyButton).toBeDisabled();
    fireEvent.click(exportButton);
    expect(getExportedMarkdownRecords()).toHaveLength(0);

    await act(async () =>
      finish([...first, { role: "assistant", content: "last chunk body" }]),
    );
    expect(await screen.findByText("last chunk body")).toBeInTheDocument();
    expect(screen.queryByText("正在继续读取会话…")).not.toBeInTheDocument();
    expect(exportButton).toBeEnabled();
    expect(copyButton).toBeEnabled();
    setExportSaveOutcome({ kind: "saved", path: "/mock/reading.md" });
    fireEvent.click(exportButton);
    await waitFor(() => expect(getExportedMarkdownRecords()).toHaveLength(1));
    const [{ content }] = getExportedMarkdownRecords();
    expect(content).toContain("first chunk body");
    expect(content).toContain("last chunk body");
  });

  it("exports and copies complete legacy and structured text without expanding either message", async () => {
    const legacyPreview = "Legacy question";
    const legacyText = legacyPreview + " " + "x".repeat(4200) + " legacy tail";
    const replyPreview = "Structured answer";
    const firstPage = replyPreview + " 🚀";
    const finalPage = " structured tail";
    const nextOffset = Array.from(firstPage).length;
    const totalLen = nextOffset + finalPage.length;
    const fullRef = {
      kind: "jsonl",
      offset: 42,
      len: 9000,
      pointer: "/text",
    } as const;
    vi.spyOn(sessionsApi, "streamMessages").mockResolvedValue([
      {
        role: "user",
        content: legacyPreview,
        truncated: true,
        index: 0,
        contentChars: legacyText.length,
        contentIdentity: "legacy fixture",
      },
      {
        role: "assistant",
        content: "",
        blocks: [
          {
            type: "text",
            text: replyPreview,
            full: fullRef,
            fullSnapshot: { identity: "unchanged" },
          },
        ],
      },
    ]);
    const loadLegacy = vi
      .spyOn(sessionsApi, "getMessageContent")
      .mockResolvedValue(legacyText);
    const loadBlock = vi
      .spyOn(sessionsApi, "getBlockContent")
      .mockImplementation(async (_provider, _source, _ref, request) =>
        request?.offset === 0
          ? {
              text: firstPage,
              totalLen,
              truncated: true,
              nextOffset,
              contentIdentity: "unchanged",
            }
          : {
              text: finalPage,
              totalLen,
              truncated: false,
              contentIdentity: "unchanged",
            },
      );
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: write },
    });
    try {
      renderReader();
      setExportSaveOutcome({ kind: "saved", path: "/mock/complete.md" });
      const exportButton = await screen.findByRole("button", {
        name: "导出 .md",
      });
      fireEvent.click(exportButton);
      await waitFor(() => expect(getExportedMarkdownRecords()).toHaveLength(1));
      const [{ content }] = getExportedMarkdownRecords();
      expect(content).toContain(legacyText);
      expect(content).toContain(firstPage + finalPage);
      expect(loadLegacy).toHaveBeenCalledOnce();
      expect(loadBlock.mock.calls.map((call) => call[3]?.offset)).toEqual([
        0,
        nextOffset,
      ]);

      const copy = screen.getByRole("button", { name: "复制 Markdown" });
      await waitFor(() => expect(copy).toBeEnabled());
      fireEvent.click(copy);
      await waitFor(() => expect(write).toHaveBeenCalledWith(content));
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it.each(["incomplete", "rewritten"])(
    "reports an %s block instead of exporting its preview",
    async (kind) => {
      const fullRef = {
        kind: "jsonl",
        offset: 42,
        len: 9000,
        pointer: "/text",
      } as const;
      vi.spyOn(sessionsApi, "streamMessages").mockResolvedValue([
        { role: "user", content: "Question" },
        {
          role: "assistant",
          content: "",
          blocks: [
            {
              type: "text",
              text: "Preview",
              full: fullRef,
              fullSnapshot: { identity: "before" },
            },
          ],
        },
      ]);
      const read = vi.spyOn(sessionsApi, "getBlockContent");
      if (kind === "incomplete") {
        read.mockResolvedValue({
          text: "Preview",
          totalLen: 8000,
          truncated: false,
          contentIdentity: "incomplete",
        });
      } else {
        read
          .mockResolvedValueOnce({
            text: "Pre",
            totalLen: 7,
            truncated: true,
            nextOffset: 3,
            contentIdentity: "before",
          })
          .mockResolvedValueOnce({
            text: "view",
            totalLen: 7,
            truncated: false,
            contentIdentity: "after",
          });
      }
      const notify = vi.spyOn(toast, "error");
      renderReader();
      const button = await screen.findByRole("button", { name: "导出 .md" });
      fireEvent.click(button);
      await waitFor(() =>
        expect(notify).toHaveBeenCalledWith(
          expect.stringContaining(
            kind === "incomplete" ? "正文分块不完整" : "会话已更新",
          ),
        ),
      );
      expect(getExportedMarkdownRecords()).toHaveLength(0);
      expect(button).toBeEnabled();
    },
  );

  it("rejects a first page from a newer source revision even when the preview and length match", async () => {
    const prefix = "Shared preview ";
    const oldText = prefix + "x".repeat(8500) + " old tail";
    const newText = prefix + "x".repeat(8500) + " new tail";
    const ref = {
      kind: "jsonl",
      offset: 42,
      len: 9000,
      pointer: "/text",
    } as const;
    vi.spyOn(sessionsApi, "streamMessages").mockResolvedValue([
      { role: "user", content: "Question from the original revision" },
      {
        role: "assistant",
        content: "",
        blocks: [
          {
            type: "text",
            text: prefix,
            full: ref,
            fullSnapshot: {
              identity: contentIdentityHex({ role: "", content: oldText }),
            },
          },
        ],
      },
    ]);
    setBlockContentFixture("claude", "/mock/reading.jsonl", ref, newText);
    const notify = vi.spyOn(toast, "error");
    renderReader();
    const button = await screen.findByRole("button", { name: "导出 .md" });
    fireEvent.click(button);
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining("会话已更新"),
      ),
    );
    expect(getExportedMarkdownRecords()).toHaveLength(0);
  });

  it("restores a long reply before filtering dialogue turns whose preview is whitespace-only", async () => {
    const preview = " ".repeat(1500);
    const full = " ".repeat(4300) + "visible reply beyond the preview";
    vi.spyOn(sessionsApi, "streamMessages").mockResolvedValue([
      { role: "user", content: "Question for the long reply" },
      {
        role: "assistant",
        content: preview,
        index: 1,
        truncated: true,
        contentChars: full.length,
        contentIdentity: "long reply fixture",
      },
    ]);
    const load = vi
      .spyOn(sessionsApi, "getMessageContent")
      .mockResolvedValue(full);
    renderReader();
    await screen.findByText("Question for the long reply");
    fireEvent.click(screen.getByRole("button", { name: "对话" }));
    setExportSaveOutcome({ kind: "saved", path: "/mock/dialogue.md" });
    fireEvent.click(screen.getByRole("button", { name: "导出 .md" }));
    await waitFor(() => expect(getExportedMarkdownRecords()).toHaveLength(1));
    expect(load).toHaveBeenCalledOnce();
    expect(getExportedMarkdownRecords()[0].content).toContain(
      "visible reply beyond the preview",
    );
  });

  it("preserves the OpenCode subagent name while exporting the full description", async () => {
    const description =
      "Review history " + "details ".repeat(56) + "description tail";
    const prefix = "@planner: ";
    const ref = {
      kind: "file",
      relPath: "part/msg/subtask.json",
      pointer: "/description",
    } as const;
    vi.spyOn(sessionsApi, "streamMessages").mockResolvedValue([
      { role: "user", content: "Please review the history" },
      {
        role: "assistant",
        content: "",
        blocks: [
          {
            type: "event",
            kind: "sub_agent",
            text: prefix + description.slice(0, 80),
            full: ref,
            fullSnapshot: {
              prefix,
              trim: true,
              identity: contentIdentityHex({
                role: "",
                content: prefix + description,
              }),
            },
          },
        ],
      },
    ]);
    renderReader("opencode");
    setBlockContentFixture(
      "opencode",
      "/mock/reading.jsonl",
      ref,
      "  " + description + "  ",
    );
    setExportSaveOutcome({ kind: "saved", path: "/mock/subagent.md" });
    fireEvent.click(await screen.findByRole("button", { name: "导出 .md" }));
    await waitFor(() => expect(getExportedMarkdownRecords()).toHaveLength(1));
    const [{ content }] = getExportedMarkdownRecords();
    expect(content).toContain("planner");
    expect(content).toContain("description tail");
  });

  it("discards full-text cache on rescan even with identical previews and lengths", async () => {
    vi.spyOn(sessionsApi, "streamMessages").mockImplementation(async () => [
      { ...preview },
    ]);
    const fullSpy = vi
      .spyOn(sessionsApi, "getMessageContent")
      .mockResolvedValueOnce("old full body")
      .mockResolvedValueOnce("new full body");
    renderReader();
    fireEvent.click(
      await screen.findByRole("button", { name: /展开完整内容/ }),
    );
    expect(await screen.findByText("old full body")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /重新扫描/ }));
    await screen.findByRole("button", { name: /展开完整内容/ });
    expect(screen.queryByText("old full body")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /展开完整内容/ }));
    expect(await screen.findByText("new full body")).toBeInTheDocument();
    expect(fullSpy).toHaveBeenCalledTimes(2);
  });

  it("reports a stream failure after partial delivery instead of keeping it as complete data", async () => {
    let progress!: (messages: SessionMessage[]) => void;
    let fail!: (error: Error) => void;
    vi.spyOn(sessionsApi, "streamMessages").mockImplementation(
      (_p, _s, onProgress) => {
        progress = onProgress!;
        return new Promise((_resolve, reject) => {
          fail = reject;
        });
      },
    );
    renderReader();
    await screen.findByText("正在读取会话…");
    act(() => progress([{ role: "assistant", content: "partial body" }]));
    await screen.findByText("partial body");
    await act(async () => fail(new Error("stream interrupted")));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "stream interrupted",
    );
    expect(screen.queryByText("partial body")).not.toBeInTheDocument();
    expect(
      clients[0].getQueryData([
        "sessionMessages",
        "claude",
        "/mock/reading.jsonl",
      ]),
    ).toBeUndefined();
  });

  it("does not refetch on window focus and preserves existing transcript during background refetch", async () => {
    let resolveRefetch!: (messages: SessionMessage[]) => void;
    const streamSpy = vi
      .spyOn(sessionsApi, "streamMessages")
      .mockResolvedValueOnce([{ role: "assistant", content: "cached reply" }])
      .mockImplementationOnce(
        (_p, _s, onProgress) =>
          new Promise((resolve) => {
            onProgress?.([]);
            resolveRefetch = resolve;
          }),
      );

    renderReader();
    expect(await screen.findByText("cached reply")).toBeInTheDocument();
    expect(streamSpy).toHaveBeenCalledTimes(1);

    // Window focus should NOT trigger a refetch (refetchOnWindowFocus: false)
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(streamSpy).toHaveBeenCalledTimes(1);

    // Manual background invalidation keeps existing transcript visible without skeleton flash
    act(() => {
      void clients[0].invalidateQueries({ queryKey: ["sessionMessages"] });
    });
    await waitFor(() => expect(streamSpy).toHaveBeenCalledTimes(2));
    expect(screen.getByText("cached reply")).toBeInTheDocument();
    expect(screen.queryByText("正在读取会话…")).not.toBeInTheDocument();

    await act(async () => {
      resolveRefetch([{ role: "assistant", content: "refreshed reply" }]);
    });
    expect(await screen.findByText("refreshed reply")).toBeInTheDocument();
  });

  it("hydrates truncated messages on single-turn copy and thinking blocks when includeThinking is enabled", async () => {
    const copySpy = vi.spyOn(clipboard, "copyText").mockResolvedValue(true);
    const fullReply =
      "Short preview header\n\n" + "detail ".repeat(40) + "single-turn-tail";
    vi.spyOn(sessionsApi, "streamMessages").mockResolvedValue([
      { role: "user", content: "Explain the architecture", turnId: "t1" },
      {
        role: "assistant",
        content: "Short preview header",
        turnId: "t1",
        index: 1,
        truncated: true,
        contentChars: fullReply.length,
        contentIdentity: contentIdentityHex({
          role: "assistant",
          content: fullReply,
        }),
      },
    ]);
    vi.spyOn(sessionsApi, "getMessageContent").mockResolvedValue(fullReply);

    renderReader();
    await screen.findByText("Explain the architecture");
    fireEvent.click(await screen.findByRole("button", { name: "复制这一轮" }));
    await waitFor(() => expect(copySpy).toHaveBeenCalledOnce());
    expect(copySpy.mock.calls[0][0]).toContain("single-turn-tail");

    const thinkingRef = {
      kind: "jsonl",
      offset: 0,
      len: 128,
      pointer: "/thinking",
    } as const;
    const fullThinking = "step one " + "reasoning ".repeat(60) + "thought-tail";
    setBlockContentFixture(
      "claude",
      "/mock/reading.jsonl",
      thinkingRef,
      fullThinking,
    );
    const thinkingMessages: SessionMessage[] = [
      { role: "user", content: "Why?", turnId: "t1" },
      {
        role: "assistant",
        content: "Done.",
        turnId: "t1",
        blocks: [
          {
            type: "thinking",
            text: "step one",
            full: thinkingRef,
          },
          { type: "text", text: "Done." },
        ],
      },
    ];
    const exportOpts = {
      style: AGENT_READER_STYLES.claude,
      appName: "Claude Code",
      youLabel: "你",
      includeThinking: true,
      t: (key: string) => key,
    };
    const [hydratedTurn] = await prepareMarkdownTurns(
      thinkingMessages,
      buildTurns(thinkingMessages, { style: AGENT_READER_STYLES.claude }),
      exportOpts,
      {
        providerId: "claude",
        sourcePath: "/mock/reading.jsonl",
        loadMessage: async (msg) => msg.content,
        signal: new AbortController().signal,
      },
    );
    expect(turnToMarkdown(hydratedTurn, exportOpts)).toContain("thought-tail");
  });

  it("renders a clean hint instead of a red load error for index-only or missing-file residual ghosts", async () => {
    setSessionFixtures(
      [
        {
          providerId: "claude",
          sessionId: "ghost-1",
          residual: true,
          title: "Index-only residual ghost",
          summary: "原始日志文件已移除，仅剩索引残留",
          sourcePath: "/mock/missing-ghost.jsonl",
        },
      ],
      {},
    );
    vi.spyOn(sessionsApi, "streamMessages").mockRejectedValue(
      new Error("session source not found: /mock/missing-ghost.jsonl"),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    clients.push(client);
    render(
      <QueryClientProvider client={client}>
        <ThemeProvider defaultTheme="light" storageKey="ghost-test-theme">
          <SessionManagerPage appId="claude" />
        </ThemeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText("原始日志文件已移除，仅剩索引残留"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("会话读取失败，不能据此判断会话为空。"),
    ).not.toBeInTheDocument();
  });
});
