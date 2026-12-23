// End to end: the real hooks module, with Claude Code's answers stubbed. Each test drives a session start, a turn
// and its model requests, and checks which model each request went to and what the band and pane draw.
import { expect, mock, test } from 'claude-code/testing'

// Decision-model answers for a task of difficulty `level` (0-4).
function answers(level: number, extra: Record<string, unknown> = {}) {
  const p: Record<string, number> = { '0': 0, '1': 0, '2': 0, '3': 0, '4': 0 }
  p[String(level)] = 0.9
  p[String(Math.max(0, level - 1))] += 0.1
  return {
    answers: {
      difficulty: { type: 'score', score: level, confidence: 0.9, probabilities: p },
      reasoning: {
        type: 'score',
        probabilities: { '0': level < 2 ? 1 : 0, '1': 0, '2': level >= 2 && level < 4 ? 1 : 0, '3': level >= 4 ? 1 : 0 },
      },
      scope: { type: 'choice', probabilities: level >= 3 ? { many_files: 1 } : { spot: 1 } },
      activity: { type: 'choice', probabilities: level >= 3 ? { debug: 0.84, code: 0.16 } : { explore: 1 } },
      security: { type: 'noul', noul: 0 },
      continuation: { type: 'noul', noul: 0 },
      ...extra,
    },
  }
}

type Setup = {
  mode?: string
  level?: number
  fetch?: (e: any) => any
  usage?: number
  env?: Record<string, string>
  settings?: Record<string, unknown>
  native?: string
  // Every model response carries an advisor call.
  advisor?: boolean
  // Where the session draws, and how many prompts it has had: a terminal session under way when left out.
  surfaces?: string[]
  turns?: number
  // The model every reply reports answering: the one asked for when left out, none at all when null.
  answer?: string | null
}

// The settings most tests run with: Cloudflare, with an account ID and a token saved.
const KEYS = { options: { cloudflare_account_id: 'acct', cloudflare_api_token: 'token' } }

// Registers every stub a session needs. Returns what the test reads back.
function stubs(on: any, setup: Setup) {
  const seen = {
    opened: [] as string[],
    models: [] as string[],
    efforts: [] as unknown[],
    toasts: [] as string[],
    logs: [] as string[],
    bodies: [] as any[],
    store: new Map<string, unknown>(),
    clock: null as any,
    answers: [] as string[],
    asked: [] as { question: string; options: string[] }[],
    config: [] as { key: string; value: unknown }[],
    closed: [] as unknown[],
  }
  const clock = mock.clock(on)
  mock.env(on, setup.env ?? {})
  if (setup.mode) seen.store.set('decision-router:mode', setup.mode)
  on('store.get', ($: any, e: any) => ({ value: seen.store.get(e.key) }))
  on('store.set', ($: any, e: any) => {
    seen.store.set(e.key, e.value)
    return { value: undefined }
  })
  on('config.set', ($: any, e: any) => {
    seen.config.push({ key: e.key, value: e.value })
    return { value: e.value }
  })
  on('command.register', () => ({ value: undefined }))
  on('session.start', () => ({ cwd: '/work' }))
  on('turn.start', ($: any, e: any) => ({ turnId: e.turnId }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'earlier', toolUses: [] }] }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: 20_000, window: 1_000_000, percent: 40 },
      rateLimits: [
        { kind: 'five_hour', percentUsed: setup.usage ?? 10 },
        { kind: 'seven_day', percentUsed: 5 },
      ],
    },
  }))
  on('settings.read', () => ({ value: setup.settings ?? {} }))
  on('session.model', () => ({ value: setup.native ?? 'claude-opus-5-6' }))
  on('ui.toast', ($: any, e: any) => {
    seen.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.log', ($: any, e: any) => {
    seen.logs.push(e.text)
    return { value: undefined }
  })
  on('http.fetch', ($: any, e: any) => {
    seen.bodies.push({ url: e.url, init: e.init, body: JSON.parse(e.init.body) })
    const custom = setup.fetch?.(e)
    if (custom !== undefined) return custom
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(answers(setup.level ?? 2)) } }
  })
  on('turn.step', async function* ($: any, e: any) {
    seen.models.push(e.model)
    seen.efforts.push(e.effort)
    const model = setup.answer === undefined ? e.model : setup.answer
    const usage = { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 100, ...(model ? { model } : {}) }
    const serverToolUses = setup.advisor ? [{ id: `adv-${e.index}`, name: 'advisor', input: {}, startedAt: 0, endedAt: 1 }] : undefined
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], serverToolUses, stopReason: 'end_turn', usage }
  })
  on('tool.call', ($: any, e: any) => {
    // The quick menu reaches Claude Code as an AskUserQuestion call: answer it from the queue, or dismiss it.
    if (e.tool === 'AskUserQuestion') {
      const q = e.questions[0]
      seen.asked.push({ question: q.question, options: q.options.map((o: any) => o.label ?? o) })
      const answer = seen.answers.shift()
      return answer === undefined ? { deny: 'dismissed' } : { result: { answers: { [q.question]: answer } } }
    }
    return e.command === 'fail' ? { result: 'boom', isError: true } : { result: 'ok' }
  })
  on('command.run', () => ({ text: '' }))
  on('session.surfaces', () => ({ value: setup.surfaces ?? ['terminal'] }))
  on('session.turns', () => ({ value: setup.turns ?? 1 }))
  on('ui.open', ($: any, e: any) => {
    seen.opened.push(e.id ?? e.options?.id ?? 'pane')
    return { value: { isPlaced: true } }
  })
  on('ui.close', ($: any, e: any) => {
    seen.closed.push(e.id)
    return { value: undefined }
  })
  seen.clock = clock
  return seen
}

async function step($: any, turnId: string, index: number, effort = 'medium') {
  const stream = $.turn.step({ turnId, index, model: 'claude-opus-5-6', messageCount: 1, effort })
  let s = await stream.next()
  while (s.done !== true) s = await stream.next()
  return s.value
}

async function turn($: any, turnId: string, text: string, steps = 1) {
  await $.turn.start({ turnId, text })
  for (let i = 0; i < steps; i += 1) await step($, turnId, i)
}

const start = ($: any) => $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
const VIEWPORT = { columns: 160, rows: 40 }
// The hint line under the prompt in the terminal, where the band sits below the permission mode.
const HINT = {
  plugin: 'decision-router',
  component: 'PromptHint',
  surface: 'terminal',
  viewport: VIEWPORT,
  props: { isDraft: false, isWorking: false, hint: '⏵⏵ auto mode on (shift+tab to cycle)' },
} as const
// The desktop app has no hint line: there the band is drawn above the prompt.
const DESKTOP_BAND = {
  plugin: 'decision-router',
  component: 'AbovePrompt',
  surface: 'desktop',
  viewport: VIEWPORT,
  props: { hasSurvey: false, isWorking: false, maxRows: 5, bodyColumns: 150, scroll: { offset: 0, bodyRows: 5 }, view: {} },
} as const
const PANE = {
  plugin: 'decision-router',
  component: 'Pane',
  requestId: 'decision-router',
  surface: 'terminal',
  viewport: VIEWPORT,
  props: { title: 'Decision Router', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const
// What Claude Code would draw at the site when the mod passes it on.
const engineDraws = (on: any) => on('ui.render', () => ({ type: 'Text', props: {}, children: ['prompt'] }))

// --- Routing ---

test('route mode keeps an easy task on Haiku and sends a very hard one straight to Opus', KEYS, async ($, on) => {
  const setup: Setup = { mode: 'route', level: 0, native: 'claude-haiku-5-5' }
  const seen = stubs(on, setup)
  await start($)
  await turn($, 't1', 'where is parseConfig defined?')
  expect(seen.models[0]).toBe('claude-haiku-5-5')
  setup.level = 4
  await turn($, 't2', 'redesign the scheduler to remove the race between workers')
  expect(seen.models[1]).toBe('claude-opus-5-6')
  expect(seen.efforts[1]).toBe('xhigh')
})

test('the request asks every question in one call, without naming a model', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 2 })
  await start($)
  await turn($, 't1', 'add a retry to the uploader')
  expect(seen.bodies.length).toBe(1)
  const { url, init, body } = seen.bodies[0]
  expect(url).toMatch(/accounts\/acct\/ai\/run\/@cf\/cloudflare\/clef-flash$/)
  expect(init.headers.authorization).toBe('Bearer token')
  expect(Object.keys(body.questions).sort()).toEqual(['activity', 'continuation', 'difficulty', 'reasoning', 'scope', 'security'])
  expect(body.model).toBeUndefined()
})

test('watch mode changes nothing but shows the pick', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'watch', level: 0 })
  await start($)
  await turn($, 't1', 'list the files')
  // The pick starts from the session's model and waits for a second answer before going down.
  expect((await $.command.run({ command: 'router', args: 'status' })).text).toMatch(/^opus exploring → Opus 5\.6 · medium · watch only · … waiting to go down/)
  await turn($, 't2', 'and the tests?')
  expect(seen.models).toEqual(['claude-opus-5-6', 'claude-opus-5-6'])
  const status = await $.command.run({ command: 'router', args: 'status' })
  expect(status.text).toMatch(/^haiku exploring → Haiku 5\.5 · low · watch only · ↓ downgrade/)
})

test('a continuation turn asks nothing and keeps the route', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 3 })
  await start($)
  await turn($, 't1', 'fix the flaky integration test')
  await turn($, 't2', '')
  expect(seen.bodies.length).toBe(1)
  expect(seen.models).toEqual(['claude-opus-5-6', 'claude-opus-5-6'])
})

