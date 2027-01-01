import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandParams } from '@notrecode/web-plugin'
import { Effect, Fiber, Layer, Stream } from 'effect'
import { audienceLabel } from '../src/audience.ts'
import type { ThreadAccess } from '../src/contracts.ts'
import { AudienceBadgeMessage, HeaderAudienceNoDeps, LoadBadge, RowAudienceNoDeps } from '../src/ui/audience-badge.ts'
import { audienceChanged, ownThreadChanges } from '@notrecode/web-plugin/audience-signal'
import { ComposerAudienceMessage, ComposerAudienceNoDeps, KeepPrivate, LoadAudience, shownOf } from '../src/ui/composer-audience.ts'
import { composerAudience, headerAudience, rowAudience } from '../src/ui-metadata.ts'

/**
 * Who a thread reaches, in the composer before its first message, in its header and on its row (multiplayer D71, D74).
 * Every text comes from `audienceLabel`, so the three never disagree.
 */

const base: ThreadAccess = {
  thread: 't1',
  org: 'acme',
  visibility: 'shared',
  approvals: 'everyone',
  createdBy: 'alice',
  grants: [],
  rights: ['read', 'comment', 'queue', 'steer', 'approve', 'manage'],
  enforced: true,
  entries: [{ subject: 'alice', rights: ['read', 'manage'], source: 'owner' }],
}

const ruled: ThreadAccess = {
  ...base,
  grants: [{ participant: 'org:backend', rights: ['read', 'comment'], grantedBy: 'root', at: 1, via: 'project-rule' }],
  entries: [
    { subject: 'alice', rights: ['read', 'manage'], source: 'owner' },
    { subject: 'org:backend', rights: ['read', 'comment'], source: 'project-rule', org: 'backend', name: 'Backend' },
    { subject: 'org:acme', rights: ['read'], source: 'organization', org: 'acme', name: 'Acme' },
  ],
}

const kept: ThreadAccess = {
  ...base,
  visibility: 'private',
  grants: [],
  keptPrivate: true,
  entries: [{ subject: 'alice', rights: ['read', 'manage'], source: 'owner' }],
}

const keepPrivate = Locator.attr('data-members-action', 'keep-private')
const label = Locator.attr('data-part', 'audience-label')

describe('audienceLabel: one text for every place a thread’s audience shows', () => {
  it('names the teams a rule shared with, else Private, else the organization; nothing without one', () => {
    assert.deepInclude(audienceLabel(ruled), { kind: 'rule', label: 'Backend · via project rule', composer: 'Shared with Backend', row: 'via project rule' })
    assert.deepInclude(audienceLabel(kept), { kind: 'private', label: 'Private', composer: 'Private', row: '' })
    assert.match(audienceLabel(kept).detail, /not share this thread again/)
    const open = audienceLabel({
      ...base,
      entries: [...(base.entries ?? []), { subject: 'org:acme', rights: ['read'], source: 'organization', org: 'acme', name: 'Acme' }],
    })
    assert.deepInclude(open, { kind: 'organization', label: 'Organization', composer: 'Shared with Acme', row: '' })
    assert.deepInclude(audienceLabel({ ...base, enforced: false }), { kind: 'local', label: '', composer: '', row: '' })
  })
})

describe('the composer says who a new thread reaches and offers Keep private', () => {
  it.effect('scene: "Shared with Backend · Keep private", and after it "Private"', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ComposerAudienceNoDeps, {})
      s.resolve(LoadAudience, ComposerAudienceMessage.Loaded({ shown: shownOf(ruled) }))

      s.expect(Locator.attr('data-composer-audience', 'rule')).toExist()
      s.expect(label).toHaveText('Shared with Backend')
      s.expect(keepPrivate).toHaveText('Keep private')

      s.click(keepPrivate)
      s.expectExact(KeepPrivate.make())
      s.resolve(KeepPrivate, ComposerAudienceMessage.Kept({ shown: shownOf(kept) }))

      s.expect(Locator.attr('data-composer-audience', 'private')).toExist()
      s.expect(label).toHaveText('Private')
      s.expect(keepPrivate).toBeAbsent()
    }),
  )

  it.effect('scene: a thread with no rule reads "Private" and offers nothing to press', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ComposerAudienceNoDeps, {})
      s.resolve(LoadAudience, ComposerAudienceMessage.Loaded({ shown: shownOf({ ...base, visibility: 'private' }) }))
      s.expect(label).toHaveText('Private')
      s.expect(keepPrivate).toBeAbsent()
    }),
  )

  it.effect('scene: only someone who decides the thread’s access sees Keep private', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ComposerAudienceNoDeps, {})
      s.resolve(LoadAudience, ComposerAudienceMessage.Loaded({ shown: shownOf({ ...ruled, rights: ['read', 'comment'] }) }))
      s.expect(label).toHaveText('Shared with Backend')
      s.expect(keepPrivate).toBeAbsent()
    }),
  )

  it.effect('scene: a refused Keep private says so and keeps the button', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ComposerAudienceNoDeps, {})
      s.resolve(LoadAudience, ComposerAudienceMessage.Loaded({ shown: shownOf(ruled) }))
      s.click(keepPrivate)
      s.resolve(KeepPrivate, ComposerAudienceMessage.Failed({ message: 'Could not keep this thread private (forbidden).' }))
      s.expect(Locator.attr('role', 'alert')).toHaveText('Could not keep this thread private (forbidden).')
      s.expect(keepPrivate).toExist()
    }),
  )

  it.effect('scene: a thread with a message, or no organization, draws nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ComposerAudienceNoDeps, {})
      s.resolve(LoadAudience, ComposerAudienceMessage.Loaded({ shown: null }))
      s.expect(Locator.attr('data-composer-audience', 'none')).toExist()
      s.expect(label).toBeAbsent()
    }),
  )
})

