// OMP full-status-widget: a compact six-row status widget above the editor.

interface ContextUsage {
  tokens?: number | null;
  contextWindow?: number | null;
  percent?: number | null;
}

interface Usage {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
  cost?: unknown;
}

interface SessionManager {
  getSessionId?(): string;
  getEntries(): readonly unknown[];
  getEntriesView?(): readonly unknown[];
  getSessionName(): string | undefined;
}

interface Tui {
  requestRender(): void;
}

interface Theme {
  fg(color: string, text: string): string;
  icon: Readonly<Record<string, unknown>>;
}

interface Widget {
  render(width: number): string[];
}

interface AsyncJobSnapshot {
  running?: readonly unknown[];
  recent?: readonly unknown[];
  delivery?: { queued?: number; delivering?: boolean };
}

interface ExtensionContext {
  mode: string;
  cwd: string;
  model?: { provider?: string; id?: string };
  sessionManager: SessionManager;
  getContextUsage(): ContextUsage | undefined;
  getAsyncJobSnapshot?(): AsyncJobSnapshot | null;
  /** OMP: plan / goal / vibe / loop mode state. Absent on hosts without modes. */
  sessionModes?: { getState(): unknown };
  /** OMP: the agent this session runs; `kind` is "main" or "sub". */
  agent?: { kind?: string; name?: string };
  /** OMP: the plan review still awaiting an answer, if any. */
  getPendingPlanReview?(): unknown;
  isIdle(): boolean;
  hasPendingMessages?(): boolean;
  ui: {
    setWidget(key: string, content: (tui: Tui, theme: unknown) => Widget, options?: { placement?: "aboveEditor" | "belowEditor" }): void;
  };
}

interface MinimalPi {
  getThinkingLevel(): string | undefined;
  getServiceTiers?(): unknown;
  getActiveTools?(): readonly string[];
  on(event: string, handler: (event: unknown, context: ExtensionContext) => void): void;
}

interface UsageTotal {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  // undefined: no cost data; null: invalid cost; number: valid accumulated cost.
  cost: number | null | undefined;
}

interface GitState {
  branch: string | undefined;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
}

interface RuntimeState {
  status: "idle" | "thinking" | "tool" | "compacting" | "retrying" | "waiting" | "error";
  statusSince: number;
  toolName?: string;
  toolStartedAt?: number;
  turnIndex: number;
  retryAttempt?: number;
  retryMaxAttempts?: number;
}


function formatCount(value: number): string {
  if (!Number.isFinite(value)) return "n/a";
  if (value < 1_000) return String(value);
  if (value < 1_000_000) return `${(value / 1_000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(1)}m`;
}

