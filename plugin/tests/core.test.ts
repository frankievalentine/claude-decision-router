import { expect, test } from 'claude-code/testing'
import { backendOf, confidenceOf, endpointFor, hostOf, parseAnswers, stillRunning, systemOneUrl, warmupBody } from '../src/classifier.ts'
import { mostLikely, tierConfidence, tierDistribution } from '../src/features.ts'
import { reasonText } from '../src/view.ts'
import { append, markAnswered, markOverride, recordOf, tune } from '../src/journal.ts'
import type { JournalRecord } from '../src/journal.ts'
import { capOf, decide, escalate, usageCap, initialState } from '../src/policy.ts'
import type { DecideInput } from '../src/policy.ts'
import { appendSpawn, escalatedTier, isCheaper, kindOf, MAX_SPAWN_RECORDS, pickFor, recordOfSpawn, summarize } from '../src/spawn.ts'
import { resolveOptions, savedChoices, settingLabel, upgradeSettings, valueOf } from '../src/settings.ts'
import { advisorCeiling, advisorRank, advisorRuns, routeFor, sameModel, tierOfModel } from '../src/tiers.ts'
import type { Activity, Features, Scope, Tier } from '../src/types.ts'

// A features object with difficulty concentrated on `level` (0-4).
function features(level: number, extra: Partial<Features> = {}): Features {
  const difficulty = [0, 0, 0, 0, 0]
  difficulty[level] = 0.9
  difficulty[Math.min(4, level + 1)] += 0.05
  difficulty[Math.max(0, level - 1)] += 0.05
  return {
    difficulty,
    confidence: 0.9,
    reasoning: [0.2, 0.8, 1.6, 2.4, 2.9][level],
    scope: { spot: level < 2 ? 1 : 0, file: level === 2 ? 1 : 0, many_files: level > 2 ? 1 : 0 },
    activity: { code: 1 },
    security: 0,
    continuation: 0,
    ...extra,
  }
}
// An answer the way decision models tend to give it: mostly easy, a little trivial or moderate.
function task(activity: Activity, scope: Scope, reasoning: number, difficulty = [0.1, 0.7, 0.2, 0, 0], extra: Partial<Features> = {}): Features {
  return { difficulty, confidence: 0.9, reasoning, scope: { [scope]: 1 }, activity: { [activity]: 1 }, security: 0, continuation: 0, ...extra }
}
const SETTINGS = { preference: 'balanced', allowFable: true } as const
const dist = (f: Features) => tierDistribution(f, SETTINGS)
const input = (over: Partial<DecideInput>): DecideInput => ({
  state: initialState(),
  distribution: null,
  confidence: 0.9,
  continuation: 0,
  usage: { usedPercent: 10 },
  contextTokens: 20_000,
  preference: 'balanced',
  minConfidence: 0.45,
  baseline: 'sonnet',
  ...over,
})

test('features map to the expected tiers', async () => {
  expect(mostLikely(dist(features(0)))).toBe('haiku')
  expect(mostLikely(dist(features(2)))).toBe('sonnet')
  expect(mostLikely(dist(features(3)))).toBe('opus')
  expect(mostLikely(dist(features(4)))).toBe('fable')
})

test('Fable is gated: off, security work, or not clearly very hard', async () => {
  expect(mostLikely(tierDistribution(features(4), { preference: 'balanced', allowFable: false }))).toBe('opus')
  expect(mostLikely(dist(features(4, { security: 0.9 })))).toBe('opus')
  const unsure = features(4)
  unsure.difficulty = [0, 0, 0.2, 0.4, 0.4]
  expect(dist(unsure).fable ?? 0).toBe(0)
})

test('security work never runs on Haiku', async () => {
  expect(dist(features(0, { security: 0.8 })).haiku).toBe(0)
})

test('the distribution keeps uncertainty instead of one tier', async () => {
  const f = features(2)
  f.difficulty = [0, 0.1, 0.45, 0.45, 0]
  const d = dist(f)
  expect((d.sonnet ?? 0) > 0.3 && (d.opus ?? 0) > 0.3).toBe(true)
})

