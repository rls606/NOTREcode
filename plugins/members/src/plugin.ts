import { NotificationKinds, notificationsAudience } from '@notrecode/runtime-contracts/notifications'
import { agentTurnAdmits } from '@notrecode/runtime-contracts/turn-admission'
import { PersonGate, type PersonGateStep } from '@notrecode/runtime-contracts/person-only'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { composerAudience, editAskBanner, headerAudience, membersSettingsSection, rowAudience } from './ui-metadata.ts'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation, type Participant, Participants, withInvocation } from '@notrecode/kernel/invocation'
import { accountsList, accountsSelect, NoAccountAvailable } from '@notrecode/ai-accounts/contracts'
import { ModelError, modelsAccount } from '@notrecode/models/contracts'
import { modelsPayers } from '@notrecode/models/routes-contracts'
import { Kernel, KernelHandle, type KernelShape } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { definePlugin } from '@notrecode/kernel/plugin'
import { processState } from '@notrecode/kernel/process-state'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { EventBus } from '@notrecode/events-bus'
import { Clock, Effect, Match, Option, Ref, Schema, Scope, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'
import { type AccessState, type CachedSnapshot, makeAccess } from './access.ts'
import { type OwnerTarget, ownerTargetsOf } from './owner-targets.ts'
import type { MembersOptions } from './config.ts'
import { editAskRule, waitsForAnswer } from './edit-asks.ts'
import {
  builtinRoles,
  defaultApprovalPolicy,
  type Candidate,
  type Invitation,
  type Membership,
  MembersFailure,
  type MemberSource,
  membersAccept,
  membersAdmit,
  membersAdd,
  membersJoinDecide,
  membersJoins,
  membersCode,
  membersLend,
  membersLent,
  membersPassphrase,
  type PassphraseFormat,
  type MemberJoin,
  membersCandidates,
  membersInvitations,
  membersInvite,
  membersList,
  threadsDecide,
  requestMinutes,
  type ShareRequest,
  membersMe,
  membersRemove,
  threadsRequest,
  threadsRequests,
  membersUninvite,
  membersUpdate,
  operations,
  type Org,
  orgsBootstrap,
  orgsCreate,
  orgsGet,
  orgsList,
  orgsProjectsAdd,
  orgsProjectsRemove,
  orgsRemove,
  orgsRolesList,
  orgsRolesRemove,
  orgsRolesSet,
  orgsTeamsForget,
  threadsManagers,
  orgsTeamsRecord,
  type Right,
  type Role,
  type ThreadAccess,
  threadsAccess,
  threadsApprovalsSet,
  threadsRuleShared,
  threadsShare,
  threadsUnshare,
} from './contracts.ts'
import { RuleShare } from './audience.ts'
import { exposures } from './exposures.ts'
import { audienceLimit, audienceUnsupported, MembershipAudience } from './notification-audience.ts'
import { defaultOperationRights, Policy, type Snapshot, type ThreadFacts } from './policy.ts'
import { makeShareUntil, ShareUntil } from './share-until.ts'
import { makeStore } from './store.ts'
import { accessEntries, projectRulesContributions, teamRights } from './project-rules.ts'
import { requestsContributions, requestsExposures } from './requests.ts'
import { editRequestActions, editRequestDedupeKey, editRequestKind, membersProducer } from './notification.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** The person a participant acts for, or undefined when it acts for none. Someone another installation vouches for is one. */
const personOf = (participant: Participant) => {
  const subject = Policy.subjectOf(participant)
  const outside = subject.installation !== undefined || Policy.isGuest(subject.id)

  return outside || subject.kind === 'human' ? { id: subject.id, outside } : undefined
}

export interface MembersPluginOptions extends MembersOptions {
  /** Operation id → the right it needs on its thread; replaces the default table (`defaultOperationRights`). */
  readonly operationRights?: Readonly<Record<string, Right>>
  /** Identities the entry point knows (the configured participant, server token participants) for `members.candidates`. */
  readonly knownParticipants?: ReadonlyArray<Candidate>
  /**
   * What other plugins declared about their operations that carry an owner (a thread, a project or the installation):
   * the offers of `ownerTargets` (`./owner-targets.ts`), which `./builtin.ts` reads. Absent, no operation carries one and
   * every guarded call is read for the thread it names.
   */
  readonly ownerTargets?: ReadonlyArray<OwnerTarget>
}

const defaultCacheMillis = 1000
const defaultInvitationTtl = 7 * 24 * 60 * 60 * 1000

/** One per database, like the threads feeds: a reload keeps the cache, the learned thread facts and the change feed. */
const states = processState({ key: '@notrecode/members/plugin#states', make: () => new WeakMap<SqlClient.SqlClient, AccessState>() })

const stateFor = Effect.fn('state for')(function* (sql: SqlClient.SqlClient) {
  const existing = states.get(sql)
  if (existing) return existing
  const created: AccessState = {
    bus: yield* EventBus,
    cache: yield* Ref.make<CachedSnapshot | undefined>(undefined),
    threads: new Map(),
    lineages: new Map(),
    runs: new Map(),
    drafts: new Map(),
    spaces: new Map(),
  }

  const state = states.get(sql) ?? created
  states.set(sql, state)
  return state
})

const failure = (reason: MembersFailure['reason'], message: string, hint: string) => new MembersFailure({ reason, message, hint })

/** The one field of `threads.get` an edit notification names the thread by. */
const ThreadTitle = Schema.Struct({ title: Schema.String })

/** How many days or minutes a request's time reads as in a sentence: a week is "7 days", an hour "60 minutes". */
const howLong = (minutes: number): string => (minutes >= 1440 && minutes % 1440 === 0 ? `${minutes / 1440} days` : `${minutes} minutes`)

/**
 * Deciding who belongs to an organization is a person's call, and only theirs in their own name: an agent turn
 * (`onBehalfOf`), an MCP client or a service is refused, so a prompt-injected call cannot add a member, grant `admin`
 * or redefine a role with nobody asked. `trust.grant` refuses the same way. Reads stay open, a member's own removal
 * stays open, and a peer's signed key is a person (`kind: 'human'`, `installation` set), so a remote admin still
 * answers its own organization.
 */
const requireHuman = (options: { readonly participant: Participant; readonly action: string; readonly hint: string }): Effect.Effect<void, MembersFailure> =>
  Participants.actsAsPerson(options.participant)
    ? Effect.void
    : Effect.fail(failure('forbidden', `only a person can ${options.action}; ${options.participant.kind} "${options.participant.id}" is not one`, options.hint))

const DeviceList = Schema.Struct({ devices: Schema.Array(Schema.Struct({ did: Schema.String, name: Schema.String, revokedAt: Schema.NullOr(Schema.Number) })) })
const ShareList = Schema.Array(Schema.Struct({ grantee: Schema.String, revoked: Schema.Boolean }))
const WebJoin = Schema.Struct({
  id: Schema.String,
  prefix: Schema.String,
  matchCode: Schema.String,
  device: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
})
const decodeLink = Schema.decodeUnknownOption(Schema.Struct({ link: Schema.String }))
const decodeRequests = Schema.decodeUnknownOption(Schema.Struct({ requests: Schema.Array(WebJoin) }))
const decodeDecided = Schema.decodeUnknownOption(Schema.Struct({ request: WebJoin }))
const decodeCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String, expiresAt: Schema.Number }))
const decodePassphrase = Schema.decodeUnknownOption(
  Schema.Struct({ passphrase: Schema.String, joinUrl: Schema.String, expiresAt: Schema.Number, cancelled: Schema.Int }),
)
/** A refusal from the web sign-in plugin keeps its own words: they name what to do next. */
const decodeWebRefusal = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String, hint: Schema.String }))
/** A waiting browser as the members plugin names it: the web plugin's `member:<invitation>` prefix becomes the invitation id. */
const joinOf = (join: typeof WebJoin.Type): MemberJoin => ({
  id: join.id,
  invitation: join.prefix.startsWith('member:') ? join.prefix.slice('member:'.length) : join.prefix,
  matchCode: join.matchCode,
  device: join.device,
  createdAt: join.createdAt,
  expiresAt: join.expiresAt,
})

const toHex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('')
const hashCode = (code: string) => Effect.promise(() => crypto.subtle.digest('SHA-256', new TextEncoder().encode(code))).pipe(Effect.map(toHex))
const newCode = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(18))
  return `mi_${btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')}`
}

/**
 * Organizations, projects, members, roles, invitations and per-thread sharing, enforced by admit guards and stream
 * wrappers on thread, message, agent and run operations. With no organization everything stays allowed, so a
 * single-user installation behaves as before; the tables are created on first use, never at boot.
 */
