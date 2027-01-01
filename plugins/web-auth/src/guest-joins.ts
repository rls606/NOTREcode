import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { type GuestJoin, WebFailure, WebParticipant } from './contracts.ts'
import { deviceOf } from './device.ts'

/**
 * A named person's link binds to the first browser that opens it: the redeem claims the link's one use and parks the
 * browser in `web_guest_joins` until the sharer approves or denies, or ten minutes pass. The browser holds the request id;
 * the store keeps its SHA-256 hex only. The in-person code lives next to the link it opens (`short_hash`), also hashed.
 */
export const guestJoinsMigration: Migration = {
  id: '005-web-guest-joins',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.asVoid(
      Effect.all([
        sql`ALTER TABLE web_logins ADD COLUMN approval INTEGER NOT NULL DEFAULT 0`,
        sql`ALTER TABLE web_logins ADD COLUMN sharer TEXT`,
        sql`ALTER TABLE web_logins ADD COLUMN thread TEXT`,
        sql`ALTER TABLE web_logins ADD COLUMN short_hash TEXT`,
        sql`ALTER TABLE web_logins ADD COLUMN short_expires_at INTEGER`,
        sql`CREATE INDEX web_logins_short ON web_logins (short_hash)`,
        sql`CREATE TABLE web_guest_joins (
          id TEXT PRIMARY KEY,
          request_hash TEXT NOT NULL UNIQUE,
          prefix TEXT NOT NULL,
          participant TEXT NOT NULL,
          ceiling TEXT,
          session_days INTEGER NOT NULL,
          match_code TEXT NOT NULL,
          sharer TEXT,
          thread TEXT,
          user_agent TEXT,
          address TEXT,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          decided_at INTEGER,
          claimed_at INTEGER
        )`,
        sql`CREATE INDEX web_guest_joins_prefix ON web_guest_joins (prefix, status, expires_at)`,
      ]),
    ),
  ),
}

/**
 * The `Host` the named link was redeemed on (else the one it was minted for): the session an approval mints is bound to
 * it, like the session a plain link mints, so a token handed to the waiting page is no sign-in on another origin. Null
 * on a join opened before this column, whose session stays unbound.
 */
export const guestJoinHostMigration: Migration = {
  id: '009-web-guest-join-host',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE web_guest_joins ADD COLUMN host TEXT`)),
}

const JoinRow = Schema.Struct({
  id: Schema.String,
  request_hash: Schema.String,
  prefix: Schema.String,
  participant: Schema.String,
  ceiling: Schema.NullOr(Schema.String),
  session_days: Schema.Int,
  match_code: Schema.String,
  sharer: Schema.NullOr(Schema.String),
  thread: Schema.NullOr(Schema.String),
  user_agent: Schema.NullOr(Schema.String),
  address: Schema.NullOr(Schema.String),
  status: Schema.String,
  created_at: Schema.Int,
  expires_at: Schema.Int,
  decided_at: Schema.NullOr(Schema.Int),
  claimed_at: Schema.NullOr(Schema.Int),
  host: Schema.NullOr(Schema.String),
  browser_hash: Schema.NullOr(Schema.String),
})
type JoinRow = typeof JoinRow.Type

const getJoins = Schema.decodeUnknownEffect(Schema.Array(JoinRow))
const decodeParticipant = Schema.decodeUnknownEffect(Schema.fromJsonString(WebParticipant))
const encodeParticipant = Schema.encodeEffect(Schema.fromJsonString(WebParticipant))
const joinColumns =
  'id, request_hash, prefix, participant, ceiling, session_days, match_code, sharer, thread, user_agent, address, status, created_at, expires_at, decided_at, claimed_at, host, browser_hash'

const storageFailure = (cause: { readonly message?: string; readonly _tag?: string }) =>
  new WebFailure({
    message: `the guest access requests could not be read or written: ${cause.message ?? cause._tag ?? 'unknown error'}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry.',
  })

/** The sharer-facing view of one row: never the request hash, the raw user agent or the address. */
const joinOf = (row: JoinRow): GuestJoin => ({
  id: row.id,
  prefix: row.prefix,
  matchCode: row.match_code,
  device: deviceOf(row.user_agent),
  createdAt: row.created_at,
  expiresAt: row.expires_at,
})