test('Best answers puts easy code across a few files on Opus, where Balanced keeps Sonnet', async () => {
  const code = task('code', 'few_files', 1)
  expect(mostLikely(tierDistribution(code, { preference: 'quality', allowFable: false }))).toBe('opus')
  expect(mostLikely(tierDistribution(code, { preference: 'balanced', allowFable: false }))).toBe('sonnet')
  // Easy reading in a few files stays on Sonnet, and trivial docs on Haiku, even on Best answers.
  expect(mostLikely(tierDistribution(task('explore', 'few_files', 1), { preference: 'quality', allowFable: false }))).toBe('sonnet')
  const trivial = task('docs', 'spot', 0.3, [0.8, 0.2, 0, 0, 0])
  expect(mostLikely(tierDistribution(trivial, { preference: 'quality', allowFable: false }))).toBe('haiku')
})

test('Best answers opens Fable to hard work with substantial reasoning; Balanced still needs very hard', async () => {
  const hard = task('debug', 'many_files', 2.4, [0, 0, 0.2, 0.6, 0.2])
  expect(mostLikely(tierDistribution(hard, { preference: 'quality', allowFable: true }))).toBe('fable')
  expect(mostLikely(tierDistribution(hard, { preference: 'balanced', allowFable: true }))).toBe('opus')
  // Still gated: Fable off, shallow reasoning, or security work.
  expect(mostLikely(tierDistribution(hard, { preference: 'quality', allowFable: false }))).toBe('opus')
  expect(mostLikely(tierDistribution({ ...hard, reasoning: 1.5 }, { preference: 'quality', allowFable: true }))).toBe('opus')
  expect(mostLikely(tierDistribution({ ...hard, security: 0.8 }, { preference: 'quality', allowFable: true }))).toBe('opus')
})

test("the first decision moves from the session's model like any other", async () => {
  const up = decide(input({ distribution: dist(features(3)) }))
  expect(up).toMatchObject({ tier: 'opus', reason: 'upgrade' })
  // An Opus session keeps Opus on one easy answer, and moves down on the second.
  const one = decide(input({ baseline: 'opus', distribution: dist(features(0)) }))
  expect(one).toMatchObject({ tier: 'opus', reason: 'stay' })
  expect(reasonText(one)).toBe('… waiting to go down')
  const two = decide(input({ state: one.state, baseline: 'opus', distribution: dist(features(0)) }))
  expect(two).toMatchObject({ tier: 'haiku', reason: 'downgrade' })
})

test('an unsure or missing answer keeps the session on its own model', async () => {
  expect(decide(input({ baseline: 'opus', distribution: dist(features(1)), confidence: 0.2 })).tier).toBe('opus')
  expect(decide(input({ baseline: 'opus', distribution: null }))).toMatchObject({ tier: 'opus', reason: 'no-advice' })
})

test("a session model above the cap steps down to it on the first turn", async () => {
  expect(decide(input({ baseline: 'fable', usage: { usedPercent: 80 }, distribution: null }))).toMatchObject({ tier: 'opus', reason: 'usage-cap' })
  expect(decide(input({ baseline: 'opus', advisor: 'sonnet', distribution: dist(features(3)) }))).toMatchObject({ tier: 'sonnet', reason: 'advisor-cap' })
})

test('a moderate answer does not switch on one vote', async () => {
  const state = { tier: 'sonnet' as Tier, votes: ['sonnet' as Tier], hold: 0 }
  const split = { sonnet: 0.35, opus: 0.65 }
  const one = decide(input({ state, distribution: split }))
  expect(one.tier).toBe('sonnet')
  const two = decide(input({ state: one.state, distribution: split }))
  expect(two.tier).toBe('opus')
  expect(two.reason).toBe('upgrade')
})

test('advice too unsure to follow is a stay where it points at the model running, and a wait where it does not', async () => {
  const state = { tier: 'sonnet' as Tier, votes: [], hold: 0 }
  const same = decide(input({ state, distribution: { sonnet: 0.5, opus: 0.3, haiku: 0.2 }, confidence: 0.2, minConfidence: 0.45 }))
  expect(same.tier).toBe('sonnet')
  expect(same.reason).toBe('stay')
  const up = decide(input({ state, distribution: { sonnet: 0.3, opus: 0.5, haiku: 0.2 }, confidence: 0.2, minConfidence: 0.45 }))
  expect(up.tier).toBe('sonnet')
  expect(up.reason).toBe('low-confidence')
  expect(reasonText(up)).toBe('… waiting to go up')
})

