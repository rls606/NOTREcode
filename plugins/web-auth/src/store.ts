import type { Migration } from '@notrecode/storage'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { type AccessRequest, AccessRequestRole, WebFailure, WebGuestSession, WebParticipant, WebSession } from './contracts.ts'
import { deviceOf, isPhone } from './device.ts'
import { makePhonePinStore, phonePinMigration, type PhoneSession } from './phone-pin-store.ts'
import { guestJoinHostMigration, guestJoinsMigration } from './guest-joins.ts'
import { guestLinksMigration } from './guest-links.ts'

/**
 * The ledger key these tables were created under while sign-in lived in web-app: an installation that already has them
 * must not run their `CREATE TABLE` again, so the key outlives the move.
 */
export const migrationLedger = 'web-app'

/**
 * Two tables: the sign-in links and the browser sessions they mint. Neither a code nor a session token is stored, only
 * its SHA-256 hex, so a reader of the database cannot sign in. Redeeming a code is one conditional `UPDATE`, which is
 * what makes a code single-use under two browsers racing on the same link.
 */
export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-web-logins',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE web_logins (
          code_hash TEXT PRIMARY KEY,
          participant TEXT NOT NULL,
          session_days INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          used_at INTEGER
        )`,
      ),
    ),
  },
  {
    id: '002-web-sessions',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE web_sessions (
          id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          participant TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER,
          expires_at INTEGER NOT NULL,
          revoked_at INTEGER,
          user_agent TEXT,
          address TEXT
        )`,
      ),
    ),
  },
  {
    id: '003-web-guests',
    // An invitation's link mints numbered guests (`guest:<inviteId>:<n>`), up to `max_uses` and for a bounded TTL; its
    // sessions carry the ceiling name the credential must resolve to, so a guest never widens past `@guest`.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE web_logins ADD COLUMN participant_prefix TEXT`,
          sql`ALTER TABLE web_logins ADD COLUMN ceiling TEXT`,
          sql`ALTER TABLE web_logins ADD COLUMN max_uses INTEGER NOT NULL DEFAULT 1`,
          sql`ALTER TABLE web_logins ADD COLUMN uses INTEGER NOT NULL DEFAULT 0`,
          sql`ALTER TABLE web_logins ADD COLUMN revoked_at INTEGER`,
          sql`ALTER TABLE web_sessions ADD COLUMN ceiling TEXT`,
        ]),
      ),
    ),
  },
  {
    id: '004-web-access-requests',
    // A browser asks the owner to sign it in (VISION §5.14): the browser holds the request id, the store only its hash; the
    // owner sees the match code, never the request id, and one approved request yields one session.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE web_access_requests (
            id TEXT PRIMARY KEY,
            request_hash TEXT NOT NULL UNIQUE,
            name TEXT,
            user_agent TEXT,
            address TEXT NOT NULL,
            host TEXT NOT NULL,
            match_code TEXT NOT NULL,
            status TEXT NOT NULL,
            participant TEXT,
            session_days INTEGER,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            decided_at INTEGER,
            claimed_at INTEGER
          )`,
          sql`CREATE INDEX web_access_requests_pending ON web_access_requests (status, expires_at)`,
          sql`CREATE INDEX web_access_requests_address ON web_access_requests (address, status, expires_at)`,
        ]),
      ),
    ),
  },
  guestJoinsMigration,
  {
    // One guest of a link for anyone can be removed alone (D86): its session keeps the hash of the browser id the page
    // sent, so that browser is refused on the same link (D87), and `removed_at` tells a removal from a whole-link revoke.
    id: '006-web-guest-removal',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(Effect.all([sql`ALTER TABLE web_sessions ADD COLUMN browser_hash TEXT`, sql`ALTER TABLE web_sessions ADD COLUMN removed_at INTEGER`])),
    ),
  },
  {
    // A request asks for a role on one thread (multiplayer D91): `role` is what was asked (NULL on older rows: owner),
    // `thread` the thread it names, and `ceiling` what an approval as a guest sets on the session it mints (D92).
    id: '007-web-access-request-role',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE web_access_requests ADD COLUMN role TEXT`,
          sql`ALTER TABLE web_access_requests ADD COLUMN thread TEXT`,
          sql`ALTER TABLE web_access_requests ADD COLUMN ceiling TEXT`,
        ]),
      ),
    ),
  },
  {
    // A paired device (Pair a phone) carries its lifetime in days instead of a fixed end: each use slides `expires_at`
    // to that many days past the use, and the idle window of hours does not apply. Null keeps a browser session.
    // Last although numbered 005 (upstream's, merged after this fork's 006 and 007): the runner applies every id it has
    // not recorded, whatever its place, so a home that already ran 006 and 007 still gets it, and its columns touch
    // nothing the others add.
    id: '005-web-devices',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(Effect.all([sql`ALTER TABLE web_logins ADD COLUMN device_days INTEGER`, sql`ALTER TABLE web_sessions ADD COLUMN device_days INTEGER`])),
    ),
  },
  {
    id: '006-web-paired-by',
    // The paired device whose session minted this link, and the sign-in it became: one device across origins, ended by one revoke.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(Effect.all([sql`ALTER TABLE web_logins ADD COLUMN paired_by TEXT`, sql`ALTER TABLE web_sessions ADD COLUMN paired_by TEXT`])),
    ),
  },
  {
    // PR #82 review: listing invitations read every session for each one's guests, and revoking or removing a guest
    // scanned them too. The participant id the guest reads and the removal match on, and the prefix a revoke ends
    // codes by, are indexed; additive, so a home that has the tables keeps every row.
    id: '008-web-guest-index-pr82',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE INDEX IF NOT EXISTS web_sessions_participant ON web_sessions (json_extract(participant, '$.id'))`,
          sql`CREATE INDEX IF NOT EXISTS web_logins_prefix ON web_logins (participant_prefix)`,
        ]),
      ),
    ),
  },
  {
    id: '007-web-host',
    // The `Host` a link was minted for and a session was signed in on: a token presented on another origin is refused, and
    // a code redeemed on another one is not a code at all. Null on older rows, which stay unbound.
    // Last although numbered 007 (upstream's, merged after this fork's 008): the runner applies every id it has not
    // recorded, whatever its place, so a home that already ran 008-web-guest-index-pr82 still gets it, and an upstream
    // home that ran it gets this fork's 005 to 008; its columns touch nothing the others add.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(Effect.all([sql`ALTER TABLE web_logins ADD COLUMN host TEXT`, sql`ALTER TABLE web_sessions ADD COLUMN host TEXT`])),
    ),
  },
  guestJoinHostMigration,
  {
    id: '008-web-passkeys',
    // A paired phone's passkey: only its public key, tied to the session that saved it, so a revoke of that device ends
    // it too. A challenge is stored as its hash, answers once, and names the session (saving) or nobody (recovering).
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE web_passkeys (
            credential_id TEXT PRIMARY KEY,
            user_handle TEXT NOT NULL UNIQUE,
            session_id TEXT NOT NULL,
            rp_id TEXT NOT NULL,
            public_key TEXT NOT NULL,
            counter INTEGER NOT NULL,
            backup_eligible INTEGER NOT NULL,
            backed_up INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            last_used_at INTEGER,
            revoked_at INTEGER
          )`,
          sql`CREATE INDEX web_passkeys_session ON web_passkeys (session_id)`,
          sql`CREATE TABLE web_passkey_challenges (
            challenge_hash TEXT PRIMARY KEY,
            session_id TEXT,
            user_handle TEXT,
            host TEXT NOT NULL,
            address TEXT,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            used_at INTEGER
          )`,
          sql`CREATE INDEX web_passkey_challenges_address ON web_passkey_challenges (address, expires_at)`,
        ]),
      ),
    ),
  },
  phonePinMigration,
  guestLinksMigration,
  {
    id: '012-web-shared-links',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([sql`ALTER TABLE web_guest_joins ADD COLUMN browser_hash TEXT`, sql`ALTER TABLE web_logins ADD COLUMN shared INTEGER NOT NULL DEFAULT 0`]),
      ),
    ),
  },
  {
    // An installation invitation's passphrase (plans/work/instance-invites.md IF10) is a login row whose code nobody
    // holds: `passphrase_tag` finds it (a SHA-256 of its first two words) and `passphrase_hash` (PBKDF2) checks it.
    // migration-guard-allow: used and expired sign-in rows are pruned at each mint; on 20,000 made-up ones the two columns and the partial index take 1.4 ms in memory (2027-01-01), once
    id: '013-web-member-passphrase',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE web_logins ADD COLUMN passphrase_tag TEXT`,
          sql`ALTER TABLE web_logins ADD COLUMN passphrase_hash TEXT`,
          sql`CREATE INDEX web_logins_passphrase ON web_logins (passphrase_tag) WHERE passphrase_tag IS NOT NULL`,
        ]),
      ),
    ),
  },
]

const PasskeyRow = Schema.Struct({
  credential_id: Schema.String,
  user_handle: Schema.String,
  session_id: Schema.String,
  rp_id: Schema.String,
  public_key: Schema.String,
  counter: Schema.Int,
  /** A synced passkey (iCloud Keychain, Google Password Manager): it is copied to the person's other devices. */
  backup_eligible: Schema.Int,
  backed_up: Schema.Int,
  created_at: Schema.Int,
  last_used_at: Schema.NullOr(Schema.Int),
})
export type PasskeyRow = typeof PasskeyRow.Type
const getPasskeys = Schema.decodeUnknownEffect(Schema.Array(PasskeyRow))
const getConsumed = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ user_handle: Schema.NullOr(Schema.String) })))

const SessionRow = Schema.Struct({
  id: Schema.String,
  participant: Schema.String,
  ceiling: Schema.NullOr(Schema.String),
  created_at: Schema.Int,
  last_seen_at: Schema.NullOr(Schema.Int),
  expires_at: Schema.Int,
  revoked_at: Schema.NullOr(Schema.Int),
  user_agent: Schema.NullOr(Schema.String),
  address: Schema.NullOr(Schema.String),
  device_days: Schema.NullOr(Schema.Int),
  host: Schema.NullOr(Schema.String),
  active_at: Schema.NullOr(Schema.Int),
  touch: Schema.Int,
})
type SessionRow = typeof SessionRow.Type

/**
 * A session as the resolver needs it: the public fields plus the ceiling name its credential carries, if any, and the
 * `Host` it was signed in on (null on a row older than that column), and what the phone lock reads: whether it is a phone
 * and when a person last used it.
 */
export type LiveSession = WebSession & PhoneSession & { readonly ceiling: string | null; readonly host: string | null }

const LoginRow = Schema.Struct({
  device_days: Schema.NullOr(Schema.Int),
  paired_by: Schema.NullOr(Schema.String),
  participant: Schema.String,
  session_days: Schema.Int,
  participant_prefix: Schema.NullOr(Schema.String),
  ceiling: Schema.NullOr(Schema.String),
  uses: Schema.Int,
  approval: Schema.Int,
  sharer: Schema.NullOr(Schema.String),
  thread: Schema.NullOr(Schema.String),
  host: Schema.NullOr(Schema.String),
})
type LoginRow = typeof LoginRow.Type

const GuestSessionRow = Schema.Struct({
  participant: Schema.String,
  user_agent: Schema.NullOr(Schema.String),
  created_at: Schema.Int,
  last_seen_at: Schema.NullOr(Schema.Int),
  revoked_at: Schema.NullOr(Schema.Int),
  removed_at: Schema.NullOr(Schema.Int),
})
type GuestSessionRow = typeof GuestSessionRow.Type

const getSessions = Schema.decodeUnknownEffect(Schema.Array(SessionRow))
const getLogins = Schema.decodeUnknownEffect(Schema.Array(LoginRow))
const getGuestSessions = Schema.decodeUnknownEffect(Schema.Array(GuestSessionRow))

const AccessRequestRow = Schema.Struct({
  id: Schema.String,
  request_hash: Schema.String,
  name: Schema.NullOr(Schema.String),
  user_agent: Schema.NullOr(Schema.String),
  address: Schema.String,
  host: Schema.String,
  match_code: Schema.String,
  status: Schema.String,
  participant: Schema.NullOr(Schema.String),
  session_days: Schema.NullOr(Schema.Int),
  created_at: Schema.Int,
  expires_at: Schema.Int,
  decided_at: Schema.NullOr(Schema.Int),
  claimed_at: Schema.NullOr(Schema.Int),
  role: Schema.NullOr(AccessRequestRole),
  thread: Schema.NullOr(Schema.String),
  ceiling: Schema.NullOr(Schema.String),
})
type AccessRequestRow = typeof AccessRequestRow.Type

const getAccessRequests = Schema.decodeUnknownEffect(Schema.Array(AccessRequestRow))
const accessColumns =
  'id, request_hash, name, user_agent, address, host, match_code, status, participant, session_days, created_at, expires_at, decided_at, claimed_at, role, thread, ceiling'
const decodeParticipant = Schema.decodeUnknownEffect(Schema.fromJsonString(WebParticipant))
const encodeParticipant = Schema.encodeEffect(Schema.fromJsonString(WebParticipant))

const storageFailure = (cause: { readonly message?: string; readonly _tag?: string }) =>
  new WebFailure({
    message: `the web sessions could not be read or written: ${cause.message ?? cause._tag ?? 'unknown error'}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry.',
  })