/** Where one join stands at `at`: a pending or approved join past its expiry reads expired. */
const joinStatusOf = (row: JoinRow, at: number): 'pending' | 'approved' | 'denied' | 'expired' | 'used' => {
  if (row.status === 'claimed') return 'used'
  if (row.status === 'denied') return 'denied'
  if (row.expires_at <= at) return 'expired'
  return row.status === 'approved' ? 'approved' : 'pending'
}

/** Who a join's approval signs in: a numbered guest, or the new person a member join was given. */
export const joinParticipantOf = (row: { readonly participant: string }) => decodeParticipant(row.participant).pipe(Effect.mapError(storageFailure))

export const makeGuestJoinStore = (sql: SqlClient.SqlClient) => {
  const columns = sql.literal(joinColumns)

  const insert = (input: {
    readonly id: string
    readonly requestHash: string
    readonly codeHash: string
    readonly browserHash: string | null
    readonly prefix: string
    readonly participant: WebParticipant
    readonly ceiling: string | null
    readonly sessionDays: number
    readonly matchCode: string
    readonly sharer: string | null
    readonly thread: string | null
    readonly userAgent: string | null
    readonly address: string | null
    readonly createdAt: number
    readonly expiresAt: number
    /** The `Host` the session it leads to is bound to; null leaves it unbound. */
    readonly host: string | null
  }) =>
    Effect.gen(function* () {
      const participant = yield* encodeParticipant(input.participant)
      // Check the link again at insertion so a stop between redeem and insert also ends this request.
      const rows = yield* sql<{ readonly expires_at: number }>`INSERT INTO web_guest_joins
        (id, request_hash, prefix, participant, ceiling, session_days, match_code, sharer, thread, user_agent, address, status, created_at, expires_at, host, browser_hash)
        SELECT ${input.id}, ${input.requestHash}, ${input.prefix}, ${participant}, ${input.ceiling}, ${input.sessionDays}, ${input.matchCode},
          ${input.sharer}, ${input.thread}, ${input.userAgent}, ${input.address}, 'pending', ${input.createdAt},
          min(expires_at, ${input.expiresAt}), ${input.host}, ${input.browserHash}
        FROM web_logins WHERE code_hash = ${input.codeHash} AND revoked_at IS NULL AND expires_at > ${input.createdAt}
        RETURNING expires_at`

      return rows[0]?.expires_at
    }).pipe(Effect.mapError(storageFailure))

  const byHash = (input: { readonly requestHash: string; readonly at: number }) =>
    sql`SELECT ${columns} FROM web_guest_joins WHERE request_hash = ${input.requestHash}`.pipe(
      Effect.flatMap(getJoins),
      Effect.map(rows => {
        const row = rows[0]
        return row === undefined ? null : { row, status: joinStatusOf(row, input.at) }
      }),
      Effect.mapError(storageFailure),
    )

  /** The pending, unexpired joins of some invitations: the rows a sharer can still let in. Bounded. */
  const pending = (input: { readonly prefixes: ReadonlyArray<string>; readonly at: number }) =>
    input.prefixes.length === 0
      ? Effect.succeed<ReadonlyArray<GuestJoin>>([])
      : sql`SELECT ${columns} FROM web_guest_joins
          WHERE ${sql.in('prefix', input.prefixes)} AND status = 'pending' AND expires_at > ${input.at}
          ORDER BY created_at, rowid LIMIT 200`.pipe(
          Effect.flatMap(getJoins),
          Effect.map(rows => rows.map(joinOf)),
          Effect.mapError(storageFailure),
        )

  /** The pending, unexpired join an id or match code names on one prefix (the newest), with the thread its link opens. */
  const waiting = (input: { readonly prefix: string; readonly idOrCode: string; readonly at: number }) => {
    const trimmed = input.idOrCode.trim()

    return sql`SELECT ${columns} FROM web_guest_joins
      WHERE prefix = ${input.prefix} AND status = 'pending' AND expires_at > ${input.at}
        AND (id = ${trimmed.toUpperCase()} OR match_code = ${trimmed.toLowerCase()})
      ORDER BY created_at DESC LIMIT 1`.pipe(
      Effect.flatMap(getJoins),
      Effect.map(rows => (rows[0] === undefined ? null : { id: rows[0].id, thread: rows[0].thread })),
      Effect.mapError(storageFailure),
    )
  }

  /** The pending, unexpired joins of every prefix that starts with `prefix` (`member:`): the browsers waiting to join. */
  const pendingMembers = (input: { readonly prefix: string; readonly at: number }) =>
    sql`SELECT ${columns} FROM web_guest_joins
      WHERE substr(prefix, 1, ${input.prefix.length}) = ${input.prefix} AND status = 'pending' AND expires_at > ${input.at}
      ORDER BY created_at, rowid LIMIT 200`.pipe(
      Effect.flatMap(getJoins),
      Effect.map(rows => rows.map(joinOf)),
      Effect.mapError(storageFailure),
    )

  /** The newest pending, unexpired join an id or match code names among the prefixes that start with `prefix`. */
  const waitingMember = (input: { readonly prefix: string; readonly idOrCode: string; readonly at: number }) => {
    const trimmed = input.idOrCode.trim()

    return sql`SELECT ${columns} FROM web_guest_joins
      WHERE substr(prefix, 1, ${input.prefix.length}) = ${input.prefix} AND status = 'pending' AND expires_at > ${input.at}
        AND (id = ${trimmed.toUpperCase()} OR match_code = ${trimmed.toLowerCase()})
      ORDER BY created_at DESC LIMIT 1`.pipe(
      Effect.flatMap(getJoins),
      Effect.map(rows => (rows[0] === undefined ? null : { id: rows[0].id, prefix: rows[0].prefix })),
      Effect.mapError(storageFailure),
    )
  }

  /**
   * One decision, as one conditional UPDATE on a pending, unexpired join of that prefix, by its id: a
   * decided or expired join changes no row however many sharers click.
   */
  const decide = (input: { readonly prefix: string; readonly id: string; readonly decision: 'approve' | 'deny'; readonly at: number }) =>
    Effect.gen(function* () {
      const status = input.decision === 'approve' ? 'approved' : 'denied'
      const rows = yield* sql`UPDATE web_guest_joins SET status = ${status}, decided_at = ${input.at}
        WHERE prefix = ${input.prefix} AND id = ${input.id} AND status = 'pending' AND expires_at > ${input.at}
        RETURNING ${columns}`
      const decoded = yield* getJoins(rows)
      const row = decoded[0]

      return row === undefined ? null : joinOf(row)
    }).pipe(Effect.mapError(storageFailure))

  /** Claim an approved join for its one session: two polls racing, one wins and the other reads `used`. */
  const claim = (input: { readonly requestHash: string; readonly at: number }) =>
    Effect.gen(function* () {
      const rows = yield* sql`UPDATE web_guest_joins SET status = 'claimed', claimed_at = ${input.at}
        WHERE request_hash = ${input.requestHash} AND status = 'approved' AND expires_at > ${input.at}
        RETURNING ${columns}`
      const decoded = yield* getJoins(rows)
      const row = decoded[0]
      if (row === undefined) return null

      return { row, participant: yield* decodeParticipant(row.participant) }
    }).pipe(Effect.mapError(storageFailure))

  /** Ends the waiting browsers of a revoked invitation: their next poll reads denied. */
  const revoke = (input: { readonly prefix: string; readonly at: number }) =>
    sql`UPDATE web_guest_joins SET status = 'denied', decided_at = ${input.at}
      WHERE prefix = ${input.prefix} AND status IN ('pending', 'approved')`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  /** How many browsers wait on one prefix right now: a passphrase opens at most a few at once (IF10). */
  const pendingCount = (input: { readonly prefix: string; readonly at: number }) =>
    sql<{ readonly waiting: number }>`SELECT count(*) AS waiting FROM web_guest_joins
      WHERE prefix = ${input.prefix} AND status = 'pending' AND expires_at > ${input.at}`.pipe(
      Effect.map(rows => rows[0]?.waiting ?? 0),
      Effect.mapError(storageFailure),
    )

  /** Joins are dead weight a day after they expired; one new join drops the oldest few. */
  const prune = (at: number) =>
    sql`DELETE FROM web_guest_joins WHERE rowid IN (
      SELECT rowid FROM web_guest_joins WHERE expires_at <= ${at - 24 * 60 * 60 * 1000} LIMIT 500
    )`.pipe(Effect.asVoid, Effect.mapError(storageFailure))

  return { insert, byHash, pending, pendingMembers, pendingCount, waiting, waitingMember, decide, claim, revoke, prune }
}
