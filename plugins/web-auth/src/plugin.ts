import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { Participants, CallerGrant, CallerSession, CurrentInvocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { NotificationKinds } from '@notrecode/runtime-contracts/notifications'
import { serveRestart } from '@notrecode/runtime-contracts/serve-restart'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { Clock, Effect, Option, Schema, Semaphore } from 'effect'
import { Base64Url } from 'effect/encoding'
import { SqlClient } from 'effect/sql'
import { renderUnicodeCompact } from 'uqr'
import {
  type AccessRequest,
  type AccessRequestRole,
  accessRoleRank,
  GuestWaiting,
  WebFailure,
  WebRateLimited,
  type WebParticipant,
  webAccessRequests,
  webApproveAccess,
  webDenyAccess,
  webExtend,
  webListenOnLan,
  webPublicOrigin,
  webGuestCode,
  webGuestDecide,
  webOrigins,
  type OriginReach,
  webGuestSignIn,
  webGuestRelink,
  webGuestRemove,
  webGuestRequests,
  webGuestRevoke,
  webParticipantRevoke,
  memberPrefixOf,
  webMemberDecide,
  webMemberSignIn,
  webMemberRequests,
  webMemberRevoke,
  webMemberCode,
  webMemberPassphrase,
  webGuestSessions,
  webSignIn,
  webRedeem,
  webResume,
  webTailnet,
  webPasskeyChallenge,
  webPasskeyRecover,
  webPasskeyRecoverChallenge,
  webPasskeyRemove,
  webPasskeySave,
  webPinActivity,
  webPinClear,
  webPinRemove,
  webPinSave,
  webPinStatus,
  webPinUnlock,
  webRequestAccess,
  webRequestStatus,
  webRevoke,
  webSessions,
} from './contracts.ts'
import { resolveWebAuthOptions, WebAuthOptions, type WebAuthOptions as WebAuthSettings } from './settings.ts'
import { liveSession, WebSessions } from './resolver.ts'
import { Passphrase, wordCodeOf as wordCode } from './match-words.ts'
import {
  webAccessActions,
  webAccessDedupeKey,
  webAccessProducer,
  webAccessRequestKind,
  webMemberJoinActions,
  webMemberJoinDedupeKey,
  webMemberJoinKind,
} from './notification.ts'
import { makePasskeys } from './passkey.ts'
import { limitKey } from './client-address.ts'
import { makePasswords, makePhonePins } from './phone-pin.ts'
import { deviceOf } from './device.ts'
import { joinParticipantOf, makeGuestJoinStore } from './guest-joins.ts'
import { makeGuestLinkStore } from './guest-links.ts'
import { callerIsOwner, callerMayShare, callersLinks } from './thread-sharer.ts'
import { type Consumed, makeWebStore, migrationLedger, migrations } from './store.ts'
import {
  accessRequestsPanel,
  browsersSettingsSection,
  pairPhoneLauncher,
  pairPhonePanel,
  phoneLockSettingsSection,
  signOutTimerSettingsSection,
} from './ui-metadata.ts'

/** `plugins.builtin.web-auth.config` plus the seams the host and a test inject. */
export interface WebAuthPluginOptions extends WebAuthSettings {
  /** Test and host injection: a fixed or virtual clock. Omitted uses `Clock.currentTimeMillis`. */
  readonly now?: Effect.Effect<number> | undefined
  /**
   * The address the server actually bound (`host:port`), read at call time: the server binds after the plugins load,
   * and re-binds when `server.host`/`server.port` change.
   */
  readonly address?: Effect.Effect<Option.Option<string>> | undefined
  /**
   * `server.host`, `server.port` and `server.lan`, read at call time: the last fallback when the bound address is unknown,
   * and whether the owner turned LAN listening on (plain http to a Wi-Fi address is then accepted, with its warning).
   */
  readonly server?:
    | Effect.Effect<{
        readonly host: string
        readonly port: number
        readonly lan?: { readonly enabled: boolean; readonly host: string } | undefined
      }>
    | undefined
  /** This machine's interface addresses (`Host.networkAddresses`), read only for a wildcard bind. Omitted: none. */
  readonly networkAddresses?:
    | Effect.Effect<ReadonlyArray<{ readonly address: string; readonly family: 'IPv4' | 'IPv6'; readonly internal: boolean }>>
    | undefined
  /** The server's exposure (`server.expose` + `@default`), for the missing-`@ui` warning. Omitted means unknown. */
  readonly exposure?: Effect.Effect<ReadonlyArray<string>> | undefined
  /**
   * The installation owner's credential, when `notre serve` minted it on a loopback or tailnet bind with the built-in
   * exposure: the owner's browser sessions reach `@ui` anyway, so their links carry no missing-`@ui` warning.
   */
  readonly owner?: { readonly participantId: string } | undefined
  /**
   * The installation owner the served page notifies, when the host knows it (its configured participant). Omitted: a
   * request records no inbox row and only `notre web requests` shows it.
   */
  readonly ownerParticipant?: Participant | undefined
  /**
   * What a shell on the server types to reach this installation (`notre`, or `NOTRECODE_HOME=<home> notre` for a non-default
   * home). The owner's inbox notification names it in full; the unauthenticated waiting page shows only
   * `notre approve <match code>` and whether the home differs, never the path. Omitted: `notre`.
   */
  readonly notreCommand?: string | undefined
}

const tokenPrefix = 'mws_'
const rateWindowMillis = 60_000
const failedRedeemsPerMinute = 20
const dayMillis = 24 * 60 * 60 * 1000
const qrOptions = { ecc: 'M', border: 2 } as const
const exposeHint = 'Run `notre config set server.expose \'["@default","@ui"]\'` so the served page can call the UI operations.'

const failure = (message: string, hint: string) => new WebFailure({ message, hint })

/** Crockford base32: the owner types the request id, so I/L and O/U never look like 1/0. */
const accessAlphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

const accessCode = (bytes: Uint8Array): string => {
  const chars = [...bytes].map(byte => accessAlphabet[byte % accessAlphabet.length] ?? '0')
  return `${chars.slice(0, 5).join('')}-${chars.slice(5).join('')}`
}

/** Lowercase hex: a `person:` id takes only `[a-z0-9_-]`, which Base64Url's capitals break. */
const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')

const isMemberPrefix = (prefix: string | null): boolean => prefix !== null && prefix.startsWith(memberPrefixOf(''))

const wildcardHosts = new Set(['', '0.0.0.0', '::', '[::]'])

/** `[::1]:8080` → `::1`; `127.0.0.1:8080` → `127.0.0.1`; `host` stays itself. */
const hostOf = (address: string): string => {
  if (address.startsWith('[')) {
    const end = address.indexOf(']')
    return end === -1 ? address : address.slice(1, end)
  }
  const at = address.lastIndexOf(':')
  return at === -1 ? address : address.slice(0, at)
}

const loopback = (host: string): boolean => host === 'localhost' || host === '::1' || host.startsWith('127.')

/** A tailnet origin (100.64.0.0/10, `fd7a:115c:a1e0::/48` or a `*.ts.net` name): plain http is the norm there. */
const tailnet = (host: string): boolean => {
  if (host.endsWith('.ts.net')) return true
  if (host.startsWith('fd7a:115c:a1e0:')) return true
  const octets = /^(\d{1,3})\.(\d{1,3})\./u.exec(host)
  return octets !== null && octets[1] === '100' && Number(octets[2]) >= 64 && Number(octets[2]) <= 127
}

/** RFC 1918 and `.local` names: a phone on the same Wi-Fi reaches them, nobody else does. */
const localNetwork = (host: string): boolean => {
  if (host.endsWith('.local')) return true
  const octets = /^(\d{1,3})\.(\d{1,3})\./u.exec(host)
  if (octets === null) return false
  const [first, second] = [Number(octets[1]), Number(octets[2])]
  return first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31)
}

const reachOf = (origin: string): OriginReach => {
  const host = new URL(origin).hostname
  return tailnet(host) ? 'tailnet' : localNetwork(host) ? 'lan' : 'internet'
}

/** Best first: the internet, the tailnet, then the local network; one entry per origin. */
const reachOrder: ReadonlyArray<OriginReach> = ['internet', 'tailnet', 'lan']

const namedInsecureOrigin = (url: URL, allow: ReadonlyArray<string>): boolean =>
  allow.some(entry => {
    const candidate = entry.trim().toLowerCase()
    return candidate !== '' && (candidate === url.host.toLowerCase() || candidate === url.hostname.toLowerCase())
  })

const plainHttpRefusal = (url: URL) =>
  failure(
    `${url.origin} is plain HTTP outside loopback and the tailnet, so the sign-in code and then the session token would travel in the clear`,
    'Serve https, or name this origin in plugins.builtin.web-auth.config.allowInsecureOrigins (a LAN address, on a network you trust).',
  )

const insecureWarning = (url: URL) =>
  `plain HTTP over ${url.host}: the session token travels in the clear and the page shows a warning bar. Serve https (set plugins.builtin.web-auth.config.publicUrl) when you can.`

const unpairedWarning = (origin: string) =>
  `not paired over ${new URL(origin).host}: plain HTTP would carry a long-lived token in the clear, so this device gets an ordinary browser session that signs out when idle. Pair it over Tailscale or https to keep it signed in.`

const wildcardRefusal = () =>
  failure(
    'the server bound a wildcard address (0.0.0.0 or ::), which is not an origin a browser can open',
    "Pass --origin http://<this machine's address>:<port>, or set plugins.builtin.web-auth.config.publicUrl.",
  )

/** The URL a browser will use, normalized to its origin, with the warning its scheme earned. */
const resolveOrigin = Effect.fn('origin resolve')(function* (
  origin: string,
  allowInsecure: { readonly origins: ReadonlyArray<string>; readonly lan: boolean },
): Effect.fn.Return<{ readonly origin: string; readonly clear: boolean; readonly warnings: ReadonlyArray<string> }, WebFailure> {
  const url = yield* Effect.try({
    try: () => new URL(origin),
    catch: cause =>
      failure(
        `the origin ${origin} is not a URL: ${cause instanceof Error ? cause.message : String(cause)}`,
        'Pass an http(s) URL, like https://worker-a.tail1234.ts.net:3000.',
      ),
  })
  const accepted = (warnings: ReadonlyArray<string>, clear = false) => ({ origin: url.origin, clear, warnings })
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return yield* failure(`the origin ${origin} is not an http(s) URL`, 'Pass an http(s) URL, like https://worker-a.tail1234.ts.net:3000.')
  if (url.protocol === 'https:') return accepted([])
  if (loopback(url.hostname) || tailnet(url.hostname)) return accepted([])
  if (namedInsecureOrigin(url, allowInsecure.origins) || (allowInsecure.lan && localNetwork(url.hostname))) return accepted([insecureWarning(url)], true)
  return yield* plainHttpRefusal(url)
})

/** One rate-limit window: the timestamps inside it, newest last. */
const withinWindow = (times: ReadonlyArray<number>, now: number, window: number): ReadonlyArray<number> => times.filter(time => now - time < window)

/** Bounded maps: a caller that never returns cannot grow the process. Past this many keys, the oldest go first. */
const maxTracked = 10_000
const remember = <A>(map: Map<string, A>, key: string, value: A): void => {
  map.set(key, value)
  if (map.size <= maxTracked) return
  const oldest = map.keys().next()
  if (!oldest.done) map.delete(oldest.value)
}

/**
 * Takes one attempt from a sliding window at once, before any asynchronous step: attempts sent in parallel each see the
 * ones before them, so no burst passes a limit it would fill. False when the window is full. A call that turns out right
 * gives its attempt back (`giveBackAttempt`), so only misses stay counted.
 */
const takeAttempt = (map: Map<string, ReadonlyArray<number>>, key: string, at: number, window: number, limit: number): boolean => {
  const recent = withinWindow(map.get(key) ?? [], at, window)
  if (recent.length >= limit) {
    remember(map, key, recent)
    return false
  }
  remember(map, key, [...recent, at])
  return true
}

