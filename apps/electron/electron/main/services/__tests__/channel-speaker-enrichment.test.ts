// @vitest-environment node
import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { applyChannelSpeakerEnrichment, commitChannelSpeakerEnrichment, type SpeakerEnrichmentStore } from '../channel-speaker-enrichment'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHash } from 'crypto'

function fixture() {
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE recordings(id TEXT PRIMARY KEY,file_path TEXT,duration_seconds REAL);
    CREATE TABLE transcripts(id TEXT PRIMARY KEY,recording_id TEXT,full_text TEXT,speakers TEXT,
      diarization_quality_status TEXT,diarization_quality TEXT,integrity_status TEXT,integrity_json TEXT,
      integrity_version INTEGER,integrity_accepted_at TEXT,diarization_run_id TEXT,validity_version INTEGER DEFAULT 4);
    CREATE TABLE recording_audio_layouts(recording_id TEXT,source_sha TEXT);
    CREATE TABLE transcript_speakers(recording_id TEXT);
    CREATE TABLE turn_speaker_overrides(recording_id TEXT);
    CREATE TABLE speaker_splits(recording_id TEXT);
    CREATE TABLE audio_profiles(recording_id TEXT,category TEXT,sound_seconds REAL);
    CREATE TABLE vector_embeddings(id TEXT,content TEXT);`)
  const before = JSON.stringify([0,1].map(sourceChannel => ({ sourceChannel, speaker: 'Speaker unresolved', start: 0, end: 5, text: `channel ${sourceChannel}` })))
  const after = JSON.stringify(JSON.parse(before).map((row: object, index: number) => ({ ...row, speaker: `ch${index}:SPEAKER_00` })))
  const sha = 'a'.repeat(64)
  db.prepare('INSERT INTO recordings VALUES(?,?,?)').run('rec','/audio.wav',5)
  db.prepare('INSERT INTO transcripts(id,recording_id,full_text,speakers) VALUES(?,?,?,?)').run('tx','rec','original full text',before)
  db.prepare('INSERT INTO recording_audio_layouts VALUES(?,?)').run('rec',sha)
  db.prepare('INSERT INTO vector_embeddings VALUES(?,?)').run('existing-vector','unchanged text')
  const store: SpeakerEnrichmentStore = {
    get: <T>(sql: string, values: unknown[]) => db.prepare(sql).get(...values) as T | undefined,
    run: (sql, values) => db.prepare(sql).run(...values), transaction: action => db.transaction(action)()
  }
  const input = { recordingId:'rec',transcriptId:'tx',expectedFullText:'original full text',expectedSpeakers:before,
    speakers:after,expectedFilePath:'/audio.wav',expectedAudioSha256:sha,measuredAudioSha256:sha }
  return { db, store, input, before, after }
}

describe('main-only channel speaker enrichment in real SQLite', () => {
  it('hashes the real source and refuses a text edit that arrives while source measurement is in flight', async () => {
    const {db,store,input,before}=fixture()
    const dir=mkdtempSync(join(tmpdir(),'speaker-cas-'))
    const file=join(dir,'audio.wav'), bytes=Buffer.alloc(180000,7)
    writeFileSync(file,bytes)
    const sha=createHash('sha256').update(bytes).digest('hex')
    db.prepare('UPDATE recordings SET file_path=?').run(file)
    db.prepare('UPDATE recording_audio_layouts SET source_sha=?').run(sha)
    let checks=0
    try {
      const result=await commitChannelSpeakerEnrichment(store,{...input,expectedFilePath:file,expectedAudioSha256:sha},()=>{
        if(++checks===2)db.prepare('UPDATE transcripts SET full_text=?').run('owner correction')
        return true
      })
      expect(result).toEqual({status:'rejected',reason:'transcript-or-source-changed'})
      expect(db.prepare('SELECT speakers,full_text FROM transcripts').get()).toEqual({speakers:before,full_text:'owner correction'})
      await expect(commitChannelSpeakerEnrichment(store,{...input,expectedFilePath:file,expectedAudioSha256:sha},()=>false)).rejects.toThrow('cancelled')
    } finally {db.close();rmSync(dir,{recursive:true,force:true})}
  })
  it('keeps accepted unchanged findings and rejects invented intervals even with identical words', () => {
    const {db,store,input}=fixture()
    try {
      db.prepare('UPDATE transcripts SET integrity_json=?,integrity_accepted_at=?').run(JSON.stringify({status:'ok',issues:[]}), 'accepted')
      const invented=JSON.parse(input.speakers).map((row: object) => ({...row,end:500}))
      expect(applyChannelSpeakerEnrichment(store,{...input,speakers:JSON.stringify(invented)})).toEqual({status:'rejected',reason:'turn-provenance-changed'})
      expect(applyChannelSpeakerEnrichment(store,input)).toEqual({status:'updated'})
      expect(db.prepare('SELECT integrity_accepted_at FROM transcripts').get()).toEqual({integrity_accepted_at:'accepted'})
    } finally {db.close()}
  })
  it('commits only speaker/quality fields, preserves text and existing vector rows, and reads back', () => {
    const {db,store,input,after}=fixture()
    try {
      expect(applyChannelSpeakerEnrichment(store,input)).toEqual({status:'updated'})
      expect(db.prepare('SELECT validity_version FROM transcripts').get()).toEqual({validity_version:null})
      expect(db.prepare('SELECT speakers,full_text,integrity_status FROM transcripts').get()).toEqual({
        speakers:after,full_text:'original full text',integrity_status:'ok' })
      expect(db.prepare('SELECT * FROM vector_embeddings').all()).toEqual([{id:'existing-vector',content:'unchanged text'}])
    } finally { db.close() }
  })

  it.each(['transcript_speakers','turn_speaker_overrides','speaker_splits'])('preserves manual binding table %s and declines automatic rewrite', table => {
    const {db,store,input,before}=fixture()
    try {
      db.prepare(`INSERT INTO ${table} VALUES(?)`).run('rec')
      expect(applyChannelSpeakerEnrichment(store,input)).toEqual({status:'rejected',reason:'manual-speaker-bindings-present'})
      expect(db.prepare('SELECT speakers FROM transcripts').get()).toEqual({speakers:before})
      expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({n:1})
    } finally { db.close() }
  })

  it('rejects stale audio, edited text, stale transcript and changes of words on either channel', () => {
    const {db,store,input,before}=fixture()
    try {
      expect(applyChannelSpeakerEnrichment(store,{...input,measuredAudioSha256:'b'.repeat(64)}).status).toBe('rejected')
      expect(applyChannelSpeakerEnrichment(store,{...input,expectedFullText:'stale'}).status).toBe('rejected')
      expect(applyChannelSpeakerEnrichment(store,{...input,expectedSpeakers:'[]'}).status).toBe('rejected')
      expect(applyChannelSpeakerEnrichment(store,{...input,speakers:input.speakers.replace('channel 1','different words')}).status).toBe('rejected')
      expect(db.prepare('SELECT speakers FROM transcripts').get()).toEqual({speakers:before})
    } finally { db.close() }
  })

  it('rolls back a failed post-write readback', () => {
    const {db,store,input,before}=fixture()
    const failing = {...store,get:<T>(sql:string,values:unknown[]) => sql.startsWith('SELECT speakers,full_text') ? undefined : store.get<T>(sql,values)}
    try {
      expect(()=>applyChannelSpeakerEnrichment(failing,input)).toThrow('readback failed')
      expect(db.prepare('SELECT speakers FROM transcripts').get()).toEqual({speakers:before})
    } finally { db.close() }
  })
})
