import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { defineOperation, PlainOptIn } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Invitations into one thread: the owner (or a holder of `manage`) picks a person or a link for anyone, gets a browser
 * link a guest opens without an account, and sees who joined. The plugin owns no policy: the grant is `threads.share` of
 * the invitation's guest pattern, the credential is `web.guestSignIn` (each use becomes `guest:<inviteId>:<n>` with the
 * `@guest` ceiling), and the members rule refuses a guest every call outside the threads its pattern was granted.
 *
 * Roles are `viewer` (read), `commenter` (read, comment) and `member` (read, queue, steer). No guest approves runs or manages
 * the thread. Both kinds of link default to commenting. An invitation is bounded: 24 hours by default and 7 days at most, one use for one person, at
 * most 10 live sign-ins for anyone with the link.
 */

/** What an invitation lets its guest do: read the thread, comment on it, or take part in it too. */
export const InviteRole = Schema.Literals(['viewer', 'commenter', 'member'])
export type InviteRole = typeof InviteRole.Type

/** One person (single use) or anyone holding the link (capped sign-ins). */
export const InviteTarget = Schema.Literals(['person', 'anyone'])
export type InviteTarget = typeof InviteTarget.Type

/**
 * The rights an invitation's grant carries, a subset of the members `Right`: a link never grants `manage`.
 */
export const InviteRight = Schema.Literals(['read', 'comment', 'queue', 'steer', 'approve'])
export type InviteRight = typeof InviteRight.Type

/** Where an invitation stands now, computed at read time: nobody joined, someone joined, revoked, or past its expiry. */
export const InviteStatus = Schema.Literals(['pending', 'joined', 'revoked', 'expired'])
export type InviteStatus = typeof InviteStatus.Type

