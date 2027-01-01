import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Exit } from 'effect'
import { membersAdmit, membersInvite, orgsCreate, orgsProjectsAdd } from '../src/contracts.ts'
import { type MembersPluginOptions } from '../src/plugin.ts'
import { Policy, emptySnapshot, type DecideOptions, friendWallHint } from '../src/policy.ts'
import { database, membersKernel, root, text } from './harness.ts'

const friend: Invocation = { participant: { id: 'person:fay00001', kind: 'human' }, scope: {}, correlationId: 'fay' }

const reasonOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return assert.fail('expected a refusal')
  return JSON.stringify(exit.cause)
}

/** A friend admitted to project web of acme, and a thread of that project the owner made. */
const setUp = (options: MembersPluginOptions) =>
  Effect.gen(function* () {
    const kernel = yield* membersKernel(options)
    yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
    yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'web' }).pipe(withInvocation(root))
    const invited = yield* kernel.invoke(membersInvite, { org: 'acme', projects: ['web'] }).pipe(withInvocation(root))
    yield* kernel.invoke(membersAdmit, { invitation: invited.invitation.id, participant: friend.participant.id }).pipe(withInvocation(root))
    const thread = yield* kernel.invoke(threadsCreate, { title: 'Web thread', project: 'web' }).pipe(withInvocation(root))
    const send = kernel.invoke(messagesSend, { thread: thread.id, parts: [text('go')] }).pipe(withInvocation(friend), Effect.exit)
    return { send }
  })

describe('the strict machine wall', () => {
  it.effect('members.friendAgents on without an enforced sandbox still refuses a friend agent call, naming tools.sandbox', () =>
    Effect.gen(function* () {
      const { send } = yield* setUp({ friendAgents: true })
      const reason = reasonOf(yield* send)
      assert.include(reason, 'tools.sandbox', 'the refusal names the setting that lifts it')
      assert.include(reason, 'enforce')
    }).pipe(Effect.provide(database)),
  )

  it.effect('members.friendAgents on with the sandbox enforced lets a friend start an agent', () =>
    Effect.gen(function* () {
      const { send } = yield* setUp({ friendAgents: true, sandboxEnforced: true })
      assert.isTrue(Exit.isSuccess(yield* send))
    }).pipe(Effect.provide(database)),
  )

  it.effect('an enforced sandbox alone gives a friend nothing: members.friendAgents stays off by default', () =>
    Effect.gen(function* () {
      const { send } = yield* setUp({ sandboxEnforced: true })
      const reason = reasonOf(yield* send)
      assert.notInclude(reason, 'tools.sandbox', 'off is the owner choice, not the wall')
    }).pipe(Effect.provide(database)),
  )

  it('keeps the friend ceiling behind the wall: never approves, never shares, and its own thread gives no creator bypass', () => {
    const base: DecideOptions = {
      snapshot: {
        ...emptySnapshot,
        orgs: [{ id: 'acme', name: 'Acme', isDefault: true, createdBy: 'root', createdAt: 0 }],
        memberships: [
          { org: 'acme', participant: 'fay', name: null, source: 'token', role: 'friend', project: null, reportsTo: null, addedBy: 'root', addedAt: 0 },
        ],
      },
      subject: 'fay',
      installationOwners: new Set(['root']),
      operation: 'messages.send',
      right: 'queue',
      thread: { id: 't1', project: null, createdBy: 'fay' },
      project: null,
      defaultVisibility: 'shared',
      friendAgents: 'walled',
    }
    const sent = Policy.decide(base)
    assert.isFalse(sent.allowed, 'its own thread does not lift the wall')
    if (!sent.allowed) assert.include(sent.reason, friendWallHint)
    assert.isFalse(Policy.decide({ ...base, operation: 'runs.approve', right: 'approve' }).allowed)
    const shared = Policy.decide({ ...base, operation: 'threads.share', right: 'manage' })
    assert.isFalse(shared.allowed)
    if (!shared.allowed) assert.notInclude(shared.reason, 'tools.sandbox', 'sharing is never a friend right, wall or not')
    assert.isTrue(Policy.decide({ ...base, operation: 'comments.add', right: 'comment' }).allowed, 'a walled friend still comments')
  })
})