const corrupt = (cause: { readonly message: string }) =>
  new WebFailure({
    message: `a stored web session is not valid: ${cause.message}`,
    hint: 'The row was edited by hand; revoke the session (`notre web revoke`) and sign in with a fresh link.',
  })

/** How many login rows one mint prunes. Bounded, so the work stays the same however long a server runs. */
const pruneLimit = 500
/** How seldom a session's `last_seen_at` is written: one row write per session per minute, at most. */
export const lastSeenEveryMillis = 60_000
const hourMillis = 60 * 60 * 1000
const dayMillis = 24 * hourMillis

/**
 * When one session goes idle: its last authenticated call (or its creation, while it was never used) plus the configured
 * window.
 */
export const idleAtOf = (session: { readonly createdAt: number; readonly lastSeenAt: number | null }, hours: number): number =>
  (session.lastSeenAt ?? session.createdAt) + hours * hourMillis

/**
 * A paired device ends `deviceDays` past its last use under today's setting too: its row slid its end under the setting
 * it was paired with, and lowering the setting must shorten the phones already paired, not only the next ones.
 */
const sessionOf = (row: SessionRow, participant: WebParticipant, deviceDays: number): LiveSession => ({
  id: row.id,
  participant,
  createdAt: row.created_at,
  lastSeenAt: row.last_seen_at,
  expiresAt: row.device_days === null ? row.expires_at : Math.min(row.expires_at, (row.last_seen_at ?? row.created_at) + deviceDays * dayMillis),
  revokedAt: row.revoked_at,
  userAgent: row.user_agent,
  address: row.address,
  paired: row.device_days !== null,
  ceiling: row.ceiling,
  host: row.host,
  phone: row.touch === 1 || isPhone(row.user_agent),
  activeAt: row.active_at ?? row.created_at,
})

