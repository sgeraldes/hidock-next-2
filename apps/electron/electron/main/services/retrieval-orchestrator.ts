/**
 * Retrieval Orchestrator — query-aware context routing for the RAG assistant.
 *
 * Pure vector top-k cannot answer the questions users actually ask of a
 * meeting-intelligence library ("what actions do I have this week?", "main
 * topics last week", "commitments from last month + status", "report on the
 * most discussed topic"). Those need STRUCTURED, TEMPORAL retrieval:
 *
 *  - INTENT: action/commitment questions route to the distilled `actionables`
 *    table (Cerebras KB lesson: normalized/structured content beats raw
 *    transcript chunks); topic/report questions route to per-meeting digests
 *    (`knowledge_captures` titles + summaries); everything else stays
 *    vector-only. Detection is DETERMINISTIC (no extra LLM call, EN+ES).
 *
 *  - TEMPORAL GROUNDING: relative dates ("this week", "last month", "esta
 *    semana", "el mes pasado") resolve to concrete ranges against TODAY, the
 *    resolved range is injected into the prompt, and chunks inside the range
 *    get a score boost (age-decay in reverse).
 *
 * Every structured row flows through the SAME shared eligibility boundary as
 * the UI (filterEligibleActionableRows / capture+recording allowlists), so an
 * excluded recording's action items never reach the prompt.
 *
 * The module is DB-injected for unit tests; rag.ts wires the real helpers.
 */

import { contentHash, type TraceCandidate } from './retrieval-traces'
import { getDatabase, queryAll } from './database'
import { filterEligibleActionableRows } from './actionable-eligibility'
import { filterEligibleRecordingIds, filterEligibleCaptureIds } from './recording-eligibility'

// ── Intent ──────────────────────────────────────────────────────────────────

export type RetrievalIntent = 'actions' | 'topics' | 'report' | 'general'

const ACTIONS_RE =
  /\b(action items?|actions?|to-?dos?|tasks?|commitments?|compromisos?|acciones?|tareas?|pendientes?|follow.?ups?|assigned|deadlines?|deliverables?|next steps?|pr[óo]ximos pasos)\b/i
const REPORT_RE =
  /\b(report|reporte|informe|deep.?dive|complete (?:summary|analysis)|full (?:summary|report|analysis)|prepar[ae](?:r)?\b.*\b(?:report|informe|resumen)|top \d+|most discussed|m[áa]s discutid)/i
const TOPICS_RE =
  /\b(topics?|subjects?|themes?|temas?|main points?|talked about|discussed|discussi[óo]n|what happened|qu[ée] pas[óo]|overview|resumen|summary|summarize)\b/i

/**
 * Classify the user's message. Order matters: 'actions' beats 'report' ("what
 * actions do I have… a report?" is actions-first); 'report' beats 'topics'
 * (a report request may mention "most discussed TOPIC").
 */
export function detectIntent(message: string): RetrievalIntent {
  if (ACTIONS_RE.test(message)) return 'actions'
  if (REPORT_RE.test(message)) return 'report'
  if (TOPICS_RE.test(message)) return 'topics'
  return 'general'
}

// ── Temporal grounding ──────────────────────────────────────────────────────

export interface TemporalRange {
  /** Local calendar date (YYYY-MM-DD), inclusive. */
  start: string
  /** Local calendar date (YYYY-MM-DD), inclusive. */
  end: string
  /** Human label injected into the prompt ('this week (Jul 20 – Jul 26, 2026)'). */
  label: string
}

/**
 * The LOCAL calendar date (YYYY-MM-DD) `d` falls on — the same frame as the
 * getDay()/getMonth() arithmetic below and the fmt() label the model is shown.
 * Deliberately NOT toISOString(): that names the UTC date, which east of
 * Greenwich is the previous day at local midnight (and in JST until 09:00), so
 * "last month" resolved to May 31 – Jun 29 and "today" asked on a Japanese
 * morning to yesterday.
 */
export function localIsoDate(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * Local midnight `days` calendar days after `d`. Calendar arithmetic, not
 * `+ n * 24h`: across a DST change a fixed 24h step lands an hour off, and near
 * midnight that is the neighbouring date (New York, 00:30 on the Monday after
 * spring-forward: 24h back is Saturday, not Sunday).
 */
const addDays = (d: Date, days: number): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days)

