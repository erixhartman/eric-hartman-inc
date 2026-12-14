// The Sunday coach: a small agent that reviews Eric's week and posts a check-in.
//
// It runs in GitHub Actions every Sunday. The model gets tools, not a prompt
// stuffed with data: it decides what to look up, reads past check-ins for
// continuity, and then acts by posting a check-in with next week's targets.
// The code, not the model, enforces the limits on what it can post.
//
//   node agent/coach.mjs            run for real (writes public/coach.json)
//   node agent/coach.mjs --dry-run  print the check-in without saving it
//
// Environment:
//   COACH_PROVIDER  ollama (default: a free open model running inside the
//                   GitHub Action) or anthropic (Claude, needs a paid key)
//   COACH_MODEL     model id; defaults per provider below
//   OLLAMA_HOST     where Ollama is listening (default http://127.0.0.1:11434)
//   ANTHROPIC_API_KEY  only for the anthropic provider
//   COACH_DATE      pretend today is this date (YYYY-MM-DD), for testing
//   COACH_MOCK      path to a scripted-model file, for tests (no network)

import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import http from 'node:http'
import * as M from '../src/model.ts'

const DATA_PATH = new URL('../public/data.json', import.meta.url)
const OUT_PATH = new URL('../public/coach.json', import.meta.url)
const MAX_STEPS = 4 // tool-using turns before the structured-output fallback
const KEEP_UPDATES = 30

const PROVIDER = process.env.COACH_PROVIDER || 'ollama'
const MODEL = process.env.COACH_MODEL || (PROVIDER === 'anthropic' ? 'claude-haiku-5-5' : 'qwen2.5:14b')
const DRY_RUN = process.argv.includes('--dry-run')
// A queued Sunday job can start after midnight in Toronto.
export function reviewSunday(today) {
  const sunday = M.addDays(M.weekStart(today), 6)
  return sunday === today ? sunday : M.addDays(sunday, -7)
}

const NOW = process.env.COACH_DATE || reviewSunday(M.today())

export function throughReviewDate(data, date) {
  const laterPages = new Map()
  for (const entry of data.reading ?? []) {
    if (entry.date > date) {
      laterPages.set(entry.bookId, (laterPages.get(entry.bookId) ?? 0) + entry.pages)
    }
  }
  return {
    ...data,
    runs: data.runs.filter((run) => run.date <= date),
    reading: (data.reading ?? []).filter((entry) => entry.date <= date),
    books: data.books.map((book) => ({
      ...book,
      page: Math.max(0, book.page - (laterPages.get(book.id) ?? 0)),
    })),
  }
}

// ---------- facts the tools hand to the model ----------

const round1 = (n) => Math.round(n * 10) / 10

function runningSummary(data) {
  const phases = M.trainingPhases(data.runs, NOW)
  const phase = phases.find((p) => p.active) ?? phases[phases.length - 1]
  const weeks = M.weeklyTotals(data, 4, NOW)
  const longest = data.runs.reduce((a, r) => (r.minutes > (a?.minutes ?? -1) ? r : a), null)
  const thisWeek = weeks[weeks.length - 1]
  const runs = [...data.runs].sort((a, b) => b.date.localeCompare(a.date))
  return {
    today: NOW,
    daysToRaceDay: M.daysBetween(NOW, M.RACE_DAY),
    raceDay: M.RACE_DAY,
    currentPhase: { name: phase.key.replace('p', 'Phase '), when: phase.when, plan: phase.plan, status: phase.status, progress: Math.round(phase.done * 100) + '%' },
    longestRun: longest ? { minutes: longest.minutes, km: longest.km, date: longest.date } : null,
    thisWeek: { from: thisWeek.start, runs: thisWeek.runs, km: round1(thisWeek.km) },
    lastFourWeeks: weeks.map((w) => ({ weekOf: w.start, runs: w.runs, km: round1(w.km) })),
    recentRuns: runs.slice(0, 8).map((r) => ({ date: r.date, km: r.km, minutes: r.minutes, where: r.where, ...(r.note ? { note: r.note } : {}) })),
  }
}

