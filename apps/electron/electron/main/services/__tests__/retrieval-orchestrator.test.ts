/**
 * Retrieval Orchestrator tests — intent routing, temporal grounding, and the
 * structured actionables/digests context builders (real sql.js database).
 *
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest'
import initSqlJs from 'sql.js'

const deps = vi.hoisted(() => ({
  // eligibility knobs: ids in these sets are DROPPED by the mocked boundary
  excludedSources: new Set<string>(),
  excludedCaptures: new Set<string>(),
  excludedRecordings: new Set<string>(),
}))

let dbInstance: import('sql.js').Database | null = null

vi.mock('../database', () => ({
  getDatabase: () => dbInstance,
  queryAll: (sql: string, params: unknown[] = []) => {
    if (!dbInstance) return []
    const result = dbInstance.exec(sql, params as import('sql.js').BindParams)
    if (result.length === 0) return []
    return result[0].values.map((values) => {
      const row: Record<string, unknown> = {}
      result[0].columns.forEach((col, i) => {
        row[col] = values[i]
      })
      return row
    })
  },
}))

vi.mock('../actionable-eligibility', () => ({
  filterEligibleActionableRows: (rows: Array<{ source_knowledge_id?: string | null }>, getSrc: (r: never) => string | null | undefined) =>
    rows.filter((r) => {
      const src = getSrc(r as never)
      return !src || !deps.excludedSources.has(src)
    }),
}))

vi.mock('../recording-eligibility', () => ({
  filterEligibleRecordingIds: (ids: Iterable<string>) => ({
    eligible: new Set([...ids].filter((i) => !deps.excludedRecordings.has(i))),
    failClosed: false,
  }),
  filterEligibleCaptureIds: (ids: Iterable<string>) => ({
    eligible: new Set([...ids].filter((i) => !deps.excludedCaptures.has(i))),
    failClosed: false,
  }),
}))

import {
  buildActionablesContext,
  buildDigestsContext,
  dateGroundingPart,
  detectIntent,
  inRange,
  resolveTemporalRange,
} from '../retrieval-orchestrator'

/**
 * `hours:minutes` on `date` in this machine's zone, stored the way the app
 * stores timestamps (ISO UTC). Ranges are local calendar days, so a fixture
 * near a range edge has to be local too: in Japan anything before 09:00 carries
 * the previous day's UTC date, and a UTC literal would hide exactly that.
 */
const localTime = (date: string, hours: number, minutes = 0): string => {
  const [year, month, day] = date.split('-').map(Number)
  return new Date(year, month - 1, day, hours, minutes).toISOString()
}

/** Run the rest of the current test in `zone`, restoring the zone in effect before. */
function pinZone(zone: string): void {
  const originalTz = process.env.TZ
  // The zone in effect now — the system zone when TZ is unset.
  const originalZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  process.env.TZ = zone
  onTestFinished(() => {
    // Assign before deleting: Node on Windows only switches zones when TZ is
    // assigned, so a bare delete would leave later tests in `zone`.
    process.env.TZ = originalTz ?? originalZone
    if (originalTz === undefined) delete process.env.TZ
  })
}

// ── Intent ──────────────────────────────────────────────────────────────────

describe('detectIntent', () => {
  it('routes action/commitment questions (EN + ES)', () => {
    expect(detectIntent('What actions do I have for this week?')).toBe('actions')
    expect(detectIntent('what commitments did I take last month?')).toBe('actions')
    expect(detectIntent('my pending tasks and follow-ups')).toBe('actions')
    expect(detectIntent('¿qué acciones tengo esta semana?')).toBe('actions')
    expect(detectIntent('compromisos del mes pasado')).toBe('actions')
    expect(detectIntent('next steps from the Apollo meeting')).toBe('actions')
  })

  it('routes report requests (incl. top-N and most-discussed)', () => {
    expect(detectIntent('Prepare a complete report on the most discussed topic')).toBe('report')
    expect(detectIntent('prepare a report of the top 5 needs for my team')).toBe('report')
    expect(detectIntent('prepara un informe del tema más discutido')).toBe('report')
  })

  it('routes topic/overview questions', () => {
    expect(detectIntent('what were the main topics discussed last week?')).toBe('topics')
    expect(detectIntent('give me an overview of recent discussions')).toBe('topics')
    expect(detectIntent('¿qué temas se trataron?')).toBe('topics')
  })

  it('leaves everything else general', () => {
    expect(detectIntent('who is Jane Doe?')).toBe('general')
    expect(detectIntent('what did we decide about the gateway architecture?')).toBe('general')
  })
})

