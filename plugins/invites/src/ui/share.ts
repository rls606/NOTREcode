import { pageCode } from '@notrecode/web-plugin/page-part'
import { Command, Component, Subscription, UiSchema, type View } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import {
  ApprovalPolicy,
  membersMe,
  orgsList,
  type Right,
  ThreadAccess,
  threadsAccess,
  threadsApprovalsSet,
  threadsShare,
  threadsUnshare,
} from '@notrecode/members/contracts'
import { ownThreadChanges } from '@notrecode/members/audience-signal'
import { ProfileAgent, participantsResolve } from '@notrecode/participants/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { agentTile, agentToneSlot } from '@notrecode/web-plugin/agent-tile'
import { anchoredPanel } from '@notrecode/web-plugin/anchored-panel'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Intent, KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { closeButton } from '@notrecode/web-plugin/dialog-chrome'
import { QrCode, qrView as kitQr } from '@notrecode/web-plugin/qr'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { ShareIntent } from '@notrecode/web-plugin/share-intent'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PageAddress } from '@notrecode/web-plugin/page-address'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { onServerMachine } from '@notrecode/web-plugin/viewer'
import { tunnelStart, tunnelStatus, tunnelStop } from '@notrecode/tunnel/contracts'
import { webPublicOrigin } from '@notrecode/web-auth/contracts'
import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { Clock, Effect, Layer, Match, Schema, Stream } from 'effect'
import {
  Invite,
  invitesApprove,
  invitesCode,
  invitesPhoneLink,
  invitesAskLink,
  invitesCreate,
  invitesDeny,
  invitesList,
  invitesNewLink,
  invitesPending,
  invitesRemoveGuest,
  invitesReset,
  invitesRevoke,
  JoinRequest,
} from '../contracts.ts'
import { PublishTab } from './publish.ts'

/**
 * Share, in the thread header (multiplayer M8, §8.6; rebuilt for owner round 38, then split as Google Docs for the round
 * 40 council): on top, invite one person by name; then General access — Restricted, or anyone with the link and its role
 * (an invitation for anyone, D17); then everyone with access, each with a role named by what it allows (View, Comment,
 * Prompt agents; the owner fixed) whose last choice removes them, and a Needs approval mark where the thread's policy asks
 * (D39); and at the foot who needs approval in this thread (a select) and a Copy link that only copies, its QR code behind
 * a small button. Roles change in place through `threads.share` (an invitation's guests through
 * their grant pattern); removing a person is `threads.unshare`, a guest or the link `invites.revoke`. Only a person who
 * may manage the thread sees Share.
 */

/** The roles the sheet offers, named by what they allow (council round 40), as their rights (D17's invitation roles). */
const roleRights = {
  viewer: ['read'],
  commenter: ['read', 'comment'],
  member: ['read', 'queue', 'steer'],
  /** What Allow on an ask to edit grants: the shared panels alone, no message to the agents. Shown, never offered. */
  editor: ['read', 'edit'],
} as const satisfies Record<string, ReadonlyArray<Right>>
const RoleChoice = Schema.Literals(['viewer', 'commenter', 'member', 'editor'])
type RoleChoice = typeof RoleChoice.Type
/** The roles an invitation can carry: Edit panels comes only from an allowed ask to edit. */
const InviteRole = Schema.Literals(['viewer', 'commenter', 'member'])
type InviteRole = typeof InviteRole.Type

const roleOptions: ReadonlyArray<{ readonly value: RoleChoice; readonly label: string }> = [
  { value: 'viewer', label: 'View' },
  { value: 'commenter', label: 'Comment' },
  { value: 'member', label: 'Prompt agents' },
]

/** The role an allowed ask to edit leaves: a row that holds it shows it as what it is, nobody picks it from the list. */
const editorOption = { value: 'editor', label: 'Edit panels' } as const

const LinkLimits = { ttlSeconds: Schema.optionalKey(Schema.Int), maxUses: Schema.optionalKey(Schema.Int) }
const LinkSettings = { ...LinkLimits, immediate: Schema.optionalKey(Schema.Boolean) }
const DraftLink = Schema.Struct({ role: InviteRole, immediate: Schema.Boolean, maxUses: Schema.Int, ttlSeconds: Schema.Int })

/** A live link cannot be upgraded to prompting. Choose admission when making a new link. */
const linkRoleOptions = roleOptions.filter(option => option.value !== 'member')

/** The roles a row's select offers: a team is at most a commenter (D73), so its row has no Prompt agents the server would cap. */
export const roleChoicesFor = (participant: string): ReadonlyArray<{ readonly value: RoleChoice; readonly label: string }> =>
  participant.startsWith('org:') ? roleOptions.filter(option => option.value !== 'member') : roleOptions

/** The role a set of rights adds up to: approving rides on prompting (the owner decides who approves, D39). */
const choiceOf = (rights: ReadonlyArray<string>): RoleChoice => {
  if (rights.includes('queue') || rights.includes('steer')) return 'member'
  if (rights.includes('comment')) return 'commenter'
  if (rights.includes('edit')) return 'editor'
  return 'viewer'
}

/** Who needs approval (D39): the thread's own choice, picked in Share's foot; a new thread starts from `members.defaultApprovals`. */
const policyLabel = { everyone: 'Everyone but the owner', 'by-role': 'People who cannot approve', nobody: 'Nobody' } satisfies Record<ApprovalPolicy, string>

/** Whether this thread's policy makes the agent of someone with these rights wait for the owner (`members` asksApproval). */
const needsApproval = (rights: ReadonlyArray<string>, policy: ApprovalPolicy): boolean => {
  if (!rights.includes('queue') && !rights.includes('steer')) return false
  if (policy === 'nobody') return false
  return policy === 'everyone' || !rights.includes('approve')
}

const approvalOptions = Object.entries(policyLabel).map(([value, label]) => ({ value, label }))
const decodePolicy = Schema.decodeUnknownOption(ApprovalPolicy)

const anyoneLabel = 'Anyone with the link'

export const ShareChange = Schema.Union([
  /** D43's Reset link: a new code for the invitation, every session opened through the old one ended. */
  Schema.TaggedStruct('Reset', { thread: Schema.String, id: Schema.String, label: Schema.String }),
  Schema.TaggedStruct('Unshare', { thread: Schema.String, participant: Schema.String, label: Schema.String }),
  /** One guest of the link for anyone (D86): that guest leaves, the link stays for everyone else. */
  Schema.TaggedStruct('RemoveGuest', { thread: Schema.String, invite: Schema.String, guest: Schema.String, label: Schema.String }),
  /** One guest's invitation, or every live link for anyone (General access back to Restricted). */
  Schema.TaggedStruct('Revoke', {
    thread: Schema.String,
    ids: Schema.Array(Schema.String),
    label: Schema.String,
    stopOnly: Schema.optionalKey(Schema.Boolean),
  }),
  /** `until`: the end an invitation's grant already has (M71), kept, since sharing again without one would forget it. */
  Schema.TaggedStruct('Role', {
    thread: Schema.String,
    participant: Schema.String,
    label: Schema.String,
    role: RoleChoice,
    until: Schema.optionalKey(Schema.Number),
  }),
  /** Who needs approval in this thread (D39); Nobody asks first. */
  Schema.TaggedStruct('Approvals', { thread: Schema.String, policy: ApprovalPolicy }),
  /** A team picked from Invite by name's suggestions: every member reaches the thread, at most as a commenter (D73). */
  Schema.TaggedStruct('Org', { thread: Schema.String, org: Schema.String, label: Schema.String, role: Schema.Literals(['viewer', 'commenter']) }),
])
export type ShareChange = typeof ShareChange.Type

const LinkTarget = Schema.Literals(['anyone', 'person'])
type LinkTarget = typeof LinkTarget.Type

/** General access (Docs): only people with access, or anyone with the link (a live invitation for anyone). */
const GeneralAccess = Schema.Literals(['restricted', 'anyone'])
const generalOptions: ReadonlyArray<{ readonly value: typeof GeneralAccess.Type; readonly label: string }> = [
  { value: 'restricted', label: 'Restricted' },
  { value: 'anyone', label: anyoneLabel },
]

/**
 * A link just made: the server keeps no code, so the sheet shows it until it closes. `from` says which row made it (the
 * link row or the invite-by-name row) and `role` what it grants, so Copy link copies it again instead of minting another.
 */
const Minted = Schema.Struct({ from: Schema.Literals(['link', 'name']), target: LinkTarget, role: RoleChoice, label: Schema.String, link: Schema.String })

/**
 * Whether people elsewhere can open this server (Tailscale's Funnel toggle, VS Code's port visibility): the public origin
 * every link is built on (`web.publicOrigin`), the tunnel this sheet can start or stop, and which program it would use.
 * `tunnel: false` while the tunnel plugin is off, so the sheet offers nothing it cannot do.
 */
const Reach = Schema.Struct({
  origin: Schema.NullOr(Schema.String),
  running: Schema.Boolean,
  tunnel: Schema.Boolean,
  /** The tunnel Turn on starts: the running one, else `tunnel.provider`'s pick, else the first usable. */
  provider: Schema.Literals(['tailscale-funnel', 'cloudflared', 'none']),
  /** Every tunnel this machine can use now; more than one shows a chooser beside Turn on. */
  usable: Schema.Array(Schema.Literals(['tailscale-funnel', 'cloudflared'])),
  /** Why the preferred tunnel cannot start (Funnel not allowed on the tailnet), when that is the case. */
  why: Schema.NullOr(Schema.String),
})
type Reach = typeof Reach.Type

/** What Share learns from one profile read, by participant: names, pictures (`data:` URLs) and which ones are agents. */
type ProfileReads = { names: Record<string, string>; pictures: Record<string, string>; agents: Record<string, ProfileAgent> }

/** One of the caller's organizations, offered under Invite by name (D73): its name and how many members it has. */
export const OrgChoice = Schema.Struct({ id: Schema.String, name: Schema.String, members: Schema.NullOr(Schema.Number) })
export type OrgChoice = typeof OrgChoice.Type

/** The teams whose name holds what was typed, those already sharing the thread left out. */
const orgSuggestions = (orgs: ReadonlyArray<OrgChoice>, typed: string, access: ThreadAccess | null): ReadonlyArray<OrgChoice> => {
  const needle = typed.trim().toLowerCase()
  if (needle === '') return []
  const granted = new Set((access?.grants ?? []).map(grant => grant.participant))
  return orgs.filter(org => !granted.has(`org:${org.id}`) && (org.name.toLowerCase().includes(needle) || org.id.toLowerCase().includes(needle))).slice(0, 5)
}

/**
 * Nobody but its creator reaches the thread: not its organization, nor a person, team or invitation (each invitation is
 * a `guest:` grant). Share then wears a padlock, as Docs' Share does on a restricted file, and the header's reach chip
 * stays quiet instead of saying `Private` beside it (owner 2026-12-20: "Organization 2 fois et share, ça multiplie trop").
 */
export const keptToCreator = (access: ThreadAccess) =>
  !(access.enforced && access.visibility === 'shared' && access.org !== null) && access.grants.every(grant => grant.participant === access.createdBy)

const membersText = (count: number | null) => (count === null ? 'team' : count === 1 ? '1 member' : `${count} members`)

/** What a person asked for before the server was reachable: done the moment it is. */
const Pending = Schema.Struct({ ...LinkSettings, from: Schema.Literals(['link', 'name']), target: LinkTarget, name: Schema.String, role: InviteRole })