/** Monday-start week bounds (matches business usage in both EN and ES). */
function weekBounds(now: Date, weekOffset: number): { start: Date; end: Date } {
  const day = now.getDay() // 0=Sun
  const mondayOffset = day === 0 ? -6 : 1 - day
  const monday = addDays(now, mondayOffset + weekOffset * 7)
  const sunday = addDays(monday, 6)
  return { start: monday, end: sunday }
}

function monthBounds(now: Date, monthOffset: number): { start: Date; end: Date } {
  const start = new Date(now.getFullYear(), now.getMonth() + monthOffset, 1)
  const end = new Date(now.getFullYear(), now.getMonth() + monthOffset + 1, 0)
  return { start, end }
}

const fmt = (d: Date): string =>
  d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })

/**
 * Resolve the FIRST relative-date expression in the message to a concrete
 * range. Returns null when the question has no temporal anchor (retrieval
 * then stays undated — no fabricated recency).
 */
export function resolveTemporalRange(message: string, now: Date = new Date()): TemporalRange | null {
  const m = message.toLowerCase()

  if (/\b(this week|esta semana)\b/.test(m)) {
    const { start, end } = weekBounds(now, 0)
    return { start: localIsoDate(start), end: localIsoDate(end), label: `this week (${fmt(start)} – ${fmt(end)})` }
  }
  if (/\b(last week|past week|la semana pasada|la última semana|última semana)\b/.test(m)) {
    const { start, end } = weekBounds(now, -1)
    return { start: localIsoDate(start), end: localIsoDate(end), label: `last week (${fmt(start)} – ${fmt(end)})` }
  }
  if (/\b(this month|este mes)\b/.test(m)) {
    const { start, end } = monthBounds(now, 0)
    return { start: localIsoDate(start), end: localIsoDate(end), label: `this month (${fmt(start)} – ${fmt(end)})` }
  }
  if (/\b(last month|el mes pasado|último mes)\b/.test(m)) {
    const { start, end } = monthBounds(now, -1)
    return { start: localIsoDate(start), end: localIsoDate(end), label: `last month (${fmt(start)} – ${fmt(end)})` }
  }
  if (/\b(today|hoy)\b/.test(m)) {
    return { start: localIsoDate(now), end: localIsoDate(now), label: `today (${fmt(now)})` }
  }
  if (/\b(yesterday|ayer)\b/.test(m)) {
    const y = addDays(now, -1)
    return { start: localIsoDate(y), end: localIsoDate(y), label: `yesterday (${fmt(y)})` }
  }
  return null
}

/**
 * The `days` local calendar days before today through today — the window used
 * when a question names none. Local like every other range: computed from UTC,
 * it ended yesterday until 09:00 in Japan.
 */
export function recentRange(days: number, label: string, now: Date = new Date()): TemporalRange {
  return { start: localIsoDate(addDays(now, -days)), end: localIsoDate(now), label }
}

/**
 * The ALWAYS-INJECTED date line. Without it the model cannot reason about
 * "this week" at all (its training date is months/years stale).
 */
export function dateGroundingPart(now: Date = new Date(), range: TemporalRange | null = null): string {
  const today = now.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  })
  const rangeLine = range ? ` The user is asking about ${range.label} (dates ${range.start} to ${range.end}, inclusive).` : ''
  return `[DATE GROUNDING: Today is ${today}.${rangeLine} Resolve every relative date in the question against this before answering.]`
}

/**
 * The local calendar date a STORED timestamp falls on — the frame a
 * TemporalRange is in. Timestamps are stored as ISO UTC (`toISOString()`), so
 * their first ten characters name the UTC date, and in Japan everything written
 * before 09:00 would count as the day before. Zone-less values are UTC as well
 * — SQLite's CURRENT_TIMESTAMP, and SuperWhisper imports, which keep its UTC
 * time without the Z (5 of 24 recordings in a measured library) — but Date
 * reads a zone-less date-time as LOCAL time, so they are pinned to UTC first:
 * the same reading SQLite gives them in storedDateFilter(). A bare
 * YYYY-MM-DD is a calendar date, not an instant, and is kept as it is; so is a
 * value that does not parse (the integrity check reports those), as before.
 */
function localDateOf(timestamp: string): string {
  if (timestamp.length === 10) return timestamp
  const utc = /(?:Z|[+-]\d\d:\d\d)$/.test(timestamp) ? timestamp : `${timestamp.replace(' ', 'T')}Z`
  const instant = new Date(utc)
  return Number.isNaN(instant.getTime()) ? timestamp.slice(0, 10) : localIsoDate(instant)
}