// ── Temporal grounding ──────────────────────────────────────────────────────

describe('resolveTemporalRange', () => {
  // Monday 2026-07-20 (a Monday)
  const now = new Date(2026, 6, 20, 12, 0, 0)

  it('this week → Monday..Sunday of the current week', () => {
    const r = resolveTemporalRange('what actions do I have for this week?', now)!
    expect(r.start).toBe('2026-07-20')
    expect(r.end).toBe('2026-07-26')
    expect(r.label).toContain('this week')
  })

  it('this week works on Sundays too (Monday-start weeks)', () => {
    const sunday = new Date(2026, 6, 26, 9, 0, 0)
    const r = resolveTemporalRange('this week', sunday)!
    expect(r.start).toBe('2026-07-20')
    expect(r.end).toBe('2026-07-26')
  })

  it('last week → previous Monday..Sunday', () => {
    const r = resolveTemporalRange('main topics discussed last week', now)!
    expect(r.start).toBe('2026-07-13')
    expect(r.end).toBe('2026-07-19')
  })

  it('last month → full previous calendar month', () => {
    const r = resolveTemporalRange('commitments I took last month', now)!
    expect(r.start).toBe('2026-06-01')
    expect(r.end).toBe('2026-06-30')
  })

  it('Spanish variants resolve identically', () => {
    expect(resolveTemporalRange('acciones de esta semana', now)!.start).toBe('2026-07-20')
    expect(resolveTemporalRange('la semana pasada', now)!.start).toBe('2026-07-13')
    expect(resolveTemporalRange('el mes pasado', now)!.start).toBe('2026-06-01')
    expect(resolveTemporalRange('hoy', now)!.start).toBe('2026-07-20')
    expect(resolveTemporalRange('ayer', now)!.start).toBe('2026-07-19')
  })

  it('today / yesterday', () => {
    expect(resolveTemporalRange('what happened today?', now)).toMatchObject({ start: '2026-07-20', end: '2026-07-20' })
    expect(resolveTemporalRange('yesterday', now)).toMatchObject({ start: '2026-07-19', end: '2026-07-19' })
  })

  it('resolves against the local calendar day, even early in the morning', () => {
    // 00:30 local is still the previous UTC date anywhere east of Greenwich (in
    // Japan until 09:00), so reading the date in UTC answered "today" with
    // yesterday for every question asked on a Japanese morning. Noon, as used
    // above, hides that.
    pinZone('Asia/Tokyo')
    const earlyMorning = new Date(2026, 6, 20, 0, 30, 0)
    expect(resolveTemporalRange('today', earlyMorning)).toMatchObject({ start: '2026-07-20', end: '2026-07-20' })
    expect(resolveTemporalRange('yesterday', earlyMorning)).toMatchObject({ start: '2026-07-19', end: '2026-07-19' })
    expect(resolveTemporalRange('this week', earlyMorning)).toMatchObject({ start: '2026-07-20', end: '2026-07-26' })
  })

  it('steps back one calendar day after the spring daylight saving transition', () => {
    pinZone('America/New_York')
    const monday = new Date(2026, 2, 9, 0, 30)
    expect(monday.getTimezoneOffset()).toBe(240)
    expect(resolveTemporalRange('yesterday', monday)).toMatchObject({ start: '2026-03-08', end: '2026-03-08' })
  })

  it('returns null without a temporal anchor', () => {
    expect(resolveTemporalRange('who is the project lead?', now)).toBeNull()
  })
})