test('a strong answer switches at once', async () => {
  const state = { tier: 'sonnet' as Tier, votes: [], hold: 0 }
  expect(decide(input({ state, distribution: { opus: 0.85, sonnet: 0.15 } })).tier).toBe('opus')
})

test('a big context raises the bar for switching', async () => {
  const state = { tier: 'sonnet' as Tier, votes: ['opus' as Tier], hold: 0 }
  const split = { sonnet: 0.3, opus: 0.7 }
  expect(decide(input({ state, distribution: split, contextTokens: 10_000 })).tier).toBe('opus')
  expect(decide(input({ state, distribution: split, contextTokens: 600_000 })).tier).toBe('sonnet')
})

test('no move to a cheaper tier in the middle of a task', async () => {
  const state = { tier: 'opus' as Tier, votes: ['haiku' as Tier, 'haiku' as Tier], hold: 0 }
  const d = decide(input({ state, distribution: { haiku: 0.95, sonnet: 0.05 }, continuation: 0.9 }))
  expect(d.tier).toBe('opus')
  expect(d.reason).toBe('same-task')
})

test('a new easy task moves down after two votes', async () => {
  const state = { tier: 'opus' as Tier, votes: ['haiku' as Tier], hold: 0 }
  const d = decide(input({ state, distribution: { haiku: 0.9, sonnet: 0.1 } }))
  expect(d.tier).toBe('haiku')
  expect(d.reason).toBe('downgrade')
})

test('plan usage caps the top tier and raises the bar', async () => {
  expect(usageCap({ usedPercent: 80 })).toBe('opus')
  expect(usageCap({ usedPercent: 96 })).toBe('sonnet')
  expect(decide(input({ distribution: dist(features(4)), usage: { usedPercent: 80 } })).tier).toBe('opus')
  const state = { tier: 'opus' as Tier, votes: [], hold: 0 }
  expect(decide(input({ state, distribution: dist(features(3)), usage: { usedPercent: 97 } })).reason).toBe(
    'usage-cap',
  )
})

test('an advisor sets the highest tier its pairing allows', async () => {
  expect(advisorCeiling('fable')).toBe('fable')
  expect(advisorCeiling('claude-fable-5')).toBe('opus')
  // Fable 5.2 ranks above Fable 5.1, so only a Fable 5.2 advisor goes with a Fable turn.
  expect(advisorCeiling('claude-fable-5-1')).toBe('opus')
  expect(advisorCeiling('claude-fable-5-2')).toBe('fable')
  expect(advisorCeiling('opus')).toBe('opus')
  expect(advisorCeiling('claude-opus-5-5')).toBe('opus')
  expect(advisorCeiling('claude-opus-4-7')).toBe('haiku')
  expect(advisorCeiling('sonnet')).toBe('sonnet')
  expect(advisorCeiling('claude-sonnet-5')).toBe('haiku')
  expect(advisorCeiling('claude-sonnet-4-6-20250929')).toBe(null)
  expect(advisorCeiling('claude-haiku-5-5')).toBe('haiku')
  expect(advisorCeiling('claude-haiku-4-5')).toBe(null)
  expect(advisorCeiling('something-else')).toBe(null)
})

test('routing stays at or below the advisor, and says so when it has to step down', async () => {
  expect(capOf({ usedPercent: 10 }, 'sonnet')).toBe('sonnet')
  expect(capOf({ usedPercent: 97 }, 'opus')).toBe('sonnet')
  expect(decide(input({ distribution: dist(features(4)), advisor: 'opus' })).tier).toBe('opus')
  expect(decide(input({ distribution: dist(features(4)), advisor: 'sonnet' })).tier).toBe('sonnet')
  const state = { tier: 'opus' as Tier, votes: [], hold: 0 }
  expect(decide(input({ state, distribution: dist(features(3)), advisor: 'sonnet' })).reason).toBe('advisor-cap')
  expect(escalate({ tier: 'sonnet', votes: [], hold: 0 }, 'sonnet', { usedPercent: 10 }, 'sonnet')).toBe(null)
  expect(escalate({ tier: 'haiku', votes: [], hold: 0 }, 'sonnet', { usedPercent: 10 }, 'sonnet')?.tier).toBe('sonnet')
})

