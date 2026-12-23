// The decision log and the calibration loop. Each turn leaves one record: what the decision model said, what the
// router picked, and what happened next (a manual /model override, an escalation). `tune` reads the records and
// suggests which way the thresholds should move. Records hold labels and numbers only, never prompt text.

import { mostLikely } from './features.ts';
import { rank } from './tiers.ts';
import type { Activity, Decision, Distribution, Features, Mode, Preference, Reason, Scope, Tier } from './types.ts';

export type Outcome = 'ok' | 'override-up' | 'override-down' | 'escalated';

export type JournalRecord = {
  at: number;
  mode: Mode;
  tier: Tier;
  reason: Reason;
  /** Expected difficulty 0-4, rounded, or null without advice. */
  difficulty: number | null;
  confidence: number | null;
  activity: string | null;
  usedPercent: number | null;
  latencyMs: number | null;
  error: string | null;
  outcome: Outcome;
  /** The tier the decision model leaned toward, before the confidence filter, the hold and the plan caps. */
  lean?: Tier | null;
  /** Both plan windows, of which `usedPercent` is the higher. Absent in records from before 0.8.1. */
  fiveHour?: number | null;
  sevenDay?: number | null;
  /** The model the API reported answering the turn's latest reply. Absent before 0.12.1 and for a turn with no reply. */
  answered?: string | null;
  /** The session's own model, which would have run without the router. Absent before 0.14. */
  session?: string | null;
  /**
   * The rest of what a decision needs to be worked out again under other settings: the decision model's answers
   * (rounded), the Priority, and the context size that set the cache bar. Absent before 0.13; `answers` is null
   * without advice.
   */
  answers?: Answers | null;
  preference?: Preference;
  contextTokens?: number | null;
};

/** The decision model's answers as the log keeps them: numbers only, rounded to two places. */
export type Answers = {
  difficulty: number[];
  reasoning: number;
  scope: Distribution<Scope>;
  activity: Distribution<Activity>;
  security: number;
  continuation: number;
};

const round2 = (x: number): number => Math.round(x * 100) / 100;
const roundAll = <K extends string>(d: Distribution<K>): Distribution<K> =>
  Object.fromEntries(Object.entries(d).map(([k, p]) => [k, round2(Number(p) || 0)])) as Distribution<K>;

export function answersOf(f: Features): Answers {
  return {
    difficulty: f.difficulty.map(round2),
    reasoning: round2(f.reasoning),
    scope: roundAll(f.scope),
    activity: roundAll(f.activity),
    security: round2(f.security),
    continuation: round2(f.continuation),
  };
}

export const MAX_RECORDS = 400;

export function recordOf(args: {
  at: number;
  mode: Mode;
  session?: string | null;
  decision: Decision;
  features: Features | null;
  usedPercent: number | null;
  windows?: { fiveHour: number | null; sevenDay: number | null };
  latencyMs: number | null;
  error: string | null;
  preference?: Preference;
  contextTokens?: number | null;
}): JournalRecord {
  const f = args.features;
  const total = f ? f.difficulty.reduce((s, p) => s + p, 0) || 1 : 1;
  const top = f ? Object.entries(f.activity).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))[0] : undefined;
  return {
    at: args.at,
    mode: args.mode,
    tier: args.decision.tier,
    reason: args.decision.reason,
    difficulty: f ? Math.round(f.difficulty.reduce((s, p, i) => s + (p / total) * i, 0) * 10) / 10 : null,
    confidence: f ? Math.round(f.confidence * 100) / 100 : null,
    activity: top ? top[0] : null,
    usedPercent: args.usedPercent,
    latencyMs: args.latencyMs,
    error: args.error,
    outcome: 'ok',
    lean: args.decision.distribution ? mostLikely(args.decision.distribution) : null,
    fiveHour: args.windows?.fiveHour ?? null,
    sevenDay: args.windows?.sevenDay ?? null,
    session: args.session ?? null,
    answers: f ? answersOf(f) : null,
    ...(args.preference ? { preference: args.preference } : {}),
    contextTokens: args.contextTokens ?? null,
  };
}

export function append(records: JournalRecord[], record: JournalRecord): JournalRecord[] {
  return [...records, record].slice(-MAX_RECORDS);
}

/** Marks the newest record with what the person did after it: a manual model change counts against the pick. */
export function markOverride(records: JournalRecord[], chosen: Tier | null): JournalRecord[] {
  const last = records[records.length - 1];
  if (!last || !chosen || chosen === last.tier) return records;
  const outcome: Outcome = rank(chosen) > rank(last.tier) ? 'override-up' : 'override-down';
  return [...records.slice(0, -1), { ...last, outcome }];
}

/** Marks the newest record with the model the API reported answering; the same array when that is already marked. */
export function markAnswered(records: JournalRecord[], model: string): JournalRecord[] {
  const last = records[records.length - 1];
  return last && last.answered !== model ? [...records.slice(0, -1), { ...last, answered: model }] : records;
}

export function markEscalated(records: JournalRecord[]): JournalRecord[] {
  const last = records[records.length - 1];
  return last ? [...records.slice(0, -1), { ...last, outcome: 'escalated' }] : records;
}

export type Tuning = {
  decisions: number;
  upRate: number;
  downRate: number;
  /** Suggested preference, from the balance of corrections. */
  suggestion: 'raise' | 'lower' | 'keep';
  latencyMedianMs: number | null;
  errorRate: number;
  tierShare: Partial<Record<Tier, number>>;
  /** Where the decision model leaned, over the decisions that recorded it, and how many did. */
  leanShare: Partial<Record<Tier, number>>;
  leaned: number;
};

/**
 * Corrections upward (overrides up, escalations) mean the router picks too cheap; corrections downward mean too
 * expensive. Twenty decisions are needed before suggesting anything.
 */
export function tune(records: JournalRecord[]): Tuning {
  const decided = records.filter((r) => !r.error && r.mode !== 'off');
  const n = decided.length;
  const up = decided.filter((r) => r.outcome === 'override-up' || r.outcome === 'escalated').length;
  const down = decided.filter((r) => r.outcome === 'override-down').length;
  const latencies = records
    .map((r) => r.latencyMs)
    .filter((x): x is number => typeof x === 'number')
    .sort((a, b) => a - b);
  const share: Partial<Record<Tier, number>> = {};
  for (const r of decided) share[r.tier] = (share[r.tier] ?? 0) + 1 / n;
  const withLean = decided.filter((r) => r.lean);
  const leanShare: Partial<Record<Tier, number>> = {};
  for (const r of withLean) leanShare[r.lean as Tier] = (leanShare[r.lean as Tier] ?? 0) + 1 / withLean.length;
  const upRate = n ? up / n : 0;
  const downRate = n ? down / n : 0;
  return {
    decisions: n,
    upRate,
    downRate,
    suggestion: n < 20 ? 'keep' : upRate - downRate > 0.1 ? 'raise' : downRate - upRate > 0.1 ? 'lower' : 'keep',
    latencyMedianMs: latencies.length ? latencies[Math.floor(latencies.length / 2)] : null,
    errorRate: records.length ? records.filter((r) => r.error).length / records.length : 0,
    tierShare: share,
    leanShare,
    leaned: withLean.length,
  };
}
