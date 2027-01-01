import { type Migration, migrate } from '@notrecode/storage'

import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { InviteEventKind, InviteFailure, InviteRight, InviteRole, InviteTarget } from './contracts.ts'

/**
 * Two tables, created by the first invitation call (never at boot): the invitations of one thread, and the bounded audit
 * events that say what happened to them. No link is kept (IF9, line ^tr4pxn8c of plans/work/instance-invites.md): the
 * link is shown once, and Share's New link gives the invitation a new code (`web.guestRelink`) when it must be handed out
 * again; only the origin it was made on stays, so a new link, a reset or a code lands on the same address. A guest's access lives in the thread grant and the browser session, never here, so
 * revoking removes it from those owners and this table only records the decision.
 */
const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-invites',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`CREATE TABLE invites (
          id TEXT PRIMARY KEY,
          thread TEXT NOT NULL,
          role TEXT NOT NULL,
          target TEXT NOT NULL,
          name TEXT,
          rights TEXT NOT NULL,
          created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          max_uses INTEGER NOT NULL,
          revoked_at INTEGER
        )`
        yield* sql`CREATE INDEX invites_thread ON invites (thread, created_at)`
        yield* sql`CREATE TABLE invite_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          invite TEXT,
          thread TEXT NOT NULL,
          kind TEXT NOT NULL,
          participant TEXT,
          reason TEXT,
          at INTEGER NOT NULL
        )`
        yield* sql`CREATE INDEX invite_events_thread ON invite_events (thread, at)`
      }),
    ),
  },
  {
    // D43: the link an invitation was created with, kept so Share can copy it again; null for rows made before.
    id: '002-invite-link',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE invites ADD COLUMN link TEXT`)),
  },
  {
    // M71 (D168): the one participant an invitation granted, when it let an existing guest (a phone already let in to
    // another thread) into its thread rather than a guest of its own; null for every other row, which grants its pattern.
    id: '003-invite-guest-m71',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE invites ADD COLUMN guest TEXT`)),
  },
  {
    // PR #82 review, one holder per guest id: until when the last in-person code minted for this invitation signs a
    // browser in with no approval (D68), and when its sharer let a browser in, which may claim its session minutes later.
    // Either keeps a relay phone from being let in as the same guest; both null on every row made before.
    id: '004-invite-holder-pr82',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE invites ADD COLUMN code_expires_at INTEGER`
        yield* sql`ALTER TABLE invites ADD COLUMN browser_approved_at INTEGER`
      }),
    ),
  },
  {
    // PR #82 review: the live lists (everyone's for the installation owner, one sharer's own, the named people still
    // waiting) read the whole table without these; each index serves one of them in its order. Additive only.
    id: '005-invites-index-pr82',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`CREATE INDEX IF NOT EXISTS invites_live ON invites (revoked_at, created_at)`
        yield* sql`CREATE INDEX IF NOT EXISTS invites_live_by ON invites (created_by, revoked_at, created_at)`
        yield* sql`CREATE INDEX IF NOT EXISTS invites_live_target ON invites (target, revoked_at, created_at)`
      }),
    ),
  },
  {
    id: '006-shared-link-access',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE invites ADD COLUMN immediate INTEGER NOT NULL DEFAULT 0`
        yield* sql`ALTER TABLE invites ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0`
      }),
    ),
  },
  {
    // IF9 (line ^tr4pxn8c): a kept link was a live credential in this table, and copying it again could never rotate it.
    // Only its origin stays; the link itself goes.
    // migration-guard-allow: one row per invitation a person made; on 20,000 made-up ones the column, the origins carried over and the drop take 120 ms in memory (2027-01-01), once
    id: '007-invite-origin-not-link',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE invites ADD COLUMN origin TEXT`
        const kept = yield* sql<{ readonly id: string; readonly link: string }>`SELECT id, link FROM invites WHERE link IS NOT NULL`
        for (const row of kept) {
          if (!URL.canParse(row.link)) continue
          yield* sql`UPDATE invites SET origin = ${new URL(row.link).origin} WHERE id = ${row.id}`
        }
        yield* sql`ALTER TABLE invites DROP COLUMN link`
      }),
    ),
  },
]

const RawInvite = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  role: InviteRole,
  target: InviteTarget,
  immediate: Schema.Int,
  stopped: Schema.Int,
  name: Schema.NullOr(Schema.String),
  /** JSON text: the grant's rights, so a row reads back as the array it was written from. */
  rights: Schema.String,
  created_by: Schema.String,
  created_at: Schema.Number,
  expires_at: Schema.Number,
  max_uses: Schema.Number,
  revoked_at: Schema.NullOr(Schema.Number),
  guest: Schema.NullOr(Schema.String),
})
type RawInvite = typeof RawInvite.Type

