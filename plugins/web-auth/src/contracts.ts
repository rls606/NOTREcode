import { defineOperation } from '@notrecode/kernel/operation'
import { participantKinds } from '@notrecode/kernel/vocabulary'
import { WebUrl } from '@notrecode/runtime-contracts/servers'
import { Schema } from 'effect'

/**
 * The web UI's own credentials (VISION §5.14): a browser never holds `server.tokens` or a long-lived installation
 * secret. A one-time link, carried in the URL fragment so it never reaches a server log or a `Referer`, trades for a
 * revocable session token; the session acts as the participant who minted the link.
 */

const Millis = Schema.Int

const Bounded = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max))

/**
 * `guest:<inviteId>`: the participant prefix one invitation's browser sessions take. The invites plugin owns the id
 * shape; web-auth only numbers the uses, so any guest prefix it names is accepted (and a revoke matches exactly it).
 */
export const GuestPrefix = Schema.String.check(
  Schema.isPattern(/^guest:[a-z0-9_]{1,64}$/u, { message: 'a guest participant prefix, like guest:inv_0123456789abcdef' }),
  Schema.makeFilter(prefix => prefix !== 'guest:chat' || 'guest:chat is reserved for chat guests: pick another invitation id'),
)

/** Who a session speaks for: the id and kind of the participant who minted its sign-in link. */
export const WebParticipant = Schema.Struct({ id: Schema.String, kind: Schema.Literals(participantKinds) })
export type WebParticipant = typeof WebParticipant.Type

/** What a caller may see of one invitation's guest session. Never the token, the code or the address. */
export const WebGuestSession = Schema.Struct({
  participant: WebParticipant,
  createdAt: Millis,
  lastSeenAt: Schema.NullOr(Millis),
  revokedAt: Schema.NullOr(Millis),
  /** When the sharer removed this one guest (its browser cannot rejoin the same link); `null` while it was not. */
  removedAt: Schema.NullOr(Millis),
  /** "Safari on iPhone": a summary of the browser's user agent, never the raw string or an address. */
  device: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type WebGuestSession = typeof WebGuestSession.Type

/** What a caller may see of a session. Never the token, never its hash. */
export const WebSession = Schema.Struct({
  id: Schema.String,
  participant: WebParticipant,
  createdAt: Millis,
  /** Last time the session authenticated a call; `null` until its first call. */
  lastSeenAt: Schema.NullOr(Millis),
  expiresAt: Millis,
  revokedAt: Schema.NullOr(Millis),
  userAgent: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200))),
  address: Schema.NullOr(Schema.String.check(Schema.isMaxLength(100))),
  /** A paired device (Pair a phone): each use pushes its end out, and it has no idle window. */
  paired: Schema.Boolean,
  /**
   * When this session goes idle: its last authenticated call (or creation) plus the configured idle window,
   * after which its token is refused.
   */
  idleAt: Schema.optionalKey(Millis),
  /**
   * The passkey this paired device saved, if any. A synced one lives in the person's passkey account (iCloud Keychain,
   * Google Password Manager), so whoever unlocks that account can recover the device.
   */
  passkey: Schema.optionalKey(Schema.Struct({ savedAt: Millis, lastRecoveredAt: Schema.NullOr(Millis), synced: Schema.Boolean })),
})
export type WebSession = typeof WebSession.Type

/** Why a web call failed. The route answers 401 for every one of these: a browser sees a refusal and its hint. */
export class WebFailure extends Schema.TaggedError<WebFailure>()('WebFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** More requests than one address (5) or the installation (20) may hold at once: the route answers HTTP 429 with the hint. */
export class WebRateLimited extends Schema.TaggedError<WebRateLimited>()('WebRateLimited', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The name a person gives the owner, so the owner knows who is asking. Never a credential. */
const AccessRequesterName = Schema.String.check(Schema.isMaxLength(40))

/**
 * What a access request asks to become, least first (multiplayer D91): `viewer` reads one thread, `commenter` also
 * comments on it, `owner` signs the browser in as the approving owner. View and Comment always name a thread.
 */
export const AccessRequestRole = Schema.Literals(['viewer', 'commenter', 'owner'])
export type AccessRequestRole = typeof AccessRequestRole.Type

/** The order an approval may not climb: the owner grants the role asked or one below it, never one above. */
export const accessRoleRank = { viewer: 0, commenter: 1, owner: 2 } as const satisfies Readonly<Record<AccessRequestRole, number>>

/** A thread id as a pre-auth page may send it: bounded, never checked before the owner decides (no existence oracle). */
export const AccessRequestThread = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100))

/** One pending request as the owner sees it. Never the browser's request id, which only that browser holds. */
export const AccessRequest = Schema.Struct({
  /** The owner-facing handle: what `web.approveAccess` and `web.denyAccess` take, and `notre web requests` prints. */
  id: Schema.String,
  name: Schema.NullOr(AccessRequesterName),
  userAgent: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200))),
  address: Schema.NullOr(Schema.String.check(Schema.isMaxLength(100))),
  /** The host the browser is signing in to, as the request carried it. */
  host: Schema.String,
  /** The two words both screens show, so the owner compares them with the browser before approving. */
  matchCode: Schema.String,
  createdAt: Millis,
  expiresAt: Millis,
  /** What the person asked for; a request made before roles existed reads `owner`, which is what it asked. */
  role: AccessRequestRole,
  /** The one thread a View or Comment request is for (an owner request may name the page it came from); null: none. */
  thread: Schema.NullOr(Schema.String),
  /** That thread's title as the listing owner reads it; absent when the thread is gone or the owner cannot read it. */
  threadTitle: Schema.optionalKey(Schema.String),
})
export type AccessRequest = typeof AccessRequest.Type

/**
 * A pre-auth request asks the installation owner to sign this browser in: `web.requestAccess` returns the browser's own
 * unguessable request id (never stored raw, never listed), and the browser polls `web.requestStatus` with it.
 */