export const ShareMessage = UiSchema.TaggedEnum({
  Loaded: {
    threadId: Schema.String,
    access: ThreadAccess,
    invites: Schema.Array(Invite),
    names: Schema.Record(Schema.String, Schema.String),
    /** People's profile pictures as `data:` URLs, by participant: only the ones that have one. */
    pictures: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    /** Who each agent with access is (M33's `Profile.agent`), by participant; absent from a server older than the field. */
    agents: Schema.optionalKey(Schema.Record(Schema.String, ProfileAgent)),
    now: Schema.Number,
    reach: Reach,
    /** Browsers waiting on a named link for the sharer to let them in (D66); absent from a server without them. */
    ...LinkLimits,
    waiting: Schema.optionalKey(Schema.Array(JoinRequest)),
    /** The caller's organizations, suggested under Invite by name; absent when the members plugin offers none. */
    orgs: Schema.optionalKey(Schema.Array(OrgChoice)),
    /** The first Share on a solo home asked for this sheet (`ShareIntent`, multiplayer M34): it opens without a second press. */
    open: Schema.optionalKey(Schema.Boolean),
    /** M53 (D133): the relay is loaded, so a pending person's row offers Invite a phone; absent without it. */
    phones: Schema.optionalKey(Schema.Boolean),
    /** Publish (M23) is share-links' page: true only where share-links answers; absent (off) hides the Publish tab. */
    publish: Schema.optionalKey(Schema.Boolean),
    /** M63: the link phones ask on while the thread is open to phone requests; absent while it is closed. */
    askLink: Schema.optionalKey(Schema.String),
    /** IF1: the caller owns the installation, so the sheet's first choice offers Whole installation; absent otherwise. */
    installation: Schema.optionalKey(Schema.Boolean),
  },
  /** IF1: the sheet's first choice, This thread or Whole installation. */
  PickedScope: { value: Schema.String },
  /** The waiting browsers, read again every three seconds while the sheet is open. */
  WaitingLoaded: { waiting: Schema.Array(JoinRequest) },
  /** A waiting row's Approve or Deny, by the request's id, which two waiting browsers never share (`invites.approve` / `invites.deny`). */
  ClickedDecide: { code: Schema.String, label: Schema.String, decision: Schema.Literals(['approve', 'deny']) },
  /** A pending person's Show code: a six-character code to type on /join, and the QR of that page (D68). */
  ClickedShowCode: { id: Schema.String },
  CodeShown: { id: Schema.String, code: Schema.String, joinUrl: Schema.String, expiresAt: Schema.Number },
  /** A pending person's Invite a phone (D133): the relay pairing link their phone opens, as its QR, until Done. */
  ClickedInvitePhone: { id: Schema.String, label: Schema.String },
  PhoneLinkShown: { id: Schema.String, label: Schema.String, link: Schema.String, expiresAt: Schema.Number },
  HiddenPhone: {},
  /**
   * M63: General access's Phone requests: Open puts the thread's relay link up (`invites.askLink`), Close takes it down,
   * Show link and Done bring its QR back or put it away while the thread stays open.
   */
  ClickedPhoneRequests: { open: Schema.Boolean },
  PhoneRequestsSet: { link: Schema.NullOr(Schema.String) },
  ClickedShowRequests: {},
  HiddenRequests: {},
  /** Make reachable from the internet, and its Stop. */
  ClickedReach: {},
  ClickedStopReach: {},
  PickedProvider: { value: Schema.String },
  Reached: { reach: Reach },
  ReachFailed: { message: Schema.String, link: Schema.NullOr(Schema.String) },
  /** A pending person's row Copy: their kept link onto the clipboard. */
  ClickedCopyInvite: { id: Schema.String },
  CopiedInvite: { id: Schema.String, copied: Schema.Boolean },
  /** New link (IF9): a new code for one invitation whose link this sheet does not hold; the old link stops working. */
  ClickedNewLink: { id: Schema.String },
  NewLinkMade: { id: Schema.String, link: Schema.NullOr(Schema.String) },
  /** General access's Reset link, asked first. */
  ClickedReset: {},
  Hidden: {},
  Opened: {},
  Closed: {},
  /** The sheet's tabs: Share (people and the link) or Publish (a public page, M23). */
  PickedTab: { value: Schema.String },
  /** "Share from here" in a message's menu: Share opens on Publish, the range starting at that message. */
  PublishFrom: { threadId: Schema.String, messageId: Schema.String },
  /** "Share this thread" from the palette (`ShareIntent.event`, M36): the sheet opens on its Share tab. */
  ShareAsked: {},
  TypedName: { value: Schema.String },
  PickedInviteRole: { value: Schema.String },
  ClickedInvite: {},
  /** A team from Invite by name's suggestions: shared with every member of it. */
  PickedOrg: { id: Schema.String, name: Schema.String },
  /** General access: Restricted or anyone with the link, and that link's role. */
  PickedGeneral: { value: Schema.String },
  CreateLink: {},
  PickedLinkOption: { field: Schema.Literals(['role', 'admission', 'maxUses', 'ttlSeconds']), value: Schema.String },
  PickedGeneralRole: { value: Schema.String },
  /** The foot's Copy link: copies, never mints (council round 40). */
  ClickedCopyLink: {},
  CopiedLink: { copied: Schema.Boolean },
  Minted: { minted: Minted },
  CopyLink: {},
  Copied: { copied: Schema.Boolean },
  /** The QR code of the invite-by-name row's link, or of the link for anyone at the foot. */
  ToggledQr: { from: Schema.Literals(['link', 'name']) },
  HiddenCode: {},
  QrReady: { qr: QrCode },
  /** A row's role select: a role, or `remove` (the last choice, Docs' Remove access). */
  PickedRole: { participant: Schema.String, label: Schema.String, value: Schema.String, invite: Schema.NullOr(Schema.String) },
  /** The foot's Needs approval select: the thread's policy. */
  PickedApprovals: { value: Schema.String },
  Asked: { change: ShareChange },
  Confirmed: { change: ShareChange },
  Cancelled: {},
  Changed: { notice: Schema.String },
  /** Who the thread reaches changed elsewhere on the page (Keep private above the composer). */
  AudienceChanged: {},
  /** `intent`: the key a failed invite was sent with, kept so pressing it again acts once (`Intent`). */
  ChangeFailed: { message: Schema.String, intent: Schema.optionalKey(Schema.String) },
})
export type ShareMessage = typeof ShareMessage.Type

const liveAnyone = (invites: ReadonlyArray<Invite>) =>
  invites.find(invite => invite.target === 'anyone' && !invite.stopped && (invite.status === 'joined' || invite.status === 'pending'))

/** The link for anyone Copy and the QR code hand out: one this sheet made or renewed since it opened (the server keeps none). */
const anyoneLinkOf = (model: {
  readonly invites: ReadonlyArray<Invite>
  readonly links: Readonly<Record<string, string>>
  readonly minted: typeof Minted.Type | null
}) => {
  const link = liveAnyone(model.invites)
  if (link === undefined || link.uses >= link.maxUses) return null
  return model.links[link.id] ?? (model.minted !== null && model.minted.from === 'link' ? model.minted.link : null)
}

const isGuestPattern = (participant: string) => participant.startsWith('guest:')
const guestPattern = (invite: string) => `guest:${invite}:*`
/** Who an invitation's grant names: the guest already let in elsewhere it added to this thread (M71), else its pattern. */
const granteeOf = (invite: Invite) => invite.grantee ?? guestPattern(invite.id)

const unreachable: Reach = { origin: null, running: false, tunnel: false, provider: 'none', usable: [], why: null }

const providerLabel = { 'tailscale-funnel': 'Tailscale Funnel', cloudflared: 'Cloudflare tunnel' } as const

/**
 * The public origin and the tunnel, read together: copy actions remember the origin (`PageAddress`), so a link copied on
 * `127.0.0.1` names the address a friend can open. A tunnel plugin that is off, or a refused read, offers no Make reachable.
 * Both are other plugins' reads, so they go by id: a refused contract read tells the page Share has nothing to show this
 * person and takes it out of the header (`reportingNotExposed`), and the tunnel is off in the shipped profile.
 */
export const reachOf = Effect.fn('share reach read')(function* (client: KernelClient['Service']) {
  const origin = yield* client.invokeById(webPublicOrigin.id, {}).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(webPublicOrigin.output)),
    Effect.map(answer => answer.origin),
    Effect.orElseSucceed(() => null),
  )
  PageAddress.remember(origin)
  const status = yield* client.invokeById(tunnelStatus.id, {}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(tunnelStatus.output)), Effect.option)
  if (status._tag === 'None') {
    const none: Reach = { ...unreachable, origin }
    return none
  }

  const tunnel = status.value
  const usable = tunnel.providers.filter(each => each.usable).map(each => each.id)
  const why = tunnel.providers.find(each => !each.usable)?.why ?? null
  const reach: Reach = { origin, running: tunnel.url !== null, tunnel: true, provider: tunnel.provider ?? tunnel.preferred ?? 'none', usable, why }
  return reach
})

/** Starts or stops the public URL (`tunnel.start` / `tunnel.stop`), then reads the origin every link follows again. */
export class SetReach extends Command.Service<SetReach>()('invites/SetReach', {
  args: { on: Schema.Boolean, provider: Schema.Literals(['tailscale-funnel', 'cloudflared', 'none']) },
  success: ShareMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ on, provider }: { readonly on: boolean; readonly provider: Reach['provider'] }) =>
        (on ? client.invoke(tunnelStart, provider === 'none' ? {} : { provider }) : client.invoke(tunnelStop, {})).pipe(
          Effect.andThen(reachOf(client)),
          Effect.map(reach => ShareMessage.Reached({ reach })),
          Effect.catch(error => {
            const link = Schema.decodeUnknownOption(FunnelLink)(error)
            return Effect.succeed(ShareMessage.ReachFailed({ message: describeError(error), link: link._tag === 'Some' ? link.value.link : null }))
          }),
        )
    }),
  )
}

/** Tailscale's one-click page that allows Funnel, when the tailnet has not yet. */
const FunnelLink = Schema.Struct({ _tag: Schema.Literal('TunnelFailed'), link: Schema.String })

/**
 * Whether the person reading the sheet may share its thread (`threads.access`'s `mayShare`, decided as `threads.share`
 * is), the one gate for Share and its invitations. Not the `manage` right: an org member holds it through renaming and
 * archiving, and every invitation call refuses them (PR #82 review), so the sheet would only fail. A server older than
 * the field leaves it absent, which hides Share rather than drawing buttons that fail.
 */
const mayShare = (access: ThreadAccess | null | undefined) => access?.mayShare === true

/** Who has access to the panel's thread, and its invitations; a refused read (no members, a guest's page) hides Share. */
export class LoadShare extends Command.Service<LoadShare>()('invites/LoadShare', { args: {}, success: ShareMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams)['threadId'] ?? ''

      const reach = reachOf(client)
      return () =>
        thread === ''
          ? Effect.succeed(ShareMessage.Hidden())
          : Effect.gen(function* () {
              const access = yield* client.invoke(threadsAccess, { thread })
              const now = yield* Clock.currentTimeMillis
              if (!mayShare(access)) return ShareMessage.Loaded({ threadId: thread, access, invites: [], names: {}, now, reach: unreachable })
              const ids = [
                ...(access.createdBy === null ? [] : [access.createdBy]),
                ...access.grants.map(grant => grant.participant).filter(id => !isGuestPattern(id)),
              ]
              // Profiles name the people and their pictures; with the participants plugin off each row keeps its id.
              const names = client.invoke(participantsResolve, { ids }).pipe(
                Effect.flatMap(answer =>
                  Effect.forEach(
                    answer.profiles.flatMap(profile => (profile.avatar === null ? [] : [[profile.participant, profile.avatar.hash] as const])),
                    ([participant, hash]) => Effect.map(ProfilePictures.load(client, hash), url => [participant, url] as const),
                    { concurrency: 4 },
                  ).pipe(
                    Effect.map(read => ({
                      names: Object.fromEntries(answer.profiles.map(profile => [profile.participant, profile.name] as const)),
                      pictures: Object.fromEntries(read.filter(([, url]) => url !== '')),
                      // The same answer says which of them is an agent, so its row wears its face with no second read.
                      agents: Object.fromEntries(
                        answer.profiles.flatMap(profile => (profile.agent == null ? [] : [[profile.participant, profile.agent] as const])),
                      ),
                    })),
                  ),
                ),
                Effect.orElseSucceed((): ProfileReads => ({
                  names: {},
                  pictures: {},
                  agents: {},
                })),
              )
              // The caller's teams, for Invite by name to suggest (D73); none when membership is not enforced.
              const teams = client.invoke(orgsList, {}).pipe(
                Effect.map(answer =>
                  answer.enforced ? answer.orgs.map((org): OrgChoice => ({ id: org.id, name: org.name, members: org.members ?? null })) : [],
                ),
                Effect.orElseSucceed((): ReadonlyArray<OrgChoice> => []),
              )
              // IF1: only the installation's owner invites someone onto the whole installation (members.invite).
              const owner = client.invoke(membersMe, {}).pipe(
                Effect.map(me => me.installationOwner),
                Effect.orElseSucceed(() => false),
              )
              const waiting = client.invoke(invitesPending, { thread }).pipe(
                Effect.map(answer => answer.pending),
                Effect.orElseSucceed((): ReadonlyArray<JoinRequest> => []),
              )
              const [page, named, reached, orgs, waitingNow, installation] = yield* Effect.all(
                [client.invoke(invitesList, { thread }), names, reach, teams, waiting, owner],
                {
                  concurrency: 'unbounded',
                },
              )

              return ShareMessage.Loaded({
                threadId: thread,
                access,
                invites: page.invites,
                maxUses: page.maxUses ?? 10,
                ttlSeconds: page.ttlSeconds ?? 86400,
                // A team's row reads its name: profiles know people only, and answer a team's id as its name.
                names: { ...named.names, ...Object.fromEntries(orgs.map(org => [`org:${org.id}`, org.name] as const)) },
                pictures: named.pictures,
                agents: named.agents,
                now,
                reach: reached,
                waiting: [...waitingNow],
                orgs,
                ...(page.phones === true ? { phones: true } : {}),
                ...(page.publish === true ? { publish: true } : {}),
                ...(page.askLink === undefined ? {} : { askLink: page.askLink }),
                ...(installation ? { installation: true } : {}),
                ...((yield* ShareIntent.take(thread)) ? { open: true } : {}),
              })
            }).pipe(Effect.catch(() => Effect.succeed(ShareMessage.Hidden())))
    }),
  )
}

/** `invites.create` from the sheet: one named person, or the link for anyone; the link comes back once. */
export class CreateShareInvite extends Command.Service<CreateShareInvite>()('invites/CreateShareInvite', {
  args: {
    thread: Schema.String,
    from: Schema.Literals(['link', 'name']),
    target: LinkTarget,
    name: Schema.String,
    role: InviteRole,
    ...LinkSettings,
    /** The opened sheet's idempotency key; `''` makes one. */
    intent: Schema.String,
  },
  success: ShareMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (args: {
        readonly thread: string
        readonly from: 'link' | 'name'
        readonly target: LinkTarget
        readonly name: string
        readonly role: InviteRole
        readonly immediate?: boolean
        readonly maxUses?: number
        readonly ttlSeconds?: number
        readonly intent: string
      }) => {
        const idempotencyKey = args.intent === '' ? Intent.fresh() : args.intent
        const base = {
          thread: args.thread,
          target: args.target,
          role: args.role,
          idempotencyKey,
          ...(args.immediate ? { immediate: true } : {}),
          ...(args.maxUses === undefined ? {} : { maxUses: args.maxUses }),
          ...(args.ttlSeconds === undefined ? {} : { ttlSeconds: args.ttlSeconds }),
        }
        return client.invoke(invitesCreate, args.target === 'person' && args.name !== '' ? { ...base, name: args.name } : base).pipe(
          Effect.match({
            onSuccess: created =>
              ShareMessage.Minted({
                minted: {
                  from: args.from,
                  target: args.target,
                  role: args.role,
                  label: args.name !== '' ? args.name : args.target === 'anyone' ? anyoneLabel : 'One person',
                  link: created.link,
                },
              }),
            onFailure: error => ShareMessage.ChangeFailed({ message: `${describeError(error)}. Retry.`, intent: idempotencyKey }),
          }),
        )
      }
    }),
  )
}