test('near the plan limit the top tier is capped', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 4, usage: 97 })
  await start($)
  await turn($, 't1', 'design a new storage engine')
  expect(seen.models[0]).toBe('claude-sonnet-5-6')
})

test('ultrathink keeps its xhigh effort on a routed turn', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 2, native: 'claude-sonnet-5-6' })
  await start($)
  await $.turn.start({ turnId: 't1', text: 'ultrathink about this refactor' })
  await step($, 't1', 0, 'xhigh')
  expect(seen.models[0]).toBe('claude-sonnet-5-6')
  expect(seen.efforts[0]).toBe('xhigh')
})

test('repeated tool errors escalate mid-turn', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 1, native: 'claude-haiku-5-5' })
  await start($)
  await $.turn.start({ turnId: 't1', text: 'rename the helper' })
  await step($, 't1', 0)
  for (let i = 0; i < 3; i += 1) await $.tool.call({ tool: 'Bash', command: 'fail' })
  await step($, 't1', 1)
  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-6'])
  expect(seen.toasts).toContain('Model changed: Haiku 5.5 · low → Sonnet 5.6 · low · tool errors')
})

test('a pick of the session\'s own tier leaves the request\'s model as it is', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 3, native: 'opus[1m]' })
  await start($)
  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'opus[1m]', messageCount: 1, effort: 'medium' })
  await $.turn.start({ turnId: 't1', text: 'fix the flaky integration test' })
  let s = await stream.next()
  while (s.done !== true) s = await stream.next()
  expect(seen.models).toEqual(['opus[1m]'])
})

test('after /model, routing starts again from the model picked by hand', KEYS, async ($, on) => {
  const setup: Setup = { mode: 'route', level: 0, native: 'claude-haiku-5-5' }
  const seen = stubs(on, setup)
  await start($)
  await turn($, 't1', 'where is main?')
  setup.native = 'claude-opus-5-6'
  await $.command.run({ command: 'model', args: 'opus', origin: { kind: 'composer' } })
  await $.command.run({ command: 'router', args: 'on' })
  // One easy answer does not undo the choice: Opus stays until a second one agrees.
  await turn($, 't2', 'and what calls it?')
  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-opus-5-6'])
})

// --- The advisor ---

test('an advisor in the settings keeps routing and pins at or below it, and the status names it', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 4, settings: { advisorModel: 'sonnet' }, native: 'claude-sonnet-5-6' })
  await start($)
  await turn($, 't1', 'design a new storage engine')
  expect(seen.models[0]).toBe('claude-sonnet-5-6')
  const status = await $.command.run({ command: 'router', args: 'status' })
  expect(status.text).toMatch(/Advisor: Sonnet\. Routing stays at sonnet or below/)
  const pinned = await $.command.run({ command: 'router', args: 'pin opus' })
  expect(pinned.text).toBe('The next turn runs on sonnet: opus would run without the advisor (Sonnet).')
  await turn($, 't2', 'and the compaction')
  expect(seen.models[1]).toBe('claude-sonnet-5-6')
})

test('setting an advisor with /advisor steps routing down to it', KEYS, async ($, on) => {
  const setup: Setup = { mode: 'route', level: 4, native: 'claude-sonnet-5-6' }
  const seen = stubs(on, setup)
  await start($)
  await turn($, 't1', 'design a new storage engine')
  setup.settings = { advisorModel: 'sonnet' }
  await $.command.run({ command: 'advisor', args: 'sonnet', origin: { kind: 'composer' } })
  await turn($, 't2', 'and the write-ahead log')
  expect(seen.models).toEqual(['claude-opus-5-6', 'claude-sonnet-5-6'])
  expect(seen.toasts.at(-1)).toMatch(/→ Sonnet 5\.6 .* advisor/)
})

test('an advisor below the session model never runs, so it limits nothing', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 4, settings: { advisorModel: 'sonnet' } })
  await start($)
  await turn($, 't1', 'design a new storage engine')
  expect(seen.models[0]).toBe('claude-opus-5-6')
  const status = await $.command.run({ command: 'router', args: 'status' })
  expect(status.text).toMatch(/Advisor: Sonnet, which does not run beside Opus 5\.6, the session's model/)
})

test('the advisor turned off in the environment is ignored', KEYS, async ($, on) => {
  const seen = stubs(on, {
    mode: 'route',
    level: 4,
    settings: { advisorModel: 'sonnet' },
    native: 'claude-sonnet-5-6',
    env: { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' },
  })
  await start($)
  await turn($, 't1', 'design a new storage engine')
  expect(seen.models[0]).toBe('claude-opus-5-6')
})

test('a turn the advisor weighed in on does not escalate after tool errors', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 1, advisor: true, native: 'claude-haiku-5-5' })
  await start($)
  await $.turn.start({ turnId: 't1', text: 'rename the helper' })
  await step($, 't1', 0)
  for (let i = 0; i < 3; i += 1) await $.tool.call({ tool: 'Bash', command: 'fail' })
  await step($, 't1', 1)
  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5'])
  expect(seen.toasts).toEqual([])
})

test('an advisor seen in use but not in the settings holds routing at the session model', KEYS, async ($, on) => {
  const setup: Setup = { mode: 'route', level: 0, native: 'claude-sonnet-5-6' }
  const seen = stubs(on, setup)
  await start($)
  await turn($, 't1', 'where is main?')
  setup.advisor = true
  await turn($, 't2', 'and what calls it?')
  setup.level = 4
  await turn($, 't3', 'redesign the scheduler')
  // The Sonnet session moves down on the second easy answer.
  expect(seen.models).toEqual(['claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-sonnet-5-6'])
  const status = await $.command.run({ command: 'router', args: 'status' })
  expect(status.text).toMatch(/Advisor: on\. Routing stays at sonnet or below/)
})

test('a model switch names the move and its evidence', KEYS, async ($, on) => {
  const setup: Setup = { mode: 'route', level: 0, native: 'claude-haiku-5-5' }
  const seen = stubs(on, setup)
  await start($)
  await turn($, 't1', 'list the routes')
  setup.level = 4
  await turn($, 't2', 'redesign the whole persistence layer')
  expect(seen.toasts[0]).toMatch(/^Model changed: Haiku 5\.5 · low → Opus 5\.6 · xhigh · jump \(Clef Flash \d+% ≥ \d+%\)$/)
})

test('a pin serves one turn without asking the decision model', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0, native: 'claude-haiku-5-5' })
  await start($)
  await turn($, 't1', 'where is main?')
  expect((await $.command.run({ command: 'router', args: 'pin opus' })).text).toBe('The next turn runs on opus.')
  await turn($, 't2', 'and what calls it?')
  await turn($, 't3', 'and where is it tested?')
  expect(seen.bodies.length).toBe(2)
  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-opus-5-6', 'claude-haiku-5-5'])
})

test('picking a model by hand pauses routing and is recorded', KEYS, async ($, on) => {
  const setup: Setup = { mode: 'route', level: 0, native: 'claude-haiku-5-5' }
  const seen = stubs(on, setup)
  await start($)
  await turn($, 't1', 'what does this flag do?')
  setup.native = 'claude-opus-5-6'
  await $.command.run({ command: 'model', args: 'opus', origin: { kind: 'composer' } })
  await turn($, 't2', 'what about this one?')
  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-opus-5-6'])
  expect((seen.store.get('decision-router:journal') as any[])[0].outcome).toBe('override-up')
  expect((await $.command.run({ command: 'router', args: 'on' })).text).toMatch(/Routing is on/)
})

// --- Failures name where they happened ---

test('a timeout names the host and keeps the model', KEYS, async ($, on) => {
  const seen = stubs(on, {
    mode: 'route',
    fetch: () => new Promise(() => {}),
  })
  await start($)
  await $.turn.start({ turnId: 't1', text: 'refactor the parser' })
  const stepping = step($, 't1', 0)
  await seen.clock.advance(3000)
  await stepping
  expect(seen.models[0]).toBe('claude-opus-5-6')
  const log = await $.command.run({ command: 'router', args: 'log' })
  expect(log.text).toMatch(/error: timed out after 2\.5 s at api\.cloudflare\.com/)
})

test('an HTTP error names the host', KEYS, async ($, on) => {
  stubs(on, { mode: 'route', fetch: () => ({ value: { status: 401, ok: false, headers: {}, text: '' } }) })
  await start($)
  await turn($, 't1', 'refactor the parser')
  const status = await $.command.run({ command: 'router', args: 'status' })
  expect(status.text).toMatch(/Last decision model error: HTTP 401 from api\.cloudflare\.com/)
})

test('no new request goes out while the last one is still running', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', fetch: () => new Promise(() => {}) })
  await start($)
  await $.turn.start({ turnId: 't1', text: 'first prompt' })
  const first = step($, 't1', 0)
  await seen.clock.advance(3000)
  await first
  await turn($, 't2', 'second prompt')
  expect(seen.bodies.length).toBe(1)
  const log = await $.command.run({ command: 'router', args: 'log' })
  expect(log.text).toMatch(/error: the previous request is still running/)
})

// --- The command ---

test('bare /router opens the quick menu; Status and settings opens the pane; unknown words get help', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'watch' })
  seen.answers.push('Status and settings')
  await start($)
  const bare = await $.command.run({ command: 'router', args: '' })
  expect(bare).toEqual({})
  expect(seen.asked[0].options).toEqual(['Route: switch models', 'Pin next turn', 'Turn off', 'Status and settings'])
  expect(seen.opened.length).toBe(1)
  await $.command.run({ command: 'router', args: 'pane' })
  expect(seen.opened.length).toBe(2)
  expect(seen.logs).toContain('router command args: ""')
  const odd = await $.command.run({ command: 'router', args: 'banana' })
  expect(odd.text).toMatch(/^Unknown option "banana"\.\nCommands:/)
})