function readingSummary(data) {
  const s = M.readingStats(data.books, data.startDate, NOW)
  const weeks = M.weeklyTotals(data, 4, NOW)
  const thisWeek = weeks[weeks.length - 1]
  return {
    today: NOW,
    daysToOpeningDay: s.daysLeft,
    openingDay: M.OPENING_DAY,
    booksFinished: `${s.finished} of ${data.books.length}`,
    pagesRead: s.read,
    pagesTotal: s.total,
    pagesNeededPerDay: Math.ceil(s.needPerDay),
    pagesNeededPerWeek: Math.ceil(s.needPerDay * 7),
    thisWeek: { from: thisWeek.start, pages: thisWeek.pages },
    lastFourWeeks: weeks.map((w) => ({ weekOf: w.start, pages: w.pages })),
    inProgress: data.books.filter((b) => b.page > 0 && b.page < b.pages).map((b) => ({ title: b.title, page: b.page, pages: b.pages })),
    note: 'Page counts are estimates until checked against the physical editions.',
  }
}

export function weekFacts(data, previous) {
  const running = runningSummary(data)
  const reading = readingSummary(data)
  const s = M.readingStats(data.books, data.startDate, NOW)
  const neededWeek = Math.ceil(s.needPerDay * 7)
  const last = previous.find((update) => update.weekOf === M.addDays(running.thisWeek.from, -7))
  const target = last?.targets?.pages ?? neededWeek
  const actual = reading.thisWeek.pages
  // "Even pace": the same pages every day from the start date to Opening Day.
  const seasonDays = Math.max(1, M.daysBetween(data.startDate, M.OPENING_DAY))
  const expectedByNow = Math.round((s.total * Math.min(s.daysIn, seasonDays)) / seasonDays)
  const seasonGap = s.read - expectedByNow
  const weekOfPages = Math.ceil(7 * s.total / seasonDays)
  let status = 'good'
  if (seasonGap < 0) {
    status = NOW < M.OPENING_DAY && -seasonGap <= weekOfPages ? 'minor' : 'major'
  } else if (s.read < s.total && (actual === 0 || actual < target)) {
    status = 'minor'
  }
  const comparison = last?.targets ? 'weekly target' : 'weekly pace'
  const pace = seasonGap === 0 ? 'on pace' : `${Math.abs(seasonGap)} pages ${seasonGap > 0 ? 'ahead of' : 'behind'} pace`
  reading.paceCheck = {
    summary: `${actual} pages read this week against a ${comparison} of ${target}. Overall, ${s.read} of ${s.total} pages read, ${pace}.`,
    status,
    seasonSoFar: `${s.read} pages read; an even pace would be ${expectedByNow} by now, so ${Math.abs(seasonGap)} pages ${seasonGap >= 0 ? 'ahead' : 'behind'}. ${Math.round(s.actualPerDay)} a day so far against ${Math.ceil(s.needPerDay)} needed from here.`,
    thisWeek: `Read ${actual} pages against a ${comparison} of ${target}.`,
  }
  const phaseEnd = { p1: `${M.RACE_DAY.slice(0, 4)}-01-01`, p2: `${M.RACE_DAY.slice(0, 4)}-04-01`, p3: M.RACE_DAY }[running.currentPhase.name.replace('Phase ', 'p')]
  const longest = running.longestRun?.minutes ?? 0
  const phase1Gap = Math.max(0, 30 - longest)
  running.planCheck = `${running.thisWeek.runs} run${running.thisWeek.runs === 1 ? '' : 's'} this week, ${running.thisWeek.km} km. ${running.currentPhase.plan}. ${running.currentPhase.status}.` +
    (running.currentPhase.name === 'Phase 1' ? ` That's ${phase1Gap} minutes short of the 30-minute goal, with ${Math.max(0, M.daysBetween(NOW, phaseEnd))} days left in the phase.` : ` ${Math.max(0, M.daysBetween(NOW, phaseEnd))} days left in this phase.`)
  const lastTargetsVsActual = last?.targets
    ? {
        runs: { target: last.targets.runs, actual: running.thisWeek.runs },
        longestRunMinutes: { target: last.targets.longestRunMinutes, actual: Math.max(0, ...data.runs.filter((r) => r.date >= running.thisWeek.from).map((r) => r.minutes)) },
        pages: { target: last.targets.pages, actual: reading.thisWeek.pages },
      }
    : 'No targets were recorded for this week.'
  const limits = targetBounds(running, reading)
  const targetLimits = Object.fromEntries(Object.entries(limits).map(([k, [lo, hi]]) => [k, `${lo} to ${hi}`]))
  return { running, reading, lastTargetsVsActual, targetLimits, previousCheckins: previous.slice(0, 2).map((u) => ({ weekOf: u.weekOf, headline: u.headline, running: u.running, reading: u.reading, targets: u.targets })) }
}