/** One browser that signed in through an invitation: its numbered guest participant, the name it shows, when it joined. */
const JoinedGuest = Schema.Struct({
  participant: Schema.String,
  name: Schema.NullOr(Schema.String),
  at: Schema.Int,
  /** The browser on its device (`Safari on iPhone`), summarized from its user agent; never the raw string or an address. */
  device: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
type JoinedGuest = typeof JoinedGuest.Type

export const Invite = Schema.Struct({
  /** `inv_` and 16 base32 characters; the guest pattern is `guest:<id>:*`. */
  id: Schema.String,
  thread: Schema.String,
  role: InviteRole,
  target: InviteTarget,
  immediate: Schema.optionalKey(Schema.Boolean),
  stopped: Schema.optionalKey(Schema.Boolean),
  /** The name its guest shows, for a one-person invitation; never a code or an address. */
  name: Schema.NullOr(Schema.String),
  rights: Schema.Array(InviteRight),
  createdBy: Schema.String,
  createdAt: Schema.Int,
  expiresAt: Schema.Int,
  maxUses: Schema.Int,
  /** Uses spent, including removed guests and, for shared prompt links, waiting and refused requests. */
  uses: Schema.Int,
  revokedAt: Schema.NullOr(Schema.Int),
  status: InviteStatus,
  /**
   * Who signed in and was not removed: `guest:<inviteId>:<n>` and its profile name, newest first. Never a token, a code
   * or an address.
   */
  joined: Schema.Array(JoinedGuest),
  /**
   * M71 (D168): the one participant its grant names when it let a guest already let in elsewhere (a phone that reaches
   * another thread) into this thread; absent when its grant is its own guests' pattern `guest:<id>:*`. A role change or a
   * removal acts on that participant's grant.
   */
  grantee: Schema.optionalKey(Schema.String),
})
export type Invite = typeof Invite.Type

/** What happened to one thread's invitations: creating, joining, revoking, removing one guest, and a refused attempt. */
export const InviteEventKind = Schema.Literals(['created', 'joined', 'revoked', 'removed', 'refused'])
export type InviteEventKind = typeof InviteEventKind.Type

export const InviteEvent = Schema.Struct({
  /** The invitation, or `null` for a refusal that minted nothing. */
  invite: Schema.NullOr(Schema.String),
  thread: Schema.String,
  kind: InviteEventKind,
  /** The participant who acted; never an address or a user agent. */
  participant: Schema.NullOr(Schema.String),
  /** Why a `refused` attempt was refused, or the guest a `removed` event ended; `null` for the other kinds. */
  reason: Schema.NullOr(Schema.String),
  at: Schema.Int,
})
export type InviteEvent = typeof InviteEvent.Type

export class InviteFailure extends Schema.TaggedError<InviteFailure>()('InviteFailure', {
  reason: Schema.Literals(['members-off', 'forbidden', 'not-found', 'expired', 'no-origin', 'storage', 'invalid']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A string that must be an http(s) URL: a browser will open it, so a hostile value can never become a link. */
const WebUrl = Schema.String.check(
  Schema.makeFilter(value => {
    try {
      const url = new URL(value)
      return url.protocol === 'http:' || url.protocol === 'https:' || 'an http(s) URL, like https://worker-a.tail1234.ts.net:3000'
    } catch {
      return 'an http(s) URL, like https://worker-a.tail1234.ts.net:3000'
    }
  }),
)

const ThreadRef = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({ description: 'The thread to invite people into.' })
const DisplayName = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(60))
const InviteId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(100))

export const invitesCreate = defineOperation({
  id: 'invites.create',
  kind: 'mutation',
  asksAs: 'invites someone to a thread',
  exposure: ['ui'],
  description:
    'Invite someone into one thread: a person (one browser, single use) or anyone with the link (at most 10 sign-ins), as a viewer, a commenter (the default) or a member who may also send and steer. Members wait for you to approve them unless the creator chooses immediate access on a shared link. A named person’s link binds to the first browser that opens it, which waits for you to approve it (`notre invites pending`). Returns the browser link built on this server’s publicUrl or tailnet URL, plus warnings. Needs the right to share the thread (`threads.share`; `manage` from renaming or archiving is not enough), or the installation owner while no organization exists; refused before any grant when members is off. Runs only when the person asked.',
  input: Schema.Struct({
    thread: ThreadRef,
    role: Schema.optionalKey(
      InviteRole.annotate({
        description: 'viewer reads the thread; commenter also comments; member also sends messages and steers agent turns. Default: commenter.',
      }),
    ),
    immediate: Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'For a shared member link only. Anyone with this link can make the agent work on your machine and accounts.' }),
    ),
    target: InviteTarget.annotate({
      description: 'person: one browser, single use; anyone: the link signs in at most `maxUses` browsers (10 by default).',
    }),
    name: Schema.optionalKey(DisplayName.annotate({ description: 'The name the invited person shows, for one person (never for anyone).' })),
    ttlSeconds: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 300, maximum: 604_800 })).annotate({
        description: 'How long the link stays redeemable (5 minutes to 7 days). Default: the invites built-in setting, 24 hours.',
      }),
    ),
    maxUses: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })).annotate({
        description: 'How many browsers an anyone link signs in (1 to 10; the lead decision caps it at 10). Ignored for one person.',
      }),
    ),
    approve: Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'Refused: a guest never approves or rejects a thread’s runs. Kept so an old caller gets a clear refusal.' }),
    ),
    origin: Schema.optionalKey(
      WebUrl.annotate({
        description: 'The origin the guest’s browser reaches, when `web-auth.publicUrl` is not it. Default: web-auth’s publicUrl, then the bound tailnet URL.',
      }),
    ),
    idempotencyKey: idempotencyKeyField,
  }),
  output: Schema.Struct({
    invite: Invite,
    /** `<origin>/?thread=<id>#join=<code>`: the fragment never reaches a server log or a Referer. */
    link: Schema.String,
    /** What a person must fix before the link works, in their terms (a plain-HTTP origin, a missing plugin). */
    warnings: Schema.Array(Schema.String),
  }),
  error: InviteFailure,
  idempotencyKey: input => input.idempotencyKey,
})

