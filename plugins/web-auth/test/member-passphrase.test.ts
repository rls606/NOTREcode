import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Option, Path, Tracer } from 'effect'
import { TestClock } from 'effect/testing'
import { makeMembersPlugin } from '@notrecode/members'
import {
  membersCode,
  membersInvitations,
  membersInvite,
  membersJoinDecide,
  membersList,
  membersPassphrase,
  membersUninvite,
  orgsCreate,
  orgsProjectsAdd,
} from '@notrecode/members/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { webMemberCode, webMemberPassphrase, webRedeem, webRequestStatus } from '../src/contracts.ts'
import { Passphrase } from '../src/match-words.ts'
import { webAuthPlugin } from '../src/plugin.ts'

/**
 * An installation invitation's passphrase and one-time code (plans/work/instance-invites.md IF8–IF10): a passphrase only
 * asks to join and the installation owner still decides; a wrong one never spends the invitation and is throttled per
 * address, per invitation and installation-wide; a new passphrase replaces the old one. A one-time code is the owner's
 * approval and joins a new person at once, once.
 */

const root = human('root')
const start = 1_000_000
const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
/** PBKDF2 at 200k iterations runs once per typed passphrase that reaches a row; the throttle tests type a dozen. */
const slowHashTimeout = 60_000

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'web-member-passphrase.db')
})

const scenario = (title: string, body: (kernel: KernelShape) => Effect.Effect<void, unknown>, timeout?: number) =>
  it.effect(
    title,
    () =>
      Effect.gen(function* () {
        const filename = yield* databaseFile
        yield* TestClock.setTime(start)
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernelWithBus([
            personOnlyPlugin,
            threadsPlugin,
            makeMembersPlugin({ owners: ['root'] }),
            webAuthPlugin({ ownerParticipant: root.participant, address: Effect.succeed(Option.some('localhost:3000')) }),
          ])
          yield* body(kernel)
        }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

const invite = (kernel: KernelShape, maxUses = 3) =>
  Effect.gen(function* () {
    yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' })
    yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'web' })

    return yield* kernel.invoke(membersInvite, { org: 'acme', projects: ['web'], maxUses })
  }).pipe(withInvocation(root))

const passphraseFor = (kernel: KernelShape, invitation: string, ttlSeconds = 3600) =>
  kernel.invoke(webMemberPassphrase, { invitation, ttlSeconds, origin: 'http://localhost:3000' }).pipe(withInvocation(root))

const type = (kernel: KernelShape, code: string, address = '203.0.113.9') => kernel.invoke(webRedeem, { code, address, userAgent: iphone })