export const webRequestAccess = defineOperation({
  id: 'web.requestAccess',
  kind: 'mutation',
  description:
    'Ask the installation owner to sign this browser in, or to view or comment on one thread: creates one pending request that expires in five minutes, with a two-word match code the owner compares on their screen. A request naming a thread with no role asks to view; view and comment need a thread. The /web/request route calls it as a service, so it is not offered as a tool. Runs only when a visitor asked to sign in.',
  input: Schema.Struct({
    /** What the visitor calls themselves; shown to the owner. */
    name: Schema.optionalKey(AccessRequesterName),
    userAgent: Schema.optionalKey(Bounded(200)),
    address: Schema.optionalKey(Bounded(100)),
    /** The host the browser reached, for "Waiting for the owner to approve on <host>". */
    host: Schema.optionalKey(Bounded(200)),
    /** The thread the page was opened on (`/?thread=<id>`): what a View or Comment request is for. */
    thread: Schema.optionalKey(AccessRequestThread),
    /** What the person asks to become. Default: `viewer` with a thread (least privilege), `owner` without one. */
    role: Schema.optionalKey(AccessRequestRole),
  }),
  output: Schema.Struct({
    /** The browser's own secret: it polls `web.requestStatus` with it and nothing else ever sees it. */
    requestId: Schema.String,
    matchCode: Schema.String,
    host: Schema.String,
    expiresAt: Millis,
    /** What the owner runs on the server: `notre approve <match code>`, never a path (the page is unauthenticated). */
    approveCommand: Schema.String,
    /** The server runs on a non-default home: the owner runs the command as the user and home that run it. */
    otherHome: Schema.Boolean,
  }),
  error: Schema.Union([WebFailure, WebRateLimited]),
})

/** One status answer: pending, approved (the session token, once), denied, expired, or already claimed by another poll. */
const AccessRequestStatus = Schema.Union([
  Schema.TaggedStruct('Pending', {
    matchCode: Schema.String,
    host: Schema.String,
    expiresAt: Millis,
    approveCommand: Schema.String,
    otherHome: Schema.Boolean,
    /** A guest join: the name of the person who shared the link, who lets the browser in. */
    sharer: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct('Approved', {
    token: Schema.String,
    sessionId: Schema.String,
    participant: WebParticipant,
    expiresAt: Millis,
    /** A guest join: the one thread the session reaches, which the page opens. */
    thread: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct('Denied', { sharer: Schema.optionalKey(Schema.String) }),
  Schema.TaggedStruct('Expired', { sharer: Schema.optionalKey(Schema.String) }),
  Schema.TaggedStruct('Used', {}),
])
type AccessRequestStatus = typeof AccessRequestStatus.Type

/** The browser's poll: the session token arrives here, then the page signs in exactly like a redeemed sign-in link. */
export const webRequestStatus = defineOperation({
  id: 'web.requestStatus',
  kind: 'query',
  description:
    'The status of one access request, by the browser’s own request id: pending, approved with the session token (once), denied, expired, or already used. The /web/request/status route calls it as a service, so it is not offered as a tool.',
  input: Schema.Struct({ requestId: Bounded(100) }),
  output: AccessRequestStatus,
  error: WebFailure,
})

/** The pending requests an owner can approve: inside sessions, addresses and match codes, never the browser's request id. */
export const webAccessRequests = defineOperation({
  id: 'web.accessRequests',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The pending access requests: who asks, from which client and address, the two-word match code and when they expire, plus the last request that expired unanswered. Never the browser’s request id. Read-only; the owner compares the match code before approving.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    requests: Schema.Array(AccessRequest),
    /** The newest request that expired with no decision in the last hour: an owner who answers late learns it expired. */
    lastExpired: Schema.NullOr(AccessRequest),
  }),
  error: WebFailure,
})

export const webApproveAccess = defineOperation({
  id: 'web.approveAccess',
  kind: 'mutation',
  personOnly: {
    step: 'answer the access request themselves: `notre approve <match code>`',
    undo: '`notre web revoke <id>`',
    stays: 'another-person',
  },
  exposure: ['admin'],
  description:
    'Approve one pending access request: the browser’s next status poll receives a session token. An owner request acts as the approving owner; a view or comment request becomes a guest of its one thread, listed in that thread’s Share so removing it there ends the session. Grants the role asked unless a lesser one is given; never a greater one. Takes the owner-facing request id, or the two-word match code the waiting page shows, after comparing it with the browser. Refuses a denied or expired request. Runs only when the person asked.',
  input: Schema.Struct({
    id: Bounded(100).annotate({
      description: 'The request id `notre web requests` prints, or the two-word match code the waiting page shows.',
    }),
    as: Schema.optionalKey(
      AccessRequestRole.annotate({
        description:
          'viewer reads the request’s thread, commenter also comments on it, owner signs the browser in as you; at most the role asked (default: the role asked).',
      }),
    ),
  }),
  output: Schema.Struct({ request: AccessRequest, participant: WebParticipant }),
  error: WebFailure,
  /**
   * Admitting a browser decides who it becomes on this installation, so a paired device needs the owner's
   * `devices.pair { approve: true }` grant: the relay guard, the WebMCP deny set and the TUI policy read this flag.
   * `web.denyAccess` grants nothing and stays unflagged.
   */
  approval: true,
})

export const webDenyAccess = defineOperation({
  id: 'web.denyAccess',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Refuse one pending access request, by its id or its two-word match code: the browser’s next status poll says the owner refused, and the request can never be approved afterwards. Runs only when the person asked.',
  input: Schema.Struct({
    id: Bounded(100).annotate({
      description: 'The request id `notre web requests` prints, or the two-word match code the waiting page shows.',
    }),
  }),
  output: Schema.Struct({ request: AccessRequest }),
  error: WebFailure,
})

/**
 * The one answer to "where does the internet reach this server": every place that copies or shows a page address
 * (Share, invitations, sign-in links, thread links) reads it, so a running public URL changes them all at once.
 */
export const webPublicOrigin = defineOperation({
  id: 'web.publicOrigin',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The origin a browser on another machine reaches this server at, or null when it has none: a running public URL (tunnel.start) first, then the `web-auth.publicUrl` setting, then a running `tailscale serve` of this server. Every copied page link (Share, invitations, sign-in links, thread links) is built on it. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    /** `https://box.tail0000.ts.net:8443`, with no trailing slash; null while only this machine can open the page. */
    origin: Schema.NullOr(Schema.String),
  }),
})