test('low confidence and no advice keep the current tier', async () => {
  const state = { tier: 'opus' as Tier, votes: [], hold: 0 }
  expect(decide(input({ state, distribution: dist(features(0)), confidence: 0.2 })).tier).toBe('opus')
  expect(decide(input({ state, distribution: null })).reason).toBe('no-advice')
})

test('escalation moves up one tier and holds', async () => {
  const up = escalate({ tier: 'sonnet', votes: [], hold: 0 }, 'sonnet', { usedPercent: 10 })
  expect(up?.tier).toBe('opus')
  const held = decide(input({ state: up!.state, distribution: dist(features(0)) }))
  expect(held.reason).toBe('hold')
  expect(escalate({ tier: 'opus', votes: [], hold: 0 }, 'sonnet', { usedPercent: 80 })).toBe(null)
})

test('routes fall back when a model is not available', async () => {
  expect(routeFor('fable', null, ['opus', 'sonnet'])?.model).toBe('claude-opus-5-6')
  expect(routeFor('opus', features(3))?.effort).toBe('xhigh')
  expect(routeFor('haiku', features(0))?.effort).toBe('low')
  expect(tierOfModel('claude-sonnet-5-5[1m]')).toBe('sonnet')
})

test('endpoints for the three backends', async () => {
  const w = endpointFor({ backend: 'clef-workers', cloudflareAccountId: 'acct' })
  expect('url' in w && w.url).toMatch(/accounts\/acct\/ai\/run\/@cf\/cloudflare\/clef-flash$/)
  expect('model' in w && w.model).toBe(null)
  expect(endpointFor({ backend: 'clef-workers' })).toEqual({ error: 'missing Cloudflare account ID' })
  const j = endpointFor({ backend: 'jev-api' })
  expect('url' in j && j.url).toBe('https://api.typesafe.ai/v1/systemone')
  const l = endpointFor({ backend: 'local', localUrl: 'http://127.0.0.1:9/v1/systemone' })
  expect('keyRequired' in l && l.keyRequired).toBe(false)
  expect('key' in l && l.key).toBe('local_api_key')
})

test('answers parse, including the Workers AI wrapper', async () => {
  const answers = {
    difficulty: { type: 'score', score: 3, confidence: 0.8, probabilities: { '0': 0, '1': 0, '2': 0.2, '3': 0.7, '4': 0.1 } },
    reasoning: { type: 'score', probabilities: { '0': 0, '1': 0, '2': 1, '3': 0 } },
    scope: { type: 'choice', choice: 'few_files', probabilities: { few_files: 0.9, file: 0.1 } },
    activity: { type: 'choice', choice: 'debug', probabilities: { debug: 0.8, code: 0.2 } },
    security: { type: 'noul', noul: 0.1 },
    continuation: { type: 'noul', noul: 0.2 },
  }
  const f = parseAnswers({ result: { answers }, success: true })
  // The server's own confidence (0.8) is ignored; confidence comes from the probabilities.
  expect(Math.round(f.confidence * 1000) / 1000).toBe(0.625)
  expect(f.reasoning).toBe(2)
  expect(f.activity.debug).toBe(0.8)
  expect(() => parseAnswers({ answers: { scope: answers.scope } })).toThrow()
})

test('a Fable session with Fable off is not voted down by answers that cannot name Fable', async () => {
  const off = { preference: 'balanced', allowFable: false } as const
  const fable = (over: Partial<DecideInput>) => input({ baseline: 'fable', top: 'opus', ...over })
  // Hard work points at Opus, the strongest tier the answers can name: the session keeps Fable.
  const hard = tierDistribution(features(3), off)
  const one = decide(fable({ distribution: hard }))
  const two = decide(fable({ state: one.state, distribution: hard }))
  expect(two).toMatchObject({ tier: 'fable', reason: 'stay' })
  // Easy work still moves down on the second answer, below Opus.
  const easy = tierDistribution(features(0), off)
  const first = decide(fable({ distribution: easy }))
  expect(first.tier).toBe('fable')
  expect(decide(fable({ state: first.state, distribution: easy }))).toMatchObject({ tier: 'haiku', reason: 'downgrade' })
  // The plan's cap still steps it down.
  expect(decide(fable({ distribution: hard, usage: { usedPercent: 80 } }))).toMatchObject({ tier: 'opus', reason: 'usage-cap' })
})

