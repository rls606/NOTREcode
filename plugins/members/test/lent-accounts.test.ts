import { assert, describe, it } from '@effect/vitest'
import { type Account, accountsList, accountsSelect, NoAccountAvailable } from '@notrecode/ai-accounts/contracts'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { modelsAccount } from '@notrecode/models/contracts'
import { modelsPayers } from '@notrecode/models/routes-contracts'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { type MembersFailure, membersAdd, membersLend, membersLent, membersRemove, orgsCreate, threadsShare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { database, root, text } from './harness.ts'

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

/**
 * `models.account` and `models.payers` as the models plugin answers them with no account plugin: the `models.accounts`
 * settings, here one owner key `settings-key`, and a pin to any configured id. Every provider call resolves its key here.
 */
const settingsStand = definePlugin({
  id: 'settings-stand',
  version: '0.0.0',
  operations: [modelsAccount, modelsPayers],
  setup: Effect.succeed([
    contribute(modelsAccount).impl({
      name: 'settings',
      run: input => Effect.succeed({ id: input.account ?? 'settings-key', provider: input.provider, apiKey: 'secret:OWNER_KEY' }),
    }),
    contribute(modelsPayers).impl({
      name: 'settings',
      run: () =>
        Effect.succeed(['settings-key', 'key-b'].map(id => ({ id, usable: true, reason: null, until: null, left: null }))),
    }),
  ]),
})

const setUp = Effect.gen(function* () {
  const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), accountsStand, settingsStand])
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

  describe('where the account is finally chosen (security review of c0851749, item 2)', () => {
    const accountFor = (kernel: Effect.Success<typeof setUp>['kernel'], who: Invocation, account?: string) =>
      kernel
        .invoke(modelsAccount, account === undefined ? { provider: 'anthropic', model: 'anthropic/x' } : { provider: 'anthropic', model: 'anthropic/x', account })
        .pipe(withInvocation(who))

    it.effect('nothing lent and only a settings key: the friend is refused the owner key', () =>
      Effect.gen(function* () {
        const { kernel } = yield* setUp
        const refused = yield* Effect.flip(accountFor(kernel, agentFor('fay')))
        assert.strictEqual(refused._tag, 'ModelError')
        assert.include(refused.message, 'notre members lend fay')
        assert.strictEqual((yield* accountFor(kernel, root))?.id, 'settings-key', 'the owner keeps the settings key')
      }).pipe(Effect.provide(database)),
    )

    it.effect('a pin to an account that was not lent is refused, the lent one works, and payers show only the loan', () =>
      Effect.gen(function* () {
        const { kernel } = yield* setUp
        yield* kernel.invoke(membersLend, { participant: 'fay', accounts: ['key-b'] }).pipe(withInvocation(root))
        const pinned = yield* Effect.flip(accountFor(kernel, agentFor('fay'), 'key-a'))
        assert.strictEqual(pinned._tag, 'ModelError')
        assert.include(pinned.message, 'key-a is not lent to fay')
        assert.strictEqual((yield* Effect.flip(accountFor(kernel, agentFor('fay'))))._tag, 'ModelError', 'the settings fallthrough is not lent either')
        assert.strictEqual((yield* accountFor(kernel, agentFor('fay'), 'key-b'))?.id, 'key-b')
        const payers = yield* kernel.invoke(modelsPayers, { provider: 'anthropic' }).pipe(withInvocation(agentFor('fay')))
        assert.deepStrictEqual(
          payers.map(payer => payer.id),
          ['key-b'],
        )
        assert.strictEqual((yield* kernel.invoke(modelsPayers, { provider: 'anthropic' }).pipe(withInvocation(agentFor('max')))).length, 2)
      }).pipe(Effect.provide(database)),
    )
  })

  it.effect('someone who was never a member nor a guest finds no account and reads how to be invited (review 784afe7c item 2)', () =>
    Effect.gen(function* () {
      const { kernel, select } = yield* setUp
      const paid = yield* Effect.flip(kernel.invoke(modelsAccount, { provider: 'anthropic', model: 'anthropic/x' }).pipe(withInvocation(agentFor('zed'))))
      assert.include(paid.message, 'zed is not a member of this installation')
      assert.include(paid.message, 'notre members invite')
      const refused = yield* Effect.flip(select(person('zed')))
      assert.strictEqual(refused._tag, 'NoAccountAvailable')
      if (refused._tag === 'NoAccountAvailable') assert.include(refused.hint, 'notre members invite')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a removed friend: their trigger fires into a refusal, and adding them again revives no loan or share (review item 3)', () =>
    Effect.gen(function* () {
      const { kernel, select } = yield* setUp
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Shared with fay' }).pipe(withInvocation(root))
      yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'fay', rights: ['read', 'queue'] }).pipe(withInvocation(root))
      yield* kernel.invoke(membersLend, { participant: 'fay', accounts: ['key-b'] }).pipe(withInvocation(root))
      yield* kernel.invoke(membersRemove, { org: 'acme', participant: 'fay', confirm: true }).pipe(withInvocation(root))

      // How a trigger fires (TriggerIdentity.invocation): its own automation identity, on behalf of the person who made it.
      const fire: Invocation = {
        participant: { id: 'trigger:t1', kind: 'automation', onBehalfOf: { id: 'fay', kind: 'human' } },
        scope: { thread: thread.id },
        correlationId: 'trigger:t1:f1',
      }
      const sent = yield* Effect.exit(kernel.invoke(messagesSend, { thread: thread.id, parts: [text('go')] }).pipe(withInvocation(fire)))
      assert.isFalse(sent._tag === 'Success', 'the old share does not let the trigger send')
      const paid = yield* Effect.flip(kernel.invoke(modelsAccount, { provider: 'anthropic', model: 'anthropic/x' }).pipe(withInvocation(fire)))
      assert.include(paid.message, 'not a member of this installation')
      assert.strictEqual((yield* Effect.flip(select(fire)))._tag, 'NoAccountAvailable', 'no account of any kind pays for them')

      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'fay', role: 'friend' }).pipe(withInvocation(root))
      const again = yield* Effect.flip(select(agentFor('fay')))
      assert.strictEqual(again._tag, 'NoAccountAvailable')
      if (again._tag === 'NoAccountAvailable') assert.include(again.hint, 'Nothing is lent to fay', 'the loan did not come back')
      assert.deepStrictEqual(yield* kernel.invoke(membersLent, {}).pipe(withInvocation(root)), [])
    }).pipe(Effect.provide(database)),
  )
})
