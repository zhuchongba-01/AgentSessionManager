import { describe, expect, it } from "vitest";
import {
  buildSessionTitleIndex,
  collectSessionDescendants,
  extractCodexPromptPreview,
  formatSessionMessagePreview,
  getProviderIconName,
  getProviderLabel,
  getRoleLabel,
  getSessionDirectoryGroupKey,
  getSessionKey,
  getVisibleSessionMessages,
  groupSessionsByProviderAndDirectory,
  resolveParentLabel,
  shouldHideCodexMessageFromToc,
  splitCodexIdeContext,
} from "@/components/sessions/utils";
import type { SessionMessage, SessionMeta } from "@/types";

describe("session utils", () => {
  it("isolates OpenCode descendants and parent titles by database", () => {
    const row = (db: string, id: string, parent?: string): SessionMeta => ({
      providerId: "opencode",
      sessionId: id,
      residual: !!parent,
      sourcePath: `sqlite:C:/fixture/${db}:` + id,
      parentSessionId: parent,
      title: db,
    });
    const main = row("main.db", "ses_parent");
    const dev = row("dev.db", "ses_parent");
    const mainChild = row("main.db", "ses_child", "ses_parent");
    const devChild = row("dev.db", "ses_child", "ses_parent");
    const legacy: SessionMeta = {
      ...devChild,
      sourcePath: "C:/fixture/storage/message/ses_child",
    };
    const all = [main, dev, mainChild, devChild, legacy];
    expect(collectSessionDescendants(all, [main])).toEqual([mainChild]);
    expect(collectSessionDescendants(all, [dev])).toEqual([devChild]);
    expect(collectSessionDescendants(all, [main, dev])).toEqual([
      mainChild,
      devChild,
    ]);
    const titles = buildSessionTitleIndex(all);
    expect(resolveParentLabel(mainChild, titles)).toBe("main.db");
    expect(resolveParentLabel(devChild, titles)).toBe("dev.db");
    expect(resolveParentLabel(legacy, titles)).toBe("ses_pare");

    // Non-ses_ session IDs in sqlite: paths also isolate by database path
    const uuidParent = row("main.db", "uuid-parent-01");
    const uuidChild = row("main.db", "uuid-child-01", "uuid-parent-01");
    const otherDbUuidChild = row("dev.db", "uuid-child-01", "uuid-parent-01");
    expect(
      collectSessionDescendants(
        [uuidParent, uuidChild, otherDbUuidChild],
        [uuidParent],
      ),
    ).toEqual([uuidChild]);
  });

  it("keeps legacy OpenCode trees local and unknown sources isolated", () => {
    const parent: SessionMeta = {
      providerId: "opencode",
      sessionId: "ses_p",
      residual: false,
      sourcePath: "C:/store/message/ses_p",
    };
    const child: SessionMeta = {
      ...parent,
      sessionId: "ses_c",
      parentSessionId: "ses_p",
      sourcePath: "c:\\store\\message\\ses_c",
    };
    const other = { ...child, sourcePath: "D:/store/message/ses_c" };
    const unknown = { ...child, sourcePath: undefined };
    expect(
      collectSessionDescendants([parent, child, other, unknown], [parent]),
    ).toEqual([child]);
  });

  it("groups native sidebar sections without changing underlying project paths", () => {
    const sessions: SessionMeta[] = [
      {
        providerId: "codex",
        sessionId: "one",
        projectDir: "E:/Codex11",
        projectName: "Codex11",
        sidebarSection: { id: "section-a", name: "Deepseek11" },
      },
      {
        providerId: "codex",
        sessionId: "two",
        projectName: "最近",
        sidebarSection: { id: "section-a", name: "Deepseek11" },
      },
      {
        providerId: "codex",
        sessionId: "three",
        projectDir: "E:/Deepseek11",
        projectName: "Deepseek11",
      },
    ];
    const groups = groupSessionsByProviderAndDirectory(sessions, "未知目录");
    expect(groups[0].directories).toHaveLength(2);
    expect(groups[0].directories[0]).toMatchObject({
      label: "Deepseek11",
      projectDir: null,
    });
    expect(groups[0].directories[0].sessions.map((s) => s.sessionId)).toEqual([
      "one",
      "two",
    ]);
    expect(sessions[0].projectDir).toBe("E:/Codex11");
    expect(groups[0].directories[0].key).not.toBe(groups[0].directories[1].key);
  });
  it("uses canonical Agent brand names and normalized icon keys", () => {
    const untranslated = (key: string) => key;
    expect(getProviderLabel("codex", untranslated)).toBe("Codex");
    expect(getProviderLabel("claude", untranslated)).toBe("Claude Code");
    expect(getProviderLabel("opencode", untranslated)).toBe("OpenCode");
    expect(getProviderLabel("zcode", untranslated)).toBe("ZCode");
    expect(getProviderLabel("grokbuild", untranslated)).toBe("Grok Build");
    expect(getProviderLabel("pi", untranslated)).toBe("Pi");
    expect(getProviderLabel("deepseek", untranslated)).toBe("DeepSeek Harness");
    expect(getProviderLabel("workbuddy", untranslated)).toBe("WorkBuddy");
    expect(getProviderIconName("Codex")).toBe("openai");
    expect(getProviderIconName("GROKBUILD")).toBe("grok");
    expect(getProviderIconName("DeepSeek")).toBe("deepseek");
    expect(getProviderIconName("WorkBuddy")).toBe("workbuddy");
  });

  it("hides Codex internal context from the readable transcript", () => {
    const messages: SessionMessage[] = [
      { role: "developer", content: "INTERNAL_DEVELOPER_PROMPT" },
      { role: "system", content: "INTERNAL_SYSTEM_PROMPT" },
      {
        role: "user",
        content:
          "<environment_context>INTERNAL_ENVIRONMENT_CONTEXT</environment_context>",
      },
      { role: "user", content: "用户真正输入的问题" },
      { role: "assistant", content: "助手真正显示的回答" },
    ];

    expect(getVisibleSessionMessages(messages, true)).toEqual([
      { role: "user", content: "用户真正输入的问题" },
      { role: "assistant", content: "助手真正显示的回答" },
    ]);
    expect(getVisibleSessionMessages(messages, false)).toBe(messages);

    const withThinking: SessionMessage[] = [
      ...messages,
      { role: "thinking", content: "模型内部推理步骤" },
    ];
    expect(getVisibleSessionMessages(withThinking, true)).toContainEqual({
      role: "thinking",
      content: "模型内部推理步骤",
    });
    expect(
      getRoleLabel(
        "thinking",
        (_key, options) => (options?.defaultValue as string) ?? _key,
      ),
    ).toBe("思考过程");
  });

  it("extracts Codex VS Code prompts after the request marker", () => {
    const content = [
      "# Context from my IDE setup:",
      "",
      "## Active file: src/main.ts",
      "",
      "## My request for Codex:",
      "Fix the session title preview",
    ].join("\n");

    expect(extractCodexPromptPreview(content)).toBe(
      "Fix the session title preview",
    );
  });

  it("extracts inline Codex VS Code prompts", () => {
    const content = [
      "# Context from my IDE setup:",
      "",
      "## My request for Codex: Fix the TOC preview",
    ].join("\n");

    expect(extractCodexPromptPreview(content)).toBe("Fix the TOC preview");
  });

  it("ignores marker mentions before the Codex request heading", () => {
    const content = [
      "# Context from my IDE setup:",
      "",
      "## Active selection:",
      "My request for Codex: not the prompt",
      "",
      "## My request for Codex:",
      "Use the real request heading",
    ].join("\n");

    expect(extractCodexPromptPreview(content)).toBe(
      "Use the real request heading",
    );
  });

  it("uses the last request heading when the selection contains one", () => {
    const content = [
      "# Context from my IDE setup:",
      "",
      "## Active selection: docs/codex-format.md:10-14",
      "## My request for Codex:",
      "selected document content, not the real request",
      "",
      "## My request for Codex:",
      "the real injected request",
    ].join("\n");

    expect(extractCodexPromptPreview(content)).toBe(
      "the real injected request",
    );
  });

  // Known limitation: the IDE marker is matched purely by text, so a
  // "## My request for Codex:" line inside the real request body is treated as
  // a new boundary and only the trailing part is kept. Pinning this documents
  // the best-effort behavior; fully fixing it needs structured IDE section data
  // that the Codex VS Code context does not provide.
  it("keeps only the trailing part when the request body repeats the heading", () => {
    const content = [
      "# Context from my IDE setup:",
      "",
      "## Active file: foo.ts",
      "",
      "## My request for Codex:",
      "Document the format, for example:",
      "## My request for Codex:",
      "and the rest follows.",
    ].join("\n");

    expect(extractCodexPromptPreview(content)).toBe("and the rest follows.");
  });

  it("does not extract from ordinary messages that mention the marker", () => {
    const content = "Please explain the phrase My request for Codex.";

    expect(extractCodexPromptPreview(content)).toBe(content);
    expect(splitCodexIdeContext(content)).toBeNull();
  });

  it("splits Codex IDE setup context from the real request prompt", () => {
    const multiline = [
      "# Context from my IDE setup:",
      "",
      "## Active file: src/main.ts",
      "",
      "## My request for Codex:",
      "Refactor the sidebar component",
    ].join("\n");
    expect(splitCodexIdeContext(multiline)).toEqual({
      context: [
        "# Context from my IDE setup:",
        "",
        "## Active file: src/main.ts",
        "",
        "## My request for Codex:",
      ].join("\n"),
      prompt: "Refactor the sidebar component",
    });

    const inline = [
      "# Context from my IDE setup:",
      "",
      "## My request for Codex: Inline prompt",
    ].join("\n");
    expect(splitCodexIdeContext(inline)).toEqual({
      context: "# Context from my IDE setup:",
      prompt: "Inline prompt",
    });

    const repeated = [
      "# Context from my IDE setup:",
      "",
      "## Active file: foo.ts",
      "",
      "## My request for Codex:",
      "First mention",
      "## My request for Codex:",
      "Final trailing request",
    ].join("\n");
    expect(splitCodexIdeContext(repeated)).toEqual({
      context: [
        "# Context from my IDE setup:",
        "",
        "## Active file: foo.ts",
        "",
        "## My request for Codex:",
        "First mention",
        "## My request for Codex:",
      ].join("\n"),
      prompt: "Final trailing request",
    });

    const promptless = [
      "# Context from my IDE setup:",
      "",
      "## My request for Codex:",
      "   ",
    ].join("\n");
    expect(splitCodexIdeContext(promptless)).toBeNull();
  });

  it("hides Codex context messages without user prompts from the TOC", () => {
    expect(
      shouldHideCodexMessageFromToc("# AGENTS.md instructions for F:/project"),
    ).toBe(true);
    expect(
      shouldHideCodexMessageFromToc(
        "<environment_context>\n<cwd>F:/project</cwd>",
      ),
    ).toBe(true);
    expect(shouldHideCodexMessageFromToc("# Context from my IDE setup:")).toBe(
      true,
    );
    expect(
      shouldHideCodexMessageFromToc(
        "# Context from my IDE setup:\n\n## My request for Codex:\nFix it",
      ),
    ).toBe(false);
  });

  it("formats message previews with truncation", () => {
    expect(formatSessionMessagePreview("short message")).toBe("short message");
    expect(formatSessionMessagePreview("a".repeat(51))).toBe(
      `${"a".repeat(50)}...`,
    );
  });

  it("groups sessions by provider and project directory", () => {
    const sessions: SessionMeta[] = [
      {
        providerId: "codex",
        sessionId: "codex-1",
        projectDir: "/workspace/app",
      },
      {
        providerId: "codex",
        sessionId: "codex-2",
        projectDir: "/workspace/app",
      },
      {
        providerId: "claude",
        sessionId: "claude-1",
        projectDir: "/workspace/docs",
      },
    ];

    const groups = groupSessionsByProviderAndDirectory(sessions, "未知目录");

    expect(groups).toHaveLength(2);
    expect(groups[0].providerId).toBe("codex");
    expect(groups[0].sessions.map((session) => session.sessionId)).toEqual([
      "codex-1",
      "codex-2",
    ]);
    expect(groups[0].directories).toHaveLength(1);
    expect(groups[0].directories[0]).toMatchObject({
      projectDir: "/workspace/app",
      label: "app",
    });
    expect(
      groups[0].directories[0].sessions.map((session) => session.sessionId),
    ).toEqual(["codex-1", "codex-2"]);
    expect(groups[1].providerId).toBe("claude");
    expect(groups[1].directories[0].label).toBe("docs");
  });

  it("uses the native project name and merges equivalent Windows paths", () => {
    const sessions: SessionMeta[] = [
      {
        providerId: "codex",
        sessionId: "codex-1",
        projectDir: "C:/Users/zcb/Desktop/Cat/",
        projectName: "Cat",
      },
      {
        providerId: "codex",
        sessionId: "codex-2",
        projectDir: "c:\\users\\zcb\\desktop\\cat",
        projectName: "Cat",
      },
    ];

    const groups = groupSessionsByProviderAndDirectory(sessions, "未知目录");

    expect(groups[0].directories).toHaveLength(1);
    expect(groups[0].directories[0].label).toBe("Cat");
    expect(
      groups[0].directories[0].sessions.map((session) => session.sessionId),
    ).toEqual(["codex-1", "codex-2"]);
  });

  it.each([
    ["C:/Work/Repo/", "c:\\work\\repo"],
    ["D:\\Work\\\\Repo\\", "d:/work/repo"],
    ["\\\\SERVER\\Share\\Repo\\", "//server/share/repo/"],
    ["C:/", "c:\\"],
    ["/home/a/Repo/", "/home/a/Repo"],
  ])("merges equivalent directory syntax: %s and %s", (left, right) => {
    expect(getSessionDirectoryGroupKey("codex", left)).toBe(
      getSessionDirectoryGroupKey("codex", right),
    );
  });

  it.each([
    ["/home/a/Repo", "/home/a/repo"],
    ["/home/a/repo\\file", "/home/a/repo/file"],
    ["/", null],
    ["C:/", "C:"],
    ["Repo", "repo"],
    ["work\\repo", "work/repo"],
    ["C:Repo", "c:repo"],
    ["\\Repo", "\\repo"],
  ])(
    "keeps distinct or ambiguous directory syntax: %s and %s",
    (left, right) => {
      expect(getSessionDirectoryGroupKey("codex", left)).not.toBe(
        getSessionDirectoryGroupKey("codex", right),
      );
    },
  );

  it("keeps case-sensitive POSIX groups separate regardless of scan order", () => {
    const sessions: SessionMeta[] = [
      { providerId: "codex", sessionId: "upper", projectDir: "/home/a/Repo" },
      { providerId: "codex", sessionId: "lower", projectDir: "/home/a/repo" },
      {
        providerId: "codex",
        sessionId: "upper-copy",
        projectDir: "/home/a/Repo/",
      },
    ];
    for (const scan of [sessions, [...sessions].reverse()]) {
      const [group] = groupSessionsByProviderAndDirectory(scan, "未知目录");
      expect(group.directories).toHaveLength(2);
      expect(
        group.directories
          .map((directory) =>
            directory.sessions
              .map((session) => session.sessionId)
              .sort()
              .join(","),
          )
          .sort(),
      ).toEqual(["lower", "upper,upper-copy"]);
    }
  });

  it("uses an unknown directory group for sessions without project directories", () => {
    const sessions: SessionMeta[] = [
      {
        providerId: "codex",
        sessionId: "codex-1",
        projectDir: null,
      },
      {
        providerId: "codex",
        sessionId: "codex-2",
        projectDir: "   ",
      },
    ];

    const groups = groupSessionsByProviderAndDirectory(sessions, "未知目录");

    expect(groups).toHaveLength(1);
    expect(groups[0].directories).toHaveLength(1);
    expect(groups[0].directories[0]).toMatchObject({
      projectDir: null,
      label: "未知目录",
    });
    expect(
      groups[0].directories[0].sessions.map((session) => session.sessionId),
    ).toEqual(["codex-1", "codex-2"]);
  });

  it("uses the native ungrouped label for unassigned DeepSeek sessions", () => {
    const sessions: SessionMeta[] = [
      {
        providerId: "deepseek",
        sessionId: "deepseek-1",
        projectDir: null,
        projectName: null,
      },
    ];

    const groups = groupSessionsByProviderAndDirectory(
      sessions,
      "未知目录",
      "未分组",
    );

    expect(groups[0].directories[0]).toMatchObject({
      projectDir: null,
      projectName: null,
      label: "未分组",
    });
  });

  it("preserves filtered session order inside provider and directory groups", () => {
    const sessions: SessionMeta[] = [
      {
        providerId: "codex",
        sessionId: "newest",
        projectDir: "/workspace/app",
        lastActiveAt: 30,
      },
      {
        providerId: "codex",
        sessionId: "middle",
        projectDir: "/workspace/docs",
        lastActiveAt: 20,
      },
      {
        providerId: "codex",
        sessionId: "oldest",
        projectDir: "/workspace/app",
        lastActiveAt: 10,
      },
    ];

    const groups = groupSessionsByProviderAndDirectory(sessions, "未知目录");

    expect(groups[0].sessions.map((session) => session.sessionId)).toEqual([
      "newest",
      "middle",
      "oldest",
    ]);
    expect(groups[0].directories.map((group) => group.label)).toEqual([
      "app",
      "docs",
    ]);
    expect(
      groups[0].directories[0].sessions.map((session) => session.sessionId),
    ).toEqual(["newest", "oldest"]);
  });

  describe("subagent lineage", () => {
    const lineage: SessionMeta[] = [
      {
        providerId: "deepseek",
        sessionId: "parent",
        title: "Parent Chat",
        sourcePath: "/ds/parent/session.v3.jsonl",
        lastActiveAt: 50,
      },
      {
        providerId: "deepseek",
        sessionId: "child-a",
        title: "Sub Task A",
        residual: true,
        parentSessionId: "parent",
        sourcePath: "/ds/child-a/session.v3.jsonl",
        lastActiveAt: 40,
      },
      {
        providerId: "deepseek",
        sessionId: "child-b",
        title: "Sub Task B",
        residual: true,
        parentSessionId: "parent",
        sourcePath: "/ds/child-b/session.v3.jsonl",
        lastActiveAt: 30,
      },
      {
        providerId: "deepseek",
        sessionId: "grandchild",
        title: "Nested Helper",
        residual: true,
        parentSessionId: "child-a",
        sourcePath: "/ds/grandchild/session.v3.jsonl",
        lastActiveAt: 20,
      },
      {
        providerId: "opencode",
        sessionId: "parent",
        title: "同 ID 的另一家",
        sourcePath: "/oc/parent",
        lastActiveAt: 10,
      },
    ];

    it("collects every descendant transitively and stops at the selected roots", () => {
      const descendants = collectSessionDescendants(lineage, [lineage[0]]);

      expect(descendants.map((session) => session.sessionId)).toEqual([
        "child-a",
        "child-b",
        "grandchild",
      ]);
    });

    it("still walks through an explicitly selected child to reach its own children", () => {
      // 批量删除里同时勾选了父会话与其中一个子会话：那个子会话不出现在「后代」里
      // （它已经是删除目标），但它自己的孩子仍然必须被带上，否则父会话删不掉。
      const descendants = collectSessionDescendants(lineage, [
        lineage[0],
        lineage[1],
      ]);

      expect(descendants.map((session) => session.sessionId)).toEqual([
        "child-b",
        "grandchild",
      ]);
    });

    it("does not treat a same-id session from another provider as lineage", () => {
      const descendants = collectSessionDescendants(lineage, [lineage[4]]);

      expect(descendants).toEqual([]);
    });

    it("terminates on a cyclic parent chain instead of expanding forever", () => {
      const cyclic: SessionMeta[] = [
        { providerId: "deepseek", sessionId: "a", parentSessionId: "b" },
        { providerId: "deepseek", sessionId: "b", parentSessionId: "a" },
      ];

      expect(
        collectSessionDescendants(cyclic, [cyclic[0]]).map(
          (session) => session.sessionId,
        ),
      ).toEqual(["b"]);
    });

    const grokCopies: SessionMeta[] = [
      {
        providerId: "grokbuild",
        sessionId: "parent",
        sourcePath: "/fixture/active/parent.json",
      },
      {
        providerId: "grokbuild",
        sessionId: "child",
        parentSessionId: "parent",
        sourcePath: "/fixture/active/child.json",
        residual: true,
      },
      {
        providerId: "grokbuild",
        sessionId: "child",
        parentSessionId: "parent",
        sourcePath: "/fixture/archive/child.json",
        residual: true,
      },
      {
        providerId: "grokbuild",
        sessionId: "nested",
        parentSessionId: "child",
        sourcePath: "/fixture/active/nested.json",
        residual: true,
      },
      {
        providerId: "grokbuild",
        sessionId: "nested",
        parentSessionId: "child",
        sourcePath: "/fixture/archive/nested.json",
        residual: true,
      },
    ];

    it("collects every source copy once independently of scan and root order", () => {
      const scans = [
        grokCopies,
        [...grokCopies].reverse(),
        [
          grokCopies[4],
          grokCopies[2],
          grokCopies[0],
          grokCopies[3],
          grokCopies[1],
        ],
      ];
      const rootSets = [
        [grokCopies[0]],
        [grokCopies[0], { ...grokCopies[0] }],
        [grokCopies[0], grokCopies[1]],
        [grokCopies[1], grokCopies[0], { ...grokCopies[1] }],
        [grokCopies[0], grokCopies[1], grokCopies[2]],
      ];
      for (const scan of scans) {
        for (const roots of rootSets) {
          const rootKeys = new Set(roots.map(getSessionKey));
          const expected = grokCopies
            .slice(1)
            .filter((session) => !rootKeys.has(getSessionKey(session)))
            .map(getSessionKey)
            .sort();
          const duplicatedScan = [
            ...scan,
            ...scan.map((session) => ({ ...session })),
          ];
          expect(
            collectSessionDescendants(duplicatedScan, roots)
              .map(getSessionKey)
              .sort(),
          ).toEqual(expected);
        }
      }
      expect(collectSessionDescendants(grokCopies, [])).toEqual([]);
    });

    it("terminates cycles while retaining concrete copies and excluding only selected roots", () => {
      const [root, child, archivedChild, nested, archivedNested] = grokCopies;
      const cyclicRoot = { ...root, parentSessionId: "nested" };
      const rootCopy = {
        ...cyclicRoot,
        sourcePath: "/fixture/archive/parent.json",
      };
      const selfChild = { ...child, parentSessionId: "child" };
      const unrelatedRootCopy = {
        ...root,
        sourcePath: "/fixture/other/parent.json",
      };
      const otherProviderChild = { ...child, providerId: "codex" };
      const scan = [
        cyclicRoot,
        child,
        archivedChild,
        nested,
        archivedNested,
        rootCopy,
        selfChild,
        unrelatedRootCopy,
        otherProviderChild,
      ];
      const expected = [child, archivedChild, nested, archivedNested, rootCopy]
        .map(getSessionKey)
        .sort();
      for (const orderedScan of [scan, [...scan].reverse()]) {
        expect(
          collectSessionDescendants(orderedScan, [
            cyclicRoot,
            { ...cyclicRoot },
          ])
            .map(getSessionKey)
            .sort(),
        ).toEqual(expected);
      }
      // Native-ID equality alone does not make an unrelated root copy a descendant.
      expect(
        collectSessionDescendants([root, unrelatedRootCopy], [root]),
      ).toEqual([]);
    });

    it("expands a Grok archived parent only if it has no active copy", () => {
      const [active, child] = grokCopies;
      const archive = {
        ...active,
        sourcePath: "/fixture/archived_sessions/parent/summary.json",
        archived: true,
        residual: true,
      };
      const bothCopies = [archive, child, active];
      expect(collectSessionDescendants(bothCopies, [archive])).toEqual([]);
      expect(collectSessionDescendants(bothCopies, [archive, active])).toEqual([
        child,
      ]);
      expect(collectSessionDescendants([archive, child], [archive])).toEqual([
        child,
      ]);
    });

    it("names the parent from the scan and falls back to the raw id", () => {
      const titles = buildSessionTitleIndex(lineage);

      expect(resolveParentLabel(lineage[1], titles)).toBe("Parent Chat");
      // 父会话不在扫描结果里（被隐藏或已删除）时不能退回「残留」这种看不出归属
      // 的标签：宁可显示原生 ID 前 8 位。
      expect(resolveParentLabel(lineage[3], new Map())).toBe("child-a");
      expect(resolveParentLabel(lineage[0], titles)).toBeUndefined();
    });
  });
});