test('no move to a model whose context window the conversation has outgrown', async () => {
  const windows = { haiku: 200_000, sonnet: 1_000_000, opus: 1_000_000, fable: 1_000_000 }
  const state = { tier: 'opus' as Tier, votes: ['haiku' as Tier], hold: 0 }
  const easy = { haiku: 0.95, sonnet: 0.05 }
  expect(decide(input({ state, distribution: easy, windows, contextTokens: 100_000 })).tier).toBe('haiku')
  // Past 90% of Haiku's window, the move goes to the cheapest tier that still holds the conversation.
  expect(decide(input({ state, distribution: easy, windows, contextTokens: 190_000 }))).toMatchObject({ tier: 'sonnet', reason: 'downgrade' })
  const up = { tier: 'haiku' as Tier, votes: [], hold: 0 }
  const small = { haiku: 1_000_000, sonnet: 200_000, opus: 200_000, fable: 200_000 }
  expect(decide(input({ state: up, distribution: { opus: 0.95, sonnet: 0.05 }, windows: small, contextTokens: 190_000 })).tier).toBe('haiku')
})

test('a request holds the next one back for a minute at most', async () => {
  expect(stillRunning(null, 5_000)).toBe(false)
  expect(stillRunning(1_000, 5_000)).toBe(true)
  expect(stillRunning(1_000, 61_000)).toBe(false)
})

test('each record keeps the full answers, the Priority and the context size, rounded', async () => {
  const f = { ...features(2), reasoning: 1.23456, security: 0.123456 }
  const decision = decide(input({ distribution: dist(f) }))
  const r = recordOf({ at: 1, mode: 'route', decision, features: f, usedPercent: 10, latencyMs: 100, error: null, preference: 'quality', contextTokens: 42_000 })
  expect(r.answers).toEqual({
    difficulty: [0, 0.05, 0.9, 0.05, 0],
    reasoning: 1.23,
    scope: { spot: 0, file: 1, many_files: 0 },
    activity: { code: 1 },
    security: 0.12,
    continuation: 0,
  })
  expect(r).toMatchObject({ preference: 'quality', contextTokens: 42_000 })
  expect(recordOf({ at: 1, mode: 'route', decision, features: null, usedPercent: 10, latencyMs: null, error: 'down' }).answers).toBe(null)
})

test('the journal tunes from corrections', async () => {
  let records: JournalRecord[] = []
  const decision = decide(input({ distribution: dist(features(1)) }))
  for (let i = 0; i < 25; i += 1) {
    records = append(records, recordOf({ at: i, mode: 'route', decision, features: features(1), usedPercent: 10, latencyMs: 100 + i, error: null }))
    if (i % 3 === 0) records = markOverride(records, 'opus')
  }
  const t = tune(records)
  expect(t.decisions).toBe(25)
  expect(t.suggestion).toBe('raise')
  expect(t.latencyMedianMs).toBe(112)
})

test('confidence is computed the same way for every backend', async () => {
  expect(confidenceOf([0.2, 0.2, 0.2, 0.2, 0.2])).toBe(0)
  expect(confidenceOf([0, 0, 1, 0, 0])).toBe(1)
  expect(Math.round(confidenceOf([0, 0.1, 0.9, 0, 0]) * 1000) / 1000).toBe(0.875)
  // Unnormalized answers are normalized first.
  expect(confidenceOf([0, 0, 2, 0, 0])).toBe(1)
  expect(confidenceOf([])).toBe(0)
})