// ---------- guardrails: what a check-in may contain ----------

const STATUSES = ['good', 'minor', 'major']
const WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 }

/** Numbers written in text, including small ones spelled out ("three runs"). */
function numbersIn(text) {
  const t = String(text ?? '').toLowerCase().replace(/(\d),(\d{3})/g, '$1$2')
  const out = (t.match(/\d+(\.\d+)?/g) ?? []).map(Number)
  for (const [w, n] of Object.entries(WORDS)) if (new RegExp(`\\b${w}\\b`).test(t)) out.push(n)
  return out
}

/** Every number that appears anywhere in the facts (values and inside strings), plus the proposed targets. */
function allowedNumbers(facts, targets) {
  const set = new Set([0, 1, 12, 21.1, 2026, 2027])
  const walk = (v) => {
    if (typeof v === 'number') { set.add(v); set.add(Math.round(v)) }
    else if (typeof v === 'string') numbersIn(v).forEach((n) => set.add(n))
    else if (v && typeof v === 'object') Object.values(v).forEach(walk)
  }
  walk(facts)
  walk(targets)
  return set
}
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))
const trimTo = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t
}

/** The safe range for each target, given the facts. */
function targetBounds(run, read) {
  const longest = run.longestRun?.minutes ?? 0
  return {
    runs: [1, 6],
    // Never ask for a long run more than a quarter longer (or 5 minutes longer) than the longest so far.
    longestRunMinutes: [10, Math.max(15, Math.round(Math.max(longest * 1.25, longest + 5)))],
    // Reading: at least most of the needed pace, at most double it.
    pages: [Math.ceil(read.pagesNeededPerWeek * 0.8), Math.ceil(read.pagesNeededPerWeek * 2)],
  }
}

/** Validate and bound a proposed check-in. Returns the saved shape plus notes on anything adjusted. */
export function sanitizeCheckin(input, data, facts, { strict = false } = {}) {
  const adjusted = []
  const errors = []
  const run = runningSummary(data)
  const read = readingSummary(data)

  for (const key of ['running', 'reading']) {
    if (!STATUSES.includes(input?.[key]?.status)) errors.push(`${key}.status must be one of ${STATUSES.join(', ')}`)
    if (!input?.[key]?.note) errors.push(`${key}.note is required`)
  }
  if (!input?.headline) errors.push('headline is required')
  else if (String(input.headline).trim().length < 20) errors.push('headline must be a full sentence about the week, at least 20 characters')
  if (!input?.message || String(input.message).trim().length < 20) errors.push('message must be a short note to Eric about next week')
  for (const key of ['running', 'reading']) {
    if (input?.[key]?.note && !/\d/.test(input[key].note)) errors.push(`${key}.note must cite at least one number from get_week`)
  }
  // Every number it writes has to come from the facts, or be one of the targets it's setting.
  const allowed = allowedNumbers(facts ?? {}, input?.targets ?? {})
  for (const [field, text] of [['headline', input?.headline], ['running.note', input?.running?.note], ['reading.note', input?.reading?.note], ['message', input?.message]]) {
    const bad = numbersIn(text).filter((n) => !allowed.has(n))
    if (bad.length) errors.push(`${field} mentions ${bad.join(', ')}, which isn't in get_week or your targets. Use only real numbers.`)
  }
  if (errors.length) return { errors }

  const t = input.targets ?? {}
  const bounds = targetBounds(run, read)
  if (strict) {
    const out = Object.entries(bounds).filter(([k, [lo, hi]]) => !(Number(t[k]) >= lo && Number(t[k]) <= hi))
    if (out.length) return { errors: out.map(([k, [lo, hi]]) => `targets.${k} must be between ${lo} and ${hi} (see targetLimits); make the message match`) }
  }
  const targets = {}
  for (const [k, [lo, hi]] of Object.entries(bounds)) {
    const want = Math.round(Number(t[k]))
    const got = Number.isFinite(want) ? clamp(want, lo, hi) : lo
    if (got !== want) adjusted.push(`${k}: asked for ${Number.isFinite(want) ? want : 'nothing'}, set to ${got} (allowed ${lo} to ${hi})`)
    targets[k] = got
  }

  return {
    checkin: {
      headline: trimTo(input.headline, 90),
      running: { status: input.running.status, note: trimTo(input.running.note, 260) },
      reading: { status: facts.reading.paceCheck.status, note: facts.reading.paceCheck.summary },
      message: trimTo(input.message ?? '', 600),
      targets,
      adjusted,
    },
  }
}