// --- The band ---

test('the band draws the meter, tier pill, activity, route, reason and readings', KEYS, async ($, on) => {
  stubs(on, { mode: 'route', level: 3 })
  engineDraws(on)
  await start($)
  await turn($, 't1', 'debug the deadlock in the cache layer')
  const ui = await $.ui.mount(HINT)
  // Claude Code's own line comes first, with the band under it.
  expect(await ui.find({ type: 'Text', text: 'prompt' })).toBeDefined()
  // Signal bars lit up to opus (the third of four) in its color, the fourth dim.
  expect((await ui.find({ type: 'Text', text: '▆' }))?.props.color).toBe('#e0708a')
  expect((await ui.find({ type: 'Text', text: '█' }))?.props.dimColor).toBe(true)
  const pill = await ui.find({ type: 'Text', text: ' opus ' })
  expect(pill?.props.backgroundColor).toBe('#e0708a')
  const activity = await ui.find({ type: 'Text', text: 'debugging → ' })
  expect(activity?.props.italic).toBe(true)
  expect(await ui.find({ type: 'Text', text: 'Opus 5.6 · high' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '= fits' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Balanced (default)' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: '10%' }))?.props.color).toBe('green')
  expect((await ui.find({ type: 'Text', text: '40%' }))?.props.color).toBe('green')
  expect(await ui.find({ type: 'Text', text: '90%' })).toBeDefined()
  expect(await ui.find({ key: 'details' })).toBeDefined()
})

test('the quick menu pins the next turn, switches modes, and turns routing back on', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0 })
  engineDraws(on)
  await start($)
  await turn($, 't1', 'list the files')
  // Pin: two steps, the tier on the second.
  seen.answers.push('Pin next turn', 'opus')
  await $.command.run({ command: 'router', args: '' })
  expect(seen.asked[0].question).toBe('Routing is on. What would you like to change?')
  expect(seen.asked[1].options).toEqual(['haiku', 'sonnet', 'opus'])
  const ui = await $.ui.mount(HINT)
  expect(await ui.find({ type: 'Text', text: '⏵ next turn: ' })).toBeDefined()
  // A pin already set can be cancelled from the same step.
  seen.answers.push('Pin next turn (now opus)', 'Cancel the opus pin')
  await $.command.run({ command: 'router', args: '' })
  expect(seen.asked[3].options[0]).toBe('Cancel the opus pin')
  expect(await ui.find({ type: 'Text', text: '⏵ next turn: ' })).toBeUndefined()
  // Off, then back on from the off-state menu.
  seen.answers.push('Turn off')
  await $.command.run({ command: 'router', args: '' })
  expect(await ui.find({ type: 'Text', text: 'off' })).toBeDefined()
  seen.answers.push('Watch: show picks only')
  await $.command.run({ command: 'router', args: '' })
  expect(seen.asked[5].options).toEqual(['Route: switch models', 'Watch: show picks only', 'Status and settings'])
  expect((seen.store.get('decision-router:mode') as any)?.mode).toBe('watch')
  // Router on the band opens the same menu.
  seen.answers.push('Route: switch models')
  await ui.press({ key: 'details' })
  expect((seen.store.get('decision-router:mode') as any)?.mode).toBe('route')
})

test('in a new desktop chat, Router options opens Status and settings: there is no conversation to ask in yet', KEYS, async ($, on) => {
  const setup: Setup = { mode: 'route', level: 0, surfaces: ['desktop'], turns: 0 }
  const seen = stubs(on, setup)
  engineDraws(on)
  await start($)
  const ui = await $.ui.mount(DESKTOP_BAND)
  await ui.press({ key: 'details' })
  expect(seen.asked.length).toBe(0)
  expect(seen.opened).toEqual(['decision-router'])
  // Once the conversation has started, the same button asks there again.
  setup.turns = 1
  seen.answers.push('Watch: show picks only')
  await ui.press({ key: 'details' })
  expect(seen.asked.length).toBe(1)
  expect(seen.opened.length).toBe(1)
  expect((seen.store.get('decision-router:mode') as any)?.mode).toBe('watch')
})

test('a new terminal session still gets the quick menu', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0, turns: 0 })
  engineDraws(on)
  await start($)
  const ui = await $.ui.mount(HINT)
  await ui.press({ key: 'details' })
  expect(seen.asked.length).toBe(1)
  expect(seen.opened.length).toBe(0)
})

test('dismissing the quick menu changes nothing', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0 })
  await start($)
  await $.command.run({ command: 'router', args: '' })
  expect(seen.asked.length).toBe(1)
  expect((seen.store.get('decision-router:mode') as any)?.mode).toBe('route')
})

test('there is no hover row any more', KEYS, async ($, on) => {
  stubs(on, { mode: 'route', level: 0 })
  engineDraws(on)
  await start($)
  await turn($, 't1', 'list the files')
  const ui = await $.ui.mount(HINT)
  expect(await ui.find({ key: 'band-pin-opus' })).toBeUndefined()
  expect(await ui.find({ key: 'band-off' })).toBeUndefined()
})

test('in the terminal the band leaves the space above the prompt; the desktop app keeps it there', KEYS, async ($, on) => {
  stubs(on, { mode: 'route', level: 3 })
  engineDraws(on)
  await start($)
  await turn($, 't1', 'debug the deadlock')
  const above = await $.ui.mount({ ...DESKTOP_BAND, surface: 'terminal' })
  expect(await above.find({ type: 'Text', text: ' opus ' })).toBeUndefined()
  await above.unmount()
  const desktop = await $.ui.mount(DESKTOP_BAND)
  expect(await desktop.find({ type: 'Text', text: ' opus ' })).toBeDefined()
  await desktop.unmount()
  // The desktop app's own hint line under the prompt gets no second band.
  const hint = await $.ui.mount({ ...HINT, surface: 'desktop' })
  expect(await hint.find({ type: 'Text', text: ' opus ' })).toBeUndefined()
})

test('the band confirms the model the API reports answering, and the log keeps it', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0, answer: 'claude-haiku-5-5-20261101', native: 'claude-haiku-5-5' })
  engineDraws(on)
  await start($)
  await turn($, 't1', 'where is parseConfig defined?')
  const band = await $.ui.mount(DESKTOP_BAND)
  expect((await band.find({ type: 'Text', text: ' ✓' }))?.props.color).toBe('green')
  expect(await band.find({ type: 'Text', text: /answered by/ })).toBeUndefined()
  const status = await $.command.run({ command: 'router', args: 'status' })
  expect(status.text).toMatch(/^haiku exploring → Haiku 5\.5 · low ✓ · /)
  const [record] = seen.store.get('decision-router:journal') as any[]
  expect(record.answered).toBe('claude-haiku-5-5-20261101')
  expect(record.session).toBe('claude-haiku-5-5')
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: ' · as reported by the API' })).toBeDefined()
})

test('a reply from another model than the one asked for is flagged, not confirmed', KEYS, async ($, on) => {
  stubs(on, { mode: 'route', level: 0, answer: 'claude-sonnet-5-6', native: 'claude-haiku-5-5' })
  engineDraws(on)
  await start($)
  await turn($, 't1', 'where is parseConfig defined?')
  const band = await $.ui.mount(DESKTOP_BAND)
  expect(await band.find({ type: 'Text', text: ' ✓' })).toBeUndefined()
  expect((await band.find({ type: 'Text', text: '⚠ answered by Sonnet 5.6' }))?.props.color).toBe('#f0b429')
  // The flag leads: where the band is narrow, the model asked for drops first.
  const narrow = await $.ui.mount({ ...DESKTOP_BAND, props: { ...DESKTOP_BAND.props, bodyColumns: 40 } })
  expect(await narrow.find({ type: 'Text', text: '⚠ answered by Sonnet 5.6' })).toBeDefined()
  expect(await narrow.find({ type: 'Text', text: 'Haiku 5.5 · low' })).toBeUndefined()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /not the Haiku 5\.5 asked for/ })).toBeDefined()
  const log = await $.command.run({ command: 'router', args: 'log' })
  expect(log.text).toMatch(/ran Sonnet 5\.6/)
})

test('without a reported model nothing is confirmed, and watching never shows a check', KEYS, async ($, on) => {
  const setup: Setup = { mode: 'route', level: 0, answer: null }
  const seen = stubs(on, setup)
  engineDraws(on)
  await start($)
  await turn($, 't1', 'where is parseConfig defined?')
  const band = await $.ui.mount(DESKTOP_BAND)
  expect(await band.find({ type: 'Text', text: ' ✓' })).toBeUndefined()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: 'no reply reported yet' })).toBeDefined()
  await band.unmount()
  await pane.unmount()
  await $.command.run({ command: 'router', args: 'watch' })
  setup.answer = undefined
  await turn($, 't2', 'redesign the scheduler')
  const watching = await $.ui.mount(DESKTOP_BAND)
  expect(await watching.find({ type: 'Text', text: ' ✓' })).toBeUndefined()
  // The session's own model ran: the log keeps it, and the pane says so without a check.
  const records = seen.store.get('decision-router:journal') as any[]
  expect(records[records.length - 1].answered).toBe('claude-opus-5-6')
  expect(records[0].answered).toBeUndefined()
})

test('the session row is switched on from the pane', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0, native: 'claude-haiku-5-5' })
  engineDraws(on)
  await start($)
  await turn($, 't1', 'list the files')
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'band-detail' })
  expect(seen.store.get('decision-router:detail')).toBe(true)
  const ui = await $.ui.mount(HINT)
  expect(await ui.find({ type: 'Text', text: 'session  ' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'haiku 1  ' })).toBeDefined()
})