/** Where an origin reaches this server from: the internet, the owner's tailnet, or the local network. */
export const OriginReach = Schema.Literals(['internet', 'tailnet', 'lan'])
export type OriginReach = typeof OriginReach.Type

export const ReachableOrigin = Schema.Struct({
  reach: OriginReach,
  /** `https://box.tail0000.ts.net:8444`, `http://192.168.1.44:7340`: no trailing slash, never loopback. */
  origin: Schema.String,
})

/**
 * Every origin another machine opens this server at, best first: the pairing QR picks one, and `enable` names the one-click
 * operation (`tailscale.serve.start`) a plugin offers when a kind is missing.
 */
export const webOrigins = defineOperation({
  id: 'web.origins',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Every origin a phone or another machine opens this server at, best first: the public origin (a tunnel, a Tailscale serve URL, the `web-auth.publicUrl` setting), then the tailnet and local-network addresses the server binds. Never a loopback address. `enable` lists operations a plugin offers to add a missing kind, such as `tailscale.serve.start`. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    origins: Schema.Array(ReachableOrigin),
    enable: Schema.Array(Schema.Struct({ reach: OriginReach, operation: Schema.String })),
  }),
})

/** The pair screen's LAN choice: the press is the owner's consent to listen on the local network. */
export const webListenOnLan = defineOperation({
  id: 'web.listenOnLan',
  kind: 'mutation',
  asksAs: 'makes the server reachable on the local network',
  exposure: ['admin'],
  description:
    'Listen on the local network so a phone on the same Wi-Fi opens this server: sets `server.lan.enabled` in the installation config, then restarts `notre serve` onto the LAN address without interrupting anything. Server tokens stay required on a LAN bind. Runs only when the person asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    /** False when this server already listens on the LAN address. */
    restarted: Schema.Boolean,
  }),
  error: WebFailure,
})

export const webSignIn = defineOperation({
  id: 'web.signIn',
  kind: 'mutation',
  asksAs: 'creates a sign-in link',
  exposure: ['admin'],
  description:
    "Mint a single-use browser sign-in link for this server's web UI: the code lives 10 minutes and is stored only as a hash. Runs only when the person asked.",
  input: Schema.Struct({
    /** How long the link stays redeemable. Default `loginTtlSeconds` (600). */
    ttlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 3_600 }))),
    /** How long the session it trades for lives. Default `sessionDays` (7). */
    sessionDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 }))),
    /** The origin the browser reaches (`https://worker-a.tail1234.ts.net:3000`). Default `publicUrl`, the bound address. */
    origin: Schema.optionalKey(
      WebUrl.annotate({
        description: 'The origin the browser reaches (`https://worker-a.tail1234.ts.net:3000`). Default `publicUrl`, the bound address.',
      }),
    ),
    /**
     * Pair the browser that opens it as a device: it stays signed in until it goes `deviceDays` (90) unused or is
     * revoked, with no idle window of hours. `sessionDays` does not apply to it.
     */
    device: Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'Pair the device that opens it: signed in until revoked or 90 days unused, with no idle window.' }),
    ),
  }),
  output: Schema.Struct({
    /** `<origin>/#join=<code>`: the fragment never reaches a server log or a `Referer`. */
    link: Schema.String,
    /** The link as a Unicode terminal QR code, to scan with a phone. */
    qr: Schema.String,
    expiresAt: Millis,
    /** What a person must fix before the link works, in their terms (an insecure origin, a missing `@ui` exposure). */
    warnings: Schema.Array(Schema.String),
    /** The one warning above that says the link opens over plain HTTP: a page draws it with the press that fixes it. */
    plainHttp: Schema.optionalKey(Schema.String),
  }),
  error: WebFailure,
})

/**
 * A named person's link binds to the first browser that opens it and waits for the sharer: no session yet, so the redeem
 * answers this instead of a token. The browser keeps the request id (it polls `web.requestStatus` with it), the sharer
 * compares the two-word match code and approves or denies. The /web/login route answers it with HTTP 202.
 */
export class GuestWaiting extends Schema.TaggedError<GuestWaiting>()('GuestWaiting', {
  requestId: Schema.String,
  matchCode: Schema.String,
  /** The display name of the person who shared the link: "Waiting for Sam to let you in". */
  sharer: Schema.String,
  expiresAt: Millis,
  thread: Schema.String,
  hint: Schema.String,
}) {}

export const webRedeem = defineOperation({
  id: 'web.redeem',
  kind: 'mutation',
  description:
    'Exchange a one-time sign-in code for a browser session token. The /web/login route calls it; a code works once, expires in ten minutes and is rate limited per address. A named guest link answers GuestWaiting until its sharer approves; a six-character in-person code signs its guest in at once and locks after five wrong tries. Runs only when the person submits a sign-in code.',
  input: Schema.Struct({
    code: Bounded(100),
    userAgent: Schema.optionalKey(Bounded(200)),
    address: Schema.optionalKey(Bounded(100)),
    /** The page's own browser id (`notrecode.device`): a guest removed from a link is refused there from the same browser. */
    browser: Schema.optionalKey(Bounded(128)),
    /** The `Host` the code was presented on: a code minted for another origin is refused, and the session is bound to it. */
    host: Schema.optionalKey(Bounded(255)),
  }),
  output: Schema.Struct({
    token: Schema.String,
    /**
     * The id of the session row just minted: what `web.revoke` and `web.extend` take. The page keeps it, so Settings ›
     * Sessions ends the browser that asks and never another one, and Settings › Session extends that same session
     * without listing every session first.
     */
    sessionId: Schema.String,
    participant: WebParticipant,
    expiresAt: Millis,
    /** A guest session: the one thread it reaches, so a page opened on `/join` knows where to go. */
    thread: Schema.optionalKey(Schema.String),
  }),
  error: Schema.Union([WebFailure, WebRateLimited, GuestWaiting]),
})