export const invitesList = defineOperation({
  id: 'invites.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The invitations of one thread, newest first, with their status and who signed in through each (its numbered guest and profile name). Never a code, a token or an address. Needs the right to share the thread (`threads.share`; `manage` from renaming or archiving is not enough) or the installation owner; read-only. Without a thread: the live invitations of every thread, the installation owner sees everyone’s and anyone else only their own (Settings › Multiplayer reads this).',
  input: Schema.Struct({
    thread: Schema.optionalKey(ThreadRef).annotate({ description: 'The thread. Omitted: the live invitations of every thread you may see.' }),
  }),
  output: Schema.Struct({
    thread: Schema.NullOr(Schema.String),
    invites: Schema.Array(Invite),
    ttlSeconds: Schema.optionalKey(Schema.Int),
    maxUses: Schema.optionalKey(Schema.Int),
    /**
     * M53 (D133): whether a named person's row may offer Invite a phone, i.e. the relay is loaded with relay.url and
     * relay.appUrl both set. Absent otherwise, where Share stays as it was.
     */
    phones: Schema.optionalKey(Schema.Boolean),
    /** Publish (M23): true while share-links is loaded, so the sheet offers its Publish tab; absent otherwise. */
    publish: Schema.optionalKey(Schema.Boolean),
    /**
     * M63: the relay link phones ask on, while this thread is open to phone requests (`invites.askLink`); absent when it
     * is closed, without a thread, or without the relay. No secret: the link only says where to ask.
     */
    askLink: Schema.optionalKey(Schema.String),
  }),
  error: InviteFailure,
})

export const invitesRevoke = defineOperation({
  id: 'invites.revoke',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Stop new joins only with stopOnly, or revoke one invitation completely: revoking removes the guest grant from the thread first (so a guest loses the thread even before its session ends), then ends its browser sessions and unused links, then marks it revoked. If removing the grant fails, nothing else changes. Needs the right to share the thread (`threads.share`; `manage` from renaming or archiving is not enough) or the installation owner. Runs only when the person asked.',
  input: Schema.Struct({
    id: InviteId.annotate({ description: 'The invitation id (`inv_…`, from invites.list).' }),
    stopOnly: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Stop new joins on a shared link. Existing guests keep access.' })),
    confirm: Schema.Literal(true).annotate({ description: 'Required: without stopOnly every guest loses access. Re-run with --yes.' }),
  }),
  output: Invite,
  error: InviteFailure,
})

export const invitesRemoveGuest = defineOperation({
  id: 'invites.removeGuest',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Remove one guest of an invitation and keep the link live for the others: that guest is refused on its next call, its open browser pages end, and its browser cannot sign in with the same link again. The other guests keep the thread. Needs the right to share the thread (`threads.share`; `manage` from renaming or archiving is not enough) or the installation owner. Runs only when the person asked.',
  input: Schema.Struct({
    id: InviteId.annotate({ description: 'The invitation id (`inv_…`, from invites.list).' }),
    guest: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120)).annotate({
      description: 'The guest to remove, `guest:<inviteId>:<n>` as invites.list shows under joined.',
    }),
    confirm: Schema.Literal(true).annotate({ description: 'Required: this guest loses access to the thread. Re-run with --yes.' }),
  }),
  output: Invite,
  error: InviteFailure,
})

export const invitesAudit = defineOperation({
  id: 'invites.audit',
  kind: 'query',
  exposure: ['admin'],
  description:
    'What happened to one thread’s invitations, newest first: created, joined, revoked, removed (with the guest), refused (with its reason), bounded to the newest events per thread. Participant ids only, never addresses or user agents. @admin, and the same manage check as the other invitation operations; read-only.',
  input: Schema.Struct({ thread: ThreadRef }),
  output: Schema.Struct({ thread: Schema.String, events: Schema.Array(InviteEvent) }),
  error: InviteFailure,
})

export const invitesNewLink = defineOperation({
  id: 'invites.newLink',
  kind: 'mutation',
  asksAs: 'makes a new link for an invitation',
  exposure: ['ui'],
  // The link it returns signs a browser in: for the caller alone, never a trigger's event.
  confidential: true,
  description:
    'Make a new link for one live invitation (Share › New link): the old link stops working at once, while the guests already in, the sign-ins already spent and the expiry stay. The server keeps no link, so this is how an invitation is handed out again after the link was lost; opening Share never makes one. Null once the invitation is revoked, expired or used up. Needs the right to share the thread (`threads.share`; `manage` from renaming or archiving is not enough) or the installation owner. Runs only when the person asked. The link signs a browser in: hand it only to the person it is for.',
  input: Schema.Struct({ id: InviteId.annotate({ description: 'The invitation id (`inv_…`, from invites.list).' }) }),
  output: Schema.Struct({ id: Schema.String, link: Schema.NullOr(Schema.String) }),
  error: InviteFailure,
})