test('a decision-model fault leads the band', KEYS, async ($, on) => {
  stubs(on, { mode: 'route', fetch: () => ({ value: { status: 503, ok: false, headers: {}, text: '' } }) })
  engineDraws(on)
  await start($)
  await turn($, 't1', 'refactor the parser')
  const ui = await $.ui.mount(HINT)
  const warning = await ui.find({ type: 'Text', text: '⚠ Clef Flash: HTTP 503 from api.cloudflare.com' })
  expect(warning?.props.color).toBe('#f0b429')
  expect(await ui.find({ type: 'Text', text: 'keeping model' })).toBeDefined()
})

test('a narrow band drops readings before the route', KEYS, async ($, on) => {
  stubs(on, { mode: 'route', level: 3 })
  engineDraws(on)
  await start($)
  await turn($, 't1', 'debug the deadlock in the cache layer')
  const ui = await $.ui.mount({ ...HINT, viewport: { columns: 54, rows: 40 } })
  expect(await ui.find({ type: 'Text', text: 'Opus 5.6 · high' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Balanced (default)' })).toBeUndefined()
})

test('the spinner says Choosing model while the decision model answers', KEYS, async ($, on) => {
  stubs(on, { mode: 'route', level: 2 })
  on('ui.render', ($: any, e: any) => ({ type: 'Text', props: {}, children: [String(e.props?.message ?? '')] }))
  await start($)
  await $.turn.start({ turnId: 't1', text: 'add input validation' })
  const spinner = { plugin: 'decision-router', component: 'Spinner', surface: 'terminal', viewport: VIEWPORT, props: { word: 'Thinking', message: null, suffix: '', mode: 'normal' } } as const
  const during = await $.ui.mount(spinner)
  expect(await during.find({ type: 'Text', text: 'Choosing model' })).toBeDefined()
  await during.unmount()
  await step($, 't1', 0)
  const after = await $.ui.mount(spinner)
  expect(await after.find({ type: 'Text', text: 'Choosing model' })).toBeUndefined()
})

// --- Setup ---

const LLAMA = 'llama.cpp (a server on your machine)'
const CLOUDFLARE = 'Cloudflare Clef (hosted)'
const DOWN = { value: { status: 503, ok: false, headers: {}, text: 'down' } }
const run = ($: any, args: string) => $.command.run({ command: 'router', args })

test('/router setup finds a llama.cpp server on its default port and saves it', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'watch' })
  seen.answers.push(LLAMA)
  await start($)
  const result = await run($, 'setup')
  expect(seen.asked[0].options).toEqual([LLAMA, 'Unsloth (a server on your machine)', CLOUDFLARE, 'TypeSafe Jev (hosted)'])
  expect(seen.bodies[0].url).toBe('http://127.0.0.1:9931/v1/systemone')
  expect(seen.config).toEqual([
    { key: 'decision-router.backend', value: 'llama.cpp server' },
    { key: 'decision-router.local_url', value: 'http://127.0.0.1:9931' },
  ])
  expect(result.text).toMatch(/answered in \d+ ms at 127\.0\.0\.1:9931/)
  expect(result.text).toContain('/router route')
})

test('/router setup takes a typed address when the default does not answer', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'watch', fetch: (e: any) => (e.url.includes('10.0.0.9') ? undefined : DOWN) })
  seen.answers.push(LLAMA, '10.0.0.9:9931')
  await start($)
  const result = await run($, 'setup')
  expect(seen.asked[1].question).toContain('Nothing usable answered at 127.0.0.1:9931')
  expect(seen.asked[1].options).toEqual(['Retry', 'Save anyway', 'Cancel setup'])
  expect(seen.config).toContainEqual({ key: 'decision-router.local_url', value: 'http://10.0.0.9:9931' })
  expect(result.text).toContain('10.0.0.9:9931')
})

test('/router setup can be cancelled, or save an address that does not answer yet', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'watch', fetch: () => DOWN })
  seen.answers.push(LLAMA, 'Cancel setup')
  await start($)
  expect((await run($, 'setup')).text).toBe('Setup cancelled. Nothing was saved.')
  expect(seen.config).toEqual([])
  seen.answers.push(LLAMA, 'Save anyway')
  const saved = await run($, 'setup')
  expect(seen.config.map((c) => c.key)).toEqual(['decision-router.backend', 'decision-router.local_url'])
  expect(saved.text).toContain('Saved without a working test')
})

test('/router setup for Cloudflare asks for the account ID but never for the key', { options: {} }, async ($, on) => {
  const seen = stubs(on, { mode: 'watch' })
  seen.answers.push(CLOUDFLARE, 'A'.repeat(32))
  await start($)
  const result = await run($, 'setup')
  expect(seen.config).toEqual([
    { key: 'decision-router.backend', value: 'Cloudflare Workers AI' },
    { key: 'decision-router.cloudflare_account_id', value: 'a'.repeat(32) },
  ])
  expect(result.text).toContain("No Cloudflare API token is saved. Add it in the plugin's settings")
  // Nothing was sent, and no question asked for a token.
  expect(seen.bodies.length).toBe(0)
  expect(seen.asked.every((q) => !/token|key/i.test(q.question))).toBe(true)
})

test('/router setup for Cloudflare tests the connection when the settings already have the key', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'watch' })
  seen.answers.push(CLOUDFLARE)
  await start($)
  const result = await run($, 'setup')
  expect(seen.config).toEqual([{ key: 'decision-router.backend', value: 'Cloudflare Workers AI' }])
  expect(seen.bodies[0].url).toContain('/accounts/acct/ai/run/@cf/cloudflare/clef-flash')
  expect(result.text).toMatch(/Clef Flash answered in \d+ ms/)
})

test('dismissing /router setup saves nothing', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'watch' })
  await start($)
  expect((await run($, 'setup')).text).toBe('Setup cancelled.')
  expect(seen.config).toEqual([])
})

test('/router test reports the decision model answering, or why it did not', KEYS, async ($, on) => {
  let healthy = true
  const seen = stubs(on, { mode: 'watch', fetch: () => (healthy ? undefined : DOWN) })
  await start($)
  expect((await run($, 'test')).text).toMatch(/^Clef Flash answered in \d+ ms at api\.cloudflare\.com\.$/)
  healthy = false
  const bad = await run($, 'test')
  expect(bad.text).toContain('Clef Flash did not answer: HTTP 503 from api.cloudflare.com: down')
  expect(bad.text).toContain('/router setup')
  // A test never pauses routing, however often it fails.
  for (let i = 0; i < 4; i += 1) await run($, 'test')
  expect(seen.logs.join('\n')).not.toContain('paused for a minute')
})

test('/router test names a missing key and where to put it', { options: { cloudflare_account_id: 'acct' } }, async ($, on) => {
  stubs(on, { mode: 'watch' })
  await start($)
  expect((await run($, 'test')).text).toContain("No Cloudflare API token is saved. Add it in the plugin's settings")
})

test('a key in the shell is never read: keys come only from the settings', { options: { cloudflare_account_id: 'acct' } }, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0, env: { CLOUDFLARE_API_TOKEN: 'from-shell', TYPESAFE_API_KEY: 'from-shell', ROUTER_LOCAL_API_KEY: 'from-shell' } })
  await start($)
  await turn($, 't1', 'where is main?')
  expect(seen.bodies.length).toBe(0)
  expect((await run($, 'status')).text).toContain('missing cloudflare_api_token')
})

// --- Settings ---

const SAVED = (options: Record<string, unknown>) => ({ pluginConfigs: { 'decision-router@decision-router-local': { options } } })

test('settings saved by earlier versions keep working', KEYS, async ($, on) => {
  const seen = stubs(on, { settings: SAVED({ mode: 'route', backend: 'llamacpp', preference: 'quality', local_url: 'http://10.0.0.9:9931' }) })
  await start($)
  // Claude Code handed the plugin defaults for the old values; the session uses the saved choices anyway.
  expect((await run($, 'status')).text).toContain('Decision model: llama.cpp (llamacpp). Priority: Best answers.')
  // The saved file is left as it is: the relabelling happens as the settings are read (see the core tests).
  expect(seen.config).toEqual([])
})

test('settings saved as labels are read as their values', { options: { mode: 'Switch models', backend: 'llama.cpp server', preference: 'Save usage', local_url: 'http://10.0.0.9:9931' } }, async ($, on) => {
  const seen = stubs(on, { level: 0, settings: SAVED({ mode: 'Switch models', backend: 'llama.cpp server', preference: 'Save usage' }), native: 'claude-haiku-5-5' })
  await start($)
  expect(seen.config).toEqual([])
  await turn($, 't1', 'where is main?')
  expect(seen.bodies[0].url).toBe('http://10.0.0.9:9931/v1/systemone')
  expect(seen.models[0]).toBe('claude-haiku-5-5')
})

// --- What the journal keeps, and the confidence that gates the pick ---

// Difficulty split between two levels, both of which are Sonnet work at a single spot with some reasoning.
const SAME_TIER = {
  difficulty: { type: 'score', probabilities: { '0': 0, '1': 0.5, '2': 0.5, '3': 0, '4': 0 } },
  reasoning: { type: 'score', probabilities: { '0': 0, '1': 0, '2': 1, '3': 0 } },
  scope: { type: 'choice', probabilities: { spot: 1 } },
  activity: { type: 'choice', probabilities: { code: 1 } },
}
// Difficulty split between a Sonnet level and an Opus level: the tier itself is in doubt.
const SPLIT_TIERS = { ...SAME_TIER, difficulty: { type: 'score', probabilities: { '0': 0, '1': 0.4, '2': 0, '3': 0.6, '4': 0 } } }
const withAnswers = (extra: Record<string, unknown>) => () => ({
  value: { status: 200, ok: true, headers: {}, text: JSON.stringify(answers(2, extra)) },
})