const waitingOf = (kernel: KernelShape, code: string, address?: string) =>
  Effect.flip(type(kernel, code, address)).pipe(
    Effect.map(answer => {
      if (answer._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${answer._tag}: ${answer.message}`)
      return answer
    }),
  )

const refusalOf = (kernel: KernelShape, code: string, address?: string) => Effect.map(Effect.flip(type(kernel, code, address)), error => error._tag)

/** The same first two words (so the same tag and row), a different last word: a near miss the slow hash refuses. */
const nearMiss = (passphrase: string): string => {
  const words = passphrase.split(' ')
  const last = words.at(-1) === 'abandon' ? 'ability' : 'abandon'
  return [...words.slice(0, -1), last].join(' ')
}

/** Six real words that are not the passphrase: their tag finds no row, so only the decoy hash runs. */
const stranger = 'zoo zoo zoo zoo zoo zoo'

const usesOf = (kernel: KernelShape) =>
  Effect.map(kernel.invoke(membersInvitations, { org: 'acme' }).pipe(withInvocation(root)), ([invitation]) => invitation?.uses)

describe('the words of a passphrase', () => {
  it('are six list words with 66 bits by default, and read back however they are typed', () => {
    const passphrase = Passphrase.of(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])) ?? ''
    const words = passphrase.split(' ')
    assert.lengthOf(words, 6)
    assert.strictEqual(Passphrase.read(passphrase.toUpperCase().replaceAll(' ', ' - ')), passphrase)
    assert.strictEqual(Passphrase.read(words.map(word => word.slice(0, 4)).join(' ')), passphrase, 'four letters name one word')
  })

  it('come as four to ten words, or ten to sixteen digits shown in groups of four', () => {
    assert.lengthOf((Passphrase.of(new Uint8Array(8), { kind: 'words', length: 4 }) ?? '').split(' '), 4)
    const digits = Passphrase.of(new Uint8Array([0, 1, 2, 250, 3, 4, 5, 6, 7, 8, 19, 255, 100]), { kind: 'digits', length: 10 })
    assert.strictEqual(digits, '0123456789', 'a byte of 250 or more is thrown away, so every digit is equally likely')
    assert.isNull(Passphrase.of(new Uint8Array([1, 2, 255]), { kind: 'digits', length: 10 }), 'too few bytes: the caller draws again')
    assert.strictEqual(Passphrase.shown('0123456789'), '0123 4567 89')
    assert.strictEqual(Passphrase.read('0123 4567-89'), '0123456789')
    assert.strictEqual(Passphrase.tagPart('0123456789'), '0123')
  })

  it('leave links, six-character codes, short digit runs and near words to the other readers', () => {
    assert.isNull(Passphrase.read('7K3M9Q'))
    assert.isNull(Passphrase.read('482913'), 'a six-digit code is a one-time code')
    assert.isNull(Passphrase.read('123456789'), 'nine digits are too few to be a passphrase')
    assert.isNull(Passphrase.read('http://localhost:3000/#join=abc'))
    assert.isNull(Passphrase.read('zoo zoo zoo'), 'three words')
    assert.isNull(Passphrase.read('zoo zoo zoo zoo zoo qqqq'), 'a word not on the list')
  })
})

describe('joining the installation with a passphrase', () => {
  scenario('typing it asks to join; the owner approves; the invitation is spent then, not when typed', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const made = yield* passphraseFor(kernel, invited.invitation.id)
      assert.strictEqual(made.joinUrl, 'http://localhost:3000/join')
      assert.strictEqual(made.cancelled, 0)

      const waiting = yield* waitingOf(kernel, made.passphrase.toUpperCase())
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: waiting.requestId }))._tag, 'Pending', 'a passphrase never signs in alone')
      assert.strictEqual(yield* usesOf(kernel), 0)

      yield* kernel.invoke(membersJoinDecide, { code: waiting.matchCode, decision: 'approve' }).pipe(withInvocation(root))
      const approved = yield* kernel.invoke(webRequestStatus, { requestId: waiting.requestId })
      if (approved._tag !== 'Approved') return assert.fail(`expected Approved, got ${approved._tag}`)
      assert.match(approved.participant.id, /^person:[0-9a-f]{24}$/)
      assert.strictEqual(yield* usesOf(kernel), 1)
    }),
  )

  scenario(
    'a wrong passphrase is refused and spends nothing: the right one still works afterwards',
    kernel =>
      Effect.gen(function* () {
        const invited = yield* invite(kernel)
        const made = yield* passphraseFor(kernel, invited.invitation.id)
        assert.strictEqual(yield* refusalOf(kernel, nearMiss(made.passphrase)), 'WebFailure')
        assert.strictEqual(yield* refusalOf(kernel, stranger), 'WebFailure')
        yield* waitingOf(kernel, made.passphrase)
        assert.strictEqual(yield* usesOf(kernel), 0)
      }),
    slowHashTimeout,
  )

  scenario(
    'a passphrase whose tag finds no row still runs one slow hash, against the decoy, so timing does not tell it apart',
    kernel =>
      Effect.gen(function* () {
        const invited = yield* invite(kernel)
        const made = yield* passphraseFor(kernel, invited.invitation.id)
        const checks: Array<unknown> = []
        const recording = Tracer.make({
          span: options => {
            const span = new Tracer.NativeSpan(options)
            if (options.name === 'web passphrase check') checks.push(span)
            return span
          },
        })
        const decoysOf = (words: string) =>
          Effect.gen(function* () {
            checks.length = 0
            yield* refusalOf(kernel, words).pipe(Effect.provideService(Tracer.Tracer, recording))

            // SAFETY: `recording` builds every span as a `Tracer.NativeSpan`, so each one kept in `checks` is one.
            return checks.map(span => (span as Tracer.NativeSpan).attributes.get('decoy'))
          })
        assert.deepStrictEqual(yield* decoysOf(stranger), [true], 'no row: one check, against the decoy')
        assert.deepStrictEqual(yield* decoysOf(nearMiss(made.passphrase)), [false], 'a row: one check, against its hash')
      }),
    slowHashTimeout,
  )

  scenario(
    'five wrong tries lock one address out, even with the right passphrase; another address still gets in',
    kernel =>
      Effect.gen(function* () {
        const invited = yield* invite(kernel)
        const made = yield* passphraseFor(kernel, invited.invitation.id)
        for (let attempt = 0; attempt < 5; attempt++) yield* refusalOf(kernel, stranger, '198.51.100.1')
        assert.strictEqual(yield* refusalOf(kernel, made.passphrase, '198.51.100.1'), 'WebRateLimited')
        yield* waitingOf(kernel, made.passphrase, '198.51.100.2')
        yield* TestClock.adjust('16 minutes')
        yield* waitingOf(kernel, made.passphrase, '198.51.100.1')
      }),
    slowHashTimeout,
  )

  scenario(
    'ten near misses on one invitation lock that invitation, from any address',
    kernel =>
      Effect.gen(function* () {
        const invited = yield* invite(kernel)
        const made = yield* passphraseFor(kernel, invited.invitation.id)
        for (let attempt = 0; attempt < 10; attempt++) yield* refusalOf(kernel, nearMiss(made.passphrase), `198.51.100.${String(attempt + 10)}`)
        assert.strictEqual(yield* refusalOf(kernel, made.passphrase, '198.51.100.99'), 'WebRateLimited')
        assert.strictEqual(yield* usesOf(kernel), 0, 'a locked invitation is not spent')
      }),
    slowHashTimeout,
  )

  scenario('thirty misses a minute from everywhere lock the door for everyone', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const made = yield* passphraseFor(kernel, invited.invitation.id)
      for (let attempt = 0; attempt < 30; attempt++) yield* refusalOf(kernel, stranger, `192.0.2.${String(attempt + 1)}`)
      assert.strictEqual(yield* refusalOf(kernel, made.passphrase, '192.0.2.200'), 'WebRateLimited')
      yield* TestClock.adjust('61 seconds')
      yield* waitingOf(kernel, made.passphrase, '192.0.2.200')
    }),
  )

  scenario('at most five browsers wait on one invitation at a time', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const made = yield* passphraseFor(kernel, invited.invitation.id)
      for (let browser = 0; browser < 5; browser++) yield* waitingOf(kernel, made.passphrase, `198.51.100.${String(browser + 1)}`)
      assert.strictEqual(yield* refusalOf(kernel, made.passphrase, '198.51.100.50'), 'WebFailure')
    }),
  )

  scenario('a new passphrase replaces the old one and turns away the browsers still waiting', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const first = yield* passphraseFor(kernel, invited.invitation.id)
      const waiting = yield* waitingOf(kernel, first.passphrase)
      const second = yield* passphraseFor(kernel, invited.invitation.id)
      assert.strictEqual(second.cancelled, 1)
      assert.notStrictEqual(second.passphrase, first.passphrase)
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: waiting.requestId }))._tag, 'Denied')
      assert.strictEqual(yield* refusalOf(kernel, first.passphrase, '198.51.100.7'), 'WebFailure', 'the replaced passphrase is dead')
      yield* waitingOf(kernel, second.passphrase, '198.51.100.8')
    }),
  )

  scenario('an expired passphrase is refused', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const made = yield* passphraseFor(kernel, invited.invitation.id)
      yield* TestClock.adjust('61 minutes')
      assert.strictEqual(yield* refusalOf(kernel, made.passphrase), 'WebFailure')
    }),
  )

  scenario('revoking the invitation kills its passphrase', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const made = yield* passphraseFor(kernel, invited.invitation.id)
      yield* kernel.invoke(membersUninvite, { id: invited.invitation.id, confirm: true }).pipe(withInvocation(root))
      assert.strictEqual(yield* refusalOf(kernel, made.passphrase), 'WebFailure')
    }),
  )

  scenario('a guest, another person or an agent cannot make a passphrase or a code', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      // Another person is not the owner; an agent is stopped by the person gate before the owner check.
      for (const [caller, refusal] of [
        [human('friend'), 'WebFailure'],
        [agent('root'), 'OperationDenied'],
        [agent('friend'), 'OperationDenied'],
      ] as const) {
        const phrase = yield* Effect.flip(
          kernel.invoke(webMemberPassphrase, { invitation: invited.invitation.id, ttlSeconds: 3600 }).pipe(withInvocation(caller)),
        )
        assert.strictEqual(phrase._tag, refusal)
        const code = yield* Effect.flip(kernel.invoke(webMemberCode, { invitation: invited.invitation.id }).pipe(withInvocation(caller)))
        assert.strictEqual(code._tag, refusal)
      }
    }),
  )
})

describe('joining the installation with a one-time code', () => {
  scenario('the code joins a new person at once, spends one use, and works once', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const { code } = yield* kernel.invoke(webMemberCode, { invitation: invited.invitation.id }).pipe(withInvocation(root))
      const signedIn = yield* type(kernel, code.toLowerCase())
      assert.match(signedIn.participant.id, /^person:[0-9a-f]{24}$/, 'never the invitation prefix or a numbered guest')
      const rows = yield* kernel.invoke(membersList, { org: 'acme' }).pipe(withInvocation(root))
      assert.isTrue(rows.some(row => row.participant === signedIn.participant.id && row.role === 'friend'))
      assert.strictEqual(yield* usesOf(kernel), 1)

      assert.strictEqual(yield* refusalOf(kernel, code, '198.51.100.3'), 'WebFailure', 'a replayed code is refused')
    }),
  )

  scenario('a code expires after fifteen minutes, and a new one replaces the old', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const first = yield* kernel.invoke(webMemberCode, { invitation: invited.invitation.id }).pipe(withInvocation(root))
      const second = yield* kernel.invoke(webMemberCode, { invitation: invited.invitation.id }).pipe(withInvocation(root))
      if (first.code !== second.code) assert.strictEqual(yield* refusalOf(kernel, first.code), 'WebFailure', 'the replaced code is dead')
      yield* TestClock.adjust('16 minutes')
      assert.strictEqual(yield* refusalOf(kernel, second.code, '198.51.100.4'), 'WebFailure')
    }),
  )

  scenario('a used-up invitation admits nobody by code', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel, 1)
      const first = yield* kernel.invoke(webMemberCode, { invitation: invited.invitation.id }).pipe(withInvocation(root))
      yield* type(kernel, first.code)
      const again = yield* Effect.flip(kernel.invoke(webMemberCode, { invitation: invited.invitation.id }).pipe(withInvocation(root)))
      assert.strictEqual(again._tag, 'WebFailure', 'the one link is used, so no code sits on it')
    }),
  )

  scenario('a revoked invitation has no code', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const { code } = yield* kernel.invoke(webMemberCode, { invitation: invited.invitation.id }).pipe(withInvocation(root))
      yield* kernel.invoke(membersUninvite, { id: invited.invitation.id, confirm: true }).pipe(withInvocation(root))
      assert.strictEqual(yield* refusalOf(kernel, code), 'WebFailure')
    }),
  )
})

describe("members.code and members.passphrase, every channel's way in", () => {
  scenario('the installation owner gets a passphrase and a code for an open invitation', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const made = yield* kernel.invoke(membersPassphrase, { id: invited.invitation.id }).pipe(withInvocation(root))
      assert.strictEqual(made.invitation, invited.invitation.id)
      assert.lengthOf(made.passphrase.split(' '), 6)
      yield* waitingOf(kernel, made.passphrase)
      const shown = yield* kernel.invoke(membersCode, { id: invited.invitation.id }).pipe(withInvocation(root))
      const signedIn = yield* type(kernel, shown.code, '198.51.100.5')
      assert.match(signedIn.participant.id, /^person:/)
    }),
  )

  scenario('a passphrase of ten digits, like a PIN, asks to join as the words do', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const made = yield* kernel.invoke(membersPassphrase, { id: invited.invitation.id, format: { kind: 'digits', length: 10 } }).pipe(withInvocation(root))
      assert.match(made.passphrase, /^\d{4} \d{4} \d{2}$/, 'shown in groups of four')
      const waiting = yield* waitingOf(kernel, made.passphrase.replaceAll(' ', ''))
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: waiting.requestId }))._tag, 'Pending', 'digits never sign in alone either')
      assert.strictEqual(yield* refusalOf(kernel, made.passphrase.slice(0, 11) + (made.passphrase.endsWith('0') ? '1' : '0'), '198.51.100.7'), 'WebFailure')
    }),
  )

  scenario('another person, an agent acting for the owner, or a member cannot make them', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      for (const [caller, refusal] of [
        [human('friend'), 'MembersFailure'],
        [agent('root'), 'OperationDenied'],
      ] as const) {
        const phrase = yield* Effect.flip(kernel.invoke(membersPassphrase, { id: invited.invitation.id }).pipe(withInvocation(caller)))
        assert.strictEqual(phrase._tag, refusal)
        const code = yield* Effect.flip(kernel.invoke(membersCode, { id: invited.invitation.id }).pipe(withInvocation(caller)))
        assert.strictEqual(code._tag, refusal)
      }
    }),
  )

  scenario('a revoked, expired or unknown invitation gets neither', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const unknown = yield* Effect.flip(kernel.invoke(membersPassphrase, { id: 'nope' }).pipe(withInvocation(root)))
      assert.strictEqual('reason' in unknown ? unknown.reason : unknown._tag, 'not-found')
      yield* kernel.invoke(membersUninvite, { id: invited.invitation.id, confirm: true }).pipe(withInvocation(root))
      const revoked = yield* Effect.flip(kernel.invoke(membersCode, { id: invited.invitation.id }).pipe(withInvocation(root)))
      assert.strictEqual('reason' in revoked ? revoked.reason : revoked._tag, 'expired')
    }),
  )
})
