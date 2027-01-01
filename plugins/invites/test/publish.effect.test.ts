// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Scene } from '@effect/ui/testing'
import { Popover, PopoverEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import type { ShareLink, SharePreview } from '@notrecode/share-links/contracts'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect, Schema } from 'effect'
import {
  CopyPublished,
  DownloadPage,
  GenerateSummary,
  LoadPublish,
  MakePublishQr,
  PreviewPublish,
  PublishMessage,
  PublishPage,
  ResetPage,
  RevokePage,
  publishComponent,
} from '../src/ui/publish.ts'
import { LoadShare, ShareMessage, shareComponent } from '../src/ui/share.ts'
import { publishFromCommand, publishFromMessage } from '../src/ui-metadata.ts'

// Whether a node's class attribute carries every class of one kit button, so the test names the button it means.
const wears = (classAttr: string | undefined, button: string) => {
  const worn = new Set((classAttr ?? '').split(' '))
  return button.split(' ').every(name => worn.has(name))
}

/**
 * Share's Publish tab (multiplayer M23): Whole | Range | Summary, the preview exactly as the server would serve it with
 * what redaction replaced marked and counted, a Hide per message, an expiry (7 days unless picked; Never only where the
 * server allows it), Publish & copy, Download (which cannot be revoked), and this thread's public pages with Revoke. When
 * public pages are off, or `publicPages` keeps them from this person, the tab says so and who can change it.
 */

const now = 1_796_490_000_000
const secretLine = 'Using key [REDACTED:api-key] from ~/work/app'
const secretAt = secretLine.indexOf('[REDACTED')
const pathAt = secretLine.indexOf('~/work')

const outline = [
  { seq: 1, id: 'm1', author: 'Sam', at: now - 4_000, excerpt: 'Deploy the staging box' },
  { seq: 2, id: 'm2', author: 'agent', at: now - 3_000, excerpt: 'Using key [REDACTED:api-key] from ~/work/app' },
  { seq: 3, id: 'm3', author: 'Sam', at: now - 2_000, excerpt: 'Now roll it out' },
  { seq: 4, id: 'm4', author: 'agent', at: now - 1_000, excerpt: 'Rolled out to 3 regions' },
]

const allowed = { publish: 'allowed' as const, never: false, defaultExpiryDays: 7 }

const previewOf = (seqs: ReadonlyArray<number>, over: Partial<SharePreview> = {}): SharePreview => {
  const entries = outline
    .filter(entry => seqs.includes(entry.seq))
    .map(entry => ({ seq: entry.seq, author: entry.author, at: entry.at, lines: [entry.seq === 2 ? secretLine : entry.excerpt] }))
  const index = entries.findIndex(entry => entry.seq === 2)
  return {
    entries,
    secrets: index === -1 ? 0 : 1,
    paths: index === -1 ? 0 : 1,
    spans:
      index === -1
        ? []
        : [
            { entry: index, line: 0, start: secretAt, end: secretAt + '[REDACTED:api-key]'.length, kind: 'secret' },
            { entry: index, line: 0, start: pathAt, end: pathAt + 1, kind: 'path' },
          ],
    label: null,
    outline,
    policy: allowed,
    ...over,
  }
}

const page = (id: string, over: Partial<ShareLink> = {}): ShareLink => ({
  id,
  thread: 't1',
  mode: 'snapshot',
  include: 'text',
  protected: false,
  createdBy: { id: 'local', kind: 'human' },
  createdAt: now - 3_600_000,
  expiresAt: now + 6 * 24 * 3_600_000,
  revokedAt: null,
  views: 3,
  lastViewedAt: now - 60_000,
  scope: { kind: 'range', fromSeq: 2, toSeq: 4 },
  ...over,
})

const whole = PublishMessage.Loaded({ preview: previewOf([1, 2, 3, 4]), links: [], now, mode: 'whole', fromSeq: 1, toSeq: 4 })
const fromSecond = PublishMessage.Loaded({ preview: previewOf([2, 3, 4]), links: [page('sl_1')], now, mode: 'range', fromSeq: 2, toSeq: 4 })

const at = (marker: string) => Locator.attr('data-publish', marker)
const entry = (seq: number) => Locator.attr('data-publish-entry', String(seq))