test('a task split between two levels of the same tier is not low confidence', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', fetch: withAnswers(SAME_TIER) })
  await start($)
  await turn($, 't1', 'rename the helper in the settings file')
  const [record] = seen.store.get('decision-router:journal') as any[]
  // The difficulty answer alone is 0.375, under the 0.45 bar; the tier is certain, so the Opus session waits for a
  // second answer to move down rather than calling it unsure.
  expect(record.reason).toBe('stay')
  expect(record.confidence).toBe(1)
})

test('a split between tiers is low confidence, and the journal keeps which way the model leaned', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', fetch: withAnswers(SPLIT_TIERS), native: 'claude-sonnet-5-6' })
  await start($)
  await turn($, 't1', 'rework the sync engine')
  const [record] = seen.store.get('decision-router:journal') as any[]
  expect(record).toMatchObject({ tier: 'sonnet', reason: 'low-confidence', lean: 'opus' })
  // The Log tab and /router log and /router tune all say it: the filter kept Sonnet, the model leaned Opus.
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'tab-log' })
  expect(await pane.find({ type: 'Text', text: 'leaned opus' })).toBeDefined()
  await pane.press({ key: 'tab-tune' })
  expect(await pane.find({ type: 'Text', text: /leaned, before the confidence filter \(1\)/ })).toBeDefined()
  expect((await run($, 'log')).text).toContain('leaned opus')
  expect((await run($, 'tune')).text).toContain('leaned (before the confidence filter and the policy): opus 100% of 1')
})

test('each record keeps both plan windows, not only the higher one', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 2, usage: 10 })
  await start($)
  await turn($, 't1', 'explain the cache layer')
  const [record] = seen.store.get('decision-router:journal') as any[]
  // The stub reports 10% of the 5-hour window and 5% of the weekly one; usedPercent is the higher.
  expect(record).toMatchObject({ fiveHour: 10, sevenDay: 5, usedPercent: 10 })
})

// --- The pane ---

test('the Close button closes the pane it opened', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0 })
  await start($)
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'close' })
  // $.ui.close names the pane by { id }; a bare string would close nothing.
  expect(seen.closed).toEqual(['decision-router'])
})

test('a narrow pane stacks labels above values, wraps its rows and shortens its bars', KEYS, async ($, on) => {
  stubs(on, { mode: 'route', level: 3 })
  await start($)
  await turn($, 't1', 'track down the memory leak')
  const wide = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 100 } })
  // Wide: the label sits beside its value in an 11-cell column.
  expect((await wide.find({ type: 'Text', text: 'Next turn' }))?.text).toBe('Next turn'.padEnd(11))
  const barOf = async (ui: any) => (await ui.findAll({ type: 'Text', text: /^[█░]+$/ })).map((b: any) => b.text.length)
  expect(Math.max(...(await barOf(wide)))).toBe(16)
  await wide.unmount()
  // Narrow: the label stands alone on its own line, every row may wrap, and the bars shorten to fit.
  const narrow = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 44 } })
  expect((await narrow.find({ type: 'Text', text: 'Next turn' }))?.text).toBe('Next turn')
  const wrapping = (await narrow.findAll({ type: 'Box' })).filter((b: any) => b.props.flexWrap === 'wrap')
  expect(wrapping.length).toBeGreaterThanOrEqual(4)
  expect(Math.max(...(await barOf(narrow)))).toBe(14)
})

test('the status stands on its own line, so a long fault wraps instead of pushing the buttons out', KEYS, async ($, on) => {
  const long = 'timed out after 8 s at 10.0.0.9:8888'
  stubs(on, { mode: 'route', fetch: () => ({ value: { status: 503, ok: false, headers: {}, text: long } }) })
  await start($)
  await turn($, 't1', 'refactor the parser')
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 40 } })
  const status = await ui.find({ type: 'Text', text: 'HTTP 503' })
  expect(status).toBeDefined()
  expect(status?.text).toContain(long)
  expect(await ui.find({ key: 'mode-route' })).toBeDefined()
})

test('the Log tab gives each entry one line in a wide pane and two in a narrow one', KEYS, async ($, on) => {
  stubs(on, { mode: 'route', level: 3 })
  await start($)
  await turn($, 't1', 'track down the memory leak')
  const tierText = async (columns: number) => {
    const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: columns } })
    await ui.press({ key: 'tab-log' })
    const first = (await ui.findAll({ type: 'Text', text: /^(haiku|sonnet|opus|fable)/ }))[0]
    await ui.unmount()
    return first?.text
  }
  // Wide: the tier is padded to a column that the reason and detail follow on the same line. Narrow: it stands alone.
  expect(await tierText(100)).toBe('opus   ')
  expect(await tierText(60)).toBe('opus')
})

test('the pane shows the next turn, why, pins with odds, session, plan and context', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 3 })
  await start($)
  await turn($, 't1', 'track down the memory leak')
  await $.command.run({ command: 'router', args: 'pane' })
  expect(seen.opened.length).toBe(1)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: 'ROUTING' })).toBeDefined()
  expect(await ui.find({ key: 'mode-route' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^Clef Flash ready · \d+ ms$/ }))?.props.color).toBe('green')
  expect(await ui.find({ type: 'Text', text: 'Opus 5.6 · high' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: 'debugging' }))?.props.color).toBe('#d77757')
  expect(await ui.find({ type: 'Text', text: 'the current model fits' })).toBeDefined()
  expect((await ui.find({ key: 'pin-opus' }))?.props.label).toBe('opus 100%')
  expect(await ui.find({ type: 'Text', text: /^ · since \d\d:\d\d · 1 routed turn · 0 switches$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'PLAN' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '  10%' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '90% reused on the last reply' })).toBeDefined()
  await ui.press({ key: 'pin-haiku' })
  expect((await ui.find({ key: 'pin-haiku' }))?.props.label).toBe('▶ haiku 0%')
  await ui.press({ key: 'tab-log' })
  expect(await ui.find({ type: 'Text', text: 'LOG' })).toBeDefined()
  // Confidence is in the tier, and the whole probability is on Opus.
  expect(await ui.find({ type: 'Text', text: /^debugging · difficulty 2\.9 · confidence 1$/ })).toBeDefined()
  await ui.press({ key: 'tab-tune' })
  expect(await ui.find({ type: 'Text', text: /Not enough decisions yet/ })).toBeDefined()
})

test('settings saved under the old router-enhanced name carry over', KEYS, async ($, on) => {
  const seen = stubs(on, { level: 0, native: 'claude-haiku-5-5' })
  seen.store.set('router-enhanced:mode', 'route')
  seen.store.set('router-enhanced:journal', [{ at: 1, mode: 'route', tier: 'opus', reason: 'first', difficulty: 3, confidence: 0.9, activity: 'debug', usedPercent: 10, latencyMs: 300, error: null, outcome: 'ok' }])
  await start($)
  expect((seen.store.get('decision-router:mode') as any)?.mode).toBe('route')
  expect((seen.store.get('decision-router:journal') as any[]).length).toBe(1)
  await turn($, 't1', 'where is main?')
  // Routing is on, as it was saved.
  expect(seen.models[0]).toBe('claude-haiku-5-5')
})

// --- Watching subagents ---

const SPAWN_LOG = 'decision-router:subagent-log'
const ENGINE = { plugin: 'engine', tier: 'core' }
// A stand-in for Claude Code starting the subagent: the model it resolves, unless the call names one.
function subagents(on: any) {
  const started: any[] = []
  on('agent.spawn', ($: any, e: any) => {
    started.push(e)
    return { model: e.model ?? 'claude-sonnet-5-6', agentId: `agent-${started.length}` }
  })
  return started
}
const spawn = ($: any, subagentType: string, prompt = 'look through the code', extra: Record<string, unknown> = {}) =>
  $.agent.spawn({ prompt, subagentType, description: 'task', provider: ENGINE, ...extra })
// Lets the background line run: each await gives it a chance to move.
async function settle(seen: any) {
  for (let i = 0; i < 40; i += 1) await seen.clock.advance(100)
}
const spawnLog = (seen: any): any[] => (seen.store.get(SPAWN_LOG) as any[]) ?? []
const watching = async ($: any) => $.command.run({ command: 'router', args: 'subagents watch' })

test('subagents are not watched until asked, so no task text is sent', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0 })
  subagents(on)
  await start($)
  await spawn($, 'general-purpose')
  await settle(seen)
  expect(seen.bodies.length).toBe(0)
  expect(spawnLog(seen)).toEqual([])
  const text = await $.command.run({ command: 'router', args: 'subagents' })
  expect(text.text).toMatch(/Subagents: off/)
})

test('turning watching on says where task text goes, and the choice is remembered', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route' })
  subagents(on)
  await start($)
  const on1 = await watching($)
  expect(on1.text).toMatch(/also goes to .*Clef/)
  expect(seen.store.get('decision-router:subagent-mode')).toBe('watch')
  const usage = await $.command.run({ command: 'router', args: 'subagents banana' })
  expect(usage.text).toMatch(/^Usage/)
})

