import { describe, expect, spyOn, test } from "bun:test";
import register, { FullStatusWidget, formatModes, packSegments } from "./full-status-widget.ts";

type Context = ConstructorParameters<typeof FullStatusWidget>[0];

function context(overrides: Partial<Context> = {}): Context {
  return {
    mode: "tui", cwd: "C:/synthetic-project", model: { provider: "openai", id: "example-model" },
    sessionManager: { getEntries: () => [], getSessionName: () => "synthetic-session" },
    getContextUsage: () => ({ tokens: 84_000, contextWindow: 200_000, percent: 42 }),
    getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
    isIdle: () => true, hasPendingMessages: () => false,
    ui: { setWidget() {} },
    ...overrides,
  };
}

function widget(sessionName = "synthetic-session", cwd = "C:/synthetic-project", icon = "◆", overrides: Partial<Context> = {}) {
  return new FullStatusWidget(
    context({ cwd, sessionManager: { getEntries: () => [], getSessionName: () => sessionName }, ...overrides }),
    () => "high", () => ({ openai: "flex" }), () => [], Date.now(),
    () => ({ branch: "main", ahead: 2, behind: 1, staged: 2, unstaged: 1, untracked: 0 }),
    { status: "idle", statusSince: Date.now(), turnIndex: 0 },
    { fg: (_color, text) => `\u001b[31m${text}\u001b[39m`, icon: { model: icon, session: icon, folder: icon } },
  );
}

function expectWithinColumns(lines: string[], columns: number) {
  for (const line of lines) {
    expect(Bun.stringWidth(line)).toBeLessThanOrEqual(columns);
    // Removing complete ANSI codes must leave no broken escape sequences.
    expect(Bun.stripANSI(line)).not.toContain("\u001b");
  }
}

describe("terminal display width", () => {
  test("accounts for theme icons and ANSI colors before wrapping at 80 columns", () => {
    const lines = widget().render(80);
    expectWithinColumns(lines, 80);
    const text = Bun.stripANSI(lines.join("\n"));
    for (const label of ["Model:", "Thinking:", "State:", "WS:", "Git:", "Session:", "Context:", "Cache:", "Tool:", "Cost:", "Time:", "Clock:"]) {
      expect(text).toContain(label);
    }
  });

  test("fits Chinese fields and wide icons at several terminal widths", () => {
    const value = widget("中文会话名字需要保留末尾", "C:/项目/目录/状态组件", "界");
    for (const columns of [20, 40, 80, 120]) expectWithinColumns(value.render(columns), columns);
  });

  test("does not cut an emoji or combining-character cluster when abbreviating", () => {
    const value = widget("🧑‍💻".repeat(20), "C:/" + "e\u0301".repeat(30), "🧑‍💻");
    const lines = value.render(40);
    expectWithinColumns(lines, 40);
    const plain = Bun.stripANSI(lines.join("\n"));
    expect(plain.isWellFormed()).toBe(true);
    expect(plain).not.toMatch(/(?:…|\n)[\u0301\u200d]/u);
  });
});

function renderText(value: { render(width: number): string[] }): string {
  return Bun.stripANSI(value.render(160).join("\n"));
}