export const makeMembersPlugin = (options: MembersPluginOptions = {}) =>
  definePlugin({
    id: 'members',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const state = yield* stateFor(sql)
      const store = yield* makeStore(sql)
      const shares = yield* makeShareUntil({ sql, store })
      const installationOwners = new Set(options.owners ?? ['local'])
      const defaultVisibility = options.defaultVisibility ?? 'shared'
      const defaultApprovals = options.defaultApprovals ?? defaultApprovalPolicy
      // The strict machine wall: a friend's agents run only while the sandbox confines every shell command. The enforced
      // sandbox does not yet: its shell reads the whole disk, so this installation's home, its tokens and the provider
      // sign-ins (plans/work/instance-invites.md, security review item 4). Until it hides them the wall stays up, whatever
      // `tools.sandbox` says. The looser mode ("trusted friends, no sandbox, owner approves every change") is the owner's
      // answer to Q3, not built here.
      const walled = options.friendAgents === true
      const friendAgents = options.friendAgents === true && !walled
      const access = makeAccess({
        state,
        // Every decision reads a snapshot through the deadlines: a share past its deadline is gone before it decides.
        store: { ...store, snapshot: shares.prune(store.snapshot) },
        installationOwners,
        defaultVisibility,
        friendAgents: walled ? 'walled' : friendAgents,
        defaultApprovals,
        cacheMillis: options.cacheMillis ?? defaultCacheMillis,
        operationRights: options.operationRights ?? defaultOperationRights,
        ownerTargets: ownerTargetsOf(options.ownerTargets ?? []),
      })
      const writes = yield* Semaphore.make(1)
      /** Writes are serialized in this process, so two removals cannot both see a second owner. */
      const write = <A, E, R>(effect: Effect.Effect<A, E, R>) => Semaphore.withPermit(writes)(Effect.tap(effect, () => access.changed))
      const now = Clock.currentTimeMillis
      /**
       * A share's deadline ends the share even when nobody calls: the sweep wakes at the next deadline, takes the
       * expired grants away and announces the change, so a live stream the share opened ends within one look. Started by
       * the first time-boxed share, so an installation that never lends rights never runs it.
       */
      const sweepLookMillis = 30_000
      const scope = yield* Scope.Scope
      const sweeping = yield* Ref.make(false)
      const handle = yield* KernelHandle
      const untilExpiry = Effect.gen(function* () {
        const at = yield* now
        // Unreadable, it looks again after the longest wait, and that sweep logs why.
        const soonest = yield* Effect.orElseSucceed(shares.earliest, () => undefined)
        yield* Effect.sleep(soonest === undefined ? sweepLookMillis : Math.min(Math.max(soonest - at, 1_000), sweepLookMillis))
      })
      const startSweep = Ref.getAndSet(sweeping, true).pipe(
        Effect.flatMap(already =>
          already
            ? Effect.void
            : Effect.forkIn(
                repeatWhileCurrent(handle, untilExpiry, { waitFirst: true })(
                  Effect.gen(function* () {
                    const taken = yield* shares
                      .sweep(yield* now)
                      .pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning('the sweep of expired shares failed; the next look retries', { cause }), 0)))
                    if (taken > 0) yield* access.changed
                  }),
                ),
                scope,
              ).pipe(Effect.asVoid),
        ),
      )

      const caller = Effect.map(CurrentInvocation, invocation => ({
        participant: invocation.participant,
        subject: Policy.subjectOf(invocation.participant),
      }))

      /**
       * The accounts a call may pay with (IF13): `undefined` when nothing narrows it (the installation owner, a member, an
       * agent of nobody), else the set the owner lent to the friend the call acts for, empty before the owner picks. Decided
       * by the person the call acts for, not by how it arrived: a turn a friend started may run here with no session left.
       */
      const lentScope = Effect.gen(function* () {
        const person = Policy.subjectOf((yield* CurrentInvocation).participant)
        if (person.kind !== 'human' || person.installation !== undefined || installationOwners.has(person.id)) return undefined
        const snapshot = yield* access.current
        const held = snapshot.memberships.filter(membership => membership.participant === person.id)
        // Someone who holds no membership any more (removed, or their invitation withdrawn with its joiners) pays with
        // nothing: their queued messages, triggers and running turns reach this check on their next model call.
        if (held.length === 0)
          return Policy.enforced(snapshot) && !Policy.isGuest(person.id) ? { person: person.id, lent: new Set<string>(), gone: true } : undefined
        if (held.some(membership => membership.role !== 'friend')) return undefined
        const lent = new Set((yield* store.lent({ participant: person.id })).map(row => row.account))

        return { person: person.id, lent, gone: false }
      })

      const nothingLent = (scope: { readonly person: string; readonly gone: boolean }) =>
        scope.gone
          ? `${scope.person} is not a member of this installation (never invited, or removed), so no account pays for their runs: an owner invites them with \`notre members invite\`, or shares a thread with them.`
          : `Nothing is lent to ${scope.person} yet: ask the installation owner to run \`notre members lend ${scope.person} --accounts <account>\`.`
      const notLent = (person: string, account: string) =>
        `Account ${account} is not lent to ${person}: ask the installation owner to run \`notre members lend ${person} --accounts ${account}\`, or use an account lent to you.`
      const unreadLoans = (error: MembersFailure) => `The lent accounts could not be read (${error.message}); try again in a moment.`

      /** Runs a notification call in this plugin's own name: the asker's call is not what a notification is about. */
      const asProducer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          withInvocation({ participant: membersProducer, scope: {}, correlationId: 'members-edit-request' }),
          Effect.provideService(CallerGrant, undefined),
        )

      /** The thread's title as the caller reads it, or null: the notification then names the thread by its id. */
      const threadTitleOf = (thread: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const output = yield* kernel.invokeEncoded('threads.get', { thread })

          return Option.getOrNull(Option.map(Schema.decodeUnknownOption(ThreadTitle)(output), found => found.title))
        }).pipe(Effect.orElseSucceed(() => null))

      /**
       * Tells the thread's managers of an ask to edit, with Allow and Refuse. The note the asker wrote stays out of it, so
       * no agent reads it here. A receiver that is not there or fails is logged: the ask still waits for `threads.requests`.
       */
      const notifyEditRequest = (request: ShareRequest, facts: ThreadFacts) =>
        Effect.gen(function* () {
          const title = yield* threadTitleOf(facts.id)
          const label = title ?? facts.id
          // Those who may grant it, decided as `threads.decide` is (share with manage), not the approvers `Deciders` names:
          // one copy each under one source key, so whoever answers first closes every copy with one resolve.
          const managers = MembershipAudience.managers({ snapshot: yield* access.current, installationOwners, defaultVisibility, thread: facts })
          const receipts = yield* Effect.forEach(managers, participant =>
            asProducer(
              NotificationKinds.publish({
                kind: editRequestKind,
                payload: { thread: facts.id },
                audience: { _tag: 'Participant', participant },
                eventId: `${editRequestDedupeKey(request.id)}:${participant}`,
                dedupeKey: editRequestDedupeKey(request.id),
                subject: { kind: editRequestKind.id, id: request.id, label },
                title: `Someone asks to edit ${label}`,
                body: `Someone who may only look at ${label} asks to edit it for ${howLong(request.minutes)}: they could change its shared panels, which its agent can read, and nothing else. Allow lets them; Refuse closes the ask. It closes by itself in seven days if nobody answers.`,
                actions: editRequestActions,
                occurredAt: request.createdAt,
                expiresAt: request.createdAt + requestMinutes.max * 60_000,
              }),
            ),
          )
          if (receipts.some(receipt => receipt._tag === 'Failed'))
            yield* Effect.logWarning('members: the edit request did not reach every manager; the ask still waits for threads.requests', {
              failed: receipts.filter(receipt => receipt._tag === 'Failed').length,
            })
        })

      /** The first answer to an ask to edit closes its notification for every decider. Steer asks have none to close. */
      const closeEditRequest = (request: ShareRequest, at: number) =>
        request.kind !== 'write'
          ? Effect.void
          : asProducer(
              NotificationKinds.resolve({
                kind: editRequestKind,
                dedupeKey: editRequestDedupeKey(request.id),
                resolution: 'resolved',
                resolvedAt: at,
              }),
            ).pipe(
              Effect.flatMap(receipt =>
                receipt._tag === 'Failed'
                  ? Effect.logWarning('members: the answered edit request stays in the inbox until it expires', { message: receipt.message })
                  : Effect.void,
              ),
            )
      const fresh = Effect.andThen(access.invalidate, access.current)

      const orgOf = (snapshot: Snapshot, id: string): Effect.Effect<Org, MembersFailure> => {
        const found = snapshot.orgs.find(org => org.id === id)
        return found === undefined
          ? Effect.fail(
              failure('not-found', `no organization ${id}`, 'List organizations with `notre orgs list`, or create one with `notre orgs create <id>`.'),
            )
          : Effect.succeed(found)
      }

      const isOwner = (snapshot: Snapshot, org: string, subject: string) =>
        installationOwners.has(subject) || Policy.roleIn({ snapshot, org, subject }) === 'owner'
      const isAdmin = (snapshot: Snapshot, org: string, subject: string) =>
        installationOwners.has(subject) || Policy.isAdminRole(Policy.roleIn({ snapshot, org, subject }))
      const isMember = (snapshot: Snapshot, org: string, subject: string) =>
        installationOwners.has(subject) || snapshot.memberships.some(row => row.org === org && row.participant === subject)

      /**
       * A team's organization (M39, D104) follows the team's signed roster: an edit here would be undone by the next roster
       * read, so it is refused with the team command that changes it.
       */
      const requireNotTeam = (snapshot: Snapshot, org: string) =>
        Policy.teamOrgs(snapshot).has(org)
          ? Effect.fail(
              failure(
                'forbidden',
                `${org} is a team: its members follow the team's signed roster`,
                'Change it with `notre team invite|promote|remove|leave <team>`, or in the Team panel; the organization follows.',
              ),
            )
          : Effect.void

      const requireAdmin = (snapshot: Snapshot, org: string, subject: string) =>
        Policy.teamOrgs(snapshot).has(org)
          ? requireNotTeam(snapshot, org)
          : isAdmin(snapshot, org, subject)
            ? Effect.void
            : Effect.fail(
                failure(
                  'forbidden',
                  `${subject} is not an owner or admin of ${org}`,
                  `Ask an owner of ${org} to run this, or to make you an admin (notre members update ${org} ${subject} --role admin).`,
                ),
              )
      const requireOwner = (snapshot: Snapshot, org: string, subject: string) =>
        Policy.teamOrgs(snapshot).has(org)
          ? requireNotTeam(snapshot, org)
          : isOwner(snapshot, org, subject)
            ? Effect.void
            : Effect.fail(failure('forbidden', `only an owner of ${org} may do this; ${subject} is not one`, `Ask an owner of ${org} to run it.`))
      const requireMember = (snapshot: Snapshot, org: string, subject: string) =>
        isMember(snapshot, org, subject)
          ? Effect.void
          : Effect.fail(
              failure('forbidden', `${subject} is not a member of ${org}`, `Ask an owner or admin of ${org} for an invitation (notre members invite ${org}).`),
            )

      const roleExists = (snapshot: Snapshot, org: string, role: string) =>
        Policy.isBuiltinRole(role) || snapshot.roles.some(entry => entry.org === org && entry.name === role)
      const requireRole = (snapshot: Snapshot, org: string, role: string) =>
        roleExists(snapshot, org, role)
          ? Effect.void
          : Effect.fail(
              failure(
                'invalid',
                `${org} has no role ${role}`,
                `Use owner, admin, member, friend, commenter or viewer, or define it first: notre orgs roles set ${org} ${role} --operations 'messages.*'.`,
              ),
            )

      /** A reporting line joins two organization-wide members of one organization and never closes a loop. */
      const requireReportingLine = (line: {
        readonly snapshot: Snapshot
        readonly org: string
        readonly participant: string
        readonly project: string | null
        readonly reportsTo: string
      }) => {
        if (line.project !== null)
          return Effect.fail(
            failure(
              'invalid',
              `a reporting line belongs to the organization-wide membership, not to project ${line.project}`,
              `Drop --project: notre members update ${line.org} ${line.participant} --role <role> --reports-to ${line.reportsTo}.`,
            ),
          )
        if (line.reportsTo === line.participant)
          return Effect.fail(
            failure(
              'invalid',
              `${line.participant} cannot report to themself`,
              `Name another member of ${line.org}; notre members list ${line.org} lists them.`,
            ),
          )
        const manager = line.snapshot.memberships.find(row => row.org === line.org && row.participant === line.reportsTo && row.project === null)
        if (manager === undefined)
          return Effect.fail(
            failure(
              'not-found',
              `${line.reportsTo} is not a member of ${line.org}`,
              `Add them first: notre members add ${line.org} ${line.reportsTo} --role member.`,
            ),
          )
        const chain = Policy.reportingChain({ snapshot: line.snapshot, org: line.org, from: line.reportsTo })
        const loop = chain.indexOf(line.participant)
        if (loop === -1) return Effect.void
        return Effect.fail(
          failure(
            'invalid',
            `${line.participant} → ${line.reportsTo} would close a reporting cycle: ${[line.participant, ...chain.slice(0, loop + 1)].join(' → ')}`,
            `Point ${line.reportsTo}'s line elsewhere first: notre members update ${line.org} ${line.reportsTo} --role ${manager.role} --reports-to <participant>.`,
          ),
        )
      }

      /** Granting or taking `owner` is an owner's call. That the last owner stays one is decided by the write itself (store). */
      const guardOwnerChange = (options_: {
        readonly snapshot: Snapshot
        readonly org: string
        readonly subject: string
        readonly from: string | undefined
        readonly to: string | undefined
      }) => (options_.from === 'owner' || options_.to === 'owner' ? requireOwner(options_.snapshot, options_.org, options_.subject) : Effect.void)

      const soleOwner = (org: string, target: string) =>
        failure(
          'last-owner',
          `${target} is the sole owner of ${org}`,
          `Make someone else an owner first (notre members update ${org} <participant> --role owner), or remove the organization (notre orgs remove ${org} --yes).`,
        )
      /** Stores a membership; a refused demotion of the last owner (also one raced by another process) fails with its recovery. */
      const storeMembership = (membership: Membership) =>
        Effect.flatMap(store.putMembership(membership), outcome =>
          outcome === 'stored' ? Effect.succeed(membership) : Effect.fail(soleOwner(membership.org, membership.participant)),
        )

      /** One membership row per project the invitation names, or one organization-wide row when it names none. */
      const membershipsOfInvitation = (options: {
        readonly invitation: Invitation
        readonly participant: string
        readonly name: string | null
        readonly source: MemberSource
        readonly at: number
      }): ReadonlyArray<Membership> => {
        const { invitation, at } = options
        const expiresAt = invitation.accessTtlMs === null ? undefined : at + invitation.accessTtlMs
        return (invitation.projects.length === 0 ? [null] : invitation.projects).map(project => ({
          org: invitation.org,
          participant: options.participant,
          name: options.name,
          source: options.source,
          role: invitation.role,
          project,
          reportsTo: null,
          addedBy: invitation.createdBy,
          addedAt: at,
          invitation: invitation.id,
          ...(expiresAt === undefined ? {} : { expiresAt }),
        }))
      }

      const knownCandidates = Effect.gen(function* () {
        const kernel = yield* Kernel
        const devices = yield* kernel.invokeEncoded('devices.list', {}).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(DeviceList)),
          Effect.map(list =>
            list.devices
              .filter(device => device.revokedAt === null)
              .map((device): Candidate => ({ participant: device.did, source: 'device', name: device.name })),
          ),
          Effect.orElseSucceed((): ReadonlyArray<Candidate> => []),
        )
        const peers = yield* kernel.invokeEncoded('shares.list', {}).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ShareList)),
          Effect.map(shares =>
            [...new Set(shares.filter(share => !share.revoked).map(share => share.grantee))].map((did): Candidate => ({
              participant: did,
              source: 'peer',
              name: null,
            })),
          ),
          Effect.orElseSucceed((): ReadonlyArray<Candidate> => []),
        )

        const all = [...(options.knownParticipants ?? []), ...devices, ...peers]
        return all.filter((candidate, index) => all.findIndex(other => other.participant === candidate.participant) === index)
      }).pipe(access.lookup)

      const sourceOf = (participant: Participant, candidates: ReadonlyArray<Candidate>): MemberSource => {
        const known = candidates.find(candidate => candidate.participant === participant.id)
        if (known !== undefined) return known.source
        if (installationOwners.has(participant.id)) return 'local'
        if (participant.kind === 'agent') return 'agent'
        if (participant.installation !== undefined) return 'peer'
        return participant.id.startsWith('did:key:') ? 'device' : 'token'
      }

      const rolesOf = (snapshot: Snapshot, org: string): ReadonlyArray<Role> => [
        ...builtinRoles.map((name): Role => ({ name, builtin: true, operations: Policy.builtinPatterns[name] })),
        ...snapshot.roles.filter(role => role.org === org).map((role): Role => ({ name: role.name, builtin: false, operations: role.operations })),
      ]

      const threadAccess = (options_: { readonly thread: string; readonly snapshot: Snapshot; readonly subject: string }) =>
        Effect.gen(function* () {
          const facts = yield* access.factsOf(options_.thread)
          if (facts === undefined)
            return yield* failure(
              'not-found',
              `no thread ${options_.thread}`,
              'List threads with `notre threads list`; the id may belong to another installation.',
            )

          const setting = Policy.settingOf({ snapshot: options_.snapshot, thread: facts, defaultVisibility })
          const decide = { snapshot: options_.snapshot, subject: options_.subject, installationOwners, thread: facts, defaultVisibility, friendAgents }
          const ownerRights = Policy.threadRights({ ...decide, subject: facts.createdBy })
          return {
            thread: facts.id,
            org: Policy.orgOf(options_.snapshot, facts.project)?.id ?? null,
            visibility: setting.visibility,
            approvals: Policy.approvalPolicyOf({ snapshot: options_.snapshot, thread: facts, defaultVisibility, defaultApprovals }),
            createdBy: facts.createdBy,
            grants: setting.grants,
            rights: Policy.threadRights(decide),
            mayShare: Policy.decide({ ...decide, operation: 'threads.share', right: 'manage', project: facts.project }).allowed,
            enforced: Policy.enforced(options_.snapshot),
            entries: accessEntries({ snapshot: options_.snapshot, facts, grants: setting.grants, visibility: setting.visibility, ownerRights }),
            ...(setting.rules === 'kept-private' ? { keptPrivate: true } : {}),
          } satisfies ThreadAccess
        })

      /**
       * The peer operations one right carries once a thread is shared with a participant of another installation:
       * `read` lists and watches, `queue` and `steer` send (a thread's peer operations ride on `messages.*`), and
       * `approve` stays a name of its own, so sharing a thread never lets a peer approve its runs. `manage` travels as
       * the host's own managing operation (M74, D175): a share that lets someone rename and archive the thread here lets
       * them do it from their installation too, and the host's guards still decide on the peer's own grant.
       */
      const peerOperations = {
        read: ['messages.list', 'messages.watch'],
        comment: [],
        // A peer's shared panels are not reached over peer operations yet: editing travels with nothing.
        edit: [],
        queue: ['messages.send'],
        steer: ['messages.send'],
        approve: ['peers.thread.approve'],
        manage: ['peers.thread.manage'],
      } satisfies Readonly<Record<Right, ReadonlyArray<string>>>
      const peerOperationsOf = (granted: ReadonlyArray<Right>): ReadonlyArray<string> => [...new Set(granted.flatMap(right => peerOperations[right]))]

      /** How long the capability behind a share lasts: the plugin that shared it renews it before this runs out. */
      const shareTtlMs = 30 * 24 * 60 * 60 * 1_000

      /** `shares.list` as a share reads it: the id to revoke, and whether that grant still stands. */
      const IssuedShares = Schema.Array(
        Schema.Struct({ capabilityId: Schema.String, resource: Schema.String, grantee: Schema.String, revoked: Schema.Boolean }),
      )

      /** The live capabilities this installation signed for one resource, as `shares.list` answers them. */
      const liveShares = (resource: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const rows = yield* kernel.invokeEncoded('shares.list', { kind: 'thread' }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(IssuedShares)),
            Effect.orElseSucceed((): typeof IssuedShares.Type => []),
          )

          return rows.filter(row => row.resource === resource && !row.revoked)
        })

      /**
       * Signs out a person who belongs to no organization or project any more: web-auth ends their browser sessions and
       * revokes their passkeys. Only a removal of someone who was a member owes it (the store records that), so retrying a
       * removal whose sign-out failed finishes it, and removing someone who never belonged to the organization signs nobody
       * out. The installation owner is never signed out, and an installation without web-auth has nothing to end.
       */
      /**
       * The web link of a fresh invitation, minted by the web sign-in plugin when it is on: null when it is off or refuses
       * (an admin who does not own the installation gets the code alone, which members.accept still takes).
       */
      const memberLink = (invitation: Invitation) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation('web.memberSignIn')))) return null
          const at = yield* now
          const minted = yield* kernel
            .invokeEncoded('web.memberSignIn', {
              invitation: invitation.id,
              maxUses: invitation.maxUses,
              ttlSeconds: Math.max(3600, Math.min(2_592_000, Math.floor((invitation.expiresAt - at) / 1000))),
            })
            .pipe(Effect.option)
          if (Option.isNone(minted)) return null
          const decoded = decodeLink(minted.value)

          return Option.isSome(decoded) ? decoded.value.link : null
        }).pipe(Effect.orElseSucceed(() => null))

      /**
       * The open invitation a one-time code or a passphrase is made for, by a person who owns the installation: the web
       * plugin checks the owner again, and `members.admit` checks the invitation again when someone joins.
       */
      const openInvitationForWeb = (input: { readonly id: string; readonly action: string; readonly command: string }) =>
        Effect.gen(function* () {
          const who = yield* caller
          yield* requireHuman({
            participant: who.participant,
            action: input.action,
            hint: `Ask the installation owner to run \`notre members ${input.command} ${input.id}\` themselves.`,
          })
          if (!installationOwners.has(who.subject.id))
            return yield* failure('forbidden', `${who.subject.id} may not ${input.action}`, 'Ask the installation owner to do it.')
          const invitation = yield* store.invitation({ id: input.id })
          if (invitation === undefined)
            return yield* failure('not-found', `no invitation ${input.id}`, 'List invitations with `notre members invitations <org>`.')
          const at = yield* now
          if (invitation.revokedAt !== null || invitation.expiresAt <= at || invitation.uses >= invitation.maxUses)
            return yield* failure(
              'expired',
              `the invitation ${input.id} is used, revoked or expired`,
              `Make a new one with \`notre members invite ${invitation.org}\`.`,
            )
          const kernel = yield* Kernel

          return { invitation, kernel }
        })

      /** Calls the web sign-in plugin's half; off or refusing, the person reads why and what to do. */
      const webHalf = (
        kernel: KernelShape,
        operation: string,
        input: { readonly invitation: string; readonly ttlSeconds?: number; readonly format?: typeof PassphraseFormat.Type },
      ) =>
        Effect.gen(function* () {
          if (Option.isNone(yield* Effect.option(kernel.operation(operation))))
            return yield* failure('invalid', 'the web sign-in plugin is off', 'Turn it on with `notre plugins enable web-auth`, then try again.')
          return yield* kernel.invokeEncoded(operation, input).pipe(
            Effect.mapError(cause => {
              const refusal = decodeWebRefusal(cause)
              return Option.isSome(refusal)
                ? failure('invalid', refusal.value.message, refusal.value.hint)
                : failure('storage', 'the web sign-in plugin did not answer', 'Try again in a moment.')
            }),
          )
        })

      /**
       * Stops an invitation's web link and its waiting browsers; nothing to stop when the web sign-in plugin is off. Only
       * the installation owner may stop a link, so an admin's revoke leaves it running: harmless, since a browser that
       * reaches it is refused where it would join (`members.admit` takes only an open invitation).
       */
      const stopMemberLink = (invitation: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation('web.memberRevoke')))) return
          yield* Effect.ignore(kernel.invokeEncoded('web.memberRevoke', { invitation }))
        }).pipe(Effect.withSpan('members link stop', { attributes: { invitation } }))

      const signOutIfGone = (options: { readonly org: string; readonly participant: string }) =>
        Effect.gen(function* () {
          if (!(yield* store.signOutPending(options))) return
          const kernel = yield* Kernel
          const gone = !installationOwners.has(options.participant) && !(yield* fresh).memberships.some(row => row.participant === options.participant)
          const revoke = yield* Effect.option(kernel.operation('web.participantRevoke'))
          if (gone && Option.isSome(revoke)) {
            yield* kernel
              .invokeEncoded('web.participantRevoke', { participant: options.participant })
              .pipe(
                Effect.mapError(() =>
                  failure(
                    'storage',
                    `${options.participant} left ${options.org}, but the server could not sign ${options.participant} out of their browsers`,
                    `Run \`notre members remove ${options.org} ${options.participant} --yes\` again: it finishes the sign-out.`,
                  ),
                ),
              )
          }
          yield* store.signOutDone(options)
        })

      /** After a removal: a person left with no membership loses their loans and shares for good (no revival on return). */
      const forgetIfGone = (participant: string) =>
        Effect.gen(function* () {
          if (installationOwners.has(participant) || (yield* fresh).memberships.some(row => row.participant === participant)) return
          yield* store.forgetPerson({ participant })
          yield* access.invalidate
        })

      /**
       * Revokes the capabilities the share of one thread signed, so a narrowed or removed share never leaves a wider one
       * behind: the host refuses a revoked capability from its next call. Without a grantee it revokes every one of them,
       * which is what making a thread private means for the installations that were reading it.
       */
      const unsignShare = (options: { readonly thread: string; readonly participant?: string | undefined }) =>
        Effect.gen(function* () {
          if (!options.thread.startsWith('notre://')) return 0
          const kernel = yield* Kernel
          const live = (yield* liveShares(options.thread)).filter(row => options.participant === undefined || row.grantee === options.participant)
          // One revocation at a time: the first failure names itself instead of racing the others.
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
          for (const share of live)
            yield* kernel
              .invokeEncoded('capabilities.revoke', { resource: share.resource, capabilityId: share.capabilityId, confirm: true })
              .pipe(
                Effect.mapError(() =>
                  failure(
                    'invalid',
                    `the capability behind the share of ${share.resource} with ${share.grantee} could not be revoked`,
                    'Retry; if it keeps failing, revoke it by hand with `notre shares revoke <id> --yes`, then share again.',
                  ),
                ),
              )

          return live.length
        })

      /**
       * The capability that makes a share usable across installations: a peer's call arrives over the signed peer channel
       * carrying it, and the host refuses the call without it. Signed here (as `invites.claim` does) and accepted by the
       * peer from `peers.discover`. A bare thread id, a participant whose key lives here or an installation without
       * federation needs none: the guards on this installation decide those calls locally. A time-boxed share signs a
       * capability that lives exactly as long as the share, so the peer's copy of it expires with the deadline.
       */
      const signShare = (options: {
        readonly thread: string
        readonly participant: string
        readonly granted: ReadonlyArray<Right>
        readonly until: number | undefined
        readonly at: number
        /** An allowed ask: its capability stands beside the share's and ends on its own time, so nothing is revoked. */
        readonly beside?: boolean
      }) =>
        Effect.gen(function* () {
          const operations = peerOperationsOf(options.granted)
          if (!options.thread.startsWith('notre://') || !options.participant.startsWith('did:key:') || operations.length === 0) return
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation('capabilities.grant')))) return
          // Renewing or narrowing a share revokes the capability it replaces first, so the wider one never outlives it;
          // it names the grantee, because the other peers' capabilities on the same thread stay live.
          if (options.beside !== true) yield* unsignShare({ thread: options.thread, participant: options.participant })
          yield* Participants.asPartOf('members')(
            kernel.invokeEncoded('capabilities.grant', {
              resource: options.thread,
              grantee: options.participant,
              operations: [...operations],
              ttlMs: ShareUntil.capabilityTtl({ until: options.until, now: options.at, standing: shareTtlMs }),
            }),
          ).pipe(
            Effect.mapError(() =>
              failure(
                'invalid',
                `the capability carrying the share of ${options.thread} with ${options.participant} could not be signed`,
                'Check that the federation plugin is enabled and its key is loadable (`notre doctor`), then share again.',
              ),
            ),
          )
        })

      /**
       * One explicit grant on one thread, with the deadline that ends it when it has one: the grant row, the deadline
       * beside it, and the capability that carries it to another installation. A grant without a deadline forgets the
       * one an earlier share set, so sharing again never inherits an expiry nobody asked for. A share a person sets this
       * way is the one that stands: the person's asks still running end with it.
       */
      const putShare = (options: {
        readonly thread: string
        readonly facts: ThreadFacts
        readonly participant: string
        readonly granted: ReadonlyArray<Right>
        readonly until: number | undefined
        readonly by: string
        readonly at: number
      }) =>
        Effect.gen(function* () {
          yield* store.putGrant({
            thread: options.facts.id,
            grant: { participant: options.participant, rights: [...options.granted], grantedBy: options.by, at: options.at, until: options.until ?? null },
          })
          yield* shares.forget({ thread: options.facts.id, participant: options.participant, at: options.at })
          if (options.until !== undefined) {
            yield* shares.remember([{ thread: options.facts.id, participant: options.participant, until: options.until }])
            yield* startSweep
          }
          yield* signShare({ thread: options.thread, participant: options.participant, granted: options.granted, until: options.until, at: options.at })
        })

      /**
       * Ends the asks still running on a thread made private: private means nobody keeps what an ask lent. A person on
       * another installation gets their own share's capability again, without the asks'.
       */
      const endAsksOn = (options: { readonly thread: string; readonly facts: ThreadFacts; readonly at: number }) =>
        Effect.gen(function* () {
          const ended = yield* shares.endAsks({ thread: options.facts.id, at: options.at })
          if (ended.length === 0 || !options.thread.startsWith('notre://')) return
          const grants = (yield* fresh).threads.get(options.facts.id)?.grants ?? []
          yield* Effect.forEach(
            ended,
            participant =>
              Effect.gen(function* () {
                yield* unsignShare({ thread: options.thread, participant })
                const own = grants.find(grant => grant.participant === participant)
                if (own !== undefined)
                  yield* signShare({ thread: options.thread, participant, granted: own.rights, until: own.until ?? undefined, at: options.at })
              }),
            { discard: true },
          )
        })

      /** What the caller may do on one thread, decided on the snapshot the deadlines already pruned. */
      const rightsOn = (options: { readonly snapshot: Snapshot; readonly subject: string; readonly facts: ThreadFacts }) =>
        Policy.threadRights({
          snapshot: options.snapshot,
          subject: options.subject,
          installationOwners,
          thread: options.facts,
          defaultVisibility,
          friendAgents,
        })

      /**
       * Whether the caller decides who gets what on this thread: exactly who may share it, which is narrower than the
       * `manage` right a member's role already carries for renaming and archiving.
       */
      const decidesShares = (options: { readonly snapshot: Snapshot; readonly subject: string; readonly facts: ThreadFacts }) =>
        Policy.decide({
          snapshot: options.snapshot,
          subject: options.subject,
          installationOwners,
          operation: 'threads.share',
          right: 'manage',
          thread: options.facts,
          project: options.facts.project,
          defaultVisibility,
          friendAgents,
        }).allowed

      return [
        ...access.contributions,
        // Settings › Members: this plugin's own section, gone with the plugin.
        contributeUi({ plugin: 'members', entries: [membersSettingsSection, composerAudience, editAskBanner, headerAudience, rowAudience] }),

        contribute(orgsCreate).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                const snapshot = yield* fresh
                const subject = who.subject.id
                // Owning a team's organization (M39) is the roster's word, not a right to make organizations here.
                const teams = Policy.teamOrgs(snapshot)
                if (
                  !installationOwners.has(subject) &&
                  !snapshot.memberships.some(row => row.participant === subject && row.role === 'owner' && !teams.has(row.org))
                )
                  return yield* failure(
                    'forbidden',
                    `${subject} may not create organizations`,
                    'Only an owner of this installation or of an existing organization creates one; ask them to run `notre orgs create`.',
                  )
                if (snapshot.orgs.some(org => org.id === input.id))
                  return yield* failure('conflict', `organization ${input.id} exists already`, `Pick another id, or see it with notre orgs get ${input.id}.`)
                const at = yield* now
                const org: Org = {
                  id: input.id,
                  name: input.name ?? input.id,
                  isDefault: !snapshot.orgs.some(known => known.team === undefined),
                  createdBy: subject,
                  createdAt: at,
                }
                const candidates = yield* knownCandidates
                yield* store.createOrg(org, {
                  org: org.id,
                  participant: subject,
                  name: candidates.find(candidate => candidate.participant === subject)?.name ?? null,
                  source: sourceOf(who.subject, candidates),
                  role: 'owner',
                  project: null,
                  reportsTo: null,
                  addedBy: subject,
                  addedAt: at,
                })

                return org
              }),
            ),
        }),
        contribute(orgsBootstrap).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                const snapshot = yield* fresh
                const subject = who.subject.id
                if (!installationOwners.has(subject))
                  return yield* failure(
                    'forbidden',
                    `${subject} may not turn membership on for this installation`,
                    'Only an installation owner bootstraps the installation organization.',
                  )
                const existing = snapshot.orgs.find(org => org.isDefault && org.team === undefined) ?? snapshot.orgs.find(org => org.team === undefined)
                if (Policy.enforced(snapshot)) return { created: false, org: existing ?? null, losing: [] }
                const candidates = yield* knownCandidates
                const keep = [...new Set(input.keep ?? [])]
                const losing = candidates.filter(candidate => !installationOwners.has(candidate.participant) && !keep.includes(candidate.participant))
                if (input.confirm !== true) return { created: false, org: null, losing }
                const at = yield* now
                const id = snapshot.orgs.some(org => org.id === 'home') ? WallClock.randomId() : 'home'
                const org: Org = {
                  id,
                  name: input.name ?? 'Home',
                  isDefault: !snapshot.orgs.some(known => known.team === undefined),
                  createdBy: subject,
                  createdAt: at,
                }
                const owner: Membership = {
                  org: org.id,
                  participant: subject,
                  name: candidates.find(candidate => candidate.participant === subject)?.name ?? null,
                  source: sourceOf(who.subject, candidates),
                  role: 'owner',
                  project: null,
                  reportsTo: null,
                  addedBy: subject,
                  addedAt: at,
                }
                const members = keep
                  .filter(participant => participant !== subject)
                  .map((participant): Membership => {
                    const candidate = candidates.find(entry => entry.participant === participant)
                    return {
                      org: org.id,
                      participant,
                      name: candidate?.name ?? null,
                      source: candidate?.source ?? sourceOf({ id: participant, kind: 'human' }, candidates),
                      role: 'member',
                      project: null,
                      reportsTo: null,
                      addedBy: subject,
                      addedAt: at,
                    }
                  })
                yield* store.createOrg(org, owner, members)

                return { created: true, org, losing }
              }),
            ),
        }),
        contribute(orgsTeamsRecord).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                // No exposure and no peer entry: only a plugin of this kernel (the team plugin) reaches this.
                const who = yield* caller
                const at = yield* now
                const recorded = yield* store.recordTeamOrg({
                  org: { id: input.org, name: input.name, isDefault: false, createdBy: who.subject.id, createdAt: at, team: input.team },
                  members: input.members.map((member): Membership => ({
                    org: input.org,
                    participant: member.participant,
                    name: member.name,
                    source: member.source,
                    role: member.role,
                    project: null,
                    reportsTo: null,
                    addedBy: who.subject.id,
                    addedAt: at,
                  })),
                })

                // A team keeps the id it was first recorded under (M43): the team plugin shows the one answered here.
                return recorded === undefined ? { org: input.org, recorded: false } : { org: recorded, recorded: true }
              }),
            ),
        }),
        contribute(orgsTeamsForget).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const removed = yield* store.forgetTeamOrg(input.org, input.team)

                return { org: removed ?? input.org, removed: removed !== undefined }
              }),
            ),
        }),
        contribute(threadsManagers).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              // No exposure and no peer entry: only a plugin of this kernel (invites, raising a phone's request) reaches this.
              const facts = yield* access.factsOf(input.thread)
              if (facts === undefined)
                return yield* failure(
                  'not-found',
                  `no thread ${input.thread}`,
                  'List threads with `notre threads list`; the id may belong to another installation.',
                )
              const snapshot = yield* access.current

              // Membership off lets everyone manage, so the fail-closed answer is the installation owners, as invites does.
              const managers = Policy.enforced(snapshot)
                ? MembershipAudience.managers({ snapshot, installationOwners, defaultVisibility, friendAgents, thread: facts })
                : [...installationOwners].sort()
              return { thread: facts.id, managers }
            }),
        }),
        contribute(orgsList).impl({
          name: 'sqlite',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const who = yield* caller
              const snapshot = yield* access.current

              return {
                enforced: Policy.enforced(snapshot),
                orgs: snapshot.orgs
                  .filter(org => isMember(snapshot, org.id, who.subject.id))
                  .map(org => ({ ...org, members: new Set(snapshot.memberships.filter(row => row.org === org.id).map(row => row.participant)).size })),
              }
            }),
        }),
        contribute(orgsGet).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const who = yield* caller
              const snapshot = yield* access.current
              const org = yield* orgOf(snapshot, input.org)
              yield* requireMember(snapshot, org.id, who.subject.id)

              return {
                org,
                members: snapshot.memberships.filter(row => row.org === org.id),
                projects: snapshot.projects.filter(entry => entry.org === org.id).map(entry => entry.project),
                roles: rolesOf(snapshot, org.id),
              }
            }),
        }),
        contribute(orgsRemove).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                const snapshot = yield* fresh
                const org = yield* orgOf(snapshot, input.org)
                yield* requireOwner(snapshot, org.id, who.subject.id)
                yield* store.removeOrg(org.id)

                return { org: org.id, removed: true, enforced: snapshot.orgs.some(known => known.id !== org.id && known.team === undefined) }
              }),
            ),
        }),
        contribute(orgsProjectsAdd).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                yield* requireHuman({
                  participant: who.participant,
                  action: `put the project ${input.project} under ${input.org}`,
                  hint: `Ask the person to run \`notre orgs projects add ${input.org} ${input.project}\` themselves.`,
                })
                const snapshot = yield* fresh
                const org = yield* orgOf(snapshot, input.org)
                yield* requireAdmin(snapshot, org.id, who.subject.id)
                const claimed = snapshot.projects.find(entry => entry.project === input.project)
                if (claimed !== undefined && claimed.org !== org.id) yield* requireAdmin(snapshot, claimed.org, who.subject.id)
                yield* store.putProject({ org: org.id, project: input.project })

                return { org: org.id, project: input.project }
              }),
            ),
        }),
        contribute(orgsProjectsRemove).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                yield* requireHuman({
                  participant: who.participant,
                  action: `take the project ${input.project} out of ${input.org}`,
                  hint: `Ask the person to run \`notre orgs projects remove ${input.org} ${input.project}\` themselves.`,
                })
                const snapshot = yield* fresh
                const org = yield* orgOf(snapshot, input.org)
                yield* requireAdmin(snapshot, org.id, who.subject.id)

                return { org: org.id, project: input.project, removed: yield* store.removeProject({ org: org.id, project: input.project }) }
              }),
            ),
        }),
        contribute(orgsRolesList).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const who = yield* caller
              const snapshot = yield* access.current
              const org = yield* orgOf(snapshot, input.org)
              yield* requireMember(snapshot, org.id, who.subject.id)

              return rolesOf(snapshot, org.id)
            }),
        }),
        contribute(orgsRolesSet).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                yield* requireHuman({
                  participant: who.participant,
                  action: `define the role ${input.name} in ${input.org}`,
                  hint: `Ask the person to run \`notre orgs roles set ${input.org} ${input.name}\` themselves and name the operations it allows.`,
                })
                const snapshot = yield* fresh
                const org = yield* orgOf(snapshot, input.org)
                yield* requireAdmin(snapshot, org.id, who.subject.id)
                if (Policy.isBuiltinRole(input.name))
                  return yield* failure(
                    'invalid',
                    `${input.name} is a built-in role and cannot be changed`,
                    'Define a custom role under another name and give it to the members instead.',
                  )
                yield* store.putRole({ org: org.id, name: input.name, operations: input.operations })

                return { name: input.name, builtin: false, operations: input.operations }
              }),
            ),
        }),
        contribute(orgsRolesRemove).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                yield* requireHuman({
                  participant: who.participant,
                  action: `remove the role ${input.name} from ${input.org}`,
                  hint: `Ask the person to run \`notre orgs roles remove ${input.org} ${input.name}\` themselves.`,
                })
                const snapshot = yield* fresh
                const org = yield* orgOf(snapshot, input.org)
                yield* requireAdmin(snapshot, org.id, who.subject.id)
                const holders = snapshot.memberships.filter(row => row.org === org.id && row.role === input.name)
                if (holders.length > 0)
                  return yield* failure(
                    'conflict',
                    `${holders.length} member(s) of ${org.id} hold role ${input.name}`,
                    `Give them another role first (notre members update ${org.id} <participant> --role member).`,
                  )
                // An open invitation is a promise of the role: accepted after the role went, it would make a member whose
                // role no longer exists (M52 review). Naming the invitation tells the admin which one to revoke.
                const at = yield* now
                const promised = (yield* store.invitations(org.id)).filter(
                  invitation => invitation.role === input.name && Policy.openInvitation(invitation, at),
                )
                const [first] = promised
                if (first !== undefined)
                  return yield* failure(
                    'conflict',
                    promised.length === 1
                      ? `open invitation ${first.id} to ${org.id} grants role ${input.name}`
                      : `${promised.length} open invitations to ${org.id} grant role ${input.name}, the first ${first.id}`,
                    `Revoke it first (notre members uninvite ${first.id}), or wait until it expires.`,
                  )

                return { org: org.id, name: input.name, removed: yield* store.removeRole({ org: org.id, name: input.name }) }
              }),
            ),
        }),

        contribute(membersList).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const who = yield* caller
              const snapshot = yield* access.current
              const org = yield* orgOf(snapshot, input.org)
              yield* requireMember(snapshot, org.id, who.subject.id)

              return snapshot.memberships.filter(
                row => row.org === org.id && (input.project === undefined || row.project === null || row.project === input.project),
              )
            }),
        }),
        contribute(membersAdd).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                yield* requireHuman({
                  participant: who.participant,
                  action: `add a member to ${input.org}`,
                  hint: `Ask the person to run \`notre members add ${input.org} ${input.participant} --role ${input.role}\` themselves.`,
                })
                const snapshot = yield* fresh
                const org = yield* orgOf(snapshot, input.org)
                yield* requireAdmin(snapshot, org.id, who.subject.id)
                yield* requireRole(snapshot, org.id, input.role)
                if (input.source === 'agent' && !isOwner(snapshot, org.id, who.subject.id) && (yield* store.hiringOf(org.id)) === 'approval')
                  return yield* failure(
                    'forbidden',
                    `${org.id} hires agents with an owner's approval`,
                    `File the request with \`notre members hire ${org.id} ${input.participant} --role ${input.role}\`; an owner answers it with \`notre members decide <request> --allow --yes\`.`,
                  )
                const project = input.project ?? null
                const existing = Policy.membershipOf(snapshot, { org: org.id, subject: input.participant, project })
                yield* guardOwnerChange({
                  snapshot,
                  org: org.id,
                  subject: who.subject.id,
                  from: existing?.project === project ? existing.role : undefined,
                  to: input.role,
                })
                const candidates = yield* knownCandidates
                const membership: Membership = {
                  org: org.id,
                  participant: input.participant,
                  name: input.name ?? candidates.find(candidate => candidate.participant === input.participant)?.name ?? null,
                  source: input.source ?? sourceOf({ id: input.participant, kind: 'human' }, candidates),
                  role: input.role,
                  project,
                  reportsTo: existing !== undefined && existing.project === project ? existing.reportsTo : null,
                  addedBy: who.subject.id,
                  addedAt: yield* now,
                }
                yield* storeMembership(membership)

                return membership
              }),
            ),
        }),
        contribute(membersUpdate).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                yield* requireHuman({
                  participant: who.participant,
                  action: `change the role of a member of ${input.org}`,
                  hint: `Ask the person to run \`notre members update ${input.org} ${input.participant} --role ${input.role}\` themselves.`,
                })
                const snapshot = yield* fresh
                const org = yield* orgOf(snapshot, input.org)
                yield* requireAdmin(snapshot, org.id, who.subject.id)
                yield* requireRole(snapshot, org.id, input.role)
                const project = input.project ?? null
                const existing = snapshot.memberships.find(row => row.org === org.id && row.participant === input.participant && row.project === project)
                if (existing === undefined)
                  return yield* failure(
                    'not-found',
                    `${input.participant} is not a member of ${org.id}${project === null ? '' : ` in project ${project}`}`,
                    `Add them first: notre members add ${org.id} ${input.participant} --role ${input.role}.`,
                  )
                yield* guardOwnerChange({
                  snapshot,
                  org: org.id,
                  subject: who.subject.id,
                  from: existing.role,
                  to: input.role,
                })
                if (input.reportsTo !== undefined && input.reportsTo !== null)
                  yield* requireReportingLine({ snapshot, org: org.id, participant: input.participant, project, reportsTo: input.reportsTo })
                const updated: Membership = { ...existing, role: input.role, reportsTo: input.reportsTo === undefined ? existing.reportsTo : input.reportsTo }
                yield* storeMembership(updated)

                return updated
              }),
            ),
        }),
        contribute(membersRemove).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                const snapshot = yield* fresh
                const org = yield* orgOf(snapshot, input.org)
                yield* requireNotTeam(snapshot, org.id)
                if (who.subject.id !== input.participant) {
                  yield* requireHuman({
                    participant: who.participant,
                    action: `remove ${input.participant} from ${input.org}`,
                    hint: `Ask the person to run \`notre members remove ${input.org} ${input.participant} --yes\` themselves.`,
                  })
                  yield* requireAdmin(snapshot, org.id, who.subject.id)
                }
                const project = input.project ?? null
                const existing = snapshot.memberships.find(row => row.org === org.id && row.participant === input.participant && row.project === project)
                if (existing !== undefined)
                  yield* guardOwnerChange({
                    snapshot,
                    org: org.id,
                    subject: who.subject.id,
                    from: existing.role,
                    to: undefined,
                  })

                const removed = yield* Effect.flatMap(store.removeMembership({ org: org.id, participant: input.participant, project }), outcome =>
                  outcome === 'last-owner' ? Effect.fail(soleOwner(org.id, input.participant)) : Effect.succeed(outcome === 'removed'),
                )
                yield* signOutIfGone({ org: org.id, participant: input.participant })
                yield* forgetIfGone(input.participant)

                return { org: org.id, participant: input.participant, removed }
              }),
            ),
        }),
        contribute(membersInvite).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                const role = input.role ?? 'friend'
                yield* requireHuman({
                  participant: who.participant,
                  action: `invite someone to ${input.org}`,
                  hint: `Ask the person to run \`notre members invite ${input.org} --role ${role}\` themselves.`,
                })
                const snapshot = yield* fresh
                const org = yield* orgOf(snapshot, input.org)
                yield* requireAdmin(snapshot, org.id, who.subject.id)
                yield* requireRole(snapshot, org.id, role)
                if (role === 'owner') yield* requireOwner(snapshot, org.id, who.subject.id)
                const projects = input.projects ?? []
                if (role === 'friend' && projects.length === 0)
                  return yield* failure(
                    'invalid',
                    `a friend invitation to ${org.id} names no project`,
                    `Name at least one project: notre members invite ${org.id} --projects <project>`,
                  )
                const at = yield* now
                const code = newCode()
                const invitation: Invitation = {
                  id: WallClock.randomId(),
                  org: org.id,
                  role,
                  projects: [...projects],
                  maxUses: input.maxUses ?? 1,
                  uses: 0,
                  accessTtlMs: input.accessTtlMs ?? null,
                  createdBy: who.subject.id,
                  createdAt: at,
                  expiresAt: at + (input.ttlMs ?? options.invitationTtlMs ?? defaultInvitationTtl),
                  acceptedBy: null,
                  acceptedAt: null,
                  revokedAt: null,
                }
                yield* store.putInvitation(invitation, yield* hashCode(code))

                return { invitation, code }
              }),
            ).pipe(Effect.flatMap(minted => Effect.map(memberLink(minted.invitation), link => (link === null ? minted : { ...minted, link })))),
        }),
        contribute(membersInvitations).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const who = yield* caller
              const snapshot = yield* access.current
              const org = yield* orgOf(snapshot, input.org)
              yield* requireAdmin(snapshot, org.id, who.subject.id)
              return yield* store.invitations(org.id)
            }),
        }),
        contribute(membersUninvite).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                const snapshot = yield* fresh
                const invitation = yield* store.invitation({ id: input.id })
                if (invitation === undefined)
                  return yield* failure('not-found', `no invitation ${input.id}`, 'List invitations with `notre members invitations <org>`.')
                yield* requireAdmin(snapshot, invitation.org, who.subject.id)
                const at = yield* now
                yield* store.revokeInvitation({ id: invitation.id, at })
                yield* stopMemberLink(invitation.id)
                const rows = input.removeJoined === true ? yield* store.removeMembershipsOf(invitation.id) : []
                const people = [...new Map(rows.map(row => [JSON.stringify([row.org, row.participant]), row])).values()]
                yield* Effect.forEach(people, row => signOutIfGone({ org: row.org, participant: row.participant }), { discard: true })
                yield* Effect.forEach(new Set(people.map(row => row.participant)), forgetIfGone, { discard: true })

                return { invitation: (yield* store.invitation({ id: invitation.id })) ?? invitation, removed: rows.length }
              }),
            ),
        }),
        contribute(membersAccept).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                const invitation = yield* store.invitation({ codeHash: yield* hashCode(input.code) })
                const unusable = failure(
                  'expired',
                  'this invitation code is unknown, used, revoked or expired',
                  'Ask the person who invited you for a new code (notre members invite <org>).',
                )
                if (invitation === undefined) return yield* unusable
                const at = yield* now
                const memberships = membershipsOfInvitation({
                  invitation,
                  participant: who.subject.id,
                  name: input.name ?? null,
                  source: sourceOf(who.subject, yield* knownCandidates),
                  at,
                })
                const outcome = yield* store.acceptInvitation({ id: invitation.id, by: who.subject.id, at, memberships })
                if (outcome === 'unusable') return yield* unusable
                if (outcome === 'last-owner')
                  return yield* failure(
                    'last-owner',
                    `accepting the invitation to ${invitation.org} would demote its sole owner`,
                    `Make someone else an owner first (notre members update ${invitation.org} <participant> --role owner).`,
                  )
                const first = memberships[0]
                if (first === undefined) return yield* unusable

                return first
              }),
            ),
        }),
        contribute(membersAdmit).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                if (!installationOwners.has(who.subject.id))
                  return yield* failure(
                    'forbidden',
                    `${who.subject.id} may not admit a member to this installation`,
                    'Only the web join route admits a person, as the installation owner.',
                  )
                const invitation = yield* store.invitation({ id: input.invitation })
                const unusable = failure(
                  'expired',
                  'this invitation is unknown, used, revoked or expired',
                  'Ask the person who invited you for a new invitation (notre members invite <org>).',
                )
                if (invitation === undefined) return yield* unusable
                // A retried join poll admits once: the person already holds what this invitation gives.
                const held = (yield* fresh).memberships.filter(row => row.participant === input.participant && row.invitation === invitation.id)
                if (held.length > 0) return held
                const at = yield* now
                const memberships = membershipsOfInvitation({
                  invitation,
                  participant: input.participant,
                  name: input.name ?? null,
                  source: 'local',
                  at,
                })
                const outcome = yield* store.acceptInvitation({ id: invitation.id, by: input.participant, at, memberships })
                if (outcome === 'unusable') return yield* unusable
                if (outcome === 'last-owner')
                  return yield* failure(
                    'last-owner',
                    `admitting ${input.participant} would demote the sole owner of ${invitation.org}`,
                    `Make someone else an owner first (notre members update ${invitation.org} <participant> --role owner).`,
                  )

                return memberships
              }),
            ),
        }),
        contribute(membersJoins).impl({
          name: 'sqlite',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const who = yield* caller
              if (!installationOwners.has(who.subject.id))
                return yield* failure(
                  'forbidden',
                  `${who.subject.id} may not see who waits to join`,
                  'Ask the installation owner to run `notre members joins`.',
                )
              const kernel = yield* Kernel
              if (Option.isNone(yield* Effect.option(kernel.operation('web.memberRequests')))) return []
              const answer = yield* kernel
                .invokeEncoded('web.memberRequests', {})
                .pipe(Effect.mapError(() => failure('storage', 'the waiting browsers could not be read', 'Retry `notre members joins`.')))
              const decoded = decodeRequests(answer)

              return Option.isSome(decoded) ? decoded.value.requests.map(joinOf) : []
            }),
        }),
        contribute(membersCode).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const { invitation, kernel } = yield* openInvitationForWeb({ id: input.id, action: 'show a code that joins this installation', command: 'code' })
              const decoded = decodeCode(yield* webHalf(kernel, 'web.memberCode', { invitation: invitation.id }))
              if (Option.isNone(decoded)) return yield* failure('storage', 'the web sign-in plugin answered something else', 'Try again in a moment.')

              return { invitation: invitation.id, ...decoded.value }
            }).pipe(Effect.withSpan('members code', { attributes: { invitation: input.id } })),
        }),
        contribute(membersPassphrase).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const { invitation, kernel } = yield* openInvitationForWeb({
                id: input.id,
                action: 'make a passphrase that joins this installation',
                command: 'passphrase',
              })
              const at = yield* now
              const decoded = decodePassphrase(
                yield* webHalf(kernel, 'web.memberPassphrase', {
                  invitation: invitation.id,
                  // It lives as long as the invitation, within the web plugin's one hour to thirty days.
                  ttlSeconds: Math.max(3600, Math.min(2_592_000, Math.floor((invitation.expiresAt - at) / 1000))),
                  ...(input.format === undefined ? {} : { format: input.format }),
                }),
              )
              if (Option.isNone(decoded)) return yield* failure('storage', 'the web sign-in plugin answered something else', 'Try again in a moment.')

              return { invitation: invitation.id, ...decoded.value }
            }).pipe(Effect.withSpan('members passphrase', { attributes: { invitation: input.id } })),
        }),
        contribute(membersLend).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const who = yield* caller
              yield* requireHuman({
                participant: who.participant,
                action: 'lend accounts',
                hint: `Ask the installation owner to run \`notre members lend ${input.participant}\` themselves.`,
              })
              if (!installationOwners.has(who.subject.id))
                return yield* failure(
                  'forbidden',
                  `${who.subject.id} may not lend accounts`,
                  'Only the installation owner lends the accounts of this installation.',
                )
              yield* store.lend({ participant: input.participant, accounts: input.accounts, by: who.subject.id, at: yield* now })

              return yield* store.lent({ participant: input.participant })
            }).pipe(Effect.withSpan('members lend', { attributes: { accounts: input.accounts.length } })),
        }),
        contribute(membersLent).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const who = yield* caller
              if (!installationOwners.has(who.subject.id))
                return yield* failure('forbidden', `${who.subject.id} may not read the lent accounts`, 'Ask the installation owner: `notre members lent`.')

              return yield* store.lent(input.participant === undefined ? {} : { participant: input.participant })
            }),
        }),
        // IF13: a friend's runs use only the accounts the installation owner lent to that friend, and nothing before the
        // owner picks. Subscriptions stay refused by ai-accounts' own owner-subscription guard whatever was lent. The lent
        // set is an allow-list checked where the account is finally chosen: ai-accounts' selection (first pick, fallback to
        // the next account, a thread's sticky retry), `models.account` (a pinned account, a route's account, the settings
        // keys when no account plugin answers) and `models.payers` (what a friend sees of the owner's accounts).
        whenLoaded(
          contribute(accountsSelect).around({
            name: 'lent-accounts',
            wrap: next => input =>
              Effect.gen(function* () {
                const scope = yield* lentScope
                if (scope === undefined) return yield* next(input)
                const refused = (hint: string) => new NoAccountAvailable({ kind: input.kind, skipped: [], hint })
                if (scope.lent.size === 0) return yield* refused(nothingLent(scope))
                const all = yield* (yield* Kernel).invoke(accountsList, { kind: input.kind })
                const others = all.map(view => view.account.id).filter(id => !scope.lent.has(id))
                const chosen = yield* next({ ...input, exclude: [...(input.exclude ?? []), ...others] })
                if (!scope.lent.has(chosen.account.id)) return yield* refused(notLent(scope.person, chosen.account.id))

                return { ...chosen, alternatives: chosen.alternatives.filter(id => scope.lent.has(id)) }
              }).pipe(
                Effect.catchTag('MembersFailure', error => Effect.fail(new NoAccountAvailable({ kind: input.kind, skipped: [], hint: unreadLoans(error) }))),
              ),
          }),
        ),
        whenLoaded(
          contribute(modelsAccount).around({
            name: 'lent-accounts',
            wrap: next => input =>
              Effect.gen(function* () {
                const scope = yield* lentScope
                if (scope === undefined) return yield* next(input)
                const refused = (hint: string) =>
                  new ModelError({ model: input.model, provider: input.provider, reason: 'missing-account', message: hint, hint })
                if (scope.lent.size === 0) return yield* refused(nothingLent(scope))
                if (input.account !== undefined && !scope.lent.has(input.account)) return yield* refused(notLent(scope.person, input.account))
                const chosen = yield* next(input)
                if (chosen !== null && !scope.lent.has(chosen.id)) return yield* refused(notLent(scope.person, chosen.id))

                return chosen
              }).pipe(
                Effect.catchTag('MembersFailure', error => {
                  const hint = unreadLoans(error)
                  return Effect.fail(new ModelError({ model: input.model, provider: input.provider, reason: 'missing-account', message: hint, hint }))
                }),
              ),
          }),
        ),
        whenLoaded(
          contribute(modelsPayers).around({
            name: 'lent-accounts',
            wrap: next => input =>
              Effect.gen(function* () {
                const scope = yield* lentScope.pipe(Effect.orElseSucceed(() => ({ person: '', lent: new Set<string>(), gone: false })))
                const payers = yield* next(input)

                return scope === undefined ? payers : payers.filter(payer => scope.lent.has(payer.id))
              }),
          }),
        ),
        contribute(membersJoinDecide).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const who = yield* caller
              if (!installationOwners.has(who.subject.id))
                return yield* failure('forbidden', `${who.subject.id} may not let someone join this installation`, 'Ask the installation owner to decide it.')
              const kernel = yield* Kernel
              const none = failure(
                'not-found',
                `no browser is waiting to join with ${input.code}`,
                'List who waits with `notre members joins`; a request expires after ten minutes.',
              )
              if (Option.isNone(yield* Effect.option(kernel.operation('web.memberDecide')))) return yield* none
              const answer = yield* kernel.invokeEncoded('web.memberDecide', { id: input.code, decision: input.decision }).pipe(Effect.mapError(() => none))
              const decoded = decodeDecided(answer)
              if (Option.isNone(decoded)) return yield* none

              return { join: joinOf(decoded.value.request), decision: input.decision }
            }),
        }),
        contribute(membersMe).impl({
          name: 'sqlite',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const who = yield* caller
              const snapshot = yield* access.current

              return {
                participant: who.participant.id,
                subject: who.subject.id,
                installationOwner: installationOwners.has(who.subject.id),
                enforced: Policy.enforced(snapshot),
                memberships: snapshot.memberships.filter(row => row.participant === who.subject.id),
              }
            }),
        }),
        contribute(membersCandidates).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const who = yield* caller
              const snapshot = yield* access.current
              const orgs = input.org === undefined ? snapshot.orgs.map(org => org.id) : [(yield* orgOf(snapshot, input.org)).id]
              if (!installationOwners.has(who.subject.id) && !orgs.some(org => isAdmin(snapshot, org, who.subject.id)))
                return yield* failure('forbidden', `${who.subject.id} is not an owner or admin`, 'Ask an owner or admin to list the candidates.')
              const candidates = yield* knownCandidates

              return candidates.map(candidate => ({
                ...candidate,
                member: snapshot.memberships.some(row => row.participant === candidate.participant && orgs.includes(row.org)),
              }))
            }),
        }),

        contribute(threadsAccess).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const who = yield* caller
              return yield* threadAccess({ thread: input.thread, snapshot: yield* access.current, subject: who.subject.id })
            }),
        }),
        contribute(threadsRuleShared).impl({
          name: 'sqlite',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const snapshot = yield* access.current
              if (!Policy.enforced(snapshot)) return []
              const who = yield* caller
              const ruled = [...snapshot.threads].filter(([, setting]) => setting.grants.some(grant => grant.via === 'project-rule'))
              const rows = yield* Effect.forEach(ruled, ([id]) =>
                Effect.map(access.factsOf(id), facts => {
                  if (facts === undefined) return []
                  const decide = { snapshot, subject: who.subject.id, installationOwners, thread: facts, defaultVisibility, friendAgents }
                  if (!Policy.threadRights(decide).includes('read')) return []
                  const { grants, visibility } = Policy.settingOf({ snapshot, thread: facts, defaultVisibility })
                  const teams = RuleShare.teams(accessEntries({ snapshot, facts, grants, visibility, ownerRights: [] }))
                  return teams.length === 0 ? [] : [{ thread: facts.id, teams }]
                }),
              )

              return rows.flat()
            }),
        }),
        contribute(threadsShare).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                const facts = yield* access.factsOf(input.thread)
                if (facts === undefined) return yield* failure('not-found', `no thread ${input.thread}`, 'List threads with `notre threads list`.')
                const at = yield* now
                if (input.until !== undefined && input.with === undefined)
                  return yield* failure(
                    'invalid',
                    `a deadline belongs to a share with someone, and ${facts.id} names none`,
                    `Name the participant whose rights end: \`notre threads share ${facts.id} --with <participant> --until <ms>\`.`,
                  )
                if (input.until !== undefined) {
                  const problem = ShareUntil.problem({ until: input.until, now: at })
                  if (problem !== undefined)
                    return yield* failure(
                      'invalid',
                      problem,
                      `Pass the deadline as ms since the epoch, later than now and within seven days: \`notre threads share ${facts.id} --with <participant> --until ${at + 60 * 60_000}\`.`,
                    )
                }
                if (input.with === undefined) yield* store.setVisibility({ thread: facts.id, visibility: 'shared', by: who.subject.id, at })
                else if (input.with.includes('*') && !Policy.isGuestGrantPattern(input.with))
                  return yield* failure(
                    'invalid',
                    `${input.with} is not a participant that can be granted rights on ${facts.id}`,
                    "only an invitation's guest pattern may end in * (`guest:<inviteId>:*`); grant one participant's exact id otherwise",
                  )
                else {
                  // A team (`org:<id>`): one the sharer belongs to, and never more than reading and commenting (D73).
                  const team = Policy.orgOfGrant(input.with)
                  if (team !== undefined) {
                    const snapshot = yield* fresh
                    yield* orgOf(snapshot, team)
                    yield* requireMember(snapshot, team, who.subject.id)
                  }
                  const asked = input.rights ?? (team === undefined ? ['read', 'queue'] : teamRights)
                  const capped = team === undefined ? asked : asked.filter(right => teamRights.includes(right))
                  if (capped.length === 0)
                    return yield* failure(
                      'invalid',
                      `a team gets at most ${teamRights.join(' and ')} on a thread`,
                      `Share with the team as viewer or commenter: \`notre threads share ${facts.id} --with ${input.with} --rights read,comment\`.`,
                    )
                  yield* putShare({
                    thread: input.thread,
                    facts,
                    participant: input.with,
                    granted: capped,
                    until: input.until,
                    by: who.subject.id,
                    at,
                  })
                }
                return yield* threadAccess({ thread: facts.id, snapshot: yield* fresh, subject: who.subject.id })
              }),
            ),
        }),
        contribute(threadsUnshare).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                const facts = yield* access.factsOf(input.thread)
                if (facts === undefined) return yield* failure('not-found', `no thread ${input.thread}`, 'List threads with `notre threads list`.')
                const at = yield* now
                if (input.with === undefined) {
                  yield* store.setVisibility({ thread: facts.id, visibility: 'private', by: who.subject.id, at })
                  // Private revokes every capability this installation signed for the thread, not only one grantee's.
                  yield* unsignShare({ thread: input.thread })
                  yield* shares.forget({ thread: facts.id, at })
                } else {
                  yield* store.removeGrant({ thread: facts.id, participant: input.with })
                  yield* unsignShare({ thread: input.thread, participant: input.with })
                  yield* shares.forget({ thread: facts.id, participant: input.with, at })
                }
                return yield* threadAccess({ thread: facts.id, snapshot: yield* fresh, subject: who.subject.id })
              }),
            ),
        }),
        contribute(threadsApprovalsSet).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                // Who must approve is a person's decision, or their own agent's in full access, which tells them (D48).
                const step: PersonGateStep = {
                  operation: threadsApprovalsSet.id,
                  step: `choose who approves agent changes on ${input.thread} in Share, or run \`notre threads approvals set ${input.thread} --policy ${input.policy}\``,
                  undo: 'choose the earlier answer again in Share',
                }
                if (!(yield* PersonGate.allows(step)))
                  return yield* failure('forbidden', yield* PersonGate.refusal(step), 'Ask a person to choose it in Share.')
                const facts = yield* access.factsOf(input.thread)
                if (facts === undefined) return yield* failure('not-found', `no thread ${input.thread}`, 'List threads with `notre threads list`.')
                yield* store.setApprovals({ thread: facts.id, policy: input.policy, by: who.subject.id, at: yield* now })
                yield* PersonGate.tell(step)
                return yield* threadAccess({ thread: facts.id, snapshot: yield* fresh, subject: who.subject.id })
              }),
            ),
        }),
        contribute(threadsRequest).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                const facts = yield* access.factsOf(input.thread)
                if (facts === undefined) return yield* failure('not-found', `no thread ${input.thread}`, 'List threads with `notre threads list`.')
                const rights = rightsOn({ snapshot: yield* access.current, subject: who.subject.id, facts })
                const kind = input.kind ?? 'steer'
                if (kind === 'steer' && rights.includes('steer'))
                  return yield* failure(
                    'invalid',
                    `${who.subject.id} already steers ${facts.id}`,
                    'Ask only for what you cannot do: you already run and steer agents there, so there is nothing to ask a manager for.',
                  )
                if (kind === 'write' && rights.includes('edit'))
                  return yield* failure(
                    'invalid',
                    `${who.subject.id} already edits ${facts.id}`,
                    'You may already change its shared panels, so there is nothing to ask for. To steer its agents, ask with `notre threads request <thread> --kind steer`.',
                  )
                // One ask to edit per person per thread, with a wait after a refusal and daily and per-thread caps.
                if (kind === 'write') {
                  const everyRequest = yield* shares.requests.list(undefined)
                  const rule = editAskRule({
                    person: who.subject.id,
                    onThread: everyRequest.filter(row => row.thread === facts.id),
                    byPerson: everyRequest.filter(row => row.createdBy === who.subject.id),
                    now: yield* now,
                  })
                  if (rule._tag === 'Waiting') return rule.request
                  if (rule._tag === 'Refused') return yield* failure('conflict', rule.message, rule.hint)
                }
                const request = yield* shares.requests.create({
                  thread: facts.id,
                  kind,
                  minutes: ShareUntil.minutes(input.minutes ?? (kind === 'write' ? requestMinutes.write : undefined)),
                  note: input.note,
                  by: who.subject.id,
                  at: yield* now,
                })
                if (kind === 'write') yield* notifyEditRequest(request, facts)

                return request
              }),
            ),
        }),
        contribute(threadsRequests).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const who = yield* caller
              const rows = yield* shares.requests.list(input.thread)
              const snapshot = yield* access.current
              /** The threads the caller decides on: a request on any other thread is not its business. */
              const decided = yield* Effect.forEach(new Set(rows.map(row => row.thread)), thread =>
                Effect.map(access.factsOf(thread), facts => ({
                  thread,
                  decides: facts !== undefined && decidesShares({ snapshot, subject: who.subject.id, facts }),
                })),
              )

              const managed = new Set(decided.filter(entry => entry.decides).map(entry => entry.thread))
              return { requests: rows.filter(row => row.createdBy === who.subject.id || managed.has(row.thread)) }
            }),
        }),
        contribute(threadsDecide).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            write(
              Effect.gen(function* () {
                const who = yield* caller
                const request = yield* shares.requests.get(input.request)
                if (request === undefined)
                  return yield* failure(
                    'not-found',
                    `no request ${input.request}`,
                    'List the requests waiting here with `notre threads requests`, or ask again with `notre threads request <thread>`.',
                  )
                if (request.status !== 'pending')
                  return yield* failure(
                    'conflict',
                    `request ${request.id} was already ${request.status}`,
                    `A request is decided once; ask again with \`notre threads request <thread> --kind ${request.kind}\` if the rights are still needed.`,
                  )
                if (request.kind === 'write' && !waitsForAnswer(request, yield* now))
                  return yield* failure(
                    'expired',
                    `request ${request.id} closed unanswered after a week`,
                    'Nobody answered this ask to edit within a week, so it closed. The person can ask again with `notre threads request <thread> --kind write`.',
                  )
                const facts = yield* access.factsOf(request.thread)
                if (facts === undefined)
                  return yield* failure('not-found', `no thread ${request.thread}`, 'List threads with `notre threads list`; the thread may be gone.')
                if (!decidesShares({ snapshot: yield* access.current, subject: who.subject.id, facts }))
                  return yield* failure(
                    'forbidden',
                    `${who.subject.id} does not decide who shares ${facts.id}`,
                    'Its creator, an owner or an admin decides, or a participant it was shared with `manage`: ask one of them.',
                  )
                const at = yield* now
                if (!input.allow) {
                  const denied = yield* shares.requests.decide({ id: request.id, by: who.subject.id, at, until: undefined })
                  if (denied === undefined)
                    return yield* failure('conflict', `request ${request.id} was decided meanwhile`, 'Read it again with `notre threads requests`.')
                  yield* closeEditRequest(request, at)
                  return denied
                }
                // The allowed request is the loan: its rights stand beside the person's own share until its own time.
                const until = ShareUntil.deadline({ now: at, minutes: ShareUntil.minutes(input.minutes ?? request.minutes) })
                const allowed = yield* shares.requests.decide({ id: request.id, by: who.subject.id, at, until })
                if (allowed === undefined)
                  return yield* failure('conflict', `request ${request.id} was decided meanwhile`, 'Read it again with `notre threads requests`.')
                yield* startSweep
                yield* signShare({
                  thread: request.thread,
                  participant: request.createdBy,
                  granted: ShareUntil.rights[request.kind],
                  until,
                  at,
                  beside: true,
                })
                yield* closeEditRequest(request, at)

                return allowed
              }),
            ),
        }),
        // A turn acts for the person it runs for, so only someone who may do as much writes into it.
        whenLoaded(
          contribute(agentTurnAdmits).around({
            name: 'membership',
            wrap: next => input =>
              Effect.gen(function* () {
                const writer = personOf(input.writer)
                // An automation or an agent that acts for nobody writes as it always did.
                if (writer === undefined) return yield* next(input)
                const reader = personOf(input.user)
                if (writer.id === reader?.id && writer.outside === reader.outside) return yield* next(input)
                const thread = yield* access.factsOf(input.threadId)
                const joins =
                  thread !== undefined &&
                  Policy.joinsTurnOf({
                    snapshot: yield* access.current,
                    writer,
                    reader,
                    installationOwners,
                    thread,
                    defaultVisibility,
                    defaultApprovals,
                    friendAgents,
                  })

                return joins ? yield* next(input) : { joins: false }
              }).pipe(
                Effect.catchTag('MembersFailure', error =>
                  Effect.as(
                    Effect.logWarning(`the rights on thread ${input.threadId} could not be read, so the message waits for its own turn: ${error.message}`),
                    {
                      joins: false,
                    },
                  ),
                ),
              ),
          }),
        ),
        // The audiences membership decides; Team passes on to the plugin that holds a team roster.
        whenLoaded(
          contribute(notificationsAudience).around({
            name: 'membership',
            wrap: next => request =>
              request.audience._tag === 'Team'
                ? next(request)
                : Effect.gen(function* () {
                    const who = yield* caller
                    const installation = who.participant.installation ?? null
                    if ((yield* CallerGrant) !== undefined)
                      return yield* Effect.fail(
                        audienceUnsupported(
                          request.audience._tag,
                          'a transport caller cannot resolve who a notification reaches',
                          'The adapter that publishes the event resolves its audience in-process; a paired device or an MCP session asks for its own inbox, never for other people.',
                        ),
                      )
                    const snapshot = yield* access.current.pipe(
                      Effect.catchTag('MembersFailure', error =>
                        Effect.fail(audienceUnsupported(request.audience._tag, `membership could not read the audience: ${error.message}`, error.hint)),
                      ),
                    )
                    /** The recipients of one resolved audience, refused rather than emptied or truncated. */
                    const answered = (ids: ReadonlyArray<string>, at: string | null = installation) => {
                      const recipients = MembershipAudience.recipients({ ids, installation: at })
                      if (recipients.length === 0)
                        return Effect.fail(
                          audienceUnsupported(
                            request.audience._tag,
                            `${request.audience._tag} resolves to nobody membership knows here`,
                            'Name an explicit participant, or ask an owner or admin to add the people who should hear about it (notre members add <org> <participant>).',
                          ),
                        )
                      if (MembershipAudience.overflow(recipients))
                        return Effect.fail(
                          audienceUnsupported(
                            request.audience._tag,
                            `${request.audience._tag} resolves to ${recipients.length} recipients, over the ${audienceLimit} one event may reach`,
                            'Narrow the audience to one participant or one thread; a fan-out this wide is refused, never silently cut.',
                          ),
                        )
                      return Effect.succeed(recipients)
                    }
                    return yield* Match.valueTags(request.audience, {
                      Participant: audience => answered([audience.participant]),
                      // The person the call is for, where they are: a plugin's service publishing on behalf of
                      // someone another installation vouches for (M73) names them there, not a namesake here.
                      Caller: () => {
                        const subject = Policy.subjectOf(who.participant)
                        return answered([subject.id], subject.installation ?? installation)
                      },
                      Owner: () => answered(MembershipAudience.owners({ snapshot, installationOwners })),
                      Thread: ({ thread: threadId, except }) =>
                        Effect.gen(function* () {
                          const facts = yield* access
                            .factsOf(threadId)
                            .pipe(
                              Effect.catchTag('MembersFailure', error =>
                                Effect.fail(audienceUnsupported('Thread', `membership could not read thread ${threadId}: ${error.message}`, error.hint)),
                              ),
                            )
                          if (facts === undefined)
                            return yield* Effect.fail(
                              audienceUnsupported(
                                'Thread',
                                `no thread ${threadId} here, so its readers cannot be resolved`,
                                'List threads with `notre threads list`; a thread id from another installation reaches its own readers there.',
                              ),
                            )
                          return yield* answered(
                            MembershipAudience.thread({
                              snapshot,
                              installationOwners,
                              defaultVisibility,
                              friendAgents,
                              thread: facts,
                              except,
                            }),
                          )
                        }),
                      Deciders: ({ thread: threadId, starter }) =>
                        Effect.gen(function* () {
                          const facts = yield* access
                            .factsOf(threadId)
                            .pipe(
                              Effect.catchTag('MembersFailure', error =>
                                Effect.fail(audienceUnsupported('Deciders', `membership could not read thread ${threadId}: ${error.message}`, error.hint)),
                              ),
                            )
                          if (facts === undefined)
                            return yield* Effect.fail(
                              audienceUnsupported(
                                'Deciders',
                                `no thread ${threadId} here, so who may approve in it cannot be resolved`,
                                'List threads with `notre threads list`; a thread id from another installation asks its own deciders there.',
                              ),
                            )
                          return yield* answered(
                            MembershipAudience.deciders({ snapshot, installationOwners, defaultVisibility, friendAgents, thread: facts, starter }),
                          )
                        }),
                      Team: () =>
                        Effect.fail(
                          audienceUnsupported(
                            'Team',
                            'membership does not decide a team audience: the team plugin owns the signed roster',
                            'Compose the team notification audience resolver into the routing plugin; an audience is never broadcast to a guess.',
                          ),
                        ),
                    })
                  }),
          }),
        ),

        ...projectRulesContributions({
          store,
          access,
          installationOwners,
          write,
          now,
          fresh,
          orgOf,
          requireAdmin,
          isMember,
          requireHuman,
          decidesShares,
          threadAccess,
          endAsksOn,
        }),
        whenLoaded(exposures),
        // Asking to join any organization, teams included: its own tables, and one writer shared with every membership change.
        ...(yield* requestsContributions({ sql, store, installationOwners, write, requireHuman })),
        whenLoaded(requestsExposures),
      ]
    }),
  })

/** Membership with the defaults: the `local` participant owns the installation, threads are shared by default. */
export const membersPlugin = makeMembersPlugin()
