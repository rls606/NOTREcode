import { type Migration, migrate, transaction } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  ApprovalPolicy,
  HiringPolicy,
  Invitation,
  Membership,
  MembersFailure,
  type Org,
  type OrgProject,
  type ProjectRule,
  Right,
  RuleRole,
  type ThreadGrant,
  Visibility,
} from './contracts.ts'
import type { CustomRole, Snapshot, ThreadSetting } from './policy.ts'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-members',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.all(
        [
          sql`CREATE TABLE members_orgs (id TEXT PRIMARY KEY, name TEXT NOT NULL, is_default INTEGER NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL)`,
          sql`CREATE TABLE members_memberships (org TEXT NOT NULL, participant TEXT NOT NULL, project TEXT NOT NULL, name TEXT, source TEXT NOT NULL,
            role TEXT NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (org, participant, project)) WITHOUT ROWID`,
          sql`CREATE TABLE members_roles (org TEXT NOT NULL, name TEXT NOT NULL, operations TEXT NOT NULL, PRIMARY KEY (org, name)) WITHOUT ROWID`,
          sql`CREATE TABLE members_projects (project TEXT PRIMARY KEY, org TEXT NOT NULL) WITHOUT ROWID`,
          sql`CREATE TABLE members_invitations (id TEXT PRIMARY KEY, org TEXT NOT NULL, role TEXT NOT NULL, project TEXT, code_hash TEXT NOT NULL UNIQUE,
            created_by TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, accepted_by TEXT, accepted_at INTEGER, revoked_at INTEGER)`,
          sql`CREATE TABLE members_threads (thread TEXT PRIMARY KEY, visibility TEXT NOT NULL, changed_by TEXT NOT NULL, changed_at INTEGER NOT NULL) WITHOUT ROWID`,
          sql`CREATE TABLE members_grants (thread TEXT NOT NULL, participant TEXT NOT NULL, rights TEXT NOT NULL, granted_by TEXT NOT NULL, at INTEGER NOT NULL,
            PRIMARY KEY (thread, participant)) WITHOUT ROWID`,
        ],
        { discard: true },
      ),
    ),
  },
  {
    id: '004-members-reports-to',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE members_memberships ADD COLUMN reports_to TEXT`.pipe(Effect.asVoid)),
  },
  {
    // One row per organization that set a hiring policy; no row means `open`, so an installation that never asked keeps no row.
    id: '005-members-hiring',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`CREATE TABLE members_hiring (org TEXT PRIMARY KEY, policy TEXT NOT NULL) WITHOUT ROWID`.pipe(Effect.asVoid),
    ),
  },
  {
    // One row per thread whose approval policy someone set (D48); no row means `everyone` (D39).
    id: '006-members-thread-approvals',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`CREATE TABLE members_thread_approvals (thread TEXT PRIMARY KEY, policy TEXT NOT NULL, changed_by TEXT NOT NULL, changed_at INTEGER NOT NULL) WITHOUT ROWID`.pipe(
        Effect.asVoid,
      ),
    ),
  },
  {
    // Project rules (D70): one row per project and organization it shares new threads with. `members_thread_rules` records,
    // per thread, that its project's rules were applied once or that someone kept it private, so neither happens twice.
    id: '007-members-project-rules',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.all(
        [
          sql`CREATE TABLE members_project_rules (org TEXT NOT NULL, project TEXT NOT NULL, role TEXT NOT NULL, set_by TEXT NOT NULL, set_at INTEGER NOT NULL,
            PRIMARY KEY (org, project)) WITHOUT ROWID`,
          sql`CREATE TABLE members_thread_rules (thread TEXT PRIMARY KEY, project TEXT NOT NULL, state TEXT NOT NULL, changed_by TEXT NOT NULL, changed_at INTEGER NOT NULL) WITHOUT ROWID`,
          sql`ALTER TABLE members_grants ADD COLUMN via TEXT`,
        ],
        { discard: true },
      ),
    ),
  },
  {
    // The team an organization mirrors (M39, D104): `NULL` on every organization people made, so nothing existing changes.
    id: '008-members-team-m39',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE members_orgs ADD COLUMN team TEXT`.pipe(Effect.asVoid)),
  },
  {
    // One row per removal whose browser sign-out has not finished: only a person who was a member gets one, so a retry
    // can finish a failed sign-out while a removal of someone who never belonged signs nobody out.
    id: '007-members-signouts',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`CREATE TABLE members_signouts (org TEXT NOT NULL, participant TEXT NOT NULL, PRIMARY KEY (org, participant)) WITHOUT ROWID`.pipe(Effect.asVoid),
    ),
  },
  {
    // Friends and installation invites: a membership can expire and remember the invitation that made it.
    id: '009-members-friend-invites',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.all(
        [
          sql`ALTER TABLE members_memberships ADD COLUMN expires_at INTEGER`,
          sql`ALTER TABLE members_memberships ADD COLUMN invitation TEXT`,
          sql`ALTER TABLE members_invitations ADD COLUMN max_uses INTEGER NOT NULL DEFAULT 1`,
          sql`ALTER TABLE members_invitations ADD COLUMN uses INTEGER NOT NULL DEFAULT 0`,
          sql`ALTER TABLE members_invitations ADD COLUMN access_ttl_ms INTEGER`,
          sql`ALTER TABLE members_invitations ADD COLUMN projects TEXT`,
        ],
        { discard: true },
      ),
    ),
  },
  {
    // The accounts the installation owner lends to one person (IF13): a friend's runs use these and no other.
    id: '010-members-lent-accounts',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`CREATE TABLE members_lent_accounts (participant TEXT NOT NULL, account TEXT NOT NULL, lent_by TEXT NOT NULL, lent_at INTEGER NOT NULL,
          PRIMARY KEY (participant, account)) WITHOUT ROWID`.pipe(Effect.asVoid),
    ),
  },
]