/** The link as the page's one QR code (the kit's, owner round 40), its encoder loaded with the first one. */
export class MakeShareQr extends Command.Service<MakeShareQr>()('invites/MakeShareQr', { args: { link: Schema.String }, success: ShareMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ link }: { readonly link: string }) =>
      pageCode(() => import('@notrecode/web-plugin/qr-encode')).pipe(Effect.map(qr => ShareMessage.QrReady({ qr: qr.encodeQr(link) }))),
    ),
  )
}

/** The sharer's Approve or Deny of a browser waiting on a named link: its session starts with the invitation's role. */
export class DecideJoin extends Command.Service<DecideJoin>()('invites/DecideJoin', {
  args: { code: Schema.String, label: Schema.String, decision: Schema.Literals(['approve', 'deny']) },
  success: ShareMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (args: { readonly code: string; readonly label: string; readonly decision: 'approve' | 'deny' }) =>
        client.invoke(args.decision === 'approve' ? invitesApprove : invitesDeny, { code: args.code }).pipe(
          Effect.match({
            onSuccess: () => ShareMessage.Changed({ notice: args.decision === 'approve' ? `${args.label} is in.` : `${args.label} was not let in.` }),
            onFailure: error => ShareMessage.ChangeFailed({ message: `${describeError(error)}. Retry.` }),
          }),
        )
    }),
  )
}

/** A six-character code for one pending person's invitation, typed on `<origin>/join` (`invites.code`). */
export class ShowJoinCode extends Command.Service<ShowJoinCode>()('invites/ShowJoinCode', { args: { id: Schema.String }, success: ShareMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(invitesCode, { id }).pipe(
          Effect.match({
            onSuccess: shown => ShareMessage.CodeShown({ id, code: shown.code, joinUrl: shown.joinUrl, expiresAt: shown.expiresAt }),
            onFailure: error => ShareMessage.ChangeFailed({ message: `${describeError(error)}. Retry.` }),
          }),
        )
    }),
  )
}

/**
 * The relay pairing link for one pending person's phone (`invites.phoneLink`, D133): the phone that opens it joins as
 * their guest once the sharer compares its code, so the sheet only shows it and never keeps it.
 */
export class ShowPhoneLink extends Command.Service<ShowPhoneLink>()('invites/ShowPhoneLink', {
  args: { id: Schema.String, label: Schema.String },
  success: ShareMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, label }: { readonly id: string; readonly label: string }) =>
        client.invoke(invitesPhoneLink, { id }).pipe(
          Effect.match({
            onSuccess: shown => ShareMessage.PhoneLinkShown({ id, label, link: shown.link, expiresAt: shown.expiresAt }),
            onFailure: error => ShareMessage.ChangeFailed({ message: `${describeError(error)}. Retry.` }),
          }),
        )
    }),
  )
}

/**
 * New link (IF9, `invites.newLink`): the invitation's link takes a new code and the old one stops working. The server keeps
 * no link, so opening the sheet never renews one; only this press does, and the sheet holds the answer until it closes.
 */
export class MakeNewLink extends Command.Service<MakeNewLink>()('invites/MakeNewLink', {
  args: { id: Schema.String },
  success: ShareMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(invitesNewLink, { id }).pipe(
          Effect.match({
            onSuccess: answer => ShareMessage.NewLinkMade({ id, link: answer.link }),
            onFailure: error => ShareMessage.ChangeFailed({ message: `${describeError(error)}. Retry.` }),
          }),
        )
    }),
  )
}

/**
 * M63: opens the thread to phones asking through the relay, or closes it (`invites.askLink`). The link holds no secret,
 * so the sheet may show it again after a reload; each phone that opens it still waits for a manager's Approve.
 */
export class SetPhoneRequests extends Command.Service<SetPhoneRequests>()('invites/SetPhoneRequests', {
  args: { thread: Schema.String, open: Schema.Boolean },
  success: ShareMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, open }: { readonly thread: string; readonly open: boolean }) =>
        client.invoke(invitesAskLink, open ? { thread } : { thread, close: true }).pipe(
          Effect.match({
            onSuccess: answer => ShareMessage.PhoneRequestsSet({ link: answer.open ? answer.link : null }),
            onFailure: error => ShareMessage.ChangeFailed({ message: `${describeError(error)}. Retry.` }),
          }),
        )
    }),
  )
}

/**
 * A link onto the clipboard: the one just made, or with `link: null` the thread's own address, which opens only for people
 * with access (Docs' Copy link on a restricted file). A browser that refuses both paths leaves the field to select.
 */
export class CopyShareLink extends Command.Service<CopyShareLink>()('invites/CopyShareLink', {
  /** Who says Copied: the sheet's Copy link (`foot`), a pending person's row (`invite:<id>`), or the invite-by-name row. */
  args: { thread: Schema.String, link: Schema.NullOr(Schema.String), from: Schema.String },
  success: ShareMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ thread, link, from }: { readonly thread: string; readonly link: string | null; readonly from: string }) =>
      Effect.map(copyText(link === null ? PageAddress.of(`/?thread=${encodeURIComponent(thread)}`) : PageAddress.rebase(link)), copied => {
        if (from === 'foot') return ShareMessage.CopiedLink({ copied })
        if (from.startsWith('invite:')) return ShareMessage.CopiedInvite({ id: from.slice('invite:'.length), copied })
        return ShareMessage.Copied({ copied })
      }),
    ),
  )
}

/** What the page dialog asks before a change that ends someone's access: its title, its one sentence, its button. */
const askTextOf = (change: Exclude<ShareChange, { readonly _tag: 'Role' }>) => {
  if (change._tag === 'Approvals')
    return {
      title: 'Let everyone’s agent run unasked?',
      body: 'Agents in other people’s turns change files and run commands here without waiting for you.',
      confirmLabel: 'Nobody needs permission',
    }
  if (change._tag === 'Reset')
    return {
      title: 'Reset the link?',
      body: 'The old link stops working, and everyone who joined through it loses the thread now. Copy the new link to invite people again.',
      confirmLabel: 'Reset link',
    }
  if (change._tag === 'RemoveGuest')
    return {
      title: `Remove ${change.label} from this thread?`,
      body: 'They lose the thread now and cannot rejoin with this link from the same browser. Everyone else keeps the link.',
      confirmLabel: 'Remove',
    }
  if (change._tag === 'Revoke' && change.stopOnly === true)
    return {
      title: 'Restrict this thread to people with access?',
      body: 'Nobody new can join. People already in keep their access until you remove them.',
      confirmLabel: 'Restrict',
    }
  return {
    title: `Remove ${change.label} from this thread?`,
    body:
      change._tag === 'Revoke'
        ? 'Every browser this invitation let in loses the thread now.'
        : 'They lose this thread now, unless a team role still lets them in.',
    confirmLabel: 'Remove',
  }
}

/** Remove, Restrict, Reset link and Nobody needs approval ask first, in the page dialog: someone loses the thread, or every agent runs unasked. */
export class AskShareChange extends Command.Service<AskShareChange>()('invites/AskShareChange', { args: { change: ShareChange }, success: ShareMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ change }: { readonly change: ShareChange }) =>
        change._tag === 'Role' || (change._tag === 'Approvals' && change.policy !== 'nobody')
          ? Effect.succeed(ShareMessage.Confirmed({ change }))
          : askPerson<ShareMessage>(dialogs, {
              plugin: 'invites',
              ...askTextOf(change),
              tone: 'danger',
              yes: ShareMessage.Confirmed({ change }),
              no: ShareMessage.Cancelled(),
              busy: message => ShareMessage.ChangeFailed({ message }),
            })
    }),
  )
}

const changed = (change: ShareChange): string =>
  Match.valueTags(change, {
    Reset: () => 'Link reset: the old one no longer works. Copy the new link to share it.',
    Unshare: unshare => `Removed ${unshare.label}.`,
    RemoveGuest: remove => `Removed ${remove.label}. The link still works for everyone else.`,
    Revoke: revoke => (revoke.stopOnly === true ? 'Restricted: only people with access can open it.' : `Removed ${revoke.label}.`),
    Role: role => `${role.label}: ${[...roleOptions, editorOption].find(option => option.value === role.role)?.label ?? role.role}.`,
    Approvals: approvals => `Needs permission: ${policyLabel[approvals.policy]}.`,
    Org: org => `Shared with ${org.label}: every member can ${org.role === 'viewer' ? 'view' : 'comment'}.`,
  })

/** A change the person made; the sheet reads who has access again afterwards. */
export class RunShareChange extends Command.Service<RunShareChange>()('invites/RunShareChange', { args: { change: ShareChange }, success: ShareMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      const settled = <A, E>(change: ShareChange, call: Effect.Effect<A, E>) =>
        call.pipe(
          Effect.match({
            onSuccess: () => ShareMessage.Changed({ notice: changed(change) }),
            onFailure: error => ShareMessage.ChangeFailed({ message: `${describeError(error)}. Retry.` }),
          }),
        )
      return ({ change }: { readonly change: ShareChange }) =>
        Match.valueTags(change, {
          Reset: reset => settled(reset, client.invoke(invitesReset, { id: reset.id, confirm: true })),
          Revoke: revoke =>
            settled(
              revoke,
              Effect.forEach(revoke.ids, id => client.invoke(invitesRevoke, { id, confirm: true, ...(revoke.stopOnly === true ? { stopOnly: true } : {}) }), {
                discard: true,
              }),
            ),
          Unshare: unshare => settled(unshare, client.invoke(threadsUnshare, { thread: unshare.thread, with: unshare.participant })),
          RemoveGuest: remove => settled(remove, client.invoke(invitesRemoveGuest, { id: remove.invite, guest: remove.guest, confirm: true })),
          Role: role =>
            settled(
              role,
              client.invoke(threadsShare, {
                thread: role.thread,
                with: role.participant,
                rights: [...roleRights[role.role]],
                ...(role.until === undefined ? {} : { until: role.until }),
              }),
            ),
          Approvals: approvals => settled(approvals, client.invoke(threadsApprovalsSet, { thread: approvals.thread, policy: approvals.policy })),
          Org: org => settled(org, client.invoke(threadsShare, { thread: org.thread, with: `org:${org.org}`, rights: [...roleRights[org.role]] })),
        })
    }),
  )
}

/** When a person's access next changes: their share's own end or the end of a right an allowed ask lends, the sooner. */
const endOf = (grant: { readonly until?: number | null; readonly lent?: ReadonlyArray<{ readonly until: number }> }) => {
  const ends = [...(grant.until === undefined || grant.until === null ? [] : [grant.until]), ...(grant.lent ?? []).map(each => each.until)]
  return ends.length === 0 ? undefined : Math.min(...ends)
}