/** Gives back one attempt `takeAttempt` took at `at`. */
const giveBackAttempt = (map: Map<string, ReadonlyArray<number>>, key: string, at: number): void => {
  const times = map.get(key)
  if (times === undefined) return
  const index = times.lastIndexOf(at)
  if (index === -1) return
  const rest = [...times.slice(0, index), ...times.slice(index + 1)]
  if (rest.length === 0) map.delete(key)
  else map.set(key, rest)
}

/** The key of an installation-wide window in the same maps. */
const everywhere = '*'

const participantOf = (participant: Participant): WebParticipant => ({ id: participant.id, kind: participant.kind })

/** What each role lets the browser do, as a refusal or a notification says it. */
const verbOf = (role: AccessRequestRole): string => (role === 'viewer' ? 'view' : role === 'commenter' ? 'comment' : 'sign in as you')

/** "view “Review”": what a thread request asks for, by the thread's title when the owner can read it, else its id. */
const askedPhrase = (request: {
  readonly role: AccessRequestRole
  readonly thread: string | null
  readonly threadTitle?: string | null | undefined
}): string => {
  const where = request.threadTitle ?? request.thread
  if (request.role === 'owner') return where === null ? 'sign in' : `sign in from “${where}”`
  return `${request.role === 'viewer' ? 'view' : 'comment on'} “${where ?? 'a thread'}”`
}

/** `invites.admit`'s answer: the invitation that lists the guest in Share, and the participant its session acts as. */
const Admitted = Schema.Struct({ invite: Schema.String, participant: Schema.String, thread: Schema.String })
const ThreadTitle = Schema.Struct({ title: Schema.String })
const Explained = Schema.Struct({ message: Schema.String, hint: Schema.String })
const WithMessage = Schema.Struct({ message: Schema.String })
const WithHint = Schema.Struct({ hint: Schema.String })

/** The kernel wraps a plugin's refusal in `OperationFailed`, whose own message is empty: the answer is the inner one. */
const Wrapped = Schema.Struct({ error: Explained })

/**
 * Why `invites.admit` refused, as the approver reads it: its own message and hint (no manage right, members off), or
 * the plain fact that invites is off, which a View or Comment approval needs. Never an empty message.
 */
const admitFailure = (error: unknown): WebFailure => {
  const explained = Option.orElse(
    Option.map(Schema.decodeUnknownOption(Wrapped)(error), wrapped => wrapped.error),
    () => Schema.decodeUnknownOption(Explained)(error),
  )
  if (Option.isSome(explained) && explained.value.message.trim() !== '') return failure(explained.value.message, explained.value.hint)
  const message = Option.match(Schema.decodeUnknownOption(WithMessage)(error), { onNone: () => '', onSome: found => found.message.trim() })
  return failure(
    `the guest for this request could not be admitted${message === '' ? '' : `: ${message}`}`,
    Option.isSome(explained)
      ? 'Check that the thread it names still exists (`notre web requests` shows it, `notre threads get <id>` reads it); if not, deny the request.'
      : 'View and Comment need the invites and members plugins (`notre plugins enable invites members`); or approve as the owner.',
  )
}

/** A browser on a named link waits this long for its sharer; then the page says the request expired. */
const joinTtlMillis = 10 * 60 * 1000
/** An in-person code lives fifteen minutes and works once. */
const codeTtlMillis = 15 * 60 * 1000
/** Five wrong in-person codes from one address lock it out for the window; a burst from everywhere locks the door. */
const codeFailuresPerAddress = 5
const codeWindowMillis = 15 * 60 * 1000
const codeFailuresPerMinute = 30
const codeLength = 6
/**
 * A typed passphrase (IF10): five misses from one address per window, a burst from everywhere, and ten misses on one
 * invitation per window lock it. None of them spends the invitation: a passphrase opens a join, never a session.
 */
const phraseFailuresPerAddress = 5
const phraseFailuresPerInvitation = 10
const phraseFailuresPerMinute = 30
/** At most this many browsers wait on one invitation at once; the owner decides them or they expire in ten minutes. */
const phraseWaitingPerInvitation = 5

/** A typed in-person code, normalised: case and separators do not count, and the ambiguous O, I and L read as 0 and 1. */
const shortCodeOf = (typed: string): string | null => {
  const cleaned = typed.toUpperCase().replace(/[\s-]/gu, '').replace(/O/gu, '0').replace(/[IL]/gu, '1')
  if (cleaned.length !== codeLength) return null
  return [...cleaned].every(char => accessAlphabet.includes(char)) ? cleaned : null
}

const tooManyCodes = (scope: string) =>
  new WebRateLimited({
    message: `too many wrong codes ${scope}`,
    hint: 'Wait fifteen minutes, or ask the person who shared the thread to open their link for you or show a fresh code.',
  })

const tooManyPassphrases = (scope: string) =>
  new WebRateLimited({
    message: `too many wrong passphrases ${scope}`,
    hint: 'Wait fifteen minutes and type it again, or ask the person who invited you for a new link.',
  })

const wrongPassphrase = () =>
  failure('this passphrase is not valid', 'Check the passphrase with the person who invited you; a passphrase stops working when they make a new one.')

const alreadyUsed = (sharer: string | null) =>
  failure(
    `This link was already used — ask ${sharer ?? 'the person who shared it'} for a new one`,
    'A link for one person opens in the first browser only. They can send you a new link, or show you a code to type on /join.',
  )

/** A guest the sharer removed, opening the same link again from the same browser (D87): who can let them back in. */
const removedFromLink = (sharer: string | null) =>
  failure(
    'You were removed from this thread',
    `Ask ${sharer ?? 'the person who shared it'} to invite you again: they can send you a new link, or show you a code to type on /join.`,
  )

const invalidCode = () =>
  failure('this sign-in link is not valid', 'It may have already been used, or expired after ten minutes. Run `notre web sign-in` for a fresh one-use link.')