const LentRow = Schema.Struct({ participant: Schema.String, account: Schema.String, lent_by: Schema.String, lent_at: Schema.Number })

const OrgRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  is_default: Schema.Number,
  created_by: Schema.String,
  created_at: Schema.Number,
  team: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const MembershipRow = Schema.Struct({
  org: Schema.String,
  participant: Schema.String,
  project: Schema.String,
  name: Schema.NullOr(Schema.String),
  source: Membership.fields.source,
  role: Schema.String,
  added_by: Schema.String,
  added_at: Schema.Number,
  reports_to: Schema.NullOr(Schema.String),
  expires_at: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  invitation: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const RoleRow = Schema.Struct({ org: Schema.String, name: Schema.String, operations: Schema.fromJsonString(Schema.Array(Schema.String)) })
const ProjectRow = Schema.Struct({ project: Schema.String, org: Schema.String })
const InvitationRow = Schema.Struct({
  id: Schema.String,
  org: Schema.String,
  role: Schema.String,
  project: Schema.optionalKey(Schema.NullOr(Schema.String)),
  projects: Schema.NullOr(Schema.String),
  max_uses: Schema.Number,
  uses: Schema.Number,
  access_ttl_ms: Schema.NullOr(Schema.Number),
  created_by: Schema.String,
  created_at: Schema.Number,
  expires_at: Schema.Number,
  accepted_by: Schema.NullOr(Schema.String),
  accepted_at: Schema.NullOr(Schema.Number),
  revoked_at: Schema.NullOr(Schema.Number),
})
const HiringRow = Schema.Struct({ org: Schema.String, policy: HiringPolicy })
const ThreadRow = Schema.Struct({ thread: Schema.String, visibility: Visibility })
const ApprovalsRow = Schema.Struct({ thread: Schema.String, policy: ApprovalPolicy })
const GrantRow = Schema.Struct({
  thread: Schema.String,
  participant: Schema.String,
  rights: Schema.fromJsonString(Schema.Array(Right)),
  granted_by: Schema.String,
  at: Schema.Number,
  via: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const RuleRow = Schema.Struct({ org: Schema.String, project: Schema.String, role: RuleRole, set_by: Schema.String, set_at: Schema.Number })
const ThreadRuleRow = Schema.Struct({ thread: Schema.String, state: Schema.Literals(['applied', 'kept-private']) })

const rowsOf = <S extends Schema.Decoder<unknown>>(schema: S) => Schema.decodeUnknownEffect(Schema.Array(schema))

const failed = (what: string) => (cause: unknown) =>
  new MembersFailure({
    reason: 'storage',
    message: `membership could not ${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
    hint: 'Check that the SQLite database under NOTRECODE_HOME is writable and not locked by another process, then retry; nothing was changed.',
  })

const toOrg = (row: typeof OrgRow.Type): Org => ({
  id: row.id,
  name: row.name,
  isDefault: row.is_default === 1,
  createdBy: row.created_by,
  createdAt: row.created_at,
  ...(row.team === undefined || row.team === null ? {} : { team: row.team }),
})

const toMembership = (row: typeof MembershipRow.Type): Membership => ({
  org: row.org,
  participant: row.participant,
  name: row.name,
  source: row.source,
  role: row.role,
  project: row.project === '' ? null : row.project,
  reportsTo: row.reports_to,
  addedBy: row.added_by,
  addedAt: row.added_at,
  ...(row.expires_at === undefined || row.expires_at === null ? {} : { expiresAt: row.expires_at }),
  ...(row.invitation === undefined || row.invitation === null ? {} : { invitation: row.invitation }),
})

const decodeProjects = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))

const toInvitation = (row: typeof InvitationRow.Type): Invitation => ({
  id: row.id,
  org: row.org,
  role: row.role,
  projects: row.projects === null ? (row.project === undefined || row.project === null ? [] : [row.project]) : decodeProjects(row.projects),
  maxUses: row.max_uses,
  uses: row.uses,
  accessTtlMs: row.access_ttl_ms,
  createdBy: row.created_by,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  acceptedBy: row.accepted_by,
  acceptedAt: row.accepted_at,
  revokedAt: row.revoked_at,
})

const toGrant = (row: typeof GrantRow.Type): ThreadGrant => ({
  participant: row.participant,
  rights: row.rights,
  grantedBy: row.granted_by,
  at: row.at,
  ...(row.via === 'project-rule' ? { via: 'project-rule' as const } : {}),
})

const toRule = (row: typeof RuleRow.Type): ProjectRule => ({ org: row.org, project: row.project, role: row.role, setBy: row.set_by, setAt: row.set_at })

/** Every table a snapshot reads, each as one JSON array, so a single statement reads them all at one point in time. */
const SnapshotRow = Schema.Struct({
  orgs: Schema.fromJsonString(Schema.Array(OrgRow)),
  memberships: Schema.fromJsonString(Schema.Array(MembershipRow)),
  roles: Schema.fromJsonString(Schema.Array(RoleRow)),
  projects: Schema.fromJsonString(Schema.Array(ProjectRow)),
  threads: Schema.fromJsonString(Schema.Array(ThreadRow)),
  grants: Schema.fromJsonString(Schema.Array(GrantRow)),
  approvals: Schema.fromJsonString(Schema.Array(ApprovalsRow)),
  rules: Schema.optionalKey(Schema.fromJsonString(Schema.Array(RuleRow))),
  threadRules: Schema.optionalKey(Schema.fromJsonString(Schema.Array(ThreadRuleRow))),
})

const emptySnapshot: Snapshot = { orgs: [], memberships: [], roles: [], projects: [], threads: new Map() }

/** A thread named by a grant, an approval policy or a rule alone. */
const unchosen: ThreadSetting = { visibility: 'shared', unchosen: true, grants: [] }

const toSnapshot = (tables: typeof SnapshotRow.Type): Snapshot => {
  const settings = new Map<string, ThreadSetting>(tables.threads.map(row => [row.thread, { visibility: row.visibility, grants: [] }]))
  for (const grant of tables.grants) {
    const current = settings.get(grant.thread)
    settings.set(grant.thread, { ...(current ?? unchosen), grants: [...(current?.grants ?? []), toGrant(grant)] })
  }
  for (const row of tables.approvals) {
    const current = settings.get(row.thread)
    settings.set(row.thread, { ...(current ?? unchosen), approvals: row.policy })
  }
  for (const row of tables.threadRules ?? []) {
    const current = settings.get(row.thread)
    settings.set(row.thread, { ...(current ?? unchosen), rules: row.state })
  }
  return {
    orgs: tables.orgs.map(toOrg),
    memberships: tables.memberships.map(toMembership),
    roles: tables.roles.map((row): CustomRole => ({ org: row.org, name: row.name, operations: row.operations })),
    projects: tables.projects.map((row): OrgProject => ({ org: row.org, project: row.project })),
    threads: settings,
    rules: (tables.rules ?? []).map(toRule),
  }
}

const encodeOperations = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))
const encodeRights = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Right)))
const encodeProjects = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))

/**
 * SQLite tables of the members plugin. Migrated on first use, not at boot: an installation that never asks about
 * membership never creates them.
 */
export const makeStore = Effect.fn('store make')(function* (sql: SqlClient.SqlClient) {
  const ready = yield* Effect.cached(
    migrate({ plugin: 'members', migrations }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(failed('migrate'))),
  )
  const run = <A, E>(what: string, effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    Effect.flatMap(ready, () =>
      effect.pipe(
        transaction,
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(error => (error instanceof MembersFailure ? error : failed(what)(error))),
      ),
    )
  /** One statement, atomic on its own: no explicit transaction to hold a write lock across a scheduler yield. */
  const runStatement = <A, E>(what: string, effect: Effect.Effect<A, E>) => Effect.flatMap(ready, () => Effect.mapError(effect, failed(what)))

  /**
   * Every guarded call reads the snapshot, so it takes no write lock and never waits behind another process's writer:
   * one statement reads every table at one point in time (a transaction on a writable SQLite client begins IMMEDIATE),
   * and an installation that never created the tables reads an empty snapshot instead of migrating to find nothing.
   */
  const snapshot: Effect.Effect<Snapshot, MembersFailure> = Effect.gen(function* () {
    const created = yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'members_orgs'`
    if (created.length === 0) return emptySnapshot
    yield* ready
    const rows = yield* sql`SELECT
          (SELECT json_group_array(json_object('id', id, 'name', name, 'is_default', is_default, 'created_by', created_by, 'created_at', created_at, 'team', team)
            ORDER BY created_at, id) FROM members_orgs) AS orgs,
          (SELECT json_group_array(json_object('org', org, 'participant', participant, 'project', project, 'name', name, 'source', source, 'role', role,
            'added_by', added_by, 'added_at', added_at, 'reports_to', reports_to, 'expires_at', expires_at, 'invitation', invitation) ORDER BY added_at, participant) FROM members_memberships) AS memberships,
          (SELECT json_group_array(json_object('org', org, 'name', name, 'operations', operations) ORDER BY org, name) FROM members_roles) AS roles,
          (SELECT json_group_array(json_object('project', project, 'org', org) ORDER BY project) FROM members_projects) AS projects,
          (SELECT json_group_array(json_object('thread', thread, 'visibility', visibility)) FROM members_threads) AS threads,
          (SELECT json_group_array(json_object('thread', thread, 'participant', participant, 'rights', rights, 'granted_by', granted_by, 'at', at, 'via', via)
            ORDER BY at, participant) FROM members_grants) AS grants,
          (SELECT json_group_array(json_object('thread', thread, 'policy', policy)) FROM members_thread_approvals) AS approvals,
          (SELECT json_group_array(json_object('org', org, 'project', project, 'role', role, 'set_by', set_by, 'set_at', set_at) ORDER BY project, org)
            FROM members_project_rules) AS rules,
          (SELECT json_group_array(json_object('thread', thread, 'state', state)) FROM members_thread_rules) AS threadRules`.pipe(
      Effect.flatMap(rowsOf(SnapshotRow)),
    )

    return rows[0] === undefined ? emptySnapshot : toSnapshot(rows[0])
  }).pipe(Effect.mapError(failed('read memberships')))

  /**
   * Inserts or changes a membership in one statement. The `WHERE` on the update refuses to demote the last
   * organization-wide owner, evaluated under SQLite's write lock: two processes demoting the two last owners at the same
   * instant cannot both pass, whatever each read before. No row back means the demotion was refused.
   */
  const putMembership = (membership: Membership) =>
    sql`INSERT INTO members_memberships (org, participant, project, name, source, role, added_by, added_at, reports_to, expires_at, invitation)
        VALUES (${membership.org}, ${membership.participant}, ${membership.project ?? ''}, ${membership.name}, ${membership.source}, ${membership.role}, ${membership.addedBy}, ${membership.addedAt}, ${membership.reportsTo}, ${membership.expiresAt ?? null}, ${membership.invitation ?? null})
        ON CONFLICT (org, participant, project) DO UPDATE SET role = excluded.role, name = COALESCE(excluded.name, members_memberships.name), reports_to = excluded.reports_to,
          expires_at = excluded.expires_at, invitation = excluded.invitation
        WHERE NOT (members_memberships.role = 'owner' AND excluded.role != 'owner' AND members_memberships.project = ''
          AND (SELECT COUNT(*) FROM members_memberships AS owners WHERE owners.org = excluded.org AND owners.role = 'owner' AND owners.project = '') <= 1)
        RETURNING participant`.pipe(Effect.map((rows): 'stored' | 'last-owner' => (rows.length > 0 ? 'stored' : 'last-owner')))

  return {
    snapshot,
    createOrg: (org: Org, owner: Membership, members: ReadonlyArray<Membership> = []) =>
      run(
        'create the organization',
        Effect.all(
          [
            sql`INSERT INTO members_orgs (id, name, is_default, created_by, created_at) VALUES (${org.id}, ${org.name}, ${org.isDefault ? 1 : 0}, ${org.createdBy}, ${org.createdAt})`,
            putMembership(owner),
            ...members.map(member => putMembership(member)),
          ],
          { discard: true },
        ),
      ),
    removeOrg: (org: string) =>
      run(
        'remove the organization',
        Effect.gen(function* () {
          yield* Effect.all(
            [
              // A rule sharing with this organization, and every rule of its projects, goes with it; grants already made stay.
              sql`DELETE FROM members_project_rules WHERE org = ${org} OR project IN (SELECT project FROM members_projects WHERE org = ${org})`,
              sql`DELETE FROM members_memberships WHERE org = ${org}`,
              sql`DELETE FROM members_roles WHERE org = ${org}`,
              sql`DELETE FROM members_projects WHERE org = ${org}`,
              sql`DELETE FROM members_invitations WHERE org = ${org}`,
              sql`DELETE FROM members_hiring WHERE org = ${org}`,
              sql`DELETE FROM members_orgs WHERE id = ${org}`,
            ],
            { discard: true },
          )
          // The oldest remaining organization becomes the default when the default one went.
          // A team's organization is never the default (M39): it never turns membership on.
          yield* sql`UPDATE members_orgs SET is_default = 1 WHERE id = (SELECT id FROM members_orgs WHERE team IS NULL ORDER BY created_at, id LIMIT 1)
              AND NOT EXISTS (SELECT 1 FROM members_orgs WHERE is_default = 1)`
        }),
      ),
    /**
     * Records a team as an organization with exactly the members its roster lists (M39, D104), in one transaction, and
     * answers the id it is recorded under, or `undefined` when it is not. A team already recorded keeps its id (M43): one
     * recorded before M43 under its bare segment is never renumbered. A new team takes the proposed id unless an
     * organization people made, or another team, holds it, so a mirror never takes one over.
     */
    recordTeamOrg: (options: { readonly org: Org; readonly members: ReadonlyArray<Membership> }) =>
      run(
        'record the team as an organization',
        Effect.gen(function* () {
          const team = options.org.team ?? ''
          const own = yield* sql`SELECT id FROM members_orgs WHERE team = ${team} ORDER BY created_at, id LIMIT 1`.pipe(
            Effect.flatMap(rowsOf(Schema.Struct({ id: Schema.String }))),
          )
          const id = own[0]?.id ?? options.org.id
          if (own[0] === undefined) {
            const held = yield* sql`SELECT team FROM members_orgs WHERE id = ${id}`.pipe(
              Effect.flatMap(rowsOf(Schema.Struct({ team: Schema.NullOr(Schema.String) }))),
            )
            // A held id is written only for the team that holds it: one team's owner can never rewrite another team's
            // members, nor an organization people made.
            if (held[0] !== undefined) return undefined
            yield* sql`INSERT INTO members_orgs (id, name, is_default, created_by, created_at, team)
                VALUES (${id}, ${options.org.name}, 0, ${options.org.createdBy}, ${options.org.createdAt}, ${team})`
          } else yield* sql`UPDATE members_orgs SET name = ${options.org.name} WHERE id = ${id}`
          yield* sql`DELETE FROM members_memberships WHERE org = ${id}`
          yield* Effect.forEach(
            options.members,
            member =>
              sql`INSERT INTO members_memberships (org, participant, project, name, source, role, added_by, added_at, reports_to)
                  VALUES (${id}, ${member.participant}, '', ${member.name}, ${member.source}, ${member.role}, ${member.addedBy}, ${member.addedAt}, NULL)
                  ON CONFLICT (org, participant, project) DO UPDATE SET role = excluded.role, name = excluded.name`,
            { discard: true },
          )

          return id
        }),
      ),
    /**
     * Removes a team's organization and its memberships, and answers the id it removed. Naming `team` removes that team's
     * organization under whichever id it holds (M43), and never the one another team holds; one people made is never
     * touched.
     */
    forgetTeamOrg: (org: string, team?: string) =>
      run(
        'forget the team organization',
        Effect.gen(function* () {
          const gone = yield* (
            team === undefined
              ? sql`DELETE FROM members_orgs WHERE id = ${org} AND team IS NOT NULL RETURNING id`
              : sql`DELETE FROM members_orgs WHERE team = ${team} RETURNING id`
          ).pipe(Effect.flatMap(rowsOf(Schema.Struct({ id: Schema.String }))))
          yield* Effect.forEach(
            gone,
            ({ id }) =>
              Effect.all(
                [
                  sql`DELETE FROM members_memberships WHERE org = ${id}`,
                  sql`DELETE FROM members_project_rules WHERE org = ${id} OR project IN (SELECT project FROM members_projects WHERE org = ${id})`,
                  sql`DELETE FROM members_projects WHERE org = ${id}`,
                  sql`DELETE FROM members_roles WHERE org = ${id}`,
                ],
                { discard: true },
              ),
            { discard: true },
          )

          return gone[0]?.id
        }),
      ),
    putMembership: (membership: Membership) => runStatement('store the membership', putMembership(membership)),
    /** Whether a removal of this person from this organization still owes their browser sign-out. */
    signOutPending: (options: { readonly org: string; readonly participant: string }) =>
      runStatement(
        'read the pending sign-out',
        sql`SELECT 1 FROM members_signouts WHERE org = ${options.org} AND participant = ${options.participant}`.pipe(Effect.map(rows => rows.length > 0)),
      ),
    signOutDone: (options: { readonly org: string; readonly participant: string }) =>
      runStatement(
        'clear the pending sign-out',
        sql`DELETE FROM members_signouts WHERE org = ${options.org} AND participant = ${options.participant}`.pipe(Effect.asVoid),
      ),
    /** Like `putMembership`: the sole organization-wide owner is never deleted, decided inside the one statement. */
    removeMembership: (options: { readonly org: string; readonly participant: string; readonly project: string | null }) =>
      runStatement(
        'remove the membership',
        Effect.gen(function* () {
          const project = options.project ?? ''
          // Recorded before the delete: a crash between the two leaves a member with a pending row, which a later removal clears.
          yield* sql`INSERT OR IGNORE INTO members_signouts (org, participant)
            SELECT org, participant FROM members_memberships WHERE org = ${options.org} AND participant = ${options.participant} AND project = ${project}`
          const deleted =
            yield* sql`DELETE FROM members_memberships WHERE org = ${options.org} AND participant = ${options.participant} AND project = ${project}
              AND NOT (role = 'owner' AND project = ''
                AND (SELECT COUNT(*) FROM members_memberships AS owners WHERE owners.org = ${options.org} AND owners.role = 'owner' AND owners.project = '') <= 1)
              RETURNING participant`
          if (deleted.length > 0) {
            if (project === '') yield* sql`UPDATE members_memberships SET reports_to = NULL WHERE org = ${options.org} AND reports_to = ${options.participant}`
            return 'removed' as const
          }
          const left =
            yield* sql`SELECT participant FROM members_memberships WHERE org = ${options.org} AND participant = ${options.participant} AND project = ${project}`

          if (left.length === 0) return 'missing' as const
          yield* sql`DELETE FROM members_signouts WHERE org = ${options.org} AND participant = ${options.participant}`

          return 'last-owner' as const
        }),
      ),
    hiringOf: (org: string) =>
      run(
        'read the hiring policy',
        sql`SELECT org, policy FROM members_hiring WHERE org = ${org}`.pipe(
          Effect.flatMap(rowsOf(HiringRow)),
          Effect.map(rows => rows.at(0)?.policy),
        ),
      ),
    setHiring: (change: { readonly org: string; readonly policy: HiringPolicy }) =>
      run(
        'store the hiring policy',
        sql`INSERT INTO members_hiring (org, policy) VALUES (${change.org}, ${change.policy}) ON CONFLICT (org) DO UPDATE SET policy = excluded.policy`,
      ),
    putRole: (role: CustomRole) =>
      run(
        'store the role',
        sql`INSERT INTO members_roles (org, name, operations) VALUES (${role.org}, ${role.name}, ${encodeOperations(role.operations)})
            ON CONFLICT (org, name) DO UPDATE SET operations = excluded.operations`,
      ),
    removeRole: (options: { readonly org: string; readonly name: string }) =>
      run(
        'remove the role',
        sql`DELETE FROM members_roles WHERE org = ${options.org} AND name = ${options.name} RETURNING name`.pipe(Effect.map(rows => rows.length > 0)),
      ),
    putProject: (entry: OrgProject) =>
      run(
        'store the project',
        sql`INSERT INTO members_projects (project, org) VALUES (${entry.project}, ${entry.org}) ON CONFLICT (project) DO UPDATE SET org = excluded.org`,
      ),
    removeProject: (entry: OrgProject) =>
      run(
        'remove the project',
        sql`DELETE FROM members_projects WHERE project = ${entry.project} AND org = ${entry.org} RETURNING project`.pipe(Effect.map(rows => rows.length > 0)),
      ),
    putInvitation: (invitation: Invitation, codeHash: string) =>
      run(
        'store the invitation',
        sql`INSERT INTO members_invitations (id, org, role, project, projects, max_uses, uses, access_ttl_ms, code_hash, created_by, created_at, expires_at)
            VALUES (${invitation.id}, ${invitation.org}, ${invitation.role}, NULL, ${encodeProjects(invitation.projects)}, ${invitation.maxUses}, ${invitation.uses}, ${invitation.accessTtlMs}, ${codeHash}, ${invitation.createdBy}, ${invitation.createdAt}, ${invitation.expiresAt})`,
      ),
    invitations: (org: string) =>
      run(
        'read invitations',
        sql`SELECT id, org, role, project, projects, max_uses, uses, access_ttl_ms, created_by, created_at, expires_at, accepted_by, accepted_at, revoked_at FROM members_invitations
            WHERE org = ${org} ORDER BY created_at DESC, id`.pipe(
          Effect.flatMap(rowsOf(InvitationRow)),
          Effect.map(rows => rows.map(toInvitation)),
        ),
      ),
    invitation: (by: { readonly id: string } | { readonly codeHash: string }) =>
      run(
        'read the invitation',
        ('id' in by
          ? sql`SELECT id, org, role, project, projects, max_uses, uses, access_ttl_ms, created_by, created_at, expires_at, accepted_by, accepted_at, revoked_at FROM members_invitations WHERE id = ${by.id}`
          : sql`SELECT id, org, role, project, projects, max_uses, uses, access_ttl_ms, created_by, created_at, expires_at, accepted_by, accepted_at, revoked_at FROM members_invitations WHERE code_hash = ${by.codeHash}`
        ).pipe(
          Effect.flatMap(rowsOf(InvitationRow)),
          Effect.map(rows => rows.map(toInvitation).at(0)),
        ),
      ),
    revokeInvitation: (options: { readonly id: string; readonly at: number }) =>
      run('revoke the invitation', sql`UPDATE members_invitations SET revoked_at = ${options.at} WHERE id = ${options.id} AND revoked_at IS NULL`),
    /**
     * Marks the invitation accepted while a use is left and it is live, and stores the memberships it grants in the same
     * transaction. `unusable` when no use was left; `last-owner` when a membership would demote the sole owner.
     */
    acceptInvitation: (options: { readonly id: string; readonly by: string; readonly at: number; readonly memberships: ReadonlyArray<Membership> }) =>
      run(
        'accept the invitation',
        Effect.gen(function* () {
          const refused = yield* Effect.forEach(
            options.memberships,
            membership =>
              sql`SELECT 1 FROM members_memberships WHERE org = ${membership.org} AND participant = ${membership.participant} AND project = ${membership.project ?? ''}
                AND role = 'owner' AND ${membership.role} != 'owner' AND ${membership.project ?? ''} = ''
                AND (SELECT COUNT(*) FROM members_memberships AS owners WHERE owners.org = ${membership.org} AND owners.role = 'owner' AND owners.project = '') <= 1`,
          )
          if (refused.some(rows => rows.length > 0)) return 'last-owner' as const
          const changed = yield* sql`UPDATE members_invitations SET uses = uses + 1, accepted_by = ${options.by}, accepted_at = ${options.at}
              WHERE id = ${options.id} AND revoked_at IS NULL AND expires_at > ${options.at} AND uses < max_uses RETURNING id`
          if (changed.length === 0) return 'unusable' as const
          for (const membership of options.memberships) {
            if ((yield* putMembership(membership)) === 'last-owner')
              return yield* Effect.fail(
                new MembersFailure({
                  reason: 'last-owner',
                  message: `${membership.participant} is the sole owner of ${membership.org}`,
                  hint: `Make someone else an owner first (notre members update ${membership.org} <participant> --role owner).`,
                }),
              )
          }

          return 'accepted' as const
        }),
      ),
    /** Removes every membership an invitation created (never the sole owner), recording the pending browser sign-outs. */
    removeMembershipsOf: (invitation: string) =>
      run(
        'remove the memberships of the invitation',
        Effect.gen(function* () {
          yield* sql`INSERT OR IGNORE INTO members_signouts (org, participant)
            SELECT org, participant FROM members_memberships WHERE invitation = ${invitation}
              AND NOT (role = 'owner' AND project = ''
                AND (SELECT COUNT(*) FROM members_memberships AS owners WHERE owners.org = members_memberships.org AND owners.role = 'owner' AND owners.project = '') <= 1)`
          return yield* sql`DELETE FROM members_memberships WHERE invitation = ${invitation}
              AND NOT (role = 'owner' AND project = ''
                AND (SELECT COUNT(*) FROM members_memberships AS owners WHERE owners.org = members_memberships.org AND owners.role = 'owner' AND owners.project = '') <= 1)
              RETURNING org, participant`.pipe(Effect.flatMap(rowsOf(Schema.Struct({ org: Schema.String, participant: Schema.String }))))
        }),
      ),
    setVisibility: (options: { readonly thread: string; readonly visibility: Visibility; readonly by: string; readonly at: number }) =>
      run(
        'store the thread visibility',
        sql`INSERT INTO members_threads (thread, visibility, changed_by, changed_at) VALUES (${options.thread}, ${options.visibility}, ${options.by}, ${options.at})
            ON CONFLICT (thread) DO UPDATE SET visibility = excluded.visibility, changed_by = excluded.changed_by, changed_at = excluded.changed_at`,
      ),
    setApprovals: (options: { readonly thread: string; readonly policy: ApprovalPolicy; readonly by: string; readonly at: number }) =>
      run(
        'store the approval policy',
        sql`INSERT INTO members_thread_approvals (thread, policy, changed_by, changed_at) VALUES (${options.thread}, ${options.policy}, ${options.by}, ${options.at})
            ON CONFLICT (thread) DO UPDATE SET policy = excluded.policy, changed_by = excluded.changed_by, changed_at = excluded.changed_at`,
      ),
    putGrant: (options: { readonly thread: string; readonly grant: ThreadGrant }) =>
      run(
        'store the grant',
        sql`INSERT INTO members_grants (thread, participant, rights, granted_by, at)
            VALUES (${options.thread}, ${options.grant.participant}, ${encodeRights(options.grant.rights)}, ${options.grant.grantedBy}, ${options.grant.at})
            ON CONFLICT (thread, participant) DO UPDATE SET rights = excluded.rights, granted_by = excluded.granted_by, at = excluded.at, via = NULL`,
      ),
    putRule: (rule: ProjectRule) =>
      run(
        'store the project rule',
        sql`INSERT INTO members_project_rules (org, project, role, set_by, set_at) VALUES (${rule.org}, ${rule.project}, ${rule.role}, ${rule.setBy}, ${rule.setAt})
            ON CONFLICT (org, project) DO UPDATE SET role = excluded.role, set_by = excluded.set_by, set_at = excluded.set_at`,
      ),
    removeRule: (options: { readonly org: string; readonly project: string }) =>
      run(
        'remove the project rule',
        sql`DELETE FROM members_project_rules WHERE org = ${options.org} AND project = ${options.project} RETURNING org`.pipe(
          Effect.map(rows => rows.length > 0),
        ),
      ),
    /**
     * Applies a new thread's project rules once (D71): the thread's row is claimed first, so a second call (a retry, another
     * process) adds nothing; a grant someone already gave the organization is left as it is. True when this call applied them.
     */
    applyRules: (options: { readonly thread: string; readonly project: string; readonly grants: ReadonlyArray<ThreadGrant>; readonly at: number }) =>
      run(
        'apply the project rules',
        Effect.gen(function* () {
          const claimed = yield* sql`INSERT INTO members_thread_rules (thread, project, state, changed_by, changed_at)
              VALUES (${options.thread}, ${options.project}, 'applied', 'project-rule', ${options.at}) ON CONFLICT (thread) DO NOTHING RETURNING thread`
          if (claimed.length === 0) return false
          for (const grant of options.grants)
            yield* sql`INSERT INTO members_grants (thread, participant, rights, granted_by, at, via)
                VALUES (${options.thread}, ${grant.participant}, ${encodeRights(grant.rights)}, ${grant.grantedBy}, ${grant.at}, 'project-rule')
                ON CONFLICT (thread, participant) DO NOTHING`

          return true
        }),
      ),
    /** Keep private (D71): drops the grants project rules added, makes the thread private and remembers the choice. */
    keepPrivate: (options: { readonly thread: string; readonly project: string; readonly by: string; readonly at: number }) =>
      run(
        'keep the thread private',
        Effect.gen(function* () {
          const removed = yield* sql<{
            readonly participant: string
          }>`DELETE FROM members_grants WHERE thread = ${options.thread} AND via = 'project-rule' RETURNING participant`
          yield* sql`INSERT INTO members_thread_rules (thread, project, state, changed_by, changed_at)
              VALUES (${options.thread}, ${options.project}, 'kept-private', ${options.by}, ${options.at})
              ON CONFLICT (thread) DO UPDATE SET state = excluded.state, changed_by = excluded.changed_by, changed_at = excluded.changed_at`
          yield* sql`INSERT INTO members_threads (thread, visibility, changed_by, changed_at) VALUES (${options.thread}, 'private', ${options.by}, ${options.at})
              ON CONFLICT (thread) DO UPDATE SET visibility = excluded.visibility, changed_by = excluded.changed_by, changed_at = excluded.changed_at`

          return removed.map(row => row.participant)
        }),
      ),
    removeGrant: (options: { readonly thread: string; readonly participant: string }) =>
      run('remove the grant', sql`DELETE FROM members_grants WHERE thread = ${options.thread} AND participant = ${options.participant}`),
    /**
     * What a person who left the installation held here: the accounts lent to them and the threads shared with them by
     * name. Forgotten, not kept for a return: added again, they start with nothing lent and nothing shared.
     */
    forgetPerson: (options: { readonly participant: string }) =>
      run(
        'forget what the person held',
        Effect.gen(function* () {
          yield* sql`DELETE FROM members_lent_accounts WHERE participant = ${options.participant}`
          yield* sql`DELETE FROM members_grants WHERE participant = ${options.participant}`
        }),
      ),
    /** Replaces the accounts lent to one person; an empty list lends nothing. */
    lend: (options: { readonly participant: string; readonly accounts: ReadonlyArray<string>; readonly by: string; readonly at: number }) =>
      run(
        'lend the accounts',
        Effect.gen(function* () {
          yield* sql`DELETE FROM members_lent_accounts WHERE participant = ${options.participant}`
          for (const account of new Set(options.accounts))
            yield* sql`INSERT INTO members_lent_accounts (participant, account, lent_by, lent_at)
                VALUES (${options.participant}, ${account}, ${options.by}, ${options.at})`
        }),
      ),
    /** The accounts lent, to one person or to everyone. */
    lent: (options: { readonly participant?: string }) =>
      run(
        'read the lent accounts',
        (options.participant === undefined
          ? // whole-table-read: the owner's list of every lent account, a few rows per friend, shown whole in Members.
            sql`SELECT participant, account, lent_by, lent_at FROM members_lent_accounts ORDER BY participant, account`
          : sql`SELECT participant, account, lent_by, lent_at FROM members_lent_accounts WHERE participant = ${options.participant} ORDER BY account`
        ).pipe(
          Effect.flatMap(rowsOf(LentRow)),
          Effect.map(rows => rows.map(row => ({ participant: row.participant, account: row.account, lentBy: row.lent_by, lentAt: row.lent_at }))),
        ),
      ),
  }
})

export type MembersStore = Effect.Success<ReturnType<typeof makeStore>>
