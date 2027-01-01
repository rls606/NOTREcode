// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Popover, PopoverEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'
import type { Invite } from '../src/contracts.ts'
import {
  AskShareChange,
  CopyShareLink,
  MakeNewLink,
  CreateShareInvite,
  DecideJoin,
  LoadShare,
  MakeShareQr,
  RunShareChange,
  SetReach,
  SetPhoneRequests,
  ShareMessage,
  shareComponent,
  ShowJoinCode,
  ShowPhoneLink,
} from '../src/ui/share.ts'
import { shareButton } from '../src/ui-metadata.ts'

/**
 * The thread header's Share (multiplayer M8; rebuilt for owner round 38, split as Google Docs for the round 40 council):
 * Invite by name on top, then General access (Restricted, or anyone with the link and its role), then everyone with
 * access with a role named by what it allows (View, Comment, Prompt agents; Owner fixed) and a Needs permission mark where
 * the thread's policy asks, and at the foot who needs approval (D39) and a plain Copy link that only copies. Only a
 * manager sees it.
 */

const now = 1_796_490_000_000

const invite = (id: string, over: Partial<Invite> = {}): Invite => ({
  id,
  thread: 't1',
  role: 'commenter',
  target: 'person',
  name: 'Lee',
  rights: ['read', 'comment'],
  createdBy: 'local',
  createdAt: now - 7_200_000,
  expiresAt: now + 18 * 3_600_000,
  maxUses: 1,
  uses: 1,
  revokedAt: null,
  status: 'joined',
  joined: [{ participant: `guest:${id}:1`, name: 'Lee', at: now - 7_200_000 }],
  ...over,
})

const access = (rights: ReadonlyArray<'read' | 'comment' | 'queue' | 'steer' | 'approve' | 'manage'>) => ({
  thread: 't1',
  org: null,
  visibility: 'shared' as const,
  approvals: 'everyone' as const,
  createdBy: 'local',
  rights: [...rights],
  /** Whether `threads.share` would let this reader share (members' `mayShare`): a manager may, unless a test says not. */
  mayShare: rights.includes('manage'),
  enforced: true,
  grants: [
    { participant: 'bea', rights: ['read' as const, 'queue' as const, 'steer' as const], grantedBy: 'local', at: 1 },
    { participant: 'guest:inv_lee:*', rights: ['read' as const, 'comment' as const], grantedBy: 'local', at: 2 },
    { participant: 'guest:inv_link:*', rights: ['read' as const], grantedBy: 'local', at: 3 },
  ],
})

const manager = access(['read', 'comment', 'queue', 'steer', 'approve', 'manage'])

/** Served on this computer only, the tunnel plugin able to start Funnel: what the owner's Mac looks like tonight. */
const offline = { origin: null, running: false, tunnel: true, provider: 'tailscale-funnel' as const, usable: ['tailscale-funnel' as const], why: null }
const online = { ...offline, origin: 'https://box-a.tail0000.ts.net:10000', running: true }
/** A server with its public address set by hand (`web-auth.publicUrl`): links work, nothing to turn on. */
const configured = { ...offline, origin: 'https://studio.example.com' }
const shared = ShareMessage.Loaded({
  threadId: 't1',
  access: manager,
  invites: [
    invite('inv_lee'),
    invite('inv_old', { status: 'revoked', revokedAt: 3_000 }),
    invite('inv_link', { target: 'anyone', role: 'viewer', name: null, rights: ['read'], maxUses: 10, uses: 3, status: 'joined', joined: [] }),
  ],
  names: { local: 'Sam', bea: 'Bea' },
  now,
  reach: configured,
})

const open = Locator.attr('data-share', 'open')
const sheet = Locator.attr('data-share', 'sheet')

/** The kit's Popover is a child a scene does not run: its press on Share is the open it asks for. */
const pressed = PopoverEvents.RequestedOpen({ triggerId: 'share-open', reason: 'trigger-press' })

const openSheetWith = (loaded: typeof shared) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(shareComponent, {})

    s.resolve(LoadShare, loaded)
    s.childEmit(Popover, 'share', pressed)
    s.resolve(LoadShare, loaded)
    return s
  })

const openSheet = openSheetWith(shared)
const fromThisComputer = ShareMessage.Loaded({ ...shared, reach: offline })