describe('the header and row chips', () => {
  it.effect('scene: the header names the team and the rule; the row only the rule', () =>
    Effect.gen(function* () {
      const audience = audienceLabel(ruled)
      const badge = { kind: audience.kind, label: audience.label, row: audience.row, detail: audience.detail }
      const header = yield* HtmlScene.make(HeaderAudienceNoDeps, {})
      header.resolve(LoadBadge, AudienceBadgeMessage.Loaded({ badge }))
      header.expect(Locator.attr('data-audience', 'rule')).toHaveText('Backend · via project rule')
      const row = yield* HtmlScene.make(RowAudienceNoDeps, {})
      row.resolve(LoadBadge, AudienceBadgeMessage.Loaded({ badge }))
      row.expect(Locator.attr('data-audience', 'rule')).toHaveText('via project rule')
    }),
  )

  it.effect('scene: Keep private on this page makes the thread’s header read again and drop the rule; Private is the reach chip’s to say', () =>
    Effect.gen(function* () {
      const badgeOf = (access: ThreadAccess) => {
        const audience = audienceLabel(access)
        return { kind: audience.kind, label: audience.label, row: audience.row, detail: audience.detail }
      }
      const header = yield* HtmlScene.make(HeaderAudienceNoDeps, {})
      header.resolve(LoadBadge, AudienceBadgeMessage.Loaded({ badge: badgeOf(ruled) }))
      header.expect(Locator.attr('data-audience', 'rule')).toHaveText('Backend · via project rule')
      header.subscription('audience', AudienceBadgeMessage.Changed())
      header.resolve(LoadBadge, AudienceBadgeMessage.Loaded({ badge: badgeOf(kept) }))
      header.expect(Locator.attr('data-audience', 'none')).toHaveAttribute('hidden', '')
    }),
  )

  it.effect('the page’s signal reaches only the chips of the thread it names, and only while they are drawn', () =>
    Effect.gen(function* () {
      const heard = yield* ownThreadChanges.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.provide(Layer.succeed(IslandParams, IslandParams.of({ threadId: 't1' }))),
        Effect.forkChild,
      )
      yield* Effect.yieldNow
      yield* audienceChanged('t2')
      yield* audienceChanged('t1')
      assert.strictEqual((yield* Fiber.join(heard)).length, 1)
      // The stream that ended took its listener with it, so a later change has nobody to tell.
      yield* audienceChanged('t1')
    }),
  )

  it.effect('scene: a header the rule did not share stays quiet, Private or Organization alike', () =>
    Effect.gen(function* () {
      for (const access of [kept, base]) {
        const audience = audienceLabel(access)
        const header = yield* HtmlScene.make(HeaderAudienceNoDeps, {})
        header.resolve(
          LoadBadge,
          AudienceBadgeMessage.Loaded({ badge: { kind: audience.kind, label: audience.label, row: audience.row, detail: audience.detail } }),
        )
        header.expect(Locator.attr('data-audience', 'none')).toExist()
      }
    }),
  )

  it.effect('scene: a row the rule did not share stays quiet', () =>
    Effect.gen(function* () {
      const audience = audienceLabel(kept)
      const row = yield* HtmlScene.make(RowAudienceNoDeps, {})
      row.resolve(LoadBadge, AudienceBadgeMessage.Loaded({ badge: { kind: audience.kind, label: audience.label, row: audience.row, detail: audience.detail } }))
      row.expect(Locator.attr('data-audience', 'none')).toExist()
    }),
  )

  it('are slot items of the members plugin, drawn by its own islands', () => {
    assert.deepInclude(composerAudience, { slot: 'thread.composer.dock', source: { _tag: 'Island', module: '@notrecode/members/ui/composer-audience' } })
    assert.deepInclude(headerAudience, { slot: 'thread.header.lead', source: { _tag: 'Island', module: '@notrecode/members/ui/header-audience' } })
    assert.deepInclude(rowAudience, { slot: 'thread.row.badges', source: { _tag: 'Island', module: '@notrecode/members/ui/row-audience' } })
  })
})