test('a watched subagent starts exactly as asked, on its usual model', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0 })
  const started = subagents(on)
  await start($)
  await watching($)
  const result = await spawn($, 'general-purpose', 'rename a variable')
  await settle(seen)
  expect(result.model).toBe('claude-sonnet-5-6')
  expect(started[0].model).toBeUndefined()
  expect(started[0].prompt).toBe('rename a variable')
  const [r] = spawnLog(seen)
  expect(r.kind).toBe('general')
  expect(r.actual).toBe('sonnet')
  expect(r.pick).toBe('haiku')
  expect(r.reason).toBe('advice')
})

test('Explore gets Haiku by rule, without asking the decision model', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route' })
  subagents(on)
  await start($)
  await watching($)
  await spawn($, 'Explore')
  await settle(seen)
  expect(seen.bodies.length).toBe(0)
  expect(spawnLog(seen)[0].pick).toBe('haiku')
  expect(spawnLog(seen)[0].reason).toBe('rule')
})

test('what should be left alone gets no pick and no request', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route' })
  subagents(on)
  await start($)
  await watching($)
  await spawn($, 'Plan')
  await spawn($, 'general-purpose', 'task', { model: 'opus' })
  await spawn($, 'pinned', 'task', { provider: { plugin: 'project', tier: 'user' } })
  await spawn($, 'Explore', 'task', { provider: { plugin: 'project', tier: 'user' } })
  await spawn($, 'general-purpose', 'task', { fork: true })
  await spawn($, 'general-purpose', 'task', { isTeammate: true })
  await spawn($, 'general-purpose', 'task', { workflow: { runId: 'wf_1', agentIndex: 1 } })
  await spawn($, 'general-purpose', 'task', { resume: { agentId: 'old' } })
  await settle(seen)
  expect(seen.bodies.length).toBe(0)
  expect(spawnLog(seen).map((r) => r.kind)).toEqual(['plan', 'explicit', 'custom', 'custom', 'fork', 'teammate', 'workflow', 'resume'])
  expect(spawnLog(seen).every((r) => r.pick === null)).toBe(true)
})

test('a pick never goes above the model the subagent ran on', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 4 })
  subagents(on)
  await start($)
  await watching($)
  await spawn($, 'general-purpose', 'redesign the scheduler')
  await settle(seen)
  expect(spawnLog(seen)[0].pick).toBe('sonnet')
  const text = await $.command.run({ command: 'router', args: 'subagents' })
  expect(text.text).toMatch(/Could have been cheaper: 0 of 1/)
})

test('a burst is asked about one at a time, and past the line it goes unasked', KEYS, async ($, on) => {
  let running = 0
  let most = 0
  const seen = stubs(on, {
    mode: 'route',
    level: 0,
    fetch: async () => {
      running += 1
      most = Math.max(most, running)
      await Promise.resolve()
      await Promise.resolve()
      running -= 1
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(answers(0)) } }
    },
  })
  subagents(on)
  await start($)
  await watching($)
  for (let i = 0; i < 12; i += 1) await spawn($, 'general-purpose', `task ${i}`)
  await settle(seen)
  expect(most).toBe(1)
  const log = spawnLog(seen)
  expect(log.length).toBe(12)
  expect(log.filter((r) => r.reason === 'pending')).toEqual([])
  expect(log.filter((r) => r.pick === 'haiku').length).toBeGreaterThanOrEqual(8)
  expect(log.filter((r) => r.error === 'too many subagents at once').length).toBe(12 - log.filter((r) => r.pick === 'haiku').length)
})

test('a request for a main turn is not lost to a subagent waiting in line', KEYS, async ($, on) => {
  let release: (v: any) => void = () => {}
  const ok = { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(answers(0)) } }
  let calls = 0
  const seen = stubs(on, {
    mode: 'route',
    fetch: () => {
      calls += 1
      return calls === 1 ? new Promise((r) => (release = r)) : ok
    },
  })
  subagents(on)
  await start($)
  await watching($)
  await spawn($, 'general-purpose')
  await seen.clock.advance(0)
  await $.turn.start({ turnId: 't1', text: 'where is parseConfig?' })
  const first = step($, 't1', 0)
  await seen.clock.advance(50)
  release(ok)
  await first
  await settle(seen)
  expect(calls).toBe(2)
  const log = await $.command.run({ command: 'router', args: 'log' })
  expect(log.text).not.toMatch(/still running/)
  expect(log.text).toMatch(/haiku/)
})

test('a subagent waits while a main request is running, then goes unasked past one timeout', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', fetch: () => new Promise(() => {}) })
  subagents(on)
  await start($)
  await watching($)
  await $.turn.start({ turnId: 't1', text: 'first prompt' })
  await seen.clock.advance(0)
  await spawn($, 'general-purpose')
  await seen.clock.advance(3000)
  await settle(seen)
  expect(seen.bodies.length).toBe(1)
  expect(spawnLog(seen)[0].error).toBe('a main turn was still asking')
  expect(spawnLog(seen)[0].pick).toBe(null)
})

test('failures while watching subagents do not pause main routing', KEYS, async ($, on) => {
  const setup: Setup = { mode: 'route', level: 0, fetch: () => ({ value: { status: 500, ok: false, headers: {}, text: 'down' } }) }
  const seen = stubs(on, setup)
  subagents(on)
  await start($)
  await watching($)
  for (let i = 0; i < 5; i += 1) await spawn($, 'general-purpose')
  await settle(seen)
  const faults = spawnLog(seen).map((r) => r.error)
  expect(faults[0]).toMatch(/HTTP 500/)
  expect(faults[4]).toMatch(/paused for a minute/)
  setup.fetch = undefined
  // Two answers in a row move the Opus session down: main routing was never paused.
  await turn($, 't1', 'where is parseConfig?')
  await turn($, 't2', 'and where is it called?')
  expect(seen.models.slice(-2)).toEqual(['claude-opus-5-6', 'claude-haiku-5-5'])
})

test('tokens and tool errors are added up per subagent and saved when it finishes', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0 })
  subagents(on)
  on('turn.complete', () => ({ text: '' }))
  await start($)
  await watching($)
  const { agentId } = await spawn($, 'Explore')
  await settle(seen)
  const stream = $.turn.step({ turnId: 'sub', index: 0, model: 'claude-sonnet-5-6', messageCount: 1, agentId })
  let s = await stream.next()
  while (s.done !== true) s = await stream.next()
  await $.tool.call({ tool: 'Bash', command: 'fail', agentId })
  await $.turn.complete({ turnId: 'sub', agentId, answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' })
  const [r] = spawnLog(seen)
  expect(r.inputTokens).toBe(1000)
  expect(r.cachedTokens).toBe(900)
  expect(r.outputTokens).toBe(10)
  expect(r.toolErrors).toBe(1)
  const text = await $.command.run({ command: 'router', args: 'subagents' })
  expect(text.text).toMatch(/Could have been cheaper: 1 of 1 with a pick, using 100% of all subagent tokens \(1,010 of 1,010\)/)
  expect(text.text).toMatch(/Tool errors: 1 across 1 subagents/)
})

test('nothing of a subagent\'s prompt is saved', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0 })
  subagents(on)
  await start($)
  await watching($)
  await spawn($, 'general-purpose', 'SECRET-PROMPT-TEXT in the task')
  await settle(seen)
  expect(seen.bodies[0].body.input ?? JSON.stringify(seen.bodies[0].body)).toMatch(/SECRET-PROMPT-TEXT/)
  expect(JSON.stringify([...seen.store.entries()])).not.toMatch(/SECRET-PROMPT-TEXT/)
})

test('watching stays out of the main log, and a subagent\'s request leaves the main route alone', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0 })
  subagents(on)
  await start($)
  await watching($)
  await spawn($, 'general-purpose')
  await settle(seen)
  expect(seen.store.get('decision-router:journal')).toBeUndefined()
  const stream = $.turn.step({ turnId: 'sub', index: 0, model: 'claude-sonnet-5-6', messageCount: 1, agentId: 'agent-1' })
  let s = await stream.next()
  while (s.done !== true) s = await stream.next()
  expect(seen.models).toEqual(['claude-sonnet-5-6'])
})

test('turning watching off clears the line and stops new records', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', fetch: () => new Promise(() => {}) })
  subagents(on)
  await start($)
  await watching($)
  await spawn($, 'general-purpose', 'one')
  await spawn($, 'general-purpose', 'two')
  await seen.clock.advance(0)
  const off = await $.command.run({ command: 'router', args: 'subagents off' })
  expect(off.text).toMatch(/off/)
  await spawn($, 'Explore')
  expect(spawnLog(seen).map((r) => r.kind)).toEqual(['general', 'general'])
  expect(spawnLog(seen)[1].error).toBe('subagent routing was turned off')
})

test('a subagent request that times out is recorded at once, and nothing new goes out until it settles', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', fetch: () => new Promise(() => {}) })
  subagents(on)
  await start($)
  await watching($)
  await spawn($, 'general-purpose', 'one')
  await spawn($, 'general-purpose', 'two')
  await settle(seen)
  expect(spawnLog(seen)[0].error).toMatch(/timed out after 2\.5 s/)
  expect(spawnLog(seen)[1].reason).toBe('pending')
  expect(seen.bodies.length).toBe(1)
})

test('a subagent\'s own turn sends nothing and leaves the main turn\'s state alone', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 2 })
  await start($)
  await $.turn.start({ turnId: 't1', text: 'run the failing command' })
  await step($, 't1', 0)
  await $.tool.call({ tool: 'Bash', command: 'fail' })
  await $.tool.call({ tool: 'Bash', command: 'fail' })
  await $.tool.call({ tool: 'Bash', command: 'fail' })
  const asked = seen.bodies.length
  await $.turn.start({ turnId: 'sub', text: 'SUBAGENT-TASK-TEXT', agentId: 'agent-1' })
  await seen.clock.advance(0)
  expect(seen.bodies.length).toBe(asked)
  await step($, 't1', 1)
  expect(seen.models[1]).toBe('claude-opus-5-6')
})

