import { defineOperation } from '@notrecode/kernel/operation'
import { ClientInfo } from '@notrecode/transport/client'
import { Schema } from 'effect'

/**
 * Who is connected to this installation's server, what each client is running right now, and the row history of past
 * sessions. All three answer `@admin` only: they name every connected participant, its address, its host and the
 * threads it touches (rule 11). In-flight state is memory only; the history is one row per session, never per call.
 */

const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** Bounds every string that reaches an answer, so a self-reported client cannot grow a snapshot. */
const Text = (maximum: number) => Schema.String.check(Schema.isMaxLength(maximum))

/**
 * The operations an agent turn runs. `activeTurns` counts in-flight calls in this named family, so adding a turn
 * operation is one edit here, not a new field on the answer (rule 3).
 */
export const turnOperations: ReadonlySet<string> = new Set(['agent.prompt', 'agent.run', 'runs.start', 'runs.resume'])

export const SessionTransport = Schema.Literals(['websocket', 'relay', 'http'])
export type SessionTransport = typeof SessionTransport.Type

export const SessionVia = Schema.Literals(['token', 'device', 'peer'])
export type SessionVia = typeof SessionVia.Type

export const SessionParticipant = Schema.Struct({
  /** The participant id the transport authenticated, never taken from the connection's own claims. */
  id: Text(200),
  kind: Text(40),
  /** Set for a federation peer (another installation speaking for this participant), else null. */
  installation: Schema.NullOr(Text(200)),
})
export type SessionParticipant = typeof SessionParticipant.Type

/** One call running right now: the request id the transport tracks, its operation and the input's top-level thread. */
export const InFlightCall = Schema.Struct({
  requestId: Text(200),
  operation: Text(200),
  kind: Schema.Literals(['invoke', 'stream']),
  /** The input's top-level `thread` string when it has one; no other payload is kept. */
  thread: Schema.NullOr(Text(200)),
  since: Millis,
})
export type InFlightCall = typeof InFlightCall.Type

/** One connection or HTTP client, as of the last change: `server.clients` answers these. */
export const ClientSession = Schema.Struct({
  id: Text(200),
  transport: SessionTransport,
  participant: SessionParticipant,
  via: SessionVia,
  /** Self-reported and untrusted, shown as given; null for a client that did not say (an old `notre`). */
  client: Schema.NullOr(ClientInfo),
  /** The name this browser or device gave itself on this server (`clients.rename`); null shows what the client reports. */
  name: Schema.NullOr(Text(80)),
  remoteAddress: Schema.NullOr(Text(255)),
  /** The address is not loopback (a relay channel is always remote). */
  remote: Schema.Boolean,
  openedAt: Millis,
  lastSeenAt: Millis,
  closedAt: Schema.NullOr(Millis),
  calls: Count,
  inFlight: Schema.Array(InFlightCall),
  /** The session holding the call that asked, when the transport attributes it (`CurrentInvocation` correlation id). */
  self: Schema.Boolean,
  /** The browser login (`web.sessions` id) whose token opened it; null for a server token, a device or a peer. */
  login: Schema.NullOr(Text(200)),
})
export type ClientSession = typeof ClientSession.Type

/** A persisted session, the shape `server.history` answers: a `ClientSession` without what only memory knows. */
export const HistorySession = Schema.Struct({
  id: Text(200),
  transport: SessionTransport,
  participant: SessionParticipant,
  via: SessionVia,
  client: Schema.NullOr(ClientInfo),
  remoteAddress: Schema.NullOr(Text(255)),
  remote: Schema.Boolean,
  openedAt: Millis,
  lastSeenAt: Millis,
  closedAt: Schema.NullOr(Millis),
  calls: Count,
})
export type HistorySession = typeof HistorySession.Type

export class ServerClientsStorageFailure extends Schema.TaggedError<ServerClientsStorageFailure>()('ServerClientsStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The titles of the threads the in-flight calls name, read through `threads.get` as the caller: a thread it may not
 * read, one with no title and every thread while the threads plugin is off are left out, and the call keeps its id.
 */
const ThreadTitles = Schema.Record(Text(200), Schema.String)

/** The hint a process that runs no server gets instead of an empty list: where to go and what to run. */
export const notServingHint = 'No server runs in this process; start it with notre serve, then run notre server clients --remote-url <address>'

/** What `server.clients` answers and `server.activity` sends on each change: the chip and the Clients panel draw it. */
export const ClientsView = Schema.Struct({
  /** This process runs a server profile and tracks its connections; `false` means the other fields are empty. */
  serving: Schema.Boolean,
  hint: Schema.NullOr(Schema.String),
  clients: Schema.Array(ClientSession),
  /** Sessions whose address is not loopback. */
  remote: Count,
  /** In-flight calls in `turnOperations` (`agent.prompt`, `agent.run`, `runs.start`, `runs.resume`). */
  activeTurns: Count,
  threadTitles: ThreadTitles,
})
export type ClientsView = typeof ClientsView.Type

export const serverClients = defineOperation({
  id: 'server.clients',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Who is connected to this installation’s server right now: each session’s participant, transport, how it proved who it is, the client it says it is, its address and host, when it opened, how many calls it made and which calls run in flight (with the thread each touches), plus how many are remote, how many agent turns are running and the titles of the threads the caller may read. In this process’s server only: a process that runs no server answers `serving: false` with the command that reaches one. @admin only, read-only.',
  input: Schema.Struct({}),
  output: ClientsView,
})

export const serverHistory = defineOperation({
  id: 'server.history',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Past client sessions of this installation’s server, newest first: one row per session (never per call) with who connected, how, from which address and host, when it opened and closed and how many calls it made. Answers from the SQLite rows, so a process that runs no server still reads what its server recorded. Keeps `historyDays` (default 30) and prunes older closed rows. @admin only, read-only; `limit` and `participant` narrow the list.',
  input: Schema.Struct({
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    participant: Schema.optionalKey(Text(200)),
  }),
  output: Schema.Struct({ sessions: Schema.Array(HistorySession) }),
  error: ServerClientsStorageFailure,
})

export const serverActivity = defineOperation({
  id: 'server.activity',
  kind: 'subscription',
  exposure: ['admin'],
  description:
    'Follow the connected clients: the current `server.clients` answer first, then one new answer per change (a session opens or closes, a call starts or ends), at most four per second. `calls: false` skips the changes that are only calls: an answer comes when a session opens, closes or is renamed, or the running turns change. In this process only, like `server.clients`. @admin only, read-only.',
  input: Schema.Struct({
    calls: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'false: answer only when the sessions, their names or the running turns change, not on every call; omitted follows every call.',
    }),
  }),
  output: ClientsView,
  onGenerationChange: 'restart',
})