/**
 * SQLite interprets stored date-times as UTC unless they carry an offset.
 * Compute the two midnight boundaries in JS so SQL uses the same local
 * calendar as the date labels and vector search, even if SQLite's OS timezone
 * differs from Node's. Date-only values already name their calendar day.
 */
function storedDateFilter(expr: string, range: TemporalRange): { sql: string; params: string[] } {
  const start = new Date(`${range.start}T00:00:00`)
  const end = addDays(new Date(`${range.end}T00:00:00`), 1)
  const sql = `CASE WHEN length(${expr}) = 10 THEN date(${expr}) BETWEEN ? AND ?
    ELSE julianday(${expr}) >= julianday(?) AND julianday(${expr}) < julianday(?) END`
  return { sql, params: [range.start, range.end, start.toISOString(), end.toISOString()] }
}

/** Is a stored timestamp inside the range (inclusive), by the local day it falls on? */
export function inRange(timestamp: string | undefined, range: TemporalRange | null): boolean {
  if (!range || !timestamp) return false
  const day = localDateOf(timestamp)
  return day >= range.start && day <= range.end
}

// ── Structured context: actionables ─────────────────────────────────────────

export interface StructuredParts {
  candidates?: TraceCandidate[]
  parts: string[]
  /** Provenance for the persisted-answer redaction union. */
  recordingIds: Set<string>
  captureIds: Set<string>
  rowCount: number
}

interface ActionableRow {
  id: string
  type: string
  title: string
  description: string | null
  status: string | null
  created_at: string | null
  source_knowledge_id: string | null
}

const ACTIONABLE_TYPES = "('action_items', 'follow_up_work')"

/**
 * Pending action items extracted from meetings, newest first, optionally
 * range-scoped (by extraction date). Eligibility-gated through the SAME
 * shared actionable boundary the Actionables page uses.
 */
export function buildActionablesContext(
  range: TemporalRange | null,
  limit = 15,
  dateScoped = true
): StructuredParts {
  const empty: StructuredParts = { parts: [], recordingIds: new Set(), captureIds: new Set(), rowCount: 0 }
  const db = getDatabase()
  if (!db) return empty

  // dateScoped: PENDING means still-open — for a range that includes today
  // ("actions this week") filtering by extraction date would hide every open
  // item created earlier, answering "nothing" while hundreds sit open. Pass
  // false for current/future ranges (list open items, range-labelled) and
  // true for fully-past ranges ("commitments I took last month").
  const params: string[] = []
  let dateFilter = ''
  if (range && dateScoped) {
    const filter = storedDateFilter('a.created_at', range)
    dateFilter = `AND ${filter.sql}`
    params.push(...filter.params)
  }

  const rows = queryAll<ActionableRow & { kc_id: string | null; rec_id: string | null; kc_title: string | null; rec_date: string | null }>(
    `SELECT a.id, a.type, a.title, a.description, a.status, a.created_at, a.source_knowledge_id,
            kc.id AS kc_id, kc.title AS kc_title, r.id AS rec_id, r.date_recorded AS rec_date
     FROM actionables a
     LEFT JOIN knowledge_captures kc ON a.source_knowledge_id = kc.id
     LEFT JOIN recordings r ON kc.source_recording_id = r.id
     WHERE a.type IN ${ACTIONABLE_TYPES}
       AND COALESCE(a.status, 'pending') = 'pending'
       ${dateFilter}
     ORDER BY a.created_at DESC
     LIMIT ?`,
    [...params, String(limit * 3)] // over-fetch: the eligibility gate drops some
  )

  const allowed = filterEligibleActionableRows(rows, (r) => r.source_knowledge_id)
  const eligible = allowed.slice(0, limit)

  const recordingIds = new Set<string>()
  const captureIds = new Set<string>()
  const lines = eligible.map((r) => {
    if (r.rec_id) recordingIds.add(r.rec_id)
    if (r.kc_id) captureIds.add(r.kc_id)
    const desc = r.description ? ` — ${r.description.slice(0, 280)}` : ''
    const where = r.kc_title ? ` (from "${r.kc_title}"${r.rec_date ? `, ${localDateOf(r.rec_date)}` : ''})` : ''
    const kind = r.type === 'follow_up_work' ? 'follow-up' : 'action items'
    return `- [${kind}] ${r.title}${desc}${where}`
  })

  const rangeNote = range
    ? dateScoped
      ? ` extracted ${range.label}`
      : ` (all currently OPEN — relevant ${range.label})`
    : ' (all currently OPEN)'
  return {
    parts: eligible.length ? [
      `[STRUCTURED ACTION ITEMS${rangeNote} — answer action/task/commitment questions from THESE first, then corroborate with excerpts:]`,
      ...lines,
    ] : [],
    recordingIds,
    captureIds,
    candidates: rows.map((r, index) => ({ channel: 'actionables', source_kind: 'actionable', source_id: r.id,
      recording_id: r.rec_id ?? undefined, capture_id: r.kc_id ?? undefined, content_hash: contentHash(`${r.title}\n${r.description ?? ''}`),
      rank_before: index + 1, rank_after: eligible.indexOf(r) >= 0 ? eligible.indexOf(r) + 1 : null,
      kept: eligible.includes(r), sent_to_model: false,
      ...(!eligible.includes(r) ? { drop_reason: allowed.includes(r) ? 'budget' as const : 'eligibility' as const } : {}) })),
    rowCount: eligible.length,
  }
}