// ---------- tools ----------

const TOOLS = [
  {
    name: 'get_week',
    description: "Everything for this week's review: Eric's running (plan phase, longest run, this week and the last four weeks), his reading (pages needed and read, books in progress), and your last two check-ins with the targets you set.",
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'post_checkin',
    description: "Publish this week's check-in on the public tracker and set next week's targets. Call exactly once, last. Targets outside safe limits are adjusted, and the result says so.",
    parameters: {
      type: 'object',
      properties: {
        headline: { type: 'string', description: 'One line, at most 90 characters, summing up the week.' },
        running: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: STATUSES, description: 'good: on plan. minor: a little behind, recoverable this week. major: clearly behind plan.' },
            note: { type: 'string', description: 'One or two short sentences with the key numbers.' },
          },
          required: ['status', 'note'],
          additionalProperties: false,
        },
        reading: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: STATUSES },
            note: { type: 'string', description: 'One or two short sentences with the key numbers.' },
          },
          required: ['status', 'note'],
          additionalProperties: false,
        },
        message: { type: 'string', description: 'A short note to Eric about the coming week, at most three sentences.' },
        targets: {
          type: 'object',
          properties: {
            runs: { type: 'integer', description: 'Runs to aim for next week.' },
            longestRunMinutes: { type: 'integer', description: 'Length of the longest run to aim for next week, in minutes.' },
            pages: { type: 'integer', description: 'Pages to aim for next week.' },
          },
          required: ['runs', 'longestRunMinutes', 'pages'],
          additionalProperties: false,
        },
      },
      required: ['headline', 'running', 'reading', 'message', 'targets'],
      additionalProperties: false,
    },
  },
]

const SYSTEM = `You are the Sunday coach for Eric Hartman Inc., a public, tongue-in-cheek tracker of Eric's two personal goals for the year: run the Toronto Half Marathon on May 2, 2027, and read 12 borrowed books by Blue Jays Opening Day, March 25, 2027.

Every Sunday you review the week and post a check-in on the tracker. Anyone can read it, Eric included.

How to work:
1. You've already called get_week; its result is above.
2. Compare the week with the plan (running.planCheck), the reading pace (reading.paceCheck) and last week's targets (lastTargetsVsActual).
   Use reading.paceCheck.status and explain the season pace in the reading note. Mention this week too.
3. Call post_checkin exactly once with a status for each goal and next week's targets, inside targetLimits.

Rules:
- Use only numbers that came from get_week. Never invent runs, pages, books, dates or paces. Each note must cite at least one of those numbers.
- Base running targets on the current phase of the plan. Build gradually; don't jump far past what he has already done.
- Base reading targets on the pages needed per week, nudging up if he's behind.
- No medical or injury advice. If a run note mentions pain or injury, say to take it easy and check with a professional, and don't raise targets.
- The headline is one plain sentence about how the week went, not a list of stats.
- The message must match the targets you set.
- Write like a direct, upbeat coach, in plain Canadian English. Short sentences, contractions, no emoji, no em dashes, no hype. Don't open by negating something ("this isn't X, it's Y").`

// ---------- providers ----------

async function postJSON(url, headers, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  const text = await res.text()
  const where = `${url} (status ${res.status}${res.redirected ? `, redirected to ${res.url}` : ''}, ${res.headers.get('content-type') || 'no content type'})`
  if (!res.ok) throw new Error(`${where}: ${text.slice(0, 400)}`)
  try { return JSON.parse(text) } catch { throw new Error(`${where} did not return JSON: ${text.slice(0, 200)}`) }
}