export const webResume = defineOperation({
  id: 'web.resume',
  kind: 'mutation',
  description:
    'Answer the live browser session a token names, so a page whose storage was cleared signs back in from its HttpOnly cookie. Runs only when the /web/resume route calls it; a revoked, expired, idle or other-origin token resumes nothing.',
  input: Schema.Struct({
    token: Bounded(100),
    /** The `Host` the cookie came back on: a session bound to another origin resumes nothing. */
    host: Schema.optionalKey(Bounded(255)),
  }),
  output: webRedeem.output,
  error: WebFailure,
})

export const webTailnet = defineOperation({
  id: 'web.tailnet',
  kind: 'mutation',
  description:
    'Sign in, as the installation owner, a browser that opened the page through tailscale serve under a sign-in that `tailnetLogins` lists. Runs only when the /web/tailnet route calls it, after checking that tailscaled carried the request.',
  input: Schema.Struct({
    login: Bounded(200),
    /** The tailnet name the request reached: the session is bound to it. */
    host: Bounded(255),
    userAgent: Schema.optionalKey(Bounded(200)),
    address: Schema.optionalKey(Bounded(100)),
  }),
  output: webRedeem.output,
  error: WebFailure,
})

const Base64Url = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max), Schema.isPattern(/^[A-Za-z0-9_-]+$/u))

/** What `navigator.credentials.create` answered, as the page encodes it: base64url fields, nothing else read. */
export const PasskeyAttestation = Schema.Struct({
  id: Base64Url(1400),
  type: Schema.Literal('public-key'),
  response: Schema.Struct({ clientDataJSON: Base64Url(4096), attestationObject: Base64Url(16384) }),
})
export type PasskeyAttestation = typeof PasskeyAttestation.Type

/** What `navigator.credentials.get` answered: a discoverable passkey always names the user it was made for. */
export const PasskeyAssertion = Schema.Struct({
  id: Base64Url(1400),
  type: Schema.Literal('public-key'),
  response: Schema.Struct({
    clientDataJSON: Base64Url(4096),
    authenticatorData: Base64Url(4096),
    signature: Base64Url(1024),
    userHandle: Base64Url(128),
  }),
})
export type PasskeyAssertion = typeof PasskeyAssertion.Type

/** A paired device's own session, read from its token: only a paired phone saves a passkey for itself. */
const PasskeyDevice = {
  token: Bounded(100),
  host: Bounded(255),
}

export const webPasskeyChallenge = defineOperation({
  id: 'web.passkeyChallenge',
  kind: 'mutation',
  description:
    'Start saving a passkey for the paired device whose session token this is: a single-use challenge for this host that expires in five minutes. Runs only when the /web/passkey/challenge route calls it.',
  input: Schema.Struct(PasskeyDevice),
  output: Schema.Struct({
    challenge: Schema.String,
    rpId: Schema.String,
    userId: Schema.String,
    userName: Schema.String,
    /** The passkeys this device already saved here, so the phone does not save a second one. */
    excludeCredentials: Schema.Array(Schema.String),
  }),
  error: WebFailure,
})

export const webPasskeySave = defineOperation({
  id: 'web.passkeySave',
  kind: 'mutation',
  description:
    'Save the passkey a paired phone just created, after checking it answers this device’s challenge, on this origin, with the person verified. Runs only when the /web/passkey/save route calls it.',
  input: Schema.Struct({ ...PasskeyDevice, origin: Bounded(300), credential: PasskeyAttestation }),
  output: Schema.Struct({ credentialId: Schema.String }),
  error: WebFailure,
})

export const webPasskeyRecoverChallenge = defineOperation({
  id: 'web.passkeyRecoverChallenge',
  kind: 'mutation',
  description:
    'A single-use challenge, for this host and five minutes, that a signed-out phone answers with its passkey. Rate limited per address. Runs only when the /web/passkey/recover/challenge route calls it.',
  input: Schema.Struct({ host: Bounded(255), address: Schema.optionalKey(Bounded(100)) }),
  output: Schema.Struct({ challenge: Schema.String, rpId: Schema.String }),
  error: Schema.Union([WebFailure, WebRateLimited]),
})

export const webPasskeyRecover = defineOperation({
  id: 'web.passkeyRecover',
  kind: 'mutation',
  description:
    'Sign a paired phone back in with the passkey it saved: a fresh paired-device session for the same participant, on this host, ended with the device by one revoke. Runs only when the /web/passkey/recover route calls it.',
  input: Schema.Struct({
    host: Bounded(255),
    origin: Bounded(300),
    credential: PasskeyAssertion,
    userAgent: Schema.optionalKey(Bounded(200)),
    address: Schema.optionalKey(Bounded(100)),
  }),
  output: webRedeem.output,
  error: Schema.Union([WebFailure, WebRateLimited]),
})

/**
 * The invitation's browser link: one code, `maxUses` sessions, each the next `guest:<inviteId>:<n>` and each carrying the
 * `@guest` ceiling, so the members thread rule and the operation family both have to allow the call. The invites plugin
 * calls it after sharing the thread; Internal, never a tool.
 */