describe('Share', () => {
  it('sits in the thread header, kept on a phone', () => {
    assert.strictEqual(shareButton.slot, 'thread.header.actions')
    assert.isTrue(shareButton.pinned)
  })

  it.effect('draws nothing for a person who may not manage the thread', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(shareComponent, {})
      s.expectHas(LoadShare.make())
      s.resolve(LoadShare, ShareMessage.Loaded({ threadId: 't1', access: access(['read', 'comment']), invites: [], names: {}, now, reach: offline }))
      s.expect(open).toBeAbsent()
    }),
  )

  it.effect('draws nothing for an org member who manages the thread only to rename or archive it (PR #82 review)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(shareComponent, {})
      s.expectHas(LoadShare.make())
      s.resolve(
        LoadShare,
        ShareMessage.Loaded({ threadId: 't1', access: { ...manager, mayShare: false }, invites: [], names: {}, now, reach: offline }),
      )
      s.expect(open).toBeAbsent()
    }),
  )

  it.effect('opens by itself when the first Share on a solo home asked for it (multiplayer M34)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(shareComponent, {})
      s.resolve(LoadShare, ShareMessage.Loaded({ ...shared, open: true }))
      s.expect(sheet).toExist()
    }),
  )

  it.effect('lists the owner, then people and guests with a role named by what it allows; the live link is General access', () =>
    Effect.gen(function* () {
      const s = yield* openSheet
      s.expect(sheet).toExist()
      s.expect(Locator.attr('data-share-person', 'local')).toHaveText(/Sam\s*Owner$/)
      s.expect(Locator.attr('data-share-person', 'bea')).toHaveText(/Bea/)
      s.expect(Locator.attr('data-share-invite', 'inv_lee')).toHaveText(/Lee\s*Guest · joined 2h ago/)
      s.expect(Locator.attr('data-share-invite', 'inv_old')).toBeAbsent()
      // The link for anyone is not a person: it is the General access row (Docs), with how many joined and when it ends.
      s.expect(Locator.attr('data-share-invite', 'inv_link')).toBeAbsent()
      s.expect(Locator.attr('data-share', 'general')).toHaveText(/3 of 10 used · ends in 18 h/)
      s.expect(Locator.attr('data-share', 'general')).toHaveAttribute('data-access', 'anyone')
      s.expect(Locator.attr('data-share', 'general')).toHaveAttribute('data-role', 'viewer')
      s.expect(Locator.attr('data-share-person', 'bea')).toHaveAttribute('data-role', 'member')
      s.expect(Locator.attr('data-share-invite', 'inv_lee')).toHaveAttribute('data-role', 'commenter')
    }),
  )

  it.effect('a person with a profile picture wears it over their initials; one without keeps the initials', () =>
    Effect.gen(function* () {
      const s = yield* openSheetWith(ShareMessage.Loaded({ ...shared, pictures: { local: 'data:image/png;base64,AA==' } }))
      const photo = Locator.attr('data-part', 'photo')
      s.expect(Locator.inside(Locator.attr('data-share-person', 'local'), photo)).toHaveAttribute('src', 'data:image/png;base64,AA==')
      s.expect(Locator.inside(Locator.attr('data-share-person', 'bea'), photo)).toBeAbsent()
    }),
  )

  it.effect('an agent who reaches the thread wears its square face, glyph on its tone, the one rows and presence draw (M38)', () =>
    Effect.gen(function* () {
      const reviewer = { identity: 'agent:reviewer@did:key:zLocal', handle: 'reviewer', glyph: 'search', tone: 2 }
      const scout = { identity: 'agent:scout@did:key:zLocal', handle: 'scout', glyph: '', tone: null }
      const grants = [
        ...manager.grants,
        { participant: 'agent:reviewer', rights: ['read' as const, 'comment' as const], grantedBy: 'local', at: 4 },
        { participant: 'agent:scout', rights: ['read' as const], grantedBy: 'local', at: 5 },
      ]
      const s = yield* openSheetWith(
        ShareMessage.Loaded({
          ...shared,
          access: { ...manager, grants },
          names: { ...shared.names, 'agent:reviewer': 'Reviewer', 'agent:scout': 'Scout' },
          agents: { 'agent:reviewer': reviewer, 'agent:scout': scout },
        }),
      )
      const face = (participant: string) => Locator.inside(Locator.attr('data-share-person', participant), Locator.attr('data-part', 'face'))
      s.expect(face('agent:reviewer')).toHaveAttribute('data-shape', 'square')
      s.expect(face('agent:reviewer')).toHaveAttribute('data-agent-identity', reviewer.identity)
      s.expect(Locator.inside(face('agent:reviewer'), Locator.attr('data-agent-glyph', 'search'))).toHaveAttribute('data-agent-tone', '2')
      // No glyph: its name's letter, on the slot its handle hashes to.
      s.expect(Locator.inside(face('agent:scout'), Locator.attr('data-agent-glyph', 'letter'))).toHaveText('S')
      // A person keeps their round initials, and a server older than `Profile.agent` draws every row so.
      s.expect(face('bea')).toHaveAttribute('data-shape', 'circle')
      const older = yield* openSheetWith(
        ShareMessage.Loaded({ ...shared, access: { ...manager, grants }, names: { ...shared.names, 'agent:reviewer': 'Reviewer' } }),
      )
      older.expect(face('agent:reviewer')).toHaveAttribute('data-shape', 'circle')
      older.expect(face('agent:reviewer')).toHaveText('RE')
    }),
  )

  it.effect('Share wears a padlock while nobody but its creator reaches the thread, the people once it is shared', () =>
    Effect.gen(function* () {
      const trigger = Locator.attr('data-share', 'open')
      const s = yield* HtmlScene.make(shareComponent, {})
      s.resolve(LoadShare, ShareMessage.Loaded({ ...shared, access: { ...manager, grants: [] } }))
      s.expect(trigger).toHaveAttribute('data-share-reach', 'private')
      s.expect(trigger).toHaveAttribute('data-tip', 'Private: not shared with anyone')
      const shown = yield* HtmlScene.make(shareComponent, {})
      shown.resolve(LoadShare, shared)
      shown.expect(trigger).toHaveAttribute('data-share-reach', 'shared')
      // Its organization reaches it with nobody named: shared too, so the header never says Organization twice.
      const org = yield* HtmlScene.make(shareComponent, {})
      org.resolve(LoadShare, ShareMessage.Loaded({ ...shared, access: { ...manager, grants: [], org: 'acme' } }))
      org.expect(trigger).toHaveAttribute('data-share-reach', 'shared')
    }),
  )

  it.effect('someone who may prompt agents wears Needs permission while the thread asks for them (D39)', () =>
    Effect.gen(function* () {
      const s = yield* openSheet
      s.expect(Locator.inside(Locator.attr('data-share-person', 'bea'), Locator.attr('data-share', 'needs-approval'))).toHaveText('Needs permission')
      s.expect(Locator.inside(Locator.attr('data-share-invite', 'inv_lee'), Locator.attr('data-share', 'needs-approval'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-share-person', 'local'), Locator.attr('data-share', 'needs-approval'))).toBeAbsent()
      // Under Nobody, nobody's agent waits: no mark.
      const free = yield* HtmlScene.make(shareComponent, {})
      const nobody = ShareMessage.Loaded({ ...shared, access: { ...manager, approvals: 'nobody' } })
      free.resolve(LoadShare, nobody)
      free.childEmit(Popover, 'share', pressed)
      free.resolve(LoadShare, nobody)
      free.expect(Locator.attr('data-share', 'needs-approval')).toBeAbsent()
    }),
  )

  it.effect('a person let edit after asking shows as Edit panels with its end, and Remove access takes it back', () =>
    Effect.gen(function* () {
      const cam = { participant: 'cam', rights: ['read' as const, 'edit' as const], grantedBy: 'local', at: 4, until: now + 7 * 86_400_000 }
      const s = yield* openSheetWith(
        ShareMessage.Loaded({ ...shared, access: { ...manager, grants: [...manager.grants, cam] }, names: { local: 'Sam', bea: 'Bea', cam: 'Cam' } }),
      )
      // Allow on an ask to edit gives read and edit: the row says so, never View, and shows when it ends.
      s.expect(Locator.attr('data-share-person', 'cam')).toHaveAttribute('data-role', 'editor')
      s.expect(Locator.attr('data-share-person', 'cam')).toHaveText(/Cam\s*Until 7 d from now/)
      s.click(Locator.inside(Locator.attr('data-share-person', 'cam'), Locator.attr('data-share', 'revoke-access')))
      s.expectHas(AskShareChange.make({ change: { _tag: 'Unshare', thread: 't1', participant: 'cam', label: 'Cam' } }))
      s.resolve(AskShareChange, ShareMessage.Cancelled())
    }),
  )

  it.effect('a role changes in place, and the red trash button beside it removes access after asking', () =>
    Effect.gen(function* () {
      const s = yield* openSheet
      s.childEmit(SelectField, 'role-bea', SelectFieldEvents.Changed({ value: 'commenter' }))
      s.expectHas(RunShareChange.make({ change: { _tag: 'Role', thread: 't1', participant: 'bea', label: 'Bea', role: 'commenter' } }))
      s.resolve(RunShareChange, ShareMessage.Changed({ notice: 'Bea: Comment.' }))
      s.resolve(LoadShare, shared)
      s.expect(Locator.attr('data-share', 'notice')).toHaveText('Bea: Comment.')

      // A guest's role is its invitation's grant: changed through the guest pattern, removed by revoking the invitation.
      s.childEmit(SelectField, 'role-inv_lee', SelectFieldEvents.Changed({ value: 'member' }))
      s.expectHas(RunShareChange.make({ change: { _tag: 'Role', thread: 't1', participant: 'guest:inv_lee:*', label: 'Lee', role: 'member' } }))
      s.resolve(RunShareChange, ShareMessage.Changed({ notice: 'Lee: Prompt agents.' }))
      s.resolve(LoadShare, shared)
      const revokeLee = Locator.inside(Locator.attr('data-share-invite', 'inv_lee'), Locator.attr('data-share', 'revoke-access'))
      s.expect(revokeLee).toHaveAttribute('aria-label', 'Revoke Lee')
      s.click(revokeLee)
      s.expectHas(AskShareChange.make({ change: { _tag: 'Revoke', thread: 't1', ids: ['inv_lee'], label: 'Lee' } }))
      s.resolve(AskShareChange, ShareMessage.Cancelled())
      const removeBea = Locator.inside(Locator.attr('data-share-person', 'bea'), Locator.attr('data-share', 'revoke-access'))
      s.expect(removeBea).toHaveAttribute('aria-label', 'Remove access for Bea')
      s.click(removeBea)
      s.expectHas(AskShareChange.make({ change: { _tag: 'Unshare', thread: 't1', participant: 'bea', label: 'Bea' } }))
      s.resolve(AskShareChange, ShareMessage.Confirmed({ change: { _tag: 'Unshare', thread: 't1', participant: 'bea', label: 'Bea' } }))
      s.expectHas(RunShareChange.make({ change: { _tag: 'Unshare', thread: 't1', participant: 'bea', label: 'Bea' } }))
      s.resolve(RunShareChange, ShareMessage.Changed({ notice: 'Removed Bea.' }))
      s.resolve(LoadShare, shared)
    }),
  )

  // M71 (D168): a phone let in to this thread after another one holds this thread through its own guest, not the
  // invitation's pattern. Its role is that grant's: changing it rewrites that guest's rights and keeps the grant's end.
  it.effect('a phone added from another thread wears and changes the role of its own guest’s grant, keeping its end (M71)', () =>
    Effect.gen(function* () {
      const until = now + 3 * 86_400_000
      const added = invite('inv_add', {
        name: 'Cleo',
        grantee: 'guest:inv_first:1',
        joined: [{ participant: 'guest:inv_first:1', name: 'Cleo', at: now - 600_000, device: 'Phone · relay' }],
      })
      const loaded = ShareMessage.Loaded({
        ...shared,
        access: { ...manager, grants: [...manager.grants, { participant: 'guest:inv_first:1', rights: ['read'], grantedBy: 'local', at: 4, until }] },
        invites: [added],
      })
      const s = yield* openSheetWith(loaded)
      // Made for Comment, then turned to View: the grant says what Cleo may do now.
      s.expect(Locator.attr('data-share-invite', 'inv_add')).toHaveAttribute('data-role', 'viewer')
      s.childEmit(SelectField, 'role-inv_add', SelectFieldEvents.Changed({ value: 'commenter' }))
      s.expectHas(RunShareChange.make({ change: { _tag: 'Role', thread: 't1', participant: 'guest:inv_first:1', label: 'Cleo', role: 'commenter', until } }))
      s.resolve(RunShareChange, ShareMessage.Changed({ notice: 'Cleo: Comment.' }))
      s.resolve(LoadShare, loaded)
    }),
  )

  // D86: one guest of the link for anyone leaves alone; the link and everyone else who joined through it stay.
  it.effect('each guest of the link for anyone is a row with Remove, which asks, then removes that guest alone (D86)', () =>
    Effect.gen(function* () {
      const linkGuests = invite('inv_link', {
        target: 'anyone',
        role: 'viewer',
        name: null,
        rights: ['read'],
        maxUses: 10,
        uses: 3,
        status: 'joined',
        joined: [
          { participant: 'guest:inv_link:3', name: 'Ana', at: now - 7_200_000, device: 'Firefox on Linux' },
          { participant: 'guest:inv_link:1', name: null, at: now - 7_200_000 },
        ],
      })
      const withGuests = ShareMessage.Loaded({ ...shared, invites: [invite('inv_lee'), linkGuests] })
      const s = yield* openSheetWith(withGuests)
      const ana = Locator.attr('data-share-guest', 'guest:inv_link:3')
      s.expect(ana).toHaveText(/Ana\s*Guest · Firefox on Linux · joined 2h ago/)
      s.expect(ana).toHaveAttribute('data-role', 'viewer')
      s.expect(Locator.attr('data-share-guest', 'guest:inv_link:1')).toHaveText(/Guest 1/)
      s.expect(Locator.inside(ana, Locator.attr('data-share', 'remove-guest'))).toHaveAttribute('aria-label', 'Remove Ana')
      // The link stays General access: its role is changed there, never per guest.
      s.expect(Locator.attr('data-share', 'general')).toHaveText(/3 of 10 used/)

      const removing = { _tag: 'RemoveGuest' as const, thread: 't1', invite: 'inv_link', guest: 'guest:inv_link:3', label: 'Ana' }
      s.click(Locator.inside(ana, Locator.attr('data-share', 'remove-guest')))
      s.expectHas(AskShareChange.make({ change: removing }))
      s.resolve(AskShareChange, ShareMessage.Confirmed({ change: removing }))
      s.expectHas(RunShareChange.make({ change: removing }))
      s.resolve(RunShareChange, ShareMessage.Changed({ notice: 'Removed Ana. The link still works for everyone else.' }))
      s.resolve(LoadShare, ShareMessage.Loaded({ ...withGuests, invites: [invite('inv_lee'), { ...linkGuests, joined: linkGuests.joined.slice(1) }] }))
      s.expect(ana).toBeAbsent()
      s.expect(Locator.attr('data-share', 'notice')).toHaveText(/Removed Ana/)
    }),
  )

  // Council round 40: General access sets who may open the link; Copy link only copies (Docs).
  it.effect('General access: Anyone mints the link with its role, Copy link copies it and only copies; Restricted turns it off after asking', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(shareComponent, {})
      const restricted = ShareMessage.Loaded({ ...shared, invites: [invite('inv_lee')] })
      s.resolve(LoadShare, restricted)
      s.childEmit(Popover, 'share', pressed)
      s.resolve(LoadShare, restricted)
      s.expect(Locator.attr('data-share', 'general')).toHaveAttribute('data-access', 'restricted')
      s.expect(Locator.attr('data-share', 'general')).toHaveText(/Only people with access can open it/)
      // Restricted: Copy link copies the thread's own address, which opens only for people with access.
      s.click(Locator.attr('data-share', 'copy-link'))
      s.expectHas(CopyShareLink.make({ thread: 't1', link: null, from: 'foot' }))
      s.resolve(CopyShareLink, ShareMessage.CopiedLink({ copied: true }))
      s.expect(Locator.attr('data-share', 'copy-link')).toHaveText(/Copied/)

      s.childEmit(SelectField, 'general', SelectFieldEvents.Changed({ value: 'anyone' }))
      s.click(Locator.attr('data-share', 'create-link'))
      s.expectHas(
        CreateShareInvite.make({ thread: 't1', from: 'link', target: 'anyone', name: '', role: 'commenter', maxUses: 10, ttlSeconds: 86400, intent: '' }),
      )
      const minted = {
        from: 'link' as const,
        target: 'anyone' as const,
        role: 'commenter' as const,
        label: 'Anyone with the link',
        link: 'https://m.tail.ts.net/?thread=t1#join=xyz',
      }
      s.resolve(CreateShareInvite, ShareMessage.Minted({ minted }))
      s.resolve(LoadShare, shared)
      s.click(Locator.attr('data-share', 'copy-link'))
      s.expectHas(CopyShareLink.make({ thread: 't1', link: minted.link, from: 'foot' }))
      s.resolve(CopyShareLink, ShareMessage.CopiedLink({ copied: true }))
      // The QR code of that link waits behind its own button.
      s.expect(Locator.attr('data-share', 'qr-code')).toBeAbsent()
      s.click(Locator.attr('data-share', 'qr'))
      s.expectHas(MakeShareQr.make({ link: minted.link }))
      s.resolve(MakeShareQr, ShareMessage.QrReady({ qr: { mask: 'url("data:image/svg+xml,%3Csvg%3E")', modules: 25 } }))
      s.expect(Locator.attr('data-share', 'qr-code')).toHaveAttribute('aria-label', 'QR code of the link')

      // The link's role changes through its grant; Restricted revokes every live link, after asking.
      s.childEmit(SelectField, 'general-role', SelectFieldEvents.Changed({ value: 'commenter' }))
      s.expectHas(
        RunShareChange.make({ change: { _tag: 'Role', thread: 't1', participant: 'guest:inv_link:*', label: 'Anyone with the link', role: 'commenter' } }),
      )
      s.resolve(RunShareChange, ShareMessage.Changed({ notice: 'Anyone with the link: Comment.' }))
      s.resolve(LoadShare, shared)
      s.click(Locator.attr('data-share', 'stop-link'))
      s.expectHas(AskShareChange.make({ change: { _tag: 'Revoke', thread: 't1', ids: ['inv_link'], label: 'Anyone with the link', stopOnly: true } }))
      s.resolve(AskShareChange, ShareMessage.Cancelled())
    }),
  )

  it.effect('invites one person by name with a role; the link is copied and shown on the spot', () =>
    Effect.gen(function* () {
      const s = yield* openSheet
      s.expect(Locator.attr('data-share', 'invite')).toHaveAttribute('disabled', '')
      s.type(Locator.attr('data-share', 'invite-name'), 'Mia')
      s.childEmit(SelectField, 'invite-role', SelectFieldEvents.Changed({ value: 'member' }))
      s.submit(Locator.attr('data-share', 'invite-row'))
      s.expectHas(CreateShareInvite.make({ thread: 't1', from: 'name', target: 'person', name: 'Mia', role: 'member', intent: '' }))
      const minted = {
        from: 'name' as const,
        target: 'person' as const,
        role: 'member' as const,
        label: 'Mia',
        link: 'https://m.tail.ts.net/?thread=t1#join=abc',
      }
      s.resolve(CreateShareInvite, ShareMessage.Minted({ minted }))
      s.expectHas(CopyShareLink.make({ thread: 't1', link: minted.link, from: 'name' }))
      s.resolve(CopyShareLink, ShareMessage.Copied({ copied: false }))
      s.resolve(LoadShare, shared)
      s.expect(Locator.inside(Locator.attr('data-share', 'minted'), Locator.attr('data-share', 'copy'))).toHaveText('Copy')
      s.expect(Locator.attr('role', 'alert')).toHaveText('This browser refused the clipboard: select the link and copy it.')
    }),
  )

  // Owner 2026-12-11: a confirm pressed again must act once. An invite that failed keeps its key, so pressing Invite again
  // (the first may have reached the server) sends the same one; a new sheet starts a new invite.
  it.effect('an invite that failed is sent again with the same key, and a reopened sheet makes a new one', () =>
    Effect.gen(function* () {
      const s = yield* openSheet
      s.type(Locator.attr('data-share', 'invite-name'), 'Mia')
      s.submit(Locator.attr('data-share', 'invite-row'))
      s.expectHas(CreateShareInvite.make({ thread: 't1', from: 'name', target: 'person', name: 'Mia', role: 'commenter', intent: '' }))
      s.resolve(CreateShareInvite, ShareMessage.ChangeFailed({ message: 'Disconnected. Try again.', intent: 'key-1' }))
      s.submit(Locator.attr('data-share', 'invite-row'))
      s.expectHas(CreateShareInvite.make({ thread: 't1', from: 'name', target: 'person', name: 'Mia', role: 'commenter', intent: 'key-1' }))
      s.resolve(CreateShareInvite, ShareMessage.ChangeFailed({ message: 'Disconnected. Try again.', intent: 'key-1' }))
      s.childEmit(Popover, 'share', PopoverEvents.RequestedClose({ reason: 'escape-key' }))
      s.childEmit(Popover, 'share', pressed)
      s.resolve(LoadShare, shared)
      s.type(Locator.attr('data-share', 'invite-name'), 'Mia')
      s.submit(Locator.attr('data-share', 'invite-row'))
      s.expectHas(CreateShareInvite.make({ thread: 't1', from: 'name', target: 'person', name: 'Mia', role: 'commenter', intent: '' }))
      s.resolve(CreateShareInvite, ShareMessage.ChangeFailed({ message: 'Disconnected. Try again.', intent: 'key-2' }))
    }),
  )

  // Owner 2026-12-18: a panel for one choice was odd; the choice sits in Share's foot, the installation default in Settings.
  it.effect('who needs approval is picked in the foot: a choice applies, Nobody asks first (D39)', () =>
    Effect.gen(function* () {
      const s = yield* openSheet
      s.expect(Locator.attr('data-share', 'policy')).toHaveText('Needs permission')
      s.childEmit(SelectField, 'approvals', SelectFieldEvents.Changed({ value: 'by-role' }))
      const byRole = { _tag: 'Approvals', thread: 't1', policy: 'by-role' } as const
      s.expectHas(AskShareChange.make({ change: byRole }))
      s.resolve(AskShareChange, ShareMessage.Confirmed({ change: byRole }))
      s.expectHas(RunShareChange.make({ change: byRole }))
      s.resolve(RunShareChange, ShareMessage.ChangeFailed({ message: 'Disconnected. Try again.' }))
      s.childEmit(SelectField, 'approvals', SelectFieldEvents.Changed({ value: 'nobody' }))
      s.expectHas(AskShareChange.make({ change: { _tag: 'Approvals', thread: 't1', policy: 'nobody' } }))
      s.resolve(AskShareChange, ShareMessage.Cancelled())
      s.expect(sheet).toExist()
    }),
  )

  // IF9 (line ^tr4pxn8c): the server keeps no link, so after a reload Share offers New link for the link for anyone and
  // a pending person; opening never renews one. Reset link asks first, then makes a new code that signs out the old one's browsers.
  it.effect('after a reload, New link renews a link before Copy hands it out, and Reset link asks before it replaces the link for anyone', () =>
    Effect.gen(function* () {
      const kept = 'https://m.tail.ts.net/?thread=t1#join=kept'
      const forMia = 'https://m.tail.ts.net/?thread=t1#join=mia'
      const reloaded = ShareMessage.Loaded({
        ...shared,
        invites: [...shared.invites, invite('inv_mia', { name: 'Mia', status: 'pending', uses: 0, joined: [] })],
      })
      const s = yield* HtmlScene.make(shareComponent, {})
      s.resolve(LoadShare, reloaded)
      s.childEmit(Popover, 'share', pressed)
      s.resolve(LoadShare, reloaded)
      s.expect(Locator.attr('data-share', 'copy-link')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-share-invite', 'inv_mia'), Locator.attr('data-share', 'copy-invite'))).toBeAbsent()
      s.click(Locator.attr('data-share', 'new-link'))
      s.expectHas(MakeNewLink.make({ id: 'inv_link' }))
      s.resolve(MakeNewLink, ShareMessage.NewLinkMade({ id: 'inv_link', link: kept }))
      s.click(Locator.inside(Locator.attr('data-share-invite', 'inv_mia'), Locator.attr('data-share', 'new-invite-link')))
      s.expectHas(MakeNewLink.make({ id: 'inv_mia' }))
      s.resolve(MakeNewLink, ShareMessage.NewLinkMade({ id: 'inv_mia', link: forMia }))
      s.click(Locator.attr('data-share', 'copy-link'))
      s.expectHas(CopyShareLink.make({ thread: 't1', link: kept, from: 'foot' }))
      s.resolve(CopyShareLink, ShareMessage.CopiedLink({ copied: true }))
      // Only a person who has not joined gets a link to copy: Lee's single use is spent.
      s.expect(Locator.inside(Locator.attr('data-share-invite', 'inv_lee'), Locator.attr('data-share', 'copy-invite'))).toBeAbsent()
      s.click(Locator.inside(Locator.attr('data-share-invite', 'inv_mia'), Locator.attr('data-share', 'copy-invite')))
      s.expectHas(CopyShareLink.make({ thread: 't1', link: forMia, from: 'invite:inv_mia' }))
      s.resolve(CopyShareLink, ShareMessage.CopiedInvite({ id: 'inv_mia', copied: true }))
      s.expect(Locator.inside(Locator.attr('data-share-invite', 'inv_mia'), Locator.attr('data-share', 'copy-invite'))).toHaveAttribute(
        'aria-label',
        "Copied Mia's link",
      )
      const resetting = { _tag: 'Reset' as const, thread: 't1', id: 'inv_link', label: 'Anyone with the link' }
      s.click(Locator.attr('data-share', 'reset-link'))
      s.expectHas(AskShareChange.make({ change: resetting }))
      s.resolve(AskShareChange, ShareMessage.Confirmed({ change: resetting }))
      s.expectHas(RunShareChange.make({ change: resetting }))
      s.resolve(RunShareChange, ShareMessage.Changed({ notice: 'Link reset: the old one no longer works. Copy the new link to share it.' }))
      s.resolve(LoadShare, reloaded)
      s.expect(Locator.attr('data-share', 'notice')).toHaveText(/Link reset/)
    }),
  )

  // The owner asked twice for no dialog here (owner round 44): Share hangs from its button as Figma's and Linear's do,
  // nothing dims the page, and a press outside or Escape closes it with the name typed kept for the next open.
  it.effect('hangs from the Share button with no backdrop; Escape or a press outside closes it and keeps the name typed', () =>
    Effect.gen(function* () {
      const s = yield* openSheet
      s.expect(sheet).toExist()
      s.expect(Locator.attr('aria-modal', 'true')).toBeAbsent()
      s.expect(Locator.attr('data-share', 'backdrop')).toBeAbsent()
      s.type(Locator.attr('data-share', 'invite-name'), 'Mia')
      // Focus leaving (the remove confirmation, a select's list) is not a close.
      s.childEmit(Popover, 'share', PopoverEvents.RequestedClose({ reason: 'focus-out' }))
      s.expect(sheet).toExist()
      s.childEmit(Popover, 'share', PopoverEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(sheet).toBeAbsent()
      s.childEmit(Popover, 'share', pressed)
      s.resolve(LoadShare, shared)
      s.expect(Locator.attr('data-share', 'invite-name')).toHaveValue('Mia')
      s.childEmit(Popover, 'share', PopoverEvents.RequestedClose({ reason: 'outside-press' }))
      s.expect(sheet).toBeAbsent()
    }),
  )

  // IF1 (line ^sh8thw2k): the sheet's first choice is This thread or Whole installation, for the installation's owner only.
  it.effect('the installation owner picks This thread or Whole installation first; Whole installation leads to Settings › Members', () =>
    Effect.gen(function* () {
      const guest = yield* openSheet
      guest.expect(Locator.attr('data-share-scope', 'installation')).toBeAbsent()

      const s = yield* openSheetWith(ShareMessage.Loaded({ ...shared, installation: true }))
      s.expect(Locator.attr('data-share-scope', 'thread')).toHaveAttribute('aria-checked', 'true')
      s.expect(Locator.attr('data-share', 'invite-row')).toExist()
      s.click(Locator.attr('data-share-scope', 'installation'))
      s.expect(Locator.attr('data-share-scope', 'installation')).toHaveAttribute('aria-checked', 'true')
      s.expect(Locator.attr('data-share', 'invite-row')).toBeAbsent()
      s.expect(Locator.attr('data-share', 'invite-installation')).toHaveAttribute('href', '/?settings=plugin:members.members')
      s.click(Locator.attr('data-share-scope', 'thread'))
      s.expect(Locator.attr('data-share', 'invite-row')).toExist()
    }),
  )

  it.effect('Copy link, or New link when the sheet holds no link, sits in the foot beside who needs approval: one row, no lone button under the list', () =>
    Effect.gen(function* () {
      const s = yield* openSheet
      const foot = Locator.attr('data-share', 'foot')
      // The link for anyone was made before this sheet opened and the server keeps none (IF9): New link stands in for Copy.
      s.expect(Locator.inside(foot, Locator.attr('data-share', 'new-link'))).toHaveText(/New link/)
      s.expect(Locator.inside(foot, Locator.attr('data-share', 'policy'))).toHaveText('Needs permission')
      s.expect(Locator.inside(Locator.attr('data-share', 'invite-row'), Locator.attr('data-share', 'invite'))).toHaveText('Invite')
    }),
  )

  it.effect('sharing from this computer offers Make reachable; Turn on starts the tunnel and shows its address and Stop', () =>
    Effect.gen(function* () {
      const s = yield* openSheetWith(fromThisComputer)
      const reach = Locator.attr('data-share', 'reach')
      s.expect(reach).toHaveAttribute('data-reach', 'off')
      s.expect(reach).toHaveText(/Make reachable from the internet\s*Tailscale Funnel gives this server a public https address until notrecode stops\s*Turn on/)
      s.click(Locator.attr('data-share', 'make-reachable'))
      s.expectHas(SetReach.make({ on: true, provider: 'tailscale-funnel' }))
      s.resolve(SetReach, ShareMessage.Reached({ reach: online }))
      s.resolve(LoadShare, ShareMessage.Loaded({ ...shared, reach: online }))
      s.expect(reach).toHaveAttribute('data-reach', 'on')
      s.expect(reach).toHaveText(/Reachable from the internet\s*box-a\.tail0000\.ts\.net:10000 · Tailscale Funnel\s*Stop/)
      s.click(Locator.attr('data-share', 'stop-reach'))
      s.expectHas(SetReach.make({ on: false, provider: 'tailscale-funnel' }))
      s.resolve(SetReach, ShareMessage.Reached({ reach: offline }))
      s.resolve(LoadShare, fromThisComputer)
      s.expect(reach).toHaveAttribute('data-reach', 'off')
    }),
  )

  it.effect('both tunnels usable shows a chooser beside Turn on, and Turn on starts the one picked; one usable shows none', () =>
    Effect.gen(function* () {
      const pickCloudflare = SelectFieldEvents.Changed({ value: 'cloudflared' })
      const single = yield* openSheetWith(fromThisComputer)
      single.expect(Locator.attr('data-share', 'make-reachable')).toExist()
      assert.throws(() => single.childEmit(SelectField, 'reach-provider', pickCloudflare), /.+/u, 'one usable tunnel: no chooser')
      const both = { ...offline, usable: ['tailscale-funnel' as const, 'cloudflared' as const] }
      const s = yield* openSheetWith(ShareMessage.Loaded({ ...shared, reach: both }))
      s.childEmit(SelectField, 'reach-provider', pickCloudflare)
      s.expect(Locator.attr('data-share', 'reach')).toHaveText(/Cloudflare tunnel gives this server a public https address/)
      s.click(Locator.attr('data-share', 'make-reachable'))
      s.expectHas(SetReach.make({ on: true, provider: 'cloudflared' }))
      s.resolve(SetReach, ShareMessage.ReachFailed({ message: 'settled', link: null }))
    }),
  )

  it.effect('a tailnet without Funnel answers its one-click Allow Funnel link in the row', () =>
    Effect.gen(function* () {
      const s = yield* openSheetWith(fromThisComputer)
      s.click(Locator.attr('data-share', 'make-reachable'))
      s.resolve(
        SetReach,
        ShareMessage.ReachFailed({ message: 'Tailscale Funnel is not turned on for this tailnet yet', link: 'https://login.tailscale.com/f/funnel?node=nX' }),
      )
      s.expect(Locator.attr('data-share', 'reach-error')).toHaveText(/not turned on for this tailnet yet\s*Allow Funnel/)
      s.expect(Locator.attr('data-share', 'allow-funnel')).toHaveAttribute('href', 'https://login.tailscale.com/f/funnel?node=nX')
    }),
  )

  it.effect('Anyone with the link while only this computer can open it waits for Turn on, then makes the link', () =>
    Effect.gen(function* () {
      const s = yield* openSheetWith(ShareMessage.Loaded({ ...shared, invites: [], reach: offline }))
      s.expect(Locator.attr('data-share', 'reach')).toBeAbsent()
      s.childEmit(SelectField, 'general', SelectFieldEvents.Changed({ value: 'anyone' }))
      s.click(Locator.attr('data-share', 'create-link'))
      s.expect(Locator.attr('data-share', 'reach')).toHaveAttribute('data-reach', 'off')
      s.click(Locator.attr('data-share', 'make-reachable'))
      s.resolve(SetReach, ShareMessage.Reached({ reach: online }))
      s.expectHas(
        CreateShareInvite.make({ thread: 't1', from: 'link', target: 'anyone', name: '', role: 'commenter', maxUses: 10, ttlSeconds: 86400, intent: '' }),
      )
      s.resolve(CreateShareInvite, ShareMessage.ChangeFailed({ message: 'settled' }))
    }),
  )

  it.effect('a tailnet-only publicUrl still offers Make reachable from the internet, while a public domain hides it', () =>
    Effect.gen(function* () {
      const publicSheet = yield* openSheetWith(shared)
      publicSheet.expect(Locator.attr('data-share', 'reach')).toBeAbsent()

      const tailnetOnly = {
        origin: 'https://mac.taile111.ts.net:8444',
        running: false,
        tunnel: true,
        provider: 'cloudflared' as const,
        usable: ['cloudflared' as const],
        why: null,
      }
      const cloudflareOnline = { ...tailnetOnly, origin: 'https://abc.trycloudflare.com', running: true }
      const s = yield* openSheetWith(ShareMessage.Loaded({ ...shared, invites: [], links: {}, reach: tailnetOnly }))
      const reach = Locator.attr('data-share', 'reach')
      s.expect(reach).toHaveAttribute('data-reach', 'off')
      s.expect(reach).toHaveText(
        /Make reachable from the internet\s*Tailnet only \(mac\.taile111\.ts\.net:8444\) · Cloudflare tunnel gives a public https address until notrecode stops\s*Turn on/,
      )
      s.click(Locator.attr('data-share', 'make-reachable'))
      s.expectHas(SetReach.make({ on: true, provider: 'cloudflared' }))
      s.resolve(SetReach, ShareMessage.Reached({ reach: cloudflareOnline }))
      s.resolve(LoadShare, ShareMessage.Loaded({ ...shared, invites: [], links: {}, reach: cloudflareOnline }))
      s.expect(reach).toHaveAttribute('data-reach', 'on')
      s.expect(reach).toHaveText(/Reachable from the internet\s*abc\.trycloudflare\.com · Cloudflare tunnel\s*Stop/)
    }),
  )

  // D66–D68 (an outsider signs in with a code): who waits at the door, the in-person code, and what a link can grant.
  it.effect('a browser waiting on a named link shows as "Ana is waiting · amber-otter" with Approve and Deny', () =>
    Effect.gen(function* () {
      const waiting = ShareMessage.Loaded({
        ...shared,
        waiting: [
          {
            id: 'req_1',
            invite: 'inv_ana',
            name: 'Ana',
            matchCode: 'amber-otter',
            device: 'Safari on iPhone',
            createdAt: now - 60_000,
            expiresAt: now + 540_000,
          },
        ],
      })
      const s = yield* openSheetWith(waiting)
      const row = Locator.attr('data-share-waiting', 'amber-otter')
      s.expect(row).toHaveText(/Ana is waiting\s*amber-otter · Safari on iPhone\s*Approve\s*Deny/)
      s.click(Locator.inside(row, Locator.attr('data-share', 'approve')))
      s.expectHas(DecideJoin.make({ code: 'req_1', label: 'Ana', decision: 'approve' }))
      s.resolve(DecideJoin, ShareMessage.Changed({ notice: 'Ana is in.' }))
      s.resolve(LoadShare, shared)
      s.expect(row).toBeAbsent()
      s.expect(Locator.attr('data-share', 'notice')).toHaveText('Ana is in.')

      const again = yield* openSheetWith(waiting)
      again.click(Locator.inside(row, Locator.attr('data-share', 'deny')))
      again.expectHas(DecideJoin.make({ code: 'req_1', label: 'Ana', decision: 'deny' }))
      again.resolve(DecideJoin, ShareMessage.Changed({ notice: 'Ana was not let in.' }))
      again.resolve(LoadShare, shared)
    }),
  )

  it.effect('a pending person shows a six-character code with the QR of /join and the warning; a joined guest names the browser', () =>
    Effect.gen(function* () {
      const pendingMia = invite('inv_mia', { name: 'Mia', status: 'pending', uses: 0, joined: [] })
      const withDevice = invite('inv_lee', { joined: [{ participant: 'guest:inv_lee:1', name: 'Lee', at: now - 7_200_000, device: 'Safari on iPhone' }] })
      const s = yield* openSheetWith(ShareMessage.Loaded({ ...shared, invites: [withDevice, pendingMia, ...shared.invites.slice(1)] }))
      s.expect(Locator.attr('data-share-invite', 'inv_lee')).toHaveText(/Lee\s*Guest · Safari on iPhone · joined 2h ago/)
      s.expect(Locator.inside(Locator.attr('data-share-invite', 'inv_lee'), Locator.attr('data-share', 'show-code'))).toBeAbsent()
      s.click(Locator.inside(Locator.attr('data-share-invite', 'inv_mia'), Locator.attr('data-share', 'show-code')))
      s.expectHas(ShowJoinCode.make({ id: 'inv_mia' }))
      s.resolve(ShowJoinCode, ShareMessage.CodeShown({ id: 'inv_mia', code: 'K7Q2MX', joinUrl: 'https://studio.example.com/join', expiresAt: now + 900_000 }))
      s.expectHas(MakeShareQr.make({ link: 'https://studio.example.com/join' }))
      s.resolve(MakeShareQr, ShareMessage.QrReady({ qr: { mask: 'url("data:image/svg+xml,%3Csvg%3E")', modules: 25 } }))
      s.expect(Locator.attr('data-share', 'code-text')).toHaveText('K7Q2MX')
      s.expect(Locator.attr('data-share', 'join-code')).toHaveText(/Type it on studio\.example\.com\/join/)
      s.expect(Locator.attr('data-share', 'qr-code')).toHaveAttribute('aria-label', 'QR code of the join page')
      s.expect(Locator.attr('data-share', 'code-warning')).toHaveText('Send the code by a different channel than the link.')
      s.click(Locator.attr('data-share', 'hide-code'))
      s.expect(Locator.attr('data-share', 'join-code')).toBeAbsent()
    }),
  )

  // At 1280x800 a pending person's Copy, Show code, Invite a phone and role filled the 420 px sheet and hid the name: the
  // name now ends in an ellipsis that says itself in full on hover, and the controls wrap under it instead.
  it.effect('a long pending name is cut with its whole self in a tip, beside every control of its row', () =>
    Effect.gen(function* () {
      const long = 'Maximiliana Wojciechowska-Hargreaves'
      const pending = invite('inv_mia', { name: long, status: 'pending', uses: 0, joined: [] })
      const s = yield* openSheetWith(ShareMessage.Loaded({ ...shared, invites: [pending, ...shared.invites], phones: true }))
      const row = Locator.attr('data-share-invite', 'inv_mia')
      s.expect(Locator.inside(row, Locator.attr('data-share', 'name'))).toHaveAttribute('data-tip', long)
      s.expect(Locator.inside(row, Locator.attr('data-share', 'name'))).toHaveText(long)
      for (const control of ['show-code', 'invite-phone']) s.expect(Locator.inside(row, Locator.attr('data-share', control))).toExist()
    }),
  )

  it.effect('a member row keeps Needs permission and its role together at the row’s end, so a wrap moves both (M61)', () =>
    Effect.gen(function* () {
      const pending = invite('inv_mia', { name: 'Mia', status: 'pending', uses: 0, joined: [] })
      const s = yield* openSheetWith(ShareMessage.Loaded({ ...shared, invites: [pending, ...shared.invites], phones: true }))
      const trail = Locator.inside(Locator.attr('data-share-person', 'bea'), Locator.attr('data-share', 'trail'))
      s.expect(Locator.inside(trail, Locator.attr('data-share', 'needs-approval'))).toHaveText('Needs permission')
      s.expect(Locator.inside(trail, Locator.attr('data-share', 'name'))).toBeAbsent()
      // A row's control is the trail's too: a pending person's Show code and Invite a phone move with their role.
      const pendingTrail = Locator.inside(Locator.attr('data-share-invite', 'inv_mia'), Locator.attr('data-share', 'trail'))
      for (const control of ['show-code', 'invite-phone']) s.expect(Locator.inside(pendingTrail, Locator.attr('data-share', control))).toExist()
    }),
  )

  it.effect('Invite a phone on a pending person shows the pairing QR and link its phone opens; without the relay there is no such button (M53)', () =>
    Effect.gen(function* () {
      const pendingMia = invite('inv_mia', { name: 'Mia', status: 'pending', uses: 0, joined: [] })
      const without = yield* openSheetWith(ShareMessage.Loaded({ ...shared, invites: [pendingMia, ...shared.invites] }))
      without.expect(Locator.attr('data-share', 'invite-phone')).toBeAbsent()

      const s = yield* openSheetWith(ShareMessage.Loaded({ ...shared, invites: [pendingMia, ...shared.invites], phones: true }))
      s.expect(Locator.inside(Locator.attr('data-share-invite', 'inv_lee'), Locator.attr('data-share', 'invite-phone'))).toBeAbsent()
      const button = Locator.inside(Locator.attr('data-share-invite', 'inv_mia'), Locator.attr('data-share', 'invite-phone'))
      s.expect(button).toHaveText('Invite a phone')
      s.click(button)
      s.expectHas(ShowPhoneLink.make({ id: 'inv_mia', label: 'Mia' }))
      const link = 'https://app.notrecode.test/#pair=r.example~abc~did~p1~secret~t1'
      s.resolve(ShowPhoneLink, ShareMessage.PhoneLinkShown({ id: 'inv_mia', label: 'Mia', link, expiresAt: now + 600_000 }))
      s.expectHas(MakeShareQr.make({ link }))
      s.resolve(MakeShareQr, ShareMessage.QrReady({ qr: { mask: 'url("data:image/svg+xml,%3Csvg%3E")', modules: 25 } }))
      s.expect(Locator.attr('data-share', 'phone-link')).toHaveText(/Scan with Mia’s phone/)
      s.expect(Locator.attr('data-share', 'qr-code')).toHaveAttribute('aria-label', 'QR code of the phone pairing link')
      s.expect(Locator.attr('data-share', 'phone-link-url')).toHaveText(link)
      s.expect(Locator.attr('data-share', 'phone-link')).toHaveText(/compare the code it shows/)
      s.click(Locator.attr('data-share', 'hide-phone'))
      s.expect(Locator.attr('data-share', 'phone-link')).toBeAbsent()
      s.expect(Locator.attr('data-share', 'qr-code')).toBeAbsent()
    }),
  )

  it.effect('a phone link the relay refuses says why in the sheet (M53)', () =>
    Effect.gen(function* () {
      const pendingMia = invite('inv_mia', { name: 'Mia', status: 'pending', uses: 0, joined: [] })
      const s = yield* openSheetWith(ShareMessage.Loaded({ ...shared, invites: [pendingMia, ...shared.invites], phones: true }))
      s.click(Locator.inside(Locator.attr('data-share-invite', 'inv_mia'), Locator.attr('data-share', 'invite-phone')))
      s.resolve(ShowPhoneLink, ShareMessage.ChangeFailed({ message: 'Mia already has a phone paired. Try again.' }))
      s.expect(Locator.attr('data-share', 'phone-link')).toBeAbsent()
      s.expect(Locator.attr('role', 'alert')).toHaveText('Mia already has a phone paired. Try again.')
    }),
  )

  it.effect('Open to phone requests shows the relay link and its QR, Close takes the thread off, and without the relay the row is absent (M63)', () =>
    Effect.gen(function* () {
      const without = yield* openSheet
      without.expect(Locator.attr('data-share', 'phone-requests')).toBeAbsent()

      const s = yield* openSheetWith(ShareMessage.Loaded({ ...shared, phones: true }))
      const row = Locator.attr('data-share', 'phone-requests')
      s.expect(row).toHaveAttribute('data-requests', 'closed')
      s.expect(row).toHaveText(/Phone requests/)
      s.click(Locator.attr('data-share', 'open-requests'))
      s.expectHas(SetPhoneRequests.make({ thread: 't1', open: true }))
      const link = 'https://app.notrecode.test/#ask=r.example~abc~did~t1'
      s.resolve(SetPhoneRequests, ShareMessage.PhoneRequestsSet({ link }))
      s.expectHas(MakeShareQr.make({ link }))
      s.resolve(MakeShareQr, ShareMessage.QrReady({ qr: { mask: 'url("data:image/svg+xml,%3Csvg%3E")', modules: 25 } }))
      s.expect(row).toHaveAttribute('data-requests', 'open')
      s.expect(Locator.attr('data-share', 'ask-link')).toHaveText(/Scan with the phone that asks/)
      s.expect(Locator.attr('data-share', 'qr-code')).toHaveAttribute('aria-label', 'QR code of the thread’s phone link')
      s.expect(Locator.attr('data-share', 'ask-link-url')).toHaveText(link)
      s.expect(Locator.attr('data-share', 'ask-link')).toHaveText(/two words/)
      // Done hides the QR; the thread stays open, and Show link brings the same link back.
      s.click(Locator.attr('data-share', 'hide-ask'))
      s.expect(Locator.attr('data-share', 'ask-link')).toBeAbsent()
      s.expect(row).toHaveAttribute('data-requests', 'open')
      s.click(Locator.attr('data-share', 'show-requests'))
      s.expectHas(MakeShareQr.make({ link }))
      s.resolve(MakeShareQr, ShareMessage.QrReady({ qr: { mask: 'url("data:image/svg+xml,%3Csvg%3E")', modules: 25 } }))
      s.expect(Locator.attr('data-share', 'ask-link-url')).toHaveText(link)
      s.click(Locator.attr('data-share', 'close-requests'))
      s.expectHas(SetPhoneRequests.make({ thread: 't1', open: false }))
      s.resolve(SetPhoneRequests, ShareMessage.PhoneRequestsSet({ link: null }))
      s.expect(row).toHaveAttribute('data-requests', 'closed')
      s.expect(Locator.attr('data-share', 'ask-link')).toBeAbsent()
    }),
  )

  it.effect('a thread already open to phone requests reads open after a reload, and a refusal says why (M63)', () =>
    Effect.gen(function* () {
      const link = 'https://app.notrecode.test/#ask=r.example~abc~did~t1'
      const s = yield* openSheetWith(ShareMessage.Loaded({ ...shared, phones: true, askLink: link }))
      s.expect(Locator.attr('data-share', 'phone-requests')).toHaveAttribute('data-requests', 'open')
      s.expect(Locator.attr('data-share', 'ask-link')).toBeAbsent()
      s.click(Locator.attr('data-share', 'close-requests'))
      s.resolve(SetPhoneRequests, ShareMessage.ChangeFailed({ message: 'the relay is not reachable. Try again.' }))
      s.expect(Locator.attr('role', 'alert')).toHaveText('the relay is not reachable. Try again.')
      s.expect(Locator.attr('data-share', 'phone-requests')).toHaveAttribute('data-requests', 'open')
    }),
  )

  it.effect('changing a live link cannot silently grant prompting', () =>
    Effect.gen(function* () {
      const s = yield* openSheet
      s.childEmit(SelectField, 'general-role', SelectFieldEvents.Changed({ value: 'member' }))
      s.expectNone()
      s.expect(Locator.attr('data-share', 'notice')).toBeAbsent()
    }),
  )
  it.effect('stopped links leave removable guests and a restricted sheet', () =>
    Effect.gen(function* () {
      const stopped = invite('inv_link', {
        target: 'anyone',
        stopped: true,
        status: 'joined',
        joined: [{ participant: 'guest:inv_link:1', name: 'Bea', at: now }],
      })
      const s = yield* openSheetWith(ShareMessage.Loaded({ ...shared, invites: [stopped] }))
      s.expect(Locator.attr('data-share', 'general')).toHaveAttribute('data-access', 'restricted')
      s.expect(Locator.attr('data-share-guest', 'guest:inv_link:1')).toHaveText(/Stopped link/)
      s.expect(Locator.attr('data-share', 'remove-guest')).toExist()
      s.expect(Locator.attr('data-share', 'qr')).toBeAbsent()
    }),
  )

  it.effect('shared prompting waits by default and warns before immediate access', () =>
    Effect.gen(function* () {
      const s = yield* openSheetWith(ShareMessage.Loaded({ ...shared, invites: [] }))
      s.childEmit(SelectField, 'general', SelectFieldEvents.Changed({ value: 'anyone' }))
      s.childEmit(SelectField, 'draft-role', SelectFieldEvents.Changed({ value: 'member' }))
      for (const label of ['Who', 'Can', 'Starts', 'Limit', 'Ends']) s.expect(Locator.attr('data-share-row', label)).toExist()
      s.expect(Locator.attr('data-share', 'warning')).toBeAbsent()
      s.expect(Locator.attr('data-share', 'policy')).toHaveText(/Needs permission/)
      s.childEmit(SelectField, 'limit', SelectFieldEvents.Changed({ value: '3' }))
      s.childEmit(SelectField, 'expiry', SelectFieldEvents.Changed({ value: '3600' }))
      s.click(Locator.attr('data-share', 'create-link'))
      s.expectHas(CreateShareInvite.make({ thread: 't1', from: 'link', target: 'anyone', name: '', role: 'member', maxUses: 3, ttlSeconds: 3600, intent: '' }))
      s.resolve(CreateShareInvite, ShareMessage.ChangeFailed({ message: 'Try again' }))
      s.childEmit(SelectField, 'admission', SelectFieldEvents.Changed({ value: 'now' }))
      s.expect(Locator.attr('data-share', 'warning')).toHaveText(/your machine and accounts/)
      s.expect(Locator.attr('data-share', 'policy')).toHaveText(/Needs permission/)
      s.click(Locator.attr('data-share', 'create-link'))
      s.expectHas(
        CreateShareInvite.make({
          thread: 't1',
          from: 'link',
          target: 'anyone',
          name: '',
          role: 'member',
          immediate: true,
          maxUses: 3,
          ttlSeconds: 3600,
          intent: '',
        }),
      )
      s.resolve(CreateShareInvite, ShareMessage.ChangeFailed({ message: 'settled' }))
    }),
  )
})