const StoredInvite = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  role: InviteRole,
  target: InviteTarget,
  immediate: Schema.Boolean,
  stopped: Schema.Boolean,
  name: Schema.NullOr(Schema.String),
  rights: Schema.Array(InviteRight),
  created_by: Schema.String,
  created_at: Schema.Number,
  expires_at: Schema.Number,
  max_uses: Schema.Number,
  revoked_at: Schema.NullOr(Schema.Number),
  /** M71 (D168): the existing guest this invitation let into its thread; null when it grants its own `guest:<id>:*`. */
  guest: Schema.NullOr(Schema.String),
})
export type StoredInvite = typeof StoredInvite.Type

const StoredEvent = Schema.Struct({
  invite: Schema.NullOr(Schema.String),
  thread: Schema.String,
  kind: InviteEventKind,
  participant: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  at: Schema.Number,
})
type StoredEvent = typeof StoredEvent.Type

const decodeRawInvites = Schema.decodeUnknownEffect(Schema.Array(RawInvite))
const decodeRawEvents = Schema.decodeUnknownEffect(Schema.Array(StoredEvent))
const decodeOrigins = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ origin: Schema.NullOr(Schema.String) })))
const decodeHolds = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ code_expires_at: Schema.NullOr(Schema.Number), browser_approved_at: Schema.NullOr(Schema.Number) })),
)
const decodeRights = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(InviteRight)))