const openTab = (from: string | null, loaded: PublishMessage) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(publishComponent, { threadId: 't1', from })
    s.expectHas(LoadPublish.make({ thread: 't1', from }))
    s.resolve(LoadPublish, loaded)

    return s
  })

/** The props a child was declared with, found by its key (a scene runs no child). */
const childProps = (view: Parameters<typeof Scene.children>[0], key: string) => Scene.children(view).find(child => child.key === key)?.props

const SelectProps = Schema.Struct({ value: Schema.String, options: Schema.Array(Schema.Struct({ value: Schema.String })) })
const selectProps = (view: Parameters<typeof Scene.children>[0], key: string) => Schema.decodeUnknownSync(SelectProps)(childProps(view, key))

describe('Publish', () => {
  it('is reached from a message’s menu: "Share from here" sends the page event Share listens for, and nothing else', () => {
    assert.strictEqual(publishFromMessage.menu, 'message')
    assert.strictEqual(publishFromMessage.command, publishFromCommand.id)
    assert.deepStrictEqual(publishFromMessage.input, { threadId: '{threadId}', messageId: '{messageId}' })
    assert.deepStrictEqual(publishFromCommand.run, {
      _tag: 'PageEvent',
      event: 'notre:share-publish',
      input: { threadId: '{input.threadId}', messageId: '{input.messageId}' },
    })
    assert.strictEqual(publishFromCommand.authority, 'human')
  })

  it.effect('a failed first read says why, and nothing still says the thread is being read', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(publishComponent, { threadId: 't1', from: null })
      s.expect(Locator.attr('data-publish-loading')).toHaveAttribute('aria-label', 'Reading the thread…')
      s.resolve(LoadPublish, PublishMessage.Failed({ message: 'boom' }))
      s.expect(HtmlLocator.role('alert')).toHaveText(/^Couldn’t read the thread\. Nothing was published\.\s*Boom\.\s*Retry$/u)
      s.expect(Locator.attr('data-publish-loading')).toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Retry' })).expectExact(LoadPublish.make({ thread: 't1', from: null }))
      s.expect(Locator.attr('data-publish-loading')).toHaveAttribute('aria-label', 'Reading the thread…')
      s.resolve(LoadPublish, PublishMessage.Failed({ message: 'boom' }))
    }),
  )

  it.effect('opens on the whole thread, previewed as served: what redaction replaced is marked and counted', () =>
    Effect.gen(function* () {
      const s = yield* openTab(null, whole)
      s.expect(Locator.attr('data-publish-mode', 'whole')).toHaveAttribute('aria-pressed', 'true')
      s.expect(at('range')).toBeAbsent()
      s.expect(Locator.inside(at('preview'), Locator.attr('data-publish-entry'))).toHaveCount(4)
      s.expect(Locator.inside(entry(2), Locator.attr('data-redacted', 'secret'))).toHaveText('[REDACTED:api-key]')
      s.expect(Locator.inside(entry(2), Locator.attr('data-redacted', 'path'))).toHaveText('~')
      s.expect(at('counts')).toHaveText('1 secret, 1 path hidden')
      // Seven days unless picked; Never is not offered where the server would refuse it.
      const expiry = selectProps(s.view, 'publish-expiry')
      assert.strictEqual(expiry.value, '7')
      assert.deepStrictEqual(
        expiry.options.map(option => option.value),
        ['1', '7', '30'],
      )
      s.expect(at('download-warning')).toHaveText(/cannot be revoked/)
      s.expect(at('pages')).toBeAbsent()
    }),
  )

  it.effect('"Share from here" starts the range at that message; the pickers and Hide ask the server for the new preview', () =>
    Effect.gen(function* () {
      const s = yield* openTab('m2', fromSecond)
      s.expect(Locator.attr('data-publish-mode', 'range')).toHaveAttribute('aria-pressed', 'true')
      s.expect(entry(1)).toBeAbsent()
      s.expect(Locator.inside(at('preview'), Locator.attr('data-publish-entry'))).toHaveCount(3)
      assert.strictEqual(selectProps(s.view, 'publish-from').value, '2')
      assert.strictEqual(selectProps(s.view, 'publish-to').value, '4')

      s.childEmit(SelectField, 'publish-from', SelectFieldEvents.Changed({ value: '3' }))
      s.expectHas(PreviewPublish.make({ thread: 't1', scope: { kind: 'range', fromSeq: 3, toSeq: 4 }, hidden: [] }))
      s.resolve(PreviewPublish, PublishMessage.Previewed({ preview: previewOf([3, 4]) }))
      s.expect(entry(2)).toBeAbsent()
      s.expect(at('counts')).toHaveText('0 secrets, 0 paths hidden')

      // Hide leaves a message off the page: the server serves the rest, and the row says it is hidden.
      s.click(Locator.inside(entry(4), at('hide')))
      s.expectHas(PreviewPublish.make({ thread: 't1', scope: { kind: 'range', fromSeq: 3, toSeq: 4 }, hidden: [4] }))
      s.resolve(PreviewPublish, PublishMessage.Previewed({ preview: previewOf([3]) }))
      s.expect(entry(4)).toHaveAttribute('data-hidden', 'true')
      s.expect(Locator.inside(entry(4), at('hide'))).toHaveText('Show')

      s.click(Locator.inside(at('pages'), at('revoke')))
      s.expectHas(RevokePage.make({ thread: 't1', id: 'sl_1' }))
      s.resolve(RevokePage, PublishMessage.Cancelled())
      s.expect(Locator.attr('data-publish-page', 'sl_1')).toHaveText(/3 views · ends in 6 d/)
    }),
  )

  it.effect('Publish & copy publishes a snapshot with the expiry picked, then shows the link, its Copy and its QR code', () =>
    Effect.gen(function* () {
      const s = yield* openTab('m2', fromSecond)
      s.childEmit(SelectField, 'publish-expiry', SelectFieldEvents.Changed({ value: '30' }))
      s.click(at('publish'))
      s.expectHas(PublishPage.make({ thread: 't1', scope: { kind: 'range', fromSeq: 2, toSeq: 4 }, hidden: [], expiry: '30' }))
      const url = 'https://box-a.tail0000.ts.net/share/tok'
      // The list comes back with the link, so the new page shows with its views and Revoke; the range stays as picked.
      s.resolve(
        PublishPage,
        PublishMessage.Published({ url, copied: false, links: [page('sl_2', { expiresAt: now + 30 * 24 * 3_600_000 }), page('sl_1')], now }),
      )
      s.expect(at('notice')).toHaveText(/refused the clipboard/)
      s.expect(at('range')).toExist()
      assert.strictEqual(selectProps(s.view, 'publish-from').value, '2')
      assert.strictEqual(s.get(Locator.inside(at('published'), Locator.attr('aria-label', 'Public page link'))).props?.['value'], url)
      s.expect(Locator.attr('data-publish-page', 'sl_2')).toHaveText(/ends in 30 d/)

      s.click(at('copy'))
      s.expectHas(CopyPublished.make({ url }))
      s.resolve(CopyPublished, PublishMessage.Copied({ copied: true }))
      s.expect(at('copy')).toHaveText('Copied')
      s.click(at('qr'))
      s.expectHas(MakePublishQr.make({ url }))
      s.resolve(MakePublishQr, PublishMessage.QrReady({ qr: { mask: 'url("data:image/svg+xml,%3Csvg%3E")', modules: 25 } }))
      s.expect(at('qr')).toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('Never is offered only where the server allows it, and is the default when the server’s default is none', () =>
    Effect.gen(function* () {
      const s = yield* openTab(
        null,
        PublishMessage.Loaded({ ...whole, preview: previewOf([1, 2, 3, 4], { policy: { publish: 'allowed', never: true, defaultExpiryDays: 0 } }) }),
      )
      const expiry = selectProps(s.view, 'publish-expiry')
      assert.strictEqual(expiry.value, 'never')
      assert.deepStrictEqual(
        expiry.options.map(option => option.value),
        ['1', '7', '30', 'never'],
      )
      s.click(at('publish'))
      s.expectHas(PublishPage.make({ thread: 't1', scope: { kind: 'whole' }, hidden: [], expiry: 'never' }))
      s.resolve(PublishPage, PublishMessage.Failed({ message: 'Storage is full. Try again.' }))
      s.expect(Locator.attr('role', 'alert')).toHaveText('Storage is full. Try again.')
    }),
  )

  it.effect('Summary: nothing to publish until Generate drafts it (one model call, on the press); the edited text is what publishes', () =>
    Effect.gen(function* () {
      const s = yield* openTab(null, whole)
      s.click(Locator.attr('data-publish-mode', 'summary'))
      s.expect(at('publish')).toHaveAttribute('disabled', '')
      s.expect(at('download')).toHaveAttribute('disabled', '')
      s.expect(at('preview')).toBeAbsent()

      s.click(at('generate'))
      s.expectHas(GenerateSummary.make({ thread: 't1', scope: { kind: 'range', fromSeq: 1, toSeq: 4 }, hidden: [] }))
      s.expect(at('generate')).toHaveText('Generating…')
      s.resolve(GenerateSummary, PublishMessage.Generated({ text: 'Staging deployed with a key.' }))
      s.expectHas(PreviewPublish.make({ thread: 't1', scope: { kind: 'summary', text: 'Staging deployed with a key.' }, hidden: [] }))
      const summarized = previewOf([], {
        entries: [{ author: 'Sam', at: now, lines: ['Staging deployed with a key.'] }],
        label: 'AI summary, edited by Sam',
      })
      s.resolve(PreviewPublish, PublishMessage.Previewed({ preview: summarized }))
      s.expect(at('preview')).toHaveText(/Staging deployed with a key\./)

      s.type(at('summary'), 'Staging is live.')
      s.click(at('publish'))
      s.expectHas(PublishPage.make({ thread: 't1', scope: { kind: 'summary', text: 'Staging is live.' }, hidden: [], expiry: '7' }))
      s.resolve(PublishPage, PublishMessage.Published({ url: 'https://studio.example.com/share/tok', copied: true, links: [page('sl_2')], now }))
      s.expect(at('notice')).toHaveText('Published and copied.')
      // Still the summary, as edited: publishing again or downloading takes the same text.
      assert.strictEqual(s.get(at('summary')).props?.['value'], 'Staging is live.')
      s.expect(Locator.attr('data-publish-page', 'sl_2')).toExist()
    }),
  )

  it.effect('Download saves the same page, said once more not to be revocable', () =>
    Effect.gen(function* () {
      const s = yield* openTab(null, whole)
      s.click(Locator.inside(entry(2), at('hide')))
      s.expectHas(PreviewPublish.make({ thread: 't1', scope: { kind: 'whole' }, hidden: [2] }))
      s.resolve(PreviewPublish, PublishMessage.Previewed({ preview: previewOf([1, 3, 4]) }))
      s.click(at('download'))
      s.expectHas(DownloadPage.make({ thread: 't1', scope: { kind: 'whole' }, hidden: [2] }))
      s.resolve(DownloadPage, PublishMessage.Downloaded())
      s.expect(at('notice')).toHaveText('Downloaded. That file cannot be revoked.')
    }),
  )

  it.effect('Revoke asks, then the page leaves the list', () =>
    Effect.gen(function* () {
      const s = yield* openTab('m2', fromSecond)
      s.click(Locator.inside(Locator.attr('data-publish-page', 'sl_1'), at('revoke')))
      s.expectHas(RevokePage.make({ thread: 't1', id: 'sl_1' }))
      s.resolve(RevokePage, PublishMessage.Listed({ links: [], now }))
      s.expect(at('pages')).toBeAbsent()
      s.expect(at('notice')).toHaveText('Revoked: the page no longer opens.')
    }),
  )

  it.effect('Reset asks, then shows the new link with the expiry picked, and the old one no longer opens', () =>
    Effect.gen(function* () {
      const s = yield* openTab('m2', fromSecond)
      // The new link takes the tab's "Link expires after", the same pick Publish uses.
      s.childEmit(SelectField, 'publish-expiry', SelectFieldEvents.Changed({ value: '30' }))
      s.click(Locator.inside(Locator.attr('data-publish-page', 'sl_1'), at('reset')))
      s.expectHas(ResetPage.make({ thread: 't1', id: 'sl_1', expiry: '30' }))
      const reset = page('sl_1', { expiresAt: now + 30 * 24 * 3_600_000 })
      s.resolve(ResetPage, PublishMessage.Reissued({ url: 'https://code.example/share/new', copied: true, links: [reset], now }))
      assert.strictEqual(
        s.get(Locator.inside(at('published'), Locator.attr('aria-label', 'Public page link'))).props?.['value'],
        'https://code.example/share/new',
      )
      s.expect(at('notice')).toHaveText('Reset and copied: the old link no longer opens.')
      s.expect(Locator.attr('data-publish-page', 'sl_1')).toHaveText(/ends in 30 d/)
    }),
  )

  // M64: Reset was a ghost beside a ghost Revoke, so the two read alike. Reset is the neutral bordered button and Revoke
  // the danger one, each named for the page it acts on; the kit lifts both to 44 px on a phone or a touch screen.
  it.effect('Reset reads as the neutral button and Revoke as the danger one, each labelled with its page', () =>
    Effect.gen(function* () {
      const s = yield* openTab('m2', fromSecond)
      const reset = s.get(Locator.inside(Locator.attr('data-publish-page', 'sl_1'), at('reset')))
      const revoke = s.get(Locator.inside(Locator.attr('data-publish-page', 'sl_1'), at('revoke')))
      s.expect(Locator.inside(Locator.attr('data-publish-page', 'sl_1'), at('reset'))).toHaveText('Reset link')
      s.expect(Locator.inside(Locator.attr('data-publish-page', 'sl_1'), at('revoke'))).toHaveText('Revoke')
      assert.isTrue(wears(reset.attrs?.['class'], buttonClasses.secondarySm))
      assert.isFalse(wears(reset.attrs?.['class'], buttonClasses.ghostSm))
      assert.isTrue(wears(revoke.attrs?.['class'], buttonClasses.danger))
      assert.strictEqual(reset.attrs?.['aria-label'], 'Reset the link of the messages 2–4 page')
      assert.strictEqual(revoke.attrs?.['aria-label'], 'Revoke the messages 2–4 page')
    }),
  )

  it.effect('Reset cancelled leaves the page and its link as they were', () =>
    Effect.gen(function* () {
      const s = yield* openTab('m2', fromSecond)
      s.click(Locator.inside(Locator.attr('data-publish-page', 'sl_1'), at('reset')))
      s.expectHas(ResetPage.make({ thread: 't1', id: 'sl_1', expiry: '7' }))
      s.resolve(ResetPage, PublishMessage.Cancelled())
      s.expect(at('published')).toBeAbsent()
      s.expect(Locator.attr('data-publish-page', 'sl_1')).toHaveText(/ends in 6 d/)
    }),
  )

  it.effect('says why it cannot publish, and who can change it: plugin off, public pages off, owner only', () =>
    Effect.gen(function* () {
      const off = yield* HtmlScene.make(publishComponent, { threadId: 't1', from: null })
      off.resolve(
        LoadPublish,
        PublishMessage.Unavailable({
          why: 'Public pages are not available on this server: the share-links plugin is off. The installation owner can turn it on in Settings → Plugins.',
        }),
      )
      off.expect(at('unavailable')).toHaveText(/installation owner can turn it on/)
      off.expect(at('publish')).toBeAbsent()

      const closed = yield* openTab(null, PublishMessage.Loaded({ ...whole, preview: previewOf([1, 2, 3, 4], { policy: { ...allowed, publish: 'off' } }) }))
      closed.expect(at('refused')).toHaveText(/publicPages: off.*installation owner/)
      closed.expect(at('publish')).toBeAbsent()
      closed.expect(at('download')).toBeAbsent()

      const admins = yield* openTab(
        'm2',
        PublishMessage.Loaded({ ...fromSecond, preview: previewOf([2, 3, 4], { policy: { ...allowed, publish: 'admins-only' } }) }),
      )
      admins.expect(at('refused')).toHaveText(/Only the installation owner.*publicPages: admins/)
      admins.expect(at('publish')).toBeAbsent()
      // Pages already published stay listed with their Revoke.
      admins.expect(Locator.attr('data-publish-page', 'sl_1')).toExist()
    }),
  )
})

const manager = {
  thread: 't1',
  org: null,
  visibility: 'shared' as const,
  approvals: 'everyone' as const,
  createdBy: 'local',
  rights: ['read' as const, 'comment' as const, 'queue' as const, 'steer' as const, 'approve' as const, 'manage' as const],
  mayShare: true,
  enforced: true,
  grants: [],
}
const reach = {
  origin: 'https://studio.example.com',
  running: false,
  tunnel: true,
  provider: 'tailscale-funnel' as const,
  usable: ['tailscale-funnel' as const],
  why: null,
}
const shared = ShareMessage.Loaded({ threadId: 't1', access: manager, invites: [], names: { local: 'Sam' }, now, reach, publish: true })

describe('Share | Publish', () => {
  it.effect('Share keeps today’s sheet; Publish draws the Publish tab for this thread', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(shareComponent, {})
      s.resolve(LoadShare, shared)
      s.childEmit(Popover, 'share', PopoverEvents.RequestedOpen({ triggerId: 'share-open', reason: 'trigger-press' }))
      s.resolve(LoadShare, shared)
      s.expect(Locator.attr('data-share-tab', 'share')).toHaveAttribute('aria-pressed', 'true')
      s.expect(Locator.attr('data-share', 'foot')).toExist()
      assert.isUndefined(childProps(s.view, 'publish-0'))

      s.click(Locator.attr('data-share-tab', 'publish'))
      s.expect(Locator.attr('data-share-tab', 'publish')).toHaveAttribute('aria-pressed', 'true')
      s.expect(Locator.attr('data-share', 'foot')).toBeAbsent()
      assert.deepStrictEqual(childProps(s.view, 'publish-0'), { threadId: 't1', from: null })

      s.click(Locator.attr('data-share-tab', 'share'))
      s.expect(Locator.attr('data-share', 'foot')).toExist()
    }),
  )

  // Publish is share-links' page: without that plugin the sheet has no Publish tab to fail on, and only Share is drawn.
  it.effect('without share-links the sheet draws no Publish tab, and no tab row at all', () =>
    Effect.gen(function* () {
      const off = ShareMessage.Loaded({ threadId: 't1', access: manager, invites: [], names: { local: 'Sam' }, now, reach })
      const s = yield* HtmlScene.make(shareComponent, {})
      s.resolve(LoadShare, off)
      s.childEmit(Popover, 'share', PopoverEvents.RequestedOpen({ triggerId: 'share-open', reason: 'trigger-press' }))
      s.resolve(LoadShare, off)
      s.expect(Locator.attr('data-share-tab', 'publish')).toBeAbsent()
      s.expect(Locator.attr('data-share-tab', 'share')).toBeAbsent()
      s.expect(Locator.attr('data-share', 'foot')).toExist()
      assert.isUndefined(childProps(s.view, 'publish-0'))
    }),
  )

  // M36: the palette's "Share this thread" (`page.pluginmanager.share`) opens this Share on its own tab, for its thread only.
  it.effect('"Share this thread" from the palette opens Share on its Share tab, for its own thread only', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(shareComponent, {})
      s.resolve(LoadShare, shared)
      s.fireCustomEvent('notre:share-thread', { detail: { threadId: 't2' } })
      s.expectIgnored()
      s.expect(Locator.attr('data-share', 'sheet')).toBeAbsent()

      s.fireCustomEvent('notre:share-thread', { detail: { threadId: 't1' } })
      s.expectHas(LoadShare.make())
      s.resolve(LoadShare, shared)
      s.expect(Locator.attr('data-share', 'sheet')).toExist()
      s.expect(Locator.attr('data-share-tab', 'share')).toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('"Share from here" opens Share on Publish with the range at that message, for its own thread only', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(shareComponent, {})
      s.resolve(LoadShare, shared)
      s.fireCustomEvent('notre:share-publish', { detail: { threadId: 't2', messageId: 'm9' } })
      s.expectIgnored()
      s.expect(Locator.attr('data-share', 'sheet')).toBeAbsent()

      s.fireCustomEvent('notre:share-publish', { detail: { threadId: 't1', messageId: 'm2' } })
      s.expectHas(LoadShare.make())
      s.resolve(LoadShare, shared)
      s.expect(Locator.attr('data-share-tab', 'publish')).toHaveAttribute('aria-pressed', 'true')
      assert.deepStrictEqual(childProps(s.view, 'publish-1'), { threadId: 't1', from: 'm2' })

      // Asked again from another message: a fresh Publish, its range from there.
      s.fireCustomEvent('notre:share-publish', { detail: { threadId: 't1', messageId: 'm3' } })
      s.resolve(LoadShare, shared)
      assert.deepStrictEqual(childProps(s.view, 'publish-2'), { threadId: 't1', from: 'm3' })
    }),
  )
})