/** POST to a local server with no timeout: a model on a CPU can take minutes to answer. */
function postLocalJSON(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const payload = JSON.stringify(body)
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { text += c })
      res.on('end', () => {
        if (res.statusCode >= 400) return reject(new Error(`${url} answered ${res.statusCode}: ${text.slice(0, 400)}`))
        try { resolve(JSON.parse(text)) } catch { reject(new Error(`${url} did not return JSON: ${text.slice(0, 200)}`)) }
      })
    })
    req.setTimeout(0)
    req.on('error', reject)
    req.end(payload)
  })
}

/** Each provider takes the running transcript and returns { text, calls: [{id, name, args}] }. */
export const providers = {
  // Ollama: an open model running on the same machine. Free, no key, no account.
  ollama: {
    async step(transcript) {
      const messages = ollamaMessages(transcript)
      const started = Date.now()
      const json = await postLocalJSON(`${process.env.OLLAMA_HOST || 'http://127.0.0.1:11434'}/api/chat`, {
        model: MODEL,
        messages,
        tools: TOOLS.map((t) => ({ type: 'function', function: t })),
        stream: false,
        think: false,
        options: { temperature: 0.2, num_ctx: 8192, num_predict: 450 },
      })
      return ollamaResult(json, started)
    },
    // Fallback: constrain the reply to the check-in's JSON schema, so a small model can't wander off.
    async final(transcript) {
      const messages = ollamaMessages(transcript)
      messages.push({ role: 'user', content: "Now write this week's check-in. Reply with only the JSON for post_checkin." })
      const started = Date.now()
      const json = await postLocalJSON(`${process.env.OLLAMA_HOST || 'http://127.0.0.1:11434'}/api/chat`, {
        model: MODEL,
        messages,
        format: TOOLS.find((t) => t.name === 'post_checkin').parameters,
        stream: false,
        think: false,
        options: { temperature: 0.2, num_ctx: 8192, num_predict: 600 },
      })
      const { text } = ollamaResult(json, started)
      return safeParse(text)
    },
  },

  // Claude, through the Anthropic Messages API (paid).
  anthropic: {
    async step(transcript) {
      const key = process.env.ANTHROPIC_API_KEY
      if (!key) throw new Error('ANTHROPIC_API_KEY is not set.')
      const messages = []
      for (const t of transcript) {
        if (t.role === 'user') messages.push({ role: 'user', content: t.text })
        if (t.role === 'assistant') messages.push({ role: 'assistant', content: [...(t.text ? [{ type: 'text', text: t.text }] : []), ...t.calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.args }))] })
        if (t.role === 'tool') {
          const block = { type: 'tool_result', tool_use_id: t.id, content: JSON.stringify(t.result) }
          const last = messages[messages.length - 1]
          if (last?.role === 'user' && Array.isArray(last.content)) last.content.push(block)
          else messages.push({ role: 'user', content: [block] })
        }
      }
      const json = await postJSON('https://api.anthropic.com/v1/messages', { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, {
        model: MODEL,
        max_tokens: 1500,
        system: SYSTEM,
        messages,
        tools: TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
      })
      return {
        text: (json.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n'),
        calls: (json.content ?? []).filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} })),
      }
    },
  },
}

// ---------- the loop ----------