test('an Unsloth-style local server: optional key, its own URL and model name', async () => {
  const e = endpointFor({ backend: 'local', localUrl: 'http://localhost:8888/v1/systemone', decisionModel: 'laya' })
  expect('url' in e && e.url).toBe('http://localhost:8888/v1/systemone')
  expect('model' in e && e.model).toBe('laya')
  expect('keyRequired' in e && e.keyRequired).toBe(false)
  // Without a model name the server's selected model answers jev-latest.
  const d = endpointFor({ backend: 'local' })
  expect('model' in d && d.model).toBe('default')
  expect('url' in d && d.url).toBe('http://127.0.0.1:8888/v1/systemone')
  // A server's own confidence field is never read: only the probabilities.
  const f = parseAnswers({
    answers: { difficulty: { type: 'score', confidence: 0.01, probabilities: { '0': 1, '1': 0, '2': 0, '3': 0, '4': 0 } } },
  })
  expect(f.confidence).toBe(1)
})

test('earlier backend names map to local, and hosts are named for errors', async () => {
  expect(backendOf('clef-local')).toBe('local')
  expect(backendOf('jev-local')).toBe('local')
  expect(backendOf('jev-api')).toBe('jev-api')
  expect(backendOf(undefined)).toBe('clef-workers')
  expect(hostOf('http://10.0.0.9:8888/v1/systemone')).toBe('10.0.0.9:8888')
  const e = endpointFor({ backend: 'local', decisionModel: 'laya' })
  expect('label' in e && e.label).toBe('Laya')
  expect('local' in e && e.local).toBe(true)
  const w = 'url' in e ? warmupBody(e) : null
  expect(w?.model).toBe('laya')
  expect(Object.keys(w?.questions ?? {}).length).toBe(1)
})

test('confidence in the tier: 0 when spread over the tiers in play, 1 when one holds it all', async () => {
  const r = (x: number) => Math.round(x * 1000) / 1000
  expect(tierConfidence({ sonnet: 1 })).toBe(1)
  expect(r(tierConfidence({ haiku: 1 / 3, sonnet: 1 / 3, opus: 1 / 3 }))).toBe(0)
  expect(r(tierConfidence({ haiku: 0.5, sonnet: 0.5 }))).toBe(0.25)
  expect(r(tierConfidence({ sonnet: 0.6, opus: 0.4 }))).toBe(0.4)
  // Fable mass counts toward the total, and the scale does not depend on whether Fable is allowed.
  expect(r(tierConfidence({ sonnet: 0.45, opus: 0.45, fable: 0.1 }))).toBe(0.175)
  expect(tierConfidence({})).toBe(0)
})

// --- Subagents ---

test('a subagent with an explicit model or a definition of its own is left alone', () => {
  const engine = { plugin: 'engine' }
  expect(kindOf({ subagentType: 'Explore', provider: engine })).toBe('explore')
  expect(kindOf({ subagentType: 'general-purpose', provider: engine })).toBe('general')
  expect(kindOf({ subagentType: 'Plan', provider: engine })).toBe('plan')
  expect(kindOf({ subagentType: 'claude-code-guide', provider: engine })).toBe('builtin')
  expect(kindOf({ subagentType: 'Explore', provider: { plugin: 'project' } })).toBe('custom')
  expect(kindOf({ subagentType: 'Explore', provider: engine, model: 'opus' })).toBe('explicit')
  expect(kindOf({ subagentType: 'general-purpose', provider: engine, fork: true })).toBe('fork')
})

test('a pick stays under what the subagent ran on and what the plan allows, and needs confidence', () => {
  const s = { preference: 'balanced', minConfidence: 0.45, usage: { usedPercent: 10 } } as const
  expect(pickFor(features(0), 'sonnet', s).pick).toBe('haiku')
  expect(pickFor(features(4), 'sonnet', s).pick).toBe('sonnet')
  expect(pickFor(features(4), 'opus', s).pick).toBe('opus')
  expect(pickFor(features(4), 'opus', { ...s, usage: { usedPercent: 96 } }).pick).toBe('sonnet')
  expect(pickFor(null, 'sonnet', s)).toEqual({ pick: null, reason: 'no-advice', confidence: null })
  expect(pickFor(features(0), null, s).pick).toBe(null)
  expect(pickFor(features(0), 'sonnet', { ...s, minConfidence: 1.1 }).reason).toBe('low-confidence')
})