function nonNegativeNumber(value: unknown): number | undefined {
  const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function integerCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function usageCost(value: unknown): number | undefined {
  return nonNegativeNumber(isRecord(value) ? value.total : value);
}

function formatCost(value: number | null | undefined, digits: number): string {
  return value != null && Number.isFinite(value) ? value.toFixed(digits) : "n/a";
}

function formatDuration(milliseconds: number): string {
  const elapsed = Math.floor((nonNegativeNumber(milliseconds) ?? 0) / 1_000);
  return `${String(Math.floor(elapsed / 3_600)).padStart(2, "0")}:${String(Math.floor(elapsed / 60) % 60).padStart(2, "0")}:${String(elapsed % 60).padStart(2, "0")}`;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MAX_TEXT_LENGTH = 4_096;

function displayText(value: unknown, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  const clipped = value.length > MAX_TEXT_LENGTH;
  let suffix = value;
  if (clipped) {
    suffix = value.slice(-MAX_TEXT_LENGTH - 1);
    // The first cluster may have started before the slice.
    const first = graphemes.segment(suffix).containing(0);
    suffix = suffix.slice(first?.segment.length ?? 0);
  }
  const clean = Bun.stripANSI(suffix.toWellFormed()).replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  return clipped ? `…${clean}` : clean || fallback;
}

function abbreviate(value: string, maximumLength: number): string {
  if (Bun.stringWidth(value) <= maximumLength) return value;
  const parts = Array.from(graphemes.segment(value), part => part.segment);
  let suffix = "";
  let columns = 1; // Reserve the ellipsis column.
  for (let i = parts.length - 1; i >= 0; i--) {
    const partWidth = Bun.stringWidth(parts[i]);
    if (columns + partWidth > maximumLength) break;
    suffix = parts[i] + suffix;
    columns += partWidth;
  }
  return `…${suffix}`;
}

function addUsage(total: UsageTotal, usage: Usage | undefined): void {
  if (!usage) return;
  const input = nonNegativeNumber(usage.input);
  const output = nonNegativeNumber(usage.output);
  const cacheRead = nonNegativeNumber(usage.cacheRead);
  const cacheWrite = nonNegativeNumber(usage.cacheWrite);
  const cost = usageCost(usage.cost);
  total.input += input ?? 0;
  total.output += output ?? 0;
  total.cacheRead += cacheRead ?? 0;
  total.cacheWrite += cacheWrite ?? 0;
  if (usage.cost !== undefined && cost === undefined) total.cost = null;
  else if (cost !== undefined && total.cost !== null) total.cost = (total.cost ?? 0) + cost;
}

interface SessionCounts {
  user: number;
  assistant: number;
  compactions: number;
  toolCalls: number;
  warmCost: number | undefined;
}

interface SessionStats {
  counts: SessionCounts;
  usage: UsageTotal;
}

function collectSessionStats(entries: readonly unknown[], start = 0, stats: SessionStats = {
  counts: { user: 0, assistant: 0, compactions: 0, toolCalls: 0, warmCost: undefined },
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: undefined },
}) {
  const { counts, usage } = stats;
  for (let index = start; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!isRecord(entry)) continue;
    const { message: rawMessage, usage: rawUsage } = entry;
    const message = isRecord(rawMessage) ? rawMessage : undefined;
    const entryUsage = isRecord(rawUsage) ? rawUsage : undefined;
    addUsage(usage, isRecord(message?.usage) ? message.usage : entryUsage);
    if (entry.type === "compaction") counts.compactions += 1;
    if (entry.type === "usage" && entry.kind === "cache_warm") {
      const cost = usageCost(entryUsage?.cost);
      if (cost !== undefined) counts.warmCost = (counts.warmCost ?? 0) + cost;
    }
    const role = message?.role;
    if (role === "user") counts.user += 1;
    else if (role === "assistant") counts.assistant += 1;
    else if (role === "toolResult") counts.toolCalls += 1;
  }
  return stats;
}

export function collectCounts(sessionManager: SessionManager): SessionCounts {
  const entries = sessionManager.getEntries();
  return collectSessionStats(Array.isArray(entries) ? entries : []).counts;
}

interface Segment {
  label: string;
  text: string;
  /** Icon + `label:text`, the exact string whose display width is budgeted. */
  rendered: string;
}

const SEGMENT_SEPARATOR = " | ";

function columnLimit(width: number): number {
  return Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
}

/** Greedy pack of `label:text` segments into rows no wider than `width`. */
export function packSegments(segments: readonly Segment[], width: number): Segment[][] {
  const limit = columnLimit(width);
  const rows: Segment[][] = [];
  let row: Segment[] = [];
  let rowWidth = 0;
  for (const segment of segments) {
    const segmentWidth = Bun.stringWidth(segment.rendered);
    const added = row.length === 0 ? segmentWidth : rowWidth + SEGMENT_SEPARATOR.length + segmentWidth;
    if (row.length > 0 && added > limit) {
      rows.push(row);
      row = [segment];
      rowWidth = segmentWidth;
    } else {
      row.push(segment);
      rowWidth = added;
    }
  }
  if (row.length > 0) rows.push(row);
  // Avoid a one-field orphan row: when the tail holds a single segment and the
  // row above it has room, move the last segment down.
  if (rows.length > 1) {
    const last = rows[rows.length - 1];
    const previous = rows[rows.length - 2];
    if (last.length === 1 && previous.length >= 3) {
      const moved = previous[previous.length - 1];
      const candidate = [moved, ...last];
      const width = candidate.reduce((sum, item, index) => sum + Bun.stringWidth(item.rendered) + (index > 0 ? SEGMENT_SEPARATOR.length : 0), 0);
      if (width <= limit) {
        previous.pop();
        rows[rows.length - 1] = candidate;
      }
    }
  }
  return rows;
}