// --- Routing subagents ---

const routing = async ($: any) => $.command.run({ command: 'router', args: 'subagents on' })
const onSonnet = { parentModel: 'claude-sonnet-5-6' }
async function subStep($: any, agentId: string, effort = 'medium') {
  const stream = $.turn.step({ turnId: `sub-${agentId}`, index: 0, model: 'claude-sonnet-5-6', messageCount: 1, agentId, effort })
  let s = await stream.next()
  while (s.done !== true) s = await stream.next()
}
// The model a subagent's first request goes out on. The spawn itself is never changed: each request carries the pick.
async function ranOn($: any, seen: any, agentId: string) {
  await subStep($, agentId)
  return seen.models[seen.models.length - 1]
}

test('on: an easy general subagent starts on the pick, with its prompt untouched', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'watch', level: 0 })
  const started = subagents(on)
  await start($)
  const text = await routing($)
  expect(text.text).toMatch(/Subagent routing is on/)
  expect(seen.store.get('decision-router:subagent-mode')).toBe('on')
  await spawn($, 'general-purpose', 'rename a variable', onSonnet)
  expect(started[0].model).toBeUndefined()
  expect(started[0].prompt).toBe('rename a variable')
  expect(await ranOn($, seen, 'agent-1')).toBe('claude-haiku-5-5')
  const [r] = spawnLog(seen)
  expect(r.routed).toBe(true)
  expect(r.usual).toBe('sonnet')
  expect(r.actual).toBe('haiku')
  const report = await $.command.run({ command: 'router', args: 'subagents' })
  expect(report.text).toMatch(/Routed: 1, of which 1 ran cheaper than usual/)
  expect(report.text).toMatch(/sonnet → haiku/)
})

test('on: Explore goes to Haiku at once, without asking', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route' })
  const started = subagents(on)
  await start($)
  await routing($)
  await spawn($, 'Explore', 'find it', onSonnet)
  expect(await ranOn($, seen, 'agent-1')).toBe('claude-haiku-5-5')
  expect(seen.bodies.length).toBe(0)
})

test('on: a hard task stays at the model it would have used, and never goes above it', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 4 })
  const started = subagents(on)
  await start($)
  await routing($)
  await spawn($, 'general-purpose', 'redesign the scheduler', onSonnet)
  expect(await ranOn($, seen, 'agent-1')).toBe('claude-sonnet-5-6')
  await spawn($, 'general-purpose', 'redesign the scheduler', { parentModel: 'claude-opus-5-6' })
  expect(await ranOn($, seen, 'agent-2')).toBe('claude-opus-5-6')
  expect(spawnLog(seen).map((r) => r.pick)).toEqual(['sonnet', 'opus'])
})

test('on: security-sensitive work keeps its Sonnet floor', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', fetch: () => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(answers(0, { security: { type: 'noul', noul: 0.9 } })) } }) })
  const started = subagents(on)
  await start($)
  await routing($)
  await spawn($, 'general-purpose', 'rotate the signing key', onSonnet)
  expect(await ranOn($, seen, 'agent-1')).toBe('claude-sonnet-5-6')
  expect(seen.bodies.length).toBe(1)
})

test('on: what should be left alone starts untouched', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route' })
  const started = subagents(on)
  await start($)
  await routing($)
  await spawn($, 'Plan', 'task', onSonnet)
  await spawn($, 'general-purpose', 'task', { ...onSonnet, model: 'opus' })
  await spawn($, 'pinned', 'task', { ...onSonnet, provider: { plugin: 'project', tier: 'user' } })
  await spawn($, 'general-purpose', 'task', { ...onSonnet, fork: true })
  await spawn($, 'general-purpose', 'task', { ...onSonnet, isTeammate: true })
  await spawn($, 'general-purpose', 'task', { ...onSonnet, workflow: { runId: 'wf_1', agentIndex: 1 } })
  await spawn($, 'general-purpose', 'task', { ...onSonnet, resume: { agentId: 'old' } })
  expect(started.map((e) => e.model)).toEqual([undefined, 'opus', undefined, undefined, undefined, undefined, undefined])
  expect(seen.bodies.length).toBe(0)
})

test('on: main routing off or paused leaves subagents alone too', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'off', level: 0 })
  const started = subagents(on)
  await start($)
  await routing($)
  await spawn($, 'Explore', 'task', onSonnet)
  expect(started[0].model).toBeUndefined()
  expect(seen.bodies.length).toBe(0)
})

test('on: a session that forces one subagent model is left alone, and a default model sets the ceiling', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 4, env: { CLAUDE_CODE_SUBAGENT_MODEL: 'haiku' } })
  const started = subagents(on)
  await start($)
  await routing($)
  await spawn($, 'general-purpose', 'hard', { parentModel: 'claude-opus-5-6' })
  expect(await ranOn($, seen, 'agent-1')).toBe('claude-haiku-5-5')
  expect(seen.bodies.length).toBe(1)
})

test('on: CLAUDE_CODE_SUBAGENT_MODEL_FORCE turns routing off for subagents', KEYS, async ($, on) => {
  stubs(on, { mode: 'route', level: 0, env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' } })
  const started = subagents(on)
  await start($)
  await routing($)
  await spawn($, 'general-purpose', 'task', onSonnet)
  expect(started[0].model).toBeUndefined()
})

test('on: a failing decision model starts the subagent on its usual model', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', fetch: () => ({ value: { status: 500, ok: false, headers: {}, text: 'down' } }) })
  const started = subagents(on)
  await start($)
  await routing($)
  await spawn($, 'general-purpose', 'task', onSonnet)
  expect(started[0].model).toBeUndefined()
  expect(spawnLog(seen)[0].reason).toBe('no-advice')
  expect(spawnLog(seen)[0].routed).toBe(false)
  expect(spawnLog(seen)[0].error).toMatch(/HTTP 500/)
})

test('on: a silent server holds a subagent for one timeout, and soon not at all', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', fetch: () => new Promise(() => {}) })
  const started = subagents(on)
  await start($)
  await routing($)
  for (let i = 0; i < 3; i += 1) {
    const going = spawn($, 'general-purpose', `task ${i}`, onSonnet)
    await seen.clock.advance(2500)
    await going
  }
  expect(started.map((e) => e.model)).toEqual([undefined, undefined, undefined])
  expect(spawnLog(seen)[0].error).toMatch(/no answer within 2\.5 s/)
  await spawn($, 'general-purpose', 'task 3', onSonnet)
  expect(started.length).toBe(4)
  expect(spawnLog(seen)[3].error).toMatch(/paused for a minute/)
})

test('on: a burst is asked about one at a time and every subagent starts', KEYS, async ($, on) => {
  let running = 0
  let most = 0
  const seen = stubs(on, {
    mode: 'route',
    fetch: async () => {
      running += 1
      most = Math.max(most, running)
      await Promise.resolve()
      running -= 1
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(answers(0)) } }
    },
  })
  const started = subagents(on)
  await start($)
  await routing($)
  await Promise.all(Array.from({ length: 5 }, (_, i) => spawn($, 'general-purpose', `task ${i}`, onSonnet)))
  expect(started.length).toBe(5)
  for (let i = 1; i <= 5; i += 1) expect(await ranOn($, seen, `agent-${i}`)).toBe('claude-haiku-5-5')
  expect(most).toBe(1)
  expect(seen.bodies.length).toBe(5)
})

test('on: each model request of a routed subagent carries its model and effort, keeping a raised effort', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0 })
  subagents(on)
  await start($)
  await routing($)
  const { agentId } = await spawn($, 'general-purpose', 'rename a variable', onSonnet)
  await subStep($, agentId)
  expect(seen.models[0]).toBe('claude-haiku-5-5')
  expect(seen.efforts[0]).toBe('low')
  await subStep($, agentId, 'max')
  expect(seen.efforts[1]).toBe('max')
})

test('on: three tool errors move a subagent up one tier, within its ceiling', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0 })
  subagents(on)
  on('turn.complete', () => ({ text: '' }))
  await start($)
  await routing($)
  const { agentId } = await spawn($, 'general-purpose', 'rename a variable', onSonnet)
  await subStep($, agentId)
  for (let i = 0; i < 3; i += 1) await $.tool.call({ tool: 'Bash', command: 'fail', agentId })
  await subStep($, agentId)
  await subStep($, agentId)
  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-sonnet-5-6'])
  await $.turn.complete({ turnId: `sub-${agentId}`, agentId, answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' })
  expect(spawnLog(seen)[0].escalated).toBe(true)
  const report = await $.command.run({ command: 'router', args: 'subagents' })
  expect(report.text).toMatch(/Moved up after tool errors: 1/)
})

test('on: a subagent already at its ceiling stays there after tool errors', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 4 })
  subagents(on)
  await start($)
  await routing($)
  const { agentId } = await spawn($, 'general-purpose', 'hard', onSonnet)
  for (let i = 0; i < 3; i += 1) await $.tool.call({ tool: 'Bash', command: 'fail', agentId })
  await subStep($, agentId)
  expect(seen.models).toEqual(['claude-sonnet-5-6'])
  expect(spawnLog(seen)[0].escalated).toBeUndefined()
})