describe('inRange / dateGroundingPart', () => {
  const range = { start: '2026-07-13', end: '2026-07-19', label: 'last week' }

  it('matches full ISO datetimes by day, inclusive bounds', () => {
    expect(inRange(localTime('2026-07-13', 12), range)).toBe(true)
    expect(inRange('2026-07-19', range)).toBe(true)
    expect(inRange('2026-07-20', range)).toBe(false)
    expect(inRange('2026-07-12', range)).toBe(false)
    expect(inRange(undefined, range)).toBe(false)
    expect(inRange('2026-07-15', null)).toBe(false)
  })

  it('matches a stored timestamp by the local day it falls on', () => {
    // Stored timestamps are ISO UTC; the range is local days. Read by its first
    // ten characters, 08:30 on the range's first day fell out of it in Japan
    // (the UTC date is still the day before) and 08:30 on the day after fell in.
    pinZone('Asia/Tokyo')
    expect(inRange(localTime('2026-07-13', 8, 30), range)).toBe(true)
    expect(inRange('2026-07-12T10:00:00-06:00', range)).toBe(true)
    expect(inRange(localTime('2026-07-19', 23, 30), range)).toBe(true)
    expect(inRange(localTime('2026-07-12', 23, 30), range)).toBe(false)
    expect(inRange(localTime('2026-07-20', 8, 30), range)).toBe(false)
  })

  it("reads SQLite's zone-less timestamps as UTC, as the SQL filters do", () => {
    // CURRENT_TIMESTAMP writes 'YYYY-MM-DD HH:MM:SS' in UTC, and SuperWhisper
    // imports keep its UTC time without the Z. Date would read both as local
    // time.
    pinZone('Asia/Tokyo')
    const firstMorning = localTime('2026-07-13', 8, 30).slice(0, 19)
    const dayAfter = localTime('2026-07-20', 8, 30).slice(0, 19)
    expect(inRange(firstMorning, range)).toBe(true)
    expect(inRange(firstMorning.replace('T', ' '), range)).toBe(true)
    expect(inRange(dayAfter, range)).toBe(false)
    expect(inRange(dayAfter.replace('T', ' '), range)).toBe(false)
  })

  it('keeps a bare date as the day it names, west of Greenwich too', () => {
    // A date without a time is not an instant: read as UTC midnight it would be
    // the evening before in New York.
    pinZone('America/New_York')
    expect(inRange('2026-07-13', range)).toBe(true)
    expect(inRange('2026-07-20', range)).toBe(false)
  })

  it('date grounding names the weekday and the resolved range', () => {
    const part = dateGroundingPart(new Date(2026, 6, 20), range)
    expect(part).toContain('Monday, July 20, 2026')
    expect(part).toContain('last week')
    expect(part).toContain('2026-07-13')
  })

  it('date grounding works with no range', () => {
    expect(dateGroundingPart(new Date(2026, 6, 20), null)).toContain('Today is Monday, July 20, 2026')
  })
})

// ── Structured context builders (real sql.js) ───────────────────────────────