export const webGuestSignIn = defineOperation({
  id: 'web.guestSignIn',
  kind: 'mutation',
  description:
    "Mint a browser invitation link for one thread's guests: each use signs in the next guest:<inviteId>:<n> session, capped by maxUses, expiring, and the session credential carries the @guest ceiling. It answers only a caller who may share that thread; the invites plugin calls it; the code is stored only as a hash. Runs only when the person asked.",
  input: Schema.Struct({
    /** `guest:<inviteId>`: the participant prefix this invitation's sessions take. */
    prefix: GuestPrefix,
    /** The ceiling the session credential carries: `@guest`, never a wider group. */
    ceiling: Schema.Literal('@guest'),
    /** How many browser sessions one code signs in (1–50). */
    maxUses: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
    /** How long the link stays redeemable (5 minutes to 7 days). */
    ttlSeconds: Schema.Int.check(Schema.isBetween({ minimum: 300, maximum: 604_800 })),
    /** The one thread the invitation was shared with: the page opens it after signing in. */
    thread: Bounded(200),
    /** The origin the browser reaches, under the same rules as `web.signIn`. */
    origin: Schema.optionalKey(WebUrl),
    /** Each browser waits for the sharer's approval instead of signing in immediately. */
    approval: Schema.optionalKey(Schema.Boolean),
    /** A shared link cannot be converted into a personal in-person code. */
    shared: Schema.optionalKey(Schema.Boolean),
    /** Who shared it, by display name, for the waiting page and the "already used" answer. */
    sharer: Schema.optionalKey(Bounded(100)),
  }),
  output: Schema.Struct({
    /** `<origin>/?thread=<id>#join=<code>`: the fragment never reaches a server log or a `Referer`. */
    link: Schema.String,
    expiresAt: Millis,
    warnings: Schema.Array(Schema.String),
  }),
  error: WebFailure,
})

/**
 * Who signed in through one invitation, or through a page of them: the sessions each prefix minted, revoked ones
 * included. Never a token or address. `prefixes` is one call for a whole invitations list (PR #82 review: one call per
 * row made the list N+1); each session's participant id names the prefix it belongs to.
 */
export const webGuestSessions = defineOperation({
  id: 'web.guestSessions',
  kind: 'query',
  description:
    'The browser sessions one invitation minted, by its guest prefix, or those of up to 500 invitations at once by `prefixes`: who, when it first signed in and when it was last seen, revoked or not. Never a token, a code or an address. It answers only for invitations whose thread the caller may share; the invites plugin reads it.',
  input: Schema.Struct({
    prefix: Schema.optionalKey(GuestPrefix),
    prefixes: Schema.optionalKey(Schema.Array(GuestPrefix).check(Schema.isMaxLength(500))),
  }),
  output: Schema.Struct({
    sessions: Schema.Array(WebGuestSession),
    /** Uses of shared links requiring approval include waiting and refused browsers, even when no session exists. */
    uses: Schema.optionalKey(Schema.Array(Schema.Struct({ prefix: GuestPrefix, uses: Schema.Int }))),
  }),
  error: WebFailure,
})

/** Stop an invitation and, unless the caller keeps existing guests, end their sessions too. */
/**
 * Share's New link (plans/work/instance-invites.md IF9, line ^tr4pxn8c): the invitation's live link gets a new code in
 * place, so the old link stops working while the uses already spent, the guests already in and the expiry stay. Opening
 * or reading the sheet never calls it. Internal, never a tool.
 */
export const webGuestRelink = defineOperation({
  id: 'web.guestRelink',
  kind: 'mutation',
  // The link it returns signs a browser in: for the caller alone, never a trigger's event.
  confidential: true,
  description:
    "Give one invitation's live link a new code: the old link stops working at once, while the uses already spent, the guests already in and the expiry stay. Null when the invitation has no live link (used up, revoked or expired). It answers only a caller who may share the invitation's thread; the invites plugin calls it for Share's New link. Runs only when the person asked.",
  input: Schema.Struct({
    prefix: GuestPrefix,
    /** The origin the browser reaches, under the same rules as `web.signIn`. */
    origin: Schema.optionalKey(WebUrl),
  }),
  output: Schema.Struct({
    /** `<origin>/?thread=<id>#join=<code>`, or null when no live link was left to renew. */
    link: Schema.NullOr(Schema.String),
    warnings: Schema.Array(Schema.String),
  }),
  error: WebFailure,
})

export const webGuestRevoke = defineOperation({
  id: 'web.guestRevoke',
  kind: 'mutation',
  description:
    "End an invitation's unused links and waiting requests. Also end existing sessions unless stopOnly is true. Only a caller who may share the thread may do this. Runs only when the person asked.",
  input: Schema.Struct({ prefix: GuestPrefix, stopOnly: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ logins: Schema.Int, sessions: Schema.Int }),
  error: WebFailure,
})

export const webGuestRemove = defineOperation({
  id: 'web.guestRemove',
  kind: 'mutation',
  description:
    "End one guest of an invitation and keep its link live for the others: that guest's next call is refused, and its browser cannot sign in with the same link again. It answers only a caller who may share the invitation's thread; the invites plugin calls it. Runs only when the person asked.",
  input: Schema.Struct({
    prefix: GuestPrefix,
    /** The guest to remove, `<prefix>:<n>` as `web.guestSessions` lists it. */
    participant: Bounded(100),
  }),
  output: Schema.Struct({ sessions: Schema.Int }),
  error: WebFailure,
})

/** One browser waiting on an invitation: what the sharer compares before letting it in. Never the request id or an address. */
export const GuestJoin = Schema.Struct({
  id: Schema.String,
  prefix: Schema.String,
  matchCode: Schema.String,
  device: Schema.NullOr(Schema.String),
  createdAt: Millis,
  expiresAt: Millis,
})
export type GuestJoin = typeof GuestJoin.Type

/** The browsers waiting on some invitations' links, by guest prefix. The invites plugin reads it; Internal, never a tool. */
export const webGuestRequests = defineOperation({
  id: 'web.guestRequests',
  kind: 'query',
  description:
    'The browsers waiting for their sharer on invitation links, by guest prefix: the match code, a device summary and the expiry. Never a request id or an address. It answers only for invitations whose thread the caller may share; the invites plugin reads it.',
  input: Schema.Struct({ prefixes: Schema.Array(GuestPrefix).check(Schema.isMaxLength(500)) }),
  output: Schema.Struct({ requests: Schema.Array(GuestJoin) }),
  error: WebFailure,
})