test("bounds text and strips terminal controls from session labels and icons", () => {
  const value = widget("x".repeat(100_000) + "\x1b[2J尾\r\n巴\x07", undefined, "\x1b[2J界");
  const lines = value.render(80);
  expectWithinColumns(lines, 80);
  expect(lines.join("\n")).not.toMatch(/\x1b\[2J|[\r\x07]/);
  expect(Bun.stripANSI(lines.join("\n"))).toMatch(/Session:…x+尾 巴/);
  expect(renderText(widget("a" + "\u0301".repeat(100_000) + "尾")).length).toBeLessThan(10_000);
});

test("hard wraps complete graphemes and fits width one or an invalid width", () => {
  const value = widget("🧑‍💻", "界", "界");
  for (const width of [0, 1, -5, NaN, Infinity]) expectWithinColumns(value.render(width), 1);
  const lines = value.render(2);
  expectWithinColumns(lines, 2);
  expect(lines.map(Bun.stripANSI)).toContain("🧑‍💻");
});

test("degrades missing and malformed host fields independently", () => {
  const overrides = {
    model: null, cwd: 7, sessionManager: { getEntries: () => ({}), getSessionName: () => [], getSessionId: () => 7 },
    getContextUsage: () => ({ contextWindow: 0, percent: {} }),
    getAsyncJobSnapshot: () => ({ running: "abc", recent: [1], delivery: { queued: -2 } }),
    sessionModes: {}, agent: { kind: "sub", name: {} },
  } as unknown as Partial<Context>;
  const result = renderText(widget(undefined, undefined, undefined, overrides));
  for (const field of ["Model:unknown", "WS:n/a", "Session:unnamed", "Sid:n/a", "Entries:0", "Context:n/a", "Jobs:0 running · 1 recent", "Agent:sub"]) {
    expect(result).toContain(field);
  }
  expect(result).not.toMatch(/Mode:|queued/);
  expect(renderText(widget(undefined, undefined, undefined, { getContextUsage: () => undefined }))).toContain("Context:n/a");
});

test("counts valid journal records once while ignoring corrupt records and metrics", () => {
  const getEntries = () => [null, 42, { type: "message", message: { role: "user" } },
    { type: "message", message: { role: "assistant", usage: { input: "100", cacheRead: 100, output: NaN, cacheWrite: -4, cost: { total: "0.123" } } } },
    { type: "message", message: { role: "toolResult" } }, { type: "compaction" },
    { type: "usage", kind: "cache_warm", usage: { cost: 0.001 } }];
  const manager = { getEntries, getSessionName: () => undefined };
  const reads = spyOn(manager, "getEntries");
  const overrides = {
    sessionManager: manager, getContextUsage: () => ({ tokens: 120, contextWindow: 100, percent: "120" }),
  } as unknown as Partial<Context>;
  const result = renderText(widget(undefined, undefined, undefined, overrides));
  expect(reads).toHaveBeenCalledTimes(1);
  for (const field of ["Entries:7", "Msgs:1/1", "Calls:1", "Compactions:1", "Cache:50.0%", "Out:0", "Write:0", "Warm:0.001", "Cost:0.124", "Context:120.0% · 120/100 · 0 left"]) {
    expect(result).toContain(field);
  }
});

test("falls back for overflowing totals and invalid costs and percentages", () => {
  const record = { type: "usage", kind: "cache_warm", usage: { input: 1e308, cost: 1e308 } };
  const manager = { getEntries: () => [record, record, { usage: { cost: -0.001 } }], getSessionName: () => undefined };
  const value = widget(undefined, undefined, undefined, { sessionManager: manager, getContextUsage: () => ({ percent: -50, contextWindow: 42 }) });
  const result = renderText(value);
  for (const field of ["Cache:n/a", "In:n/a", "Rate:n/a", "Warm:n/a", "Cost:n/a", "Context:n/a"]) expect(result).toContain(field);
  expect(result).not.toMatch(/Infinity|NaN/);
});

test("processes only appended live entries and recomputes after a history rewrite", () => {
  let visits = 0;
  const first = { get message() { visits += 1; return { role: "user" }; } };
  let entries: unknown[] = [first];
  const manager = { getEntries: () => { throw new Error("unexpected snapshot"); }, getEntriesView: () => entries, getSessionName: () => undefined };
  const value = widget(undefined, undefined, undefined, { sessionManager: manager });
  expect(renderText(value)).toContain("Msgs:1/0");
  for (let i = 0; i < 20; i++) expect(renderText(value)).toContain("Entries:1");
  entries.push({ message: { role: "assistant", usage: { input: 11 } } });
  expect(renderText(value)).toContain("Msgs:1/1");
  expect(visits).toBe(1);
  entries = [{ message: { role: "assistant", usage: { input: 7 } } }, null];
  const rewritten = renderText(value);
  expect(rewritten).toContain("Msgs:0/1");
  expect(rewritten).toContain("In:7");
});

test("replaces and disposes session polling, cancels old Git, and backs off while idle", async () => {
  type Handler = Parameters<Parameters<typeof register>[0]["on"]>[1];
  type Timer = ReturnType<typeof setInterval>;
  const events = new Map<string, Handler>();
  const timers = new Map<Timer, () => void>();
  const jobs: { signal?: AbortSignal; finish: (exitCode: number) => void }[] = [];
  const set = spyOn(globalThis, "setInterval").mockImplementation(((tick: () => void) => {
    const handle = { unref() {} } as Timer;
    timers.set(handle, tick);
    return handle;
  }) as unknown as typeof setInterval);
  const clear = spyOn(globalThis, "clearInterval").mockImplementation(handle => { timers.delete(handle as Timer); });
  const now = spyOn(performance, "now").mockReturnValue(0);
  const spawn = spyOn(Bun, "spawn").mockImplementation(((_command: string[], options: { cwd?: string; signal?: AbortSignal; timeout?: number }) => {
    expect(options.timeout).toBe(10_000);
    const exit = Promise.withResolvers<number>();
    jobs.push({ signal: options.signal, finish: exit.resolve });
    return { stdout: `# branch.head ${options.cwd}\n# branch.ab +2 -1\n1 M. tracked\n1 .M tracked\n? untracked\n`, exited: exit.promise };
  }) as unknown as typeof Bun.spawn);
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  let view: Parameters<Context["ui"]["setWidget"]>[1] | undefined;
  const current = context({ cwd: "HEAD-new", ui: { setWidget(_key, factory) { view = factory; } } });
  const emit = (event: string, data?: unknown, ctx = current) => events.get(event)!(data, ctx);
  let paints = 0;
  const tui = { requestRender: () => { paints += 1; } };
  try {
    register({ on: (event, handler) => { events.set(event, handler); }, getThinkingLevel: () => undefined, getServiceTiers: () => ["invalid"] });
    emit("session_start", undefined, { ...current, mode: "rpc" });
    expect(jobs).toHaveLength(0);
    emit("session_start", undefined, { ...current, cwd: "old" });
    const oldFactory = view!;
    const oldTick = [...timers.values()][0];
    emit("session_start");
    expect(timers.size).toBe(1);
    expect(jobs).toHaveLength(2);
    expect(jobs[0].signal?.aborted).toBe(true);
    expect(oldFactory(tui, undefined).render(80)).toEqual([]);
    const widget = view!(tui, { fg() { throw new Error("unsupported color"); } });
    expect(renderText(widget)).toContain("Git:n/a");
    jobs[1].finish(0);
    await flush();
    expect(renderText(widget)).toContain("Git:HEAD-new ↑2 ↓1 +1 ~1 ?1");
    expect(renderText(widget)).toContain("Tier:n/a");
    const before = paints;
    jobs[0].finish(0);
    await flush();
    oldTick();
    expect(paints).toBe(before);
    const tick = [...timers.values()][0];
    now.mockReturnValue(19_999);
    tick();
    expect(jobs).toHaveLength(2);
    emit("turn_start", { turnIndex: NaN });
    emit("auto_retry_start", { attempt: -1, maxAttempts: Infinity });
    expect(renderText(widget)).toMatch(/State:retrying.*\n[^]*Turns:0/);
    tick();
    tick();
    expect(jobs).toHaveLength(3);
    jobs[2].finish(128);
    await flush();
    expect(renderText(widget)).toContain("Git:n/a");
    now.mockReturnValue(25_000);
    tick();
    expect(jobs).toHaveLength(4);
    emit("session_shutdown");
    expect(timers.size).toBe(0);
    expect(jobs[3].signal?.aborted).toBe(true);
    const after = paints;
    jobs[3].finish(0);
    await flush();
    expect(paints).toBe(after);
  } finally {
    events.get("session_shutdown")?.(undefined, current);
    set.mockRestore(); clear.mockRestore(); now.mockRestore(); spawn.mockRestore();
  }
});

test("reinstalls the widget when the host switches session without session_start", () => {
  type Handler = Parameters<Parameters<typeof register>[0]["on"]>[1];
  type Factory = Parameters<Context["ui"]["setWidget"]>[1];
  const events = new Map<string, Handler>();
  const views: Factory[] = [];
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => ({ stdout: "", exited: Promise.resolve(128) })) as unknown as typeof Bun.spawn);
  const tui = { requestRender() {} };
  try {
    register({ on: (event, handler) => { events.set(event, handler); }, getThinkingLevel: () => undefined });
    const emit = (event: string, data?: unknown) => events.get(event)!(data, context({ ui: { setWidget(_key, factory) { views.push(factory); } } }));
    emit("session_start");
    expect(views).toHaveLength(1);
    const first = views[0];
    for (const event of ["session_switch", "session_branch", "session_tree"]) {
      emit(event, { reason: "new" });
      const current = views.at(-1)!;
      expect(current).not.toBe(first);
      expect(renderText(current(tui, undefined))).toContain("Model:openai/example-model");
    }
    expect(views).toHaveLength(4);
    expect(renderText(first(tui, undefined))).toBe("");
    emit("session_shutdown");
  } finally {
    spawn.mockRestore();
  }
});