export async function runCoach({ data, previous, provider, log = console.log }) {
  const transcript = [{ role: 'user', text: `Today is ${NOW}. Do this week's check-in.` }]
  let posted = null
  // The first turn is always the lookup, like forcing tool_choice on a hosted API:
  // small models otherwise tend to write before they've read anything.
  transcript.push({ role: 'assistant', text: '', calls: [{ id: 'first_get_week', name: 'get_week', args: {} }] })
  const facts = weekFacts(data, previous)
  transcript.push({ role: 'tool', id: 'first_get_week', name: 'get_week', result: facts })
  log('step 0: get_week (always first)')

  for (let step = 1; step <= MAX_STEPS && !posted; step++) {
    const { text, calls } = await provider.step(transcript)
    transcript.push({ role: 'assistant', text, calls })
    if (!calls.length) {
      transcript.push({ role: 'user', text: 'Please finish by calling post_checkin.' })
      log(`step ${step}: no tool call, nudging`)
      continue
    }
    for (const call of calls) {
      let result
      if (call.name === 'get_week') result = facts
      else if (call.name === 'post_checkin') {
        if (posted) result = { error: 'Already posted this week.' }
        else {
          const { checkin, errors } = sanitizeCheckin(call.args, data, facts, { strict: true })
          if (errors) result = { error: 'Not posted. Fix and call again.', problems: errors }
          else { posted = checkin; result = { posted: true, targets: checkin.targets, adjusted: checkin.adjusted } }
        }
      } else result = { error: `No tool called ${call.name}.` }
      log(`step ${step}: ${call.name}${result?.error ? ' -> ' + result.error + (result.problems ? ' ' + result.problems.join('; ') : '') : ''}`)
      transcript.push({ role: 'tool', id: call.id, name: call.name, result })
    }
  }
  // A provider that supports structured output gets two constrained tries to finish.
  for (let attempt = 1; !posted && provider.final && attempt <= 2; attempt++) {
    const args = await provider.final(transcript)
    const { checkin, errors } = sanitizeCheckin(args, data, facts)
    log(`fallback ${attempt}: post_checkin${errors ? ' -> ' + errors.join('; ') : ''}`)
    if (checkin) posted = checkin
    else transcript.push({ role: 'user', text: `That check-in was missing things: ${errors.join('; ')}. Try again.` })
  }
  if (!posted) throw new Error(`The coach didn't post a check-in.`)
  return posted
}

function ollamaMessages(transcript) {
  const messages = [{ role: 'system', content: SYSTEM }]
  for (const t of transcript) {
    if (t.role === 'user') messages.push({ role: 'user', content: t.text })
    // Keep any thinking-aloud short so it doesn't crowd the context on later turns.
    if (t.role === 'assistant') messages.push({ role: 'assistant', content: (t.text || '').slice(0, 300), ...(t.calls.length ? { tool_calls: t.calls.map((c) => ({ function: { name: c.name, arguments: c.args } })) } : {}) })
    if (t.role === 'tool') messages.push({ role: 'tool', tool_name: t.name, content: JSON.stringify(t.result) })
  }
  return messages
}

function ollamaResult(json, started) {
  const msg = json.message ?? {}
  const text = String(msg.content ?? '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim()
  console.log(`  model: ${((Date.now() - started) / 1000).toFixed(0)}s, ${json.prompt_eval_count ?? '?'} tokens in, ${json.eval_count ?? '?'} out, ${msg.tool_calls?.length ?? 0} tool calls${text ? `, said: ${text.slice(0, 120)}` : ''}`)
  return {
    text,
    calls: (msg.tool_calls ?? []).map((c, i) => ({
      id: `call_${Date.now()}_${i}`,
      name: c.function?.name,
      args: typeof c.function?.arguments === 'string' ? safeParse(c.function.arguments) : (c.function?.arguments ?? {}),
    })),
  }
}

function safeParse(s) {
  try { return JSON.parse(s || '{}') } catch { return { __unparseable: String(s) } }
}

async function main() {
  const data = throughReviewDate(JSON.parse(await readFile(DATA_PATH, 'utf8')), NOW)
  let store = { updates: [] }
  try { store = JSON.parse(await readFile(OUT_PATH, 'utf8')) } catch { /* first run */ }
  const weekOf = M.weekStart(NOW)
  const previous = store.updates.filter((u) => u.weekOf < weekOf)

  let provider = providers[PROVIDER]
  if (process.env.COACH_MOCK) provider = (await import(pathToFileURL(process.env.COACH_MOCK).href)).default
  if (!provider) throw new Error(`Unknown COACH_PROVIDER "${PROVIDER}". Use ollama or anthropic.`)

  console.log(`Sunday coach: ${NOW}, ${PROVIDER} ${MODEL}${DRY_RUN ? ' (dry run)' : ''}`)
  const checkin = await runCoach({ data, previous, provider })
  const update = { weekOf, date: NOW, createdAt: new Date().toISOString(), model: process.env.COACH_MOCK ? 'mock' : MODEL, ...checkin }

  console.log(JSON.stringify(update, null, 2))
  if (DRY_RUN) return
  // Re-running in the same week replaces that week's check-in.
  store.updates = [...store.updates.filter((u) => u.weekOf > weekOf), update, ...previous].slice(0, KEEP_UPDATES)
  await writeFile(OUT_PATH, JSON.stringify(store, null, 2) + '\n')
  console.log('Saved public/coach.json')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(err.message); process.exit(1) })
}