describe('structured context builders', () => {
  it('retains rejected actionable and digest identities even when no content survives', () => {
    deps.excludedSources = new Set(['kc-1', 'kc-2', 'kc-x'])
    deps.excludedCaptures = new Set(['kc-1', 'kc-2', 'kc-x'])
    const actions = buildActionablesContext(null)
    const digests = buildDigestsContext({ start: '2026-07-01', end: '2026-07-31', label: 'July' })
    expect(actions.parts).toEqual([])
    expect(actions.candidates).toHaveLength(4)
    expect(actions.candidates?.every(c => !c.kept && c.drop_reason === 'eligibility')).toBe(true)
    expect(digests.parts).toEqual([])
    expect(digests.candidates).toHaveLength(3)
  })
  it('distinguishes structured budget drops from eligibility drops', () => {
    const actions = buildActionablesContext(null, 1)
    expect(actions.candidates?.filter(c => !c.kept).every(c => c.drop_reason === 'budget')).toBe(true)
    const digests = buildDigestsContext({ start: '2026-07-01', end: '2026-07-31', label: 'July' }, 1)
    expect(digests.candidates?.filter(c => !c.kept).every(c => c.drop_reason === 'budget')).toBe(true)
  })
  beforeEach(async () => {
    deps.excludedSources = new Set()
    deps.excludedCaptures = new Set()
    deps.excludedRecordings = new Set()
    const SQL = await initSqlJs()
    dbInstance = new SQL.Database()
    dbInstance.run(`
      CREATE TABLE actionables (id TEXT, type TEXT, title TEXT, description TEXT, status TEXT, created_at TEXT, source_knowledge_id TEXT);
      CREATE TABLE knowledge_captures (id TEXT, title TEXT, summary TEXT, captured_at TEXT, deleted_at TEXT, meeting_id TEXT, source_recording_id TEXT);
      CREATE TABLE recordings (id TEXT, date_recorded TEXT);
      CREATE TABLE meetings (id TEXT, subject TEXT);

      INSERT INTO recordings VALUES ('rec-1', '2026-07-15'), ('rec-2', '2026-07-08'), ('rec-x', '2026-07-16');
      INSERT INTO meetings VALUES ('m-1', 'Gateway Architecture');
      INSERT INTO knowledge_captures VALUES
        ('kc-1', 'Gateway cost review', 'Reviewed gateway costs and scaling plan.', '2026-07-15', NULL, 'm-1', 'rec-1'),
        ('kc-2', 'Old infra sync', 'Legacy topic.', '2026-07-08', NULL, NULL, 'rec-2'),
        ('kc-x', 'Excluded capture', 'Should never surface.', '2026-07-16', NULL, NULL, 'rec-x');
      INSERT INTO actionables VALUES
        ('a-1', 'action_items', 'Update resource plan', 'Bring updated plans by 3pm', 'pending', '2026-07-15T10:00:00Z', 'kc-1'),
        ('a-2', 'follow_up_work', 'QA AI testing setup', 'Have AI build QA tests', 'pending', '2026-07-14T09:00:00Z', 'kc-1'),
        ('a-3', 'action_items', 'Done item', 'Already shared', 'generated', '2026-07-14T09:00:00Z', 'kc-1'),
        ('a-4', 'decision_log', 'Not an action type', 'Decided X', 'pending', '2026-07-15T09:00:00Z', 'kc-1'),
        ('a-5', 'action_items', 'Old action', 'From last week', 'pending', '2026-07-08T09:00:00Z', 'kc-2'),
        ('a-6', 'action_items', 'Excluded source action', 'Never surfaces', 'pending', '2026-07-16T09:00:00Z', 'kc-x');
    `)
  })

  afterEach(() => {
    dbInstance?.close()
    dbInstance = null
  })

  it('actionables: pending action types only, newest first, with meeting attribution', () => {
    const out = buildActionablesContext(null, 15)
    expect(out.rowCount).toBe(4) // a-1, a-2, a-5, a-6 (a-3 shared, a-4 wrong type)
    const text = out.parts.join('\n')
    expect(text).toContain('STRUCTURED ACTION ITEMS')
    expect(text).toContain('Update resource plan')
    expect(text).toContain('QA AI testing setup')
    expect(text).toContain('from "Gateway cost review"')
    expect(text).not.toContain('Done item')
    expect(text).not.toContain('Not an action type')
    expect(out.recordingIds.has('rec-1')).toBe(true)
    expect(out.captureIds.has('kc-1')).toBe(true)
  })

  it('actionables: current range lists ALL open items unscoped (pending = still open)', () => {
    // "actions this week" on the week's first day: nothing was EXTRACTED this
    // week, but older pending items are still open and must surface.
    const thisWeek = { start: '2026-07-20', end: '2026-07-26', label: 'this week' }
    const out = buildActionablesContext(thisWeek, 15, false)
    const text = out.parts.join('\n')
    expect(text).toContain('Old action') // pending from 2026-07-08 — still open
    expect(text).toContain('Update resource plan')
    expect(text).toContain('all currently OPEN')
  })

  it('actionables: range-scoped by extraction date', () => {
    const thisWeek = { start: '2026-07-13', end: '2026-07-19', label: 'this week' }
    const out = buildActionablesContext(thisWeek, 15)
    const text = out.parts.join('\n')
    expect(text).toContain('Update resource plan')
    expect(text).not.toContain('Old action')
    expect(text).toContain('this week')
  })

  it('actionables: range-scoped by the local day each item was extracted', () => {
    // SQLite's CURRENT_TIMESTAMP and imported timestamps can lack a UTC marker.
    // Keep the first day's early item and exclude the one just after the range.
    dbInstance!.run(
      `INSERT INTO actionables VALUES
        ('a-first', 'action_items', 'First-morning item', NULL, 'pending', ?, 'kc-1'),
        ('a-after', 'action_items', 'Day-after item', NULL, 'pending', ?, 'kc-1')`,
      [
        localTime('2026-07-13', 0, 30).slice(0, 19).replace('T', ' '),
        localTime('2026-07-20', 0, 30).slice(0, 19),
      ]
    )
    const lastWeek = { start: '2026-07-13', end: '2026-07-19', label: 'last week' }
    const text = buildActionablesContext(lastWeek, 15).parts.join('\n')
    expect(text).toContain('First-morning item')
    expect(text).not.toContain('Day-after item')
  })

  it('actionables: name the source recording by its local date', () => {
    dbInstance!.run(`UPDATE recordings SET date_recorded = ? WHERE id = 'rec-1'`, [localTime('2026-07-15', 8, 0)])
    const text = buildActionablesContext(null, 15).parts.join('\n')
    expect(text).toContain('(from "Gateway cost review", 2026-07-15)')
  })

  it('actionables: a recording date that does not parse is shown as stored', () => {
    dbInstance!.run(`UPDATE recordings SET date_recorded = 'unknown' WHERE id = 'rec-1'`)
    const text = buildActionablesContext(null, 15).parts.join('\n')
    expect(text).toContain('(from "Gateway cost review", unknown)')
  })

  it('actionables: eligibility gate drops excluded sources', () => {
    deps.excludedSources = new Set(['kc-1'])
    const out = buildActionablesContext(null, 15)
    const text = out.parts.join('\n')
    expect(text).not.toContain('Update resource plan')
    expect(text).not.toContain('QA AI testing setup')
    expect(out.rowCount).toBe(2) // a-5 (kc-2) + a-6 (kc-x) survive; kc-1 rows dropped
  })

  it('actionables: empty when nothing pending', () => {
    dbInstance!.run("UPDATE actionables SET status = 'generated'")
    const out = buildActionablesContext(null, 15)
    expect(out.rowCount).toBe(0)
    expect(out.parts).toEqual([])
  })

  it('digests: titled, non-deleted captures in range, dated, with summary', () => {
    const range = { start: '2026-07-13', end: '2026-07-19', label: 'this week' }
    const out = buildDigestsContext(range, 12)
    const text = out.parts.join('\n')
    expect(text).toContain('MEETING DIGESTS')
    expect(text).toContain('2026-07-15: Gateway cost review')
    expect(text).toContain('Reviewed gateway costs')
    expect(text).toContain('[meeting: Gateway Architecture]')
    expect(text).not.toContain('Old infra sync') // outside range
    expect(out.recordingIds.has('rec-1')).toBe(true)
  })

  it('digests: in range by the local day recorded, and dated with it', () => {
    // date_recorded and captured_at are ISO UTC too. In Japan a meeting at
    // 08:30 on the range's first day fell out of the range, and one at 08:30 the
    // day after fell in, dated the day before.
    dbInstance!.run(`INSERT INTO recordings VALUES ('rec-first', ?), ('rec-after', ?)`, [
      localTime('2026-07-13', 8, 30),
      localTime('2026-07-20', 8, 30),
    ])
    dbInstance!.run(
      `INSERT INTO knowledge_captures VALUES
        ('kc-first', 'First-morning sync', 'Opened the week.', ?, NULL, NULL, 'rec-first'),
        ('kc-after', 'Day-after sync', 'After the week.', ?, NULL, NULL, 'rec-after'),
        ('kc-note', 'Early note', 'Captured without a recording.', ?, NULL, NULL, NULL)`,
      [localTime('2026-07-13', 8, 30), localTime('2026-07-20', 8, 30), localTime('2026-07-13', 7, 0)]
    )
    const lastWeek = { start: '2026-07-13', end: '2026-07-19', label: 'last week' }
    const text = buildDigestsContext(lastWeek, 12).parts.join('\n')
    expect(text).toContain('2026-07-13: First-morning sync')
    expect(text).toContain('2026-07-13: Early note')
    expect(text).not.toContain('Day-after sync')
  })

  it('builders take a bare date as the day it names, west of Greenwich too', () => {
    // The fixtures above store bare dates. SQLite's 'localtime' reads
    // '2026-07-15' as UTC midnight, the evening of the 14th in New York, which
    // would drop the 15th's capture and action item from a range for the 15th.
    pinZone('America/New_York')
    dbInstance!.run(`UPDATE actionables SET created_at = '2026-07-15' WHERE id = 'a-1'`)
    const the15th = { start: '2026-07-15', end: '2026-07-15', label: 'that day' }
    expect(buildDigestsContext(the15th, 12).parts.join('\n')).toContain('2026-07-15: Gateway cost review')
    const actions = buildActionablesContext(the15th, 15).parts.join('\n')
    expect(actions).toContain('Update resource plan')
    expect(actions).toContain('(from "Gateway cost review", 2026-07-15)')
  })

  it('digests: capture-level and recording-level exclusion both apply', () => {
    deps.excludedCaptures = new Set(['kc-x'])
    deps.excludedRecordings = new Set()
    const range = { start: '2026-07-13', end: '2026-07-19', label: 'this week' }
    let out = buildDigestsContext(range, 12)
    expect(out.parts.join('\n')).not.toContain('Excluded capture')

    deps.excludedCaptures = new Set()
    deps.excludedRecordings = new Set(['rec-1'])
    out = buildDigestsContext(range, 12)
    expect(out.parts.join('\n')).not.toContain('Gateway cost review')
  })
})