describe("mode and agent segments", () => {
  test("formats active and paused modes, and stays empty when inactive", () => {
    expect(formatModes({ plan: "active", goal: "inactive", vibe: "inactive", loop: "paused" })).toBe("plan+loop:paused");
    expect(formatModes({ plan: "inactive", goal: "inactive", vibe: "inactive", loop: "inactive" })).toBe("");
    expect(formatModes(undefined)).toBe("");
    expect(formatModes({ plan: "active" })).toBe("plan");
  });

  test("renders Mode and Agent only when the host reports them", () => {
    const withModes = widget().render(120).map(Bun.stripANSI).join("\n");
    expect(withModes).not.toContain("Mode:");
    expect(withModes).not.toContain("Agent:");
  });

  test("shows the subagent name and active modes when present", () => {
    const base = widget();
    const context = (base as unknown as { context: Record<string, unknown> }).context;
    context.sessionModes = { getState: () => ({ plan: "active", goal: "inactive", vibe: "inactive", loop: "inactive" }) };
    context.agent = { kind: "sub", name: "explore" };
    const text = base.render(160).map(Bun.stripANSI).join("\n");
    expect(text).toContain("Mode:plan");
    expect(text).toContain("Agent:explore");
  });
});

describe("flow layout", () => {
  const seg = (label: string, text: string) => ({ label, text, rendered: `${label}:${text}` });

  test("packs segments up to the width and never splits one", () => {
    const rows = packSegments([seg("A", "1"), seg("B", "2"), seg("C", "3")], 9);
    expect(rows.map(row => row.map(s => s.label))).toEqual([["A", "B"], ["C"]]);
    for (const row of rows) {
      const width = row.reduce((sum, s, i) => sum + s.rendered.length + (i > 0 ? 3 : 0), 0);
      expect(width).toBeLessThanOrEqual(9);
    }
  });

  test("keeps every segment when the width is narrower than one segment", () => {
    const rows = packSegments([seg("Path", "/very/long/path"), seg("B", "2")], 4);
    expect(rows.flat().map(s => s.label)).toEqual(["Path", "B"]);
  });

  test("uses fewer rows as the terminal widens, without dropping fields", () => {
    const widget80 = widget().render(80);
    const widget200 = widget().render(200);
    expect(widget80.length).toBeGreaterThan(widget200.length);
    const labels = (lines: string[]) => Bun.stripANSI(lines.join(" "));
    for (const label of ["Model:", "Git:", "Context:", "Cache:", "Tool:", "Cost:", "Clock:"]) {
      expect(labels(widget200)).toContain(label);
      expect(labels(widget80)).toContain(label);
    }
  });
});