export const invitesReset = defineOperation({
  id: 'invites.reset',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Reset one invitation’s link: revoke it (its guest grant first, then every browser session opened through it and its unused code) and create a new invitation with the same thread, role, target, name and sign-in cap, whose new link is returned. Needs the right to share the thread (`threads.share`; `manage` from renaming or archiving is not enough) or the installation owner. Runs only when the person asked.',
  input: Schema.Struct({
    id: InviteId.annotate({ description: 'The invitation id (`inv_…`, from invites.list).' }),
    confirm: Schema.Literal(true).annotate({ description: 'Required: everyone signed in through the old link loses access. Re-run with --yes.' }),
  }),
  output: invitesCreate.output,
  error: InviteFailure,
})

/**
 * A browser that opened an invitation and waits for the sharer (D65): the two words it shows, the browser on its
 * device, and when it stops waiting. Never its secret request id, a token or an address.
 */
export const JoinRequest = Schema.Struct({
  /** The waiting browser's short id, what a notification's Approve and Deny carry. */
  id: Schema.String,
  invite: Schema.String,
  /** The name the invitation was made for. */
  name: Schema.NullOr(Schema.String),
  /** Two words the browser shows; the sharer compares them before approving. */
  matchCode: Schema.String,
  device: Schema.NullOr(Schema.String),
  createdAt: Schema.Int,
  expiresAt: Schema.Int,
})
export type JoinRequest = typeof JoinRequest.Type

const MatchCodeRef = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(100)).annotate({
  description: 'The two words the waiting browser shows (`amber-otter`), from `notre invites pending <thread>`.',
})

export const invitesPending = defineOperation({
  id: 'invites.pending',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The browsers waiting to join one thread through an invitation: who the link was for, the two words the browser shows, the browser on its device, and when it stops waiting (10 minutes). Never a code, a token or an address. Needs the right to share the thread (`threads.share`; `manage` from renaming or archiving is not enough) or the installation owner; read-only.',
  input: Schema.Struct({ thread: ThreadRef }),
  output: Schema.Struct({ thread: Schema.String, pending: Schema.Array(JoinRequest) }),
  error: InviteFailure,
})

const Decided = Schema.Struct({ invite: Schema.String, thread: Schema.String, matchCode: Schema.String, decision: Schema.Literals(['approve', 'deny']) })

export const invitesApprove = defineOperation({
  id: 'invites.approve',
  kind: 'mutation',
  asksAs: 'lets a guest in',
  exposure: ['ui'],
  description:
    'Only a person may let in a waiting browser, after comparing the two words it shows: it signs in with the invitation’s role, on that thread only. For personal invitations only: a browser is refused while a relay phone holds it, and a phone while a browser was let in or an in-person code is live. Two words several requests show are refused; give the request id instead. Needs the right to share the thread (`threads.share`; `manage` from renaming or archiving is not enough) or the installation owner. Runs only when the person asked.',
  input: Schema.Struct({ code: MatchCodeRef }),
  output: Decided,
  error: InviteFailure,
})

export const invitesDeny = defineOperation({
  id: 'invites.deny',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Only a person may turn away a waiting browser. Its page says so and that use stays spent. Needs the right to share the thread (`threads.share`; `manage` from renaming or archiving is not enough) or the installation owner. Runs only when the person asked.',
  input: Schema.Struct({ code: MatchCodeRef }),
  output: Decided,
  error: InviteFailure,
})

export const invitesCode = defineOperation({
  id: 'invites.code',
  kind: 'mutation',
  asksAs: 'makes an invitation code',
  exposure: ['ui'],
  description:
    'A six-character code for one unused personal invitation, to show in person: the guest opens <origin>/join, types it, and is in with the invitation’s role and no separate permission request. Single use, 15 minutes, stored hashed; a new code replaces the previous one. Refused while a relay phone holds the invitation. Send the code by a different channel than the link. Needs the right to share the thread (`threads.share`; `manage` from renaming or archiving is not enough) or the installation owner. Runs only when the person asked.',
  input: Schema.Struct({ id: InviteId.annotate({ description: 'The invitation id (`inv_…`, from invites.list).' }) }),
  output: Schema.Struct({
    id: Schema.String,
    /** Six characters from a 32-symbol alphabet with no O, I or L. */
    code: Schema.String,
    /** `<origin>/join`: what the QR opens; carries no secret. */
    joinUrl: Schema.String,
    expiresAt: Schema.Int,
  }),
  error: InviteFailure,
})