function wrapLine(line: string, width: number): string[] {
  const lines: string[] = [];
  let current = "";
  let columns = 0;
  for (const { segment } of graphemes.segment(line)) {
    const segmentWidth = Bun.stringWidth(segment);
    const nextWidth = segmentWidth > width ? 1 : segmentWidth;
    if (columns + nextWidth > width) {
      lines.push(current);
      current = "";
      columns = 0;
    }
    current += segmentWidth > width ? "…" : segment;
    columns += nextWidth;
  }
  lines.push(current);
  return lines;
}

function unrefTimer(timer: unknown): void {
  if (timer !== null && typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }
}

async function readGitState(cwd: string, signal: AbortSignal): Promise<GitState | undefined> {
  try {
    const child = Bun.spawn(["git", "--no-optional-locks", "status", "--porcelain=v2", "--branch"], {
      cwd,
      signal,
      timeout: 10_000,
      killSignal: "SIGKILL",
      stdout: "pipe",
      stderr: "ignore",
    });
    const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (exitCode !== 0) return undefined;

    const state: GitState = { branch: undefined, ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0 };
    let branchHead: string | undefined;
    for (const line of output.split(/\r?\n/)) {
      if (line.startsWith("# branch.head ")) {
        branchHead = line.slice("# branch.head ".length);
      } else if (line.startsWith("# branch.ab ")) {
        const counts = /^# branch\.ab \+(\d+) -(\d+)$/.exec(line);
        state.ahead = integerCount(Number(counts?.[1])) ?? 0;
        state.behind = integerCount(Number(counts?.[2])) ?? 0;
      } else if (line.startsWith("? ")) {
        state.untracked += 1;
      } else if (/^[12u] [MTADRCU.]{2} /.test(line)) {
        if (line[2] !== ".") state.staged += 1;
        if (line[3] !== ".") state.unstaged += 1;
      }
    }
    if (!branchHead) return undefined;
    state.branch = branchHead === "(detached)" ? undefined : branchHead;
    return state;
  } catch {
    return undefined;
  }
}

function formatGitState(state: GitState | undefined, branchMaximumLength: number): string {
  if (!state) return "n/a";
  const sync = `${state.ahead > 0 ? ` ↑${state.ahead}` : ""}${state.behind > 0 ? ` ↓${state.behind}` : ""}`;
  return `${abbreviate(displayText(state.branch, "detached"), branchMaximumLength)}${sync} +${state.staged} ~${state.unstaged} ?${state.untracked}`;
}

/** Active/paused plan, goal, vibe, loop modes as `plan+goal`; empty when inactive. */
export function formatModes(state: unknown): string {
  if (!isRecord(state)) return "";
  const labels: string[] = [];
  for (const mode of ["plan", "goal", "vibe", "loop"]) {
    const value = state[mode];
    if (value === "active") labels.push(mode);
    else if (value === "paused") labels.push(`${mode}:paused`);
  }
  return labels.join("+");
}