// ── Structured context: meeting digests ─────────────────────────────────────

interface DigestRow {
  id: string
  title: string | null
  summary: string | null
  captured_at: string | null
  rec_id: string | null
  rec_date: string | null
  subject: string | null
}

/**
 * Per-meeting distilled digests (knowledge_captures title + summary) for
 * topic/report questions — the "normalize before embedding" lesson: the
 * distilled form answers topical questions far better than raw chunks.
 */
export function buildDigestsContext(range: TemporalRange, limit = 12): StructuredParts {
  const empty: StructuredParts = { parts: [], recordingIds: new Set(), captureIds: new Set(), rowCount: 0 }
  const db = getDatabase()
  if (!db) return empty

  const storedDate = 'COALESCE(r.date_recorded, kc.captured_at)'
  const filter = storedDateFilter(storedDate, range)
  const rows = queryAll<DigestRow>(
    `SELECT kc.id, kc.title, kc.summary, kc.captured_at, kc.source_recording_id AS rec_id,
            r.date_recorded AS rec_date, m.subject AS subject
     FROM knowledge_captures kc
     LEFT JOIN recordings r ON kc.source_recording_id = r.id
     LEFT JOIN meetings m ON kc.meeting_id = m.id
     WHERE kc.deleted_at IS NULL
       AND TRIM(COALESCE(kc.title, '')) != ''
       AND ${filter.sql}
     ORDER BY ${storedDate} DESC
     LIMIT ?`,
    [...filter.params, String(limit * 3)]
  )

  // Capture-level + recording-level eligibility (shared boundary).
  const capIds = new Set(rows.map((r) => r.id))
  const { eligible: eligibleCaps } = filterEligibleCaptureIds(capIds)
  const recIds = new Set(rows.map((r) => r.rec_id).filter((x): x is string => !!x))
  const { eligible: eligibleRecs } = filterEligibleRecordingIds(recIds)
  const allowed = rows
    .filter((r) => eligibleCaps.has(r.id) && (!r.rec_id || eligibleRecs.has(r.rec_id)))
  const eligible = allowed.slice(0, limit)

  const recordingIds = new Set<string>()
  const captureIds = new Set<string>()
  const lines = eligible.map((r) => {
    if (r.rec_id) recordingIds.add(r.rec_id)
    captureIds.add(r.id)
    const date = localDateOf(r.rec_date ?? r.captured_at ?? '')
    const summary = r.summary ? ` — ${r.summary.slice(0, 320)}` : ''
    const subject = r.subject && r.subject !== r.title ? ` [meeting: ${r.subject}]` : ''
    return `- ${date}: ${r.title}${subject}${summary}`
  })

  return {
    parts: eligible.length ? [
      `[MEETING DIGESTS for ${range.label} — distilled per-meeting summaries; use THESE for topic/overview/report synthesis:]`,
      ...lines,
    ] : [],
    recordingIds,
    captureIds,
    candidates: rows.map((r, index) => ({ channel: 'digests', source_kind: 'capture', source_id: r.id,
      recording_id: r.rec_id ?? undefined, content_hash: contentHash(`${r.title ?? ''}\n${r.summary ?? ''}`),
      rank_before: index + 1, rank_after: eligible.indexOf(r) >= 0 ? eligible.indexOf(r) + 1 : null,
      kept: eligible.includes(r), sent_to_model: false,
      ...(!eligible.includes(r) ? { drop_reason: allowed.includes(r) ? 'budget' as const : 'eligibility' as const } : {}) })),
    rowCount: eligible.length,
  }
}