const storageFailure = (message: string) =>
  new InviteFailure({
    reason: 'storage',
    message: `the invitation could not be read or written: ${message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry.',
  })

const toStored = (raw: RawInvite): Effect.Effect<StoredInvite, Schema.SchemaError> =>
  Effect.map(decodeRights(raw.rights), rights => ({
    id: raw.id,
    thread: raw.thread,
    role: raw.role,
    target: raw.target,
    immediate: raw.immediate === 1,
    stopped: raw.stopped === 1,
    name: raw.name,
    rights,
    created_by: raw.created_by,
    created_at: raw.created_at,
    expires_at: raw.expires_at,
    max_uses: raw.max_uses,
    revoked_at: raw.revoked_at,
    guest: raw.guest,
  }))

export interface NewInvite {
  readonly id: string
  readonly thread: string
  readonly role: InviteRole
  readonly target: InviteTarget
  readonly immediate?: boolean
  readonly name: string | null
  readonly rights: ReadonlyArray<InviteRight>
  readonly createdBy: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly maxUses: number
  /** The origin its link was made on; null when it admitted a browser that already waited (D92). Never the link itself. */
  readonly origin: string | null
  /** M71 (D168): the existing guest it lets into its thread; absent for an invitation with guests of its own. */
  readonly guest?: string | undefined
}

export interface NewEvent {
  readonly invite: string | null
  readonly thread: string
  readonly kind: InviteEventKind
  readonly participant: string | null
  readonly reason: string | null
  readonly at: number
}

const columns = 'id, thread, role, target, name, rights, created_by, created_at, expires_at, max_uses, revoked_at, guest, immediate, stopped'

/** Keeps one thread's event table bounded: `keep` newest events stay, the rest go. */
const pruneEvents = (sql: SqlClient.SqlClient, thread: string, keep: number) =>
  sql`DELETE FROM invite_events WHERE thread = ${thread} AND id NOT IN (
    SELECT id FROM invite_events WHERE thread = ${thread} ORDER BY at DESC, id DESC LIMIT ${keep}
  )`

const insertInvite = (sql: SqlClient.SqlClient, invite: NewInvite) =>
  sql`INSERT INTO invites (${sql.literal(columns)}, origin)
    VALUES (${invite.id}, ${invite.thread}, ${invite.role}, ${invite.target}, ${invite.name}, ${JSON.stringify(invite.rights)}, ${invite.createdBy}, ${invite.createdAt}, ${invite.expiresAt}, ${invite.maxUses}, NULL, ${invite.guest ?? null}, ${invite.immediate ? 1 : 0}, 0, ${invite.origin})`

const insertEvent = (sql: SqlClient.SqlClient, entry: NewEvent) =>
  sql`INSERT INTO invite_events (invite, thread, kind, participant, reason, at)
    VALUES (${entry.invite}, ${entry.thread}, ${entry.kind}, ${entry.participant}, ${entry.reason}, ${entry.at})`

export const makeInviteStore = Effect.fn('invites store open')(function* (sql: SqlClient.SqlClient) {
  // Created by the first invitation call, not at boot: an installation that never invites has no table.
  const ready = yield* Effect.cached(
    migrate({ plugin: 'invites', migrations }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(error => storageFailure(error.message)),
    ),
  )
  const run = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
    Effect.flatMap(ready, () => effect.pipe(Effect.mapError(error => storageFailure(error.message))))

  /** The row and its `created` event in one transaction: an invitation never exists without its audit entry. */
  const create = (invite: NewInvite, entry: NewEvent, keep: number) =>
    run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* insertInvite(sql, invite)
          yield* insertEvent(sql, entry)
          yield* pruneEvents(sql, entry.thread, keep)
        }),
      ),
    )

  const byId = (id: string) =>
    run(
      Effect.gen(function* () {
        const rows = yield* sql`SELECT ${sql.literal(columns)} FROM invites WHERE id = ${id}`
        const decoded = yield* decodeRawInvites(rows)

        const raw = decoded[0]
        return raw === undefined ? null : yield* toStored(raw)
      }),
    )

  /** Newest first; one thread holds at most a page of invitations, so a list is bounded by its own rows. */
  const listByThread = (thread: string) =>
    run(
      Effect.gen(function* () {
        const rows = yield* sql`SELECT ${sql.literal(columns)} FROM invites WHERE thread = ${thread} ORDER BY created_at DESC, id DESC`
        const decoded = yield* decodeRawInvites(rows)
        return yield* Effect.forEach(decoded, toStored)
      }),
    )

  /**
   * The live invitations that require approval, newest first and bounded: where a match code typed in `notre invites approve` can
   * belong. A browser only ever waits on one of these, so nothing older is read.
   */
  const liveApprovals = (at: number) =>
    run(
      Effect.gen(function* () {
        const rows =
          yield* sql`SELECT ${sql.literal(columns)} FROM invites WHERE (target = 'person' OR (role = 'member' AND immediate = 0)) AND stopped = 0 AND revoked_at IS NULL AND expires_at > ${at} ORDER BY created_at DESC, id DESC LIMIT 500`
        const decoded = yield* decodeRawInvites(rows)
        return yield* Effect.forEach(decoded, toStored)
      }),
    )

  /**
   * The invitations not revoked yet, of every thread, newest first: everyone's, or one creator's. Bounded: Settings ›
   * Multiplayer lists what is live, and an installation with more than 500 live invitations reads the newest.
   */
  const listLive = (options: { readonly createdBy?: string | undefined }) =>
    run(
      Effect.gen(function* () {
        const rows =
          options.createdBy === undefined
            ? yield* sql`SELECT ${sql.literal(columns)} FROM invites WHERE revoked_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 500`
            : yield* sql`SELECT ${sql.literal(columns)} FROM invites WHERE revoked_at IS NULL AND created_by = ${options.createdBy} ORDER BY created_at DESC, id DESC LIMIT 500`
        const decoded = yield* decodeRawInvites(rows)
        return yield* Effect.forEach(decoded, toStored)
      }),
    )

  /** The origin an invitation's link was made on; null when none was kept. */
  const originOf = (id: string) =>
    run(Effect.flatMap(sql`SELECT origin FROM invites WHERE id = ${id}`, rows => Effect.map(decodeOrigins(rows), decoded => decoded[0]?.origin ?? null)))

  /**
   * What may still put a browser on this invitation's guest (PR #82 review): until when the in-person code last minted
   * signs one in, and when the sharer let one in. web-auth keeps the code and the session; these are only what a relay
   * phone's pairing and approval check, so one guest never has a browser and a phone at once. Null when neither happened.
   */
  const browserHold = (id: string) =>
    run(
      Effect.flatMap(sql`SELECT code_expires_at, browser_approved_at FROM invites WHERE id = ${id}`, rows =>
        Effect.map(decodeHolds(rows), decoded => ({
          codeExpiresAt: decoded[0]?.code_expires_at ?? null,
          browserApprovedAt: decoded[0]?.browser_approved_at ?? null,
        })),
      ),
    )

  const setCodeExpiresAt = (options: { readonly id: string; readonly expiresAt: number }) =>
    run(Effect.asVoid(sql`UPDATE invites SET code_expires_at = ${options.expiresAt} WHERE id = ${options.id}`))

  const setBrowserApproved = (options: { readonly id: string; readonly at: number }) =>
    run(Effect.asVoid(sql`UPDATE invites SET browser_approved_at = COALESCE(browser_approved_at, ${options.at}) WHERE id = ${options.id}`))

  const stop = (id: string) => run(Effect.asVoid(sql`UPDATE invites SET stopped = 1 WHERE id = ${id}`))

  const revoke = (options: { readonly id: string; readonly at: number }) =>
    run(Effect.asVoid(sql`UPDATE invites SET revoked_at = ${options.at} WHERE id = ${options.id} AND revoked_at IS NULL`))

  /**
   * Writes one event, then drops the thread's oldest so the table stays bounded: `keep` events per thread, newest first.
   */
  const event = (entry: NewEvent, keep: number) =>
    run(
      Effect.gen(function* () {
        yield* insertEvent(sql, entry)
        yield* pruneEvents(sql, entry.thread, keep)
      }),
    )

  const events = (options: { readonly thread: string; readonly limit: number }) =>
    run(
      Effect.flatMap(
        sql`SELECT invite, thread, kind, participant, reason, at FROM invite_events WHERE thread = ${options.thread} ORDER BY at DESC, id DESC LIMIT ${options.limit}`,
        rows => decodeRawEvents(rows),
      ),
    )

  return { create, byId, originOf, browserHold, setCodeExpiresAt, setBrowserApproved, listByThread, liveApprovals, listLive, stop, revoke, event, events }
})