function formatServiceTiers(value: unknown): string {
  if (!isRecord(value)) return "n/a";
  let tiers = "";
  for (const family in value) {
    if (!Object.hasOwn(value, family)) continue;
    const tier = displayText(value[family]).trim();
    const name = displayText(family).trim();
    if (!name || !tier) continue;
    tiers += `${tiers ? "," : ""}${name}=${tier}`;
    if (tiers.length > MAX_TEXT_LENGTH) return displayText(tiers);
  }
  return tiers || "n/a";
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFunction(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === "function";
}

function themeIcon(theme: Theme, name: string, fallback: string): string {
  return displayText(theme.icon[name], fallback);
}

function resolveTheme(value: unknown): Theme {
  if (isRecord(value) && isFunction(value.fg)) {
    const fg = value.fg;
    const icons = isRecord(value.icon) ? value.icon : {};
    return {
      fg: (color, text) => {
        try {
          const rendered = fg.call(value, color, text);
          return typeof rendered === "string" && rendered ? rendered : text;
        } catch {
          return text;
        }
      },
      icon: icons,
    };
  }
  return { fg: (_color, text) => text, icon: {} };
}

interface SegmentStyle {
  color: string;
  icon: string;
  fallback: string;
}

/** Label -> theme color and icon. Icons participate in width budgeting. */
const SEGMENT_STYLES: Record<string, SegmentStyle> = {
  Model: { color: "statusLineModel", icon: "model", fallback: "◆" },
  Thinking: { color: "accent", icon: "thinking", fallback: "◈" },
  Tier: { color: "dim", icon: "model", fallback: "◇" },
  State: { color: "accent", icon: "status", fallback: "●" },
  Mode: { color: "warning", icon: "status", fallback: "◆" },
  Agent: { color: "accent", icon: "task", fallback: "⇉" },
  WS: { color: "statusLinePath", icon: "folder", fallback: "▣" },
  Git: { color: "statusLineGitDirty", icon: "branch", fallback: "⎇" },
  Session: { color: "accent", icon: "session", fallback: "◌" },
  Sid: { color: "dim", icon: "session", fallback: "#" },
  Turns: { color: "dim", icon: "session", fallback: "↻" },
  Msgs: { color: "dim", icon: "session", fallback: "✉" },
  Entries: { color: "dim", icon: "session", fallback: "≡" },
  Context: { color: "statusLineContext", icon: "context", fallback: "◐" },
  Cache: { color: "statusLineSpend", icon: "cache", fallback: "◫" },
  In: { color: "statusLineSpend", icon: "input", fallback: "←" },
  Out: { color: "statusLineOutput", icon: "output", fallback: "→" },
  Read: { color: "statusLineSpend", icon: "cache", fallback: "◫" },
  Write: { color: "statusLineSpend", icon: "cache", fallback: "◫" },
  Rate: { color: "statusLineOutput", icon: "throughput", fallback: "↯" },
  Avg: { color: "statusLineOutput", icon: "throughput", fallback: "≈" },
  Warm: { color: "statusLineSpend", icon: "cache", fallback: "♨" },
  Calls: { color: "dim", icon: "tool", fallback: "⌘" },
  PerTurn: { color: "statusLineCost", icon: "cost", fallback: "$" },
  Tool: { color: "accent", icon: "tool", fallback: "⚙" },
  Jobs: { color: "accent", icon: "task", fallback: "⋮" },
  Tools: { color: "dim", icon: "tool", fallback: "⚒" },
  Compactions: { color: "dim", icon: "context", fallback: "⊟" },
  Pending: { color: "warning", icon: "task", fallback: "…" },
  Review: { color: "warning", icon: "status", fallback: "✓" },
  Cost: { color: "statusLineCost", icon: "cost", fallback: "$" },
  Burn: { color: "statusLineCost", icon: "cost", fallback: "$" },
  Turn: { color: "dim", icon: "time", fallback: "◷" },
  Time: { color: "dim", icon: "time", fallback: "◷" },
  Clock: { color: "dim", icon: "time", fallback: "◷" },
};

export class FullStatusWidget implements Widget {
  private history?: { entries: readonly unknown[]; length: number; stats: SessionStats };

  constructor(
    private readonly context: ExtensionContext,
    private readonly thinkingLevel: () => string | undefined,
    private readonly serviceTiers: () => unknown,
    private readonly activeTools: () => readonly string[] | undefined,
    private readonly startedAt: number,
    private readonly gitState: () => GitState | undefined,
    private readonly runtimeState: RuntimeState,
    private readonly theme: Theme,
  ) {}

  private sessionStats() {
    const manager = this.context.sessionManager;
    const view = manager.getEntriesView?.();
    if (!Array.isArray(view)) {
      const entries = manager.getEntries();
      const list = Array.isArray(entries) ? entries : [];
      this.history = undefined;
      return { ...collectSessionStats(list), length: list.length };
    }
    // OMP appends to its live view and replaces the array when rewriting history.
    const previous = this.history;
    const stats = previous?.entries === view && previous.length <= view.length
      ? collectSessionStats(view, previous.length, previous.stats)
      : collectSessionStats(view);
    this.history = { entries: view, length: view.length, stats };
    return { ...stats, length: view.length };
  }

  render(width: number): string[] {
    width = columnLimit(width);
    const now = Date.now();
    const contextUsage = this.context.getContextUsage();
    const { counts, usage, length } = this.sessionStats();
    const sessionName = displayText(this.context.sessionManager.getSessionName(), "unnamed");
    const model = [displayText(this.context.model?.provider), displayText(this.context.model?.id)].filter(Boolean).join("/") || "unknown";
    const elapsedMilliseconds = nonNegativeNumber(now - this.startedAt) ?? 0;
    const elapsedSeconds = Math.max(1, Math.floor(elapsedMilliseconds / 1_000));
    const cacheTotal = usage.input + usage.cacheRead;
    const cacheHit = cacheTotal > 0 && Number.isFinite(cacheTotal) ? `${(usage.cacheRead / cacheTotal * 100).toFixed(1)}%` : "n/a";
    const contextTokens = nonNegativeNumber(contextUsage?.tokens);
    const contextWindow = nonNegativeNumber(contextUsage?.contextWindow);
    const contextPercent = nonNegativeNumber(contextUsage?.percent);
    const contextLeft = contextTokens !== undefined && contextWindow !== undefined
      ? Math.max(0, contextWindow - contextTokens)
      : undefined;
    const contextText = contextPercent === undefined || !contextWindow
      ? "n/a"
      : `${contextPercent.toFixed(1)}% · ${contextTokens === undefined ? "?" : formatCount(contextTokens)}/${formatCount(contextWindow)} · ${contextLeft === undefined ? "?" : formatCount(contextLeft)} left`;
    const costText = formatCost(usage.cost, 3);
    const valueWidth = Math.max(12, Math.floor(width * 0.45));
    const thinkingText = abbreviate(displayText(this.thinkingLevel(), "default"), 12);
    const modelText = abbreviate(model, Math.max(12, width - Bun.stringWidth(thinkingText) - 24));
    const workspaceText = abbreviate(displayText(this.context.cwd, "n/a"), valueWidth);
    const gitText = formatGitState(this.gitState(), valueWidth);
    const sessionText = abbreviate(sessionName, valueWidth);
    const id = this.context.sessionManager.getSessionId?.();
    const sessionId = displayText(typeof id === "string" ? id.slice(0, 6) : undefined, "n/a");
    const reviewText = this.context.getPendingPlanReview?.() ? "open" : "none";
    const runtime = this.runtimeState;
    const messagesText = `${counts.user}/${counts.assistant}`;
    const billedTokens = usage.input + usage.output;
    const averageTurnTokens = runtime.turnIndex > 0 ? formatCount(Math.round(billedTokens / runtime.turnIndex)) : "n/a";
    const averageTurnTime = runtime.turnIndex > 0 ? formatDuration(elapsedMilliseconds / runtime.turnIndex) : "n/a";
    const warmText = formatCost(counts.warmCost, 3);
    const costPerTurn = usage.cost != null && runtime.turnIndex > 0
      ? formatCost(usage.cost / runtime.turnIndex, 3)
      : "n/a";
    const hourlyCost = usage.cost != null && elapsedMilliseconds >= 60_000
      ? usage.cost / (elapsedMilliseconds / 3_600_000) : undefined;
    const burnRate = hourlyCost !== undefined && Number.isFinite(hourlyCost) ? `${formatCost(hourlyCost, 2)}/h` : "n/a";
    const stateAge = formatDuration(now - runtime.statusSince);
    const stateText = runtime.status === "retrying" && runtime.retryAttempt !== undefined && runtime.retryMaxAttempts !== undefined
      ? `retry ${runtime.retryAttempt}/${runtime.retryMaxAttempts} · ${stateAge}`
      : `${runtime.status} · ${stateAge}`;
    const toolText = runtime.toolName
      ? `${abbreviate(displayText(runtime.toolName, "unknown"), Math.max(16, Math.floor(width * 0.15)))} · ${formatDuration(now - (runtime.toolStartedAt ?? now))}`
      : "n/a";
    const snapshot = this.context.getAsyncJobSnapshot?.();
    const queued = integerCount(snapshot?.delivery?.queued);
    const jobsText = isRecord(snapshot)
      ? `${Array.isArray(snapshot.running) ? snapshot.running.length : 0} running · ${Array.isArray(snapshot.recent) ? snapshot.recent.length : 0} recent${queued ? ` · ${queued} queued` : ""}`
      : "n/a";
    const pendingText = this.context.hasPendingMessages?.() ? "yes" : "no";
    const modes = this.context.sessionModes;
    const modesText = formatModes(typeof modes?.getState === "function" ? modes.getState() : undefined);
    const agent = this.context.agent;
    const agentText = agent?.kind === "sub" ? abbreviate(displayText(agent.name, "sub"), 16) : "";
    const activeTools = this.activeTools?.();
    // Segments flow instead of living in fixed rows: the same reading order,
    // packed to the terminal width, so a wide terminal uses fewer rows and a
    // narrow one wraps rather than dropping fields.
    const segment = (label: string, text: string): Segment => {
      const style = SEGMENT_STYLES[label];
      const icon = style ? themeIcon(this.theme, style.icon, style.fallback) : "";
      return { label, text, rendered: icon ? `${icon} ${label}:${text}` : `${label}:${text}` };
    };
    // Six themed blocks, kept in the order the widget has always used:
    // run configuration -> location -> session -> tokens -> work in flight ->
    // cost and time. A block wraps inside itself when the terminal is narrow,
    // so a wide terminal stays six lines and a narrow one grows rows without
    // interleaving unrelated fields.
    const groups: Segment[][] = [
      [
        segment("Model", modelText),
        segment("Thinking", thinkingText),
        segment("Tier", formatServiceTiers(this.serviceTiers())),
        segment("State", stateText),
        ...(modesText ? [segment("Mode", modesText)] : []),
        ...(agentText ? [segment("Agent", agentText)] : []),
      ],
      [segment("WS", workspaceText), segment("Git", gitText)],
      [
        segment("Session", sessionText),
        segment("Sid", sessionId),
        segment("Turns", String(runtime.turnIndex)),
        segment("Msgs", messagesText),
        segment("Entries", String(length)),
        segment("Context", contextText),
      ],
      [
        segment("Cache", cacheHit),
        segment("In", formatCount(usage.input)),
        segment("Out", formatCount(usage.output)),
        segment("Read", formatCount(usage.cacheRead)),
        segment("Write", formatCount(usage.cacheWrite)),
        segment("Rate", `${formatCount(Math.round(billedTokens / elapsedSeconds))} tok/s`),
        segment("Avg", `${averageTurnTokens}/turn`),
        segment("Warm", warmText),
      ],
      [
        segment("Tool", toolText),
        segment("Jobs", jobsText),
        segment("Tools", Array.isArray(activeTools) ? String(activeTools.length) : "n/a"),
        segment("Calls", String(counts.toolCalls)),
        segment("Compactions", String(counts.compactions)),
        segment("Pending", pendingText),
        segment("Review", reviewText),
      ],
      [
        segment("Cost", costText),
        segment("PerTurn", costPerTurn),
        segment("Burn", burnRate),
        segment("Turn", averageTurnTime),
        segment("Time", formatDuration(elapsedMilliseconds)),
        segment("Clock", new Date().toLocaleTimeString()),
      ],
    ];
    const separator = this.theme.fg("dim", SEGMENT_SEPARATOR);
    const colorize = (label: string, text: string) => this.theme.fg(SEGMENT_STYLES[label].color, text);
    return groups.flatMap(group => packSegments(group, width)).flatMap(row => {
      const [first] = row;
      if (row.length === 1 && Bun.stringWidth(first.rendered) > width) {
        return wrapLine(first.rendered, width).map(line => colorize(first.label, line));
      }
      return [row.map(item => colorize(item.label, item.rendered)).join(separator)];
    });
  }
}
export default function registerFullStatusWidget(pi: MinimalPi): void {
  let tui: Tui | undefined;
  let stopSession: (() => void) | undefined;
  const ACTIVE_GIT_INTERVAL_MS = 5_000;
  const IDLE_GIT_INTERVAL_MS = 20_000;
  let runtimeState: RuntimeState = { status: "idle", statusSince: Date.now(), turnIndex: 0 };

  function requestRender(): void {
    tui?.requestRender();
  }

  function setRuntimeStatus(status: RuntimeState["status"]): void {
    runtimeState.status = status;
    runtimeState.statusSince = Date.now();
    if (status !== "tool") {
      runtimeState.toolName = undefined;
      runtimeState.toolStartedAt = undefined;
    }
    requestRender();
  }

  function shutdown(): void {
    stopSession?.();
    stopSession = undefined;
    tui = undefined;
  }

  function install(_event: unknown, context: ExtensionContext): void {
    shutdown();
    if (context.mode !== "tui") return;
    const startedAt = Date.now();
    const runtime: RuntimeState = { status: "idle", statusSince: startedAt, turnIndex: 0 };
    runtimeState = runtime;
    const controller = new AbortController();
    const { signal } = controller;
    let gitState: GitState | undefined;
    let gitReadInFlight = false;
    let lastGitReadAt = -Infinity;

    async function refreshGit(): Promise<void> {
      const interval = runtime.status === "idle" ? IDLE_GIT_INTERVAL_MS : ACTIVE_GIT_INTERVAL_MS;
      if (signal.aborted || gitReadInFlight || performance.now() - lastGitReadAt < interval) return;
      gitReadInFlight = true;
      const state = await readGitState(context.cwd, signal);
      if (signal.aborted) return;
      gitReadInFlight = false;
      lastGitReadAt = performance.now();
      gitState = state;
      requestRender();
    }

    context.ui.setWidget("full-status", (nextTui, theme) => {
      if (signal.aborted) return { render: () => [] };
      tui = nextTui;
      return new FullStatusWidget(
        context,
        () => pi.getThinkingLevel(),
        () => pi.getServiceTiers?.(),
        () => pi.getActiveTools?.(),
        startedAt,
        () => gitState,
        runtime,
        resolveTheme(theme),
      );
    }, { placement: "aboveEditor" });
    const timer = setInterval(() => {
      if (signal.aborted) return;
      requestRender();
      void refreshGit();
    }, 1_000);
    unrefTimer(timer);
    stopSession = () => {
      clearInterval(timer);
      controller.abort();
    };
    void refreshGit();
  }

  function refresh(_event: unknown, context: ExtensionContext): void {
    if (context.mode === "tui") requestRender();
  }

  function onAgentStart(_event: unknown, context: ExtensionContext): void {
    if (context.mode !== "tui") return;
    setRuntimeStatus("thinking");
  }

  function onAgentEnd(event: unknown, context: ExtensionContext): void {
    if (context.mode !== "tui") return;
    const willContinue = isRecord(event) && event.willContinue === true;
    setRuntimeStatus(willContinue ? "thinking" : "idle");
  }

  function onTurnStart(event: unknown, context: ExtensionContext): void {
    if (context.mode !== "tui") return;
    const index = isRecord(event) ? integerCount(event.turnIndex) : undefined;
    if (index !== undefined && index < Number.MAX_SAFE_INTEGER) runtimeState.turnIndex = index + 1;
    setRuntimeStatus("thinking");
  }

  function onToolStart(event: unknown, context: ExtensionContext): void {
    if (context.mode !== "tui") return;
    runtimeState.toolName = isRecord(event) && typeof event.toolName === "string" ? event.toolName : "unknown";
    runtimeState.toolStartedAt = Date.now();
    setRuntimeStatus("tool");
  }

  function onToolEnd(_event: unknown, context: ExtensionContext): void {
    if (context.mode !== "tui") return;
    setRuntimeStatus(context.isIdle() ? "idle" : "thinking");
  }

  function onCompactionStart(_event: unknown, context: ExtensionContext): void {
    if (context.mode !== "tui") return;
    setRuntimeStatus("compacting");
  }

  function onCompactionEnd(event: unknown, context: ExtensionContext): void {
    if (context.mode !== "tui") return;
    const failed = isRecord(event) && (event.aborted === true || typeof event.errorMessage === "string");
    setRuntimeStatus(failed ? "error" : context.isIdle() ? "idle" : "thinking");
  }

  function onRetryStart(event: unknown, context: ExtensionContext): void {
    if (context.mode !== "tui") return;
    const attempt = isRecord(event) ? integerCount(event.attempt) : undefined;
    const maxAttempts = isRecord(event) ? integerCount(event.maxAttempts) : undefined;
    runtimeState.retryAttempt = attempt && maxAttempts && attempt <= maxAttempts ? attempt : undefined;
    runtimeState.retryMaxAttempts = maxAttempts;
    setRuntimeStatus("retrying");
  }

  function onRetryEnd(event: unknown, context: ExtensionContext): void {
    if (context.mode !== "tui") return;
    const failed = isRecord(event) && event.success === false;
    runtimeState.retryAttempt = undefined;
    runtimeState.retryMaxAttempts = undefined;
    setRuntimeStatus(failed ? "error" : context.isIdle() ? "idle" : "thinking");
  }

  function onApprovalRequested(_event: unknown, context: ExtensionContext): void {
    if (context.mode !== "tui") return;
    setRuntimeStatus("waiting");
  }

  // OMP switches session in-process (/new, /resume, /fork) without emitting session_start.
  for (const event of ["session_start", "session_switch", "session_branch", "session_tree"]) pi.on(event, install);
  pi.on("model_select", refresh);
  pi.on("thinking_level_select", refresh);
  pi.on("agent_start", onAgentStart);
  pi.on("agent_end", onAgentEnd);
  pi.on("turn_start", onTurnStart);
  pi.on("tool_execution_start", onToolStart);
  pi.on("tool_execution_end", onToolEnd);
  pi.on("tool_approval_requested", onApprovalRequested);
  pi.on("auto_compaction_start", onCompactionStart);
  pi.on("auto_compaction_end", onCompactionEnd);
  pi.on("auto_retry_start", onRetryStart);
  pi.on("auto_retry_end", onRetryEnd);
  pi.on("message_end", refresh);
  pi.on("session_shutdown", shutdown);
}
