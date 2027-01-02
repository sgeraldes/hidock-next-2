/**
 * Pairing: a code you can read off the host's screen, exchanged once for a
 * token the client keeps.
 *
 * The code is short because a person types it, so it expires and it is
 * single-use. The token is long because nobody types it.
 */

import { randomBytes, timingSafeEqual, createHash } from 'crypto'

/** Long enough that guessing is not a strategy. */
const tokenDigest = token => `sha256:${createHash('sha256').update(token).digest('hex')}`
const TOKEN_BYTES = 32
/** A person reads this off a screen and types it on another machine. */
const CODE_DIGITS = 8
/**
 * Wrong guesses allowed before the code is thrown away.
 *
 * Eight digits is 10^8, which is plenty against a person and nothing against a
 * machine on the same network firing guesses for the five minutes the code is
 * open. A typo still costs nothing, and the sixth wrong guess costs the
 * attacker the whole window.
 */
const MAX_WRONG_ATTEMPTS = 5
/** Short window: the code only has to survive walking to the other machine. */
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000

/** Constant-time compare that does not leak length through an early return. */
export function secretsMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) {
    // Still compare something of equal length so the answer takes the same
    // time whether the length matched or not.
    timingSafeEqual(left, left)
    return false
  }
  return timingSafeEqual(left, right)
}

/**
 * How long a host with nobody paired accepts the first HiDock without a code.
 * Sebastián's choice (4-oct-2026): five minutes, cancellable, resumable while
 * nobody has connected, and undone by "disconnect and start again".
 */
export const AUTO_PAIRING_MS = 5 * 60 * 1000

export class PairingStore {
  /**
   * @param {object} [options]
   * @param {() => number} [options.now] injected clock, for tests
   * @param {{tokens: string[], autoPairingCancelled?: boolean}} [options.persisted] from disk
   * @param {(tokens: string[], meta: {autoPairingCancelled: boolean}) => void} [options.save]
   */
  constructor(options = {}) {
    this.now = options.now || (() => Date.now())
    const persistedTokens = options.persisted?.tokens ?? []
    this.tokens = new Set(persistedTokens.map(token => /^sha256:[a-f0-9]{64}$/.test(token) ? token : tokenDigest(token)))
    this.save = options.save || (() => {})
    /** @type {{code: string, expiresAt: number} | null} */
    this.pending = null
    /** When the automatic window closes, or null when it is not open. */
    this.autoUntil = null
    this.autoCancelled = options.persisted?.autoPairingCancelled === true
    if (persistedTokens.some(token => !token.startsWith("sha256:"))) this.#persist()
  }

  #persist() {
    this.save([...this.tokens], { autoPairingCancelled: this.autoCancelled })
  }

  /** At service start: open the automatic window if nobody is paired and it was not cancelled. */
  startAutomatic() {
    if (this.tokens.size === 0 && !this.autoCancelled) this.autoUntil = this.now() + AUTO_PAIRING_MS
  }

  cancelAutomatic() {
    this.autoUntil = null
    this.autoCancelled = true
    this.#persist()
  }

  /** Another five minutes, only while nobody has paired. */
  resumeAutomatic() {
    if (this.tokens.size > 0) return
    this.autoCancelled = false
    this.autoUntil = this.now() + AUTO_PAIRING_MS
    this.#persist()
  }

  /** Disconnect every HiDock and start over with a fresh automatic window. */
  resetPairing() {
    this.tokens.clear()
    this.pending = null
    this.autoCancelled = false
    this.autoUntil = this.now() + AUTO_PAIRING_MS
    this.#persist()
  }

  automatic() {
    const open = this.autoUntil !== null && this.now() < this.autoUntil
    if (!open) this.autoUntil = null
    return {
      open,
      remainingMs: open ? this.autoUntil - this.now() : 0,
      cancelled: this.autoCancelled,
      paired: this.tokens.size,
    }
  }

  #issue() {
    const token = randomBytes(TOKEN_BYTES).toString('hex')
    this.tokens.add(tokenDigest(token))
    this.pending = null
    // The first HiDock in closes the automatic window for everyone else.
    this.autoUntil = null
    this.#persist()
    return { ok: true, token }
  }

  /** Show a fresh code. Only one is ever outstanding. */
  openPairing() {
    const code = Array.from(randomBytes(CODE_DIGITS))
      .map((byte) => String(byte % 10))
      .join('')
    this.pending = { code, expiresAt: this.now() + PAIRING_CODE_TTL_MS, wrong: 0 }
    return code
  }

  closePairing() {
    this.pending = null
  }

  /**
   * Exchange a code for a token.
   *
   * @returns {{ok: true, token: string} | {ok: false, reason: string}}
   */
  redeem(code) {
    if (String(code ?? '').trim() === '') {
      if (this.automatic().open) return this.#issue()
      return { ok: false, reason: 'Automatic pairing is not open on the host. Use the code from its tray icon.' }
    }
    if (!this.pending) return { ok: false, reason: 'Pairing is not open on the host.' }
    if (this.now() > this.pending.expiresAt) {
      this.pending = null
      return { ok: false, reason: 'That code expired. Open pairing on the host again.' }
    }
    if (!secretsMatch(String(code ?? ''), this.pending.code)) {
      // A typo does not burn the code, because that would send the person back
      // to the other machine for a new one. A run of them does: past a handful
      // this is not a person typing.
      this.pending.wrong += 1
      if (this.pending.wrong >= MAX_WRONG_ATTEMPTS) {
        this.pending = null
        return {
          ok: false,
          reason: 'Too many wrong codes. Show a new one on the host.',
        }
      }
      return { ok: false, reason: 'That code does not match.' }
    }
    return this.#issue()
  }

  /** Is this Authorization header one of ours? */
  #matchingToken(headerValue) {
    const raw = String(headerValue ?? '')
    const match = /^Bearer\s+(.+)$/i.exec(raw)
    if (!match) return false
    const presented = match[1].trim()
    for (const known of this.tokens) {
      if (secretsMatch(tokenDigest(presented), known)) return known
    }
    return false
  }

  accepts(headerValue) {
    return Boolean(this.#matchingToken(headerValue))
  }

  revokeSelf(headerValue) {
    const digest = this.#matchingToken(headerValue)
    if (!digest) return false
    const remaining = [...this.tokens].filter(value => value !== digest)
    // Disconnecting the last client must not reopen automatic pairing after a restart.
    const cancelled = this.autoCancelled || remaining.length === 0
    this.save(remaining, { autoPairingCancelled: cancelled })
    this.tokens.delete(digest)
    this.autoCancelled = cancelled
    return true
  }

  revokeAll() {
    this.tokens.clear()
    this.#persist()
  }
}