/** The sharer's decision on one waiting browser. It checks that the caller may share the thread; the invites plugin calls it. */
export const webGuestDecide = defineOperation({
  id: 'web.guestDecide',
  kind: 'mutation',
  personOnly: {
    step: 'approve or deny the guest in Share, after comparing the words',
    undo: 'the guest asks again from the invitation link',
    stays: 'another-person',
  },
  description:
    "Approve or deny one browser waiting on an invitation link, by its id or match code: only a pending, unexpired join changes. Only a person decides it, also in full access, because it lets a guest in; it answers only a person who may share the invitation's thread. The invites plugin calls it. Runs only when the person asked.",
  input: Schema.Struct({ prefix: GuestPrefix, id: Bounded(100), decision: Schema.Literals(['approve', 'deny']) }),
  output: Schema.Struct({ request: GuestJoin, decision: Schema.Literals(['approve', 'deny']) }),
  error: WebFailure,
})

/**
 * The in-person code: six characters of a 32-symbol alphabet, single use, fifteen minutes, stored hashed. Whoever types
 * it on `<origin>/join` takes the invitation's next use with no separate approval: the sharer showing it is the approval.
 */
export const webGuestCode = defineOperation({
  id: 'web.guestCode',
  kind: 'mutation',
  personOnly: {
    step: 'show the code in Share',
    undo: 'the code expires after fifteen minutes, or a new one replaces it',
    stays: 'another-person',
  },
  description:
    "Mint a six-character in-person code for one invitation's unused link: single use, fifteen minutes, stored only as a hash, replacing any earlier code. Only a person mints it, also in full access, because the code lets a browser in; it answers only a caller who may share the invitation's thread. The invites plugin calls it. Runs only when the person asked.",
  input: Schema.Struct({ prefix: GuestPrefix }),
  output: Schema.Struct({ code: Schema.String, expiresAt: Millis }),
  error: WebFailure,
})

/** The members invitation id a member link names: what `members.invite` mints and `members.admit` reads. */
const MemberInvitation = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/u, { message: 'a members invitation id (see notre members invitations <org>)' }),
)

/** The participant prefix a member invitation's links and waiting browsers are filed under. */
export const memberPrefixOf = (invitation: string) => `member:${invitation}`

/** A members invitation's link: each browser waits for the installation owner, then joins as a new person. Internal. */
export const webMemberSignIn = defineOperation({
  id: 'web.memberSignIn',
  kind: 'mutation',
  description:
    "Mint the browser link of one members invitation: each browser that opens it waits with two match words until the installation owner approves it, then joins as a new person:<id> through members.admit and gets that person's session. members.invite calls it; the code is stored only as a hash. Runs only when the person asked.",
  input: Schema.Struct({
    invitation: MemberInvitation,
    /** How many browsers may ask to join through it (1–10), like the invitation's uses. */
    maxUses: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
    /** How long the link stays redeemable (1 hour to 30 days), like the invitation. */
    ttlSeconds: Schema.Int.check(Schema.isBetween({ minimum: 3600, maximum: 2_592_000 })),
    origin: Schema.optionalKey(WebUrl),
    /** Who invited, by display name, for the waiting page. */
    sharer: Schema.optionalKey(Bounded(100)),
  }),
  output: Schema.Struct({
    /** `<origin>/#join=<code>`: the fragment never reaches a server log or a `Referer`. */
    link: Schema.String,
    expiresAt: Millis,
    warnings: Schema.Array(Schema.String),
  }),
  error: WebFailure,
})

/** The browsers waiting to join through members invitations. Installation owner only; members.joins reads it. */
export const webMemberRequests = defineOperation({
  id: 'web.memberRequests',
  kind: 'query',
  description:
    'The browsers waiting to join through members invitation links: the match words, a device summary and the expiry, with the invitation in `prefix` (member:<invitation>). Never a request id or an address. Installation owner only; members.joins reads it.',
  input: Schema.Struct({}),
  output: Schema.Struct({ requests: Schema.Array(GuestJoin) }),
  error: WebFailure,
})

/** Let one waiting browser join, or turn it away. A person who owns the installation only; members.joinDecide calls it. */
export const webMemberDecide = defineOperation({
  id: 'web.memberDecide',
  kind: 'mutation',
  personOnly: {
    step: 'approve or deny the browser in Members, after comparing the two match words, or with `notre members join-decide <words> --decision approve`',
    undo: 'remove the new member with `notre members remove`',
    stays: 'another-person',
  },
  description:
    'Approve or deny one browser waiting to join through a members invitation link, by its id or match words: only a pending, unexpired request changes. Only a person decides it, also in full access, because it lets someone join; it answers only the installation owner. members.joinDecide calls it. Runs only when the person asked.',
  input: Schema.Struct({ id: Bounded(100), decision: Schema.Literals(['approve', 'deny']) }),
  output: Schema.Struct({ request: GuestJoin, decision: Schema.Literals(['approve', 'deny']) }),
  error: WebFailure,
})

/**
 * IF8 "Ask for a one-time code": a six-character code for one members invitation's link, typed at `<origin>/join`. The
 * installation owner showing or sending it is the approval, so the typist joins at once as a new person. Internal.
 */
export const webMemberCode = defineOperation({
  id: 'web.memberCode',
  kind: 'mutation',
  personOnly: {
    step: 'show the code in Settings › Members, or with `notre members code`',
    undo: 'the code expires after fifteen minutes, or a new one replaces it',
    stays: 'another-person',
  },
  // The code it returns is for the caller alone: an observer (a trigger's event) learns only that it ran.
  confidential: true,
  description:
    "Mint a six-character one-time code for one members invitation's live link: typed at <origin>/join it joins the typist at once as a new person:<id> (the installation owner handing it over is the approval). Single use, fifteen minutes, stored only as a hash, replacing any earlier code. Only a person mints it, also in full access, because the code lets someone in; it answers only the installation owner. members.code calls it. Runs only when the person asked.",
  input: Schema.Struct({ invitation: MemberInvitation }),
  output: Schema.Struct({ code: Schema.String, expiresAt: Millis }),
  error: WebFailure,
})