test('security-sensitive subagent work keeps its Sonnet floor', () => {
  const s = { preference: 'balanced', minConfidence: 0, usage: { usedPercent: 10 } } as const
  expect(pickFor(features(0, { security: 0.9 }), 'sonnet', s).pick).toBe('sonnet')
})

test('the summary counts a cheaper pick only when it is below what ran', () => {
  const r = (over: Partial<ReturnType<typeof recordOfSpawn>>) => ({ ...recordOfSpawn('x', 0, 'general', 'sonnet'), inputTokens: 90, outputTokens: 10, ...over })
  const s = summarize([r({ pick: 'haiku', reason: 'advice', latencyMs: 40 }), r({ pick: 'sonnet', reason: 'advice', latencyMs: 60 }), r({ kind: 'plan', reason: 'not-routed' }), r({ reason: 'no-advice', error: 'down', toolErrors: 2 })])
  expect(s.seen).toBe(4)
  expect(s.picked).toBe(2)
  expect(s.cheaper).toBe(1)
  expect(s.cheaperTokens).toBe(100)
  expect(s.totalTokens).toBe(400)
  expect(s.toolErrors).toBe(2)
  expect(s.withErrors).toBe(1)
  expect(s.asked).toBe(3)
  expect(s.askErrors).toBe(1)
  expect(s.latencyMedianMs).toBe(60)
})

test('the subagent log is capped', () => {
  let log: ReturnType<typeof appendSpawn> = []
  for (let i = 0; i < MAX_SPAWN_RECORDS + 5; i += 1) log = appendSpawn(log, recordOfSpawn(String(i), i, 'plan', 'sonnet'))
  expect(log.length).toBe(MAX_SPAWN_RECORDS)
  expect(log[0].id).toBe('5')
})

test('a routed subagent counts as moved, not as could-have-been-cheaper', () => {
  const routed = { ...recordOfSpawn('a', 0, 'general', 'haiku'), pick: 'haiku' as const, reason: 'advice' as const, usual: 'sonnet' as const, routed: true, inputTokens: 90, outputTokens: 10 }
  expect(isCheaper(routed)).toBe(true)
  const s = summarize([routed])
  expect(s.routed).toBe(1)
  expect(s.moved).toBe(1)
  expect(s.movedTokens).toBe(100)
  expect(s.picked).toBe(0)
  expect(s.cheaper).toBe(0)
})

test('an escalation stops at the ceiling', () => {
  expect(escalatedTier('haiku', 'sonnet')).toBe('sonnet')
  expect(escalatedTier('sonnet', 'sonnet')).toBe(null)
  expect(escalatedTier('haiku', 'opus')).toBe('sonnet')
})

test('settings: labels and earlier values both read as the internal value', () => {
  expect(valueOf('backend', 'llama.cpp server')).toBe('llamacpp')
  expect(valueOf('backend', 'llamacpp')).toBe('llamacpp')
  expect(valueOf('backend', 'clef-local')).toBe('local')
  expect(valueOf('mode', 'Switch models')).toBe('route')
  expect(valueOf('preference', 'nonsense')).toBe(undefined)
  expect(settingLabel('preference', 'cost')).toBe('Save usage')
  expect(resolveOptions({ mode: 'Watch only', backend: 'TypeSafe', preference: 'Balanced', local_url: 'x' })).toEqual({
    mode: 'watch',
    backend: 'jev-api',
    preference: 'balanced',
    local_url: 'x',
  })
  expect(savedChoices({ backend: 'local', mode: 'Off', preference: 7 })).toEqual({ backend: 'local', mode: 'off' })
})

test('settings: only this plugin\'s earlier values are relabelled, and nothing else changes', () => {
  const other = { options: { mode: 'route' } }
  const before = { theme: 'dark', pluginConfigs: { 'decision-router@market': { options: { backend: 'llamacpp', local_url: 'u' } }, 'other@m': other } }
  const after = upgradeSettings(before)
  expect(after.pluginConfigs['decision-router@market'].options).toEqual({ backend: 'llama.cpp server', local_url: 'u' })
  expect(after.pluginConfigs['other@m']).toBe(other)
  expect(after.theme).toBe('dark')
  expect(before.pluginConfigs['decision-router@market'].options.backend).toBe('llamacpp')
  const current = { pluginConfigs: { 'decision-router@market': { options: { backend: 'TypeSafe' } } } }
  expect(upgradeSettings(current)).toBe(current)
  expect(upgradeSettings(undefined)).toBe(undefined)
})

