import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { Participants, CallerGrant, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { isLoaded, Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { publishFromCommand, publishFromMessage, shareButton } from './ui-metadata.ts'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { NotificationKinds } from '@notrecode/runtime-contracts/notifications'
import { PersonGate, type PersonGateStep } from '@notrecode/runtime-contracts/person-only'
import { threadsShare } from '@notrecode/members/contracts'
import { shareLinksList } from '@notrecode/share-links/contracts'
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect'
import { SecureRandom } from 'effect/crypto'
import { SqlClient } from 'effect/sql'
import {
  type Invite,
  type InviteEvent,
  InviteFailure,
  type InviteRight,
  type InviteRole,
  type InviteStatus,
  invitesAdmit,
  invitesApprove,
  invitesAskLink,
  invitesAudit,
  invitesCode,
  invitesPhoneLink,
  invitesCreate,
  invitesDeny,
  invitesJoinRequested,
  invitesJoinClosed,
  invitesNewLink,
  invitesList,
  invitesPending,
  invitesRelayAsked,
  invitesRelayGuest,
  invitesRemoveGuest,
  invitesReset,
  invitesRevoke,
  type JoinRequest,
  operations,
} from './contracts.ts'
import { inviteJoinActions, inviteJoinDedupeKey, inviteJoinRequestKind, invitesProducer } from './notification.ts'
import { InvitesOptions, type ResolvedInvitesOptions, resolveInvitesOptions } from './settings.ts'
import { makeInviteStore, type StoredInvite } from './store.ts'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'

/**
 * Invitations that compose existing operations and own no policy of their own: `threads.share` grants the invitation's
 * guest pattern (`guest:<inviteId>:*`), `web.guestSignIn` mints the capped, expiring browser link whose session carries
 * the `@guest` ceiling, and the members rule decides every guest call on the one granted thread. This plugin decides who
 * may invite (manage, or the installation owner while no organization exists), keeps the rows and the bounded audit
 * trail, and revokes in the order that fails closed: remove the grant first, so access is gone even if ending the
 * sessions fails.
 */

/** `plugins.builtin.invites.config` plus the host seams a test needs. */
export interface InvitesPluginOptions extends InvitesOptions {
  /** Test and host injection: a fixed clock. Omitted uses the runtime's. */
  readonly now?: Effect.Effect<number> | undefined
}

const failure = (reason: InviteFailure['reason'], message: string, hint: string) => new InviteFailure({ reason, message, hint })

const membersOff = () =>
  failure(
    'members-off',
    'membership is not loaded, so an invitation has nothing to grant and no rule to check',
    'Enable it with `notre plugins enable members` (on by default), then retry.',
  )

const forbiddenGuest = () =>
  failure(
    'forbidden',
    'a guest cannot invite anyone: it acts only on the thread it was invited to',
    'Ask the person who shared the thread for another invitation link.',
  )

const forbiddenManage = (thread: string) =>
  failure(
    'forbidden',
    `you may not share thread ${thread}, so you cannot invite people to it or manage its invitations (renaming or archiving it is not enough)`,
    'Ask its creator, an owner or an admin to invite them, or to share it with you with the manage right.',
  )

const forbiddenRead = (thread: string) =>
  failure(
    'forbidden',
    `thread ${thread} is not readable as you, so its invitations are not yours to manage`,
    'Ask for read access on the thread first (`notre threads share`).',
  )

const forbiddenOwner = () =>
  failure(
    'forbidden',
    'with no organization, only the installation owner can invite people into a thread',
    'Create one with `notre orgs create <id>` so a thread’s owner can invite, or ask the installation owner.',
  )

const notFoundThread = (thread: string) => failure('not-found', `no thread ${thread}`, 'List the threads with `notre threads list` and use one of those ids.')

const notFoundInvite = (id: string) =>
  failure('not-found', `no invitation ${id}`, 'List the thread’s invitations with `notre invites list <thread>` and use one of those ids.')

const noOrigin = () =>
  failure(
    'no-origin',
    'no browser-reachable URL is configured, so the invitation link would only open on this machine',
    'Make this server reachable from the internet with `notre tunnel start --remote` (or Make reachable in the Share menu), name this machine’s tailnet URL (`notre config set web-auth.publicUrl http://<host>.ts.net:<port>`), or pass `--origin <url>` for this invitation.',
  )

const storage = (message: string) => failure('storage', message, 'Retry; if it keeps failing, check that the SQLite database is healthy (`notre doctor`).')

const invalid = (message: string, hint: string) => failure('invalid', message, hint)

/** The same answer for a code nobody waits with, an expired or decided one, and one on a thread the caller cannot manage. */
const notWaiting = (code: string) =>
  failure('not-found', `no browser is waiting with ${code}`, 'List who waits with `notre invites pending <thread>`; a browser waits ten minutes.')

const noCode = (id: string) =>
  invalid(
    `invitation ${id} has no unused link left, so it takes no in-person code`,
    `Reset it with \`notre invites reset ${id} --yes\`, then show the new code.`,
  )

// Wire shapes: the internal operations this plugin calls, decoded once.
/**
 * `mayShare` is members' own answer to "may this caller share the thread" (`threads.share`'s decision, creator rule
 * included). Optional on the wire: a members plugin too old to say reads as no, so invitations fail closed.
 */
const ThreadAccess = Schema.Struct({ enforced: Schema.Boolean, rights: Schema.Array(Schema.String), mayShare: Schema.optionalKey(Schema.Boolean) })
const decodeAccess = Schema.decodeUnknownOption(ThreadAccess)
const MembersMe = Schema.Struct({ installationOwner: Schema.Boolean })
const decodeMe = Schema.decodeUnknownOption(MembersMe)
const RuntimeServer = Schema.Struct({ server: Schema.NullOr(Schema.Struct({ url: Schema.String })) })
const decodeServer = Schema.decodeUnknownOption(RuntimeServer)
const PublicOrigin = Schema.Struct({ origin: Schema.NullOr(Schema.String) })
const decodeOrigin = Schema.decodeUnknownOption(PublicOrigin)
const GuestLink = Schema.Struct({ link: Schema.String, expiresAt: Schema.Int, warnings: Schema.Array(Schema.String) })
const decodeRelink = Schema.decodeUnknownOption(Schema.Struct({ link: Schema.NullOr(Schema.String), warnings: Schema.Array(Schema.String) }))
const decodeGuestLink = Schema.decodeUnknownOption(GuestLink)
const GuestSessions = Schema.Struct({
  uses: Schema.optionalKey(Schema.Array(Schema.Struct({ prefix: Schema.String, uses: Schema.Int }))),
  sessions: Schema.Array(
    Schema.Struct({
      participant: Schema.Struct({ id: Schema.String }),
      createdAt: Schema.Int,
      /** Set once the sharer removed this one guest (D86): it leaves `joined` but still counts as a use. */
      removedAt: Schema.optionalKey(Schema.NullOr(Schema.Int)),
      device: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
})
const decodeGuestSessions = Schema.decodeUnknownOption(GuestSessions)
const decodeRemoved = Schema.decodeUnknownOption(Schema.Struct({ sessions: Schema.Int }))
type GuestSession = (typeof GuestSessions.Type.sessions)[number]
const Profiles = Schema.Struct({ profiles: Schema.Array(Schema.Struct({ participant: Schema.String, name: Schema.String })) })
const decodeProfiles = Schema.decodeUnknownOption(Profiles)
const GuestRequests = Schema.Struct({
  requests: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      prefix: Schema.String,
      matchCode: Schema.String,
      device: Schema.NullOr(Schema.String),
      createdAt: Schema.Int,
      expiresAt: Schema.Int,
    }),
  ),
})
const decodeGuestRequests = Schema.decodeUnknownOption(GuestRequests)
/**
 * What `devices.invited` answers about the relay devices paired from invitations (D122): the fields Share's waiting row
 * and its `joined` list need, nothing of a device's key or token.
 */
const RelayDevices = Schema.Struct({
  devices: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      guest: Schema.optionalKey(Schema.NullOr(Schema.String)),
      invite: Schema.optionalKey(Schema.NullOr(Schema.String)),
      confirmedAt: Schema.NullOr(Schema.Number),
      sas: Schema.NullOr(Schema.String),
      createdAt: Schema.Number,
      revokedAt: Schema.NullOr(Schema.Number),
    }),
  ),
})
const decodeRelayDevices = Schema.decodeUnknownOption(RelayDevices)
type RelayDevice = (typeof RelayDevices.Type.devices)[number]
/** A relay match code as typed (`ab12 cd34`): case, spaces and the dash do not matter, as on `devices.confirm`. */
const relayCodeKey = (code: string) =>
  code
    .replace(/[^0-9A-Za-z]/g, '')
    .toUpperCase()
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0')
/** How Share names a phone that joins through the relay, beside a browser's own summary. */
const relayLabel = (device: RelayDevice) => `${device.name} · relay`
type GuestRequest = (typeof GuestRequests.Type.requests)[number]

/** One request waiting for a decision that answers to a typed code or an id, with the thread whose sharers decide it. */
type Waiting =
  | {
      readonly _tag: 'Phone'
      readonly thread: string
      readonly byId: boolean
      readonly device: RelayDevice
      readonly sas: string
      readonly row: StoredInvite
    }
  | { readonly _tag: 'Ask'; readonly thread: string; readonly byId: boolean; readonly ask: RelayAsk }
  | { readonly _tag: 'Browser'; readonly thread: string; readonly byId: boolean; readonly request: GuestRequest; readonly row: StoredInvite }

/** The id one waiting request is decided by, as `notre invites pending <thread> --json` lists it. */
const waitingId = (waiting: Waiting) => (waiting._tag === 'Phone' ? waiting.device.id : waiting._tag === 'Ask' ? waiting.ask.id : waiting.request.id)

/**
 * Two requests the caller may decide show the same words (PR #82 review): nothing is decided, since the first match
 * could be someone other than the person whose screen was checked. The hint names the ids, which each name one request.
 */
const ambiguousCode = (code: string, waiting: ReadonlyArray<Waiting>) =>
  invalid(
    `${waiting.length} requests are waiting with ${code}, so it does not say which one to decide`,
    `Decide from Share or the inbox, or by id: ${waiting.map(waitingId).join(', ')} (\`notre invites approve <id>\`; \`notre invites pending ${waiting[0]?.thread ?? '<thread>'} --json\` lists who each is).`,
  )
const GuestCode = Schema.Struct({ code: Schema.String, expiresAt: Schema.Int })
const decodeGuestCode = Schema.decodeUnknownOption(GuestCode)
const ResolutionError = Schema.Struct({ _tag: Schema.Literal('ResolutionError'), kind: Schema.String })
const decodeResolution = Schema.decodeUnknownOption(ResolutionError)
const MembersFailure = Schema.Struct({ _tag: Schema.Literal('MembersFailure'), reason: Schema.String, message: Schema.String })
const decodeMembersFailure = Schema.decodeUnknownOption(MembersFailure)
const OperationDenied = Schema.Struct({ _tag: Schema.Literal('OperationDenied'), reason: Schema.String })
const decodeDenied = Schema.decodeUnknownOption(OperationDenied)
const WebFailure = Schema.Struct({ _tag: Schema.Literal('WebFailure'), message: Schema.String, hint: Schema.String })
const decodeWebFailure = Schema.decodeUnknownOption(WebFailure)
const decodeWrappedWebFailure = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.Literal('OperationFailed'), error: WebFailure }))
const WithMessage = Schema.Struct({ message: Schema.String })
const decodeMessage = Schema.decodeUnknownOption(WithMessage)
/**
 * What `relay.status` says that Share needs (D133): a relay URL and the app page a phone opens, both of which a pairing
 * link is minted from. A relay too old to say whether the page is set reads as not set, so the button never leads to a
 * refusal.
 */
const decodePairingReady = Schema.decodeUnknownOption(Schema.Struct({ relay: Schema.String, appUrlSet: Schema.Literal(true) }))
/** The relay's own refusal of a pairing, plain or wrapped: its message and hint are already worded for the sharer. */
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ error: Schema.Struct({ message: Schema.String, hint: Schema.String }) }),
    Schema.Struct({ message: Schema.String, hint: Schema.String }),
  ]),
)
const decodePairingLink = Schema.decodeUnknownOption(Schema.Struct({ link: Schema.String, expiresAt: Schema.Number }))
/**
 * M58: what `devices.asks` answers about the phones asking for a thread through the relay with no invitation: the
 * fields Share's waiting row and the decision need, nothing of the phone's key.
 */