/** How a passphrase is made: list words (the default) or digits like a PIN. */
const MemberPassphraseFormat = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('words'), length: Schema.Int.check(Schema.isBetween({ minimum: 4, maximum: 10 })) }),
  Schema.Struct({ kind: Schema.Literal('digits'), length: Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 16 })) }),
]).annotate({
  description:
    "How the passphrase is made: `words` (4 to 10 words of a public list, 6 by default) or `digits` like a PIN (10 to 16). Digits need at least 10: a wrong one is slowed only by the installation-wide limit of 30 tries a minute, so over a link's 30 days fewer digits could be guessed.",
})

/**
 * IF9–IF10: the passphrase of one members invitation, typed at `<origin>/join` like a Wi-Fi password. Typing it only asks
 * to join: the browser waits with two match words until the installation owner approves. Each call makes a new one and
 * turns away the browsers still waiting on the invitation; people who already joined stay. Internal.
 */
export const webMemberPassphrase = defineOperation({
  id: 'web.memberPassphrase',
  kind: 'mutation',
  personOnly: {
    step: 'make the passphrase in Settings › Members, or with `notre members passphrase`',
    undo: 'make another passphrase, which replaces it, or stop the invitation with `notre members uninvite`',
    stays: 'another-person',
  },
  // The code it returns is for the caller alone: an observer (a trigger's event) learns only that it ran.
  confidential: true,
  description:
    'Make a new passphrase (six words unless `format` says otherwise) for one members invitation: typed at <origin>/join it asks to join, and the installation owner still approves each browser. Shown once, stored only as a slow hash; making another replaces it and turns away the browsers still waiting on that invitation, never the people who joined. Only a person makes it, also in full access, because it opens a way in; it answers only the installation owner. members.passphrase calls it. Runs only when the person asked.',
  input: Schema.Struct({
    invitation: MemberInvitation,
    /** How long the passphrase works (1 hour to 30 days), like the invitation. */
    ttlSeconds: Schema.Int.check(Schema.isBetween({ minimum: 3600, maximum: 2_592_000 })),
    format: Schema.optionalKey(MemberPassphraseFormat),
    origin: Schema.optionalKey(WebUrl),
    sharer: Schema.optionalKey(Bounded(100)),
  }),
  output: Schema.Struct({
    passphrase: Schema.String,
    /** Where to type it: `<origin>/join`. */
    joinUrl: Schema.String,
    expiresAt: Millis,
    /** How many waiting browsers the new passphrase turned away. */
    cancelled: Schema.Int,
  }),
  error: WebFailure,
})

/** Stop a members invitation's link and its waiting browsers. members.uninvite calls it. */
export const webMemberRevoke = defineOperation({
  id: 'web.memberRevoke',
  kind: 'mutation',
  description:
    "End a members invitation's unused link and turn away the browsers still waiting on it; people who already joined keep their sessions (members.uninvite with removeJoined signs them out). members.uninvite calls it. Runs only when the person asked.",
  input: Schema.Struct({ invitation: MemberInvitation }),
  output: Schema.Struct({ logins: Schema.Int }),
  error: WebFailure,
})

/** Sign one person out everywhere. The members plugin calls it when that person no longer belongs anywhere. */
export const webParticipantRevoke = defineOperation({
  id: 'web.participantRevoke',
  kind: 'mutation',
  description:
    'End every browser session and unused sign-in link of one person, and revoke their passkeys: their next call is refused, and no passkey of theirs signs back in. members.remove calls it once the person belongs to no organization or project. Runs only when the person asked.',
  input: Schema.Struct({ participant: Bounded(200) }),
  output: Schema.Struct({ logins: Schema.Int, sessions: Schema.Int, passkeys: Schema.Int }),
  error: WebFailure,
})

export const webSessions = defineOperation({
  id: 'web.sessions',
  kind: 'query',
  exposure: ['admin'],
  description: 'The browser sessions minted from sign-in links: who, from where, when last seen, revoked or not. Never returns a token. Read-only.',
  input: Schema.Struct({ includeRevoked: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Also list the sessions already revoked.' })) }),
  output: Schema.Struct({ sessions: Schema.Array(WebSession) }),
  error: WebFailure,
})

export const webRevoke = defineOperation({
  id: 'web.revoke',
  kind: 'mutation',
  exposure: ['admin'],
  description: 'Sign out a browser. It will need a new link to sign in again: run notre web sign-in on the server. Runs only when the person asked.',
  input: Schema.Struct({
    id: Bounded(100).annotate({ description: 'The browser session id `notre web sessions` lists, or the session this browser signed in with.' }),
    confirm: Schema.Literal(true),
  }),
  output: WebSession,
  error: WebFailure,
})

export const webPasskeyRemove = defineOperation({
  id: 'web.passkeyRemove',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Remove the passkey a paired device saved, and nothing else: the device stays signed in, but cannot recover with that passkey once its session ends. Runs only when the person asked.',
  input: Schema.Struct({
    id: Bounded(100).annotate({ description: 'The paired device’s session id, as `notre web sessions` lists it.' }),
    confirm: Schema.Literal(true),
  }),
  output: Schema.Struct({ removed: Schema.Int }),
  error: WebFailure,
})

/**
 * A session's lifetime is not fixed at minting: a long day, an overnight run, or an agent working past the expiry needs
 * more, and a person may grant it without minting a link nobody is watching for. The ceiling is the server's, not the
 * caller's: past `plugins.builtin.web-auth.config.sessionMaxDays` from the session's creation the call needs a person.
 */
export const webExtend = defineOperation({
  id: 'web.extend',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Push a browser session’s expiry out to `days` from now, never backwards: a revoked or expired session cannot be extended. Past plugins.builtin.web-auth.config.sessionMaxDays (default 7) since the session was created, the call needs a person to approve it. Runs only when the person asked.',
  input: Schema.Struct({
    /** The session id `web.sessions` lists (`notre web sessions`), or the one this browser signed in with. */
    id: Bounded(100).annotate({ description: 'The session id `notre web sessions` lists, or the one this browser signed in with.' }),
    /** How much longer the session should live, measured from now (1–365 days). */
    days: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 })).annotate({
      description: 'How much longer the session should live, measured from now (1–365 days).',
    }),
  }),
  output: WebSession,
  error: WebFailure,
})

