import { assert, describe, it } from '@effect/vitest'
import { type Account, accountsList, accountsSelect, NoAccountAvailable } from '@notrecode/ai-accounts/contracts'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsPlugin } from '@notrecode/threads'
import { Effect } from 'effect'
import { type MembersFailure, membersAdd, membersLend, membersLent, orgsCreate } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { database, root } from './harness.ts'

const person = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: id })
/** An agent turn run for a person: the call acts for them. */
const agentFor = (id: string): Invocation => ({
  participant: { id: 'agent-1', kind: 'agent', onBehalfOf: { id, kind: 'human' } },
  scope: {},
  correlationId: `agent-${id}`,
})

const account = (id: string): Account => ({
  id,
  kind: 'api',
  displayName: id,
  host: 'local',
  profileDir: null,
  secret: null,
  provider: 'anthropic',
  enabled: true,
  priority: 0,
  labels: [],
  allowExtraUsage: false,
  createdAt: 0,
})

/** The accounts plugin's two operations this rule reaches, answering from two API keys: the first not excluded wins. */
const accountsStand = definePlugin({
  id: 'accounts-stand',
  version: '0.0.0',
  operations: [accountsSelect, accountsList],
  setup: Effect.succeed([
    contribute(accountsList).impl({
      name: 'two-keys',
      run: () => Effect.succeed([account('key-a'), account('key-b')].map(one => ({ account: one, auth: null, quota: null, readDueAt: null }))),
    }),
    contribute(accountsSelect).impl({
      name: 'first-left',
      run: input => {
        const left = ['key-a', 'key-b'].filter(id => !(input.exclude ?? []).includes(id))
        return left[0] === undefined
          ? Effect.fail(new NoAccountAvailable({ kind: input.kind, skipped: [], hint: 'none left' }))
          : Effect.succeed({ account: account(left[0]), strategy: 'priority', by: 'ranked' as const, alternatives: left.slice(1), skipped: [] })
      },
    }),
  ]),
})

const setUp = Effect.gen(function* () {
  const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), accountsStand])
  yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'fay', role: 'friend' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'max', role: 'member' }).pipe(withInvocation(root))
  const select = (who: Invocation) => kernel.invoke(accountsSelect, { kind: 'api', provider: 'anthropic' }).pipe(withInvocation(who))
  return { kernel, select }
})

const why = (error: { readonly _tag: string; readonly reason?: MembersFailure['reason'] }) => error.reason ?? error._tag

describe('accounts lent to a friend', () => {
  it.effect('lends nothing until the owner picks: a friend agent finds no account and reads the command that lends one', () =>
    Effect.gen(function* () {
      const { select } = yield* setUp
      const refused = yield* Effect.flip(select(agentFor('fay')))
      assert.strictEqual(refused._tag, 'NoAccountAvailable')
      if (refused._tag === 'NoAccountAvailable') assert.include(refused.hint, 'notre members lend fay')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a friend runs only on the accounts lent to them; the owner and a member are not narrowed', () =>
    Effect.gen(function* () {
      const { kernel, select } = yield* setUp
      const lent = yield* kernel.invoke(membersLend, { participant: 'fay', accounts: ['key-b'] }).pipe(withInvocation(root))
      assert.deepStrictEqual(
        lent.map(row => row.account),
        ['key-b'],
      )
      assert.strictEqual((yield* select(agentFor('fay'))).account.id, 'key-b', 'the friend gets the lent key, not the first one')
      assert.strictEqual((yield* select(root)).account.id, 'key-a', 'the owner keeps every account')
      assert.strictEqual((yield* select(agentFor('max'))).account.id, 'key-a', 'a member is not narrowed by lending')

      yield* kernel.invoke(membersLend, { participant: 'fay', accounts: [] }).pipe(withInvocation(root))
      assert.strictEqual((yield* Effect.flip(select(agentFor('fay'))))._tag, 'NoAccountAvailable', 'an empty list takes the loan back')
      assert.deepStrictEqual(yield* kernel.invoke(membersLent, {}).pipe(withInvocation(root)), [])
    }).pipe(Effect.provide(database)),
  )

  it.effect('only the installation owner lends or reads the loans: never a friend, a member or an agent', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setUp
      for (const who of [person('fay'), person('max')]) {
        const refused = yield* Effect.flip(kernel.invoke(membersLend, { participant: 'fay', accounts: ['key-a'] }).pipe(withInvocation(who)))
        assert.strictEqual(why(refused), 'forbidden')
        assert.strictEqual(why(yield* Effect.flip(kernel.invoke(membersLent, {}).pipe(withInvocation(who)))), 'forbidden')
      }
      const agent = yield* Effect.flip(kernel.invoke(membersLend, { participant: 'fay', accounts: ['key-a'] }).pipe(withInvocation(agentFor('root'))))
      assert.strictEqual(why(agent), 'forbidden', 'an agent acting for the owner may not lend: handing out an account is the owner’s own act')
      assert.deepStrictEqual(yield* kernel.invoke(membersLent, {}).pipe(withInvocation(root)), [], 'nothing was lent by the refused calls')
    }).pipe(Effect.provide(database)),
  )
})