const RelayAsks = Schema.Struct({
  asks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      thread: Schema.String,
      role: Schema.Literals(['viewer', 'commenter']),
      name: Schema.String,
      code: Schema.String,
      status: Schema.String,
      createdAt: Schema.Number,
      expiresAt: Schema.Number,
      /** M71 (D168): the phone is already this live relay device, speaking for `guest`; its approval adds the thread to it. */
      device: Schema.optionalKey(Schema.Struct({ id: Schema.String, guest: Schema.String, expiresAt: Schema.NullOr(Schema.Number) })),
    }),
  ),
})
const decodeRelayAsks = Schema.decodeUnknownOption(RelayAsks)
type RelayAsk = (typeof RelayAsks.Type.asks)[number]
const decodeAskThread = Schema.decodeUnknownOption(Schema.Struct({ thread: Schema.String, open: Schema.Boolean, link: Schema.NullOr(Schema.String) }))
const decodeAskDecided = Schema.decodeUnknownOption(Schema.Struct({ ask: Schema.NullOr(Schema.Struct({ id: Schema.String })) }))
const decodeOpened = Schema.decodeUnknownOption(
  Schema.Struct({
    opened: Schema.optionalKey(Schema.Array(Schema.Struct({ thread: Schema.String, link: Schema.String, by: Schema.optionalKey(Schema.String) }))),
  }),
)
const decodeManagers = Schema.decodeUnknownOption(Schema.Struct({ managers: Schema.Array(Schema.String) }))
/** The event id one manager's copy of a phone's request rides under; the source key (dedupe) stays shared, so one resolve closes all. */
const askEventOf = (id: string, participant: string, step: 'asked' | 'answered') => `${inviteJoinDedupeKey(id)}:${step}:${participant}`.slice(0, 200)
/** The verb a phone's request names, as the sign-in page's request reads ("asks to view"). */
const askVerbOf = (role: 'viewer' | 'commenter') => (role === 'viewer' ? 'view' : 'comment on')
/** A thread as a phone's request names it: a notification title holds 200 characters, so a long title gives way, the two words never do. */
const askThreadLabel = (thread: string, title: string | null) =>
  title === null ? `thread ${thread}` : `“${title.length > 100 ? `${title.slice(0, 99)}…` : title}”`
/** How Share and the inbox name a phone asking through the relay: no browser summary exists for it. */
const askDeviceOf = (ask: RelayAsk) => `Phone · relay · asks to ${ask.role === 'viewer' ? 'view' : 'comment'}`
/**
 * How long the phone an approved request binds lasts (D122): the guest phone's 7 days, and the one-person invitation it
 * joins as ends with it, so Share lists it exactly as long as it can reach the thread.
 */
const askGuestDays = 7
/** Who an invitation's grant names (M71, D168): the existing guest it let in, else its own guests' pattern. */
const grantedOf = (row: { readonly id: string; readonly guest: string | null }) => row.guest ?? patternOf(row.id)
const isUnknownOperation = (error: unknown) =>
  Option.match(decodeResolution(error), { onNone: () => false, onSome: value => value.kind === 'UnknownOperation' })

const messageOf = (error: unknown) => Option.match(decodeMessage(error), { onNone: () => 'unexpected answer', onSome: value => value.message })

/** The default private-CIDR and MagicDNS names a tailnet hands out: plain http is the norm there (serve-web decision 4). */
const tailnetHost = (hostname: string) => {
  if (hostname.endsWith('.ts.net')) return true
  if (hostname.startsWith('fd7a:115c:a1e0:')) return true
  return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./u.test(hostname)
}

const urlOf = (raw: string): URL | undefined => {
  try {
    return new URL(raw)
  } catch {
    return undefined
  }
}

/**
 * A URL a guest's browser could actually open from elsewhere: https anywhere, plain http on the tailnet. Loopback and
 * other plain-HTTP origins are refused: they only reach a browser on this machine, which is `web.signIn` and share-links,
 * not an invitation (invite-collab lead decision: a local-only server uses a tailnet or tunnel URL in v1).
 */
const reachableOrigin = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined
  const url = urlOf(raw)
  if (url === undefined) return undefined
  if (url.protocol === 'https:') return raw
  if (url.protocol === 'http:' && tailnetHost(url.hostname)) return raw
  return undefined
}

const base32 = 'abcdefghijklmnopqrstuvwxyz234567'

/** 16 base32 characters from 10 random bytes, the width the plan names for `inv_<id>`. */
const encodeBase32 = (bytes: Uint8Array, length: number): string => {
  let output = ''
  let buffer = 0
  let bits = 0
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0xffff
    bits += 8
    while (bits >= 5 && output.length < length) {
      bits -= 5
      output += base32[(buffer >>> bits) & 31] ?? ''
    }
    if (output.length >= length) break
  }
  return output
}

const prefixOf = (id: string) => `guest:${id}`
/** The most prefixes `web.guestSessions` and ids `participants.resolve` take per call: a longer list reads in pages. */
const sessionsPage = 500
const resolvePage = 200
const decodeThreadTitle = Schema.decodeUnknownOption(Schema.Struct({ title: Schema.String }))
const patternOf = (id: string) => `guest:${id}:*`
/** A one-person invitation is a single use, so its guest is the first numbered session. */
const guestOf = (id: string) => `guest:${id}:1`

/** D69: a guest never approves, so no role carries `approve`. */
const rightsOf = (role: InviteRole): ReadonlyArray<InviteRight> => {
  if (role === 'viewer') return ['read']
  if (role === 'commenter') return ['read', 'comment']
  return ['read', 'queue', 'steer']
}

/** The invitation id inside a guest participant or pattern (`guest:<id>:*`), or undefined for anything else. */
const inviteOfPattern = (pattern: string | undefined): string | undefined => {
  if (pattern === undefined || !pattern.startsWith('guest:')) return undefined
  return pattern.slice('guest:'.length).split(':')[0]
}

/** What `threads.share` grants when no rights are named (members' default). */
const defaultShareRights: ReadonlyArray<string> = ['read', 'queue']

/** Where an invitation stands, computed at read time: revoked outranks expiry, and a joined invitation outranks pending. */
const statusOf = (options: { readonly revokedAt: number | null; readonly expiresAt: number; readonly joined: number; readonly at: number }): InviteStatus => {
  if (options.revokedAt !== null) return 'revoked'
  if (options.expiresAt <= options.at) return 'expired'
  if (options.joined > 0) return 'joined'
  return 'pending'
}

