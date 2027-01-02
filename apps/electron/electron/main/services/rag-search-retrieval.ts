import { escapeLikePattern, queryAll } from './database'
import { filterEligibleProvenanceRows } from './recording-eligibility'
import type { SearchResult } from './vector-store'

export type TranscriptRetrievalResult = SearchResult & { keyword?: true }

interface KeywordRow {
  id: string
  recording_id: string | null
  capture_id: string | null
  meeting_id: string | null
  timestamp: string | null
  subject: string | null
  source_type: string | null
  content: string
  first_match: number
  matches: number
}

const PAGE_SIZE = 64

export function hasEligibleKeywordSources(): boolean {
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const rows = queryAll<Pick<KeywordRow, 'recording_id' | 'capture_id'>>(
      `SELECT recording_id, NULL AS capture_id FROM transcripts WHERE TRIM(full_text) <> ''
       UNION ALL SELECT NULL, k.id FROM artifacts a JOIN knowledge_captures k ON k.id = a.knowledge_capture_id
         WHERE k.source_recording_id IS NULL AND TRIM(a.extracted_text) <> ''
       ORDER BY recording_id, capture_id LIMIT ? OFFSET ?`,
      [PAGE_SIZE, offset]
    )
    if (filterEligibleProvenanceRows(rows, row => row.recording_id, row => row.capture_id).length) return true
    if (rows.length < PAGE_SIZE) return false
  }
}

export function searchTranscriptKeywords(query: string, topK: number, meetingId?: string): TranscriptRetrievalResult[] {
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_-]{0,79}/gu) ?? [])].slice(0, 8)
  if (!terms.length || !Number.isFinite(topK) || topK < 1) return []
  const match = "text LIKE ? ESCAPE '\\'"
  const patterns = terms.map(term => `%${escapeLikePattern(term)}%`)
  const firstMatch = terms.map(() => 'NULLIF(INSTR(LOWER(text), ?), 0)').join(', ')
  const rank = terms.map(() => `CASE WHEN ${match} THEN 1 ELSE 0 END`).join(' + ')
  const results: TranscriptRetrievalResult[] = []
  for (let offset = 0; results.length < topK; offset += PAGE_SIZE) {
    const rows = queryAll<KeywordRow>(`
      WITH sources AS (
        SELECT t.recording_id AS id, t.recording_id, NULL AS capture_id, r.meeting_id,
          COALESCE(r.date_recorded, r.created_at) AS timestamp, COALESCE(m.subject, r.filename) AS subject,
          NULL AS source_type, t.full_text AS text
        FROM transcripts t JOIN recordings r ON r.id = t.recording_id LEFT JOIN meetings m ON m.id = r.meeting_id
        WHERE (? IS NULL OR r.meeting_id = ?)
        UNION ALL
        SELECT a.id, NULL, k.id, NULL, k.captured_at, k.title, a.kind, a.extracted_text
        FROM artifacts a JOIN knowledge_captures k ON k.id = a.knowledge_capture_id
        WHERE ? IS NULL AND k.source_recording_id IS NULL
      ), matches AS (
        SELECT id, recording_id, capture_id, meeting_id, timestamp, subject, source_type, text,
          COALESCE(${firstMatch}, 1) AS first_match, (${rank}) AS matches
        FROM sources WHERE ${terms.map(() => match).join(' OR ')}
      )
      SELECT id, recording_id, capture_id, meeting_id, timestamp, subject, source_type, first_match, matches,
        SUBSTR(text, MAX(1, first_match - 160), 700) AS content
      FROM matches ORDER BY matches DESC, timestamp DESC, id ASC LIMIT ? OFFSET ?
    `, [meetingId ?? null, meetingId ?? null, meetingId ?? null, ...terms, ...patterns, ...patterns, PAGE_SIZE, offset])
    for (const row of filterEligibleProvenanceRows(rows, row => row.recording_id, row => row.capture_id)) {
      if (!row.content?.trim()) continue
      results.push({ keyword: true, score: row.matches / terms.length, document: {
        id: `keyword:${row.id}:${row.first_match}`, content: row.content, embedding: [],
        metadata: { recordingId: row.recording_id ?? undefined, captureId: row.capture_id ?? undefined,
          meetingId: row.meeting_id ?? undefined, timestamp: row.timestamp ?? undefined,
          subject: row.subject ?? undefined, sourceType: row.source_type ?? undefined, chunkIndex: 0 }
      } })
      if (results.length >= topK) break
    }
    if (rows.length < PAGE_SIZE) break
  }
  return results
}

export function mergeTranscriptRetrieval(semantic: SearchResult[], keyword: TranscriptRetrievalResult[],
  topK: number): TranscriptRetrievalResult[] {
  const chosen: TranscriptRetrievalResult[] = []
  for (let index = 0; index < Math.max(semantic.length, keyword.length) && chosen.length < topK; index++) {
    for (const hit of [semantic[index], keyword[index]]) {
      if (!hit || !hit.document.content || chosen.length >= topK) continue
      const source = hit.document.metadata.captureId ?? hit.document.metadata.recordingId
      const content = hit.document.content.trim()
      if (source && chosen.some(other => {
        const otherSource = other.document.metadata.captureId ?? other.document.metadata.recordingId
        const otherText = other.document.content?.trim()
        return source === otherSource && otherText && (otherText.includes(content) || content.includes(otherText))
      })) continue
      chosen.push(hit)
    }
  }
  return chosen
}