test('on: a subagent moves up after tool errors only to the advisor, and not once the advisor weighed in', KEYS, async ($, on) => {
  const setup: Setup = { mode: 'route', level: 0, settings: { advisorModel: 'claude-opus-4-7' }, native: 'claude-haiku-5-5' }
  const seen = stubs(on, setup)
  subagents(on)
  await start($)
  await routing($)
  const first = await spawn($, 'general-purpose', 'rename a variable', onSonnet)
  for (let i = 0; i < 3; i += 1) await $.tool.call({ tool: 'Bash', command: 'fail', agentId: first.agentId })
  await subStep($, first.agentId)
  setup.settings = {}
  await $.command.run({ command: 'advisor', args: 'off', origin: { kind: 'composer' } })
  setup.advisor = true
  const second = await spawn($, 'general-purpose', 'rename another', onSonnet)
  await subStep($, second.agentId)
  for (let i = 0; i < 3; i += 1) await $.tool.call({ tool: 'Bash', command: 'fail', agentId: second.agentId })
  await subStep($, second.agentId)
  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5', 'claude-haiku-5-5'])
})

test('on: turning it off stops rewriting a running subagent\'s requests', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0 })
  subagents(on)
  await start($)
  await routing($)
  const { agentId } = await spawn($, 'general-purpose', 'task', onSonnet)
  await $.command.run({ command: 'router', args: 'subagents off' })
  await subStep($, agentId)
  expect(seen.models).toEqual(['claude-sonnet-5-6'])
})

test('the desktop pane draws its own layout: status first, cards, drawn bars, no plan usage', KEYS, async ($, on) => {
  stubs(on, { mode: 'route', level: 3 })
  await start($)
  await turn($, 't1', 'track down the memory leak')
  await turn($, 't2', 'and the one in the worker')
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const texts = (await ui.findAll({ type: 'Text' })).map((x: any) => x.text)
  // Status leads, in a card of its own, with what the router is doing and the decision model's health.
  expect(texts.indexOf('Status')).toBeLessThan(texts.indexOf('This turn'))
  expect(await ui.find({ type: 'Text', text: 'On: switching models for you' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Clef Flash ready' })).toBeDefined()
  expect((await ui.find({ key: 'mode-route' }))?.props.variant).toBe('primary')
  // The turn: a tier tag, the model as a heading, and the API's confirmation.
  expect((await ui.find({ type: 'Text', text: ' Opus ' }))?.props.backgroundColor).toBe('#e0708a')
  expect((await ui.find({ type: 'Text', text: 'Opus 5.6' }))?.props.size).toBe('heading')
  expect((await ui.find({ type: 'Text', text: '✓ Answered' }))?.props.color).toBe('green')
  // Pins name the models in capitals.
  expect((await ui.find({ key: 'pin-opus' }))?.props.label).toBe('Opus · 100%')
  await ui.press({ key: 'pin-haiku' })
  expect((await ui.find({ key: 'pin-haiku' }))?.props.label).toBe('✓ Haiku · 0%')
  // The session as figures, and the strip drawn, not made of block characters.
  expect(await ui.find({ type: 'Text', text: 'cache reuse' })).toBeDefined()
  expect(await ui.find({ type: 'Svg' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /█/ })).toBeUndefined()
  // The desktop app shows plan usage and context itself.
  expect(await ui.find({ type: 'Text', text: /5-hour|Weekly|PLAN|Context/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Balanced (default)' })).toBeDefined()
  // The tabs read as a tab bar: the open one in the accent color, the others dim.
  expect((await ui.find({ type: 'Text', text: 'Overview' }))?.props.color).toBe('#7c9cff')
  expect((await ui.find({ type: 'Text', text: 'History' }))?.props.dimColor).toBe(true)
  await ui.press({ key: 'tab-log' })
  expect(await ui.find({ type: 'Text', text: 'Recent decisions' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: 'History' }))?.props.color).toBe('#7c9cff')
  await ui.press({ key: 'tab-tune' })
  expect(await ui.find({ type: 'Text', text: 'Models picked' })).toBeDefined()
  expect(await ui.find({ type: 'Svg' })).toBeDefined()
  // The terminal keeps its own layout.
  await ui.unmount()
  const terminal = await $.ui.mount(PANE)
  expect(await terminal.find({ type: 'Text', text: 'ROUTING' })).toBeDefined()
  expect(await terminal.find({ type: 'Svg' })).toBeUndefined()
})

test('the pane switches Fable on, and a later change to the setting takes over again', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 2 })
  await start($)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'fable' }))?.props.label).toBe('Off')
  expect(await ui.find({ key: 'pin-fable' })).toBeUndefined()
  await ui.press({ key: 'fable' })
  expect((await ui.find({ key: 'fable' }))?.props.label).toBe('On')
  expect(await ui.find({ key: 'pin-fable' })).toBeDefined()
  // Kept in the plugin's storage against the setting it was flipped from, and saved to the setting where it can be.
  expect(seen.store.get('decision-router:fable')).toEqual({ allow: true, setting: false })
  expect(seen.config).toContainEqual({ key: 'decision-router.allow_fable', value: true })
  const status = await $.command.run({ command: 'router', args: 'status' })
  expect(status.text).toContain('Fable: allowed.')
})

test('a Fable switch made against an older setting gives way to the setting', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 2 })
  // Switched on in the pane while the setting allowed Fable. The setting now reads off, so it changed after the
  // switch, and it rules.
  seen.store.set('decision-router:fable', { allow: true, setting: true })
  await start($)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'fable' }))?.props.label).toBe('Off')
  expect(seen.store.get('decision-router:fable')).toBeNull()
})

test('three tool errors on Opus never reach Fable while Fable is off, and nothing escalates while watching', KEYS, async ($, on) => {
  const setup: Setup = { mode: 'route', level: 4 }
  const seen = stubs(on, setup)
  await start($)
  await $.turn.start({ turnId: 't1', text: 'redesign the scheduler' })
  await step($, 't1', 0)
  expect(seen.models[0]).toBe('claude-opus-5-6')
  for (let i = 0; i < 3; i += 1) await $.tool.call({ tool: 'Bash', command: 'fail' })
  await step($, 't1', 1)
  expect(seen.models[1]).toBe('claude-opus-5-6')
  // Watching: tool errors change nothing, say nothing and mark nothing.
  await $.command.run({ command: 'router', args: 'watch' })
  await turn($, 't2', 'fix the flaky test')
  for (let i = 0; i < 3; i += 1) await $.tool.call({ tool: 'Bash', command: 'fail' })
  const toasts = seen.toasts.length
  await step($, 't2', 1)
  expect(seen.toasts.length).toBe(toasts)
  const records = seen.store.get('decision-router:journal') as any[]
  expect(records[records.length - 1].outcome).toBe('ok')
})

test('a pinned turn keeps its model after tool errors', KEYS, async ($, on) => {
  const seen = stubs(on, { mode: 'route', level: 0 })
  await start($)
  await turn($, 't1', 'where is parseConfig defined?')
  await $.command.run({ command: 'router', args: 'pin opus' })
  await $.turn.start({ turnId: 't2', text: 'now refactor it' })
  await step($, 't2', 0)
  for (let i = 0; i < 3; i += 1) await $.tool.call({ tool: 'Bash', command: 'fail' })
  await step($, 't2', 1)
  expect(seen.models.slice(-2)).toEqual(['claude-opus-5-6', 'claude-opus-5-6'])
})

test('a pin is refused while routing is off, and Fable cannot be pinned while it is off', KEYS, async ($, on) => {
  stubs(on, { mode: 'off', level: 0 })
  await start($)
  const off = await $.command.run({ command: 'router', args: 'pin opus' })
  expect(off.text).toMatch(/^Routing is off, so a pin would not apply/)
  await $.command.run({ command: 'router', args: 'watch' })
  const watching = await $.command.run({ command: 'router', args: 'pin opus' })
  expect(watching.text).toBe('The next turn would run on opus. Watch only: nothing changes until you run /router route.')
  const fable = await $.command.run({ command: 'router', args: 'pin fable' })
  expect(fable.text).toMatch(/^Fable is off/)
})

test('a mode chosen in the plugin gives way when the Mode setting changes after it', { options: { ...KEYS.options, mode: 'Switch models' } }, async ($, on) => {
  const seen = stubs(on, { level: 0 })
  // Chosen from the band while the setting read Watch only; the setting now reads Switch models.
  seen.store.set('decision-router:mode', { mode: 'off', setting: 'watch' })
  await start($)
  const status = await $.command.run({ command: 'router', args: 'status' })
  expect(status.text).toContain('Mode: route.')
  expect(seen.store.get('decision-router:mode')).toBeNull()
})

test('a mode chosen against the current setting stands', { options: { ...KEYS.options, mode: 'Switch models' } }, async ($, on) => {
  const seen = stubs(on, { level: 0 })
  seen.store.set('decision-router:mode', { mode: 'off', setting: 'route' })
  await start($)
  const status = await $.command.run({ command: 'router', args: 'status' })
  expect(status.text).toContain('Mode: off.')
})

test('the session model is read again each turn, so the advisor check follows a switch made in the picker', KEYS, async ($, on) => {
  const setup: Setup = { mode: 'route', level: 4, native: 'claude-opus-5-6', settings: { advisorModel: 'sonnet' } }
  const seen = stubs(on, setup)
  await start($)
  // On Opus the Sonnet advisor does not run, so nothing caps the route.
  await turn($, 't1', 'redesign the scheduler')
  expect(seen.models[0]).toBe('claude-opus-5-6')
  // Switched to Sonnet in the picker, without /model: now the advisor runs and caps routing at Sonnet.
  setup.native = 'claude-sonnet-5-6'
  await turn($, 't2', 'redesign the scheduler again')
  expect(seen.models[1]).toBe('claude-sonnet-5-6')
})
