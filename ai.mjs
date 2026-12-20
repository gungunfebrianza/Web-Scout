// Web-scout ask-AI - Node-side reimplementation of
// js/capital-cognitive-provider-ai-council.js's invokeCognitiveModel
// contract (same request/response/error shape, same 30s timeout), since
// that file is browser-only and this runs in a Node process. The backend
// route (/api/cfi/cognitive/analyze) is a thin, schema-agnostic passthrough
// - any {system_prompt, user_prompt} pair of strings is accepted, so this
// completely unrelated dev-tool feature can safely reuse it with its own
// custom prompts.
//
// The backend's actual host:port is NOT fixed anywhere in this repo's code
// (README documents --port 8000 as a default; a live dev instance may run
// on a different port) - always configurable via WEBSCOUT_AI_BACKEND_URL,
// never hardcoded.

export const DEFAULT_BACKEND_URL = 'http://127.0.0.1:8000/api/cfi/cognitive/analyze';
const TIMEOUT_MS = 30000;

const MAX_ACTIONS = 20;
const MAX_SNAPSHOTS = 15;
const MAX_DIFFS = 10;
const MAX_ERRORS = 10;
const MAX_FIELD_CHARS = 800;
const MAX_DIFF_JSON_CHARS = 4000;
const MAX_TOTAL_PROMPT_CHARS = 12000;

function truncate(str, max) {
  if (str == null) return str;
  const s = typeof str === 'string' ? str : JSON.stringify(str);
  if (s.length <= max) return s;
  return `${s.slice(0, max)}...[truncated, ${s.length - max} more chars]`;
}

const SYSTEM_PROMPT = `You are helping a developer understand what happened during a local browser-instrumentation session called "Web-scout". Every observation and mutation was made through a deterministic tool, never invented - you are explaining REAL recorded evidence, not guessing.

You will be given, as JSON in the user message: the session's stated goal and context, a chronological list of recorded actions (each with its type, parameters, result, and optional narrated intent), a list of IndexedDB state snapshots (row counts per store, not full dumps), a list of state diffs between two snapshots (added/removed/changed rows per store), plus optional compressed session intelligence (episodes, waste, causality/repair edges, console/network errors, Verity results, and matched known issues), and the developer's question.

Frame your answer explicitly in these terms: GOAL (what the session was trying to establish) -> ACTIONS (what was actually done, in order) -> BEFORE/AFTER STATE (what the snapshots show) -> DIFF (what concretely changed, per store). Never claim a mutation happened unless a diff or snapshot in the supplied evidence actually shows it. If the supplied evidence does not answer the question, say so plainly rather than speculating.

Respond in plain prose, not JSON.`;

// Builds the user_prompt payload, applying the truncation/size caps
// described in tools/web-scout/README.md, so a long session's action log
// can never blow past the backend's context budget. Bounds snapshots/diffs
// and auxiliary summaries before trimming actions so actions are never
// starved down to [] by oversized diff payloads.
function compactCounts(counts) {
  if (!counts || typeof counts !== 'object') return counts;
  const nonZero = {};
  let totalStores = 0;
  for (const [k, v] of Object.entries(counts)) {
    totalStores += 1;
    if (v) nonZero[k] = v;
  }
  return Object.keys(nonZero).length < totalStores ? { ...nonZero, __emptyStores: totalStores - Object.keys(nonZero).length } : nonZero;
}