const exposures = exposeTools({
  name: 'invites',
  entries: [
    {
      _tag: 'Tool',
      operation: invitesCreate.id,
      title: 'Invite someone into a thread',
      render: {
        _tag: 'Text',
        lines: [
          'invite {invite.id} · {invite.role} · {invite.target} (up to {invite.maxUses} use(s))',
          '{link}',
          { each: 'warnings', lines: [{ status: 'warning: {.}' }] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: invitesList.id,
      title: 'Who an invitation let join',
      // The thread stays the first positional now that it is optional (omitted: every live invitation you may see).
      cli: { positional: ['thread'] },
      render: {
        _tag: 'Table',
        rows: 'invites',
        columns: [
          { label: 'id', value: '{id}' },
          { label: 'role', value: '{role}' },
          { label: 'status', value: '{status}' },
          { label: 'joined', value: '{joined|count}' },
          { label: 'uses', value: '{uses}/{maxUses}' },
        ],
        // What is empty, where, then the one command that fills it — never a count of nothing beside the wrong next step
        // (the audit read "no invitation." and "0 invitation(s) · revoke one with …" on the same screen).
        empty: 'no invitations on [[thread {thread}]]{thread|missing:any thread}\nnext: notre invites create <thread> --role member --target person',
        // The count and the revoke hint belong to a table with rows in it: `unless:0` drops the line when there are none.
        after: ['[[{@count|unless:0} invitation(s) · revoke one with `notre invites revoke <id> --yes`]]'],
      },
    },
    {
      _tag: 'Tool',
      operation: invitesRevoke.id,
      destructive: true,
      title: 'Revoke an invitation',
      render: { _tag: 'Text', lines: ['{status|map:revoked=revoked,*=stopped new joins on} {id} · {status}'] },
    },
    {
      _tag: 'Tool',
      operation: invitesRemoveGuest.id,
      destructive: true,
      title: 'Remove one guest of an invitation',
      cli: { positional: ['id', 'guest'] },
      render: { _tag: 'Text', lines: ['removed one guest from {id} · {joined|count} still joined · the link stays live'] },
    },
    {
      _tag: 'Tool',
      operation: invitesNewLink.id,
      title: 'Make a new link for an invitation',
      cli: { positional: ['id'] },
      render: {
        _tag: 'Text',
        lines: ['{link|default:no new link: the invitation was revoked, expired or used up; create a new one with `notre invites create`}'],
      },
    },
    {
      _tag: 'Tool',
      operation: invitesReset.id,
      destructive: true,
      title: 'Reset an invitation’s link',
      render: {
        _tag: 'Text',
        lines: ['reset to invite {invite.id} · {invite.role} · {invite.target}', '{link}', { each: 'warnings', lines: [{ status: 'warning: {.}' }] }],
      },
    },
    {
      _tag: 'Tool',
      operation: invitesPending.id,
      title: 'Who waits to join a thread',
      render: {
        _tag: 'Table',
        rows: 'pending',
        columns: [
          { label: 'name', value: '{name|default:guest}' },
          { label: 'words', value: '{matchCode}' },
          { label: 'browser', value: '{device|default:—}' },
          { label: 'until', value: '{expiresAt|time}' },
        ],
        empty: 'nobody waits to join thread {thread}',
        after: ['[[{@count|unless:0} waiting · compare the words, then `notre invites approve <words>` or `notre invites deny <words>`]]'],
      },
    },
    {
      _tag: 'Tool',
      operation: invitesApprove.id,
      title: 'Let a waiting guest in',
      cli: { path: ['invites', 'approve'], positional: ['code'] },
      render: { _tag: 'Text', lines: ['let in {matchCode} on thread {thread}[[ ({invite})]]'] },
    },
    {
      _tag: 'Tool',
      operation: invitesDeny.id,
      title: 'Turn a waiting guest away',
      cli: { path: ['invites', 'deny'], positional: ['code'] },
      render: { _tag: 'Text', lines: ['turned away {matchCode} on thread {thread}[[ ({invite})]]'] },
    },
    {
      _tag: 'Tool',
      operation: invitesCode.id,
      title: 'Show an in-person code',
      render: {
        _tag: 'Text',
        lines: ['code {code} · open {joinUrl} and type it · until {expiresAt|time}', 'Send the code by a different channel than the link.'],
      },
    },
    {
      _tag: 'Tool',
      operation: invitesPhoneLink.id,
      title: 'Pair a phone for an invitation',
      render: {
        _tag: 'Text',
        lines: ['open {link} on their phone · until {expiresAt|time}', 'Then compare the code the phone shows and approve it in Share or the inbox.'],
      },
    },
    {
      _tag: 'Internal',
      operation: invitesAdmit.id,
      reason: 'invite plumbing: web-auth admits the browser an owner approved to view or comment on one thread; in-process only, never a tool',
    },
    {
      _tag: 'Internal',
      operation: invitesRelayGuest.id,
      reason: 'invite plumbing: the relay asks which guest a phone paired from a named invitation speaks for; in-process only, never a tool',
    },
    {
      _tag: 'Tool',
      operation: invitesAskLink.id,
      title: 'Let phones ask for a thread',
      cli: { positional: ['thread'] },
      render: {
        _tag: 'Text',
        lines: [
          '[[{link}]]',
          '[[{open|no:closed: phones asking for this thread are refused}]]',
          '[[{link|present:Phones that open it ask to view or comment; compare their two words, then approve in the inbox or with notre invites approve <words>.}]]',
        ],
      },
    },
    {
      _tag: 'Internal',
      operation: invitesRelayAsked.id,
      reason: 'invite plumbing: the relay raises a phone asking for a thread to whoever opened it to requests; in-process only, never a tool',
    },
    {
      _tag: 'Internal',
      operation: invitesJoinClosed.id,
      reason: 'invite plumbing: the relay closes the sharer’s row for a phone it let in or turned away itself; in-process only, never a tool',
    },
    {
      _tag: 'Internal',
      operation: invitesJoinRequested.id,
      reason: 'invite plumbing: web-auth tells the sharer a browser waits to join; in-process only, never a tool',
    },
    {
      _tag: 'Tool',
      operation: invitesAudit.id,
      title: 'What happened to a thread’s invitations',
      render: {
        _tag: 'Table',
        rows: 'events',
        columns: [
          { label: 'at', value: '{at|time}' },
          { label: 'kind', value: '{kind}' },
          { label: 'invite', value: '{invite|default:—}' },
          { label: 'who', value: '{participant|default:—}' },
          { label: 'reason', value: '{reason|default:—}' },
        ],
        empty: 'no invitation event.',
      },
    },
  ],
})

export const makeInvitesPlugin = (options: InvitesPluginOptions = {}) =>
  definePlugin({
    id: 'invites',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings: ResolvedInvitesOptions = resolveInvitesOptions(yield* Schema.decodeUnknownEffect(InvitesOptions)(options))
      const sql = yield* SqlClient.SqlClient
      const store = yield* makeInviteStore(sql)
      const random = Context.get(yield* Layer.build(SecureRandom.layerWebCrypto), SecureRandom.SecureRandom)
      const now = options.now ?? Clock.currentTimeMillis
      /** Invitations between their grant and their row: what the share guard reads for their role. */
      const minting = new Map<string, InviteRole>()

      const inviteId = Effect.map(
        Effect.map(random.randomBytes(10), bytes => encodeBase32(bytes, 16)),
        suffix => `inv_${suffix}`,
      )

      /** The access answer the members guards give the caller: `threads.access` decides on the thread's own grants. */
      const readAccess = (thread: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const output = yield* kernel.invokeEncoded('threads.access', { thread }).pipe(
            Effect.catch(error => {
              if (isUnknownOperation(error)) return Effect.fail(membersOff())
              const denied = decodeDenied(error)
              if (Option.isSome(denied)) return Effect.fail(forbiddenRead(thread))
              const members = decodeMembersFailure(error)
              if (Option.isSome(members)) {
                if (members.value.reason === 'not-found') return Effect.fail(notFoundThread(thread))
                if (members.value.reason === 'forbidden') return Effect.fail(forbiddenRead(thread))
                return Effect.fail(storage(members.value.message))
              }
              return Effect.fail(storage(messageOf(error)))
            }),
          )
          const decoded = decodeAccess(output)
          if (Option.isNone(decoded)) return yield* storage('threads.access returned an unexpected answer')

          return decoded.value
        })

      /**
       * Who may invite, and read or decide a thread's invitations: whoever may share the thread (`mayShare`, decided as
       * `threads.share` is: its creator, an org owner or admin, an explicit `manage` share, the installation owner), or
       * the installation owner while no organization exists (membership off means everyone may share, so the owner is the
       * fail-closed answer). Not the `manage` right alone: an org member holds it on every shared thread through renaming
       * and archiving, and must not read other people's match codes, let guests in or turn them away (PR #82 review).
       * A guest is always refused, whatever grant it holds.
       */
      const requireManage = (thread: string) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          if (isGuestSubject(invocation.participant.id)) return yield* forbiddenGuest()
          const access = yield* readAccess(thread)
          if (access.enforced) {
            if (access.mayShare === true) return
            return yield* forbiddenManage(thread)
          }
          const kernel = yield* Kernel
          const output = yield* kernel
            .invokeEncoded('members.me', {})
            .pipe(Effect.catch(error => (isUnknownOperation(error) ? Effect.fail(membersOff()) : Effect.fail(storage(messageOf(error))))))
          const me = decodeMe(output)
          if (Option.isNone(me)) return yield* storage('members.me returned an unexpected answer')
          if (me.value.installationOwner) return
          return yield* forbiddenOwner()
        })

      /** The address this server bound, when it is serving: the fallback for a tailnet-only installation. */
      const boundUrl = Effect.gen(function* () {
        const kernel = yield* Kernel
        const output = yield* kernel.invokeEncoded('runtime.info', {}).pipe(
          Effect.map(Option.some),
          Effect.catch(error => (isUnknownOperation(error) ? Effect.succeed(Option.none()) : Effect.fail(storage(messageOf(error))))),
        )
        if (Option.isNone(output)) return undefined
        const decoded = decodeServer(output.value)
        if (Option.isNone(decoded)) return yield* storage('runtime.info returned an unexpected answer')

        return decoded.value.server === null ? undefined : decoded.value.server.url
      })

      /** `web.publicOrigin`: a running public URL, else `web-auth.publicUrl`; undefined while web-auth is not loaded. */
      const publicOrigin = Effect.gen(function* () {
        const kernel = yield* Kernel
        const output = yield* kernel.invokeEncoded('web.publicOrigin', {}).pipe(
          Effect.map(Option.some),
          Effect.catch(error => (isUnknownOperation(error) ? Effect.succeed(Option.none()) : Effect.fail(storage(messageOf(error))))),
        )

        if (Option.isNone(output)) return undefined
        return Option.getOrUndefined(Option.map(decodeOrigin(output.value), value => value.origin ?? undefined))
      })

      /** The origin the link is built on: the input, the server's public origin, then a bound tailnet URL. */
      const originOf = (explicit: string | undefined) =>
        Effect.gen(function* () {
          const configured = explicit ?? (yield* publicOrigin)
          if (configured !== undefined) {
            const usable = reachableOrigin(configured)
            if (usable !== undefined) return usable
            return yield* noOrigin()
          }
          const bound = yield* boundUrl
          const usable = reachableOrigin(bound)
          if (usable !== undefined) return usable
          return yield* noOrigin()
        })

      const shareFailure = (error: unknown, thread: string) => {
        if (isUnknownOperation(error)) return membersOff()
        const members = decodeMembersFailure(error)
        if (Option.isSome(members)) {
          if (members.value.reason === 'not-found') return notFoundThread(thread)
          if (members.value.reason === 'forbidden') return forbiddenManage(thread)
          return storage(members.value.message)
        }
        return storage(messageOf(error))
      }

      /**
       * Grants the invitation's guest pattern; nothing else has been minted yet. With `until` (M71: an existing guest let
       * into one more thread), the grant itself ends then, so that thread's seven days hold without a sweep.
       */
      const grant = (input: {
        readonly thread: string
        readonly pattern: string
        readonly rights: ReadonlyArray<InviteRight>
        readonly until?: number | undefined
      }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* Participants.asPartOf('invites')(
            kernel.invokeEncoded('threads.share', {
              thread: input.thread,
              with: input.pattern,
              rights: input.rights,
              ...(input.until === undefined ? {} : { until: input.until }),
            }),
          ).pipe(Effect.catch(error => Effect.fail(shareFailure(error, input.thread))))
        })

      const mintFailure = (error: unknown) => {
        if (isUnknownOperation(error))
          return invalid(
            'the web-auth built-in is not loaded, so no browser link can be minted',
            'Enable it with `notre plugins enable web-auth` (on by default), then retry.',
          )
        const web = decodeWebFailure(error)
        // `web.guestSignIn` only fails with WebFailure while resolving its origin: no origin a browser can open.
        if (Option.isSome(web)) return failure('no-origin', web.value.message, web.value.hint)
        return storage(messageOf(error))
      }

      /** The browser link, exactly as web-auth builds it: capped uses, expiring, the session carrying `@guest`. */
      const mintGuest = (input: {
        readonly prefix: string
        readonly thread: string
        readonly maxUses: number
        readonly ttlSeconds: number
        readonly origin: string
        /** Each waiting browser sees the name of the person who shared the link. */
        readonly approval: boolean
        readonly shared: boolean
        readonly sharer: string | undefined
      }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const output = yield* kernel
            .invokeEncoded('web.guestSignIn', {
              prefix: input.prefix,
              ceiling: '@guest',
              maxUses: input.maxUses,
              ttlSeconds: input.ttlSeconds,
              thread: input.thread,
              origin: input.origin,
              shared: input.shared,
              ...(input.approval ? { approval: true } : {}),
              ...(input.sharer === undefined ? {} : { sharer: input.sharer }),
            })
            .pipe(Effect.catch(error => Effect.fail(mintFailure(error))))
          const decoded = decodeGuestLink(output)
          if (Option.isNone(decoded)) return yield* storage('web.guestSignIn returned an unexpected answer')

          return decoded.value
        })

      /** Removes what a half-made invitation minted, and says what could not be removed; the caller still fails. */
      const cleanup = (input: { readonly prefix: string; readonly thread: string; readonly with?: string | undefined }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const problems = yield* Effect.all(
            [
              kernel.invokeEncoded('web.guestRevoke', { prefix: input.prefix }).pipe(
                Effect.as(undefined),
                Effect.catch(error => Effect.succeed(`web.guestRevoke: ${messageOf(error)}`)),
              ),
              kernel.invokeEncoded('threads.unshare', { thread: input.thread, with: input.with ?? `${input.prefix}:*` }).pipe(
                Effect.as(undefined),
                Effect.catch(error => Effect.succeed(`threads.unshare: ${messageOf(error)}`)),
              ),
            ],
            { concurrency: 2 },
          )

          return problems.filter((problem): problem is string => problem !== undefined)
        })

      /** A failure after the grant exists: remove it and the link, then fail with the original reason (or the cleanup). */
      const cleanupThenFail = (input: {
        readonly prefix: string
        readonly thread: string
        readonly cause: InviteFailure
        readonly with?: string | undefined
      }) =>
        Effect.gen(function* () {
          const problems = yield* cleanup({ prefix: input.prefix, thread: input.thread, with: input.with })
          if (problems.length === 0) return yield* input.cause
          return yield* storage(`${input.cause.message}; the cleanup did not finish: ${problems.join('; ')}`)
        })

      /**
       * The browsers that joined each of these invitations, in one `web.guestSessions` call (PR #82 review: one call per
       * row made a list of 500 invitations 500 kernel calls). A session's participant id `guest:<inv>:<n>` names its row.
       */
      const guestSessionsOf = (ids: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const byId = new Map<string, Array<GuestSession>>()
          const uses = new Map<string, number>()
          const unique = [...new Set(ids)]
          const kernel = yield* Kernel
          for (let start = 0; start < unique.length; start += sessionsPage) {
            const output = yield* kernel.invokeEncoded('web.guestSessions', { prefixes: unique.slice(start, start + sessionsPage).map(prefixOf) }).pipe(
              Effect.map(Option.some),
              Effect.catch(error => (isUnknownOperation(error) ? Effect.succeed(Option.none()) : Effect.fail(storage(messageOf(error))))),
            )
            if (Option.isNone(output)) break
            const decoded = decodeGuestSessions(output.value)
            if (Option.isNone(decoded)) return yield* storage('web.guestSessions returned an unexpected answer')
            for (const spent of decoded.value.uses ?? []) uses.set(spent.prefix, spent.uses)
            for (const session of decoded.value.sessions) {
              const id = inviteOfPattern(session.participant.id)
              if (id !== undefined) byId.set(id, [...(byId.get(id) ?? []), session])
            }
          }

          return { byId, uses }
        })

      const guestSessions = (id: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const output = yield* kernel.invokeEncoded('web.guestSessions', { prefix: prefixOf(id) }).pipe(
            Effect.map(Option.some),
            Effect.catch(error => (isUnknownOperation(error) ? Effect.succeed(Option.none()) : Effect.fail(storage(messageOf(error))))),
          )
          if (Option.isNone(output)) return { sessions: [], uses: 0 }
          const decoded = decodeGuestSessions(output.value)
          if (Option.isNone(decoded)) return yield* storage('web.guestSessions returned an unexpected answer')

          return { sessions: decoded.value.sessions, uses: decoded.value.uses?.[0]?.uses ?? decoded.value.sessions.length }
        })

      /**
       * One holder per guest id (D122, PR #82 review): a named person's invitation is one guest, `guest:<inv>:1`, which one
       * browser or one relay phone holds, never both. The decisions that would add a second holder (approving a browser
       * or a phone, minting an in-person code, pairing a phone) read who holds it first and refuse; deny never does.
       */
      const phoneOn = (id: string) => Effect.map(relayDevices([id]), devices => devices.find(device => device.invite === id && device.revokedAt === null))
      /** A browser holds it once signed in, and from the sharer's approval on: the page claims its session at its next poll. */
      const browserOn = (id: string) =>
        Effect.gen(function* () {
          const hold = yield* store.browserHold(id)

          if (hold.browserApprovedAt !== null) return true
          return (yield* guestSessions(id)).sessions.some(session => session.removedAt === undefined || session.removedAt === null)
        })
      /** Minutes an in-person code minted for this invitation still signs a browser in with no approval (D68); 0 once none does. */
      const codeMinutesLeft = (id: string, at: number) =>
        Effect.map(store.browserHold(id), hold => (hold.codeExpiresAt === null || hold.codeExpiresAt <= at ? 0 : Math.ceil((hold.codeExpiresAt - at) / 60_000)))
      const heldByPhone = (row: StoredInvite, device: RelayDevice, what: string, first = '') =>
        invalid(
          `${row.name ?? 'the person'} joins invitation ${row.id} from a phone (${device.name}), and one invitation is one guest, so ${what}`,
          `${first}To move them to a browser, revoke this invitation (\`notre invites revoke ${row.id} --yes\`) and invite them again.`,
        )
      const heldByBrowser = (row: StoredInvite, sas: string) =>
        invalid(
          `${row.name ?? 'the person'} already joined invitation ${row.id} from a browser, and one invitation is one guest, so this phone is not let in`,
          `Deny the phone (\`notre invites deny ${sas}\`); to move them to a phone, revoke this invitation and invite them again.`,
        )
      const codeOutstanding = (row: StoredInvite, minutes: number, what: string) =>
        invalid(
          `an in-person code for invitation ${row.id} still signs a browser in for ${minutes} min, so ${what}`,
          `Wait until it expires, or reset the invitation (\`notre invites reset ${row.id} --yes\`) and pair the phone with the new one.`,
        )

      /** Names for these participants, a page of 200 per `participants.resolve` call (its cap), so a whole list is one call or a few. */
      const namesOf = (ids: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const unique = [...new Set(ids)]
          const names = new Map<string, string>()
          const kernel = yield* Kernel
          for (let start = 0; start < unique.length; start += resolvePage) {
            const output = yield* kernel.invokeEncoded('participants.resolve', { ids: unique.slice(start, start + resolvePage) }).pipe(
              Effect.map(Option.some),
              Effect.catch(error => (isUnknownOperation(error) ? Effect.succeed(Option.none()) : Effect.fail(storage(messageOf(error))))),
            )
            if (Option.isNone(output)) return names
            const decoded = decodeProfiles(output.value)
            if (Option.isNone(decoded)) return yield* storage('participants.resolve returned an unexpected answer')
            for (const profile of decoded.value.profiles) names.set(profile.participant, profile.name)
          }

          return names
        })

      /**
       * The relay devices paired from these invitations (D122); none while the relay is not loaded, so an installation
       * without it lists and revokes exactly as before.
       */
      const relayDevices = (ids: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          if (ids.length === 0) return []
          const kernel = yield* Kernel
          const output = yield* kernel.invokeEncoded('devices.invited', { invites: ids }).pipe(
            Effect.map(Option.some),
            Effect.catch(error => (isUnknownOperation(error) ? Effect.succeed(Option.none()) : Effect.fail(storage(messageOf(error))))),
          )
          if (Option.isNone(output)) return []
          const decoded = decodeRelayDevices(output.value)
          if (Option.isNone(decoded)) return yield* storage('devices.invited returned an unexpected answer')

          return decoded.value.devices
        })

      /** M58: the phones asking through the relay, waiting on these threads (or the one by `id`); none while the relay is not loaded. */
      const relayAsks = (input: { readonly threads?: ReadonlyArray<string>; readonly id?: string }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const output = yield* kernel.invokeEncoded('devices.asks', input).pipe(
            Effect.map(Option.some),
            Effect.catch(error => (isUnknownOperation(error) ? Effect.succeed(Option.none()) : Effect.fail(storage(messageOf(error))))),
          )
          if (Option.isNone(output)) return []
          const decoded = decodeRelayAsks(output.value)
          if (Option.isNone(decoded)) return yield* storage('devices.asks returned an unexpected answer')

          return decoded.value.asks
        })

      /** A relay device the sharer let in counts as its guest having joined, like a browser session on the link. */
      const relaySessionOf = (device: RelayDevice): GuestSession | undefined =>
        device.revokedAt !== null || device.confirmedAt === null || device.guest === undefined || device.guest === null
          ? undefined
          : { participant: { id: device.guest }, createdAt: device.confirmedAt, removedAt: null, device: relayLabel(device) }

      /** A relay device still waiting for the sharer to compare its match code. */
      const waitingOnRelay = (device: RelayDevice) => device.revokedAt === null && device.confirmedAt === null && device.sas !== null

      /**
       * Revokes every live relay device bound to this invitation, and drops the pairing
       * links minted for it that no phone opened yet, so a link handed out earlier cannot pair a phone afterwards. How
       * many devices it revoked; none while the relay is not loaded.
       */
      const revokeRelayDevices = (input: { readonly invite: string }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const output = yield* kernel.invokeEncoded('devices.revokeInvited', input).pipe(
            Effect.map(Option.some),
            Effect.catch(error =>
              isUnknownOperation(error)
                ? Effect.succeed(Option.none())
                : Effect.fail(storage(`the relay devices bound to invitation ${input.invite} were not revoked: ${messageOf(error)}`)),
            ),
          )
          if (Option.isNone(output)) return 0
          const decoded = decodeRelayDevices(output.value)
          if (Option.isNone(decoded)) return yield* storage('devices.revokeInvited returned an unexpected answer')
          // A phone still waiting had an inbox row for the sharer (M53); the revoked invitation leaves nothing to decide.
          const at = yield* now
          yield* Effect.forEach(decoded.value.devices, device => closeJoin(device.id, at), { discard: true })

          return decoded.value.devices.length
        })

      const viewOf = (row: StoredInvite, sessions: ReadonlyArray<GuestSession>, names: ReadonlyMap<string, string>, spent: number | undefined) =>
        Effect.gen(function* () {
          const at = yield* now

          const joined = sessions
            .filter(session => session.removedAt === undefined || session.removedAt === null)
            .map(session => ({
              participant: session.participant.id,
              name: names.get(session.participant.id) ?? null,
              at: session.createdAt,
              device: session.device ?? null,
            }))
            .sort((left, right) => right.at - left.at)
          return {
            id: row.id,
            thread: row.thread,
            role: row.role,
            target: row.target,
            ...(row.immediate ? { immediate: true } : {}),
            ...(row.stopped ? { stopped: true } : {}),
            name: row.name,
            rights: [...row.rights],
            createdBy: row.created_by,
            createdAt: row.created_at,
            expiresAt: row.expires_at,
            maxUses: row.max_uses,
            uses: Math.max(sessions.length, spent ?? 0),
            revokedAt: row.revoked_at,
            status: statusOf({ revokedAt: row.revoked_at, expiresAt: row.expires_at, joined: joined.length, at }),
            joined,
            ...(row.guest === null ? {} : { grantee: row.guest }),
          } satisfies Invite
        })

      /** One invitation with who joined it: the sessions web-auth minted for its prefix, named by their profiles. */
      const describe = (row: StoredInvite) =>
        Effect.gen(function* () {
          const browsers = yield* guestSessions(row.id)
          const phones = (yield* relayDevices([row.id])).flatMap(device => relaySessionOf(device) ?? [])
          const sessions = [...browsers.sessions, ...phones]
          const names = yield* namesOf(sessions.map(session => session.participant.id))
          return yield* viewOf(row, sessions, names, browsers.uses)
        })

      /**
       * A refusal is the answer; the audit row is best effort. An audit write that fails must never turn a refusal into
       * something else, and the caller sees the refusal, not the bookkeeping.
       */
      const refuse = (input: { readonly thread: string; readonly participant: string; readonly at: number; readonly cause: InviteFailure }) =>
        Effect.gen(function* () {
          if (input.cause.reason === 'forbidden' || input.cause.reason === 'no-origin')
            yield* store
              .event(
                { invite: null, thread: input.thread, kind: 'refused', participant: input.participant, reason: input.cause.reason, at: input.at },
                settings.auditEvents,
              )
              .pipe(Effect.catch(error => Effect.logWarning(`invites: the refused attempt was not recorded: ${error.message}`)))
          return yield* input.cause
        })

      const create = (input: typeof invitesCreate.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const at = yield* now
          if (input.target === 'anyone' && input.name !== undefined)
            return yield* invalid(
              'a link for anyone has no single person to name',
              'Create it without --name, or invite one person with --target person --name Bea.',
            )
          const role = input.role ?? 'commenter'
          // D69: approval stays with the thread's members; a guest never approves, whatever its role.
          if (input.approve === true)
            return yield* invalid('a guest never approves or rejects runs', 'Drop --approve: approving stays with the members of the thread.')
          const immediate = input.immediate === true
          if (immediate && (input.target !== 'anyone' || role !== 'member'))
            return yield* invalid('immediate access is for shared prompt links only', 'Drop --immediate or use --target anyone --role member.')
          // Stays a person's: an immediate prompt link lets strangers in on the person’s word, so the owner’s agent never takes it.
          const immediateStep: PersonGateStep = {
            operation: invitesCreate.id,
            step: 'choose Right away in Share',
            undo: 'revoke the link',
            stays: 'another-person',
          }
          if (immediate && !(yield* PersonGate.allows(immediateStep)))
            return yield* failure('forbidden', yield* PersonGate.refusal(immediateStep), 'Ask the person sharing the thread to choose Right away in Share.')
          const refuseWith = (cause: InviteFailure) => refuse({ thread: input.thread, participant: invocation.participant.id, at, cause })
          yield* requireManage(input.thread).pipe(Effect.catch(error => refuseWith(error)))
          const origin = yield* originOf(input.origin).pipe(Effect.catch(error => refuseWith(error)))
          const id = yield* inviteId
          const prefix = prefixOf(id)
          const rights = rightsOf(role)
          const ttlSeconds = input.ttlSeconds ?? settings.ttlSeconds
          const maxUses = input.target === 'person' ? 1 : Math.min(input.maxUses ?? settings.maxUses, settings.maxUses)
          const thread = input.thread
          const person = input.target === 'person'
          const approval = person || (role === 'member' && !immediate)
          const sharer = approval ? yield* sharerName(invocation.participant.id) : undefined
          // The share guard reads the role before the row exists: the grant comes first, so a failed grant mints nothing.
          minting.set(id, role)
          yield* grant({ thread, pattern: patternOf(id), rights }).pipe(Effect.ensuring(Effect.sync(() => minting.delete(id))))
          const minted = yield* mintGuest({ prefix, thread, maxUses, ttlSeconds, origin, approval, shared: !person, sharer }).pipe(
            Effect.catch(error => cleanupThenFail({ prefix, thread, cause: error })),
          )
          const warnings: Array<string> = [...minted.warnings]
          if (immediate) warnings.push('Anyone with this link can make the agent work on your machine and accounts.')
          if (input.target === 'person' && input.name !== undefined) {
            const named = yield* Effect.gen(function* () {
              const kernel = yield* Kernel
              return yield* kernel.invokeEncoded('participants.setFor', { participant: guestOf(id), name: input.name }).pipe(
                Effect.as(true),
                Effect.catch(error => (isUnknownOperation(error) ? Effect.succeed(false) : Effect.fail(storage(messageOf(error))))),
              )
            }).pipe(Effect.catch(error => cleanupThenFail({ prefix, thread, cause: error })))
            if (!named)
              warnings.push('the invited person will show as a guest: the participants plugin is not loaded. `notre plugins enable participants` names them.')
          }
          const row = {
            id,
            thread,
            role,
            target: input.target,
            immediate,
            name: input.target === 'person' ? (input.name ?? null) : null,
            rights,
            createdBy: invocation.participant.id,
            createdAt: at,
            expiresAt: minted.expiresAt,
            maxUses,
            origin: new URL(minted.link).origin,
          }
          yield* store
            .create(row, { invite: id, thread, kind: 'created', participant: invocation.participant.id, reason: null, at }, settings.auditEvents)
            .pipe(Effect.catch(error => cleanupThenFail({ prefix, thread, cause: error })))

          return {
            invite: {
              id,
              thread,
              role: row.role,
              target: row.target,
              ...(immediate ? { immediate: true } : {}),
              name: row.name,
              rights: [...rights],
              createdBy: row.createdBy,
              createdAt: at,
              expiresAt: row.expiresAt,
              maxUses,
              uses: 0,
              revokedAt: null,
              status: 'pending' as const,
              joined: [],
            } satisfies Invite,
            link: minted.link,
            warnings,
          }
        })

      /**
       * D92: the installation owner approved a sign-in page's request to view or comment on one thread. The browser
       * already waits, so nothing is minted: the grant and the named Share row of a one-person invitation, whose one guest
       * (`guest:<id>:1`) the approved request signs in as. Remove or Revoke in Share then ends that session as for any guest.
       */
      const admit = (input: typeof invitesAdmit.input.Type) => admitAs(input)

      /**
       * `admit`, or with `existing` (M71, D168) for a phone already let in to another thread as that invitation guest: the
       * new invitation grants this thread to that guest itself, ending at its `expiresAt` (never past the phone's own end,
       * D169), and keeps the name the guest already has. Revoking it unshares that guest from this thread alone.
       */
      const admitAs = (input: typeof invitesAdmit.input.Type, existing?: { readonly guest: string }) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const at = yield* now
          const refuseWith = (cause: InviteFailure) => refuse({ thread: input.thread, participant: invocation.participant.id, at, cause })
          yield* requireManage(input.thread).pipe(Effect.catch(error => refuseWith(error)))
          const id = yield* inviteId
          const prefix = prefixOf(id)
          const thread = input.thread
          const rights = rightsOf(input.role)
          const name = input.name?.trim() === '' ? undefined : input.name?.trim()
          const granted = existing?.guest ?? patternOf(id)
          minting.set(id, input.role)
          yield* grant({ thread, pattern: granted, rights, until: existing === undefined ? undefined : input.expiresAt }).pipe(
            Effect.ensuring(Effect.sync(() => minting.delete(id))),
          )
          if (name !== undefined && existing === undefined)
            yield* Effect.gen(function* () {
              const kernel = yield* Kernel
              // Best effort like create: without participants the person shows as a guest, which is no reason to refuse.
              yield* kernel
                .invokeEncoded('participants.setFor', { participant: guestOf(id), name })
                .pipe(Effect.catch(error => (isUnknownOperation(error) ? Effect.void : Effect.fail(storage(messageOf(error))))))
            }).pipe(Effect.catch(error => cleanupThenFail({ prefix, thread, cause: error })))
          yield* store
            .create(
              {
                id,
                thread,
                role: input.role,
                target: 'person',
                name: name ?? null,
                rights,
                createdBy: invocation.participant.id,
                createdAt: at,
                expiresAt: input.expiresAt,
                maxUses: 1,
                origin: null,
                guest: existing?.guest,
              },
              { invite: id, thread, kind: 'created', participant: invocation.participant.id, reason: null, at },
              settings.auditEvents,
            )
            .pipe(Effect.catch(error => cleanupThenFail({ prefix, thread, cause: error, with: granted })))

          return { invite: id, participant: existing?.guest ?? guestOf(id), thread }
        })

      /**
       * Without a thread: the installation owner reads every live invitation, anyone else the ones they made (each made
       * it holding manage on its thread). A guest is refused, as on one thread.
       */
      const liveRows = Effect.gen(function* () {
        const invocation = yield* CurrentInvocation
        if (isGuestSubject(invocation.participant.id)) return yield* forbiddenGuest()
        const kernel = yield* Kernel
        const output = yield* kernel
          .invokeEncoded('members.me', {})
          .pipe(Effect.catch(error => (isUnknownOperation(error) ? Effect.fail(membersOff()) : Effect.fail(storage(messageOf(error))))))
        const me = decodeMe(output)
        if (Option.isNone(me)) return yield* storage('members.me returned an unexpected answer')
        return yield* store.listLive(me.value.installationOwner ? {} : { createdBy: invocation.participant.id })
      })

      const list = (input: typeof invitesList.input.Type) =>
        Effect.gen(function* () {
          const thread = input.thread
          if (thread !== undefined) yield* requireManage(thread)
          const rows = thread === undefined ? yield* liveRows : yield* store.listByThread(thread)
          // One read for every row's relay phones (D122), joined beside the browsers on each link.
          // The browsers and their names likewise: a few kernel calls for the whole list, never some per row (PR #82 review).
          const phones = yield* relayDevices(rows.filter(row => row.target === 'person').map(row => row.id))
          const browsers = yield* guestSessionsOf(rows.map(row => row.id))
          const sessionsOf = (row: StoredInvite) => [
            ...(browsers.byId.get(row.id) ?? []),
            ...phones.filter(device => device.invite === row.id).flatMap(device => relaySessionOf(device) ?? []),
          ]
          const names = yield* namesOf(rows.flatMap(row => sessionsOf(row).map(session => session.participant.id)))
          const invites = yield* Effect.forEach(rows, row => viewOf(row, sessionsOf(row), names, browsers.uses.get(prefixOf(row.id))))

          const result = { thread: thread ?? null, invites, maxUses: settings.maxUses, ttlSeconds: settings.ttlSeconds }
          // Publish is share-links' tab: named only while that plugin is loaded, so the sheet never offers a tab it cannot fill.
          const withPublish = (yield* publishHere) ? { ...result, publish: true } : result
          if (!(yield* phonesHere)) return withPublish
          const askLink = thread === undefined ? undefined : yield* openAskLink(thread)

          return { ...withPublish, phones: true, ...(askLink === undefined ? {} : { askLink }) }
        })

      /**
       * M63: the link phones ask on while this thread is open to requests, for Share's open state after a reload. Only
       * while whoever opened it still manages the thread: past that every phone reads the link closed (`relayAsked`), so
       * Share reads it closed too, and its Open takes the link over.
       */
      const openAskLink = (thread: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const output = yield* kernel.invokeEncoded('devices.asks', { threads: [thread] })
          const open = Option.getOrUndefined(Option.flatMap(decodeOpened(output), found => Option.fromNullishOr(found.opened?.[0])))
          if (open === undefined) return undefined
          if (open.by !== undefined) yield* openerManages(thread, open.by, `invite-ask-link:${thread}`)

          return open.link
        }).pipe(
          // A relay that cannot say, or an opener who no longer manages, leaves the row closed; Open answers with the link.
          Effect.orElseSucceed(() => undefined),
        )

      /** Whether whoever opened a thread to phone requests still manages it, checked as they would be calling. */
      const openerManages = (thread: string, openedBy: string, correlationId: string) =>
        requireManage(thread).pipe(
          withInvocation({ participant: { id: openedBy, kind: 'human' }, scope: { thread }, correlationId: correlationId.slice(0, 200) }),
          Effect.provideService(CallerGrant, undefined),
        )

      /**
       * D133: whether Invite a phone can work here, read in-process so the sheet needs no admin call: the relay is loaded
       * with relay.url and relay.appUrl both set. Anything else (not loaded, either one unset, an error) leaves Share as it
       * was, rather than offering a button whose press could only be refused.
       */
      const publishHere = Effect.flatMap(Kernel, kernel => isLoaded(kernel, shareLinksList.id))

      const phonesHere = Effect.gen(function* () {
        const kernel = yield* Kernel
        const output = yield* kernel.invokeEncoded('relay.status', {}).pipe(Effect.option)

        return Option.isSome(output) && Option.isSome(decodePairingReady(output.value))
      })

      /**
       * D133: Share's Invite a phone. The relay's `devices.pair { invite, confirm: true }` checks the invitation through
       * `invites.relayGuest` (manage, one person, live, nobody joined) and one phone per invitation; checking manage here
       * first keeps a stranger's answer the same as for any other invitation op.
       */
      const phoneLink = (input: typeof invitesPhoneLink.input.Type) =>
        Effect.gen(function* () {
          const row = yield* store.byId(input.id)
          if (row === null) return yield* notFoundInvite(input.id)
          yield* requireManage(row.thread)
          const kernel = yield* Kernel
          const output = yield* Participants.asPartOf('invites')(kernel.invokeEncoded('devices.pair', { invite: row.id, confirm: true })).pipe(
            Effect.catch(error => {
              if (isUnknownOperation(error))
                return Effect.fail(
                  invalid(
                    'phones pair through the relay, which is not loaded here',
                    'Enable it with `notre plugins enable relay` and set relay.url and relay.appUrl, or share the link or a code instead.',
                  ),
                )
              const refusal = decodeRefusal(error)
              if (Option.isNone(refusal)) return Effect.fail(storage(messageOf(error)))
              const reason = 'error' in refusal.value ? refusal.value.error : refusal.value
              return Effect.fail(invalid(reason.message, reason.hint))
            }),
          )
          const pairing = decodePairingLink(output)
          if (Option.isNone(pairing)) return yield* storage('devices.pair returned an unexpected answer')

          return { id: row.id, link: pairing.value.link, expiresAt: pairing.value.expiresAt }
        })

      const unshareFailure = (error: unknown, row: StoredInvite) => {
        if (isUnknownOperation(error)) return membersOff()
        return failure(
          'storage',
          `invitation ${row.id} was not revoked: its guest grant could not be removed (${messageOf(error)})`,
          `Retry; nothing else changed. If it keeps failing, remove the grant with \`notre threads unshare ${row.thread} --with ${grantedOf(row)}\`.`,
        )
      }

      const guestRevokeFailure = (error: unknown, row: StoredInvite) => {
        if (isUnknownOperation(error))
          return failure(
            'storage',
            `the guest grant of invitation ${row.id} is removed, but its browser sessions could not be ended because web-auth is not loaded`,
            `Enable it with \`notre plugins enable web-auth\`, then retry \`notre invites revoke ${row.id} --yes\` to end the sessions.`,
          )
        return failure(
          'storage',
          `the guest grant of invitation ${row.id} is removed, but its browser sessions could not be ended (${messageOf(error)})`,
          `Retry \`notre invites revoke ${row.id} --yes\`; the grant is already gone, so retrying only ends the sessions.`,
        )
      }

      const revoke = (input: typeof invitesRevoke.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const row = yield* store.byId(input.id)
          if (row === null) return yield* notFoundInvite(input.id)
          yield* requireManage(row.thread)
          if (row.revoked_at !== null) return yield* describe(row)
          const prefix = prefixOf(row.id)
          const kernel = yield* Kernel
          if (input.stopOnly === true) {
            if (row.target !== 'anyone') return yield* invalid('only shared links can stop new joins', 'Revoke the personal invitation instead.')
            yield* kernel.invokeEncoded('web.guestRevoke', { prefix, stopOnly: true }).pipe(Effect.catch(error => Effect.fail(guestRevokeFailure(error, row))))
            yield* store.stop(row.id)
            return yield* describe({ ...row, stopped: true })
          }
          // 1. Access first: once the grant is gone, a guest loses the thread even if ending its sessions fails.
          yield* kernel
            .invokeEncoded('threads.unshare', { thread: row.thread, with: grantedOf(row) })
            .pipe(Effect.catch(error => Effect.fail(unshareFailure(error, row))))
          // 2. Then the browser sessions and the unused links.
          yield* kernel.invokeEncoded('web.guestRevoke', { prefix }).pipe(Effect.catch(error => Effect.fail(guestRevokeFailure(error, row))))
          // 2b. And the phones paired through the relay from it (D122): their sessions close on the revocation.
          yield* revokeRelayDevices({ invite: row.id })
          // 3. Only then the row and the event.
          const at = yield* now
          yield* store.revoke({ id: row.id, at })
          yield* store.event(
            { invite: row.id, thread: row.thread, kind: 'revoked', participant: invocation.participant.id, reason: null, at },
            settings.auditEvents,
          )
          const revoked = yield* store.byId(row.id)
          if (revoked === null) return yield* storage(`invitation ${row.id} vanished while it was being revoked`)
          return yield* describe(revoked)
        })

      /**
       * D86: one guest of an invitation leaves, the link and its grant stay for the others. web-auth ends that guest's
       * session (the next call is refused, an open view ends at the credential recheck) and remembers its browser on the
       * link (D87). The guest must sit on this invitation's own boundary, never another one's.
       */
      const removeGuest = (input: typeof invitesRemoveGuest.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const row = yield* store.byId(input.id)
          if (row === null) return yield* notFoundInvite(input.id)
          yield* requireManage(row.thread)
          const noGuest = failure(
            'not-found',
            `${input.guest} did not join invitation ${row.id}`,
            `List who joined with \`notre invites list ${row.thread}\` and remove one of the guests it names.`,
          )
          if (!input.guest.startsWith(`${prefixOf(row.id)}:`)) return yield* noGuest
          // A named person's invitation is that one guest: removing it alone would leave a live invitation nobody holds (D29).
          // Whether they joined from a browser or a relay phone (D122) is the same answer, so revoke cuts both together; only
          // a person's invitation binds a phone, so nothing below has one to remove.
          if (row.target === 'person')
            return yield* invalid(
              `${row.id} is an invitation for one person, so its guest is the whole invitation`,
              `Revoke it with \`notre invites revoke ${row.id} --yes\`.`,
            )
          const kernel = yield* Kernel
          const output = yield* kernel.invokeEncoded('web.guestRemove', { prefix: prefixOf(row.id), participant: input.guest }).pipe(
            Effect.catch(error => {
              if (isUnknownOperation(error))
                return Effect.fail(
                  failure(
                    'storage',
                    `the guest ${input.guest} could not be removed because web-auth is not loaded`,
                    `Enable it with \`notre plugins enable web-auth\`, then retry \`notre invites removeGuest ${row.id} ${input.guest} --yes\`.`,
                  ),
                )
              // web-auth's refusal reaches here wrapped in the kernel's OperationFailed: no such guest, or its storage.
              const web = Option.map(decodeWrappedWebFailure(error), wrapped => wrapped.error.message)
              if (Option.isSome(web)) return Effect.fail(web.value.startsWith('no guest ') ? noGuest : storage(web.value))
              return Effect.fail(storage(messageOf(error)))
            }),
          )
          const removed = decodeRemoved(output)
          if (Option.isNone(removed)) return yield* storage('web.guestRemove returned an unexpected answer')
          if (removed.value.sessions > 0)
            yield* store.event(
              { invite: row.id, thread: row.thread, kind: 'removed', participant: invocation.participant.id, reason: input.guest, at: yield* now },
              settings.auditEvents,
            )

          return yield* describe(row)
        })

      /**
       * Share's New link (IF9, line ^tr4pxn8c): the invitation's live link takes a new code in web-auth, so the old one stops
       * working while its guests, its spent sign-ins and its expiry stay. Nothing keeps a link, so reading never mints one.
       */
      const newLink = (input: typeof invitesNewLink.input.Type) =>
        Effect.gen(function* () {
          const row = yield* store.byId(input.id)
          if (row === null) return yield* notFoundInvite(input.id)
          yield* requireManage(row.thread)
          const at = yield* now
          if (row.stopped || row.revoked_at !== null || row.expires_at <= at) return { id: row.id, link: null }
          // A used-up link signs nobody in: one person's after its one use, a link for anyone after its cap.
          if ((yield* guestSessions(row.id)).uses >= row.max_uses) return { id: row.id, link: null }
          // On the server's public origin while it has one (a tunnel started since), else the one the link was made on.
          const origin = reachableOrigin(yield* publicOrigin.pipe(Effect.orElseSucceed(() => undefined))) ?? (yield* store.originOf(row.id)) ?? undefined
          const kernel = yield* Kernel
          const output = yield* kernel
            .invokeEncoded('web.guestRelink', { prefix: prefixOf(row.id), ...(origin === undefined ? {} : { origin }) })
            .pipe(Effect.catch(error => Effect.fail(mintFailure(error))))
          const decoded = decodeRelink(output)
          if (Option.isNone(decoded)) return yield* storage('web.guestRelink returned an unexpected answer')

          return { id: row.id, link: decoded.value.link }
        })

      /**
       * D43's Reset link: revoke the invitation (grant, then sessions and code: fail closed, as `invites.revoke`) and
       * create one like it, on the origin its kept link used. A new id, so no guest of the old link is ever numbered again.
       */
      const reset = (input: typeof invitesReset.input.Type) =>
        Effect.gen(function* () {
          const row = yield* store.byId(input.id)
          if (row === null) return yield* notFoundInvite(input.id)
          yield* requireManage(row.thread)
          const immediateStep: PersonGateStep = {
            operation: invitesReset.id,
            step: 'reset this link in Share',
            undo: 'revoke the new link',
            stays: 'another-person',
          }
          if (row.immediate && !(yield* PersonGate.allows(immediateStep)))
            return yield* failure('forbidden', yield* PersonGate.refusal(immediateStep), 'Ask the person sharing the thread to reset this link in Share.')
          const keptOrigin = (yield* store.originOf(row.id)) ?? undefined
          yield* revoke({ id: row.id, confirm: true })
          // Each optional field only when the old invitation had it: a new invitation like the old one.
          const base: typeof invitesCreate.input.Type = { thread: row.thread, role: row.role, target: row.target }
          const named = row.name === null ? base : { ...base, name: row.name }
          const next =
            row.target === 'anyone'
              ? {
                  ...named,
                  maxUses: row.max_uses,
                  immediate: row.immediate,
                  ttlSeconds: Math.max(300, Math.min(604_800, Math.round((row.expires_at - row.created_at) / 1000))),
                }
              : named
          return yield* create(keptOrigin === undefined ? next : { ...next, origin: keptOrigin })
        })

      /** The name a waiting browser shows for the person who shared the link; none when no profile names them. */
      const sharerName = (participant: string) =>
        Effect.map(namesOf([participant]).pipe(Effect.orElseSucceed(() => new Map<string, string>())), names => names.get(participant))

      /** The browsers waiting on these invitations' named links (web-auth's rows); none while web-auth is not loaded. */
      const guestRequests = (prefixes: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          if (prefixes.length === 0) return []
          const kernel = yield* Kernel
          const output = yield* kernel.invokeEncoded('web.guestRequests', { prefixes }).pipe(
            Effect.map(Option.some),
            Effect.catch(error => (isUnknownOperation(error) ? Effect.succeed(Option.none()) : Effect.fail(storage(messageOf(error))))),
          )
          if (Option.isNone(output)) return []
          const decoded = decodeGuestRequests(output.value)
          if (Option.isNone(decoded)) return yield* storage('web.guestRequests returned an unexpected answer')

          return decoded.value.requests
        })

      const joinRequestOf = (request: GuestRequest, row: StoredInvite): JoinRequest => ({
        id: request.id,
        invite: row.id,
        name: row.name,
        matchCode: request.matchCode,
        device: request.device,
        createdAt: request.createdAt,
        expiresAt: request.expiresAt,
      })

      const live = (row: StoredInvite, at: number) => row.revoked_at === null && row.expires_at > at

      const pending = (input: typeof invitesPending.input.Type) =>
        Effect.gen(function* () {
          yield* requireManage(input.thread)
          const at = yield* now
          const rows = (yield* store.listByThread(input.thread)).filter(
            row => !row.stopped && live(row, at) && (row.target === 'person' || (row.role === 'member' && !row.immediate)),
          )
          const byPrefix = new Map(rows.map(row => [prefixOf(row.id), row] as const))
          const requests = yield* guestRequests([...byPrefix.keys()])
          const waiting = requests.flatMap(request => {
            const row = byPrefix.get(request.prefix)
            return row === undefined ? [] : [joinRequestOf(request, row)]
          })
          // D122: a phone paired through the relay from one of these invitations waits here too, with the relay's match code.
          const byId = new Map(rows.map(row => [row.id, row] as const))
          const phones = (yield* relayDevices([...byId.keys()])).filter(waitingOnRelay).flatMap(device => {
            const row = device.invite === undefined || device.invite === null ? undefined : byId.get(device.invite)
            if (row === undefined || device.sas === null) return []
            const request: JoinRequest = {
              id: device.id,
              invite: row.id,
              name: row.name,
              matchCode: device.sas,
              device: relayLabel(device),
              createdAt: device.createdAt,
              expiresAt: row.expires_at,
            }
            return [request]
          })

          // M58: a phone asking for this thread from its relay link, with no invitation yet: it gets one when approved.
          const asks = (yield* relayAsks({ threads: [input.thread] })).map((ask): JoinRequest => ({
            id: ask.id,
            invite: '',
            name: ask.name,
            matchCode: ask.code,
            device: askDeviceOf(ask),
            createdAt: ask.createdAt,
            expiresAt: ask.expiresAt,
          }))

          return { thread: input.thread, pending: [...waiting, ...phones, ...asks] }
        })

      /** In-process, as the kind's registered producer: the center accepts `invites.join-request` from nobody else. */
      const asProducer = <A, E, R>(effect: Effect.Effect<A, E, R>, id: string) =>
        effect.pipe(
          withInvocation({ participant: invitesProducer, scope: {}, correlationId: inviteJoinDedupeKey(id) }),
          Effect.provideService(CallerGrant, undefined),
        )

      /** Closes the sharer's notification once the browser is decided, wherever it was decided. */
      const closeJoin = (id: string, at: number, sourceRevision?: number) =>
        asProducer(
          NotificationKinds.resolve({
            kind: inviteJoinRequestKind,
            dedupeKey: inviteJoinDedupeKey(id),
            resolution: 'resolved',
            resolvedAt: at,
            ...(sourceRevision === undefined ? {} : { sourceRevision }),
          }),
          id,
        ).pipe(
          Effect.flatMap(receipt =>
            receipt._tag === 'Failed'
              ? Effect.logDebug('invites: the decided join stays in the inbox until it expires', { message: receipt.message })
              : Effect.void,
          ),
          Effect.catchCause(cause => Effect.logDebug('invites: the decided join notification was not closed', { cause: String(cause) })),
        )

      /**
       * D122: the same decision for a phone paired through the relay, found by {@link waitingFor}. Approving confirms the
       * device with the code it showed; denying revokes it, never leaving it waiting.
       */
      const decideRelay = (input: { readonly decision: 'approve' | 'deny'; readonly device: RelayDevice; readonly sas: string; readonly row: StoredInvite }) =>
        Effect.gen(function* () {
          const { device, row } = input
          if (input.decision === 'approve') {
            if (yield* browserOn(row.id)) return yield* heldByBrowser(row, input.sas)
            const minutes = yield* codeMinutesLeft(row.id, yield* now)
            if (minutes > 0) return yield* codeOutstanding(row, minutes, 'the phone waits until no browser can join as the same guest')
          }
          const kernel = yield* Kernel
          yield* (
            input.decision === 'approve'
              ? Participants.asPartOf('invites')(kernel.invokeEncoded('devices.confirm', { id: device.id, code: input.sas }))
              : kernel.invokeEncoded('devices.revoke', { id: device.id, confirm: true })
          ).pipe(
            Effect.catch(error =>
              Effect.fail(storage(`the relay device ${device.name} was not ${input.decision === 'approve' ? 'let in' : 'turned away'}: ${messageOf(error)}`)),
            ),
          )
          // The relay raised the sharer's inbox row under the device id (M53): Share's decision closes it as the inbox's does.
          yield* closeJoin(device.id, yield* now)

          return { invite: row.id, thread: row.thread, matchCode: input.sas, decision: input.decision }
        })

      /**
       * Who hears of a phone asking for a thread (M63, D152): everyone who may manage it, so the request does not wait on
       * the one person who opened the thread while another manager is at their screen. Without membership's answer (an
       * older members plugin, a read that failed) it is the opener alone, as M58 raised it.
       */
      const askManagers = (thread: string, openedBy: string) =>
        Effect.flatMap(Effect.service(Kernel), kernel => kernel.invokeEncoded('threads.managers', { thread })).pipe(
          Effect.map(output => Option.match(decodeManagers(output), { onNone: () => [openedBy], onSome: found => found.managers })),
          Effect.orElseSucceed(() => [openedBy]),
          Effect.map(managers => [...new Set([openedBy, ...managers])].filter(id => !isGuestSubject(id))),
        )

      /**
       * D152: whoever answers a phone's request, the copies every other manager holds close with it and say who answered,
       * so nobody approves a phone that was already turned away or wonders whether anyone looked. The rows are rewritten
       * first, at a revision above the request's, already expired so nothing rings again, then closed at that revision.
       */
      const answered = (ask: RelayAsk, verdict: 'approved' | 'denied', at: number) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const decider = invocation.participant.id
          const name = (yield* namesOf([decider]).pipe(Effect.orElseSucceed(() => new Map<string, string>()))).get(decider) ?? decider
          // The one answering manages the thread, so they read its title as every other manager does.
          const thread = askThreadLabel(ask.thread, yield* titleAs(decider, ask.thread, ask.id))
          const verb = askVerbOf(ask.role)
          const managers = yield* askManagers(ask.thread, decider)
          yield* Effect.forEach(
            managers,
            participant =>
              asProducer(
                NotificationKinds.publish({
                  kind: inviteJoinRequestKind,
                  payload: { name: ask.name, matchCode: ask.code, device: 'Phone · relay', thread: ask.thread },
                  audience: { _tag: 'Participant', participant },
                  eventId: askEventOf(ask.id, participant, 'answered'),
                  dedupeKey: inviteJoinDedupeKey(ask.id),
                  sourceRevision: 1,
                  subject: { kind: inviteJoinRequestKind.id, id: ask.id, label: ask.code },
                  title: `${ask.name} asked to ${verb} ${thread} · ${ask.code} · ${verdict} by ${name}`.slice(0, 200),
                  body: `${ask.name} asked from a phone to ${verb} ${thread}, showing ${ask.code}. ${name} ${verdict} it${verdict === 'approved' ? '; the phone reads the thread now' : ''}.`,
                  actions: [],
                  occurredAt: at,
                  expiresAt: at,
                }),
                ask.id,
              ).pipe(Effect.catchCause(cause => Effect.logDebug('invites: who answered a phone was not written to every row', { cause: String(cause) }))),
            { discard: true },
          )
          yield* closeJoin(ask.id, at, 1)
        })

      /**
       * M58: the same decision for a phone asking through the relay, found by {@link waitingFor}. Approving admits it as
       * the one guest of a new invitation to that thread for the role it asked (as the sign-in page's request is, D92),
       * then binds the phone to that guest; denying turns it down.
       */
      const decideAsk = (input: { readonly decision: 'approve' | 'deny'; readonly code: string; readonly ask: RelayAsk }) =>
        Effect.gen(function* () {
          const ask = input.ask
          const kernel = yield* Kernel
          const at = yield* now
          const relayFailed = (error: unknown) =>
            storage(`the phone asking with ${ask.code} was not ${input.decision === 'approve' ? 'let in' : 'turned away'}: ${messageOf(error)}`)
          if (input.decision === 'deny') {
            const turnedDown = yield* kernel.invokeEncoded('devices.askDecide', { _tag: 'Deny', id: ask.id }).pipe(
              Effect.mapError(relayFailed),
              Effect.map(output => Option.exists(decodeAskDecided(output), each => each.ask !== null)),
            )
            // Another manager's answer (or the phone leaving) settled it since the read above: whoever settled it closes
            // the rows, so this one neither writes "denied by" over a phone let in nor tells its caller it was denied.
            if (!turnedDown) return yield* notWaiting(input.code)
            yield* answered(ask, 'denied', at)
            return { invite: '', thread: ask.thread, matchCode: ask.code, decision: input.decision }
          }
          // M71 (D168, D169): a phone already let in elsewhere gets this thread added for seven days at most, and never
          // past the end of the phone itself, which a later approval does not extend.
          const device = ask.device
          const cap = at + askGuestDays * 86_400_000
          const expiresAt = device === undefined || device.expiresAt === null ? cap : Math.min(cap, device.expiresAt)
          const admitted = yield* admitAs(
            { thread: ask.thread, role: ask.role, name: ask.name, expiresAt },
            device === undefined ? undefined : { guest: device.guest },
          )
          const bound = yield* kernel
            .invokeEncoded('devices.askDecide', {
              _tag: 'Approve',
              id: ask.id,
              guest: admitted.participant,
              invite: admitted.invite,
              label: ask.name,
              expiresBy: expiresAt,
              ...(device === undefined ? {} : { addTo: device.id }),
            })
            .pipe(
              Effect.map(output => Option.exists(decodeAskDecided(output), each => each.ask !== null)),
              Effect.orElseSucceed(() => false),
            )
          if (!bound) {
            // The phone left or ran out between the read and the approval: the invitation made for it must not stay behind.
            yield* revoke({ id: admitted.invite, confirm: true }).pipe(
              Effect.catchCause(cause => Effect.logWarning('invites: an invitation made for a phone that left stays until revoked', { cause: String(cause) })),
            )
            yield* closeJoin(ask.id, at)
            return yield* notWaiting(input.code)
          }
          yield* answered(ask, 'approved', at)

          return { invite: admitted.invite, thread: ask.thread, matchCode: ask.code, decision: input.decision }
        })

      /** M58: opens or closes one thread to phones asking through the relay, for a caller who may manage it. */
      const askLink = (input: typeof invitesAskLink.input.Type) =>
        Effect.gen(function* () {
          yield* requireManage(input.thread)
          const invocation = yield* CurrentInvocation
          const kernel = yield* Kernel
          const output = yield* kernel
            .invokeEncoded('devices.askThread', { thread: input.thread, by: invocation.participant.id, open: input.close !== true })
            .pipe(
              Effect.catch(error => {
                if (isUnknownOperation(error))
                  return Effect.fail(
                    invalid(
                      'phones ask through the relay, which is not loaded here',
                      'Enable it with `notre plugins enable relay` and set relay.url and relay.appUrl, or invite the person from Share instead.',
                    ),
                  )
                const refusal = decodeRefusal(error)
                if (Option.isNone(refusal)) return Effect.fail(storage(messageOf(error)))
                const reason = 'error' in refusal.value ? refusal.value.error : refusal.value
                return Effect.fail(invalid(reason.message, reason.hint))
              }),
            )
          const decoded = decodeAskThread(output)
          if (Option.isNone(decoded)) return yield* storage('devices.askThread returned an unexpected answer')

          return decoded.value
        })

      /**
       * M58: a phone asks through the relay for a thread someone opened to requests; they hear of it like a browser on
       * their link (D66, D133), one Needs action row naming the thread by its title, the two words, Approve and Deny.
       */
      const relayAsked = (input: typeof invitesRelayAsked.input.Type) =>
        Effect.gen(function* () {
          // The thread stays open after its opener lost manage on it (unshared, or sharing turned off): a request raised to
          // them would leak the phone's name and words to someone who can no longer decide it, and wait for nobody. Refused
          // here, the relay ends it and the phone reads the same closed link as a thread nobody opened.
          yield* openerManages(input.thread, input.openedBy, inviteJoinDedupeKey(input.id))
          const at = yield* now
          const thread = askThreadLabel(input.thread, yield* titleAs(input.openedBy, input.thread, input.id))
          const verb = askVerbOf(input.role)
          const decideBy = `Approve: \`notre invites approve ${input.matchCode}\` · deny: \`notre invites deny ${input.matchCode}\`.`
          // D152: one copy per manager under one source key, so whoever answers closes every copy with one resolve.
          const managers = yield* askManagers(input.thread, input.openedBy)
          const receipts = yield* Effect.forEach(managers, participant =>
            asProducer(
              NotificationKinds.publish({
                kind: inviteJoinRequestKind,
                payload: { name: input.name, matchCode: input.matchCode, device: 'Phone · relay', thread: input.thread },
                audience: { _tag: 'Participant', participant },
                // The opener's copy keeps the id M58 gave it, so a request raised before this change is still the same event.
                eventId: participant === input.openedBy ? inviteJoinDedupeKey(input.id) : askEventOf(input.id, participant, 'asked'),
                dedupeKey: inviteJoinDedupeKey(input.id),
                subject: { kind: inviteJoinRequestKind.id, id: input.id, label: input.matchCode },
                title: `${input.name} asks to ${verb} ${thread} · ${input.matchCode}`,
                body: `${input.name} opened the thread’s phone link and asks to ${verb} ${thread}. Check the phone shows ${input.matchCode}. ${decideBy} The request expires in five minutes.`,
                actions: inviteJoinActions,
                occurredAt: at,
                expiresAt: input.expiresAt,
              }),
              input.id,
            ),
          )
          const failed = receipts.flatMap(receipt => (receipt._tag === 'Failed' ? [receipt.message] : []))
          if (failed.length > 0)
            yield* Effect.logDebug('invites: the asking phone was not raised to every manager; it still shows in Share and `notre invites pending`', {
              message: failed.join('; '),
            })

          return { notified: failed.length < receipts.length }
        })

      /**
       * D122: which guest a phone paired from this invitation speaks for, checked as `devices.pair { invite }` asks, and
       * again as `devices.confirm` lets the phone in (`confirming`, PR #82 review): a browser let in or a live in-person
       * code holds the guest whichever door confirms the phone. A browser only waiting does not: the phone was there
       * first, and that browser is refused at its own approval instead.
       */
      const relayGuest = (input: typeof invitesRelayGuest.input.Type) =>
        Effect.gen(function* () {
          const row = yield* store.byId(input.id)
          if (row === null) return yield* notFoundInvite(input.id)
          yield* requireManage(row.thread)
          if (row.target !== 'person')
            return yield* invalid(
              `${row.id} is a link for anyone, and a paired phone joins as one person`,
              'Invite one person (`notre invites create <thread> --target person --name Bea`), then pair with that invitation.',
            )
          if (!live(row, yield* now))
            return yield* failure(
              'expired',
              `invitation ${row.id} is no longer live (revoked or expired)`,
              'Create a new invitation for this person, then pair with it.',
            )
          if (yield* browserOn(row.id))
            return yield* invalid(
              `${row.name ?? 'the person'} already joined invitation ${row.id} from a browser`,
              'They are in already; to move them to a phone, revoke this invitation and invite them again.',
            )
          // One holder per guest id: a browser at the door would join as the same guest the phone binds to.
          const waiting = input.confirming === true ? [] : (yield* guestRequests([prefixOf(row.id)])).filter(request => request.prefix === prefixOf(row.id))
          if (waiting.length > 0)
            return yield* invalid(
              `a browser is waiting on invitation ${row.id} with the code ${waiting[0]?.matchCode ?? ''}`,
              `Approve or deny it first (\`notre invites deny ${waiting[0]?.matchCode ?? '<code>'}\`), then pair the phone.`,
            )
          const minutes = yield* codeMinutesLeft(row.id, yield* now)
          if (minutes > 0) return yield* codeOutstanding(row, minutes, 'no phone pairs as the same guest yet')

          return { guest: guestOf(row.id), thread: row.thread, expiresAt: row.expires_at, label: row.name ?? row.id }
        })

      /**
       * Everything waiting that answers to `code`, the caller may decide: a relay phone on a named invitation (D122), a
       * phone asking for a thread (M58), a browser on a named link (D65). An id (Share's and the inbox's buttons) names one
       * request, so when one matches the typed words are not read. A request on a thread the caller may not share is
       * dropped here, before anything is said about it, so a code is never probed through a refusal.
       */
      const waitingFor = (code: string, at: number) =>
        Effect.gen(function* () {
          const rows = yield* store.liveApprovals(at)
          const byInvite = new Map(rows.map(row => [row.id, row] as const))
          const typed = relayCodeKey(code)
          const phones = (yield* relayDevices([...byInvite.keys()])).filter(waitingOnRelay).flatMap((device): ReadonlyArray<Waiting> => {
            const row = device.invite === null || device.invite === undefined ? undefined : byInvite.get(device.invite)
            const byId = device.id === code
            if (row === undefined || device.sas === null || !(byId || (typed.length === 8 && relayCodeKey(device.sas) === typed))) return []
            return [{ _tag: 'Phone', thread: row.thread, byId, device, sas: device.sas, row }]
          })
          const asks = (yield* relayAsks({}))
            .filter(ask => ask.id === code || ask.code === code.toLowerCase())
            .map((ask): Waiting => ({ _tag: 'Ask', thread: ask.thread, byId: ask.id === code, ask }))
          const byPrefix = new Map(rows.map(row => [prefixOf(row.id), row] as const))
          const browsers = (yield* guestRequests([...byPrefix.keys()])).flatMap((request): ReadonlyArray<Waiting> => {
            const row = byPrefix.get(request.prefix)
            const byId = request.id === code.toUpperCase()
            if (row === undefined || !(byId || request.matchCode === code.toLowerCase())) return []
            return [{ _tag: 'Browser', thread: row.thread, byId, request, row }]
          })
          const found = [...phones, ...asks, ...browsers]
          const named = found.some(each => each.byId) ? found.filter(each => each.byId) : found
          const mayDecide = new Map(
            yield* Effect.forEach(new Set(named.map(each => each.thread)), thread =>
              requireManage(thread).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
                Effect.map(may => [thread, may] as const),
              ),
            ),
          )

          return named.filter(each => mayDecide.get(each.thread) === true)
        })

      /**
       * Approve or deny the browser or phone waiting with these two words (or the notification's id). The same not-found
       * answer for an unknown, expired or decided code and for a thread the caller cannot manage, so a code is never
       * probed. Two words come from a short list, so two requests the caller may decide can show the same ones: then
       * nothing is decided and the refusal asks for the request's id (PR #82 review), never the first match, which could
       * let in someone other than the person whose screen was checked.
       */
      const decide = (decision: 'approve' | 'deny') => (input: { readonly code: string }) =>
        Effect.gen(function* () {
          const at = yield* now
          // Stays a person's: a guest is let in or kept out on the person’s word, never on an agent’s.
          const decideStep: PersonGateStep = {
            operation: decision === 'approve' ? invitesApprove.id : invitesDeny.id,
            step: `${decision} the guest request in Share, after comparing the words`,
            undo: decision === 'approve' ? 'remove the guest from the thread' : 'ask the guest to request again',
            stays: 'another-person',
          }
          if (!(yield* PersonGate.allows(decideStep)))
            return yield* failure('forbidden', yield* PersonGate.refusal(decideStep), 'Ask the person sharing the thread to compare the words in Share.')
          const code = input.code.trim()
          const waiting = yield* waitingFor(code, at)
          const only = waiting[0]
          if (only === undefined) return yield* notWaiting(code)
          if (waiting.length > 1) return yield* ambiguousCode(code, waiting)
          if (only._tag === 'Phone') return yield* decideRelay({ decision, device: only.device, sas: only.sas, row: only.row })
          if (only._tag === 'Ask') return yield* decideAsk({ decision, code, ask: only.ask })
          const { request, row } = only
          if (decision === 'approve') {
            const phone = yield* phoneOn(row.id)
            if (phone !== undefined)
              return yield* heldByPhone(row, phone, 'this browser is not let in', `Deny it (\`notre invites deny ${request.matchCode}\`). `)
          }
          const kernel = yield* Kernel
          yield* kernel
            .invokeEncoded('web.guestDecide', { prefix: request.prefix, id: request.id, decision })
            .pipe(Effect.catch(error => (isUnknownOperation(error) ? Effect.fail(membersOff()) : Effect.fail(notWaiting(code)))))
          // The page claims its session at its next poll: from here on the browser holds the guest (PR #82 review).
          if (decision === 'approve' && row.target === 'person') yield* store.setBrowserApproved({ id: row.id, at })
          yield* closeJoin(request.id, at)

          return { invite: row.id, thread: row.thread, matchCode: request.matchCode, decision }
        })

      /**
       * D68: the in-person code for one unused invitation, with the join URL its QR carries. web-auth keeps only its hash
       * and replaces any earlier code; the guest types it on `/join` and is in with no separate approval.
       */
      const code = (input: typeof invitesCode.input.Type) =>
        Effect.gen(function* () {
          const row = yield* store.byId(input.id)
          if (row === null) return yield* notFoundInvite(input.id)
          yield* requireManage(row.thread)
          const at = yield* now
          if (row.target !== 'person') return yield* invalid('a shared link has no in-person code', 'Invite one person to show them a code.')
          if (!live(row, at)) return yield* noCode(row.id)
          // D68's code signs a browser in with no approval, so it is never minted for a guest a phone already holds.
          const phone = yield* phoneOn(row.id)
          if (phone !== undefined) return yield* heldByPhone(row, phone, 'no in-person code is minted for it')
          const keptOrigin = (yield* store.originOf(row.id)) ?? undefined
          const origin = reachableOrigin(yield* publicOrigin.pipe(Effect.orElseSucceed(() => undefined))) ?? keptOrigin ?? (yield* originOf(undefined))
          const kernel = yield* Kernel
          const output = yield* kernel
            .invokeEncoded('web.guestCode', { prefix: prefixOf(row.id) })
            .pipe(Effect.catch(error => (isUnknownOperation(error) ? Effect.fail(mintFailure(error)) : Effect.fail(noCode(row.id)))))
          const decoded = decodeGuestCode(output)
          if (Option.isNone(decoded)) return yield* storage('web.guestCode returned an unexpected answer')
          // Kept so a relay phone is not let in as the same guest while this code can still sign a browser in.
          yield* store.setCodeExpiresAt({ id: row.id, expiresAt: decoded.value.expiresAt })

          return { id: row.id, code: decoded.value.code, joinUrl: `${origin.replace(/\/+$/u, '')}/join`, expiresAt: decoded.value.expiresAt }
        })

      /**
       * The invitation's thread title as its sharer reads it (D133): the sharer knows a thread by its title, not its id. Read
       * as the sharer, since the caller is the waiting guest or the relay, who may not read it yet. Null when the thread is
       * gone, unreadable, or threads is off; the row then names the id.
       */
      const sharerTitleOf = (row: StoredInvite) => titleAs(row.created_by, row.thread, row.id)

      /** A thread's title as `reader` reads it (D133, M58); null when gone, unreadable or threads is off. */
      const titleAs = (reader: string, thread: string, about: string) =>
        Effect.flatMap(Effect.service(Kernel), kernel => kernel.invokeEncoded('threads.get', { thread })).pipe(
          Effect.map(output => Option.getOrNull(Option.map(decodeThreadTitle(output), found => found.title))),
          withInvocation({
            participant: { id: reader, kind: 'human' },
            scope: { thread },
            correlationId: `invite-title:${about}`.slice(0, 200),
          }),
          Effect.provideService(CallerGrant, undefined),
          Effect.orElseSucceed(() => null),
        )

      /**
       * D66: a browser waits to join, so its sharer hears of it where a web-auth access request reaches its owner:
       * a blocking notification with Approve and Deny, the two words in the title. Best effort: the row also shows in Share.
       */
      const joinRequested = (input: typeof invitesJoinRequested.input.Type) =>
        Effect.gen(function* () {
          const id = inviteOfPattern(input.prefix)
          const row = id === undefined ? null : yield* store.byId(id)
          const at = yield* now
          if (row === null || !live(row, at)) return { notified: false }
          const who = row.name ?? 'A guest'
          const on = input.device === undefined || input.device === null ? '' : ` on ${input.device}`
          const decideBy = `Approve: \`notre invites approve ${input.matchCode}\` · deny: \`notre invites deny ${input.matchCode}\`.`
          const title = yield* sharerTitleOf(row)
          const thread = title === null ? `thread ${row.thread}` : `“${title}”`
          const browserBody = `${who} opened your link${on} and waits to join ${thread}. Check they see ${input.matchCode}. ${decideBy} The request expires in ten minutes.`
          // A phone paired through the relay waits until its invitation ends, so it gets no ten minutes (M53).
          const phoneBody = `${who} paired a phone${on} from your invitation and waits to join ${thread}. Check the phone shows ${input.matchCode}. ${decideBy}`
          const receipt = yield* asProducer(
            NotificationKinds.publish({
              kind: inviteJoinRequestKind,
              payload: { name: row.name, matchCode: input.matchCode, device: input.device ?? null, thread: row.thread },
              audience: { _tag: 'Participant', participant: row.created_by },
              eventId: inviteJoinDedupeKey(input.id),
              dedupeKey: inviteJoinDedupeKey(input.id),
              subject: { kind: inviteJoinRequestKind.id, id: input.id, label: input.matchCode },
              title: `${who} is waiting · ${input.matchCode}`,
              body: input.relay === true ? phoneBody : browserBody,
              actions: inviteJoinActions,
              occurredAt: at,
              expiresAt: input.expiresAt,
            }),
            input.id,
          )
          if (receipt._tag === 'Failed') {
            yield* Effect.logDebug('invites: the waiting guest was not notified; it still shows in Share and `notre invites pending`', {
              message: receipt.message,
            })
            return { notified: false }
          }

          return { notified: true }
        })

      /**
       * The caps hold on the grant itself, not only in Share's select (D65, D69): a guest pattern never gets `approve` or
       * `manage`, and `queue`/`steer` only for personal invitations or shared member links. Any other share is not this plugin's to decide.
       */
      const guardShare = (input: typeof threadsShare.input.Type) =>
        Effect.gen(function* () {
          const id = inviteOfPattern(input.with)
          if (id === undefined) return Verdict.defer
          const rights: ReadonlyArray<string> = input.rights ?? defaultShareRights
          if (rights.includes('approve') || rights.includes('manage')) return Verdict.deny('a guest never approves runs or manages a thread')
          if (!rights.includes('queue') && !rights.includes('steer')) return Verdict.defer
          // A pattern no invitation of this plugin minted is not its to judge; one it cannot read is refused, never let through.
          const role =
            minting.get(id) ??
            (yield* store.byId(id).pipe(
              Effect.map(row => (row?.target === 'person' ? 'member' : (row?.role ?? 'unknown'))),
              Effect.orElseSucceed(() => 'unreadable' as const),
            ))

          return role === 'member' || role === 'unknown' ? Verdict.defer : Verdict.deny('prompting agents requires a member invitation')
        })

      const audit = (input: typeof invitesAudit.input.Type) =>
        Effect.gen(function* () {
          yield* requireManage(input.thread)
          const rows = yield* store.listByThread(input.thread)
          const recorded = yield* store.events({ thread: input.thread, limit: settings.auditEvents })
          const browsers = yield* guestSessionsOf(rows.map(row => row.id))
          const joined = rows.map(row =>
            (browsers.byId.get(row.id) ?? []).map((session): InviteEvent => ({
              invite: row.id,
              thread: row.thread,
              kind: 'joined',
              participant: session.participant.id,
              reason: null,
              at: session.createdAt,
            })),
          )

          const events = [...recorded, ...joined.flat()].sort((left, right) => right.at - left.at).slice(0, settings.auditEvents)
          return { thread: input.thread, events }
        })

      return [
        contributeUi({ plugin: 'invites', entries: [shareButton, publishFromCommand, publishFromMessage] }),
        contribute(invitesCreate).impl({ name: 'invites', strength: 'default', run: create }),
        contribute(invitesList).impl({ name: 'invites', strength: 'default', run: list }),
        contribute(invitesRevoke).impl({ name: 'invites', strength: 'default', run: revoke }),
        contribute(invitesRemoveGuest).impl({ name: 'invites', strength: 'default', run: removeGuest }),
        contribute(invitesAudit).impl({ name: 'invites', strength: 'default', run: audit }),
        contribute(invitesNewLink).impl({ name: 'invites', strength: 'default', run: newLink }),
        contribute(invitesReset).impl({ name: 'invites', strength: 'default', run: reset }),
        contribute(invitesPending).impl({ name: 'invites', strength: 'default', run: pending }),
        contribute(invitesApprove).impl({ name: 'invites', strength: 'default', run: decide('approve') }),
        contribute(invitesDeny).impl({ name: 'invites', strength: 'default', run: decide('deny') }),
        contribute(invitesCode).impl({ name: 'invites', strength: 'default', run: code }),
        contribute(invitesPhoneLink).impl({ name: 'invites', strength: 'default', run: phoneLink }),
        contribute(invitesJoinRequested).impl({ name: 'invites', strength: 'default', run: joinRequested }),
        contribute(invitesJoinClosed).impl({
          name: 'invites',
          strength: 'default',
          run: input =>
            Effect.as(
              Effect.flatMap(now, at => closeJoin(input.id, at)),
              {},
            ),
        }),
        contribute(invitesAdmit).impl({ name: 'invites', strength: 'default', run: admit }),
        contribute(invitesRelayGuest).impl({ name: 'invites', strength: 'default', run: relayGuest }),
        contribute(invitesAskLink).impl({ name: 'invites', strength: 'default', run: askLink }),
        contribute(invitesRelayAsked).impl({ name: 'invites', strength: 'default', run: relayAsked }),
        whenLoaded(contribute(threadsShare).admit({ name: 'guest-role-caps', guard: guardShare })),
        whenLoaded(exposures),
      ]
    }),
  })