/**
 * M53 (D133): Share's Invite a phone. The pairing link a named person's phone opens to join as that invitation's guest,
 * `devices.pair { invite, confirm: true }` under the hood, so the sharer reaches it from the sheet instead of a terminal.
 * The relay decides the rest (one phone per invitation, the match code held in Share and the inbox).
 */
export const invitesPhoneLink = defineOperation({
  id: 'invites.phoneLink',
  kind: 'mutation',
  asksAs: 'makes an invitation link',
  exposure: ['ui'],
  description:
    'The one-time pairing link (and its QR) a named person’s phone opens to join their invitation through the relay, as `notre devices pair --invite <id> --confirm` makes: the phone then shows a match code the sharer compares and approves in Share or the inbox. Needs the relay with relay.url and relay.appUrl, a live invitation for one person nobody joined yet, and the right to share the thread (`threads.share`) or the installation owner. Runs only when the person asked.',
  input: Schema.Struct({ id: InviteId.annotate({ description: 'The invitation id (`inv_…`, from invites.list).' }) }),
  output: Schema.Struct({
    id: Schema.String,
    /** `<relay.appUrl>#<link fields>`: the secret rides in the fragment, which never reaches a web server. */
    link: Schema.String,
    /** When the link stops pairing, epoch milliseconds (the relay's pairing lifetime, ten minutes by default). */
    expiresAt: Schema.Int,
  }),
  error: InviteFailure,
})

/** Internal: web-auth (a browser) or the relay (a phone) tells the sharer someone waits on one of their links. In-process only, never a tool. */
export const invitesJoinRequested = defineOperation({
  id: 'invites.joinRequested',
  kind: 'mutation',
  description: 'In-process: notifies the person who shared an invitation. Runs only when a browser or a phone waits on that link.',
  input: Schema.Struct({
    prefix: Schema.String.check(Schema.isMaxLength(120)),
    id: Schema.String.check(Schema.isMaxLength(100)),
    matchCode: Schema.String.check(Schema.isMaxLength(100)),
    expiresAt: Schema.Int,
    /** The browser on its device, already summarized by web-auth. */
    device: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(100)))),
    /**
     * M53: a phone paired through the relay waits, not a browser on the link. It waits as long as its invitation rather
     * than a browser's ten minutes, so the body names the phone and leaves the ten minutes out.
     */
    relay: Schema.optionalKey(Schema.Boolean),
  }),
  output: Schema.Struct({ notified: Schema.Boolean }),
  error: InviteFailure,
})

/**
 * Internal (M53, D133): the relay decided a waiting phone itself (`devices.confirm`, or `devices.revoke` from Settings ›
 * Devices or the CLI), so the sharer's Needs action row for it has nothing left to decide. In-process only, never a tool.
 */
export const invitesJoinClosed = defineOperation({
  id: 'invites.joinClosed',
  kind: 'mutation',
  description: 'In-process: closes the inbox row of a phone that waited on an invitation. Runs only when it was let in or turned away outside Share.',
  input: Schema.Struct({ id: Schema.String.check(Schema.isMaxLength(100)) }),
  output: Schema.Struct({}),
  error: InviteFailure,
})

/**
 * In-process (multiplayer D92): the installation owner approved a sign-in page's request to view or comment on one
 * thread, so web-auth admits that browser as this invitation's one guest. The same grant and Share row as a named
 * person's invitation, with no link: the browser already waits, and Remove in Share ends its session.
 */
export const invitesAdmit = defineOperation({
  id: 'invites.admit',
  kind: 'mutation',
  description:
    'In-process: admit the browser behind an approved View or Comment request as the one guest of a new invitation to that thread, listed in Share with no link. Needs the right to share the thread (`threads.share`; `manage` from renaming or archiving is not enough), or the installation owner while no organization exists. Runs only when that person approved the request.',
  input: Schema.Struct({
    thread: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    role: Schema.Literals(['viewer', 'commenter']),
    /** The name the person gave on the sign-in page, shown in Share. */
    name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
    /** When the session the request mints ends at the latest: the invitation stays live in Share until then. */
    expiresAt: Schema.Int,
  }),
  output: Schema.Struct({ invite: Schema.String, participant: Schema.String, thread: Schema.String }),
  error: InviteFailure,
})