/** What one redeemed link or code hands the redeem: the participant, and whether its browser waits for the sharer. */
export interface Consumed {
  readonly participant: WebParticipant
  readonly sessionDays: number
  readonly ceiling: string | null
  readonly prefix: string | null
  readonly approval: boolean
  readonly sharer: string | null
  readonly thread: string | null
  /** A paired device's lifetime past each use; null for a browser session. */
  readonly deviceDays: number | null
  /** The paired device whose session minted the link: the sign-in it becomes carries it to another origin. */
  readonly pairedBy: string | null
  /** The `Host` the link was minted for; null on a row older than that column. */
  readonly host: string | null
}

export const makeWebStore = (sql: SqlClient.SqlClient, lifetimes: { readonly idleHours: number; readonly deviceDays: number }) => {
  const sessionColumns = sql.literal(
    'id, participant, ceiling, created_at, last_seen_at, expires_at, revoked_at, user_agent, address, device_days, host, active_at, touch',
  )

  /**
   * The public session of one row (never its ceiling name); `idleAt` is the moment it goes idle unless used again.
   */
  const publicSession = (row: SessionRow) =>
    Effect.map(decodeParticipant(row.participant), (participant): WebSession => {
      const { ceiling: _ceiling, host: _host, phone: _phone, activeAt: _activeAt, ...shown } = sessionOf(row, participant, lifetimes.deviceDays)
      return shown.paired ? shown : { ...shown, idleAt: idleAtOf(shown, lifetimes.idleHours) }
    }).pipe(Effect.mapError(corrupt))

  /** The same row as the resolver needs it, ceiling name included. */
  const liveSessionOf = (row: SessionRow) =>
    Effect.map(decodeParticipant(row.participant), (participant): LiveSession => sessionOf(row, participant, lifetimes.deviceDays)).pipe(
      Effect.mapError(corrupt),
    )

  const insertLogin = (input: {
    readonly codeHash: string
    readonly participant: WebParticipant
    readonly sessionDays: number
    readonly createdAt: number
    readonly expiresAt: number
    /** `guest:<inviteId>` on an invitation's link: each redemption then takes the next numbered guest. */
    readonly participantPrefix: string | null
    /** The ceiling the sessions minted by this code carry, like `@guest`. */
    readonly ceiling: string | null
    readonly maxUses: number
    /** Each browser waits for the sharer instead of signing in immediately. */
    readonly approval?: boolean | undefined
    readonly shared?: boolean | undefined
    readonly sharer?: string | null | undefined
    readonly thread?: string | null | undefined
    /** Set when the code pairs a device: the days it lives past each use. */
    readonly deviceDays: number | null
    /** The browser session that minted it; kept only when that session is itself a paired device. */
    readonly mintedBy: string | null
    /** The `Host` of the origin the link opens; a redeem on another `Host` matches no code. */
    readonly host: string
  }) =>
    Effect.gen(function* () {
      const participant = yield* encodeParticipant(input.participant).pipe(Effect.mapError(corrupt))
      yield* sql`INSERT INTO web_logins (code_hash, participant, session_days, created_at, expires_at, participant_prefix, ceiling, max_uses, approval, sharer, thread, device_days, paired_by, host, shared)
        VALUES (${input.codeHash}, ${participant}, ${input.sessionDays}, ${input.createdAt}, ${input.expiresAt}, ${input.participantPrefix}, ${input.ceiling}, ${input.maxUses}, ${input.approval === true ? 1 : 0}, ${input.sharer ?? null}, ${input.thread ?? null}, ${input.deviceDays},
          (SELECT id FROM web_sessions WHERE id = ${input.mintedBy} AND device_days IS NOT NULL AND revoked_at IS NULL), ${input.host}, ${input.shared === true ? 1 : 0})`
    }).pipe(Effect.mapError(storageFailure))

  /**
   * The condition binding a code to the `Host` it was minted for: a row older than that column stays unbound, and a caller
   * that knows no `Host` (an in-process redeem) is not checked.
   */
  const onHost = (host: string | undefined) => (host === undefined ? sql`1 = 1` : sql`(host IS NULL OR host = ${host})`)
  const loginColumns = sql.literal('participant, session_days, participant_prefix, ceiling, uses, approval, sharer, thread, device_days, paired_by, host')

  /**
   * One conditional `UPDATE`: a replayed, revoked or expired code changes no row, so two racers cannot both win and a
   * link never outlives `max_uses`. A prefixed login signs in the use number it just claimed (`guest:<inviteId>:<n>`).
   * Presented on a `Host` other than the one it was minted for, a code matches nothing and stays unspent: a page that
   * rebinds its own name to this server cannot redeem, nor burn, a link meant for the server's real origin.
   */
  const consumeLogin = (input: { readonly codeHash: string; readonly at: number; readonly host: string | undefined }) =>
    Effect.gen(function* () {
      const rows = yield* getLogins(
        yield* sql`UPDATE web_logins
        SET uses = uses + 1, used_at = CASE WHEN uses + 1 >= max_uses THEN ${input.at} END
        WHERE code_hash = ${input.codeHash} AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ${input.at} AND ${onHost(input.host)}
          AND passphrase_hash IS NULL
        RETURNING ${loginColumns}`,
      )
      return yield* consumedOf(rows[0])
    }).pipe(Effect.mapError(storageFailure))

  const consumedOf = (row: LoginRow | undefined) =>
    Effect.gen(function* () {
      if (row === undefined) return Option.none<Consumed>()
      const participant =
        row.participant_prefix === null
          ? yield* decodeParticipant(row.participant).pipe(Effect.mapError(corrupt))
          : { id: `${row.participant_prefix}:${String(row.uses)}`, kind: 'human' as const }

      return Option.some<Consumed>({
        participant,
        sessionDays: row.session_days,
        ceiling: row.ceiling,
        prefix: row.participant_prefix,
        approval: row.approval === 1,
        sharer: row.sharer,
        thread: row.thread,
        deviceDays: row.device_days,
        pairedBy: row.paired_by,
        host: row.host,
      })
    })

  /**
   * A named link already claimed by its first browser: who shared it, for "This link was already used — ask Sam for a
   * new one". A revoked or expired link, or one presented on another `Host`, answers none, so it reads like any unknown
   * code and names no sharer to a page on the wrong origin.
   */
  const usedApprovalLogin = (input: { readonly codeHash: string; readonly at: number; readonly host: string | undefined }) =>
    sql<{ readonly sharer: string | null }>`SELECT sharer FROM web_logins
      WHERE code_hash = ${input.codeHash} AND approval = 1 AND used_at IS NOT NULL AND revoked_at IS NULL AND expires_at > ${input.at}
        AND ${onHost(input.host)}`.pipe(
      Effect.map(rows => (rows[0] === undefined ? Option.none<string | null>() : Option.some(rows[0].sharer))),
      Effect.mapError(storageFailure),
    )

  /**
   * An installation invitation's passphrase: a login row with a random code nobody is given, so no link redeems it, and
   * `consumeLogin` skips it. Typing the passphrase never takes a use: it only opens a join the owner decides, and the
   * invitation's use is spent by `members.admit` when the owner lets the person in. Rotating revokes the earlier row.
   */
  const insertPassphrase = (input: {
    readonly codeHash: string
    readonly tag: string
    readonly passphraseHash: string
    readonly participant: WebParticipant
    readonly prefix: string
    readonly sessionDays: number
    readonly sharer: string | null
    readonly createdAt: number
    readonly expiresAt: number
    readonly host: string
  }) =>
    Effect.gen(function* () {
      const participant = yield* encodeParticipant(input.participant).pipe(Effect.mapError(corrupt))
      yield* sql`UPDATE web_logins SET revoked_at = ${input.createdAt}
        WHERE participant_prefix = ${input.prefix} AND passphrase_hash IS NOT NULL AND revoked_at IS NULL`
      yield* sql`INSERT INTO web_logins (code_hash, participant, session_days, created_at, expires_at, participant_prefix, ceiling, max_uses, approval, sharer, thread, device_days, paired_by, host, shared, passphrase_tag, passphrase_hash)
        VALUES (${input.codeHash}, ${participant}, ${input.sessionDays}, ${input.createdAt}, ${input.expiresAt}, ${input.prefix}, NULL, 1, 1, ${input.sharer}, NULL, NULL, NULL, ${input.host}, 0, ${input.tag}, ${input.passphraseHash})`
    }).pipe(Effect.mapError(storageFailure))

  /**
   * The live passphrase rows a typed passphrase's tag names: usually none or one, bounded. Not bound to the `Host`: a
   * passphrase is read off a card or said aloud and typed at whatever origin the friend reaches.
   */
  const passphrasesOf = (input: { readonly tag: string; readonly at: number }) =>
    Effect.gen(function* () {
      const rows = yield* sql<{ readonly code_hash: string; readonly passphrase_hash: string }>`SELECT code_hash, passphrase_hash FROM web_logins
        WHERE passphrase_tag = ${input.tag} AND passphrase_hash IS NOT NULL AND revoked_at IS NULL AND expires_at > ${input.at}
        ORDER BY created_at DESC LIMIT 5`
      const logins = yield* Effect.forEach(rows, row =>
        Effect.gen(function* () {
          const found = yield* getLogins(yield* sql`SELECT ${loginColumns} FROM web_logins WHERE code_hash = ${row.code_hash}`)
          const consumed = yield* consumedOf(found[0])

          return Option.map(consumed, value => ({ codeHash: row.code_hash, passphraseHash: row.passphrase_hash, consumed: value }))
        }),
      )

      return logins.flatMap(login => (Option.isSome(login) ? [login.value] : []))
    }).pipe(Effect.mapError(storageFailure))

  /**
   * Share's New link: the newest live link of one invitation (never its passphrase row) takes a new code hash in place,
   * so its uses, its guests' numbering and its expiry stay and the old code finds nothing. Answers the thread the link
   * opens, or none when no live link was left.
   */
  const relinkGuest = (input: { readonly prefix: string; readonly codeHash: string; readonly host: string; readonly at: number }) =>
    sql<{
      readonly thread: string | null
    }>`UPDATE web_logins SET code_hash = ${input.codeHash}, host = ${input.host}, short_hash = NULL, short_expires_at = NULL
      WHERE code_hash = (
        SELECT code_hash FROM web_logins
        WHERE participant_prefix = ${input.prefix} AND passphrase_hash IS NULL
          AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ${input.at}
        ORDER BY created_at DESC LIMIT 1
      )
      RETURNING thread`.pipe(
      Effect.map(rows => (rows[0] === undefined ? Option.none<string | null>() : Option.some(rows[0].thread))),
      Effect.mapError(storageFailure),
    )

  /** The threads one invitation's live links open: one in practice, and null for a link that names none. */
  const threadsOfLive = (input: { readonly prefix: string; readonly at: number }) =>
    sql<{ readonly thread: string | null }>`SELECT DISTINCT thread FROM web_logins
      WHERE participant_prefix = ${input.prefix} AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ${input.at}`.pipe(
      Effect.map(rows => rows.map(row => row.thread)),
      Effect.mapError(storageFailure),
    )

  /**
   * The in-person code of one invitation's live link: replaces any earlier code, and only on a link that can still sign
   * someone in. Answers whether a link took it.
   */
  const setShortCode = (input: { readonly prefix: string; readonly shortHash: string; readonly shortExpiresAt: number; readonly at: number }) =>
    sql`UPDATE web_logins SET short_hash = ${input.shortHash}, short_expires_at = ${input.shortExpiresAt}
      WHERE participant_prefix = ${input.prefix} AND shared = 0 AND approval = 1 AND max_uses = 1
        AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ${input.at}
      RETURNING code_hash`.pipe(
      Effect.map(rows => rows.length > 0),
      Effect.mapError(storageFailure),
    )

  /**
   * An installation invitation's one-time code (IF8 "Ask for a one-time code"): it replaces every earlier code of the
   * invitation and sits on exactly one live link of it, the newest, shared or not, never its passphrase row, so one code
   * spends one use of one link. Answers whether a link took it.
   */
  const setMemberShortCode = (input: { readonly prefix: string; readonly shortHash: string; readonly shortExpiresAt: number; readonly at: number }) =>
    Effect.gen(function* () {
      yield* sql`UPDATE web_logins SET short_hash = NULL, short_expires_at = NULL WHERE participant_prefix = ${input.prefix} AND short_hash IS NOT NULL`
      const rows = yield* sql`UPDATE web_logins SET short_hash = ${input.shortHash}, short_expires_at = ${input.shortExpiresAt}
        WHERE code_hash = (
          SELECT code_hash FROM web_logins
          WHERE participant_prefix = ${input.prefix} AND approval = 1 AND passphrase_hash IS NULL
            AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ${input.at}
          ORDER BY created_at DESC LIMIT 1
        )
        RETURNING code_hash`

      return rows.length > 0
    }).pipe(Effect.mapError(storageFailure))

  /**
   * Redeem an in-person code: one conditional UPDATE takes the link's next use and clears the code, so the code works
   * once and a second typist (or the link itself, when that was its last use) finds nothing. The code is not bound to the
   * link's `Host`: it is read out in person, rate-limited, and shown with the server's current public `/join`, which may
   * be an origin opened after the link was minted. The session it starts is bound to the origin it was typed on.
   */
  const consumeShort = (input: { readonly shortHash: string; readonly at: number }) =>
    Effect.gen(function* () {
      const rows = yield* getLogins(
        yield* sql`UPDATE web_logins
        SET uses = uses + 1, used_at = CASE WHEN uses + 1 >= max_uses THEN ${input.at} END, short_hash = NULL, short_expires_at = NULL
        WHERE short_hash = ${input.shortHash} AND short_expires_at > ${input.at}
          AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ${input.at}
        RETURNING ${loginColumns}`,
      )
      return yield* consumedOf(rows[0])
    }).pipe(Effect.mapError(storageFailure))

  /** Used and expired links are dead weight; one mint drops the oldest few so the table cannot grow unbounded. */
  const pruneLogins = (at: number) =>
    sql`DELETE FROM web_logins WHERE rowid IN (
      SELECT rowid FROM web_logins WHERE (used_at IS NOT NULL AND approval = 0) OR expires_at <= ${at} LIMIT ${pruneLimit}
    )`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  const insertSession = (input: {
    readonly id: string
    readonly tokenHash: string
    readonly participant: WebParticipant
    readonly createdAt: number
    readonly expiresAt: number
    readonly userAgent: string | null
    readonly address: string | null
    /** The ceiling name the credential carries, when its login named one. */
    readonly ceiling: string | null
    /** The SHA-256 hex of the browser id the page sent, so a removed guest's browser is known on its link again. */
    readonly browserHash?: string | null | undefined
    /** A paired device's lifetime past each use; null for a browser session. */
    readonly deviceDays: number | null
    /** The paired device this sign-in carries to another origin: a revoke of either ends both. */
    readonly pairedBy: string | null
    /** The `Host` it was signed in on; the resolver refuses its token anywhere else. */
    readonly host: string | null
  }) =>
    Effect.gen(function* () {
      const participant = yield* encodeParticipant(input.participant).pipe(Effect.mapError(corrupt))
      yield* sql`INSERT INTO web_sessions (id, token_hash, participant, ceiling, created_at, expires_at, user_agent, address, browser_hash, device_days, paired_by, host)
        VALUES (${input.id}, ${input.tokenHash}, ${participant}, ${input.ceiling}, ${input.createdAt}, ${input.expiresAt}, ${input.userAgent}, ${input.address}, ${input.browserHash ?? null}, ${input.deviceDays}, ${input.pairedBy}, ${input.host})`
    }).pipe(Effect.mapError(storageFailure))

  /**
   * A paired device keeps one sign-in per origin: carrying it to an origin again ends the earlier carry there, with
   * whatever that one carried on, so repeated taps do not pile up live tokens.
   */
  const replaceCarried = (input: { readonly id: string; readonly pairedBy: string; readonly host: string; readonly at: number }) =>
    sql`WITH RECURSIVE down(id) AS (
        SELECT id FROM web_sessions WHERE paired_by = ${input.pairedBy} AND host = ${input.host} AND id != ${input.id}
        UNION SELECT s.id FROM web_sessions s JOIN down ON s.paired_by = down.id
      ) UPDATE web_sessions SET revoked_at = COALESCE(revoked_at, ${input.at}) WHERE id IN (SELECT id FROM down)`.pipe(
      Effect.asVoid,
      Effect.mapError(storageFailure),
    )

  /** The resolver's lookup by token hash; `null` when no row has it. Carries the ceiling name the credential must resolve. */
  const byTokenHash = (tokenHash: string): Effect.Effect<LiveSession | null, WebFailure> =>
    sql`SELECT ${sessionColumns} FROM web_sessions WHERE token_hash = ${tokenHash}`.pipe(
      Effect.flatMap(getSessions),
      Effect.flatMap(rows => (rows[0] === undefined ? Effect.succeed(null) : liveSessionOf(rows[0]))),
      Effect.mapError(storageFailure),
    )

  const list = (input: { readonly includeRevoked?: boolean | undefined; readonly now: number }) =>
    Effect.gen(function* () {
      const filter = sql.and([...(input.includeRevoked === true ? [] : [sql`revoked_at IS NULL`]), sql`expires_at > ${input.now}`])
      const rows = yield* sql`SELECT ${sessionColumns} FROM web_sessions WHERE ${filter} ORDER BY created_at DESC, id DESC`
      const decoded = yield* getSessions(rows)
      return yield* Effect.forEach(decoded, row =>
        Effect.gen(function* () {
          const shown = yield* publicSession(row)
          if (!shown.paired) return shown
          const saved = yield* devicePasskeys(row.id)
          const newest = saved.toSorted((left, right) => right.created_at - left.created_at)[0]
          if (newest === undefined) return shown
          const recoveries = saved.flatMap(passkey => (passkey.last_used_at === null ? [] : [passkey.last_used_at]))
          const lastRecoveredAt = recoveries.length === 0 ? null : Math.max(...recoveries)

          return { ...shown, passkey: { savedAt: newest.created_at, lastRecoveredAt, synced: newest.backup_eligible === 1 } }
        }),
      )
    }).pipe(Effect.mapError(storageFailure))

  const revoke = (input: { readonly id: string; readonly at: number }) =>
    Effect.gen(function* () {
      // One device across origins is one tree of `paired_by` links: walk up to its first pairing, then end everything below it,
      // with the links its sessions minted and nobody redeemed yet.
      const device = sql`WITH RECURSIVE up(id, paired_by) AS (
          SELECT id, paired_by FROM web_sessions WHERE id = ${input.id}
          UNION SELECT s.id, s.paired_by FROM web_sessions s JOIN up ON s.id = up.paired_by
        ), down(id) AS (
          SELECT id FROM up UNION SELECT s.id FROM web_sessions s JOIN down ON s.paired_by = down.id
        )`
      // Map at the storage call, never over the whole body: the not-found below is a domain answer, not a SQL failure.
      const rows = yield* sql`${device} UPDATE web_sessions SET revoked_at = COALESCE(revoked_at, ${input.at}) WHERE id IN (SELECT id FROM down)
        RETURNING ${sessionColumns}`.pipe(Effect.mapError(storageFailure))
      yield* sql`${device} UPDATE web_logins SET revoked_at = COALESCE(revoked_at, ${input.at}) WHERE paired_by IN (SELECT id FROM down)`.pipe(
        Effect.mapError(storageFailure),
      )
      const decoded = yield* getSessions(rows).pipe(Effect.mapError(storageFailure))
      const row = decoded.find(entry => entry.id === input.id)
      if (row === undefined)
        return yield* new WebFailure({
          message: `no browser session ${input.id}`,
          hint: 'List the sessions with `notre web sessions --all` and revoke one of those ids.',
        })
      return yield* publicSession(row)
    })

  /**
   * Writes `last_seen_at` only when it is older than the window, so a chatty page costs one row write a minute; the same
   * write slides a paired device's end to `device_days` past this use, never backwards, and never past today's `deviceDays`.
   */
  const touchSession = (input: { readonly id: string; readonly at: number; readonly staleBefore: number }) =>
    sql`UPDATE web_sessions SET last_seen_at = ${input.at},
        expires_at = CASE WHEN device_days IS NULL THEN expires_at
          ELSE MIN(MAX(expires_at, ${input.at} + device_days * ${dayMillis}), ${input.at} + ${lifetimes.deviceDays * dayMillis}) END
      WHERE id = ${input.id} AND (last_seen_at IS NULL OR last_seen_at <= ${input.staleBefore})`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  /** One session by id, revoked or expired included: the extension reads its creation and expiry before deciding. */
  const findSession = (id: string): Effect.Effect<LiveSession | null, WebFailure> =>
    sql`SELECT ${sessionColumns} FROM web_sessions WHERE id = ${id}`.pipe(
      Effect.flatMap(getSessions),
      Effect.flatMap(rows => (rows[0] === undefined ? Effect.succeed(null) : liveSessionOf(rows[0]))),
      Effect.mapError(storageFailure),
    )

  /**
   * The extension itself, as one conditional `UPDATE`: a revoked or expired session matches no row, so nothing moves
   * its expiry back to life. `None` is that refusal, and the plugin names the recovery.
   */
  const extendSession = (input: {
    readonly id: string
    readonly expiresAt: number
    readonly at: number
  }): Effect.Effect<Option.Option<WebSession>, WebFailure> =>
    Effect.gen(function* () {
      const rows = yield* sql`UPDATE web_sessions SET expires_at = ${input.expiresAt}
        WHERE id = ${input.id} AND revoked_at IS NULL AND expires_at > ${input.at}
        RETURNING ${sessionColumns}`.pipe(Effect.mapError(storageFailure))
      const decoded = yield* getSessions(rows).pipe(Effect.mapError(storageFailure))

      const row = decoded[0]
      return row === undefined ? Option.none<WebSession>() : Option.some(yield* publicSession(row))
    })

  /**
   * The sessions one invitation minted, matched on the participant id's `guest:<prefix>:` boundary. Never a `LIKE`:
   * `_` is a wildcard there, and `guest:inv_a` must not answer for `guest:inv_ab`. A range from `<prefix>:` up to
   * `<prefix>;` (`;` follows `:`) is that boundary under the binary collation, and it reads the participant index
   * (`008-web-guest-index-pr82`) instead of every session.
   */
  const guestSessions = (prefix: string) =>
    sql`SELECT participant, user_agent, created_at, last_seen_at, revoked_at, removed_at FROM web_sessions
      WHERE json_extract(participant, '$.id') >= ${`${prefix}:`} AND json_extract(participant, '$.id') < ${`${prefix};`}
      ORDER BY created_at, rowid LIMIT 500`.pipe(
      Effect.flatMap(getGuestSessions),
      Effect.flatMap(rows =>
        Effect.forEach(rows, row =>
          Effect.map(decodeParticipant(row.participant).pipe(Effect.mapError(corrupt)), (participant): WebGuestSession => ({
            participant,
            createdAt: row.created_at,
            lastSeenAt: row.last_seen_at,
            revokedAt: row.revoked_at,
            removedAt: row.removed_at,
            device: deviceOf(row.user_agent),
          })),
        ),
      ),
      Effect.mapError(storageFailure),
    )

  /** One read for the whole page, restricted to the prefixes the caller may see. */
  const sharedUses = (prefixes: ReadonlyArray<string>) =>
    sql<{ readonly prefix: string; readonly uses: number }>`SELECT participant_prefix AS prefix, uses FROM web_logins
      WHERE shared = 1 AND approval = 1 AND uses > 0 AND ${sql.in('participant_prefix', prefixes)}`.pipe(Effect.mapError(storageFailure))

  /** Ends one invitation's sessions and its unused codes; the same boundary rule keeps the answer to that invitation. */
  const revokeGuests = (input: { readonly prefix: string; readonly at: number; readonly stopOnly?: boolean }) =>
    Effect.gen(function* () {
      const logins = yield* sql`UPDATE web_logins SET revoked_at = COALESCE(revoked_at, ${input.at})
        WHERE participant_prefix = ${input.prefix} AND revoked_at IS NULL RETURNING code_hash`.pipe(Effect.mapError(storageFailure))
      if (input.stopOnly === true) return { logins: logins.length, sessions: 0 }
      const sessions = yield* sql`UPDATE web_sessions SET revoked_at = COALESCE(revoked_at, ${input.at})
        WHERE json_extract(participant, '$.id') >= ${`${input.prefix}:`} AND json_extract(participant, '$.id') < ${`${input.prefix};`}
          AND revoked_at IS NULL
        RETURNING id`.pipe(Effect.mapError(storageFailure))

      return { logins: logins.length, sessions: sessions.length }
    })

  /**
   * Ends one guest of an invitation, and marks it removed so its browser is refused on the same link. `null` when that
   * guest never signed in; `0` when it was already removed, so a second press is a quiet no-op.
   */
  const removeGuest = (input: { readonly participant: string; readonly at: number }) =>
    Effect.gen(function* () {
      const known = yield* sql<{ readonly id: string }>`SELECT id FROM web_sessions
        WHERE json_extract(participant, '$.id') = ${input.participant} LIMIT 1`
      if (known.length === 0) return null
      const removed = yield* sql`UPDATE web_sessions SET revoked_at = COALESCE(revoked_at, ${input.at}), removed_at = ${input.at}
        WHERE json_extract(participant, '$.id') = ${input.participant} AND removed_at IS NULL
        RETURNING id`

      return removed.length
    }).pipe(Effect.mapError(storageFailure))

  /**
   * Whether this browser was removed from the invitation a link signs in to: some for the link's sharer, so the refusal
   * names who can invite it again. Reads only, so a refused browser spends no use of the link. Bound to the link's
   * `Host` like `consumeLogin`, so a page on another origin learns nothing of the sharer.
   */
  const removedOnLink = (input: { readonly codeHash: string; readonly browserHash: string; readonly host: string | undefined }) =>
    sql<{ readonly sharer: string | null }>`SELECT l.sharer AS sharer FROM web_logins l JOIN web_sessions s
      ON s.browser_hash = ${input.browserHash} AND s.removed_at IS NOT NULL
        AND substr(json_extract(s.participant, '$.id'), 1, length(l.participant_prefix) + 1) = l.participant_prefix || ':'
      WHERE l.code_hash = ${input.codeHash} AND l.participant_prefix IS NOT NULL
        AND ${input.host === undefined ? sql`1 = 1` : sql`(l.host IS NULL OR l.host = ${input.host})`} LIMIT 1`.pipe(
      Effect.map(rows => (rows[0] === undefined ? Option.none<string | null>() : Option.some(rows[0].sharer))),
      Effect.mapError(storageFailure),
    )
  /** One person's sessions, unused links and passkeys, ended in one transaction; a person with nothing left changes no row. */
  const revokeParticipant = (input: { readonly participant: string; readonly at: number }) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const theirs = sql`SELECT id FROM web_sessions WHERE json_extract(participant, '$.id') = ${input.participant}`
          const passkeys = yield* sql`UPDATE web_passkeys SET revoked_at = ${input.at}
            WHERE session_id IN (${theirs}) AND revoked_at IS NULL RETURNING credential_id`
          const logins = yield* sql`UPDATE web_logins SET revoked_at = COALESCE(revoked_at, ${input.at})
            WHERE participant_prefix IS NULL AND json_extract(participant, '$.id') = ${input.participant} AND revoked_at IS NULL RETURNING code_hash`
          const sessions = yield* sql`UPDATE web_sessions SET revoked_at = COALESCE(revoked_at, ${input.at})
            WHERE json_extract(participant, '$.id') = ${input.participant} AND revoked_at IS NULL RETURNING id`

          return { logins: logins.length, sessions: sessions.length, passkeys: passkeys.length }
        }),
      )
      .pipe(Effect.mapError(storageFailure))

  /** The owner-facing view of one row: never its request hash, never the browser's request id. */
  const accessRequestOf = (row: AccessRequestRow): AccessRequest => ({
    id: row.id,
    name: row.name,
    userAgent: row.user_agent,
    address: row.address,
    host: row.host,
    matchCode: row.match_code,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    role: row.role ?? 'owner',
    thread: row.thread,
  })

  /**
   * One pending request, if this address and the installation still have room: the count and the insert are one
   * transaction, so two browsers racing at the margin cannot both pass the same last slot.
   */
  const insertAccessRequest = (input: {
    readonly id: string
    readonly requestHash: string
    readonly name: string | null
    readonly userAgent: string | null
    readonly address: string
    readonly host: string
    readonly matchCode: string
    readonly role: AccessRequestRole
    readonly thread: string | null
    readonly createdAt: number
    readonly expiresAt: number
    readonly perAddressLimit: number
    readonly limit: number
  }): Effect.Effect<'inserted' | 'address' | 'total', WebFailure> =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const counts = yield* sql<{ readonly from_address: number; readonly total: number }>`SELECT
              COALESCE(SUM(CASE WHEN address = ${input.address} THEN 1 ELSE 0 END), 0) AS from_address,
              COUNT(*) AS total
            FROM web_access_requests WHERE status = 'pending' AND expires_at > ${input.createdAt}`
          const pending = counts[0]
          if (pending === undefined) return 'total' as const
          if (pending.from_address >= input.perAddressLimit) return 'address' as const
          if (pending.total >= input.limit) return 'total' as const
          yield* sql`INSERT INTO web_access_requests
            (id, request_hash, name, user_agent, address, host, match_code, status, participant, session_days, created_at, expires_at, role, thread)
            VALUES (${input.id}, ${input.requestHash}, ${input.name}, ${input.userAgent}, ${input.address}, ${input.host}, ${input.matchCode}, 'pending', NULL, NULL, ${input.createdAt}, ${input.expiresAt}, ${input.role}, ${input.thread})`

          return 'inserted' as const
        }),
      )
      .pipe(Effect.mapError(storageFailure))

  /** Used, denied and long-expired rows are dead weight; one request drops the oldest few, bounded like the logins. */
  const pruneAccessRequests = (at: number) =>
    sql`DELETE FROM web_access_requests WHERE rowid IN (
      SELECT rowid FROM web_access_requests WHERE (decided_at IS NOT NULL OR expires_at <= ${at}) AND created_at <= ${at - 3_600_000} LIMIT ${pruneLimit}
    )`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  /** The pending requests the owner sees, oldest first; an expired row is never listed. */
  const pendingAccessRequests = (at: number) =>
    sql`SELECT ${sql.literal(accessColumns)}
      FROM web_access_requests WHERE status = 'pending' AND expires_at > ${at} ORDER BY created_at, rowid LIMIT 100`.pipe(
      Effect.flatMap(getAccessRequests),
      Effect.map(rows => rows.map(accessRequestOf)),
      Effect.mapError(storageFailure),
    )

  /**
   * The newest request that expired with no decision, still inside the prune window: an empty list names it, so an owner
   * who answers late learns the request existed and expired rather than reading "nobody is waiting".
   */
  const lastExpiredAccessRequest = (at: number) =>
    sql`SELECT ${sql.literal(accessColumns)}
      FROM web_access_requests WHERE status = 'pending' AND expires_at <= ${at} ORDER BY expires_at DESC, rowid DESC LIMIT 1`.pipe(
      Effect.flatMap(getAccessRequests),
      Effect.map(rows => {
        const row = rows[0]
        return row === undefined ? null : accessRequestOf(row)
      }),
      Effect.mapError(storageFailure),
    )

  /**
   * The request an owner names: its id (`ADRCB-XHKK0`, any case) or the two-word match code the waiting page shows. A
   * code picks the one pending, unexpired request carrying it, else its newest request so the refusal says why (expired,
   * approved, used). Two pending requests with one code (one chance in 4.2 million per pair) are refused as ambiguous.
   */
  const resolveAccessId = (input: { readonly idOrCode: string; readonly at: number }) =>
    Effect.gen(function* () {
      const trimmed = input.idOrCode.trim()
      const byId = yield* sql<{ readonly id: string }>`SELECT id FROM web_access_requests WHERE id = ${trimmed.toUpperCase()}`
      const direct = byId[0]
      if (direct !== undefined) return { _tag: 'Found' as const, id: direct.id }
      const code = trimmed.toLowerCase()
      const pending = yield* sql<{ readonly id: string }>`SELECT id FROM web_access_requests
        WHERE match_code = ${code} AND status = 'pending' AND expires_at > ${input.at} LIMIT 2`
      if (pending.length > 1) return { _tag: 'Ambiguous' as const }
      const only = pending[0]
      if (only !== undefined) return { _tag: 'Found' as const, id: only.id }
      const newest = yield* sql<{ readonly id: string }>`SELECT id FROM web_access_requests
        WHERE match_code = ${code} ORDER BY created_at DESC, rowid DESC LIMIT 1`

      const latest = newest[0]
      return latest === undefined ? { _tag: 'Missing' as const } : { _tag: 'Found' as const, id: latest.id }
    }).pipe(Effect.mapError(storageFailure))

  /** What one status poll reads: the derived status, and the participant/days an approved request will mint with. */
  const accessRequestByHash = (input: { readonly requestHash: string; readonly at: number }) =>
    sql`SELECT ${sql.literal(accessColumns)}
      FROM web_access_requests WHERE request_hash = ${input.requestHash}`.pipe(
      Effect.flatMap(getAccessRequests),
      Effect.map(rows => {
        const row = rows[0]
        if (row === undefined) return null
        const expired = row.expires_at <= input.at
        if (row.status === 'claimed') return { status: 'used' as const, row }
        if (row.status === 'denied') return { status: 'denied' as const, row }
        if (row.status === 'approved') return expired ? { status: 'expired' as const, row } : { status: 'approved' as const, row }
        return expired ? { status: 'expired' as const, row } : { status: 'pending' as const, row }
      }),
      Effect.mapError(storageFailure),
    )

  /**
   * Approve one pending, unexpired request: the conditional UPDATE is the decision, so a denied, expired or already
   * decided request changes no row however many callers race. The participant is the owner who approved, or the guest
   * an approval as View or Comment admitted, whose session then carries `ceiling` (D92).
   */
  const approveAccessRequest = (input: {
    readonly id: string
    readonly participant: WebParticipant
    readonly sessionDays: number
    readonly ceiling?: string | undefined
    readonly at: number
  }) =>
    Effect.gen(function* () {
      const participant = yield* encodeParticipant(input.participant).pipe(Effect.mapError(corrupt))
      const rows = yield* sql`UPDATE web_access_requests
        SET status = 'approved', participant = ${participant}, session_days = ${input.sessionDays}, ceiling = ${input.ceiling ?? null}, decided_at = ${input.at}
        WHERE id = ${input.id} AND status = 'pending' AND expires_at > ${input.at}
        RETURNING ${sql.literal(accessColumns)}`.pipe(Effect.mapError(storageFailure))
      const decoded = yield* getAccessRequests(rows).pipe(Effect.mapError(corrupt))
      const row = decoded[0]
      if (row === undefined) return { approved: false as const, reason: yield* accessRequestRefusal(input.id, input.at) }

      return { approved: true as const, request: accessRequestOf(row) }
    })

  /**
   * The request an approval is about to decide, while it still waits: an approval as View or Comment admits a guest
   * before its conditional UPDATE, so a request already decided or expired is refused before anything is granted.
   */
  const pendingAccessRequest = (input: { readonly id: string; readonly at: number }) =>
    Effect.gen(function* () {
      const rows = yield* sql`SELECT ${sql.literal(accessColumns)} FROM web_access_requests WHERE id = ${input.id}`.pipe(Effect.mapError(storageFailure))
      const row = (yield* getAccessRequests(rows).pipe(Effect.mapError(corrupt)))[0]
      if (row !== undefined && row.status === 'pending' && row.expires_at > input.at) return { pending: true as const, request: accessRequestOf(row) }

      return { pending: false as const, reason: yield* accessRequestRefusal(input.id, input.at) }
    })

  /** Why an approval changed no row: a missing id, a decision already made, or an expiration. */
  const accessRequestRefusal = (id: string, at: number) =>
    sql<{ readonly status: string; readonly expires_at: number }>`SELECT status, expires_at FROM web_access_requests WHERE id = ${id}`.pipe(
      Effect.map(rows => {
        const row = rows[0]
        if (row === undefined) return 'missing' as const
        if (row.status === 'denied') return 'denied' as const
        if (row.status === 'claimed') return 'used' as const
        if (row.status === 'approved') return 'approved' as const
        return row.expires_at <= at ? ('expired' as const) : ('missing' as const)
      }),
      Effect.mapError(storageFailure),
    )

  /** Deny one pending, unexpired request: the same conditional UPDATE as approving, so a decision is final. */
  const denyAccessRequest = (input: { readonly id: string; readonly at: number }) =>
    Effect.gen(function* () {
      const rows = yield* sql`UPDATE web_access_requests SET status = 'denied', decided_at = ${input.at}
        WHERE id = ${input.id} AND status = 'pending' AND expires_at > ${input.at}
        RETURNING ${sql.literal(accessColumns)}`.pipe(Effect.mapError(storageFailure))
      const decoded = yield* getAccessRequests(rows).pipe(Effect.mapError(corrupt))
      const row = decoded[0]
      if (row === undefined) return { denied: false as const, reason: yield* accessRequestRefusal(input.id, input.at) }

      return { denied: true as const, request: accessRequestOf(row) }
    })

  /**
   * Claim an approved request for its one session: `claimed` is set first, so two status polls racing for the same
   * approval, one wins and the other reads `used`.
   */
  const claimAccessRequest = (input: { readonly requestHash: string; readonly at: number }) =>
    sql<{
      readonly participant: string | null
      readonly session_days: number | null
      readonly ceiling: string | null
      readonly thread: string | null
    }>`UPDATE web_access_requests SET status = 'claimed', claimed_at = ${input.at}
      WHERE request_hash = ${input.requestHash} AND status = 'approved' AND expires_at > ${input.at}
      RETURNING participant, session_days, ceiling, thread`.pipe(
      Effect.flatMap(rows =>
        Effect.gen(function* () {
          const row = rows[0]
          if (row === undefined) return null
          const participant = row.participant === null ? null : yield* decodeParticipant(row.participant).pipe(Effect.mapError(corrupt))

          const sessionDays = row.session_days
          if (participant === null || sessionDays === null) return null
          // A guest's session opens its one thread; an owner session reaches everything and opens wherever the page is.
          return { participant, sessionDays, ceiling: row.ceiling, thread: row.ceiling === null ? null : row.thread }
        }),
      ),
      Effect.mapError(storageFailure),
    )

  /**
   * A challenge a recovering phone may ask for without a session is capped per address, so nobody fills the table; one
   * for saving a passkey names its session instead, and that session is the cap.
   */
  const insertPasskeyChallenge = (input: {
    readonly challengeHash: string
    readonly sessionId: string | null
    /** The user handle a saving phone is given; null for a recovery, where the passkey names its own. */
    readonly userHandle: string | null
    readonly host: string
    readonly address: string | null
    readonly createdAt: number
    readonly expiresAt: number
    readonly perAddressLimit: number
  }) =>
    Effect.gen(function* () {
      yield* sql`DELETE FROM web_passkey_challenges WHERE expires_at <= ${input.createdAt}`
      const owner = input.sessionId === null ? sql`session_id IS NULL AND address IS ${input.address}` : sql`session_id = ${input.sessionId}`
      const live = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM web_passkey_challenges WHERE ${owner} AND used_at IS NULL`
      if ((live[0]?.n ?? 0) >= input.perAddressLimit) return 'limited' as const
      yield* sql`INSERT INTO web_passkey_challenges (challenge_hash, session_id, user_handle, host, address, created_at, expires_at)
        VALUES (${input.challengeHash}, ${input.sessionId}, ${input.userHandle}, ${input.host}, ${input.address}, ${input.createdAt}, ${input.expiresAt})`

      return 'inserted' as const
    }).pipe(Effect.mapError(storageFailure))

  /** One conditional `UPDATE`: an expired, used, other-host or other-session challenge changes no row and answers null. */
  const consumePasskeyChallenge = (input: { readonly challengeHash: string; readonly sessionId: string | null; readonly host: string; readonly at: number }) =>
    sql`UPDATE web_passkey_challenges SET used_at = ${input.at}
      WHERE challenge_hash = ${input.challengeHash} AND used_at IS NULL AND expires_at > ${input.at} AND host = ${input.host}
        AND session_id IS ${input.sessionId}
      RETURNING user_handle`.pipe(
      Effect.flatMap(getConsumed),
      Effect.map(rows => rows[0] ?? null),
      Effect.mapError(storageFailure),
    )

  const insertPasskey = (input: Omit<PasskeyRow, 'last_used_at'>) =>
    sql`INSERT INTO web_passkeys (credential_id, user_handle, session_id, rp_id, public_key, counter, backup_eligible, backed_up, created_at)
      VALUES (${input.credential_id}, ${input.user_handle}, ${input.session_id}, ${input.rp_id}, ${input.public_key}, ${input.counter},
        ${input.backup_eligible}, ${input.backed_up}, ${input.created_at})`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  /** One device across origins: walk up the `paired_by` links to its first pairing, then down to every carry. */
  const deviceTree = (sessionId: string) =>
    sql`WITH RECURSIVE up(id, paired_by) AS (
        SELECT id, paired_by FROM web_sessions WHERE id = ${sessionId}
        UNION SELECT s.id, s.paired_by FROM web_sessions s JOIN up ON s.id = up.paired_by
      ), down(id) AS (
        SELECT id FROM up UNION SELECT s.id FROM web_sessions s JOIN down ON s.paired_by = down.id
      )`

  /** The live passkeys of the device `sessionId` belongs to, across every origin it was carried to. */
  const devicePasskeys = (sessionId: string) =>
    sql`${deviceTree(sessionId)} SELECT credential_id, user_handle, session_id, rp_id, public_key, counter, backup_eligible, backed_up, created_at, last_used_at FROM web_passkeys
      WHERE session_id IN (SELECT id FROM down) AND revoked_at IS NULL`.pipe(Effect.flatMap(getPasskeys), Effect.mapError(storageFailure))

  /** A passkey that still signs in: neither it nor the session that saved it was revoked. */
  const livePasskey = (credentialId: string): Effect.Effect<PasskeyRow | null, WebFailure> =>
    sql`SELECT p.credential_id, p.user_handle, p.session_id, p.rp_id, p.public_key, p.counter, p.backup_eligible, p.backed_up, p.created_at, p.last_used_at FROM web_passkeys p
      JOIN web_sessions s ON s.id = p.session_id
      WHERE p.credential_id = ${credentialId} AND p.revoked_at IS NULL AND s.revoked_at IS NULL`.pipe(
      Effect.flatMap(getPasskeys),
      Effect.map(rows => rows[0] ?? null),
      Effect.mapError(storageFailure),
    )

  /** Compare-and-set on the signature counter: two recoveries racing on one reading cannot both move it. */
  const advancePasskey = (input: {
    readonly credentialId: string
    readonly from: number
    readonly to: number
    readonly backedUp: boolean
    readonly at: number
  }) =>
    sql`UPDATE web_passkeys SET counter = ${input.to}, backed_up = ${input.backedUp ? 1 : 0}, last_used_at = ${input.at}
      WHERE credential_id = ${input.credentialId} AND counter = ${input.from} AND revoked_at IS NULL
      RETURNING credential_id`.pipe(
      Effect.map(rows => rows.length === 1),
      Effect.mapError(storageFailure),
    )

  /** Ends the passkeys of one device and nothing else: its sessions stay signed in. */
  const removeDevicePasskeys = (input: { readonly sessionId: string; readonly at: number }) =>
    sql`${deviceTree(input.sessionId)} UPDATE web_passkeys SET revoked_at = ${input.at}
      WHERE session_id IN (SELECT id FROM down) AND revoked_at IS NULL RETURNING credential_id`.pipe(
      Effect.map(rows => rows.length),
      Effect.mapError(storageFailure),
    )

  /**
   * A recovery replaces the device's sign-in on this host: the session that saved the passkey (when it was on this host)
   * and every earlier sign-in carried from it here end now. Ended by expiry, never by revoke, so the passkey stays.
   */
  const retireOnHost = (input: { readonly device: string; readonly keep: string; readonly host: string; readonly at: number }) =>
    sql`WITH RECURSIVE down(id) AS (
        SELECT id FROM web_sessions WHERE paired_by = ${input.device} AND host = ${input.host} AND id != ${input.keep}
        UNION SELECT s.id FROM web_sessions s JOIN down ON s.paired_by = down.id
      ) UPDATE web_sessions SET expires_at = MIN(expires_at, ${input.at})
      WHERE id IN (SELECT id FROM down) OR (id = ${input.device} AND host = ${input.host})`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  return {
    phonePins: makePhonePinStore(sql),
    removeDevicePasskeys,
    retireOnHost,
    insertPasskeyChallenge,
    consumePasskeyChallenge,
    insertPasskey,
    devicePasskeys,
    livePasskey,
    advancePasskey,
    insertLogin,
    insertPassphrase,
    passphrasesOf,
    setMemberShortCode,
    consumeLogin,
    usedApprovalLogin,
    threadsOfLive,
    relinkGuest,
    setShortCode,
    consumeShort,
    pruneLogins,
    insertSession,
    replaceCarried,
    byTokenHash,
    list,
    revoke,
    touchSession,
    findSession,
    extendSession,
    guestSessions,
    sharedUses,
    revokeGuests,
    removeGuest,
    removedOnLink,
    revokeParticipant,
    insertAccessRequest,
    pruneAccessRequests,
    pendingAccessRequests,
    lastExpiredAccessRequest,
    resolveAccessId,
    accessRequestByHash,
    pendingAccessRequest,
    approveAccessRequest,
    denyAccessRequest,
    claimAccessRequest,
  }
}

export type WebStore = ReturnType<typeof makeWebStore>