/** The phone this page runs on: the token it holds and the host it reached, like every sign-in route. */
const PinDevice = { token: Bounded(100), host: Bounded(255) }

/** Four digits. The refusal names the rule, never what was typed. */
export const PhonePinCode = Schema.String.check(Schema.isPattern(/^[0-9]{4}$/u, { message: 'a PIN of exactly four digits' }))

/** Minutes a phone may sit unused before it locks: one minute to a day. */
export const PhonePinMinutes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1440 }))

/** Durations, never moments: the phone's clock may differ from the server's. */
export const PhonePinStatus = Schema.Struct({
  /** False on a guest's session, which has no PIN. */
  offered: Schema.Boolean,
  /** This session is a phone or tablet: the PIN locks it. */
  phone: Schema.Boolean,
  configured: Schema.Boolean,
  locked: Schema.Boolean,
  afterMinutes: PhonePinMinutes,
  /** How long until this phone locks if nobody touches it; null when it never does. */
  locksInMillis: Schema.NullOr(Schema.Int),
  /** How long wrong PINs make the next one wait; 0 when it may be typed now. */
  retryInMillis: Schema.Int,
})
export type PhonePinStatus = typeof PhonePinStatus.Type

/** The phone lock refused: a wrong PIN, too many of them, or a change this device may not make. The session stands. */
export class PhonePinRefused extends Schema.TaggedError<PhonePinRefused>()('PhonePinRefused', {
  message: Schema.String,
  hint: Schema.String,
  retryInMillis: Schema.Int,
}) {}

const phonePinError = Schema.Union([WebFailure, PhonePinRefused])

export const webPinStatus = defineOperation({
  id: 'web.pinStatus',
  kind: 'mutation',
  description: 'Whether this browser session has the phone lock, and whether it is locked now. Runs only when the /web/pin/status route calls it.',
  /** `touch`: the page runs on a touch device whose user agent reads as a computer. It only ever adds the lock. */
  input: Schema.Struct({ ...PinDevice, touch: Schema.optionalKey(Schema.Boolean) }),
  output: PhonePinStatus,
  error: WebFailure,
})

export const webPinSave = defineOperation({
  id: 'web.pinSave',
  kind: 'mutation',
  description:
    'Set the phone PIN or the minutes before a phone locks, for every phone of the signed-in person. A phone types the current PIN first; a desktop browser does not. Runs only when the /web/pin/save route calls it.',
  input: Schema.Struct({
    ...PinDevice,
    pin: Schema.optionalKey(PhonePinCode),
    afterMinutes: Schema.optionalKey(PhonePinMinutes),
    current: Schema.optionalKey(PhonePinCode),
  }),
  output: PhonePinStatus,
  error: phonePinError,
})

export const webPinClear = defineOperation({
  id: 'web.pinClear',
  kind: 'mutation',
  description: 'Turn the phone lock off from the page. A phone types the current PIN first. Runs only when the /web/pin/clear route calls it.',
  input: Schema.Struct({ ...PinDevice, current: Schema.optionalKey(PhonePinCode) }),
  output: PhonePinStatus,
  error: phonePinError,
})

export const webPinUnlock = defineOperation({
  id: 'web.pinUnlock',
  kind: 'mutation',
  description: 'Unlock this phone with its PIN. Wrong PINs make the next one wait. Runs only when the /web/pin/unlock route calls it.',
  input: Schema.Struct({ ...PinDevice, pin: PhonePinCode }),
  output: PhonePinStatus,
  error: phonePinError,
})

export const webPinActivity = defineOperation({
  id: 'web.pinActivity',
  kind: 'mutation',
  description:
    'A person touched this phone, so its lock moves back; or lock it now. A locked phone stays locked. Runs only when the /web/pin/activity route calls it.',
  input: Schema.Struct({
    ...PinDevice,
    /** How long ago the last touch was. */
    idleMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60_000 }))),
    lock: Schema.optionalKey(Schema.Boolean),
  }),
  output: PhonePinStatus,
  error: WebFailure,
})

export const webPinRemove = defineOperation({
  id: 'web.pinRemove',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Remove a person’s phone PIN, for one who forgot it: their phones unlock and stop locking until they set a new one. Your own, or anyone’s for the installation owner. Runs only when the person asked.',
  input: Schema.Struct({
    participant: Schema.optionalKey(Bounded(200)).annotate({ description: 'Whose PIN; yours when omitted.' }),
    confirm: Schema.Literal(true),
  }),
  output: Schema.Struct({ participant: Schema.String, removed: Schema.Boolean }),
  error: WebFailure,
})

export const operations = [
  webSignIn,
  webRedeem,
  webResume,
  webTailnet,
  webPasskeyChallenge,
  webPasskeySave,
  webPasskeyRecoverChallenge,
  webPasskeyRecover,
  webPasskeyRemove,
  webPinStatus,
  webPinSave,
  webPinClear,
  webPinUnlock,
  webPinActivity,
  webPinRemove,
  webSessions,
  webRevoke,
  webExtend,
  webGuestSignIn,
  webGuestRelink,
  webGuestSessions,
  webGuestRevoke,
  webGuestRemove,
  webGuestRequests,
  webGuestDecide,
  webGuestCode,
  webParticipantRevoke,
  webMemberSignIn,
  webMemberRequests,
  webMemberDecide,
  webMemberRevoke,
  webMemberCode,
  webMemberPassphrase,
  webRequestAccess,
  webRequestStatus,
  webAccessRequests,
  webApproveAccess,
  webDenyAccess,
  webPublicOrigin,
  webOrigins,
  webListenOnLan,
] as const

/** The two words both ends of a pairing compare, here so the relay's channel reads them without loading web-auth's runtime. */
export { wordCodeOf } from './match-words.ts'