/** How long until a moment, in a row's words: "18 h", "3 d". */
const until = (now: number, at: number): string => {
  const hours = Math.max(0, Math.round((at - now) / 3_600_000))
  if (hours < 1) return 'under an hour'
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`
}

const styles = {
  // Docs' and Figma's first row: who, what role, Invite — one line on a desktop, the field over the two on a phone.
  // One line at every width (visual council, round 44): the name takes what the role and Invite leave.
  invite: css.class({ display: 'flex', alignItems: 'center', gap: 1 }),
  // Invite stands as tall as the name field beside it.
  inviteButton: css.class({ height: '32px', phone: { height: 'tap' } }),
  field: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    boxSizing: 'border-box',
    height: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { height: 'tap' },
  }),
  // The header's end: Copy link, its QR code, then the close.
  headActions: css.class({ display: 'flex', alignItems: 'center', gap: 0.5 }),
  // A quiet word beside a name, not a pill: Needs approval while the thread's policy makes their agent wait (D39).
  badge: css.class({
    flex: 'none',
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    color: 'fg-muted',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
  }),
  general: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  accessRow: css.class({
    fontSize: 'sm',
    minHeight: '36px',
    phone: { minHeight: 'tap' },
    '& [data-select-field]:not([data-popup-open])': { borderColor: 'transparent', backgroundColor: 'transparent' },
    hoverable: { '& [data-select-field]:hover:not([data-popup-open])': { borderColor: 'border', backgroundColor: 'bg-hover' } },
    '& [data-select-field]:focus-visible': { borderColor: 'field-edge' },
  }),
  create: css.class({ marginTop: 1, alignSelf: 'flex-end', phone: { width: '100%', height: 'tap', justifyContent: 'center' } }),
  generalFacts: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, minWidth: 0 }),
  // A phone's row keeps the two choices side by side: the icon goes, the words wrap under them.
  generalIcon: css.class({ borderRadius: 'md', phone: { display: 'none' } }),
  minted: css.class({ display: 'flex', alignItems: 'center', gap: 1 }),
  // Pair a phone's QR (web-auth): an SVG image with its own white quiet zone, so it reads dark on light in either theme.
  link: css.class({ flex: '1 1 auto', minWidth: 0, fontFamily: 'mono', fontSize: 'xs', color: 'fg-muted' }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  /** IF1's This thread | Whole installation, above everything the Share tab holds. */
  scope: css.class({ display: 'flex' }),
  label: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  list: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column' }),
  // A row wraps its controls under the name when they do not fit beside it: a pending person carries a copy button,
  // Show code, Invite a phone and the role, wider than the 420 px sheet at 1280x800 and a 390 px phone (M53, M61).
  row: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1.25, minHeight: '44px', paddingBlock: 0.5 }),
  // A member's row keeps its name, Needs permission and picker on one line on a phone: the name shrinks before they wrap.
  memberRow: css.class({ phone: { flexWrap: 'nowrap' } }),
  memberTrail: css.class({ phone: { flexWrap: 'nowrap' } }),
  // The list's bottom edge: a shadow where more rows lie below. The cover is the sheet's own colour and moves with the
  // rows (local), so at the end of the list it hides the shadow and no row is faded; before the end the shadow shows.
  sheetList: css.class({
    backgroundImage:
      'linear-gradient(to top, var(--notre-color-bg-raised) 70%, transparent), linear-gradient(to top, color-mix(in srgb, var(--notre-color-fg) 14%, transparent), transparent)',
    backgroundPosition: 'center bottom, center bottom',
    backgroundSize: '100% 1.5rem, 100% 0.75rem',
    backgroundRepeat: 'no-repeat, no-repeat',
    backgroundAttachment: 'local, scroll',
  }),
  // A person is a circle with their initials (council round 40: Figma, Docs, Notion, Linear); a link keeps a 6 px square.
  tile: css.class({
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    backgroundColor: 'bg-hover',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
  }),
  person: css.class({ borderRadius: 'full' }),
  agentFace: css.class({ flex: 'none', display: 'inline-flex' }),
  linkTile: css.class({ width: '14px', height: '14px' }),
  // The name keeps room for a few words before the controls move under it; past that it ends in an ellipsis (M61).
  who: css.class({ flex: '1 1 8rem', minWidth: '8rem', display: 'flex', flexDirection: 'column', gap: 0.25 }),
  // Someone with access keeps less: their Needs approval and role (241 px) beside 8rem overflow the 420 px sheet's
  // 388 px, which put every such role under a three-letter name at 1280x800. 4rem keeps the line as before M61, a
  // pending person's typed full name keeps 8rem (M61 review).
  memberWho: css.class({ flex: '1 1 4rem', minWidth: '4rem', display: 'flex', flexDirection: 'column', gap: 0.25 }),
  name: css.class({ fontSize: 'sm', fontWeight: 'medium', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  warning: css.class({ display: 'flex', alignItems: 'flex-start', gap: 1, color: 'warning-ink', fontSize: 'sm', margin: 0, paddingBlock: 1 }),
  warningIcon: css.class({ flex: 'none', width: '16px', height: '16px', marginTop: 0.25 }),
  facts: css.class({ color: 'fg-muted', fontSize: 'xs', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  fixed: css.class({ color: 'fg-muted', fontSize: 'sm', whiteSpace: 'nowrap', paddingInline: 1.25 }),
  suggestions: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, margin: 0, padding: 0, listStyle: 'none' }),
  suggestion: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    width: '100%',
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    touch: { minHeight: 'tap' },
  }),
  // A row's end: Needs approval with the role, so a wrap moves the two together and keeps them at the right (M61 review).
  trail: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: 1.25,
    flex: '0 1 auto',
    minWidth: 0,
    marginInlineStart: 'auto',
  }),
  // A pending person's Copy beside their role, both at the row's end; on their own line they stay at its end and wrap.
  controls: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: 0.5,
    flex: '0 1 auto',
    minWidth: 0,
    marginInlineStart: 'auto',
  }),
  /** Red trash icon button beside a row's role select: removes a person's access or revokes an invitation. */
  dangerIcon: css.class({
    width: '28px',
    paddingInline: 0,
    phone: { width: 'tap' },
  }),
  // The sheet's foot: the approval summary on the left, Copy link on the right; a phone stacks them, Copy link full width.
  foot: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 0.5,
    rowGap: 1,
    paddingBlock: 1,
    paddingInline: 2,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    phone: { flexWrap: 'wrap', paddingInline: 1.5 },
  }),
  // The label, the whole select and Copy link overflow the 420 px sheet at 1280 px: there the select takes the label's
  // size and sits a little tighter (a phone stacks the foot and keeps it as is), and its wrapper may still shrink so a
  // longer value ellipsizes instead of running under Copy link.
  footFacts: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    '& > :last-child': { display: 'flex', minWidth: 0 },
    '& > :last-child > button': { fontSize: 'xs', gap: 0.5, paddingInline: 1 },
    phone: { '& > :last-child > button': { fontSize: 'sm', gap: 1, paddingInline: 1.25 } },
  }),
  // The foot's label stays one line: the select beside it shrinks first.
  footLabel: css.class({ color: 'fg-muted', fontSize: 'xs', whiteSpace: 'nowrap', flexShrink: 0 }),
  // A sentence that may take two lines rather than lose its end (the approval summary, what Make reachable uses).
  wrapFacts: css.class({ color: 'fg-muted', fontSize: 'xs', minWidth: 0 }),
  footActions: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    flex: 'none',
    phone: { flex: '1 1 100%', '& > [data-share="copy-link"]': { flex: '1 1 auto', justifyContent: 'center' } },
  }),
  // Make reachable sits under General access, the same row shape as a person: what it is, then its one action.
  reach: css.class({ display: 'flex', alignItems: 'center', gap: 1.25, minHeight: '44px', paddingBlock: 0.5 }),
  reachHelp: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  // A browser waiting on a named link (D66): the amber edge says someone is at the door.
  waitingRow: css.class({ borderInlineStartWidth: '3px', borderInlineStartStyle: 'solid', borderInlineStartColor: 'warning', paddingInlineStart: '8px' }),
  // The in-person code (D68): large enough to read across a table, the QR of /join beside it.
  code: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, paddingBlock: 1 }),
  codeText: css.class({ margin: 0, fontFamily: 'mono', fontSize: 'xl', fontWeight: 'semibold', letterSpacing: 'open' }),
  // Invite a phone (D133): who scans, then the link itself, which a phone may be sent instead and is long.
  phoneTitle: css.class({ margin: 0, fontWeight: 'semibold' }),
  phoneLink: css.class({ margin: 0, fontFamily: 'mono', fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere', userSelect: 'all' }),
  // A row's text action stands as tall as a finger on a phone.
  rowAction: css.class({ phone: { minHeight: 'tap' } }),
  // Phone requests (M63): its Show link and Close sit together at the row's end, wrapping under the words on a phone.
  requestActions: css.class({ display: 'flex', gap: 0.5, flex: 'none', alignItems: 'center', phone: { flexWrap: 'wrap' } }),
}

const Model = Schema.Struct({
  threadId: Schema.String,
  access: Schema.NullOr(ThreadAccess),
  /** Profile names by participant id; a person with no profile shows their id. */
  names: Schema.Record(Schema.String, Schema.String),
  /** Profile pictures by participant id, drawn over their initials. */
  pictures: Schema.Record(Schema.String, Schema.String),
  /** The agents with access by participant id: each wears its square face instead of a person's round initials. */
  agents: Schema.Record(Schema.String, ProfileAgent),
  invites: Schema.Array(Invite),
  now: Schema.Number,
  open: Schema.Boolean,
  busy: Schema.Boolean,
  /** The idempotency key of the invite this opened sheet makes: kept across a retry, new once it succeeded or the sheet opens again. */
  intent: Schema.String,
  error: Schema.String,
  notice: Schema.String,
  /** The invite row: the name typed and the role picked (a named person defaults to commenter, D17). */
  inviteName: Schema.String,
  draft: Schema.NullOr(DraftLink),
  maxUses: Schema.Int,
  ttlSeconds: Schema.Int,
  inviteRole: InviteRole,
  /** The caller's teams Invite by name suggests as the name is typed. */
  orgs: Schema.Array(OrgChoice),
  minted: Schema.NullOr(Minted),
  /** The invite-by-name row's Copy, and the foot's Copy link: each says Copied once its copy landed. */
  copied: Schema.Boolean,
  copiedLink: Schema.Boolean,
  qr: Schema.NullOr(QrCode),
  qrOpen: Schema.Boolean,
  qrFrom: Schema.Literals(['link', 'name', 'code', 'phone', 'ask']),
  /** Links made or renewed in this sheet since it opened, by invitation id: the server keeps none (IF9). */
  links: Schema.Record(Schema.String, Schema.String),
  /** The pending person whose link was just copied, so their row says Copied. */
  copiedInvite: Schema.NullOr(Schema.String),
  reach: Reach,
  /** Make reachable is starting (or Stop stopping) the tunnel. */
  reaching: Schema.Boolean,
  /** Why it did not start, and Tailscale's one-click page when Funnel is what is missing. */
  reachError: Schema.String,
  reachLink: Schema.NullOr(Schema.String),
  /** A link or an invitation asked for while only this computer could open it: made once the server is reachable. */
  pending: Schema.NullOr(Pending),
  /** The tab shown, the message Publish's range starts at, and a count that remounts Publish when "Share from here" asks again. */
  tab: Schema.Literals(['share', 'publish']),
  /** Whether share-links answers here: the Publish tab exists only then. */
  publish: Schema.Boolean,
  publishFrom: Schema.NullOr(Schema.String),
  publishKey: Schema.Number,
  /** Browsers waiting on a named link for this sharer (D66). */
  waiting: Schema.Array(JoinRequest),
  /** The in-person code on show (D68): only in this open sheet, never stored. */
  code: Schema.NullOr(Schema.Struct({ id: Schema.String, code: Schema.String, joinUrl: Schema.String, expiresAt: Schema.Number })),
  /** Whether the relay is loaded, so pending people offer Invite a phone (D133). */
  phones: Schema.Boolean,
  /** The phone pairing link on show (D133): only in this open sheet, never stored, like the in-person code. */
  phone: Schema.NullOr(Schema.Struct({ id: Schema.String, label: Schema.String, link: Schema.String, expiresAt: Schema.Number })),
  /** M63: the relay link phones ask on while the thread is open to requests; null while it is closed. */
  askLink: Schema.NullOr(Schema.String),
  /** Whether that link's QR is on show; the thread stays open when it is put away. */
  askShown: Schema.Boolean,
  /** Open or Close is on its way, so a second tap does not race it. */
  asking: Schema.Boolean,
  /** IF1: the caller owns the installation, so the first choice offers Whole installation. */
  installation: Schema.Boolean,
  /** IF1: what the sheet invites to, this thread or the whole installation. */
  scope: Schema.Literals(['thread', 'installation']),
})
type Model = typeof Model.Type

const initials = (name: string) => TextKit.initials(name) || '?'

/**
 * A link made now would open only on this computer: the page is at a loopback address, the server names no public origin,
 * and the tunnel plugin could make one. A page reached through a tailnet name already has an address to share.
 */
const needsReach = (model: Model): boolean =>
  model.reach.origin === null && model.reach.tunnel && typeof globalThis.location !== 'undefined' && onServerMachine(globalThis.location.hostname)

/** One role select per row, with only the role choices (revoke sits beside it as a red trash icon button). */
const roleSelect = (
  h: Html.H<ShareMessage>,
  options: {
    readonly id: string
    readonly label: string
    readonly rights: ReadonlyArray<string>
    readonly participant: string
    readonly invite: string | null
    readonly disabled: boolean
    readonly options?: ReadonlyArray<{ readonly value: RoleChoice; readonly label: string }>
  },
) =>
  SelectField(h, {
    key: `role-${options.id}`,
    props: {
      id: `share-role-${options.id}`,
      label: `Access for ${options.label}`,
      value: choiceOf(options.rights),
      disabled: options.disabled,
      options: [...(options.options ?? roleChoicesFor(options.participant)), ...(choiceOf(options.rights) === 'editor' ? [editorOption] : [])],
    },
    onEmit: ({ value }) => ShareMessage.PickedRole({ participant: options.participant, label: options.label, value, invite: options.invite }),
  })

/** Red trash icon button beside a row's role select: asks, then removes access or revokes the invitation. */
const revokeIconButton = (
  h: Html.H<ShareMessage>,
  options: {
    readonly attr: 'revoke-access' | 'remove-guest'
    readonly label: string
    readonly tip: string
    readonly disabled: boolean
    readonly change: ShareChange
  },
) =>
  h.button
    .attr('type', 'button')
    .class(classes(buttonClasses.dangerGhost, styles.dangerIcon, phoneTargets))
    .attr('data-share', options.attr)
    .attr('aria-label', options.label)
    .attr('data-tip', options.tip)
    .disabled(options.disabled)
    .on('click', ShareMessage.Asked({ change: options.change }))
    .children(h.span.class(iconMasks.trash).attr('aria-hidden', 'true'))

const personRow = (
  h: Html.H<ShareMessage>,
  row: {
    readonly key: string
    readonly attr: 'data-share-person' | 'data-share-invite' | 'data-share-guest'
    readonly label: string
    /** Their profile picture as a `data:` URL, over the initials; absent for someone without one. */
    readonly photo?: string | undefined
    /** The agent this row is (M33): it wears its square face instead of round initials; absent for a person. */
    readonly agent?: ProfileAgent | undefined
    readonly facts: string
    readonly needsApproval: boolean
    readonly role: RoleChoice | 'owner'
    readonly control: View.Children<ShareMessage>[number]
  },
) =>
  h.li
    .key(row.key)
    .class(row.attr === 'data-share-invite' ? styles.row : classes(styles.row, styles.memberRow))
    .attr(row.attr, row.key)
    .attr('data-role', row.role)
    .children(
      row.agent === undefined
        ? h.span
            .class(classes(styles.tile, styles.person, ProfilePictures.styles.holder))
            .attr('data-part', 'face')
            .attr('data-shape', 'circle')
            .attr('aria-hidden', 'true')
            .children(initials(row.label), ...ProfilePictures.photo(h, row.photo))
        : // The agent directory's tile, the face its thread rows and presence wear (M35): one agent, one mark everywhere.
          h.span
            .class(styles.agentFace)
            .attr('data-part', 'face')
            .attr('data-shape', 'square')
            .attr('data-agent-identity', row.agent.identity)
            .attr('aria-hidden', 'true')
            .children(agentTile(h, { glyph: row.agent.glyph, name: row.label, tone: agentToneSlot(row.agent), large: true })),
      h.span
        .class(row.attr === 'data-share-invite' ? styles.who : styles.memberWho)
        .children(
          h.span.class(styles.name).attr('data-share', 'name').attr('data-tip', row.label).children(row.label),
          row.facts !== '' && h.span.class(styles.facts).children(row.facts),
        ),
      h.span
        .class(row.attr === 'data-share-invite' ? styles.trail : classes(styles.trail, styles.memberTrail))
        .attr('data-share', 'trail')
        .children(
          row.needsApproval &&
            h.span
              .class(styles.badge)
              .attr('data-share', 'needs-approval')
              .attr('data-tip', 'Their agent’s changes wait for the owner')
              .children('Needs permission'),
          row.control,
        ),
    )

const mintedRow = (h: Html.H<ShareMessage>, model: Model, from: 'link' | 'name') =>
  model.minted === null || model.minted.from !== from
    ? null
    : h.div
        .class(styles.minted)
        .attr('data-share', 'minted')
        .children(
          h.input
            .class(classes(styles.field, styles.link))
            .attr('type', 'text')
            .attr('readonly', '')
            .attr('aria-label', `Invite link for ${model.minted.label}`)
            .value(model.minted.link),
          h.button
            .attr('type', 'button')
            .class(buttonClasses.secondarySm)
            .attr('data-share', 'copy')
            .on('click', ShareMessage.CopyLink())
            .children(
              h.span.class(classes(headerChip.icon, model.copied ? iconMasks.check : iconMasks.copy)).attr('aria-hidden', 'true'),
              model.copied ? 'Copied' : 'Copy',
            ),
          h.button
            .attr('type', 'button')
            .class(buttonClasses.iconSm)
            .attr('data-share', 'qr')
            .attr('aria-label', 'QR code')
            .attr('aria-pressed', model.qrOpen && model.qrFrom === 'name' ? 'true' : 'false')
            .on('click', ShareMessage.ToggledQr({ from: 'name' }))
            .children(h.span.class(iconMasks.qr).attr('aria-hidden', 'true')),
        )

/** The caller's teams whose name holds what was typed, each "Backend · 4 members": picking one shares with the team (D73). */
const orgSuggestionList = (h: Html.H<ShareMessage>, model: Model) => {
  const matches = orgSuggestions(model.orgs, model.inviteName, model.access)
  return matches.length === 0
    ? null
    : h.ul
        .class(styles.suggestions)
        .attr('data-share', 'org-suggestions')
        .attr('aria-label', 'Teams')
        .children(
          ...matches.map(org =>
            h.li.key(org.id).children(
              h.button
                .attr('type', 'button')
                .class(styles.suggestion)
                .attr('data-share', 'org-suggestion')
                .attr('data-org', org.id)
                .attr('aria-label', `Share with ${org.name}, ${membersText(org.members)}`)
                .disabled(model.busy)
                .on('click', ShareMessage.PickedOrg({ id: org.id, name: org.name }))
                .children(h.span.class(classes(headerChip.icon, iconMasks.users)).attr('aria-hidden', 'true'), `${org.name} · ${membersText(org.members)}`),
            ),
          ),
        )
}

const qrLabels = {
  link: 'QR code of the link',
  name: 'QR code of the link',
  code: 'QR code of the join page',
  phone: 'QR code of the phone pairing link',
  ask: 'QR code of the thread’s phone link',
}

const qrView = (h: Html.H<ShareMessage>, model: Model, from: keyof typeof qrLabels) =>
  model.qrOpen && model.qr !== null && model.qrFrom === from ? kitQr(h, { code: model.qr, label: qrLabels[from] }).attr('data-share', 'qr-code') : null

/**
 * Invite a phone (D133): the QR their phone scans, the link to send instead, and what happens next. The phone waits with
 * a code, raised in Share and the inbox, so the link alone lets nobody in.
 */
const phoneView = (h: Html.H<ShareMessage>, model: Model) =>
  model.phone === null
    ? null
    : h.div
        .class(styles.code)
        .attr('data-share', 'phone-link')
        .children(
          h.p.class(styles.phoneTitle).children(`Scan with ${model.phone.label}’s phone`),
          qrView(h, model, 'phone'),
          h.p.class(styles.phoneLink).attr('data-share', 'phone-link-url').children(model.phone.link),
          h.p
            .class(styles.note)
            .children(
              `Works once · ends in ${Math.max(1, Math.round((model.phone.expiresAt - model.now) / 60_000))} min. Their phone then waits here: compare the code it shows, then Approve.`,
            ),
          h.button
            .attr('type', 'button')
            .class(classes(buttonClasses.ghostSm, styles.rowAction))
            .attr('data-share', 'hide-phone')
            .on('click', ShareMessage.HiddenPhone())
            .children('Done'),
        )

/**
 * M63 (D152): General access's Phone requests, once the relay can link to this server. Closed, one Open; open, the
 * thread's relay link may be shown again and Close takes it down. Each phone that opens the link shows two words and
 * waits for whoever manages the thread, so the link alone lets nobody in, and a request ends by itself after five minutes.
 */
const requestsRow = (h: Html.H<ShareMessage>, model: Model) => {
  if (!model.phones) return null
  const open = model.askLink !== null
  return h.div
    .class(styles.reach)
    .attr('data-share', 'phone-requests')
    .attr('data-requests', open ? 'open' : 'closed')
    .children(
      h.span
        .class(classes(styles.tile, styles.generalIcon))
        .attr('aria-hidden', 'true')
        .children(h.span.class(classes(iconMasks.qr, styles.linkTile))),
      h.span
        .class(styles.who)
        .children(
          h.span.class(styles.name).children(open ? 'Open to phone requests' : 'Phone requests'),
          h.span
            .class(styles.wrapFacts)
            .children(open ? 'A phone that scans the link asks to join; approve it here or in your inbox' : 'Let a phone ask to join by scanning a link'),
        ),
      open
        ? h.span.class(styles.requestActions).children(
            !model.askShown &&
              h.button
                .attr('type', 'button')
                .class(classes(buttonClasses.ghostSm, styles.rowAction))
                .attr('data-share', 'show-requests')
                .attr('data-tip', 'Show the link and its QR again')
                .on('click', ShareMessage.ClickedShowRequests())
                .children('Show link'),
            h.button
              .attr('type', 'button')
              .class(classes(buttonClasses.ghostSm, styles.rowAction))
              .attr('data-share', 'close-requests')
              .attr('data-tip', 'Phones that open the link are turned away; anyone already let in stays')
              .disabled(model.asking)
              .on('click', ShareMessage.ClickedPhoneRequests({ open: false }))
              .children(model.asking ? 'Closing…' : 'Close'),
          )
        : h.button
            .attr('type', 'button')
            .class(classes(buttonClasses.secondarySm, styles.rowAction))
            .attr('data-share', 'open-requests')
            .disabled(model.asking)
            .on('click', ShareMessage.ClickedPhoneRequests({ open: true }))
            .children(model.asking ? 'Opening…' : 'Open to phone requests'),
    )
}

/** M63: the thread's relay link on show: the QR a phone scans, the link to send instead, and what happens next. */
const askView = (h: Html.H<ShareMessage>, model: Model) =>
  model.askLink === null || !model.askShown
    ? null
    : h.div
        .class(styles.code)
        .attr('data-share', 'ask-link')
        .children(
          h.p.class(styles.phoneTitle).children('Scan with the phone that asks'),
          qrView(h, model, 'ask'),
          h.p.class(styles.phoneLink).attr('data-share', 'ask-link-url').children(model.askLink),
          h.p.class(styles.note).children('The phone shows two words and waits: check they match yours, then Approve. A request ends after five minutes.'),
          h.button
            .attr('type', 'button')
            .class(classes(buttonClasses.ghostSm, styles.rowAction))
            .attr('data-share', 'hide-ask')
            .on('click', ShareMessage.HiddenRequests())
            .children('Done'),
        )

/** The in-person code (D68): the six characters, where to type them, the QR of that page, and the warning. */
const codeView = (h: Html.H<ShareMessage>, model: Model) =>
  model.code === null
    ? null
    : h.div
        .class(styles.code)
        .attr('data-share', 'join-code')
        .children(
          h.p.class(styles.codeText).attr('data-share', 'code-text').children(model.code.code),
          h.p.class(styles.note).children(`Type it on ${model.code.joinUrl.replace(/^https?:\/\//u, '')} · ends in 15 min · works once`),
          qrView(h, model, 'code'),
          h.p.class(styles.note).attr('data-share', 'code-warning').children('Send the code by a different channel than the link.'),
          h.button.attr('type', 'button').class(buttonClasses.ghostSm).attr('data-share', 'hide-code').on('click', ShareMessage.HiddenCode()).children('Done'),
        )

/** `https://box.tail0000.ts.net:8443` → `box.tail0000.ts.net:8443`: the address a person reads, the copy carries the rest. */
const hostOf = (origin: string) => (URL.canParse(origin) ? new URL(origin).host : origin)

/** A tailnet-only origin (`*.ts.net`, `100.64.0.0/10`, `fd7a:115c:a1e0::/48`): unreachable from the public internet while no tunnel is running. */
const isTailnetOrigin = (origin: string): boolean => {
  if (!URL.canParse(origin)) return false
  const host = new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  if (host.endsWith('.ts.net') || host.startsWith('fd7a:115c:a1e0:')) return true
  const parts = host.split('.')
  if (parts.length !== 4 || !parts.every(part => /^\d+$/u.test(part))) return false
  const first = Number(parts[0])
  const second = Number(parts[1])
  return first === 100 && second >= 64 && second <= 127
}

/**
 * Tailscale's Funnel switch in its admin, VS Code's port visibility: under General access, whether people elsewhere can
 * open this server's links. Off and sharing from this computer (or only reachable on a private tailnet): Turn on, with
 * what it uses in one line. On: the address and Stop. A server with a public internet address set by hand needs neither.
 */
const reachRow = (h: Html.H<ShareMessage>, model: Model, sharing: boolean) => {
  const reach = model.reach
  if (!reach.tunnel) return null
  const tile = h.span
    .class(classes(styles.tile, styles.generalIcon))
    .attr('aria-hidden', 'true')
    .children(h.span.class(classes(iconMasks.globe, styles.linkTile)))
  const failed =
    model.reachError === ''
      ? null
      : h.p
          .class(styles.reachHelp)
          .attr('role', 'alert')
          .attr('data-share', 'reach-error')
          .children(
            h.span.class(inlineError).children(model.reachError),
            model.reachLink !== null &&
              h.a
                .class(buttonClasses.secondarySm)
                .attr('href', model.reachLink)
                .attr('target', '_blank')
                .attr('rel', 'noopener noreferrer')
                .attr('data-share', 'allow-funnel')
                .children('Allow Funnel'),
          )
  if (reach.running && reach.origin !== null)
    return h.div.class(styles.section).children(
      h.div
        .class(styles.reach)
        .attr('data-share', 'reach')
        .attr('data-reach', 'on')
        .children(
          tile,
          h.span
            .class(styles.who)
            .children(
              h.span.class(styles.name).children('Reachable from the internet'),
              h.span.class(styles.facts).children(`${hostOf(reach.origin)}${reach.provider === 'none' ? '' : ` · ${providerLabel[reach.provider]}`}`),
            ),
          h.button
            .attr('type', 'button')
            .class(buttonClasses.ghostSm)
            .attr('data-share', 'stop-reach')
            .disabled(model.reaching)
            .on('click', ShareMessage.ClickedStopReach())
            .children(model.reaching ? 'Stopping…' : 'Stop'),
        ),
      failed,
    )
  const tailnetOnly = reach.origin !== null && isTailnetOrigin(reach.origin)
  if (!tailnetOnly && (reach.origin !== null || (!sharing && model.pending === null) || !needsReach(model))) return null
  const picked = reach.provider === 'none' ? null : reach.provider
  // A Funnel the tailnet has not allowed yet still starts: its start answers Tailscale's one-click page (Allow Funnel).
  const facts =
    picked === null
      ? (reach.why ?? 'Install Tailscale or cloudflared to share outside this computer')
      : reach.usable.includes(picked)
        ? tailnetOnly
          ? `Tailnet only (${hostOf(reach.origin)}) · ${providerLabel[picked]} gives a public https address until notrecode stops`
          : `${providerLabel[picked]} gives this server a public https address until notrecode stops`
        : (reach.why ?? `${providerLabel[picked]} needs one more step`)
  return h.div.class(styles.section).children(
    h.div
      .class(styles.reach)
      .attr('data-share', 'reach')
      .attr('data-reach', 'off')
      .children(
        tile,
        h.span
          .class(styles.who)
          .children(h.span.class(styles.name).children('Make reachable from the internet'), h.span.class(styles.wrapFacts).children(facts)),
        reach.usable.length > 1 &&
          SelectField(h, {
            key: 'reach-provider',
            props: {
              id: 'share-reach-provider',
              label: 'Which tunnel',
              value: reach.provider,
              disabled: model.reaching,
              options: reach.usable.map(id => ({ value: id, label: id === 'tailscale-funnel' ? 'Funnel' : 'Cloudflare' })),
            },
            onEmit: ({ value }) => ShareMessage.PickedProvider({ value }),
          }),
        picked !== null &&
          h.button
            .attr('type', 'button')
            .class(buttonClasses.secondarySm)
            .attr('data-share', 'make-reachable')
            .disabled(model.reaching)
            .on('click', ShareMessage.ClickedReach())
            .children(model.reaching ? 'Turning on…' : 'Turn on'),
      ),
    failed,
  )
}

const tabOptions: ReadonlyArray<{ readonly value: Model['tab']; readonly label: string }> = [
  { value: 'share', label: 'Share' },
  { value: 'publish', label: 'Publish' },
]

/** The sheet's head: its title, the Share | Publish tabs, and Close. */
const sheetHeader = (h: Html.H<ShareMessage>, model: Model) =>
  h.div.class(anchoredPanel.header).children(
    h.h2.class(anchoredPanel.title).children('Share'),
    // Publish is offered only where share-links answers (`model.publish`): one tab would be no choice, so none is drawn.
    model.publish
      ? PanelParts.segmented(h, {
          label: 'Share or publish',
          value: model.tab,
          options: tabOptions,
          onPick: value => ShareMessage.PickedTab({ value }),
          marker: 'data-share-tab',
        })
      : h.span.attr('hidden', ''),
    h.div.class(styles.headActions).children(closeButton(h, { onPress: ShareMessage.Closed() }).attr('data-tip', 'Close').attr('data-share', 'close')),
  )

const scopeOptions: ReadonlyArray<{ readonly value: Model['scope']; readonly label: string }> = [
  { value: 'thread', label: 'This thread' },
  { value: 'installation', label: 'Whole installation' },
]

/**
 * IF1: the Share tab's first choice, drawn only for the installation's owner (one choice would be no choice). Google
 * Drive's "Share with people" versus its workspace-wide "General access", and Slack's channel invite versus its
 * workspace invite: one sheet, the scope picked first.
 */
const scopeChoice = (h: Html.H<ShareMessage>, model: Model) =>
  model.installation
    ? h.div.class(styles.scope).children(
        PanelParts.segmented(h, {
          label: 'Invite to',
          choice: true,
          value: model.scope,
          options: scopeOptions,
          onPick: value => ShareMessage.PickedScope({ value }),
          marker: 'data-share-scope',
        }),
      )
    : h.span.attr('hidden', '')

/**
 * Whole installation (IF1): a friend gets their own threads on this installation through `members.invite`, which
 * Settings › Members runs with its projects, lent accounts, passphrase and code. The sheet leads there rather than
 * drawing the same form twice (golden rule 15).
 */
const installationView = (h: Html.H<ShareMessage>, model: Model) => [
  sheetHeader(h, model),
  h.div.class(classes(anchoredPanel.body, styles.sheetList)).children(
    scopeChoice(h, model),
    h.section
      .class(styles.section)
      .attr('data-share', 'installation')
      .children(
        h.h3.class(styles.label).children('Whole installation'),
        h.p
          .class(styles.facts)
          .children(
            'A friend gets their own threads here, with only the projects you pick and the accounts you lend. This thread stays yours unless you share it.',
          ),
        h.a
          .class(classes(buttonClasses.primarySm, styles.create))
          .attr('href', '/?settings=plugin:members.members')
          .attr('data-share', 'invite-installation')
          .children('Invite to the installation…'),
      ),
  ),
]

/** Publish (M23): its own component, remounted when "Share from here" picks another message. */
const publishView = (h: Html.H<ShareMessage>, model: Model) => [
  sheetHeader(h, model),
  h.div.class(anchoredPanel.body).children(PublishTab(h, { key: `publish-${model.publishKey}`, props: { threadId: model.threadId, from: model.publishFrom } })),
]

/** "Share from here": the page event its message menu row sends (`page.invites.publish`), for this thread's Share only. */
const publishAsked = (threadId: string) =>
  HtmlSubscription.onCustomEvent('notre:share-publish', ({ detail }) => {
    const asked = decodePublishAsk(detail)
    return asked._tag === 'Some' && asked.value.threadId === threadId ? ShareMessage.PublishFrom(asked.value) : undefined
  })

/** "Share this thread" from the palette, for this thread's Share only. */
const shareAsked = (threadId: string) =>
  HtmlSubscription.onCustomEvent(ShareIntent.event, ({ detail }) =>
    threadId !== '' && ShareIntent.threadOf(detail) === threadId ? ShareMessage.ShareAsked() : undefined,
  )

const decodePublishAsk = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.String, messageId: Schema.String }))

