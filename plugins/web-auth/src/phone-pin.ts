import { Context, Effect, Layer } from 'effect'
import { Digest, Kdf, Password, SecureRandom } from 'effect/crypto'
import { PhonePinRefused, type PhonePinStatus, WebFailure } from './contracts.ts'
import { locksAt, type PhonePin } from './phone-pin-store.ts'
import { liveSession } from './resolver.ts'
import type { LiveSession, WebStore } from './store.ts'

/**
 * The optional phone lock: a person's four-digit PIN covers every phone they are signed in on, and a phone unused for
 * the minutes they chose answers no call until the PIN is typed (`resolver.ts` refuses its token meanwhile). Computers
 * never lock, and one signed in as the same person changes or removes the PIN without knowing it: that is the way back
 * from a forgotten PIN. A guest's session has no PIN.
 */

const pbkdf2Iterations = 200_000
const defaultAfterMinutes = 5

interface Device {
  readonly token: string
  readonly host: string
}

const forgotHint = 'Forgot it? On a desktop browser signed in as you, open Settings › Phone lock, or run `notre web pin remove` on the server.'

const waitWords = (millis: number): string => {
  const minutes = Math.max(1, Math.ceil(millis / 60_000))
  return minutes === 1 ? '1 minute' : `${String(minutes)} minutes`
}

/**
 * PBKDF2, the one password hash WebCrypto has; the wait after wrong tries is what protects ten thousand PINs. The
 * passphrase of an installation invitation (`plugin.ts`) uses the same hash, so there is one slow hash in this plugin.
 */
export const makePasswords = Effect.map(
  Layer.build(
    Password.layer({ algorithm: Kdf.pbkdf2({ hash: Digest.sha256, iterations: pbkdf2Iterations }) }).pipe(
      Layer.provideMerge(Layer.mergeAll(Digest.layerWebCrypto, SecureRandom.layerWebCrypto, Kdf.layerWebCrypto)),
    ),
  ),
  services => Context.get(services, Password.Password),
)