const exposures = exposeTools({
  name: 'web-auth',
  entries: [
    {
      _tag: 'Tool',
      operation: webSignIn.id,
      cli: { flags: { ttlSeconds: 'ttl', sessionDays: 'days', origin: 'origin' }, capabilities: [] },
      render: { _tag: 'Text', lines: ['web UI: {link}', 'one use, expires {expiresAt|time}.'] },
    },
    {
      _tag: 'Tool',
      operation: webSessions.id,
      cli: { flags: { includeRevoked: 'all' }, capabilities: [] },
      render: {
        _tag: 'Table',
        rows: 'sessions',
        columns: [
          { label: 'who', value: '{participant.id}' },
          { label: 'from', value: '{address|default:unknown}' },
          { label: 'since', value: '{createdAt|time|head:10}' },
          { label: 'last seen', value: '{lastSeenAt|time|head:10}' },
        ],
        empty: 'no browser session is open on this installation.',
        // An empty read ends with the one command that fills it; a list that has rows prints neither line.
        after: ['{@count|no:next: `notre web sign-in` prints a one-use link that signs a browser in}'],
      },
    },
    { _tag: 'Tool', operation: webRevoke.id, destructive: true, cli: { positional: ['id'], capabilities: [] } },
    { _tag: 'Internal', operation: webPinStatus.id, reason: 'the page’s own device: the /web/pin/status route calls it with the session token' },
    { _tag: 'Internal', operation: webPinSave.id, reason: 'it carries a PIN: only the /web/pin/save route calls it, never a tool' },
    { _tag: 'Internal', operation: webPinClear.id, reason: 'it carries a PIN: only the /web/pin/clear route calls it, never a tool' },
    { _tag: 'Internal', operation: webPinUnlock.id, reason: 'it carries a PIN: only the /web/pin/unlock route calls it, never a tool' },
    { _tag: 'Internal', operation: webPinActivity.id, reason: 'the page’s own device: the /web/pin/activity route calls it with the session token' },
    {
      _tag: 'Tool',
      operation: webPinRemove.id,
      destructive: true,
      cli: { path: ['web', 'pin', 'remove'], positional: ['participant'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          {
            when: '{removed|yes:x}',
            lines: ['removed the phone PIN of {participant}: their phones no longer lock. A new one is set in Settings › Phone lock.'],
          },
          { when: '{removed|no:x}', lines: ['{participant} has no phone PIN, so nothing changed.'] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: webPasskeyRemove.id,
      destructive: true,
      cli: { path: ['web', 'passkey', 'remove'], positional: ['id'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          {
            when: '{removed|yes:x}',
            lines: [
              'removed the passkey of the device {@input.id}: it stays signed in, but once its session ends it needs a new link from `notre web sign-in`.',
            ],
          },
          { when: '{removed|no:x}', lines: ['the device {@input.id} had no passkey; `notre web sessions` lists the devices.'] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: webPublicOrigin.id,
      title: 'Where the internet reaches this server',
      cli: { path: ['web', 'origin'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{origin|default:only this machine opens the page; `notre tunnel start --remote` makes it reachable}'] },
    },
    {
      _tag: 'Tool',
      operation: webOrigins.id,
      title: 'Where a phone reaches this server',
      cli: { path: ['web', 'origins'], capabilities: [] },
      render: {
        _tag: 'Table',
        rows: 'origins',
        columns: [
          { label: 'reach', value: '{reach}' },
          { label: 'origin', value: '{origin}' },
        ],
        empty: 'only this machine opens the page.',
        after: [
          '{@count|no:next: `notre web lan` opens it to phones on this Wi-Fi, `notre tailscale serve start` puts it on your tailnet, or `notre tunnel start --remote` on the internet}',
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: webListenOnLan.id,
      title: 'Listen on the local network',
      cli: { path: ['web', 'lan'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          { when: '{restarted|yes:x}', lines: ['restarting `notre serve` onto the local network; `notre web origins` lists its Wi-Fi address.'] },
          { when: '{restarted|no:x}', lines: ['already listening on the local network.'] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: webExtend.id,
      cli: { path: ['web', 'extend'], positional: ['id'], flags: { days: 'days' }, capabilities: [] },
      render: { _tag: 'Text', lines: ['{id}: expires {expiresAt|time}.'] },
    },
    {
      _tag: 'Tool',
      operation: webAccessRequests.id,
      cli: { path: ['web', 'requests'], capabilities: [] },
      render: {
        _tag: 'Table',
        rows: 'requests',
        columns: [
          { label: 'id', value: '{id}' },
          { label: 'who', value: '{name|default:unnamed}' },
          { label: 'from', value: '{address|default:unknown}' },
          { label: 'client', value: '{userAgent|default:unknown}' },
          { label: 'asks', value: '{role}' },
          { label: 'thread', value: '{thread|default:—}' },
          { label: 'match', value: '{matchCode}' },
          { label: 'expires', value: '{expiresAt|time}' },
        ],
        empty: 'nobody is waiting to sign in.',
        after: [
          {
            status:
              '[[{lastExpired.matchCode} from {lastExpired.name|default:a visitor} expired unanswered at {lastExpired.expiresAt|time}: ask again from the page, then run `notre approve <match code>` before it expires.]]',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: webApproveAccess.id,
      cli: { path: ['approve'], aliases: [['web', 'requests', 'approve']], positional: ['id'], flags: { as: 'as' }, capabilities: [], featured: true },
      render: { _tag: 'Text', lines: ['approved {request.id}: the browser signs in as {participant.id} on its next poll.'] },
    },
    {
      _tag: 'Tool',
      operation: webDenyAccess.id,
      cli: { path: ['deny'], aliases: [['web', 'requests', 'deny']], positional: ['id'], capabilities: [] },
      render: { _tag: 'Text', lines: ['refused {request.id}: that request can never be approved.'] },
    },
    { _tag: 'Internal', operation: webRedeem.id, reason: 'pre-auth: the /web/login route calls it as a service, so it is not offered as a tool' },
    { _tag: 'Internal', operation: webResume.id, reason: 'pre-auth: the /web/resume route calls it as a service, so it is not offered as a tool' },
    { _tag: 'Internal', operation: webTailnet.id, reason: 'pre-auth: the /web/tailnet route calls it as a service, so it is not offered as a tool' },
    ...[webPasskeyChallenge, webPasskeySave, webPasskeyRecoverChallenge, webPasskeyRecover].map(operation => ({
      _tag: 'Internal' as const,
      operation: operation.id,
      reason: 'the /web/passkey routes call it as a service with the session token or none, so it is not offered as a tool',
    })),
    {
      _tag: 'Internal',
      operation: webRequestAccess.id,
      reason: 'pre-auth: the /web/request route calls it as a service, so it is not offered as a tool',
    },
    {
      _tag: 'Internal',
      operation: webRequestStatus.id,
      reason: 'pre-auth: the /web/request/status route calls it as a service, so it is not offered as a tool',
    },
    {
      _tag: 'Internal',
      operation: webGuestSignIn.id,
      reason: 'invite plumbing: the invites plugin shares the thread, then mints the guest link; in-process only, never a tool',
    },
    {
      _tag: 'Internal',
      operation: webGuestRelink.id,
      reason: "invite plumbing: Share's New link renews the invitation's code in place; in-process only, never a tool",
    },
    { _tag: 'Internal', operation: webGuestSessions.id, reason: 'invite plumbing: invites.list reads who joined an invitation; in-process only' },
    {
      _tag: 'Internal',
      operation: webGuestRevoke.id,
      reason: 'invite plumbing: invites.revoke ends the guests after unsharing the thread; in-process only',
    },
    {
      _tag: 'Internal',
      operation: webGuestRemove.id,
      reason: 'invite plumbing: invites.removeGuest ends one guest after checking the manage right; in-process only',
    },
    { _tag: 'Internal', operation: webGuestRequests.id, reason: 'invite plumbing: invites.pending reads the browsers waiting on invitations; in-process only' },
    {
      _tag: 'Internal',
      operation: webGuestDecide.id,
      reason: 'invite plumbing: invites.approve and invites.deny call it, and it checks the right to share the thread itself; in-process only',
    },
    {
      _tag: 'Internal',
      operation: webGuestCode.id,
      reason: 'invite plumbing: invites.code calls it, and it checks the right to share the thread itself; in-process only',
    },
    {
      _tag: 'Internal',
      operation: webParticipantRevoke.id,
      reason: 'member plumbing: members.remove signs out a person who no longer belongs anywhere; in-process only',
    },
    { _tag: 'Internal', operation: webMemberSignIn.id, reason: 'member plumbing: members.invite mints the link of its invitation; in-process only' },
    { _tag: 'Internal', operation: webMemberRequests.id, reason: 'member plumbing: members.joins reads the browsers waiting to join; in-process only' },
    {
      _tag: 'Internal',
      operation: webMemberDecide.id,
      reason: 'member plumbing: members.joinDecide calls it, and it checks the installation owner itself; in-process only',
    },
    { _tag: 'Internal', operation: webMemberRevoke.id, reason: 'member plumbing: members.uninvite stops the link of its invitation; in-process only' },
    { _tag: 'Internal', operation: webMemberCode.id, reason: 'member plumbing: members.code shows the one-time code of its invitation; in-process only' },
    {
      _tag: 'Internal',
      operation: webMemberPassphrase.id,
      reason: 'member plumbing: members.passphrase makes the passphrase of its invitation; in-process only',
    },
  ],
})

/**
 * How a browser signs in to the served web UI (VISION §5.14): sessions minted from single-use links or an owner-approved
 * request. A browser session acts as the participant who minted the link, with the server's normal exposure, so the
 * plugin never widens it. Off the request path it costs nothing. Switched off, a loopback server needs no sign-in at all.
 */
export const webAuthPlugin = (options: WebAuthPluginOptions = {}) =>
  definePlugin({
    id: 'web-auth',
    version: '0.1.0',
    operations: [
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
    ],
    setup: Effect.gen(function* () {
      const settings = resolveWebAuthOptions(yield* Schema.decodeUnknownEffect(WebAuthOptions)(options))
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: migrationLedger, migrations })
      // The idle window and device lifetime live in the store, so the list and the resolver agree on when a session ends.
      const store = makeWebStore(sql, { idleHours: settings.sessionIdleHours, deviceDays: settings.deviceDays })
      const joins = makeGuestJoinStore(sql)
      const links = makeGuestLinkStore(sql)
      const mayUseLink = (prefix: string) => Effect.map(Effect.flatMap(links.read([prefix]), callersLinks), mine => mine.has(prefix))
      const { digest, random } = yield* WebSessions.crypto
      const now = options.now ?? Clock.currentTimeMillis
      const notreCommand = options.notreCommand ?? 'notre'
      const approveCommandOf = (matchCode: string) => `${notreCommand} approve ${matchCode}`
      /** What the pre-auth page may show: the bare command, and a flag instead of the home path. */
      const pageHintOf = (matchCode: string) => ({ approveCommand: `notre approve ${matchCode}`, otherHome: notreCommand !== 'notre' })

      const hash = WebSessions.hash(digest)
      const randomToken = (bytes: number) => Effect.map(random.randomBytes(bytes), Base64Url.encode)

      const passkeys = makePasskeys({ store, hash, randomToken, now, idleHours: settings.sessionIdleHours, deviceDays: settings.deviceDays })
      const phonePins = yield* makePhonePins({ store, hash, now, idleHours: settings.sessionIdleHours })

      /** Failed redeems per address, in process memory: a restart resets the window, like every other in-memory limit. */
      const misses = new Map<string, ReadonlyArray<number>>()
      // Wrong in-person codes, per address and installation-wide: in memory and bounded like `misses`, no timer.
      const codeMisses = new Map<string, ReadonlyArray<number>>()
      const codeBurst = new Map<string, ReadonlyArray<number>>()
      // Wrong passphrases, per address, per invitation and installation-wide: in memory and bounded like `codeMisses`.
      const phraseMisses = new Map<string, ReadonlyArray<number>>()
      const phraseMissesOfInvitation = new Map<string, ReadonlyArray<number>>()
      const phraseBurst = new Map<string, ReadonlyArray<number>>()
      const passwords = yield* makePasswords
      /** One right passphrase at a time counts the waiting browsers and adds its own, so parallel ones cannot all fit under the cap. */
      const passphraseJoins = yield* Semaphore.make(1)
      /**
       * A hash no passphrase matches, made on the first miss: a passphrase whose tag finds no row still runs one slow
       * hash against it, so the answer takes as long as a wrong passphrase of a real invitation and timing tells nothing.
       */
      const decoyHash = yield* Effect.cached(passwords.hash('web-member-passphrase decoy, never a passphrase'))
      /** The lookup key of a passphrase: its first two words or four digits, so a typed one finds its row without a slow hash per row. */
      const passphraseTagOf = (passphrase: string) => hash(`web-member-passphrase:${Passphrase.tagPart(passphrase)}`)

      /** These warnings name what a minting session will lack: an owner session already has `@ui` through its credential. */
      const exposureWarnings = (participant: Participant): Effect.Effect<ReadonlyArray<string>> =>
        options.exposure === undefined
          ? Effect.succeed([])
          : Effect.map(options.exposure, exposure =>
              exposure.includes('@ui') || options.owner?.participantId === participant.id
                ? []
                : [`the served page needs "@ui" in server.expose. ${exposeHint}`],
            )

      /** Through the kernel, so a running public URL (the tunnel plugin's decoration) wins over the setting. */
      const publicOrigin = Effect.gen(function* () {
        const kernel = yield* Kernel
        const answer = yield* kernel.invoke(webPublicOrigin, {})

        return answer.origin ?? undefined
      }).pipe(Effect.orElseSucceed(() => settings.publicUrl))

      /** The owner turned LAN listening on and the server binds its address: the pair screen's LAN choice took effect. */
      const listensOnLan = Effect.gen(function* () {
        if (options.server === undefined) return false
        const server = yield* options.server

        return server.lan?.enabled === true && server.host === server.lan.host
      })

      const allowInsecure = Effect.map(listensOnLan, lan => ({ origins: settings.allowInsecureOrigins, lan }))

      /**
       * The origin a browser reaches: the input, the public origin, the bound address, then `server.host`/`server.port`.
       * A LAN bind's own link opens on this machine: a phone gets its Wi-Fi origin from the pair screen.
       */
      const originOf = (input: { readonly origin?: string | undefined }) =>
        Effect.gen(function* () {
          const allow = yield* allowInsecure
          const configured = input.origin ?? (yield* publicOrigin)
          if (configured !== undefined) return yield* resolveOrigin(configured, allow)
          const bound = options.address === undefined ? Option.none<string>() : yield* options.address
          if (Option.isSome(bound) && !wildcardHosts.has(hostOf(bound.value))) return yield* resolveOrigin(`http://${bound.value}`, allow)
          if (options.server !== undefined) {
            const server = yield* options.server
            if (!wildcardHosts.has(server.host)) {
              const host = server.host.includes(':') ? `[${server.host}]` : server.host
              return yield* resolveOrigin(`http://${host}:${String(server.port)}`, allow)
            }
          }
          const port = yield* boundPort
          if (allow.lan && port !== undefined) return yield* resolveOrigin(`http://127.0.0.1:${String(port)}`, allow)
          return yield* wildcardRefusal()
        })

      /** The bound port, for the addresses a wildcard bind answers on. */
      const boundPort = Effect.gen(function* () {
        const bound = options.address === undefined ? Option.none<string>() : yield* options.address
        if (Option.isSome(bound)) {
          const at = bound.value.lastIndexOf(':')
          if (at !== -1) return Number(bound.value.slice(at + 1))
        }

        return options.server === undefined ? undefined : (yield* options.server).port
      })

      /** Every origin another machine opens this server at: the public one, then what the bind answers on. Never loopback. */
      const listOrigins = Effect.gen(function* () {
        const candidates: Array<string> = []
        const published = yield* publicOrigin
        if (published !== undefined) candidates.push(published)
        const bound = options.address === undefined ? Option.none<string>() : yield* options.address
        const boundHost = Option.isSome(bound) ? hostOf(bound.value) : options.server === undefined ? undefined : (yield* options.server).host
        const port = yield* boundPort
        if (boundHost !== undefined && port !== undefined && !loopback(boundHost)) {
          if (!wildcardHosts.has(boundHost)) candidates.push(`http://${boundHost.includes(':') ? `[${boundHost}]` : boundHost}:${String(port)}`)
          else if (options.networkAddresses !== undefined)
            for (const entry of yield* options.networkAddresses)
              if (entry.family === 'IPv4' && !entry.internal) candidates.push(`http://${entry.address}:${String(port)}`)
        }
        const allow = yield* allowInsecure
        const resolved = yield* Effect.forEach(candidates, candidate => Effect.option(resolveOrigin(candidate, allow)))
        const accepted = [...new Set(resolved.flatMap(answer => (Option.isSome(answer) ? [answer.value.origin] : [])))]
          .filter(origin => !loopback(new URL(origin).hostname))
          .map(origin => ({ reach: reachOf(origin), origin }))

        const lanListed = accepted.some(entry => entry.reach === 'lan')
        return {
          origins: reachOrder.flatMap(reach => accepted.filter(entry => entry.reach === reach)),
          enable: lanListed || allow.lan ? [] : [{ reach: 'lan' as const, operation: webListenOnLan.id }],
        }
      }).pipe(Effect.withSpan('web origins'))

      /** The press on the pair screen is the consent: write the setting, then hand the port to a server bound on the LAN. */
      const listenOnLan = Effect.gen(function* () {
        if (yield* listensOnLan) return { restarted: false }
        const kernel = yield* Kernel
        const unavailable = (step: string) => (cause: { readonly message: string }) =>
          failure(`could not ${step}: ${cause.message}`, 'Run `notre config set server.lan.enabled true`, then `notre serve --restart`.')
        yield* Participants.asPartOf('web-auth')(kernel.invokeEncoded('config.set', { key: 'server.lan.enabled', value: true, scope: 'installation' })).pipe(
          Effect.mapError(error => {
            const body = error._tag === 'OperationFailed' ? error.error : error
            const message = Option.getOrUndefined(Schema.decodeUnknownOption(WithMessage)(body))?.message
            const hint = Option.getOrUndefined(Schema.decodeUnknownOption(WithHint)(body))?.hint
            const fallback = unavailable('turn LAN listening on')(error)
            return failure(message ?? fallback.message, hint ?? fallback.hint)
          }),
        )
        yield* Participants.asPartOf('web-auth')(kernel.invoke(serveRestart, { reason: 'the server starts listening on the local network' })).pipe(
          Effect.mapError(unavailable('restart the server onto the local network')),
        )

        return { restarted: true }
      }).pipe(Effect.withSpan('web listen on lan'))

      /** The browser session this call arrived on, as the transport proves it; null from the CLI or an in-process caller. */
      const callerLogin = Effect.gen(function* () {
        const caller = yield* CallerSession
        if (caller === undefined) return null
        const checked = yield* Effect.option(caller.check(webSignIn.id))

        return Option.isSome(checked) ? (checked.value.login ?? null) : null
      })

      const mintLink = (input: {
        readonly ttlSeconds?: number | undefined
        readonly sessionDays?: number | undefined
        readonly origin?: string | undefined
        readonly device?: boolean | undefined
      }) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const at = yield* now
          const resolved = yield* originOf(input)
          // A device credential outlives the idle window by months: never hand one out where it would travel in the clear.
          const paired = input.device === true && !resolved.clear
          const ttlSeconds = input.ttlSeconds ?? settings.loginTtlSeconds
          const expiresAt = at + ttlSeconds * 1000
          const code = yield* randomToken(32)
          yield* store.pruneLogins(at)
          yield* store.insertLogin({
            codeHash: yield* hash(code),
            participant: participantOf(invocation.participant),
            sessionDays: input.sessionDays ?? settings.sessionDays,
            createdAt: at,
            expiresAt,
            participantPrefix: null,
            ceiling: null,
            maxUses: 1,
            deviceDays: paired ? settings.deviceDays : null,
            mintedBy: paired ? yield* callerLogin : null,
            host: new URL(resolved.origin).host,
          })

          const link = `${resolved.origin}/#login=${code}`
          const plainHttp = insecureWarning(new URL(resolved.origin))
          return {
            link,
            qr: renderUnicodeCompact(link, qrOptions),
            expiresAt,
            warnings: [
              ...(yield* exposureWarnings(invocation.participant)),
              ...resolved.warnings,
              ...(input.device === true && !paired ? [unpairedWarning(resolved.origin)] : []),
            ],
            ...(resolved.warnings.includes(plainHttp) ? { plainHttp } : {}),
          }
        }).pipe(Effect.withSpan('web login'))

      const redeemCode = (input: typeof webRedeem.input.Type) =>
        Effect.gen(function* () {
          const at = yield* now
          const address = input.address ?? 'unknown'
          // Counted before the first asynchronous step, and given back below once the code turns out right.
          if (!takeAttempt(misses, limitKey(address), at, rateWindowMillis, failedRedeemsPerMinute))
            return yield* failure(
              `too many failed sign-in attempts from ${address}`,
              `Wait a minute and retry: one address gets ${String(failedRedeemsPerMinute)} failed redeems a minute (HTTP 429), and a fresh link comes from \`notre web sign-in\`.`,
            )
          const host = input.host?.toLowerCase()
          const words = Passphrase.read(input.code)
          // A passphrase and a short code keep their own, tighter windows.
          if (words !== null || shortCodeOf(input.code) !== null) giveBackAttempt(misses, limitKey(address), at)
          if (words !== null) return yield* redeemPassphrase({ ...input, words, address, at, host })
          const short = shortCodeOf(input.code)
          if (short !== null) return yield* redeemShort({ ...input, code: short, address, at, host })
          const codeHash = yield* hash(input.code)
          // Read before the use is taken: a removed guest's browser is refused without spending the link (D87).
          if (input.browser !== undefined) {
            const removed = yield* store.removedOnLink({ codeHash, browserHash: yield* hash(input.browser), host })
            if (Option.isSome(removed)) return yield* removedFromLink(removed.value)
          }
          const consumed = yield* store.consumeLogin({ codeHash, at, host })
          if (Option.isNone(consumed)) {
            const used = yield* store.usedApprovalLogin({ codeHash, at, host })
            if (Option.isSome(used)) return yield* alreadyUsed(used.value)
            return yield* invalidCode()
          }
          giveBackAttempt(misses, limitKey(address), at)
          if (consumed.value.approval && consumed.value.prefix !== null) return yield* openJoin({ consumed: consumed.value, codeHash, input, at })
          return yield* startSession({ consumed: consumed.value, input: { ...input, host }, at })
        }).pipe(Effect.withSpan('web redeem'))

      /**
       * One redeemed link or code becomes one session, carrying the link's ceiling and naming its thread for a guest. It
       * is bound to the `Host` it was redeemed on, else to the one its link was minted for (null on an older row: unbound).
       */
      const startSession = (options: {
        readonly consumed: Consumed
        readonly browserHash?: string | null
        readonly input: {
          readonly userAgent?: string | undefined
          readonly address?: string | undefined
          readonly browser?: string | undefined
          /** Lowercased already. */
          readonly host?: string | undefined
        }
        readonly at: number
      }) =>
        Effect.gen(function* () {
          const { consumed, input, at } = options
          const boundTo = input.host ?? consumed.host
          const token = `${tokenPrefix}${yield* randomToken(32)}`
          const sessionId = yield* randomToken(16)
          const expiresAt = at + (consumed.deviceDays ?? consumed.sessionDays) * dayMillis
          yield* store.insertSession({
            id: sessionId,
            tokenHash: yield* hash(token),
            participant: consumed.participant,
            createdAt: at,
            expiresAt,
            userAgent: input.userAgent ?? null,
            address: input.address ?? null,
            ceiling: consumed.ceiling,
            browserHash: options.browserHash ?? (input.browser === undefined || consumed.prefix === null ? null : yield* hash(input.browser)),
            deviceDays: consumed.deviceDays,
            pairedBy: consumed.pairedBy,
            host: boundTo,
          })
          if (consumed.pairedBy !== null && boundTo !== null) yield* store.replaceCarried({ id: sessionId, pairedBy: consumed.pairedBy, host: boundTo, at })

          // The page keeps its own session id: that is what a sign-out from the web UI passes to `web.revoke`, and what
          // an extension from Settings › Session passes to `web.extend`.
          return { token, sessionId, participant: consumed.participant, expiresAt, ...(consumed.thread === null ? {} : { thread: consumed.thread }) }
        })

      /**
       * An in-person code typed on `/join`: the sharer showing it is the approval, so it signs in at once. Five wrong codes
       * from one address, or a burst from everywhere, are refused before the store is read (HTTP 429).
       */
      const redeemShort = (input: {
        readonly code: string
        readonly userAgent?: string | undefined
        readonly address: string
        readonly browser?: string | undefined
        readonly host: string | undefined
        readonly at: number
      }) =>
        Effect.gen(function* () {
          const { at, address } = input
          // Both windows are taken before the first asynchronous step, so parallel guesses cannot all pass the check
          // (this code joins without an approval); a right code gives its attempts back.
          if (!takeAttempt(codeMisses, limitKey(address), at, codeWindowMillis, codeFailuresPerAddress)) return yield* tooManyCodes(`from ${address}`)
          if (!takeAttempt(codeBurst, everywhere, at, rateWindowMillis, codeFailuresPerMinute)) {
            giveBackAttempt(codeMisses, limitKey(address), at)
            return yield* tooManyCodes('on this server right now')
          }
          const consumed = yield* store.consumeShort({ shortHash: yield* hash(input.code), at })
          if (Option.isNone(consumed))
            return yield* failure(
              'this code is not valid',
              'Check the six characters with the person showing it; a code works once and only for fifteen minutes.',
            )
          giveBackAttempt(codeMisses, limitKey(address), at)
          giveBackAttempt(codeBurst, everywhere, at)
          if (!isMemberPrefix(consumed.value.prefix)) return yield* startSession({ consumed: consumed.value, input, at })
          // A members invitation's code (IF8): the owner handing it over is the approval, so the typist becomes a new
          // person at once, admitted before the session exists, exactly like an approved join.
          const participant = { id: `person:${hex(yield* random.randomBytes(12))}`, kind: 'human' as const }
          yield* admitMember({ prefix: consumed.value.prefix ?? '', participant: participant.id })
          return yield* startSession({ consumed: { ...consumed.value, participant }, input, at })
        })

      /**
       * A passphrase typed on `/join` (IF9–IF10): found by its tag, checked with the slow hash, and only ever opening a
       * join the installation owner decides. Wrong tries are counted per address, per invitation and installation-wide;
       * none of them spends the invitation, and at most a few browsers wait on one invitation at a time.
       */
      const redeemPassphrase = (
        input: Omit<typeof webRedeem.input.Type, 'host'> & {
          readonly words: string
          readonly address: string
          readonly host: string | undefined
          readonly at: number
        },
      ) =>
        Effect.gen(function* () {
          const { at, address } = input
          // Every window is taken before the asynchronous step it guards, so attempts sent in parallel cannot all pass
          // the check and then run the slow hash; a right passphrase gives its attempts back.
          if (!takeAttempt(phraseMisses, limitKey(address), at, codeWindowMillis, phraseFailuresPerAddress)) return yield* tooManyPassphrases(`from ${address}`)
          if (!takeAttempt(phraseBurst, everywhere, at, rateWindowMillis, phraseFailuresPerMinute)) {
            giveBackAttempt(phraseMisses, limitKey(address), at)
            return yield* tooManyPassphrases('on this server right now')
          }
          const rows = yield* store.passphrasesOf({ tag: yield* passphraseTagOf(input.words), at })
          if (rows.length === 0) {
            yield* decoyHash.pipe(
              Effect.flatMap(decoy => passwords.verify(input.words, decoy)),
              Effect.catch(() => Effect.succeed(false)),
              Effect.withSpan('web passphrase check', { attributes: { decoy: true } }),
            )
            return yield* wrongPassphrase()
          }
          for (const row of rows) {
            const prefix = row.consumed.prefix ?? ''
            if (!takeAttempt(phraseMissesOfInvitation, prefix, at, codeWindowMillis, phraseFailuresPerInvitation))
              return yield* tooManyPassphrases('for this invitation')
            const right = yield* passwords.verify(input.words, row.passphraseHash).pipe(
              Effect.catch(() => Effect.succeed(false)),
              Effect.withSpan('web passphrase check', { attributes: { decoy: false } }),
            )
            if (!right) continue
            giveBackAttempt(phraseMissesOfInvitation, prefix, at)
            giveBackAttempt(phraseMisses, limitKey(address), at)
            giveBackAttempt(phraseBurst, everywhere, at)
            return yield* Semaphore.withPermit(passphraseJoins)(
              Effect.gen(function* () {
                if ((yield* joins.pendingCount({ prefix, at })) >= phraseWaitingPerInvitation)
                  return yield* failure(
                    'too many browsers already wait on this invitation',
                    'Wait for the person who invited you to answer the others, or ask them for a new link.',
                  )
                const { host, ...rest } = input
                return yield* openJoin({ consumed: row.consumed, codeHash: row.codeHash, input: host === undefined ? rest : { ...rest, host }, at })
              }),
            )
          }
          return yield* wrongPassphrase()
        }).pipe(Effect.withSpan('web passphrase redeem'))

      /**
       * Each waiting browser takes one use and gets its own two-word match code.
       */
      const openJoin = (options: {
        readonly consumed: Consumed
        readonly codeHash: string
        readonly input: typeof webRedeem.input.Type
        readonly at: number
      }) =>
        Effect.gen(function* () {
          const { consumed, input, at } = options
          const prefix = consumed.prefix ?? ''
          const member = isMemberPrefix(prefix)
          const requestId = yield* randomToken(32)
          const id = accessCode(yield* random.randomBytes(10))
          const matchCode = wordCode(yield* random.randomBytes(3))
          yield* joins.prune(at)
          const expiresAt = yield* joins.insert({
            id,
            codeHash: options.codeHash,
            browserHash: input.browser === undefined ? null : yield* hash(input.browser),
            requestHash: yield* hash(requestId),
            prefix,
            // A member join becomes a new person, never a numbered guest: the id is fixed now, so a retried poll admits one person.
            participant: member ? { id: `person:${hex(yield* random.randomBytes(12))}`, kind: 'human' } : consumed.participant,
            ceiling: consumed.ceiling,
            sessionDays: consumed.sessionDays,
            matchCode,
            sharer: consumed.sharer,
            thread: consumed.thread,
            userAgent: input.userAgent ?? null,
            address: input.address ?? null,
            createdAt: at,
            expiresAt: at + joinTtlMillis,
            host: input.host?.toLowerCase() ?? consumed.host,
          })
          if (expiresAt === undefined) return yield* invalidCode()
          const kernel = yield* Kernel
          // Best effort: the sharer also finds the row in Share and `notre invites pending`, so a missing notice never fails the guest.
          // A member join has no invitation in the invites plugin: the installation owner hears of it here (line mj5wq8rt).
          if (member) yield* notifyMemberJoin({ id, matchCode, device: deviceOf(input.userAgent ?? null), host: input.host ?? consumed.host, at, expiresAt })
          else
            yield* kernel
              .invokeEncoded('invites.joinRequested', { prefix, id, matchCode, expiresAt, device: deviceOf(input.userAgent ?? null) })
              .pipe(Effect.catchCause(cause => Effect.logDebug('web-auth: the sharer was not notified of a waiting guest', { cause: String(cause) })))

          const sharer = consumed.sharer ?? 'the person who shared it'

          return yield* new GuestWaiting({
            requestId,
            matchCode,
            sharer,
            expiresAt,
            thread: consumed.thread ?? '',
            hint: `Keep this page open and ask ${sharer} to approve the request that shows ${matchCode}.`,
          })
        })

      /** The session a page's HttpOnly cookie names, under the same rules the transport applies to its token. */
      const resumeSession = (input: { readonly token: string; readonly host?: string | undefined }) =>
        Effect.gen(function* () {
          const found = yield* liveSession({ store, hash, now, idleHours: settings.sessionIdleHours }, input.token, { host: input.host })
          if (found._tag !== 'Live') return yield* failure('this browser session was revoked or expired', 'Sign in again with a link from `notre web sign-in`.')

          return { token: input.token, sessionId: found.session.id, participant: found.session.participant, expiresAt: found.session.expiresAt }
        }).pipe(Effect.withSpan('web resume'))

      /**
       * A tailnet login the owner listed, vouched for by tailscaled: signed in as the owner, like a paired device (no idle
       * window, `deviceDays` past each use) and bound to the tailnet name it came through.
       */
      const tailnetSignIn = (input: {
        readonly login: string
        readonly host: string
        readonly userAgent?: string | undefined
        readonly address?: string | undefined
      }) =>
        Effect.gen(function* () {
          const login = input.login.toLowerCase()
          if (!settings.tailnetLogins.includes(login))
            return yield* failure(
              `the Tailscale sign-in ${login} does not sign in here`,
              'Add it to the web-auth `tailnetLogins` setting, or sign in with a link from `notre web sign-in`.',
            )
          const owner = options.ownerParticipant
          if (owner === undefined) return yield* failure('this server names no owner for the tailnet sign-in', 'Sign in with a link from `notre web sign-in`.')
          const at = yield* now
          const token = `${tokenPrefix}${yield* randomToken(32)}`
          const sessionId = yield* randomToken(16)
          const participant = { id: owner.id, kind: owner.kind }
          const expiresAt = at + settings.deviceDays * dayMillis
          yield* store.insertSession({
            id: sessionId,
            tokenHash: yield* hash(token),
            participant,
            createdAt: at,
            expiresAt,
            userAgent: input.userAgent ?? null,
            address: input.address ?? null,
            ceiling: null,
            deviceDays: settings.deviceDays,
            pairedBy: null,
            host: input.host.toLowerCase(),
          })
          // Nobody proved who holds the phone here, so with a PIN set it starts locked: clearing its storage is no way past.
          yield* store.phonePins.setActive({ id: sessionId, at: 0 })

          return { token, sessionId, participant, expiresAt }
        }).pipe(Effect.withSpan('web tailnet sign-in'))

      const listSessions = (input: { readonly includeRevoked?: boolean | undefined }) =>
        Effect.gen(function* () {
          const at = yield* now

          return { sessions: yield* store.list({ includeRevoked: input.includeRevoked, now: at }) }
        }).pipe(Effect.withSpan('web sessions list'))

      const revokeSession = (input: { readonly id: string; readonly confirm: true }) =>
        Effect.gen(function* () {
          const at = yield* now
          return yield* store.revoke({ id: input.id, at })
        }).pipe(Effect.withSpan('web session revoke'))

      /** Only the device's own person or the owner removes its passkey; the device itself stays signed in. */
      const removePasskey = (input: { readonly id: string; readonly confirm: true }) =>
        Effect.gen(function* () {
          const found = yield* store.findSession(input.id)
          if (found === null)
            return yield* failure(
              `no browser session ${input.id}`,
              'List the paired devices with `notre web sessions` and remove the passkey of one of those ids.',
            )
          const caller = (yield* CurrentInvocation).participant.id
          if (found.participant.id !== caller && options.owner?.participantId !== caller)
            return yield* failure(
              `the device ${found.id} belongs to ${found.participant.id}, not ${caller}`,
              'Remove a passkey of one of your own devices, or ask that person or the installation owner.',
            )
          return yield* passkeys.remove({ id: found.id, at: yield* now })
        }).pipe(Effect.withSpan('web passkey remove'))

      /** The way back from a forgotten PIN on the server's own shell: your own, or anyone's for the owner. */
      const removePhonePin = (input: { readonly participant?: string | undefined; readonly confirm: true }) =>
        Effect.gen(function* () {
          const caller = (yield* CurrentInvocation).participant.id
          const participant = input.participant ?? caller
          if (participant !== caller && options.owner?.participantId !== caller)
            return yield* failure(`the phone PIN of ${participant} is not yours to remove`, 'Remove your own, or ask the installation owner.')

          return { participant, removed: yield* store.phonePins.remove(participant) }
        }).pipe(Effect.withSpan('web phone pin remove'))

      /**
       * The extension: never measured from the old expiry but from now, so a session past its ceiling by a minute is not
       * silently short-changed, and never backwards, so extending a long-lived session by a day cannot shorten it. An
       * expired or revoked session matches no row in the update, which is the refusal.
       */
      const extendSession = (input: { readonly id: string; readonly days: number }) =>
        Effect.gen(function* () {
          const at = yield* now
          const found = yield* store.findSession(input.id)
          if (found === null)
            return yield* failure(
              `no browser session ${input.id}`,
              'List them with `notre web sessions --all` and extend one of those ids; a session that ended cannot be brought back, so sign in again with `notre web sign-in`.',
            )
          const caller = (yield* CurrentInvocation).participant.id
          if (found.participant.id !== caller && options.owner?.participantId !== caller)
            return yield* failure(
              `the browser session ${found.id} belongs to ${found.participant.id}, not ${caller}`,
              'Extend one of your own sessions (`notre web sessions` lists them), or ask that participant or the installation owner to extend it.',
            )
          const extended = yield* store.extendSession({ id: found.id, expiresAt: Math.max(found.expiresAt, at + input.days * dayMillis), at })
          if (Option.isNone(extended))
            return yield* failure(
              `the browser session ${found.id} has ended, so nothing extends it`,
              'Sign in again from the page, or mint a link with `notre web sign-in`: a revoked or expired session is final.',
            )

          return extended.value
        }).pipe(Effect.withSpan('web session extend'))

      /**
       * One invitation's link: the shares are already in place, so every use becomes the next numbered guest, and the
       * session it mints carries `@guest`. The link opens the thread the invitation names.
       */
      const mintGuestLink = (input: {
        readonly prefix: string
        readonly ceiling: '@guest'
        readonly maxUses: number
        readonly ttlSeconds: number
        readonly thread: string
        readonly origin?: string | undefined
        readonly approval?: boolean | undefined
        readonly shared?: boolean | undefined
        readonly sharer?: string | undefined
      }) =>
        Effect.gen(function* () {
          if (!((yield* callerMayShare(input.thread)) || (yield* callerIsOwner)))
            return yield* failure(
              'only someone who may share this thread mints a link to it',
              'Ask whoever shared the thread to invite them (`notre invites create`).',
            )
          const at = yield* now
          const resolved = yield* originOf(input)
          if ((yield* links.record({ prefix: input.prefix, thread: input.thread })) !== input.thread)
            return yield* failure('this invitation belongs to another thread', 'Create an invitation for this thread (`notre invites create`).')
          const expiresAt = at + input.ttlSeconds * 1000
          const code = yield* randomToken(32)
          yield* store.pruneLogins(at)
          yield* store.insertLogin({
            codeHash: yield* hash(code),
            // The prefix stands in for the anonymous guest until a use numbers it.
            participant: { id: input.prefix, kind: 'human' },
            sessionDays: settings.sessionDays,
            createdAt: at,
            expiresAt,
            participantPrefix: input.prefix,
            ceiling: input.ceiling,
            maxUses: input.maxUses,
            approval: input.approval === true,
            shared: input.shared,
            sharer: input.sharer ?? null,
            thread: input.thread,
            deviceDays: null,
            mintedBy: null,
            host: new URL(resolved.origin).host,
          })

          // A guest joins the thread as a new guest, never as the person who shared it: `#join=`, like an installation invitation.
          const link = `${resolved.origin}/?thread=${encodeURIComponent(input.thread)}#join=${code}`
          // A guest needs no `@ui`: the page calls the `@guest` family, so only the origin's own warning applies.
          return { link, expiresAt, warnings: [...resolved.warnings] }
        }).pipe(Effect.withSpan('web guest login'))

      /** Share's New link: the invitation's live link takes a new code in place; the old link stops working at once. */
      const relinkGuest = (input: typeof webGuestRelink.input.Type) =>
        Effect.gen(function* () {
          if (!(yield* mayUseLink(input.prefix)))
            return yield* failure(
              'only someone who may share this thread makes a new link to it',
              'Ask whoever shared the thread for a new link (Share › New link).',
            )
          const at = yield* now
          const resolved = yield* originOf(input)
          const code = yield* randomToken(32)
          const renewed = yield* store.relinkGuest({ prefix: input.prefix, codeHash: yield* hash(code), host: new URL(resolved.origin).host, at })
          if (Option.isNone(renewed)) return { link: null, warnings: [] }
          const thread = renewed.value
          const link = `${resolved.origin}/${thread === null ? '' : `?thread=${encodeURIComponent(thread)}`}#join=${code}`

          return { link, warnings: [...resolved.warnings] }
        }).pipe(Effect.withSpan('web guest relink'))

      /**
       * One prefix or a page of them, read in one call; a prefix named twice answers once. A page leaves out what the caller
       * may not share; the one `prefix` is refused instead, so nobody reads "no guest yet" out of an answer they may not have.
       */
      const listGuestSessions = (input: { readonly prefix?: string; readonly prefixes?: ReadonlyArray<string> }) =>
        Effect.gen(function* () {
          const asked = [...new Set([...(input.prefix === undefined ? [] : [input.prefix]), ...(input.prefixes ?? [])])]
          const mine = yield* callersLinks(yield* links.read(asked))
          if (input.prefix !== undefined && !mine.has(input.prefix))
            return yield* failure(
              'only someone who may share this thread sees who joined its invitation',
              'Ask whoever shared the thread, or list your own invitations with `notre invites list`.',
            )
          const visible = asked.filter(prefix => mine.has(prefix))
          const pages = yield* Effect.forEach(visible, store.guestSessions)
          const uses = visible.length === 0 ? [] : yield* store.sharedUses(visible)

          return { sessions: pages.flat(), ...(uses.length === 0 ? {} : { uses: [...uses] }) }
        }).pipe(Effect.withSpan('web guest sessions'))

      const revokeGuests = (input: typeof webGuestRevoke.input.Type) =>
        Effect.gen(function* () {
          if (!(yield* mayUseLink(input.prefix)))
            return yield* failure(
              'only someone who may share this thread ends its invitation',
              'Ask whoever shared the thread to revoke it (`notre invites revoke`).',
            )
          const at = yield* now
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const ended = yield* store.revokeGuests({ ...input, at })
                yield* joins.revoke({ prefix: input.prefix, at })

                return ended
              }),
            )
            .pipe(Effect.catchTag('SqlError', cause => Effect.fail(failure(cause.message, 'Try stopping the invitation again.'))))
        }).pipe(Effect.withSpan('web guest revoke'))

      /** One guest of an invitation, never another invitation's: the participant must sit on the prefix's own boundary. */
      const removeOneGuest = (input: { readonly prefix: string; readonly participant: string }) =>
        Effect.gen(function* () {
          const noGuest = failure(
            `no guest ${input.participant} on ${input.prefix}`,
            'List who joined with `notre invites list`, then remove one of those guests.',
          )
          if (!input.participant.startsWith(`${input.prefix}:`) || !(yield* mayUseLink(input.prefix))) return yield* noGuest
          const sessions = yield* store.removeGuest({ participant: input.participant, at: yield* now })
          if (sessions === null) return yield* noGuest

          return { sessions }
        }).pipe(Effect.withSpan('web guest remove'))

      const listGuestRequests = (input: { readonly prefixes: ReadonlyArray<string> }) =>
        Effect.gen(function* () {
          const mine = yield* callersLinks(yield* links.read(input.prefixes))

          return { requests: yield* joins.pending({ prefixes: [...mine], at: yield* now }) }
        }).pipe(Effect.withSpan('web guest requests'))

      const decideGuest = (input: { readonly prefix: string; readonly id: string; readonly decision: 'approve' | 'deny' }) =>
        Effect.gen(function* () {
          const at = yield* now
          const notWaiting = failure(
            `no browser is waiting with ${input.id}`,
            'It may have been decided already, or expired after ten minutes: ask the guest to open their link again, or show them a code.',
          )
          // One answer for an unknown code and for a thread the caller may not share, so a code is never probed.
          const waiting = yield* joins.waiting({ prefix: input.prefix, idOrCode: input.id, at })
          if (waiting === null || waiting.thread === null || !(yield* callerMayShare(waiting.thread))) return yield* notWaiting
          const decided = yield* joins.decide({ prefix: input.prefix, id: waiting.id, decision: input.decision, at })
          if (decided === null) return yield* notWaiting

          return { request: decided, decision: input.decision }
        }).pipe(Effect.withSpan('web guest decide'))

      const mintGuestCode = (input: { readonly prefix: string }) =>
        Effect.gen(function* () {
          const at = yield* now
          const threads = yield* store.threadsOfLive({ prefix: input.prefix, at })
          const mayShare = yield* Effect.forEach(threads, thread => (thread === null ? Effect.succeed(false) : callerMayShare(thread)))
          if (mayShare.includes(false))
            return yield* failure(
              'only someone who may share this thread gets a code for its invitation',
              'Ask whoever shared the thread to show the code (`notre invites code`).',
            )
          const code = [...(yield* random.randomBytes(codeLength))].map(byte => accessAlphabet[byte % accessAlphabet.length] ?? '0').join('')
          const expiresAt = at + codeTtlMillis
          const taken = yield* store.setShortCode({ prefix: input.prefix, shortHash: yield* hash(code), shortExpiresAt: expiresAt, at })
          if (!taken)
            return yield* failure(
              'this invitation has no unused personal link to open with a code',
              'Create a personal invitation (`notre invites create`), then show its code.',
            )

          return { code, expiresAt }
        }).pipe(Effect.withSpan('web guest code'))

      const revokeParticipant = (input: { readonly participant: string }) =>
        Effect.flatMap(now, at => store.revokeParticipant({ participant: input.participant, at })).pipe(
          Effect.withSpan('web participant revoke', { attributes: { participant: input.participant } }),
        )

      /**
       * A members invitation's link: like a named guest link, every browser waits with two match words, but the one who
       * lets it in is the installation owner and what it becomes is a new `person:<id>`, admitted by `members.admit`.
       */
      const mintMemberLink = (input: typeof webMemberSignIn.input.Type) =>
        Effect.gen(function* () {
          if (!(yield* callerIsOwner))
            return yield* failure(
              'only the installation owner mints a link that joins this installation',
              'Ask the owner to invite them (`notre members invite`).',
            )
          const at = yield* now
          const resolved = yield* originOf(input)
          const expiresAt = at + input.ttlSeconds * 1000
          const code = yield* randomToken(32)
          const prefix = memberPrefixOf(input.invitation)
          yield* store.pruneLogins(at)
          yield* store.insertLogin({
            codeHash: yield* hash(code),
            // The prefix stands in for the person until the waiting browser is given its own id.
            participant: { id: prefix, kind: 'human' },
            sessionDays: settings.sessionDays,
            createdAt: at,
            expiresAt,
            participantPrefix: prefix,
            ceiling: null,
            maxUses: input.maxUses,
            approval: true,
            shared: input.maxUses > 1,
            sharer: input.sharer ?? null,
            thread: null,
            deviceDays: null,
            mintedBy: null,
            host: new URL(resolved.origin).host,
          })

          // IF9: an installation invitation asks to join as a new person, so it reads `#join=`, never `#login=` (sign in as the minter).
          return { link: `${resolved.origin}/#join=${code}`, expiresAt, warnings: [...resolved.warnings] }
        }).pipe(Effect.withSpan('web member login'))

      const ownerOnly = (action: string) => failure(`only a person who owns this installation may ${action}`, 'Ask the installation owner to open Members.')

      const listMemberRequests = () =>
        Effect.gen(function* () {
          if (!(yield* callerIsOwner)) return yield* ownerOnly('see who waits to join')
          const at = yield* now

          return { requests: yield* joins.pendingMembers({ prefix: memberPrefixOf(''), at }) }
        }).pipe(Effect.withSpan('web member requests'))

      const decideMember = (input: typeof webMemberDecide.input.Type) =>
        Effect.gen(function* () {
          if (!(yield* callerIsOwner)) return yield* ownerOnly('let someone join')
          const at = yield* now
          const notWaiting = failure(
            `no browser is waiting to join with ${input.id}`,
            'It may have been decided already, or expired after ten minutes: ask them to open their link again.',
          )
          const waiting = yield* joins.waitingMember({ prefix: memberPrefixOf(''), idOrCode: input.id, at })
          if (waiting === null) return yield* notWaiting
          const decided = yield* joins.decide({ prefix: waiting.prefix, id: waiting.id, decision: input.decision, at })
          if (decided === null) return yield* notWaiting
          yield* closeMemberJoin(waiting.id, at)

          return { request: decided, decision: input.decision }
        }).pipe(Effect.withSpan('web member decide'))

      const revokeMemberLink = (input: typeof webMemberRevoke.input.Type) =>
        Effect.gen(function* () {
          if (!(yield* callerIsOwner)) return yield* ownerOnly('stop an invitation link')
          const at = yield* now
          const prefix = memberPrefixOf(input.invitation)

          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const ended = yield* store.revokeGuests({ prefix, at, stopOnly: true })
                yield* joins.revoke({ prefix, at })

                return { logins: ended.logins }
              }),
            )
            .pipe(Effect.catchTag('SqlError', cause => Effect.fail(failure(cause.message, 'Try stopping the invitation again.'))))
        }).pipe(Effect.withSpan('web member revoke'))

      const mintMemberCode = (input: typeof webMemberCode.input.Type) =>
        Effect.gen(function* () {
          if (!(yield* callerIsPerson) || !(yield* callerIsOwner)) return yield* ownerOnly('show a code that joins this installation')
          const at = yield* now
          const code = [...(yield* random.randomBytes(codeLength))].map(byte => accessAlphabet[byte % accessAlphabet.length] ?? '0').join('')
          const expiresAt = at + codeTtlMillis
          const taken = yield* store.setMemberShortCode({
            prefix: memberPrefixOf(input.invitation),
            shortHash: yield* hash(code),
            shortExpiresAt: expiresAt,
            at,
          })
          if (!taken)
            return yield* failure(
              'this invitation has no live link to open with a code',
              'Invite them again (`notre members invite`), then show the code of that invitation.',
            )

          return { code, expiresAt }
        }).pipe(Effect.withSpan('web member code'))

      /**
       * A new passphrase for one members invitation. It replaces the earlier one and turns away every browser still waiting
       * on the invitation: joins do not record whether a link or a passphrase opened them, so all of them go (people who
       * already joined stay). Shown once; the row holds only its tag and its slow hash.
       */
      const mintMemberPassphrase = (input: typeof webMemberPassphrase.input.Type) =>
        Effect.gen(function* () {
          if (!(yield* callerIsPerson) || !(yield* callerIsOwner)) return yield* ownerOnly('make a passphrase that joins this installation')
          const at = yield* now
          const resolved = yield* originOf(input)
          const prefix = memberPrefixOf(input.invitation)
          const format = input.format ?? Passphrase.defaultFormat
          let passphrase: string | null = null
          // Digits throw away one byte in forty; drawing again is rarer than one call in a thousand.
          while (passphrase === null) passphrase = Passphrase.of(yield* random.randomBytes(Passphrase.bytesFor(format)), format)
          const passphraseHash = yield* passwords
            .hash(passphrase)
            .pipe(Effect.mapError(cause => failure(`the passphrase could not be hashed: ${cause.message}`, 'Try making the passphrase again.')))
          const expiresAt = at + input.ttlSeconds * 1000
          const tag = yield* passphraseTagOf(passphrase)
          const codeHash = yield* hash(yield* randomToken(32))
          const cancelled = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const waiting = yield* joins.pendingCount({ prefix, at })
                yield* joins.revoke({ prefix, at })
                yield* store.insertPassphrase({
                  codeHash,
                  tag,
                  passphraseHash,
                  participant: { id: prefix, kind: 'human' },
                  prefix,
                  sessionDays: settings.sessionDays,
                  sharer: input.sharer ?? null,
                  createdAt: at,
                  expiresAt,
                  host: new URL(resolved.origin).host,
                })

                return waiting
              }),
            )
            .pipe(Effect.catchTag('SqlError', cause => Effect.fail(failure(cause.message, 'Try making the passphrase again.'))))

          return { passphrase: Passphrase.shown(passphrase), joinUrl: `${resolved.origin}/join`, expiresAt, cancelled }
        }).pipe(Effect.withSpan('web member passphrase', { attributes: { kind: input.format?.kind ?? 'words' } }))

      /**
       * An approved member join: the person is admitted first, as the installation owner (`members.admit` is idempotent
       * for one person and invitation, so a retried poll admits once), then the join is claimed for its one session.
       */
      const admitMember = (input: { readonly prefix: string; readonly participant: string }) =>
        Effect.gen(function* () {
          const owner = options.ownerParticipant
          const cannot = (why: string) =>
            failure(
              `you could not be added to this installation: ${why}`,
              'Reload the page; if it happens again, ask the person who invited you for a new link.',
            )
          if (owner === undefined) return yield* cannot('no owner is configured on this server')
          const kernel = yield* Kernel
          yield* kernel.invokeEncoded('members.admit', { invitation: input.prefix.slice(memberPrefixOf('').length), participant: input.participant }).pipe(
            withInvocation({ participant: owner, scope: {}, correlationId: 'web-member-join' }),
            Effect.provideService(CallerGrant, undefined),
            Effect.mapError(cause => cannot(cause instanceof Error ? cause.message : 'the invitation was refused')),
          )
        })

      /** In-process, as the kind's registered producer: the center accepts `web.access-request` from nobody else. */
      const asProducer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          withInvocation({ participant: webAccessProducer, scope: {}, correlationId: 'web-access-request' }),
          Effect.provideService(CallerGrant, undefined),
        )

      /**
       * The owner's `web.access-request` notification: who asks and the two-word match code, with Approve and Deny
       * actions and the two commands in the body. Never the browser's request id. With no receiver (`NoAdapter`) nothing
       * is recorded and the request still waits for `notre web requests`; a failed receiver is logged, never retried here.
       */
      const notifyOwner = (input: {
        readonly accessId: string
        readonly host: string
        readonly name: string | null
        readonly matchCode: string
        readonly role: AccessRequestRole
        readonly thread: string | null
        readonly at: number
        readonly expiresAt: number
      }) =>
        Effect.gen(function* () {
          const owner = options.ownerParticipant
          if (owner === undefined) {
            yield* Effect.logDebug('web-auth: no owner participant configured, so the access request is not notified', { host: input.host })
            return
          }
          // The thread's title as the owner reads it, so the row says what is asked for; never sent back to the browser.
          const title =
            input.thread === null
              ? null
              : yield* threadTitleOf(input.thread).pipe(withInvocation({ participant: owner, scope: {}, correlationId: 'web-access-request' }))
          const asks = askedPhrase({ role: input.role, thread: input.thread, threadTitle: title })
          const receipt = yield* asProducer(
            NotificationKinds.publish({
              kind: webAccessRequestKind,
              payload: { matchCode: input.matchCode, host: input.host, name: input.name },
              audience: { _tag: 'Owner' },
              eventId: webAccessDedupeKey(input.accessId),
              dedupeKey: webAccessDedupeKey(input.accessId),
              subject: { kind: webAccessRequestKind.id, id: input.accessId, label: input.matchCode },
              title: input.role === 'owner' ? `Someone asks to sign in to ${input.host} · ${input.matchCode}` : `Someone asks to ${asks} · ${input.matchCode}`,
              body: `${input.name ?? 'A visitor'} asks to ${input.role === 'owner' ? 'sign in' : asks}. Match code ${input.matchCode}. Approve: \`${approveCommandOf(input.matchCode)}\` · deny: \`${notreCommand} deny ${input.matchCode}\`. The request expires in five minutes.`,
              actions: webAccessActions,
              occurredAt: input.at,
              expiresAt: input.expiresAt,
            }),
          )
          if (receipt._tag === 'Failed')
            yield* Effect.logWarning('web-auth: the access request notification was not recorded; the request still waits in `notre web requests`', {
              message: receipt.message,
            })
        })

      /**
       * The installation owner's `web.member-join` notification: a browser waits on an installation invitation. Best
       * effort like the guest's: the row also shows in Settings › Members and `notre members joins`.
       */
      const notifyMemberJoin = (input: {
        readonly id: string
        readonly matchCode: string
        readonly device: string | null
        readonly host: string | null
        readonly at: number
        readonly expiresAt: number
      }) =>
        Effect.gen(function* () {
          const host = input.host ?? 'this installation'
          const on = input.device === null ? '' : ` on ${input.device}`
          const receipt = yield* asProducer(
            NotificationKinds.publish({
              kind: webMemberJoinKind,
              payload: { matchCode: input.matchCode, device: input.device, host },
              audience: { _tag: 'Owner' },
              eventId: webMemberJoinDedupeKey(input.id),
              dedupeKey: webMemberJoinDedupeKey(input.id),
              subject: { kind: webMemberJoinKind.id, id: input.id, label: input.matchCode },
              title: `Someone asks to join ${host} · ${input.matchCode}`,
              body: `A browser${on} opened your installation invitation and waits to join. Check it shows ${input.matchCode}. Approve: \`notre members join-decide '${input.matchCode}' --decision approve\` · deny: \`notre members join-decide '${input.matchCode}' --decision deny\`. The request expires in ten minutes.`,
              actions: webMemberJoinActions,
              occurredAt: input.at,
              expiresAt: input.expiresAt,
            }),
          ).pipe(Effect.catchCause(cause => Effect.succeed({ _tag: 'Failed' as const, message: String(cause) })))
          if (receipt._tag === 'Failed')
            yield* Effect.logDebug('web-auth: the owner was not notified of a browser waiting to join; it still shows in `notre members joins`', {
              message: receipt.message,
            })
        })

      /** Closes the owner's member-join notification once the browser is approved or turned away. */
      const closeMemberJoin = (joinId: string, at: number) =>
        asProducer(
          NotificationKinds.resolve({ kind: webMemberJoinKind, dedupeKey: webMemberJoinDedupeKey(joinId), resolution: 'resolved', resolvedAt: at }),
        ).pipe(
          Effect.catchCause(() => Effect.void),
          Effect.asVoid,
        )

      /** Closes the owner's notification once the request is decided, wherever it was decided. */
      const closeNotification = (accessId: string, at: number) =>
        asProducer(
          NotificationKinds.resolve({ kind: webAccessRequestKind, dedupeKey: webAccessDedupeKey(accessId), resolution: 'resolved', resolvedAt: at }),
        ).pipe(
          Effect.flatMap(receipt =>
            receipt._tag === 'Failed'
              ? Effect.logWarning('web-auth: the decided access request stays in the inbox until it expires', { message: receipt.message })
              : Effect.void,
          ),
        )

      /** One pre-auth request: a bounded pending row, its secret id for the browser only, and the owner's notification. */
      const askForAccess = (input: {
        readonly name?: string | undefined
        readonly userAgent?: string | undefined
        readonly address?: string | undefined
        readonly host?: string | undefined
        readonly thread?: string | undefined
        readonly role?: AccessRequestRole | undefined
      }) =>
        Effect.gen(function* () {
          const thread = input.thread?.trim() === '' ? null : (input.thread?.trim() ?? null)
          // D91: least privilege. A page on a thread that names no role asks to view it; one on no thread signs in.
          const role = input.role ?? (thread === null ? 'owner' : 'viewer')
          if (role !== 'owner' && thread === null)
            return yield* failure(
              `a request to ${role === 'viewer' ? 'view' : 'comment'} names no thread`,
              'Ask the person who shared it to send the thread’s link, open the thread’s link, then ask again from that page.',
            )
          const at = yield* now
          const address = input.address ?? 'unknown'
          const host = input.host ?? 'this machine'
          const trimmed = input.name?.trim() ?? ''
          const name = trimmed === '' ? null : trimmed
          const requestId = yield* randomToken(32)
          const accessId = accessCode(yield* random.randomBytes(10))
          const matchCode = wordCode(yield* random.randomBytes(3))
          const expiresAt = at + settings.requestTtlSeconds * 1000
          yield* store.pruneAccessRequests(at)
          const inserted = yield* store.insertAccessRequest({
            id: accessId,
            requestHash: yield* hash(requestId),
            name,
            userAgent: input.userAgent ?? null,
            address,
            host,
            matchCode,
            role,
            thread,
            createdAt: at,
            expiresAt,
            perAddressLimit: settings.requestLimitPerAddress,
            limit: settings.requestLimit,
          })
          if (inserted !== 'inserted') {
            const limit = inserted === 'address' ? settings.requestLimitPerAddress : settings.requestLimit
            return yield* new WebRateLimited({
              message:
                inserted === 'address'
                  ? `too many pending access requests from ${address}: at most ${String(limit)}`
                  : `too many pending access requests on this installation: at most ${String(limit)}`,
              hint: 'Approve or deny one with `notre web requests`, or wait five minutes for them to expire, then ask again.',
            })
          }
          yield* notifyOwner({ accessId, host, name, matchCode, role, thread, at, expiresAt })

          return { requestId, matchCode, host, expiresAt, ...pageHintOf(matchCode) }
        }).pipe(Effect.withSpan('web access request'))

      /** The browser's poll: approved hands it the one session token, once; every other state is a plain answer. */
      const accessStatus = (input: { readonly requestId: string }) =>
        Effect.gen(function* () {
          const at = yield* now
          const requestHash = yield* hash(input.requestId)
          const found = yield* store.accessRequestByHash({ requestHash, at })
          if (found === null) {
            const join = yield* joins.byHash({ requestHash, at })
            if (join !== null) return yield* joinStatus({ requestHash, at, join })
          }
          if (found === null)
            return yield* failure(
              'this access request is not known',
              'Ask again from the sign-in page: a request expires after five minutes, and its id stays in that browser only.',
            )
          if (found.status === 'pending')
            return {
              _tag: 'Pending' as const,
              matchCode: found.row.match_code,
              host: found.row.host,
              expiresAt: found.row.expires_at,
              ...pageHintOf(found.row.match_code),
            }
          if (found.status === 'denied') return { _tag: 'Denied' as const }
          if (found.status === 'expired') return { _tag: 'Expired' as const }
          if (found.status === 'used') return { _tag: 'Used' as const }
          const token = `${tokenPrefix}${yield* randomToken(32)}`
          const claimed = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const claim = yield* store.claimAccessRequest({ requestHash, at })
                if (claim === null) return null
                const expiresAt = at + claim.sessionDays * dayMillis
                const sessionId = yield* randomToken(16)
                yield* store.insertSession({
                  id: sessionId,
                  tokenHash: yield* hash(token),
                  participant: claim.participant,
                  createdAt: at,
                  expiresAt,
                  userAgent: found.row.user_agent,
                  address: found.row.address,
                  ceiling: claim.ceiling,
                  deviceDays: null,
                  pairedBy: null,
                  host: null,
                })

                return { participant: claim.participant, sessionId, expiresAt, thread: claim.thread }
              }),
            )
            .pipe(
              // The transaction can fail at the SQL layer before a store call maps it: the browser gets one recovery path.
              Effect.catchTag('SqlError', cause =>
                Effect.fail(
                  failure(
                    `the access request could not be completed: ${cause.message}`,
                    'Ask again from the sign-in page; the owner approves the new request in one step.',
                  ),
                ),
              ),
            )

          if (claimed === null) return { _tag: 'Used' as const }
          return {
            _tag: 'Approved' as const,
            token,
            sessionId: claimed.sessionId,
            participant: claimed.participant,
            expiresAt: claimed.expiresAt,
            ...(claimed.thread === null ? {} : { thread: claimed.thread }),
          }
        }).pipe(Effect.withSpan('web access status'))

      /** A guest join's poll: the sharer's name on every answer, and on approval the one `@guest` session for its thread. */
      const joinStatus = (input: {
        readonly requestHash: string
        readonly at: number
        readonly join: {
          readonly row: {
            readonly sharer: string | null
            readonly match_code: string
            readonly expires_at: number
            readonly prefix: string
            readonly participant: string
          }
          readonly status: string
        }
      }) =>
        Effect.gen(function* () {
          const sharer = input.join.row.sharer ?? 'the person who shared it'
          const { status, row } = input.join
          const member = isMemberPrefix(row.prefix)
          if (status === 'pending')
            return {
              _tag: 'Pending' as const,
              matchCode: row.match_code,
              host: sharer,
              expiresAt: row.expires_at,
              approveCommand: member ? `notre members join-decide '${row.match_code}' --decision approve` : `notre invites approve ${row.match_code}`,
              otherHome: false,
              sharer,
            }
          if (status === 'denied') return { _tag: 'Denied' as const, sharer }
          if (status === 'expired') return { _tag: 'Expired' as const, sharer }
          if (status === 'used') return { _tag: 'Used' as const }
          if (member) yield* admitMember({ prefix: row.prefix, participant: (yield* joinParticipantOf(row)).id })
          const claimed = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const claim = yield* joins.claim({ requestHash: input.requestHash, at: input.at })
                if (claim === null) return null
                const signedIn = yield* startSession({
                  consumed: {
                    participant: claim.participant,
                    sessionDays: claim.row.session_days,
                    ceiling: claim.row.ceiling,
                    prefix: claim.row.prefix,
                    approval: true,
                    sharer: claim.row.sharer,
                    thread: claim.row.thread,
                    deviceDays: null,
                    pairedBy: null,
                    host: claim.row.host,
                  },
                  input: { userAgent: claim.row.user_agent ?? undefined, address: claim.row.address ?? undefined },
                  browserHash: claim.row.browser_hash,
                  at: input.at,
                })

                return signedIn
              }),
            )
            .pipe(
              Effect.catchTag('SqlError', cause =>
                Effect.fail(failure(`the guest sign-in could not be completed: ${cause.message}`, 'Reload the page; the approval is kept.')),
              ),
            )
          if (claimed === null) return { _tag: 'Used' as const }

          return { _tag: 'Approved' as const, ...claimed }
        })

      const decisionHints = {
        missing: (id: string) =>
          failure(
            `no pending access request ${id}`,
            'List them with `notre web requests`, then pass the id or the two-word match code the waiting page shows; a request expires five minutes after it is made.',
          ),
        ambiguous: (id: string) =>
          failure(`two pending access requests show the match code ${id}`, 'List them with `notre web requests` and approve the one you mean by its id.'),
        denied: () => failure('that access request was already refused', 'Ask the browser to request access again, then compare the new match code.'),
        expired: () => failure('that access request expired', 'Ask the browser to request access again: a request only waits five minutes for its owner.'),
        approved: () =>
          failure(
            'that access request was already approved',
            'Its browser receives the session on its next poll; a new sign-in needs a new request and a new match code.',
          ),
        used: () => failure('that access request already signed a browser in', 'Ask the browser to request access again for another session.'),
      } as const

      /** The request the owner named by id or by match code; the decision itself stays one conditional UPDATE on that id. */
      const requestIdOf = (input: { readonly id: string; readonly at: number }) =>
        Effect.gen(function* () {
          const resolved = yield* store.resolveAccessId({ idOrCode: input.id, at: input.at })
          if (resolved._tag === 'Found') return resolved.id
          return yield* decisionHints[resolved._tag === 'Ambiguous' ? 'ambiguous' : 'missing'](input.id)
        })

      /**
       * The owner's explicit approval: only a pending, unexpired request changes. An owner grant speaks for the approver;
       * View or Comment (D92) admits a numbered guest of the request's one thread through `invites.admit`, so the person
       * is listed in that thread's Share, where Remove ends the session. The role asked is the ceiling (D91).
       */
      const approveAccess = (input: { readonly id: string; readonly as?: AccessRequestRole | undefined }) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const at = yield* now
          const id = yield* requestIdOf({ id: input.id, at })
          const found = yield* store.pendingAccessRequest({ id, at })
          if (!found.pending) return yield* decisionHints[found.reason](input.id)
          const asked = found.request
          const role = input.as ?? asked.role
          if (accessRoleRank[role] > accessRoleRank[asked.role])
            return yield* failure(
              `this request asked to ${verbOf(asked.role)}, so it cannot be approved to ${verbOf(role)}`,
              `Approve it as asked, or as less; for more, ask them to request it again from the page.`,
            )
          if (role === 'owner') {
            const participant = participantOf(invocation.participant)
            const decided = yield* store.approveAccessRequest({ id, participant, sessionDays: settings.sessionDays, at })
            if (!decided.approved) return yield* decisionHints[decided.reason](input.id)
            yield* closeNotification(id, at)

            return { request: decided.request, participant }
          }
          if (asked.thread === null)
            return yield* failure(
              'this request names no thread, so there is nothing to view or comment on',
              'Approve it as the owner, or deny it and send them the thread’s link to ask from.',
            )
          const admitted = yield* admit({ thread: asked.thread, role, name: asked.name, expiresAt: asked.expiresAt + settings.sessionDays * dayMillis })
          const participant = { id: admitted.participant, kind: 'human' as const }
          // No link was minted for this guest, so its invitation is filed under the thread here.
          yield* links.record({ prefix: admitted.participant.slice(0, admitted.participant.lastIndexOf(':')), thread: asked.thread })
          const decided = yield* store.approveAccessRequest({ id, participant, sessionDays: settings.sessionDays, ceiling: '@guest', at })
          if (!decided.approved) {
            // Someone decided first: the guest admitted for nobody is removed again, best effort.
            yield* Kernel.pipe(
              Effect.flatMap(kernel => kernel.invokeEncoded('invites.revoke', { id: admitted.invite, confirm: true })),
              Effect.catchCause(cause => Effect.logWarning('web-auth: an unused admission stays in Share until it is removed there', { cause: String(cause) })),
            )
            return yield* decisionHints[decided.reason](input.id)
          }
          yield* closeNotification(id, at)

          return { request: decided.request, participant }
        }).pipe(Effect.withSpan('web access approve'))

      /** D92: the guest a View or Comment approval becomes, granted and listed by invites; its refusal is the answer. */
      const admit = (input: { readonly thread: string; readonly role: 'viewer' | 'commenter'; readonly name: string | null; readonly expiresAt: number }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const output = yield* kernel
            .invokeEncoded('invites.admit', {
              thread: input.thread,
              role: input.role,
              expiresAt: input.expiresAt,
              ...(input.name === null ? {} : { name: input.name }),
            })
            .pipe(Effect.catch(error => Effect.fail(admitFailure(error))))
          return yield* Schema.decodeUnknownEffect(Admitted)(output).pipe(
            Effect.mapError(() => failure('invites.admit returned an unexpected answer', 'Retry; if it keeps failing, run `notre doctor`.')),
          )
        })

      /** The thread's title as the caller reads it; null when it is gone, unreadable, or threads is off. */
      const threadTitleOf = (thread: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const output = yield* kernel.invokeEncoded('threads.get', { thread })

          return Option.getOrNull(Option.map(Schema.decodeUnknownOption(ThreadTitle)(output), found => found.title))
        }).pipe(Effect.orElseSucceed(() => null))

      const denyAccess = (input: { readonly id: string }) =>
        Effect.gen(function* () {
          const at = yield* now
          const id = yield* requestIdOf({ id: input.id, at })
          const decided = yield* store.denyAccessRequest({ id, at })
          if (!decided.denied) return yield* decisionHints[decided.reason](input.id)
          yield* closeNotification(id, at)

          return { request: decided.request }
        }).pipe(Effect.withSpan('web access deny'))

      /** A request naming a thread carries its title as the listing owner reads it, so they know what they let someone see. */
      const withTitle = (request: AccessRequest) =>
        request.thread === null
          ? Effect.succeed(request)
          : Effect.map(threadTitleOf(request.thread), title => (title === null ? request : { ...request, threadTitle: title }))

      const listAccessRequests = () =>
        Effect.gen(function* () {
          const at = yield* now
          const requests = yield* Effect.forEach(yield* store.pendingAccessRequests(at), withTitle, { concurrency: 4 })
          const last = yield* store.lastExpiredAccessRequest(at)

          return { requests, lastExpired: last === null ? null : yield* withTitle(last) }
        }).pipe(Effect.withSpan('web access list'))

      return [
        contribute(webSignIn).impl({ name: 'web', strength: 'default', run: mintLink }),
        contribute(webOrigins).impl({ name: 'web', run: () => listOrigins }),
        contribute(webListenOnLan).impl({ name: 'web', run: () => listenOnLan }),
        contribute(webPublicOrigin).impl({ name: 'web', run: () => Effect.succeed({ origin: settings.publicUrl?.replace(/\/+$/u, '') ?? null }) }),
        contribute(webRedeem).impl({ name: 'web', strength: 'default', run: redeemCode }),
        contribute(webResume).impl({ name: 'web', strength: 'default', run: resumeSession }),
        contribute(webTailnet).impl({ name: 'web', strength: 'default', run: tailnetSignIn }),
        contribute(webPasskeyChallenge).impl({ name: 'web', strength: 'default', run: passkeys.challenge }),
        contribute(webPasskeySave).impl({ name: 'web', strength: 'default', run: passkeys.save }),
        contribute(webPasskeyRecoverChallenge).impl({ name: 'web', strength: 'default', run: passkeys.recoverChallenge }),
        contribute(webPasskeyRecover).impl({ name: 'web', strength: 'default', run: passkeys.recover }),
        contribute(webPasskeyRemove).impl({ name: 'sqlite', strength: 'default', run: removePasskey }),
        contribute(webPinStatus).impl({ name: 'web', strength: 'default', run: phonePins.status }),
        contribute(webPinSave).impl({ name: 'web', strength: 'default', run: phonePins.save }),
        contribute(webPinClear).impl({ name: 'web', strength: 'default', run: phonePins.clear }),
        contribute(webPinUnlock).impl({ name: 'web', strength: 'default', run: phonePins.unlock }),
        contribute(webPinActivity).impl({ name: 'web', strength: 'default', run: phonePins.activity }),
        contribute(webPinRemove).impl({ name: 'sqlite', strength: 'default', run: removePhonePin }),
        contribute(webSessions).impl({ name: 'sqlite', strength: 'default', run: listSessions }),
        contribute(webRevoke).impl({ name: 'sqlite', strength: 'default', run: revokeSession }),
        contribute(webExtend).impl({ name: 'sqlite', strength: 'default', run: extendSession }),
        // A session living longer than the ceiling is a longer door into this server, so past `sessionMaxDays` from its
        // creation a person decides: an agent can ask for the extension but never grant itself one.
        contribute(webExtend).admit({
          name: 'ceiling-approval',
          guard: input =>
            Effect.gen(function* () {
              const at = yield* now
              const found = yield* store.findSession(input.id)

              // An ended session is the implementation's refusal to name, not an approval question.
              if (found === null || found.revokedAt !== null || found.expiresAt <= at) return Verdict.allow
              const proposed = Math.max(found.expiresAt, at + input.days * dayMillis)
              const ceiling = found.createdAt + settings.sessionMaxDays * dayMillis
              return proposed > ceiling
                ? Verdict.ask(
                    `extending a browser session to ${String(input.days)} days from now is past plugins.builtin.web-auth.config.sessionMaxDays (${String(settings.sessionMaxDays)} days); a person must approve`,
                  )
                : Verdict.allow
            }).pipe(
              Effect.catchTag('WebFailure', error =>
                Effect.succeed(
                  Verdict.deny(
                    `the browser session ${input.id} could not be read to check its ceiling (${error.message}); retry, or run \`notre doctor\` if it keeps failing`,
                  ),
                ),
              ),
            ),
        }),
        contribute(webGuestSignIn).impl({ name: 'web', strength: 'default', run: mintGuestLink }),
        contribute(webMemberSignIn).impl({ name: 'web', strength: 'default', run: mintMemberLink }),
        contribute(webMemberRequests).impl({ name: 'web', strength: 'default', run: listMemberRequests }),
        contribute(webMemberDecide).impl({ name: 'web', strength: 'default', run: decideMember }),
        contribute(webMemberRevoke).impl({ name: 'web', strength: 'default', run: revokeMemberLink }),
        contribute(webMemberCode).impl({ name: 'web', strength: 'default', run: mintMemberCode }),
        contribute(webMemberPassphrase).impl({ name: 'web', strength: 'default', run: mintMemberPassphrase }),
        contribute(webGuestSessions).impl({ name: 'sqlite', strength: 'default', run: listGuestSessions }),
        contribute(webGuestRelink).impl({ name: 'sqlite', strength: 'default', run: relinkGuest }),
        contribute(webGuestRevoke).impl({ name: 'sqlite', strength: 'default', run: revokeGuests }),
        contribute(webGuestRemove).impl({ name: 'sqlite', strength: 'default', run: removeOneGuest }),
        contribute(webGuestRequests).impl({ name: 'sqlite', strength: 'default', run: listGuestRequests }),
        contribute(webGuestDecide).impl({ name: 'sqlite', strength: 'default', run: decideGuest }),
        contribute(webGuestCode).impl({ name: 'web', strength: 'default', run: mintGuestCode }),
        contribute(webParticipantRevoke).impl({ name: 'sqlite', strength: 'default', run: revokeParticipant }),
        contribute(webRequestAccess).impl({ name: 'web', strength: 'default', run: askForAccess }),
        contribute(webRequestStatus).impl({ name: 'web', strength: 'default', run: accessStatus }),
        contribute(webAccessRequests).impl({ name: 'sqlite', strength: 'default', run: listAccessRequests }),
        contribute(webApproveAccess).impl({ name: 'sqlite', strength: 'default', run: approveAccess }),
        contribute(webDenyAccess).impl({ name: 'sqlite', strength: 'default', run: denyAccess }),
        whenLoaded(exposures),
        contributeUi({
          plugin: 'web-auth',
          entries: [pairPhonePanel, pairPhoneLauncher, accessRequestsPanel, signOutTimerSettingsSection, browsersSettingsSection, phoneLockSettingsSection],
        }),
      ]
    }),
  })