/**
 * In-process (D122): the relay asks which guest a phone paired from this invitation speaks for (`devices.pair { invite }`).
 * Only a live invitation for one named person that no browser joined yet binds a device, and only for a caller who may
 * manage its thread, so pairing a phone never widens who reaches the thread.
 */
export const invitesRelayGuest = defineOperation({
  id: 'invites.relayGuest',
  kind: 'query',
  description:
    'In-process: the guest (`guest:<invite>:1`) and thread a phone paired through the relay from this invitation joins as, when the invitation ends (the phone ends then at the latest), and its label (the person’s name) for device lists. Needs the right to share the thread (`threads.share`; `manage` from renaming or archiving is not enough), or the installation owner while no organization exists; refuses an invitation for anyone, one no longer live, one a browser already joined or was let in on, one a browser waits on, or one whose in-person code is live. With `confirming` (a phone paired from it waits for its match code, `devices.confirm`), a browser waiting on the link does not stop it.',
  input: Schema.Struct({
    id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    confirming: Schema.optionalKey(
      PlainOptIn.annotate({
        description:
          'A phone paired from this invitation waits for its match code: whether it may still be let in. One holder per guest id (pull request #82 review): asked again when the phone is confirmed, so confirming it is no way round the check pairing made.',
      }),
    ),
  }),
  output: Schema.Struct({ guest: Schema.String, thread: Schema.String, expiresAt: Schema.Number, label: Schema.String }),
  error: InviteFailure,
})

/**
 * M58 (VISION §6 item 20): opens one thread to phones asking for View or Comment through the relay, and answers the link
 * that does it, or closes it again. A phone holding the link asks with its own name and role; whoever opened the thread
 * hears of each request in the inbox and in Share, and Approve makes the phone a one-person invitation's guest. With
 * the thread closed, a phone is refused and nothing is raised.
 */
export const invitesAskLink = defineOperation({
  id: 'invites.askLink',
  kind: 'mutation',
  asksAs: 'opens a thread to phones that ask',
  exposure: ['ui'],
  description:
    'Open one thread to phones asking for View or Comment through the relay and return its link (`<relay.appUrl>#…`, no secret in it), or close it with `close`. A phone that opens the link shows two words; each request waits five minutes in the inbox and in `notre invites pending <thread>` for Approve or Deny. Needs the relay with relay.url and relay.appUrl, and the right to share the thread (`threads.share`) or the installation owner. Runs only when the person asked.',
  input: Schema.Struct({
    thread: ThreadRef,
    close: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Stop taking requests: the next phone on the link is refused.' })),
  }),
  output: Schema.Struct({
    thread: Schema.String,
    /** Whether the thread takes requests now. */
    open: Schema.Boolean,
    /** The link a phone opens; null once closed. */
    link: Schema.NullOr(Schema.String),
  }),
  error: InviteFailure,
})

/**
 * Internal (M58): the relay parked a phone's request for a thread; raise it to whoever opened the thread to requests (D143),
 * with the two words and Approve and Deny, while they may still manage it. In-process only, never a tool.
 */
export const invitesRelayAsked = defineOperation({
  id: 'invites.relayAsked',
  kind: 'mutation',
  description: 'In-process: notifies who opened a thread to requests. Runs only when a phone asks through the relay to view or comment on it.',
  input: Schema.Struct({
    id: Schema.String.check(Schema.isMaxLength(100)),
    thread: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    role: Schema.Literals(['viewer', 'commenter']),
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40)),
    matchCode: Schema.String.check(Schema.isMaxLength(100)),
    expiresAt: Schema.Int,
    openedBy: Schema.String.check(Schema.isMaxLength(200)),
  }),
  output: Schema.Struct({ notified: Schema.Boolean }),
  error: InviteFailure,
})

export const operations = [
  invitesCreate,
  invitesList,
  invitesRevoke,
  invitesRemoveGuest,
  invitesAudit,
  invitesNewLink,
  invitesReset,
  invitesPending,
  invitesApprove,
  invitesDeny,
  invitesCode,
  invitesPhoneLink,
  invitesJoinRequested,
  invitesJoinClosed,
  invitesAdmit,
  invitesRelayGuest,
  invitesAskLink,
  invitesRelayAsked,
] as const