/** Why `clients.disconnect` or `clients.revoke` did nothing: who asked, what the session is, or what is not loaded. */
export class ClientActionRefused extends Schema.TaggedError<ClientActionRefused>()('ClientActionRefused', {
  session: Schema.String,
  reason: Schema.Literals(['not-serving', 'not-connected', 'not-revocable', 'current-browser', 'no-devices', 'no-logins', 'revoke-failed']),
  message: Schema.String,
  hint: Schema.String,
}) {}

export const clientsDisconnect = defineOperation({
  id: 'clients.disconnect',
  kind: 'mutation',
  personOnly: {
    step: 'end it from the Clients panel, or with `notre clients`',
    undo: 'the client dials again with the same credential; revoke it to keep it out',
  },
  exposure: ['admin'],
  description:
    'End one connected session of this server from the server side: its socket closes and its calls stop. The client may dial again with the same credential; `clients.revoke` keeps a paired device out. Only a person may, or the owner’s own agent in full access (the owner is told); runs only when the person asked. @admin.',
  input: Schema.Struct({ session: Text(200).annotate({ description: 'The session id `server.clients` lists.' }) }),
  output: Schema.Struct({ session: Schema.String, disconnected: Schema.Boolean }),
  error: ClientActionRefused,
})

export const clientsRevoke = defineOperation({
  id: 'clients.revoke',
  kind: 'mutation',
  personOnly: {
    optIn: 'confirm',
    step: 'revoke it from the Clients panel, or with `notre clients`',
    undo: 'pair the device or sign in again to restore access',
  },
  exposure: ['admin'],
  description:
    'Revoke the credential behind one session, not only its socket: a paired device (`devices.revoke`) or a browser sign-in (`web.revoke`). Its credential is refused from the next call and its open sessions close. Without `confirm: true` it only answers what it would revoke. The browser making this call is refused unless `self: true`. Only a person may, or the owner’s own agent in full access (the owner is told); runs only when the person asked. Pair or sign in again to restore access. @admin.',
  input: Schema.Struct({
    session: Text(200).annotate({ description: 'The session id `server.clients` lists; a paired device’s or a browser sign-in’s.' }),
    confirm: Schema.optionalKey(Schema.Boolean).annotate({ description: 'true revokes; absent or false answers the preview and changes nothing.' }),
    self: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'true also revokes the browser sign-in making this call, which signs this browser out. Absent refuses it.',
    }),
  }),
  output: Schema.Struct({
    session: Schema.String,
    /** What was (or would be) revoked: a paired device or a browser login. */
    kind: Schema.Literals(['device', 'login']),
    /** The device id or the login id. */
    target: Schema.String,
    revoked: Schema.Boolean,
  }),
  error: ClientActionRefused,
})

/**
 * Rename yourself on the server you are visiting, as Tailscale names a machine and Figma a guest: the name is the
 * caller's own, never another session's, so it needs no person check beyond the caller being connected.
 */
export const clientsRename = defineOperation({
  id: 'clients.rename',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Name the browser or device making this call as this server lists it (the clients popover, the Clients panel, notre server clients), instead of what the client reports ("NOTREcode web"). Kept for its browser sign-in or paired device, so other tabs, a reconnect and a server restart keep it; a session on a server token keeps it until it closes (`kept: false`). `null` or an empty name goes back to what the client reports. Runs only when the person asked. @admin.',
  input: Schema.Struct({
    name: Schema.NullOr(Text(80)).annotate({ description: 'The new name, at most 80 characters; null or empty clears it.' }),
  }),
  output: Schema.Struct({
    session: Schema.String,
    name: Schema.NullOr(Schema.String),
    /** The name outlives this session: it belongs to the session's browser login or paired device. */
    kept: Schema.Boolean,
  }),
  error: Schema.Union([ClientActionRefused, ServerClientsStorageFailure]),
})

export const operations = [serverClients, serverHistory, serverActivity, clientsDisconnect, clientsRevoke, clientsRename]