const sheetView = (h: Html.H<ShareMessage>, model: Model, access: typeof ThreadAccess.Type) => {
  const rightsOf = (participant: string) => access.grants.find(grant => grant.participant === participant)?.rights ?? []
  const people = access.grants.filter(grant => !isGuestPattern(grant.participant) && grant.participant !== access.createdBy)
  const live = model.invites.filter(invite => invite.status === 'joined' || invite.status === 'pending')
  const guests = live.filter(invite => invite.target === 'person')
  const shared = model.invites.filter(invite => invite.target === 'anyone' && invite.status !== 'revoked')
  const links = shared.filter(invite => !invite.stopped && invite.status !== 'expired')
  const draft = links.length === 0 ? model.draft : null
  // A guest's role is its invitation's grant, which a role change rewrites; the invitation keeps the role it was made with.
  const grantOf = (invite: Invite) => (access.grants.some(grant => grant.participant === granteeOf(invite)) ? rightsOf(granteeOf(invite)) : invite.rights)
  const ownerName = access.createdBy === null ? '' : (model.names[access.createdBy] ?? access.createdBy)
  const guestLabel = (invite: Invite) => invite.joined.map(guest => guest.name ?? guest.participant).join(', ') || invite.name || 'One person'
  const guestFacts = (invite: Invite) =>
    invite.status === 'joined'
      ? [
          'Guest',
          ...(invite.joined[0]?.device === undefined || invite.joined[0].device === null ? [] : [invite.joined[0].device]),
          `joined ${TextKit.age({ now: model.now, at: invite.joined[0]?.at ?? invite.createdAt, style: 'detail' })}`,
        ].join(' · ')
      : `Invited · not joined · ends in ${until(model.now, invite.expiresAt)}`
  const link = links[0]
  const linkRights = link === undefined ? [] : grantOf(link)
  // D86: everyone who joined through a link for anyone is a person here too, each removable alone; the role is the link's.
  const linkGuests = shared.flatMap(each => each.joined.map(guest => ({ invite: each, guest })))
  const roleLabelOf = (invite: Invite) => [...roleOptions, editorOption].find(option => option.value === choiceOf(grantOf(invite)))?.label ?? ''
  // The link for anyone Copy link hands out: made or renewed in this sheet; after a reload New link takes its place.
  const linkInHand = anyoneLinkOf(model)
  const accessRow = (label: string, value: View.Children<ShareMessage>[number]) =>
    h.div
      .class(classes(panelClasses.rowHead, styles.accessRow))
      .attr('data-share-row', label)
      .children(h.span.class(panelClasses.rowMeta).children(label), value)
  const generalFacts =
    link === undefined
      ? 'Only people with access can open it'
      : `${links.reduce((sum, each) => sum + each.uses, 0)} of ${links.reduce((sum, each) => sum + each.maxUses, 0)} used · ends in ${until(model.now, link.expiresAt)}`
  return [
    sheetHeader(h, model),
    h.div.class(classes(anchoredPanel.body, styles.sheetList)).children(
      scopeChoice(h, model),
      h.section.class(styles.section).children(
        h.h3.class(styles.label).children('Invite by name'),
        h.form
          .class(styles.invite)
          .attr('data-share', 'invite-row')
          .on('submit', ShareMessage.ClickedInvite())
          .children(
            h.input
              .class(styles.field)
              .attr('type', 'text')
              .attr('data-share', 'invite-name')
              .attr('placeholder', 'Name')
              .attr('aria-label', 'Name of the person to invite')
              .attr('maxlength', '60')
              .value(model.inviteName)
              .on('input', ({ value }) => ShareMessage.TypedName({ value })),
            SelectField(h, {
              key: 'invite-role',
              props: { id: 'share-invite-role', label: 'Role of the person invited', value: model.inviteRole, options: [...roleOptions] },
              onEmit: ({ value }) => ShareMessage.PickedInviteRole({ value }),
            }),
            h.button
              .attr('type', 'submit')
              .class(classes(buttonClasses.secondarySm, styles.inviteButton))
              .attr('data-share', 'invite')
              .disabled(model.busy || model.inviteName.trim() === '')
              .children('Invite'),
          ),
        orgSuggestionList(h, model),
        mintedRow(h, model, 'name'),
        qrView(h, model, 'name'),
      ),
      h.section.class(styles.section).children(
        h.h3.class(styles.label).children('General access'),
        h.div
          .class(styles.general)
          .attr('data-share', 'general')
          .attr('data-access', link === undefined ? 'restricted' : 'anyone')
          .attr('data-role', link === undefined ? undefined : choiceOf(linkRights))
          .children(
            accessRow(
              'Who',
              SelectField(h, {
                key: 'general',
                props: {
                  id: 'share-general',
                  label: 'Who can open the link',
                  value: link === undefined && draft === null && model.pending?.target !== 'anyone' ? 'restricted' : 'anyone',
                  disabled: model.busy,
                  options: [...generalOptions],
                },
                onEmit: ({ value }) => ShareMessage.PickedGeneral({ value }),
              }),
            ),
            draft !== null &&
              accessRow(
                'Can',
                SelectField(h, {
                  key: 'draft-role',
                  props: { id: 'draft-role', label: 'What people can do', value: draft.role, options: [...roleOptions] },
                  onEmit: ({ value }) => ShareMessage.PickedLinkOption({ field: 'role', value }),
                }),
              ),
            link !== undefined &&
              accessRow(
                'Can',
                link.role === 'member'
                  ? h.span.class(styles.fixed).children(roleLabelOf(link))
                  : SelectField(h, {
                      key: 'general-role',
                      props: {
                        id: 'share-general-role',
                        label: 'What anyone with the link can do',
                        value: choiceOf(linkRights),
                        disabled: model.busy,
                        options: [...linkRoleOptions],
                      },
                      onEmit: ({ value }) => ShareMessage.PickedGeneralRole({ value }),
                    }),
              ),
            link?.role === 'member' && accessRow('Starts', h.span.class(styles.fixed).children(link.immediate ? 'Right away' : 'After I let each person in')),
            draft?.role === 'member' &&
              accessRow(
                'Starts',
                SelectField(h, {
                  key: 'admission',
                  props: {
                    id: 'admission',
                    label: 'When people can prompt',
                    value: draft.immediate ? 'now' : 'wait',
                    options: [
                      { value: 'wait', label: 'After I let each person in' },
                      { value: 'now', label: 'Right away' },
                    ],
                  },
                  onEmit: ({ value }) => ShareMessage.PickedLinkOption({ field: 'admission', value }),
                }),
              ),
            draft?.immediate &&
              h.p
                .class(styles.warning)
                .attr('data-share', 'warning')
                .children(
                  h.span.class(classes(iconMasks.triangleAlert, styles.warningIcon)).attr('aria-hidden', 'true'),
                  'Anyone with this link can make the agent work on your machine and accounts.',
                ),
            draft !== null &&
              accessRow(
                'Limit',
                SelectField(h, {
                  key: 'limit',
                  props: {
                    id: 'link-limit',
                    label: 'Maximum people',
                    value: String(draft.maxUses),
                    options: Array.from({ length: model.maxUses }, (_, i) => ({ value: String(i + 1), label: i === 0 ? '1 person' : `${i + 1} people` })),
                  },
                  onEmit: ({ value }) => ShareMessage.PickedLinkOption({ field: 'maxUses', value }),
                }),
              ),
            draft !== null &&
              accessRow(
                'Ends',
                SelectField(h, {
                  key: 'expiry',
                  props: {
                    id: 'link-expiry',
                    label: 'Link expires in',
                    value: String(draft.ttlSeconds),
                    options: [...new Set([3600, 86400, 604800, model.ttlSeconds])]
                      .sort((a, b) => a - b)
                      .map(seconds => ({
                        value: String(seconds),
                        label: seconds % 3600 === 0 ? `in ${until(0, seconds * 1000)}` : `in ${Math.ceil(seconds / 60)} min`,
                      })),
                  },
                  onEmit: ({ value }) => ShareMessage.PickedLinkOption({ field: 'ttlSeconds', value }),
                }),
              ),
            draft !== null &&
              h.button
                .attr('type', 'button')
                .class(classes(buttonClasses.primarySm, styles.create))
                .attr('data-share', 'create-link')
                .disabled(model.busy)
                .on('click', ShareMessage.CreateLink())
                .children('Create link'),
            draft === null &&
              h.div.class(styles.generalFacts).children(
                h.span.class(styles.facts).children(generalFacts),
                link !== undefined &&
                  h.span.class(styles.controls).children(
                    h.button
                      .attr('type', 'button')
                      .class(buttonClasses.ghostSm)
                      .attr('data-share', 'reset-link')
                      .disabled(model.busy)
                      .on('click', ShareMessage.ClickedReset())
                      .children('Reset link'),
                    h.button
                      .attr('type', 'button')
                      .class(buttonClasses.ghostSm)
                      .attr('data-share', 'stop-link')
                      .disabled(model.busy)
                      .on('click', ShareMessage.PickedGeneral({ value: 'restricted' }))
                      .children('Stop'),
                  ),
              ),
          ),
        reachRow(h, model, link !== undefined || guests.length > 0),
        requestsRow(h, model),
        askView(h, model),
      ),
      h.section.class(styles.section).children(
        h.h3.class(styles.label).children('People with access'),
        h.ul.class(styles.list).children(
          // D66: a browser that opened a named link waits here until the sharer compares the two words and decides.
          ...model.waiting.map(join => {
            const name = join.name ?? 'Someone'
            return h.li
              .key(`waiting-${join.id}`)
              .class(classes(styles.row, styles.waitingRow))
              .attr('data-share-waiting', join.matchCode)
              .children(
                h.span.class(classes(styles.tile, styles.person)).attr('aria-hidden', 'true').children(initials(name)),
                h.span
                  .class(styles.who)
                  .children(
                    h.span.class(styles.name).attr('data-tip', `${name} is waiting`).children(`${name} is waiting`),
                    h.span.class(styles.facts).children([join.matchCode, ...(join.device === null ? [] : [join.device])].join(' · ')),
                  ),
                h.span.class(styles.controls).children(
                  h.button
                    .attr('type', 'button')
                    .class(buttonClasses.primarySm)
                    .attr('data-share', 'approve')
                    .disabled(model.busy)
                    .on('click', ShareMessage.ClickedDecide({ code: join.id, label: name, decision: 'approve' }))
                    .children('Approve'),
                  h.button
                    .attr('type', 'button')
                    .class(buttonClasses.secondarySm)
                    .attr('data-share', 'deny')
                    .disabled(model.busy)
                    .on('click', ShareMessage.ClickedDecide({ code: join.id, label: name, decision: 'deny' }))
                    .children('Deny'),
                ),
              )
          }),
          access.createdBy !== null &&
            personRow(h, {
              key: access.createdBy,
              attr: 'data-share-person',
              label: ownerName,
              photo: model.pictures[access.createdBy],
              agent: model.agents[access.createdBy],
              facts: '',
              needsApproval: false,
              role: 'owner',
              control: h.span.class(styles.fixed).children('Owner'),
            }),
          ...people.map(grant => {
            const label = model.names[grant.participant] ?? grant.participant
            const managing = grant.rights.includes('manage')
            const end = endOf(grant)
            return personRow(h, {
              key: grant.participant,
              attr: 'data-share-person',
              label,
              photo: model.pictures[grant.participant],
              agent: model.agents[grant.participant],
              facts: end === undefined ? '' : `Until ${until(model.now, end)} from now`,
              needsApproval: needsApproval(grant.rights, access.approvals),
              role: managing ? 'owner' : choiceOf(grant.rights),
              control: managing
                ? h.span.class(styles.fixed).children('Owner')
                : h.span.class(styles.controls).children(
                    roleSelect(h, {
                      id: grant.participant,
                      label,
                      rights: grant.rights,
                      participant: grant.participant,
                      invite: null,
                      disabled: model.busy,
                    }),
                    revokeIconButton(h, {
                      attr: 'revoke-access',
                      label: `Remove access for ${label}`,
                      tip: 'Remove access',
                      disabled: model.busy,
                      change: { _tag: 'Unshare', thread: model.threadId, participant: grant.participant, label },
                    }),
                  ),
            })
          }),
          ...guests.map(invite => {
            const label = guestLabel(invite)
            return personRow(h, {
              key: invite.id,
              attr: 'data-share-invite',
              label,
              facts: guestFacts(invite),
              needsApproval: needsApproval(grantOf(invite), access.approvals),
              role: choiceOf(grantOf(invite)),
              control: h.span.class(styles.controls).children(
                // A person who has not joined yet: Copy the link this sheet holds, else New link makes one (IF9).
                invite.status === 'pending' &&
                  model.links[invite.id] === undefined &&
                  h.button
                    .attr('type', 'button')
                    .class(classes(buttonClasses.ghostSm, styles.rowAction))
                    .attr('data-share', 'new-invite-link')
                    .attr('data-tip', `A new link for ${label}; the old one stops working`)
                    .disabled(model.busy)
                    .on('click', ShareMessage.ClickedNewLink({ id: invite.id }))
                    .children('New link'),
                !(model.links[invite.id] === undefined || invite.status !== 'pending') &&
                  h.button
                    .attr('type', 'button')
                    .class(buttonClasses.iconSm)
                    .attr('data-share', 'copy-invite')
                    .attr('aria-label', model.copiedInvite === invite.id ? `Copied ${label}'s link` : `Copy ${label}'s link`)
                    .attr('data-tip', model.copiedInvite === invite.id ? 'Copied' : 'Copy their link')
                    .on('click', ShareMessage.ClickedCopyInvite({ id: invite.id }))
                    .children(h.span.class(model.copiedInvite === invite.id ? iconMasks.check : iconMasks.copy).attr('aria-hidden', 'true')),
                // D68: in person, a six-character code typed on /join instead of the link.
                invite.status === 'pending' &&
                  h.button
                    .attr('type', 'button')
                    .class(buttonClasses.ghostSm)
                    .attr('data-share', 'show-code')
                    .disabled(model.busy)
                    .on('click', ShareMessage.ClickedShowCode({ id: invite.id }))
                    .children('Show code'),
                // D133: their phone joins through the relay instead of a browser, from a QR shown here.
                model.phones &&
                  invite.status === 'pending' &&
                  h.button
                    .attr('type', 'button')
                    .class(classes(buttonClasses.ghostSm, styles.rowAction))
                    .attr('data-share', 'invite-phone')
                    .attr('data-tip', `Pair ${label}’s phone through the relay`)
                    .disabled(model.busy)
                    .on('click', ShareMessage.ClickedInvitePhone({ id: invite.id, label }))
                    .children('Invite a phone'),
                roleSelect(h, {
                  id: invite.id,
                  label,
                  rights: grantOf(invite),
                  participant: granteeOf(invite),
                  invite: invite.id,
                  disabled: model.busy,
                }),
                revokeIconButton(h, {
                  attr: 'revoke-access',
                  label: `Revoke ${label}`,
                  tip: 'Revoke',
                  disabled: model.busy,
                  change: { _tag: 'Revoke', thread: model.threadId, ids: [invite.id], label },
                }),
              ),
            })
          }),
          ...linkGuests.map(({ invite, guest }) => {
            const label = guest.name ?? `Guest ${guest.participant.slice(guest.participant.lastIndexOf(':') + 1)}`
            return personRow(h, {
              key: guest.participant,
              attr: 'data-share-guest',
              label,
              facts: [
                invite.stopped ? 'Stopped link' : invite.status === 'expired' ? 'Expired link' : 'Guest',
                ...(guest.device === undefined || guest.device === null ? [] : [guest.device]),
                `joined ${TextKit.age({ now: model.now, at: guest.at, style: 'detail' })}`,
              ].join(' · '),
              needsApproval: false,
              role: choiceOf(grantOf(invite)),
              control: h.span.class(styles.controls).children(
                h.span.class(styles.fixed).children(roleLabelOf(invite)),
                revokeIconButton(h, {
                  attr: 'remove-guest',
                  label: `Remove ${label}`,
                  tip: 'Remove',
                  disabled: model.busy,
                  change: { _tag: 'RemoveGuest', thread: model.threadId, invite: invite.id, guest: guest.participant, label },
                }),
              ),
            })
          }),
        ),
      ),
      codeView(h, model),
      phoneView(h, model),
      model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
      model.notice !== '' && h.p.class(styles.note).attr('data-share', 'notice').attr('role', 'status').children(model.notice),
      qrView(h, model, 'link'),
    ),
    // Docs' foot: what the sheet adds up to on the left (who needs approval, its select), Copy link on the right — one row,
    // so no lone button sits under the list.
    h.div
      .class(styles.foot)
      .attr('data-share', 'foot')
      .children(
        h.span
          .class(styles.footFacts)
          .attr('data-share', 'policy')
          .children(
            h.span.class(styles.footLabel).children('Needs permission'),
            SelectField(h, {
              key: 'approvals',
              props: { id: 'share-approvals', label: 'Who needs permission', value: access.approvals, disabled: model.busy, options: approvalOptions },
              onEmit: ({ value }) => ShareMessage.PickedApprovals({ value }),
            }),
          ),
        draft === null &&
          model.pending?.target !== 'anyone' &&
          h.span.class(styles.footActions).children(
            linkInHand !== null &&
              h.button
                .attr('type', 'button')
                .class(buttonClasses.iconSm)
                .attr('data-share', 'qr')
                .attr('aria-label', 'QR code of the link')
                .attr('data-tip', 'QR code of the link')
                .attr('aria-pressed', model.qrOpen && model.qrFrom === 'link' ? 'true' : 'false')
                .on('click', ShareMessage.ToggledQr({ from: 'link' }))
                .children(h.span.class(iconMasks.qr).attr('aria-hidden', 'true')),
            // The link for anyone exists but this sheet does not hold it: New link renews its code, the old one stops.
            link !== undefined && linkInHand === null
              ? h.button
                  .attr('type', 'button')
                  .class(buttonClasses.secondarySm)
                  .attr('data-share', 'new-link')
                  .attr('data-tip', 'A new link; the old one stops working')
                  .disabled(model.busy)
                  .on('click', ShareMessage.ClickedNewLink({ id: link.id }))
                  .children(h.span.class(classes(headerChip.icon, iconMasks.link)).attr('aria-hidden', 'true'), 'New link')
              : h.button
                  .attr('type', 'button')
                  .class(buttonClasses.secondarySm)
                  .attr('data-share', 'copy-link')
                  .on('click', ShareMessage.ClickedCopyLink())
                  .children(
                    h.span.class(classes(headerChip.icon, model.copiedLink ? iconMasks.check : iconMasks.link)).attr('aria-hidden', 'true'),
                    model.copiedLink ? 'Copied' : 'Copy link',
                  ),
          ),
      ),
  ]
}