export const makePhonePins = Effect.fn('phone pins')(function* (deps: {
  readonly store: WebStore
  readonly hash: (secret: string) => Effect.Effect<string>
  readonly now: Effect.Effect<number>
  readonly idleHours: number
}) {
  const { store, now } = deps
  const pins = store.phonePins
  const passwords = yield* makePasswords

  const sessionOf = (input: Device) =>
    Effect.gen(function* () {
      const found = yield* liveSession(deps, input.token, { host: input.host.toLowerCase() })
      if (found._tag !== 'Live')
        return yield* new WebFailure({ message: 'this browser session was revoked or expired', hint: 'Sign in with a link from `notre web sign-in`.' })

      return found.session
    })

  const statusOf = (session: LiveSession, pin: PhonePin | null) =>
    Effect.map(now, (at): PhonePinStatus => {
      const end = session.ceiling === null ? locksAt(session, pin) : null
      return {
        offered: session.ceiling === null,
        phone: session.phone,
        configured: pin !== null && session.ceiling === null,
        locked: end !== null && at >= end,
        afterMinutes: pin?.afterMinutes ?? defaultAfterMinutes,
        locksInMillis: end === null ? null : Math.max(0, end - at),
        retryInMillis: pin?.retryAt === null || pin?.retryAt === undefined ? 0 : Math.max(0, pin.retryAt - at),
      }
    })

  const read = (input: Device) =>
    Effect.gen(function* () {
      const session = yield* sessionOf(input)
      const pin = yield* pins.find(session.participant.id)

      return { session, pin, status: yield* statusOf(session, pin) }
    })

  const answer = (input: Device) => Effect.map(read(input), found => found.status)

  /** Checks one PIN, spending a try first; only the right one gives the tries back. */
  const prove = (participant: string, value: string) =>
    Effect.gen(function* () {
      const at = yield* now
      const pin = yield* pins.spendTry({ participant, at })
      if (pin === null) {
        const current = yield* pins.find(participant)
        const wait = Math.max(0, (current?.retryAt ?? at) - at)
        return yield* new PhonePinRefused({ message: `too many wrong PINs: retry in ${waitWords(wait)}`, hint: forgotHint, retryInMillis: wait })
      }
      const right = yield* passwords.verify(value, pin.hash).pipe(Effect.catch(() => Effect.succeed(false)))
      if (right) return yield* pins.forgetTries(participant)
      const wait = pin.retryAt === null ? 0 : Math.max(0, pin.retryAt - at)
      return yield* new PhonePinRefused({
        message: wait === 0 ? 'that PIN is not right' : `that PIN is not right: retry in ${waitWords(wait)}`,
        hint: forgotHint,
        retryInMillis: wait,
      })
    })

  /** Who may change the PIN here: an unlocked phone that types the current one, or any computer signed in as them. */
  const authorize = (input: Device & { readonly current?: string | undefined }) =>
    Effect.gen(function* () {
      const found = yield* read(input)
      if (!found.status.offered)
        return yield* new PhonePinRefused({ message: 'a guest session has no phone lock', hint: 'Sign in as yourself to set one.', retryInMillis: 0 })
      if (found.status.locked)
        return yield* new PhonePinRefused({ message: 'this phone is locked', hint: 'Unlock it with your PIN, then change the phone lock.', retryInMillis: 0 })
      if (found.pin === null || !found.session.phone) return found
      if (input.current === undefined)
        return yield* new PhonePinRefused({ message: 'type your current PIN to change the phone lock', hint: forgotHint, retryInMillis: 0 })
      yield* prove(found.session.participant.id, input.current)

      return found
    })

  const status = (input: Device & { readonly touch?: boolean | undefined }) =>
    Effect.gen(function* () {
      if (input.touch === true) {
        const session = yield* sessionOf(input)
        if (!session.phone) yield* pins.markTouch(session.id)
      }
      return yield* answer(input)
    }).pipe(Effect.withSpan('web phone pin status'))

  const save = (input: Device & { readonly pin?: string | undefined; readonly afterMinutes?: number | undefined; readonly current?: string | undefined }) =>
    Effect.gen(function* () {
      const { session, pin } = yield* authorize(input)
      const hash =
        input.pin === undefined
          ? pin?.hash
          : yield* passwords.hash(input.pin).pipe(
              Effect.mapError(
                cause =>
                  new WebFailure({
                    message: `the PIN could not be hashed: ${cause.message}`,
                    hint: 'Check the runtime has WebCrypto (Node 24), then retry.',
                  }),
              ),
            )
      if (hash === undefined)
        return yield* new PhonePinRefused({ message: 'choose a four-digit PIN first', hint: 'Type four digits, then enable the lock.', retryInMillis: 0 })
      const at = yield* now
      yield* pins.save({ participant: session.participant.id, hash, afterMinutes: input.afterMinutes ?? pin?.afterMinutes ?? defaultAfterMinutes, at })
      if (session.phone) yield* pins.setActive({ id: session.id, at })

      return yield* answer(input)
    }).pipe(Effect.withSpan('web phone pin save'))

  const clear = (input: Device & { readonly current?: string | undefined }) =>
    Effect.gen(function* () {
      const { session } = yield* authorize(input)
      yield* pins.remove(session.participant.id)

      return yield* answer(input)
    }).pipe(Effect.withSpan('web phone pin clear'))

  const unlock = (input: Device & { readonly pin: string }) =>
    Effect.gen(function* () {
      const found = yield* read(input)
      if (!found.status.locked) return found.status
      yield* prove(found.session.participant.id, input.pin)
      yield* pins.setActive({ id: found.session.id, at: yield* now })

      return yield* answer(input)
    }).pipe(Effect.withSpan('web phone pin unlock'))

  /** The page's sign of use, or its Lock now. A locked phone stays locked whatever it reports. */
  const activity = (input: Device & { readonly idleMillis?: number | undefined; readonly lock?: boolean | undefined }) =>
    Effect.gen(function* () {
      const { session, pin, status: before } = yield* read(input)
      if (pin === null || before.locksInMillis === null || before.locked) return before
      if (input.lock === true) yield* pins.setActive({ id: session.id, at: 0 })
      else {
        const at = yield* now
        yield* pins.stayActive({ id: session.id, at: at - (input.idleMillis ?? 0), after: at - pin.afterMinutes * 60_000 + 1 })
      }
      return yield* answer(input)
    }).pipe(Effect.withSpan('web phone pin activity'))

  return { status, save, clear, unlock, activity }
})