function selectActionSlice(actions, question, focusActionId) {
  const list = actions ?? [];
  if (list.length <= MAX_ACTIONS) return list.slice().reverse();
  const focusId = Number.isInteger(Number(focusActionId)) && Number(focusActionId) > 0
    ? Number(focusActionId)
    : (() => { const m = /#(\d+)\b/.exec(String(question ?? '')); return m ? Number(m[1]) : null; })();
  if (focusId) {
    const chrono = list.slice().reverse();
    const idx = chrono.findIndex((a) => a.id === focusId);
    if (idx !== -1) {
      const half = Math.floor(MAX_ACTIONS / 2);
      const start = Math.max(0, Math.min(chrono.length - MAX_ACTIONS, idx - half));
      return chrono.slice(start, start + MAX_ACTIONS);
    }
  }
  return list.slice(0, MAX_ACTIONS).slice().reverse();
}

function buildUserPrompt({ session, actions, snapshots, diffs, question, focusActionId, viz, consoleErrors, netErrors, verityRuns, knownIssues }) {
  // actions arrives most-recent-first (DB default order); take a window of MAX_ACTIONS
  // (centered around focusActionId / #id in question when present, else the most recent)
  // and present chronologically (oldest first).
  let actionSlice = selectActionSlice(actions, question, focusActionId);
  let snapSlice = (snapshots ?? []).slice(0, MAX_SNAPSHOTS);
  let diffSlice = (diffs ?? []).slice(0, MAX_DIFFS);
  let includeDiffBodies = true;
  let includeExtras = true;

  const rawEpisodes = Array.isArray(viz?.episodes) ? viz.episodes : (Array.isArray(viz?.episodes?.episodes) ? viz.episodes.episodes : []);
  const wasteTotals = viz?.waste?.totals ?? viz?.waste;
  const causalityCount = Array.isArray(viz?.causality) ? viz.causality.length : (viz?.causality?.edges?.length ?? 0);
  const compactViz = viz ? {
    episodes: rawEpisodes.slice(-8).map((e) => ({
      id: e.id,
      label: e.label ?? e.title,
      kind: e.kind ?? e.outcome,
      count: e.counts?.actions ?? e.actions?.length ?? e.count ?? 0,
      failed: e.counts?.failed ?? e.failed ?? 0,
    })),
    insights: (viz.stateMachine?.insights ?? []).slice(0, 6),
    waste: wasteTotals ? {
      wastedMs: wasteTotals.wastedMs ?? wasteTotals.totalMs ?? 0,
      wastedCalls: wasteTotals.wastedCalls ?? wasteTotals.redundantCount ?? 0,
      wastePct: wasteTotals.wastePct ?? undefined,
    } : undefined,
    causalityEdges: causalityCount,
    recordedRepairEdges: (viz.recordedRepairEdges ?? []).slice(0, 10),
  } : undefined;
  const compactConsole = (consoleErrors ?? []).slice(0, MAX_ERRORS).map((e) => ({ level: e.level, message: truncate(e.message, 240), ts: e.occurred_at ?? e.ts }));
  const compactNet = (netErrors ?? []).slice(0, MAX_ERRORS).map((e) => ({ method: e.method, url: truncate(e.url, 180), status: e.status, error: truncate(e.error, 160) }));
  const compactVerity = (verityRuns ?? []).slice(0, 5).map((v) => ({ id: v.id, label: v.label, passed: v.passed == null ? null : !!v.passed, passCount: v.passed_count ?? v.pass_count ?? 0, failCount: v.failed_count ?? v.fail_count ?? 0 }));
  const compactIssues = (knownIssues ?? []).slice(0, 8).map((k) => ({ id: k.id, description: truncate(k.description, 160), remediation: truncate(typeof k.remediation === 'string' ? k.remediation : k.remediation?.text, 160) }));

  const buildPayload = () => ({
    goal: session.goal,
    context: session.context,
    actions: actionSlice.map((a) => ({
      id: a.id, type: a.type, ok: !!a.ok, error: a.error,
      ...(a.intent ? { intent: truncate(a.intent, 200) } : {}),
      params: truncate(a.params, MAX_FIELD_CHARS),
      result: truncate(a.result, MAX_FIELD_CHARS),
      started_at: a.started_at, duration_ms: a.duration_ms,
    })),
    snapshots: snapSlice.map((s) => ({ id: s.id, taken_at: s.taken_at, counts: compactCounts(s.counts), byte_size: s.byte_size })),
    diffs: diffSlice.map((d) => {
      const summaryOnly = { id: d.id, from_snapshot_id: d.snapshot_from_id, to_snapshot_id: d.snapshot_to_id, computed_at: d.computed_at, summary: d.summary };
      if (includeDiffBodies && d.diff !== undefined) {
        const diffStr = JSON.stringify(d.diff);
        if (diffStr.length < MAX_DIFF_JSON_CHARS) return { ...summaryOnly, diff: d.diff };
        return { ...summaryOnly, diff_omitted: `full diff is ${diffStr.length} chars - see the dashboard for detail` };
      }
      return summaryOnly;
    }),
    ...(includeExtras && compactViz ? { viz: compactViz } : {}),
    ...(includeExtras && compactConsole.length ? { consoleErrors: compactConsole } : {}),
    ...(includeExtras && compactNet.length ? { netErrors: compactNet } : {}),
    ...(includeExtras && compactVerity.length ? { verityRuns: compactVerity } : {}),
    ...(includeExtras && compactIssues.length ? { knownIssues: compactIssues } : {}),
    question,
  });

  let payload = buildPayload();
  let serialized = JSON.stringify(payload);
  // Shed optional weight in priority order before dropping actions.
  if (serialized.length > MAX_TOTAL_PROMPT_CHARS && includeDiffBodies) {
    includeDiffBodies = false;
    serialized = JSON.stringify(buildPayload());
  }
  if (serialized.length > MAX_TOTAL_PROMPT_CHARS && includeExtras) {
    includeExtras = false;
    serialized = JSON.stringify(buildPayload());
  }
  while (serialized.length > MAX_TOTAL_PROMPT_CHARS && (snapSlice.length > 1 || diffSlice.length > 1)) {
    if (snapSlice.length > 1) snapSlice = snapSlice.slice(0, Math.max(1, Math.floor(snapSlice.length / 2)));
    if (diffSlice.length > 1) diffSlice = diffSlice.slice(0, Math.max(1, Math.floor(diffSlice.length / 2)));
    serialized = JSON.stringify(buildPayload());
  }
  while (serialized.length > MAX_TOTAL_PROMPT_CHARS && actionSlice.length > 0) {
    actionSlice = actionSlice.slice(1); // drop oldest first
    serialized = JSON.stringify(buildPayload());
  }
  return serialized;
}

export function buildPrompt(args) {
  return {
    system_prompt: SYSTEM_PROMPT,
    user_prompt: buildUserPrompt(args),
  };
}

export async function askAI({ system_prompt, user_prompt }) {
  const backendUrl = process.env.WEBSCOUT_AI_BACKEND_URL || DEFAULT_BACKEND_URL;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res;
  try {
    res = await fetch(backendUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ system_prompt, user_prompt }),
      signal: controller.signal,
    });
  } catch (err) {
    throw new Error(err?.name === 'AbortError' ? 'AI backend request timed out.' : `AI backend unreachable at ${backendUrl}: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new Error(`AI backend returned HTTP ${res.status}.`);
  }
  const body = await res.json();
  if (body.status === 'error') {
    throw new Error(body.error || 'AI backend reported an error.');
  }
  return body.text;
}