const decodeRole = Schema.decodeUnknownOption(RoleChoice)
const decodeInviteRole = Schema.decodeUnknownOption(InviteRole)

/** The Share button and its sheet, without services: what a scene test drives. */
export const shareComponent = Html.component({ name: 'Share', model: Model, message: ShareMessage, events: IslandEvents }).make({
  init: $ =>
    $.set({
      threadId: '',
      access: null,
      names: {},
      pictures: {},
      agents: {},
      invites: [],
      now: 0,
      open: false,
      busy: false,
      intent: '',
      error: '',
      notice: '',
      inviteName: '',
      draft: null,
      ttlSeconds: 86400,
      maxUses: 10,
      inviteRole: 'commenter',
      orgs: [],
      minted: null,
      copied: false,
      copiedLink: false,
      qr: null,
      qrOpen: false,
      qrFrom: 'link',
      links: {},
      copiedInvite: null,
      reach: unreachable,
      reaching: false,
      reachError: '',
      reachLink: null,
      pending: null,
      tab: 'share',
      publish: false,
      publishFrom: null,
      publishKey: 0,
      waiting: [],
      code: null,
      phones: false,
      phone: null,
      askLink: null,
      askShown: false,
      asking: false,
      installation: false,
      scope: 'thread',
    }).run(LoadShare.make()),
  update: {
    Loaded: (
      $,
      { threadId, access, invites, ttlSeconds, maxUses, names, pictures, agents, now, reach, waiting, orgs, open, phones, publish, askLink, installation },
    ) =>
      $.evolve({
        installation: installation === true,
        ...(installation === true ? {} : { scope: 'thread' as const }),
        ...(open === true ? { open: true } : {}),
        ...(liveAnyone(invites) === undefined ? {} : { draft: null }),
        threadId,
        access,
        invites: [...invites],
        ttlSeconds: ttlSeconds ?? 86400,
        maxUses: maxUses ?? 10,
        names: { ...names },
        pictures: { ...pictures },
        agents: { ...agents },
        now,
        reach,
        busy: false,
        waiting: [...(waiting ?? [])],
        orgs: [...(orgs ?? $.model.orgs)],
        phones: phones === true,
        // Without share-links the Publish tab is not there, so a sheet left on it falls back to Share.
        publish: publish === true,
        tab: publish === true ? $.model.tab : 'share',
        askLink: askLink ?? null,
        askShown: askLink === undefined ? false : $.model.askShown,
      }),
    WaitingLoaded: ($, { waiting }) => {
      // A new request spends a shared link use before admission. Refresh the count and whether Copy is still available.
      const next = $.evolve({ waiting: [...waiting] })
      const link = liveAnyone($.model.invites)
      if (link === undefined || $.model.busy) return next
      const arrived = waiting.some(request => request.invite === link.id && !$.model.waiting.some(previous => previous.id === request.id))
      return arrived ? next.run(LoadShare.make()) : next
    },
    ClickedDecide: ($, { code, label, decision }) =>
      $.model.busy ? $ : $.evolve({ busy: true, error: '', notice: '' }).run(DecideJoin.make({ code, label, decision })),
    ClickedShowCode: ($, { id }) => ($.model.busy ? $ : $.evolve({ error: '' }).run(ShowJoinCode.make({ id }))),
    CodeShown: ($, { id, code, joinUrl, expiresAt }) =>
      $.evolve({ code: { id, code, joinUrl, expiresAt }, phone: null, askShown: false, qrOpen: true, qrFrom: 'code', qr: null }).run(
        MakeShareQr.make({ link: joinUrl }),
      ),
    HiddenCode: $ => $.evolve({ code: null, qrOpen: $.model.qrFrom === 'code' ? false : $.model.qrOpen }),
    ClickedInvitePhone: ($, { id, label }) => ($.model.busy ? $ : $.evolve({ error: '' }).run(ShowPhoneLink.make({ id, label }))),
    // One QR on show at a time: the phone's replaces an in-person code's.
    PhoneLinkShown: ($, { id, label, link, expiresAt }) =>
      $.evolve({ phone: { id, label, link, expiresAt }, code: null, askShown: false, qrOpen: true, qrFrom: 'phone', qr: null }).run(MakeShareQr.make({ link })),
    HiddenPhone: $ => $.evolve({ phone: null, qrOpen: $.model.qrFrom === 'phone' ? false : $.model.qrOpen }),
    ClickedPhoneRequests: ($, { open }) =>
      $.model.asking ? $ : $.evolve({ asking: true, error: '' }).run(SetPhoneRequests.make({ thread: $.model.threadId, open })),
    // One QR on show at a time: the thread's phone link replaces a person's code or phone link.
    PhoneRequestsSet: ($, { link }) =>
      link === null
        ? $.evolve({ asking: false, askLink: null, askShown: false, qrOpen: $.model.qrFrom === 'ask' ? false : $.model.qrOpen })
        : $.evolve({ asking: false, askLink: link, askShown: true, code: null, phone: null, qrOpen: true, qrFrom: 'ask', qr: null }).run(
            MakeShareQr.make({ link }),
          ),
    ClickedShowRequests: $ =>
      $.model.askLink === null
        ? $
        : $.evolve({ askShown: true, code: null, phone: null, qrOpen: true, qrFrom: 'ask', qr: null }).run(MakeShareQr.make({ link: $.model.askLink })),
    HiddenRequests: $ => $.evolve({ askShown: false, qrOpen: $.model.qrFrom === 'ask' ? false : $.model.qrOpen }),
    ClickedReach: $ =>
      $.model.reaching ? $ : $.evolve({ reaching: true, reachError: '', reachLink: null }).run(SetReach.make({ on: true, provider: $.model.reach.provider })),
    ClickedStopReach: $ =>
      $.model.reaching ? $ : $.evolve({ reaching: true, reachError: '', reachLink: null }).run(SetReach.make({ on: false, provider: $.model.reach.provider })),
    PickedProvider: ($, { value }) =>
      value === 'tailscale-funnel' || value === 'cloudflared' ? $.evolve({ reach: { ...$.model.reach, provider: value } }) : $,
    // Reachable now: what was asked for while it was not (the link for anyone, a person's invitation) is made at once.
    Reached: ($, { reach }) => {
      const next = $.evolve({ reach, reaching: false })
      const pending = $.model.pending
      if (pending === null || reach.origin === null) return next.run(LoadShare.make())
      return next.evolve({ pending: null, busy: true }).run(CreateShareInvite.make({ thread: $.model.threadId, ...pending, intent: $.model.intent }))
    },
    ReachFailed: ($, { message, link }) => $.evolve({ reaching: false, reachError: message, reachLink: link }),
    Hidden: $ => $.evolve({ access: null, open: false }),
    Opened: $ =>
      $.evolve({
        open: true,
        intent: '',
        error: '',
        notice: '',
        minted: null,
        copied: false,
        copiedLink: false,
        copiedInvite: null,
        qr: null,
        qrOpen: false,
        reachError: '',
        reachLink: null,
        pending: null,
        tab: 'share',
        publishFrom: null,
        code: null,
        phone: null,
        askShown: false,
      }).run(LoadShare.make()),
    Closed: $ => $.evolve({ open: false, draft: null, pending: null, minted: null, qr: null, qrOpen: false, code: null, phone: null, askShown: false }),
    PickedScope: ($, { value }) => (value === 'thread' || (value === 'installation' && $.model.installation) ? $.evolve({ scope: value }) : $),
    PickedTab: ($, { value }) => (value === 'share' || value === 'publish' ? $.evolve({ tab: value }) : $),
    // Opens on Publish even from closed, a fresh Publish each time so its range starts where this message is.
    ShareAsked: $ => $.evolve({ open: true, tab: 'share', error: '', notice: '' }).run(LoadShare.make()),
    PublishFrom: ($, { messageId }) =>
      $.evolve({ open: true, tab: 'publish', publishFrom: messageId, publishKey: $.model.publishKey + 1, error: '', notice: '' }).run(LoadShare.make()),
    TypedName: ($, { value }) => $.evolve({ inviteName: value }),
    // A team is shared with, never invited: no link, at most commenter whatever role is picked (D73).
    PickedOrg: ($, { id, name }) =>
      $.model.busy
        ? $
        : $.evolve({ busy: true, error: '', notice: '', inviteName: '' }).run(
            RunShareChange.make({
              change: { _tag: 'Org', thread: $.model.threadId, org: id, label: name, role: $.model.inviteRole === 'viewer' ? 'viewer' : 'commenter' },
            }),
          ),
    PickedInviteRole: ($, { value }) => {
      const role = decodeInviteRole(value)
      return role._tag === 'Some' ? $.evolve({ inviteRole: role.value }) : $
    },
    ClickedInvite: $ => {
      const name = $.model.inviteName.trim()
      if (name === '' || $.model.busy) return $
      if (needsReach($.model)) return $.evolve({ error: '', notice: '', pending: { from: 'name', target: 'person', name, role: $.model.inviteRole } })
      return $.evolve({ busy: true, error: '', notice: '' }).run(
        CreateShareInvite.make({ thread: $.model.threadId, from: 'name', target: 'person', name, role: $.model.inviteRole, intent: $.model.intent }),
      )
    },
    // General access (Docs): Anyone mints the link, read-only by default (D17); Restricted turns every live link off.
    PickedGeneral: ($, { value }) => {
      if ($.model.busy || $.model.access === null) return $
      const links = $.model.invites.filter(
        invite => invite.target === 'anyone' && !invite.stopped && (invite.status === 'joined' || invite.status === 'pending'),
      )
      if (value === 'anyone' && links.length === 0)
        return $.evolve({
          error: '',
          notice: '',
          intent: '',
          pending: null,
          draft: { role: 'commenter', immediate: false, maxUses: $.model.maxUses, ttlSeconds: $.model.ttlSeconds },
        })
      if (value === 'restricted' && links.length === 0) return $.evolve({ pending: null, draft: null })
      if (value === 'restricted' && links.length > 0)
        return $.evolve({ error: '' }).run(
          AskShareChange.make({ change: { _tag: 'Revoke', thread: $.model.threadId, ids: links.map(link => link.id), label: anyoneLabel, stopOnly: true } }),
        )
      return $
    },
    PickedLinkOption: ($, { field, value }) => {
      const draft = $.model.draft
      if (draft === null || $.model.busy) return $
      if (field === 'role') {
        const role = decodeInviteRole(value)
        return role._tag === 'Some' ? $.evolve({ intent: '', draft: { ...draft, role: role.value, immediate: false } }) : $
      }
      if (field === 'admission') return $.evolve({ intent: '', draft: { ...draft, immediate: draft.role === 'member' && value === 'now' } })
      return $.evolve({ intent: '', draft: { ...draft, [field]: Number(value) } })
    },
    CreateLink: $ => {
      const { draft, busy, threadId, intent } = $.model
      if (draft === null || busy || liveAnyone($.model.invites) !== undefined) return $
      const pending: typeof Pending.Type = {
        from: 'link',
        target: 'anyone',
        name: '',
        role: draft.role,
        maxUses: draft.maxUses,
        ttlSeconds: draft.ttlSeconds,
        ...(draft.immediate ? { immediate: true } : {}),
      }
      if (needsReach($.model)) return $.evolve({ pending, draft: null })
      return $.evolve({ busy: true, error: '' }).run(CreateShareInvite.make({ thread: threadId, ...pending, intent }))
    },
    PickedGeneralRole: ($, { value }) => {
      const role = decodeRole(value)
      const link = liveAnyone($.model.invites)
      if (role._tag === 'None' || role.value === 'member' || link === undefined || link.role === 'member' || $.model.busy) return $
      return $.evolve({ busy: true, error: '' }).run(
        RunShareChange.make({ change: { _tag: 'Role', thread: $.model.threadId, participant: guestPattern(link.id), label: anyoneLabel, role: role.value } }),
      )
    },
    // Copy link copies and only copies: the link for anyone this sheet holds, else with General access
    // Restricted the thread's own address, which opens only for people with access.
    ClickedCopyLink: $ => $.run(CopyShareLink.make({ thread: $.model.threadId, link: anyoneLinkOf($.model), from: 'foot' })),
    ClickedCopyInvite: ($, { id }) => {
      const link = $.model.links[id]
      return link === undefined ? $ : $.run(CopyShareLink.make({ thread: $.model.threadId, link, from: `invite:${id}` }))
    },
    CopiedInvite: ($, { id, copied }) =>
      copied ? $.evolve({ copiedInvite: id }) : $.evolve({ error: 'This browser refused the clipboard: copy the address bar instead.' }),
    ClickedNewLink: ($, { id }) => ($.model.busy ? $ : $.evolve({ busy: true, error: '' }).run(MakeNewLink.make({ id }))),
    // The clipboard write must follow a press, so the new link waits for Copy; a link that signs nobody in any more says so.
    NewLinkMade: ($, { id, link }) =>
      link === null
        ? $.evolve({ busy: false, error: 'This invitation signs nobody in any more: invite them again.' })
        : $.evolve({ busy: false, links: { ...$.model.links, [id]: link } }),
    ClickedReset: $ => {
      const link = liveAnyone($.model.invites)
      if (link === undefined || $.model.busy) return $
      return $.evolve({ error: '' }).run(AskShareChange.make({ change: { _tag: 'Reset', thread: $.model.threadId, id: link.id, label: anyoneLabel } }))
    },
    CopiedLink: ($, { copied }) =>
      copied ? $.evolve({ copiedLink: true }) : $.evolve({ error: 'This browser refused the clipboard: copy the address bar instead.' }),
    // A person invited by name has their link copied at once: inviting is two clicks, Copy is there for a second time.
    Minted: ($, { minted }) =>
      minted.from === 'name'
        ? $.evolve({ minted, intent: '', copied: false, qr: null, qrOpen: false, inviteName: '' }).run(
            CopyShareLink.make({ thread: $.model.threadId, link: minted.link, from: 'name' }),
            LoadShare.make(),
          )
        : $.evolve({ minted, draft: null, intent: '', copiedLink: false, qr: null, qrOpen: false }).run(LoadShare.make()),
    ToggledQr: ($, { from }) => {
      const link = from === 'name' ? ($.model.minted?.from === 'name' ? $.model.minted.link : null) : anyoneLinkOf($.model)
      if (link === null) return $
      if ($.model.qrOpen && $.model.qrFrom === from) return $.evolve({ qrOpen: false })
      return $.evolve({ qrOpen: true, qrFrom: from, qr: null }).run(MakeShareQr.make({ link }))
    },
    QrReady: ($, { qr }) => $.evolve({ qr }),
    CopyLink: $ => ($.model.minted === null ? $ : $.run(CopyShareLink.make({ thread: $.model.threadId, link: $.model.minted.link, from: 'name' }))),
    Copied: ($, { copied }) => (copied ? $.evolve({ copied: true }) : $.evolve({ error: 'This browser refused the clipboard: select the link and copy it.' })),
    PickedRole: ($, { participant, label, value, invite }) => {
      const role = decodeRole(value)
      if (role._tag === 'None') return $
      // An invitation's grant keeps the end it was made with (a phone's added thread, M71); a person's share is as before.
      const until = invite === null ? undefined : $.model.access?.grants.find(grant => grant.participant === participant)?.until
      return $.evolve({ busy: true, error: '' }).run(
        RunShareChange.make({
          change: {
            _tag: 'Role',
            thread: $.model.threadId,
            participant,
            label,
            role: role.value,
            ...(until === undefined || until === null ? {} : { until }),
          },
        }),
      )
    },
    PickedApprovals: ($, { value }) => {
      const policy = decodePolicy(value)
      if (policy._tag === 'None' || $.model.busy || policy.value === $.model.access?.approvals) return $
      return $.evolve({ error: '' }).run(AskShareChange.make({ change: { _tag: 'Approvals', thread: $.model.threadId, policy: policy.value } }))
    },
    Asked: ($, { change }) => $.evolve({ error: '' }).run(AskShareChange.make({ change })),
    Confirmed: ($, { change }) => $.evolve({ busy: true }).run(RunShareChange.make({ change })),
    Cancelled: $ => $.evolve({}),
    Changed: ($, { notice }) => $.evolve({ notice }).run(LoadShare.make()),
    AudienceChanged: $ => $.run(LoadShare.make()),
    ChangeFailed: ($, { message, intent }) => $.evolve({ busy: false, asking: false, error: message, intent: intent ?? $.model.intent }),
  },
  // Who waits at the door, read again while the sheet is open and only then: nothing runs while nobody looks.
  subscriptions: ({ model }) => [
    publishAsked(model.threadId),
    shareAsked(model.threadId),
    // The padlock is the header's one word that a thread is private, so it follows Keep private at once.
    Subscription.make('share-audience', ownThreadChanges.pipe(Stream.map(() => ShareMessage.AudienceChanged()))),
    model.open && model.threadId !== '' && mayShare(model.access)
      ? Subscription.make('share-waiting', model.threadId, thread =>
          PageVisibility.poll('3 seconds').pipe(
            Stream.mapEffect(() =>
              KernelClient.use(client =>
                client.invoke(invitesPending, { thread }).pipe(
                  Effect.map(answer => ShareMessage.WaitingLoaded({ waiting: [...answer.pending] })),
                  Effect.orElseSucceed(() => ShareMessage.WaitingLoaded({ waiting: [] })),
                ),
              ),
            ),
          ),
        )
      : false,
  ],
  view: (h, model) => {
    const access = model.access
    if (access === null || !mayShare(access)) return h.span.attr('data-share', 'none').attr('hidden', '')
    // Figma's and Linear's Share: a panel hanging from its button, nothing dimmed behind it on a desktop, a bottom sheet
    // on a phone (the anchored panel the MCP servers and Add a machine popovers use).
    // The trigger's own id, one per thread: the header draws Share again when it refits (a desktop turned phone), and the
    // popup is placed against the button on the page, not one the kit remembered.
    const triggerId = `share-open-${model.threadId}`
    return Popover(h, {
      key: 'share',
      props: {
        open: model.open,
        triggerId,
        side: 'bottom',
        align: 'end',
        sideOffset: 6,
        collisionPadding: 8,
        collisionAvoidance: { side: 'flip', align: 'shift', fallbackAxisSide: 'none' },
      },
      // Escape, ✕ or a press outside closes it; focus moving away does not: the remove confirmation and a role's list
      // take the focus while the panel stays.
      onEmit: {
        RequestedOpen: () => ShareMessage.Opened(),
        RequestedClose: ({ reason }) => (reason === 'focus-out' ? undefined : ShareMessage.Closed()),
        Settled: () => undefined,
      },
      view: popover => {
        const portal = popover.portal(h.dialog)
        return h.span.children(
          popover.trigger({
            element: h.button
              .attr('type', 'button')
              .attr('id', triggerId)
              .class(classes(headerChip.outlined, headerChip.inMenu))
              .attr('data-share', 'open')
              .attr('data-share-reach', keptToCreator(access) ? 'private' : 'shared')
              .attr('aria-label', 'Share')
              .attr('data-tip', keptToCreator(access) ? 'Private: not shared with anyone' : 'Shared: see who has access')
              .attr('data-tip-side', 'bottom')
              .children(
                h.span.class(classes(headerChip.icon, keptToCreator(access) ? iconMasks.lock : iconMasks.users)).attr('aria-hidden', 'true'),
                h.span.class(headerChip.label).children('Share'),
              ),
          }),
          !(portal === undefined || !model.open) &&
            portal.children(
              popover.backdrop(h.div.class(anchoredPanel.layer)),
              popover.positioner(h.div).children(
                popover
                  .popup(h.div.class(classes(anchoredPanel.popup, phoneTargets)))
                  .attr('data-share', 'sheet')
                  .attr('aria-label', 'Share this thread')
                  .children(
                    ...(model.publish && model.tab === 'publish'
                      ? publishView(h, model)
                      : model.installation && model.scope === 'installation'
                        ? installationView(h, model)
                        : sheetView(h, model, access)),
                  ),
              ),
            ),
        )
      },
    })
  },
})

export default {
  component: shareComponent.pipe(
    Component.provide(
      [
        LoadShare.layer,
        CreateShareInvite.layer,
        CopyShareLink.layer,
        MakeShareQr.layer,
        DecideJoin.layer,
        ShowJoinCode.layer,
        ShowPhoneLink.layer,
        MakeNewLink.layer,
        SetPhoneRequests.layer,
        RunShareChange.layer,
        SetReach.layer,
        AskShareChange.layer.pipe(Layer.provide(PageDialog.layer)),
      ],
      { local: true },
    ),
  ),
  events: IslandEvents,
} satisfies IslandModule
