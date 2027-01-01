import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Exit } from 'effect'
import { membersAdmit, membersInvite, orgsCreate, orgsProjectsAdd } from '../src/contracts.ts'
import { type MembersPluginOptions } from '../src/plugin.ts'
import { Policy, emptySnapshot, type DecideOptions, friendAgentsOffHint, friendWallHint } from '../src/policy.ts'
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

  describe('a thread grant never lifts the wall (security review of c0851749, item 1)', () => {
    /** The owner's private thread, shared with the friend as `--with` does (read and queue), plus an `org:acme` grant of every right. */
    const sharedWith = (grantee: string, rights: DecideOptions['right'][]): DecideOptions => ({
      snapshot: {
        ...emptySnapshot,
        orgs: [{ id: 'acme', name: 'Acme', isDefault: true, createdBy: 'root', createdAt: 0 }],
        memberships: [
          { org: 'acme', participant: 'fay', name: null, source: 'token', role: 'friend', project: null, reportsTo: null, addedBy: 'root', addedAt: 0 },
        ],
        threads: new Map([
          [
            't1',
            {
              visibility: 'private',
              grants: [{ participant: grantee, rights: rights.flatMap(right => (right === undefined ? [] : [right])), grantedBy: 'root', at: 0 }],
            },
          ],
        ]),
      },
      subject: 'fay',
      installationOwners: new Set(['root']),
      operation: 'messages.send',
      right: 'queue',
      thread: { id: 't1', project: null, createdBy: 'root' },
      project: null,
      defaultVisibility: 'shared',
    })

    it('a read-and-queue grant runs nothing while friend agents are off, and the refusal says they are off', () => {
      const base = sharedWith('fay', ['read', 'queue'])
      const sent = Policy.decide({ ...base, friendAgents: false })
      assert.isFalse(sent.allowed)
      if (!sent.allowed) {
        assert.include(sent.reason, friendAgentsOffHint)
        assert.notInclude(sent.reason, 'tools.sandbox')
      }
    })

    it('with friend agents on and the sandbox off it is the wall that refuses, naming the sandbox', () => {
      const sent = Policy.decide({ ...sharedWith('fay', ['read', 'queue']), friendAgents: 'walled' })
      assert.isFalse(sent.allowed)
      if (!sent.allowed) assert.include(sent.reason, friendWallHint)
    })

    it('only friend agents on with the sandbox enforced lets the grant start an agent', () => {
      assert.isTrue(Policy.decide({ ...sharedWith('fay', ['read', 'queue']), friendAgents: true }).allowed)
    })

    it('read and comment through a grant still work on a private thread, wall up', () => {
      const base = { ...sharedWith('fay', ['read', 'comment']), friendAgents: false }
      assert.isTrue(Policy.decide({ ...base, operation: 'threads.get', right: 'read' }).allowed)
      assert.isTrue(Policy.decide({ ...base, operation: 'comments.add', right: 'comment' }).allowed)
    })

    it('no grant, personal or through the organization, makes a friend approve, edit or share', () => {
      for (const grantee of ['fay', 'org:acme']) {
        const base = { ...sharedWith(grantee, ['read', 'comment', 'queue', 'steer', 'approve', 'edit', 'manage']), friendAgents: true as const }
        assert.isFalse(Policy.decide({ ...base, operation: 'runs.approve', right: 'approve' }).allowed, `${grantee}: approve`)
        assert.isFalse(Policy.decide({ ...base, operation: 'threads.share', right: 'manage' }).allowed, `${grantee}: share`)
        assert.deepStrictEqual(
          Policy.threadRights({ ...base, thread: { id: 't1', project: null, createdBy: 'root' } }).filter(right => right === 'approve' || right === 'manage' || right === 'edit'),
          [],
          `${grantee}: threads.access shows no approve, edit or manage`,
        )
      }
    })

    it('an org grant runs nothing for a friend while the wall is up', () => {
      const sent = Policy.decide({ ...sharedWith('org:acme', ['read', 'queue']), friendAgents: 'walled' })
      assert.isFalse(sent.allowed)
    })
  })
})