test('sameModel matches dated ids, context suffixes and aliases, and nothing else', () => {
  expect(sameModel('claude-sonnet-5-5', 'claude-sonnet-5-5-20261101')).toBe(true)
  expect(sameModel('claude-opus-5-5[1m]', 'claude-opus-5-5')).toBe(true)
  expect(sameModel('sonnet', 'claude-sonnet-5-5')).toBe(true)
  expect(sameModel('claude-sonnet-5-5', 'claude-opus-5-5')).toBe(false)
  expect(sameModel('claude-opus-5-5', 'claude-opus-4-7')).toBe(false)
})

test('markAnswered marks the newest record once', () => {
  const at = (n: number) => ({ ...recordOf({ at: n, mode: 'route', decision: { tier: 'haiku', reason: 'first' } as any, features: null, usedPercent: null, latencyMs: null, error: null }) })
  const records = [at(1), at(2)]
  const marked = markAnswered(records, 'claude-haiku-5-5')
  expect(marked[1].answered).toBe('claude-haiku-5-5')
  expect(marked[0].answered).toBeUndefined()
  expect(markAnswered(marked, 'claude-haiku-5-5')).toBe(marked)
  expect(markAnswered([], 'claude-haiku-5-5')).toEqual([])
})

test('escalation stops at Opus unless Fable may be picked', () => {
  const opus = { tier: 'opus' as Tier, votes: [], hold: 0 }
  expect(escalate(opus, 'sonnet', { usedPercent: 10 })).toBe(null)
  expect(escalate(opus, 'sonnet', { usedPercent: 10 }, null, 'opus')).toBe(null)
  expect(escalate(opus, 'sonnet', { usedPercent: 10 }, null, 'fable')?.tier).toBe('fable')
  // The plan-usage cap still applies on top.
  expect(escalate(opus, 'sonnet', { usedPercent: 80 }, null, 'fable')).toBe(null)
})

test('advisor ranks go by version: an older model pairs with its own advisor', () => {
  expect(advisorRank('claude-opus-4-8')).toBe(5)
  expect(advisorRank('opus')).toBe(7)
  expect(advisorRank('claude-opus-5-5[1m]')).toBe(7)
  expect(advisorRank('claude-mystery-1')).toBe(null)
  // Opus 4.8 runs beside an Opus 4.8 session, and caps routing at Haiku 5.5, the one current model it still ranks above.
  expect(advisorRuns('claude-opus-4-8', 'claude-opus-4-8')).toBe(true)
  expect(advisorCeiling('claude-opus-4-8')).toBe('haiku')
  // A Sonnet 5.5 advisor does not run beside an Opus 5.5 session.
  expect(advisorRuns('claude-sonnet-5-5', 'claude-opus-5-5')).toBe(false)
  expect(advisorRuns('sonnet', 'claude-sonnet-5')).toBe(true)
  // Sonnet 5.6 refuses a Sonnet 5.5 advisor, so with one set routing stops below it. Every Opus 5 pairs with the others.
  expect(advisorRuns('claude-sonnet-5-5', 'claude-sonnet-5-6')).toBe(false)
  expect(advisorCeiling('claude-sonnet-5-5')).toBe('haiku')
  expect(advisorCeiling('claude-sonnet-5-6')).toBe('sonnet')
  expect(advisorRuns('claude-opus-5-5', 'claude-opus-5-6')).toBe(true)
})

test('a System One address typed bare gets its path', () => {
  expect(systemOneUrl('http://10.0.0.9:8888')).toBe('http://10.0.0.9:8888/v1/systemone')
  expect(systemOneUrl('http://10.0.0.9:8888/')).toBe('http://10.0.0.9:8888/v1/systemone')
  expect(systemOneUrl('http://10.0.0.9:30000/v1/systemone')).toBe('http://10.0.0.9:30000/v1/systemone')
  const e = endpointFor({ backend: 'local', localUrl: 'http://10.0.0.9:8888' })
  expect('url' in e && e.url).toBe('http://10.0.0.9:8888/v1/systemone')
})
