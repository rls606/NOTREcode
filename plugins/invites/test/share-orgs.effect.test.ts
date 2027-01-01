// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Popover, PopoverEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'
import { LoadShare, RunShareChange, roleChoicesFor, ShareMessage, shareComponent } from '../src/ui/share.ts'

/**
 * Invite by name also offers the caller's teams (multiplayer D73): typing "back" suggests "Backend · 4 members", and
 * picking it shares the thread with every member of Backend, at most as a commenter, with no link minted.
 */

const now = 1_796_490_000_000

const manager = {
  thread: 't1',
  org: 'acme',
  visibility: 'shared' as const,
  approvals: 'everyone' as const,
  createdBy: 'local',
  rights: ['read' as const, 'comment' as const, 'queue' as const, 'steer' as const, 'approve' as const, 'manage' as const],
  mayShare: true,
  enforced: true,
  grants: [],
}

const orgs = [
  { id: 'acme', name: 'Acme', members: 9 },
  { id: 'backend', name: 'Backend', members: 4 },
  { id: 'design', name: 'Design', members: 1 },
]

const loaded = ShareMessage.Loaded({
  threadId: 't1',
  access: manager,
  invites: [],
  names: { local: 'Sam', 'org:backend': 'Backend' },
  now,
  reach: { origin: 'https://studio.example.com', running: false, tunnel: false, provider: 'none', usable: [], why: null },
  orgs,
})

const pressed = PopoverEvents.RequestedOpen({ triggerId: 'share-open', reason: 'trigger-press' })
const name = Locator.attr('data-share', 'invite-name')
const suggestion = (org: string) => Locator.attr('data-org', org)

const openSheet = Effect.gen(function* () {
  const s = yield* HtmlScene.make(shareComponent, {})
  s.resolve(LoadShare, loaded)
  s.childEmit(Popover, 'share', pressed)
  s.resolve(LoadShare, loaded)

  return s
})

describe('Share › Invite by name suggests the caller’s teams', () => {
  it.effect('scene: typing a team’s name offers it with its member count; picking it shares with the team', () =>
    Effect.gen(function* () {
      const s = yield* openSheet
      s.expect(Locator.attr('data-share', 'org-suggestions')).toBeAbsent()

      s.type(name, 'back')
      s.expect(suggestion('backend')).toHaveText('Backend · 4 members')
      s.expect(suggestion('acme')).toBeAbsent()
      s.expect(suggestion('design')).toBeAbsent()

      s.click(suggestion('backend'))
      s.expectExact(RunShareChange.make({ change: { _tag: 'Org', thread: 't1', org: 'backend', label: 'Backend', role: 'commenter' } }))
      s.resolve(RunShareChange, ShareMessage.Changed({ notice: 'Shared with Backend: every member can comment.' }))
      s.resolve(
        LoadShare,
        ShareMessage.Loaded({
          ...loaded,
          access: { ...manager, grants: [{ participant: 'org:backend', rights: ['read', 'comment'], grantedBy: 'local', at: 2 }] },
        }),
      )

      s.expect(name).toHaveValue('')
      s.expect(Locator.attr('data-share', 'notice')).toHaveText('Shared with Backend: every member can comment.')
      s.expect(Locator.attr('data-share-person', 'org:backend')).toHaveText(/Backend/)
      // A team already sharing the thread is not offered again.
      s.type(name, 'back')
      s.expect(Locator.attr('data-share', 'org-suggestions')).toBeAbsent()
    }),
  )

  it.effect('scene: a team is never granted more than Comment, whatever role is picked', () =>
    Effect.gen(function* () {
      const s = yield* openSheet
      s.childEmit(SelectField, 'invite-role', SelectFieldEvents.Changed({ value: 'member' }))
      s.type(name, 'des')
      s.expect(suggestion('design')).toHaveText('Design · 1 member')
      s.click(suggestion('design'))
      s.expectExact(RunShareChange.make({ change: { _tag: 'Org', thread: 't1', org: 'design', label: 'Design', role: 'commenter' } }))
      s.resolve(RunShareChange, ShareMessage.ChangeFailed({ message: 'Forbidden. Try again.' }))
      s.expect(Locator.attr('role', 'alert')).toHaveText('Forbidden. Try again.')
    }),
  )

  it('a team’s row offers View and Comment, never Prompt agents; a person’s keeps every role', () => {
    assert.deepStrictEqual(
      roleChoicesFor('org:backend').map(option => option.value),
      ['viewer', 'commenter'],
    )
    assert.deepStrictEqual(
      roleChoicesFor('bea').map(option => option.value),
      ['viewer', 'commenter', 'member'],
    )
    assert.deepStrictEqual(
      roleChoicesFor('guest:inv_lee:*').map(option => option.value),
      ['viewer', 'commenter', 'member'],
    )
  })

  it.effect('scene: a viewer pick shares as viewer', () =>
    Effect.gen(function* () {
      const s = yield* openSheet
      s.childEmit(SelectField, 'invite-role', SelectFieldEvents.Changed({ value: 'viewer' }))
      s.type(name, 'acme')
      s.click(suggestion('acme'))
      s.expectExact(RunShareChange.make({ change: { _tag: 'Org', thread: 't1', org: 'acme', label: 'Acme', role: 'viewer' } }))
      s.resolve(RunShareChange, ShareMessage.Changed({ notice: 'Shared with Acme: every member can view.' }))
      s.resolve(LoadShare, loaded)
    }),
  )
})
