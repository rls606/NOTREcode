import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { ApprovalPolicy, MembersFailure, Millis, OrgId, Right, thread, ThreadAccess, threadsAccess, threadsRuleShared } from './thread-access.ts'

/** The part the page starts with (`thread-access.ts`), under the contract's one name. */
export {
  AccessEntry,
  ApprovalPolicy,
  defaultApprovalPolicy,
  MembersFailure,
  Right,
  rights,
  ThreadAccess,
  ThreadGrant,
  threadsAccess,
  threadsRuleShared,
  Visibility,
} from './thread-access.ts'

/**
 * Organizations, projects, members, roles, invitations and per-thread sharing. Schema only: other plugins and clients
 * import this entry without loading the store or the guards.
 */

export const builtinRoles = ['owner', 'admin', 'member', 'friend', 'commenter', 'viewer'] as const
export type BuiltinRole = (typeof builtinRoles)[number]

export const RoleName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/))
/** An operation id or a `prefix.*` / `*` pattern. */
export const OperationPattern = Schema.String.check(Schema.isPattern(/^(\*|[a-z][A-Za-z0-9-]*(\.[a-z][A-Za-z0-9-]*)*(\.\*)?)$/))

/** Where a member's identity comes from; the id is always the participant id the kernel sees for that caller. */
export const MemberSource = Schema.Literals(['local', 'token', 'device', 'peer', 'agent'])
export type MemberSource = typeof MemberSource.Type

export const Org = Schema.Struct({
  id: OrgId,
  name: Schema.String,
  /** Threads whose project no organization claims belong to the default organization (the oldest). */
  isDefault: Schema.Boolean,
  createdBy: Schema.String,
  createdAt: Millis,
  /**
   * The team this organization mirrors (M39, D104), absent on an organization people made. Its members follow the team's
   * signed roster, so they are changed with `notre team …`, never here, and it never turns membership on: joining a team
   * must not start refusing this installation's own threads to anyone.
   */
  team: Schema.optionalKey(Schema.String),
})
export type Org = typeof Org.Type

export const Membership = Schema.Struct({
  org: OrgId,
  participant: Schema.String,
  name: Schema.NullOr(Schema.String),
  source: MemberSource,
  role: RoleName,
  /** `null`: the whole organization; a project id: this role applies in that project and overrides the organization role there. */
  project: Schema.NullOr(Schema.String),
  /** Who this member reports to in the organization (organization-wide rows only); `null`: nobody. */
  reportsTo: Schema.NullOr(Schema.String),
  addedBy: Schema.String,
  addedAt: Millis,
  /** When this membership stops counting (ms epoch); absent: never. */
  expiresAt: Schema.optionalKey(Millis),
  /** The invitation that made this row; absent for a membership added directly. */
  invitation: Schema.optionalKey(Schema.String),
})
export type Membership = typeof Membership.Type

export const Role = Schema.Struct({
  name: RoleName,
  builtin: Schema.Boolean,
  /** Operation ids or `prefix.*` patterns a member with this role may call on shared threads of the organization. */
  operations: Schema.Array(OperationPattern),
})
export type Role = typeof Role.Type

export const OrgProject = Schema.Struct({ org: OrgId, project: Schema.String })
export type OrgProject = typeof OrgProject.Type

export const Invitation = Schema.Struct({
  id: Schema.String,
  org: OrgId,
  role: RoleName,
  /** The project ids the invitation's role applies in; empty: the whole organization. */
  projects: Schema.Array(Schema.String),
  /** How many acceptances the invitation allows. */
  maxUses: Schema.Int,
  /** How many acceptances it made so far. */
  uses: Schema.Int,
  /** Lifetime of the membership each acceptance creates (ms); null: never expires. */
  accessTtlMs: Schema.NullOr(Schema.Int),
  createdBy: Schema.String,
  createdAt: Millis,
  expiresAt: Millis,
  /** Who accepted it last; null until the first acceptance. */
  acceptedBy: Schema.NullOr(Schema.String),
  acceptedAt: Schema.NullOr(Millis),
  revokedAt: Schema.NullOr(Millis),
})
export type Invitation = typeof Invitation.Type

/**
 * How a person gets into an organization: with an invitation code an admin mints (`invite`), by a request an admin
 * answers (`request`, the default), or freely (`open`, admitted by the policy with nobody deciding).
 */
export const JoinPolicy = Schema.Literals(['invite', 'request', 'open'])
export type JoinPolicy = typeof JoinPolicy.Type

/** Who hires agents into an organization: `open` (any owner or admin, at once, the default) or `approval` (an admin's hire waits for an owner). */
export const HiringPolicy = Schema.Literals(['open', 'approval'])
export type HiringPolicy = typeof HiringPolicy.Type

/** Where a request to join an organization stands. `open` joins land `allowed` with no person deciding them. */
const RequestState = Schema.Literals(['pending', 'allowed', 'refused', 'withdrawn'])
type RequestState = typeof RequestState.Type

/**
 * One request about an organization, filed by the participant it names. Asking twice answers the same pending
 * request, so an admin never sees the same person twice.
 */
export const MembershipRequest = Schema.Struct({
  id: Schema.String,
  org: OrgId,
  /** The participant that asked, as its signed call named it: a local person, a paired device or a peer's did. */
  participant: Schema.String,
  /** The installation the ask came from, when it reached this one as a peer; `null` for a local caller. */
  installation: Schema.NullOr(Schema.String),
  /** `join`: the participant asked to become a member; `hire`: an owner or admin asked to add an agent. */
  kind: Schema.Literals(['join', 'hire']),
  note: Schema.NullOr(Schema.String),
  /** `hire`: the role the agent gets once approved; `null` for a join. */
  role: Schema.NullOr(RoleName),
  /** `hire`: the owner or admin who asked; `null` for a join. */
  requestedBy: Schema.NullOr(Schema.String),
  state: RequestState,
  createdAt: Millis,
  /** Who decided it: an owner or admin of the organization, `policy` for an `open` join, `null` while pending. */
  decidedBy: Schema.NullOr(Schema.String),
  decidedAt: Schema.NullOr(Millis),
})
export type MembershipRequest = typeof MembershipRequest.Type

/** The most a project rule shares: reading, or reading and commenting. Never queue, steer, approve or manage. */
export const RuleRole = Schema.Literals(['viewer', 'commenter'])
export type RuleRole = typeof RuleRole.Type

/** The rights each rule role grants on a new thread. */
export const ruleRights = { viewer: ['read'], commenter: ['read', 'comment'] } as const satisfies Record<RuleRole, ReadonlyArray<Right>>

/**
 * A project rule (multiplayer D70): every thread created in `project` from now on is shared once with the members of
 * `org` at `role`. Never retroactive: threads that exist when the rule is set keep their access.
 */
export const ProjectRule = Schema.Struct({
  org: OrgId,
  project: Schema.String,
  role: RuleRole,
  setBy: Schema.String,
  setAt: Millis,
})
export type ProjectRule = typeof ProjectRule.Type

const org = OrgId.annotate({ description: 'The organization id (see orgs.list).' })

export const orgsCreate = defineOperation({
  id: 'orgs.create',
  kind: 'mutation',
  asksAs: 'creates an organization',
  exposure: ['admin'],
  description:
    'Creates an organization and makes the caller its owner. The first one turns membership on: from then on threads, messages, agents and runs are refused to non-members. Only an installation owner or an owner of an existing organization may create one. Runs only when the person asked.',
  input: Schema.Struct({ id: OrgId, name: Schema.optionalKey(Schema.String) }),
  output: Org,
  error: MembersFailure,
})

export const orgsList = defineOperation({
  id: 'orgs.list',
  kind: 'query',
  exposure: ['default'],
  description: 'Organizations the caller belongs to (all of them for an installation owner), with whether membership is enforced.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    enforced: Schema.Boolean,
    orgs: Schema.Array(Schema.Struct({ ...Org.fields, members: Schema.optionalKey(Schema.Int.annotate({ description: 'How many members it has.' })) })),
  }),
  error: MembersFailure,
})

export const orgsGet = defineOperation({
  id: 'orgs.get',
  kind: 'query',
  exposure: ['default'],
  description: "One organization: its members, projects and roles. Only the organization's members see it.",
  input: Schema.Struct({ org }),
  output: Schema.Struct({ org: Org, members: Schema.Array(Membership), projects: Schema.Array(Schema.String), roles: Schema.Array(Role) }),
  error: MembersFailure,
})

export const orgsRemove = defineOperation({
  id: 'orgs.remove',
  kind: 'mutation',
  asksAs: 'removes an organization',
  exposure: ['admin'],
  description:
    'Removes an organization with its memberships, roles, projects and invitations. Owners only. Removing the last one turns membership off. Runs only when the person asked; needs `confirm: true`.',
  input: Schema.Struct({ org, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ org: OrgId, removed: Schema.Boolean, enforced: Schema.Boolean }),
  error: MembersFailure,
})

export const orgsProjectsAdd = defineOperation({
  id: 'orgs.projects.add',
  kind: 'mutation',
  asksAs: 'puts a project under an organization',
  exposure: ['default'],
  description:
    "Puts a project (the `project` of its threads) under an organization: its threads follow that organization's members and roles. A project belongs to one organization. Owners and admins only. Runs only when the person asked.",
  input: Schema.Struct({ org, project: Schema.NonEmptyString }),
  output: OrgProject,
  error: MembersFailure,
})

export const orgsProjectsRemove = defineOperation({
  id: 'orgs.projects.remove',
  kind: 'mutation',
  asksAs: 'takes a project out of an organization',
  exposure: ['default'],
  description:
    'Takes a project out of an organization; its threads fall back to the default organization. Reversible with orgs.projects.add. Owners and admins only. Runs only when the person asked.',
  input: Schema.Struct({ org, project: Schema.NonEmptyString, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ org: OrgId, project: Schema.String, removed: Schema.Boolean }),
  error: MembersFailure,
})

export const orgsRolesList = defineOperation({
  id: 'orgs.roles.list',
  kind: 'query',
  exposure: ['default'],
  description: 'The roles of an organization: owner, admin, member, friend, commenter, viewer and its custom roles, each with the operations it allows.',
  input: Schema.Struct({ org }),
  output: Schema.Array(Role),
  error: MembersFailure,
})

export const orgsRolesSet = defineOperation({
  id: 'orgs.roles.set',
  kind: 'mutation',
  asksAs: 'changes what a role allows',
  exposure: ['default'],
  description:
    'Defines or replaces a custom role as a set of operation patterns (`messages.list`, `runs.*`, `*`). The built-in roles cannot be changed. Owners and admins only. Runs only when the person asked.',
  input: Schema.Struct({ org, name: RoleName, operations: Schema.Array(OperationPattern).check(Schema.isMinLength(1)) }),
  output: Role,
  error: MembersFailure,
})

export const orgsRolesRemove = defineOperation({
  id: 'orgs.roles.remove',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Removes a custom role no member holds and no open invitation grants (the refusal names the invitation to revoke). Reversible with orgs.roles.set. Owners and admins only. Runs only when the person asked.',
  input: Schema.Struct({ org, name: RoleName, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ org: OrgId, name: Schema.String, removed: Schema.Boolean }),
  error: MembersFailure,
})

export const membersList = defineOperation({
  id: 'members.list',
  kind: 'query',
  exposure: ['default'],
  description: 'Members of an organization (and their project roles), visible to its members.',
  input: Schema.Struct({ org, project: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(Membership),
  error: MembersFailure,
})

const participant = Schema.NonEmptyString.annotate({
  description: 'The participant id the member calls as: the configured participant, a server token participant, a paired device did or a peer did.',
})

export const membersAdd = defineOperation({
  id: 'members.add',
  kind: 'mutation',
  asksAs: 'adds a member',
  exposure: ['default'],
  description:
    'Adds a participant (local person, server token, paired device, peer, agent) to an organization with a role, for the whole organization or one project. Owners and admins only; only an owner grants `owner`. Runs only when the person asked.',
  input: Schema.Struct({
    org,
    participant,
    role: RoleName,
    project: Schema.optionalKey(Schema.String),
    name: Schema.optionalKey(Schema.String),
    source: Schema.optionalKey(MemberSource),
  }),
  output: Membership,
  error: MembersFailure,
})

export const membersUpdate = defineOperation({
  id: 'members.update',
  kind: 'mutation',
  asksAs: 'changes the role of a member',
  exposure: ['default'],
  description:
    "Changes a member's role. `reportsTo` sets who the member reports to (an organization-wide member of the same organization; a line that would close a cycle is refused). The last owner cannot be demoted; only an owner grants or takes `owner`. Live subscriptions the new role no longer allows end at once. Owners and admins only. Runs only when the person asked.",
  input: Schema.Struct({
    org,
    participant,
    role: RoleName,
    project: Schema.optionalKey(Schema.String),
    reportsTo: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)).annotate({
      description: 'Who the member reports to: another organization-wide member of the same organization. `null` clears the line; absent keeps it.',
    }),
  }),
  output: Membership,
  error: MembersFailure,
})

export const membersRemove = defineOperation({
  id: 'members.remove',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Removes a member from an organization (or from one project). Their live subscriptions to the organization's threads end at once; once they belong to no organization or project, their browser sessions end and their passkeys stop signing in (never the installation owner's). The sole owner cannot be removed. Owners and admins, or the member themself. Runs only when the person asked; needs `confirm: true`.",
  input: Schema.Struct({ org, participant, project: Schema.optionalKey(Schema.String), confirm: Schema.Literal(true) }),
  output: Schema.Struct({ org: OrgId, participant: Schema.String, removed: Schema.Boolean }),
  error: MembersFailure,
})

export const membersInvite = defineOperation({
  id: 'members.invite',
  kind: 'mutation',
  // The code it returns is for the caller alone: an observer (a trigger's event) learns only that it ran.
  confidential: true,
  asksAs: 'invites a member',
  exposure: ['default'],
  description:
    'The way to invite a person onto this installation: mints an invitation to an organization, for one or more named projects (empty: the whole organization), single use by default (up to 10 uses), for a role (default friend). The web join route builds its link from this invitation; whoever accepts the code with members.accept, or joins through the web link, becomes a member with the invited role, and an access expiry when one is given. The code is shown once and stored hashed. Owners and admins only. Runs only when the person asked.',
  input: Schema.Struct({
    org,
    role: Schema.optionalKey(RoleName).annotate({
      description: 'The role the people who join get: a built-in or custom role of the organization; default friend.',
    }),
    projects: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(20))).annotate({
      description: 'The project ids the role applies in (at most 20); empty: the whole organization. A friend invite needs at least one.',
    }),
    maxUses: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))).annotate({
      description: 'How many people may join through it, 1 to 10; default 1.',
    }),
    accessTtlMs: Schema.optionalKey(Schema.Literals([86_400_000, 604_800_000, 2_592_000_000])).annotate({
      description: 'How long each membership that joins through it lasts: 1, 7 or 30 days; absent: never.',
    }),
    ttlMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 3_600_000, maximum: 2_592_000_000 }))).annotate({
      description: 'How long the invitation itself may be used, 1 hour to 30 days; default members.invitationTtlMs (7 days).',
    }),
  }),
  output: Schema.Struct({
    invitation: Invitation,
    code: Schema.String,
    /** The web link of the invitation (`<origin>/#join=<code>`), when the web sign-in plugin is on and the caller owns the installation. */
    link: Schema.optionalKey(Schema.String),
  }),
  error: MembersFailure,
})

/** One browser waiting to join through an invitation's web link, as the owner sees it: never a request id or an address. */
export const MemberJoin = Schema.Struct({
  id: Schema.String,
  invitation: Schema.String,
  matchCode: Schema.String,
  device: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
})
export type MemberJoin = typeof MemberJoin.Type

export const membersJoins = defineOperation({
  id: 'members.joins',
  kind: 'query',
  exposure: ['default'],
  description:
    'The browsers waiting to join this installation through an invitation link, with the two match words each one shows. Installation owner only; empty when the web sign-in plugin is off.',
  input: Schema.Struct({}),
  output: Schema.Array(MemberJoin),
  error: MembersFailure,
})

export const membersJoinDecide = defineOperation({
  id: 'members.joinDecide',
  kind: 'mutation',
  personOnly: {
    step: 'approve or deny the browser in Members, after comparing the two match words, or with `notre members join-decide <words> --decision approve`',
    undo: 'remove the new member with `notre members remove`',
    stays: 'another-person',
  },
  asksAs: 'lets a person join',
  exposure: ['default'],
  description:
    'Lets one browser waiting on an invitation link join (approve), or turns it away (deny), by the match words it shows or its id: check the words with the person first. An approved browser joins as a new person with the invitation role. Only a person decides it, also in full access, because it lets someone join. Installation owner only. Runs only when the person asked.',
  input: Schema.Struct({
    code: Schema.NonEmptyString.annotate({ description: 'The two match words the waiting page shows (or its request id).' }),
    decision: Schema.Literals(['approve', 'deny']),
  }),
  output: Schema.Struct({ join: MemberJoin, decision: Schema.Literals(['approve', 'deny']) }),
  error: MembersFailure,
})

export const membersCode = defineOperation({
  id: 'members.code',
  kind: 'mutation',
  personOnly: {
    step: 'show the code in Settings › Members, or with `notre members code <invitation>`',
    undo: 'the code expires after fifteen minutes, or a new one replaces it',
    stays: 'another-person',
  },
  // The code it returns is for the caller alone: an observer (a trigger's event) learns only that it ran.
  confidential: true,
  asksAs: 'shows a code that lets a person join',
  exposure: ['default'],
  description:
    'Shows a six-character one-time code for an open invitation, to say aloud or show in person: typed at <origin>/join it lets that person join at once as a new person with the invitation role, so only hand it to the person you mean. Works once, for fifteen minutes; a new code replaces the earlier one. Installation owner only; needs the web sign-in plugin. Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.NonEmptyString.annotate({ description: 'The invitation id (`notre members invitations <org>`).' }) }),
  output: Schema.Struct({ invitation: Schema.String, code: Schema.String, expiresAt: Schema.Number }),
  error: MembersFailure,
})

/** How a passphrase is made: list words (the default) or digits like a PIN. */
export const PassphraseFormat = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('words'), length: Schema.Int.check(Schema.isBetween({ minimum: 4, maximum: 10 })) }),
  Schema.Struct({ kind: Schema.Literal('digits'), length: Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 16 })) }),
]).annotate({
  description:
    "How the passphrase is made: `words` (4 to 10 words of a public list, 6 by default) or `digits` like a PIN (10 to 16). Digits need at least 10: a wrong one is slowed only by the installation-wide limit of 30 tries a minute, so over a link's 30 days fewer digits could be guessed.",
})

export const membersPassphrase = defineOperation({
  id: 'members.passphrase',
  kind: 'mutation',
  personOnly: {
    step: 'make the passphrase in Settings › Members, or with `notre members passphrase <invitation>`',
    undo: 'make another passphrase, which replaces it, or stop the invitation with `notre members uninvite`',
    stays: 'another-person',
  },
  // The code it returns is for the caller alone: an observer (a trigger's event) learns only that it ran.
  confidential: true,
  asksAs: 'makes a passphrase that asks to join',
  exposure: ['default'],
  description:
    'Makes a new passphrase for an open invitation (six words, or the `format` you pick: 4 to 10 words, or 10 to 16 digits like a PIN), to print on a card or say aloud: typed at <origin>/join it asks to join, and you still approve each browser by its match words (`notre members joins`). Shown once. Making another replaces it and turns away the browsers still waiting on that invitation; people who already joined stay. Installation owner only; needs the web sign-in plugin. Runs only when the person asked.',
  input: Schema.Struct({
    id: Schema.NonEmptyString.annotate({ description: 'The invitation id (`notre members invitations <org>`).' }),
    format: Schema.optionalKey(PassphraseFormat),
  }),
  output: Schema.Struct({
    invitation: Schema.String,
    passphrase: Schema.String,
    /** Where to type it: `<origin>/join`. */
    joinUrl: Schema.String,
    expiresAt: Schema.Number,
    /** How many waiting browsers the new passphrase turned away. */
    cancelled: Schema.Int,
  }),
  error: MembersFailure,
})

/** One account the installation owner lent to one person. */
export const LentAccount = Schema.Struct({
  participant: Schema.String,
  account: Schema.String,
  lentBy: Schema.String,
  lentAt: Schema.Number,
})
export type LentAccount = typeof LentAccount.Type

export const membersLend = defineOperation({
  id: 'members.lend',
  kind: 'mutation',
  asksAs: 'lends accounts to a person',
  exposure: ['default'],
  description:
    "Sets the AI accounts a friend's agents may run on: the list replaces what was lent before, and an empty list lends nothing. Nothing is lent until you pick. A subscription account stays the installation owner's whatever this list says; lend an API key (`notre accounts list --kind api`). Installation owner only. Runs only when the person asked.",
  input: Schema.Struct({
    participant: Schema.NonEmptyString.annotate({ description: 'The person, as `notre members list <org>` prints them.' }),
    accounts: Schema.Array(Schema.NonEmptyString).annotate({ description: 'Account ids, as `notre accounts list` prints them; empty lends nothing.' }),
  }),
  output: Schema.Array(LentAccount),
  error: MembersFailure,
})

export const membersLent = defineOperation({
  id: 'members.lent',
  kind: 'query',
  exposure: ['default'],
  description: 'The AI accounts lent to each person (or to one), and who lent them when. Installation owner only.',
  input: Schema.Struct({
    participant: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description: 'Only the accounts lent to this person, as `notre members list <org>` prints them; omitted lists everyone.',
      }),
    ),
  }),
  output: Schema.Array(LentAccount),
  error: MembersFailure,
})

export const membersInvitations = defineOperation({
  id: 'members.invitations',
  kind: 'query',
  exposure: ['default'],
  description: 'Invitations of an organization, newest first, with who accepted them (never their codes). Owners and admins only.',
  input: Schema.Struct({ org }),
  output: Schema.Array(Invitation),
  error: MembersFailure,
})

export const membersUninvite = defineOperation({
  id: 'members.uninvite',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Stops an invitation; with removeJoined also removes the people who joined through it (their web sessions end with web.participantRevoke). Owners and admins only. Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.NonEmptyString, confirm: Schema.Literal(true), removeJoined: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ invitation: Invitation, removed: Schema.Int }),
  error: MembersFailure,
})

export const membersAccept = defineOperation({
  id: 'members.accept',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Accepts an invitation code: the caller becomes a member with the invited role. Runs only when the person asked.',
  input: Schema.Struct({ code: Schema.NonEmptyString, name: Schema.optionalKey(Schema.String) }),
  output: Membership,
  error: MembersFailure,
})

export const membersAdmit = defineOperation({
  id: 'members.admit',
  kind: 'mutation',
  description:
    'Makes the person a web invitation link just signed in a member, as members.accept would, and spends one use. Only the web sign-in plugin calls it, as the installation; never a tool. Runs only when a person joins through such a link.',
  input: Schema.Struct({
    invitation: Schema.NonEmptyString,
    participant: Schema.String.check(Schema.isPattern(/^person:[a-z0-9_-]{8,64}$/)),
    name: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Array(Membership),
  error: MembersFailure,
})

export const membersMe = defineOperation({
  id: 'members.me',
  kind: 'query',
  exposure: ['default'],
  description:
    'Who the caller is to membership: the participant, the subject rights are decided for (an agent acts for the person it runs on behalf of), whether it owns the installation, and its memberships.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    participant: Schema.String,
    subject: Schema.String,
    installationOwner: Schema.Boolean,
    enforced: Schema.Boolean,
    memberships: Schema.Array(Membership),
  }),
  error: MembersFailure,
})

export const Candidate = Schema.Struct({ participant: Schema.String, source: MemberSource, name: Schema.NullOr(Schema.String) })
export type Candidate = typeof Candidate.Type

export const orgsBootstrap = defineOperation({
  id: 'orgs.bootstrap',
  kind: 'mutation',
  asksAs: 'turns membership on',
  exposure: ['default'],
  description:
    'Turns membership on by creating the installation organization: the caller becomes its owner and every named keep participant a member, in one transaction. Without confirm it changes nothing and previews who loses access (every known candidate that is neither an installation owner nor kept); with confirm: true it creates it. When an organization people made already exists it changes nothing and answers that one. Only an installation owner may call it. Runs only when the person asked.',
  input: Schema.Struct({
    name: Schema.optionalKey(Schema.String),
    keep: Schema.optionalKey(Schema.Array(Schema.String)),
    confirm: Schema.optionalKey(Schema.Literal(true)),
  }),
  output: Schema.Struct({ created: Schema.Boolean, org: Schema.NullOr(Org), losing: Schema.Array(Candidate) }),
  error: MembersFailure,
})

export const membersCandidates = defineOperation({
  id: 'members.candidates',
  kind: 'query',
  exposure: ['default'],
  description:
    'Identities this installation knows that could become members: the local participant, server token participants, paired devices and federation peers, with whether each is a member already. Owners and admins only.',
  input: Schema.Struct({ org: Schema.optionalKey(OrgId) }),
  output: Schema.Array(Schema.Struct({ ...Candidate.fields, member: Schema.Boolean })),
  error: MembersFailure,
})

const joinPolicy = JoinPolicy.annotate({
  description: '`invite` needs an invitation code, `request` waits for an owner or admin to answer, `open` admits at once.',
})

export const orgsJoinPolicyGet = defineOperation({
  id: 'orgs.joinPolicy.get',
  kind: 'query',
  exposure: ['default'],
  description:
    'How one organization lets people in: `invite` (an invitation code), `request` (an owner or admin answers, the default) or `open` (admitted at once). Its members read it.',
  input: Schema.Struct({ org }),
  output: Schema.Struct({ org: OrgId, policy: JoinPolicy }),
  error: MembersFailure,
})

export const orgsJoinPolicySet = defineOperation({
  id: 'orgs.joinPolicy.set',
  kind: 'mutation',
  asksAs: 'changes who may join',
  exposure: ['admin'],
  description:
    'Sets how an organization lets people in. `open` lets anyone who asks in with no decision, so it is an owner or admin call. Runs only when the person asked.',
  input: Schema.Struct({ org, policy: joinPolicy }),
  output: Schema.Struct({ org: OrgId, policy: JoinPolicy }),
  error: MembersFailure,
})

const hiringPolicy = HiringPolicy.annotate({
  description: '`open`: owners and admins hire at once; `approval`: an admin’s hire waits for an owner.',
})

export const orgsHiringGet = defineOperation({
  id: 'orgs.hiring.get',
  kind: 'query',
  exposure: ['default'],
  description:
    'Who hires agents into one organization: `open` (any owner or admin, at once, the default) or `approval` (an admin’s hire waits for an owner). Its members read it.',
  input: Schema.Struct({ org }),
  output: Schema.Struct({ org: OrgId, policy: HiringPolicy }),
  error: MembersFailure,
})

export const orgsHiringSet = defineOperation({
  id: 'orgs.hiring.set',
  kind: 'mutation',
  asksAs: 'changes who may add agents',
  exposure: ['admin'],
  description:
    'Sets who hires agents into an organization. `approval` makes every agent an admin hires wait for an owner’s members.decide. Owners only. Runs only when the person asked.',
  input: Schema.Struct({ org, policy: hiringPolicy }),
  output: Schema.Struct({ org: OrgId, policy: HiringPolicy }),
  error: MembersFailure,
})

const requestNote = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(1_000)).annotate({
  description: 'One line for whoever decides: `notre members requests` prints it beside the request.',
})

export const membersRequest = defineOperation({
  id: 'members.request',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Asks to join an organization as the caller: `request` (the default policy) files a signed request an owner or admin answers, `open` admits at once, `invite` refuses and names the invitation instead. Asking twice answers the same pending request, and a member asks for nothing. Reachable from a paired device and from a peer installation over the federation allowlist, which is how a teammate joins a team. Runs only when the person asked.',
  input: Schema.Struct({
    org,
    note: Schema.optionalKey(requestNote),
    kind: Schema.optionalKey(Schema.Literal('join')).annotate({
      description: 'What the request asks for: `join` (the only kind today, and the default) asks to become a member of the organization.',
    }),
  }),
  output: MembershipRequest,
  error: MembersFailure,
})

export const membersRequests = defineOperation({
  id: 'members.requests',
  kind: 'query',
  exposure: ['default'],
  description:
    'Requests, newest first: to join an organization, or to hire an agent into one. Owners and admins see every request of the organizations they run (a hire waits for an owner); anyone else sees only the requests they filed themselves.',
  input: Schema.Struct({ org: Schema.optionalKey(org) }),
  output: Schema.Array(MembershipRequest),
  error: MembersFailure,
})

export const membersDecide = defineOperation({
  id: 'members.decide',
  kind: 'mutation',
  asksAs: 'answers a request to join',
  exposure: ['admin'],
  approval: true,
  description:
    'Answers one pending request to join an organization or to hire an agent into it: `allow` makes the asker a member (role `member`, or the role the request named) — or adds the hired agent with the role the hire named — and `allow: false` refuses it. Only an owner or admin of that organization decides, also when the request reached them from a peer. A hire request is answered by an owner only. Runs only when the person asked; it needs `confirm: true`.',
  input: Schema.Struct({
    request: Schema.NonEmptyString.annotate({ description: 'The request id, as members.requests lists it.' }),
    allow: Schema.Boolean.annotate({ description: '`true` makes the asker a member, `false` refuses the request for good.' }),
    confirm: Schema.Literal(true),
  }),
  output: Schema.Struct({ request: MembershipRequest, membership: Schema.NullOr(Membership) }),
  error: MembersFailure,
})

export const membersWithdraw = defineOperation({
  id: 'members.withdraw',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Withdraws a request to join: the asker cancels their own, an owner or admin of the organization withdraws one nobody should decide. A withdrawn request is never decided, and asking again files a new one. Runs only when the person asked.',
  input: Schema.Struct({
    request: Schema.NonEmptyString.annotate({ description: 'The request id, as members.requests lists it.' }),
    confirm: Schema.Literal(true),
  }),
  output: MembershipRequest,
  error: MembersFailure,
})

export const membersHire = defineOperation({
  id: 'members.hire',
  kind: 'mutation',
  asksAs: 'adds an agent as a member',
  exposure: ['default'],
  description:
    'Hires an agent participant into an organization with a role: an owner, or any admin while hiring is `open`, adds it at once; under `approval` an admin’s hire is a pending request an owner answers with members.decide. Hiring the same agent twice answers the same pending request. Owners and admins only. Runs only when the person asked.',
  input: Schema.Struct({
    org,
    participant,
    role: RoleName.annotate({
      description: 'The role the hired agent holds: an existing role of the organization, as `notre orgs get <org>` lists them; only an owner grants `owner`.',
    }),
    note: Schema.optionalKey(requestNote),
  }),
  output: MembershipRequest,
  error: MembersFailure,
})

const ruleProject = Schema.NonEmptyString.annotate({
  description: 'The project (the `project` of its threads); it belongs to the organization whose admins set its rules.',
})

export const orgsRulesList = defineOperation({
  id: 'orgs.rules.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'Project rules: which organization each project shares its new threads with, and at which role. The rules of projects of organizations the caller belongs to, and the rules that share with them (all of them for an installation owner).',
  input: Schema.Struct({ project: Schema.optionalKey(ruleProject) }),
  output: Schema.Struct({ rules: Schema.Array(ProjectRule) }),
  error: MembersFailure,
})

export const orgsRulesSet = defineOperation({
  id: 'orgs.rules.set',
  kind: 'mutation',
  asksAs: 'shares the threads of a project',
  exposure: ['default'],
  description:
    'Shares every new thread of a project with an organization: viewer (read) or commenter (read and comment), never more. Applies to new threads only, never to existing ones; each new thread can still be kept private. An owner or admin of the organization the project belongs to, never an agent. Runs only when the person asked; needs `confirm: true`.',
  input: Schema.Struct({
    org: OrgId.annotate({ description: 'The organization whose members get access (see orgs.list).' }),
    project: ruleProject,
    role: RuleRole.annotate({ description: '`viewer` reads; `commenter` reads and comments. Never more.' }),
    confirm: Schema.Literal(true),
  }),
  output: ProjectRule,
  error: MembersFailure,
})

export const orgsRulesRemove = defineOperation({
  id: 'orgs.rules.remove',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Stops sharing new threads of a project with an organization. Threads already shared keep their access; unshare them one by one. Same callers as orgs.rules.set. Runs only when the person asked.',
  input: Schema.Struct({ org: OrgId.annotate({ description: 'The organization the rule shares with.' }), project: ruleProject, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ org: OrgId, project: Schema.String, removed: Schema.Boolean }),
  error: MembersFailure,
})

export const threadsKeepPrivate = defineOperation({
  id: 'threads.keepPrivate',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Keeps a thread private: removes the grants its project's rules added and makes it private, and remembers the choice so the rules are never applied to it again. The thread's creator, holders of `manage`, owners and admins, never an agent. Runs only when the person asked.",
  input: Schema.Struct({ thread }),
  output: ThreadAccess,
  error: MembersFailure,
})

export const threadsShare = defineOperation({
  id: 'threads.share',
  kind: 'mutation',
  asksAs: 'shares a thread',
  exposure: ['default'],
  description:
    "Without `with`: makes a thread shared, so every member of its organization gets what their role allows. With `with`: grants one participant explicit rights on it (default read and queue), also a non-member. With `until`: the share and the capability behind it stop standing at that instant, at most seven days ahead. The thread's creator, holders of `manage`, owners and admins. Runs only when the person asked.",
  input: Schema.Struct({
    thread,
    with: Schema.optionalKey(Schema.NonEmptyString),
    rights: Schema.optionalKey(Schema.Array(Right).check(Schema.isMinLength(1))),
    until: Schema.optionalKey(Millis.annotate({ description: 'When the share stops standing, in ms since the epoch; at most seven days ahead.' })),
  }),
  output: ThreadAccess,
  error: MembersFailure,
})

export const threadsUnshare = defineOperation({
  id: 'threads.unshare',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Without `with`: makes a thread private: only its creator, owners, admins and explicit grants keep access, and other members' live subscriptions end. With `with`: removes that participant's grant. Same callers as threads.share. Runs only when the person asked.",
  input: Schema.Struct({ thread, with: Schema.optionalKey(Schema.NonEmptyString) }),
  output: ThreadAccess,
  error: MembersFailure,
})

export const threadsApprovalsSet = defineOperation({
  id: 'threads.approvals.set',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Sets who must approve an agent's workspace change (a file edit, a command) in a turn someone other than the thread's sharer started: `everyone` (every other person's turn asks; the default unless `members.defaultApprovals` says otherwise), `by-role` (it asks unless that person may approve on the thread) or `nobody`. The sharer's own turns never ask for this. A person who manages the thread decides, or the owner's own agent in full access, which tells them. Runs only when the person asked.",
  input: Schema.Struct({
    thread,
    policy: ApprovalPolicy.annotate({
      description: 'everyone: every other person’s turn asks; by-role: a turn asks unless its person holds approve; nobody: nobody’s turn asks.',
    }),
  }),
  output: ThreadAccess,
  error: MembersFailure,
})

/**
 * What a pending request asks for, on one thread, for a number of minutes. `steer` asks for `read`, `queue` and `steer`.
 * `write` is an ask to edit: `read` and `edit`, so the person may change the thread's shared panels and whiteboards but
 * neither send to nor steer its agents. Allowing either lends those rights beside the person's own share, each ask until
 * its own time: changing or removing the share, or keeping the thread private, ends the asks still running.
 */
export const ShareRequestKind = Schema.Literals(['steer', 'write'])
export type ShareRequestKind = typeof ShareRequestKind.Type

/**
 * The minutes a request lasts when it does not say, and the longest anyone may ask for: a week, as a share may last. An
 * ask to edit lasts the week unless it says otherwise; a steer ask lasts an hour.
 */
export const requestMinutes = { default: 60, write: 7 * 24 * 60, max: 7 * 24 * 60 } as const

export const ShareRequest = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  kind: ShareRequestKind,
  /** How long the rights asked for should last, in minutes. */
  minutes: Schema.Int,
  note: Schema.NullOr(Schema.String),
  createdBy: Schema.String,
  createdAt: Millis,
  status: Schema.Literals(['pending', 'allowed', 'denied']),
  decidedBy: Schema.NullOr(Schema.String),
  decidedAt: Schema.NullOr(Millis),
  /** The deadline the share the decision issued carries, once allowed. */
  until: Schema.NullOr(Millis),
})
export type ShareRequest = typeof ShareRequest.Type

export const threadsRequest = defineOperation({
  id: 'threads.request',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Asks the managers of one thread for time-boxed rights on it. `steer` asks for read, queue and steer for `minutes` (default 60). `write` is an ask to edit: a person who may only look at the thread’s shared panels asks those who may share it to let them edit, for read and edit (the shared panels alone: never queue or steer) for `minutes` (default a week). The ask waits until the thread’s creator or a holder of `manage` decides it with threads.decide, and the managers get a notification to allow or refuse it; asking again while your own ask to edit is pending returns that one, and an ask to edit nobody answers closes after a week. After a refusal the same person may ask to edit that thread again a day later, two refusals in a row stop their asks there, one person asks to edit at most five times a day, and at most ten asks to edit wait on one thread; each refusal says when to ask again. A caller that already holds the rights is refused. Runs only when the person asked.',
  input: Schema.Struct({
    thread,
    kind: Schema.optionalKey(
      ShareRequestKind.annotate({
        description: 'What to ask for: `steer` to steer and queue the thread’s agents, or `write` (ask to edit) to change its shared panels. Default `steer`.',
      }),
    ),
    minutes: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThan(0)).annotate({
        description: 'How long the asked-for rights last; default 60 for steer, a week for write, at most a week.',
      }),
    ),
    note: Schema.optionalKey(Schema.String).annotate({ description: 'Why the caller asks, shown to the decider.' }),
  }),
  output: ShareRequest,
  error: MembersFailure,
})

export const threadsRequests = defineOperation({
  id: 'threads.requests',
  kind: 'query',
  exposure: ['default'],
  description:
    'Requests waiting for a decision: on one thread or across every thread the caller manages, plus the ones it asked for itself. Decision makers are a thread’s creator and the holders of `manage` on it.',
  input: Schema.Struct({ thread: Schema.optionalKey(thread) }),
  output: Schema.Struct({ requests: Schema.Array(ShareRequest) }),
  error: MembersFailure,
})

export const threadsDecide = defineOperation({
  id: 'threads.decide',
  kind: 'mutation',
  asksAs: 'answers a request for access',
  exposure: ['default'],
  description:
    'Answers one request: `allow` issues the time-boxed share the request asked for (threads.share with an `until`): steer gives read, queue and steer, an ask to edit gives read and edit, which changes the shared panels and sends no message. `allow: false` denies it. The thread’s creator, holders of `manage`, owners and admins decide; a request is decided once, and the first answer closes its notification for everyone. Runs only when the person asked.',
  input: Schema.Struct({
    request: Schema.NonEmptyString.annotate({ description: 'The share request id, as `notre threads requests` prints it.' }),
    allow: Schema.Boolean.annotate({ description: '`true` issues the time-boxed share; `false` denies the request.' }),
    minutes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)).annotate({ description: 'Overrides the minutes asked for.' })),
  }),
  output: ShareRequest,
  error: MembersFailure,
})

/** One person or installation on a team's roster, as the organization that mirrors the team lists them. */
const TeamOrgMember = Schema.Struct({
  participant: Schema.String,
  name: Schema.NullOr(Schema.String),
  role: Schema.Literals(['owner', 'admin', 'member']),
  source: MemberSource,
})

/**
 * Records a team as an organization (M39, D104): one join path, so Settings › Members, `notre orgs list` and the Team
 * panel list the same teams. The team plugin calls it when it creates, joins or reads a team; nobody else may, so it has
 * no exposure and no peer entry: only a plugin of this kernel reaches it. An id an organization people made already
 * holds is left alone.
 */
export const orgsTeamsRecord = defineOperation({
  id: 'orgs.teams.record',
  kind: 'mutation',
  description:
    "Internal: records a team this installation belongs to as an organization whose members follow the team's signed roster. Runs only when the team plugin creates, joins or lists a team; it never turns membership on. A team already recorded keeps its id, and `org` answers the id it is recorded under.",
  input: Schema.Struct({ org: OrgId, team: Schema.String, name: Schema.String, members: Schema.Array(TeamOrgMember) }),
  output: Schema.Struct({ org: OrgId, recorded: Schema.Boolean }),
  error: MembersFailure,
})

/** Removes the organization a team was recorded as (M39), once this installation left or ended the team. */
export const orgsTeamsForget = defineOperation({
  id: 'orgs.teams.forget',
  kind: 'mutation',
  description:
    'Internal: removes the organization a team was recorded as, once this installation left the team. An organization people made is never removed, nor, when `team` is named, one another team holds. Runs only when this installation left the team or ended it.',
  input: Schema.Struct({
    org: OrgId,
    team: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "The team id the organization was recorded for: that team's organization goes under whichever id it holds, and another team's is left alone.",
      }),
    ),
  }),
  output: Schema.Struct({ org: OrgId, removed: Schema.Boolean }),
  error: MembersFailure,
})

/**
 * Who may manage one thread now (M63, D152): the invites plugin raises a phone's request to join a thread to each of
 * them, so whoever manages it may answer, not only whoever opened it to requests. Only a plugin of this kernel reaches
 * it: no exposure and no peer entry, since the list names people a caller may not see.
 */
export const threadsManagers = defineOperation({
  id: 'threads.managers',
  kind: 'query',
  description:
    'Internal: the people who may manage a thread’s guests now, decided as `threads.share` is (its creator, an org owner or admin, an explicit manage grant; never a member who only renames or archives it); the installation owners while membership is off. Never a guest, an agent or an organization grant.',
  input: Schema.Struct({ thread }),
  output: Schema.Struct({ thread, managers: Schema.Array(Schema.String) }),
  error: MembersFailure,
})

export const operations = [
  orgsCreate,
  orgsList,
  orgsGet,
  orgsBootstrap,
  orgsRemove,
  orgsProjectsAdd,
  orgsProjectsRemove,
  orgsRolesList,
  orgsRolesSet,
  orgsRolesRemove,
  membersList,
  membersAdd,
  membersUpdate,
  membersRemove,
  membersInvite,
  membersInvitations,
  membersUninvite,
  membersAccept,
  membersAdmit,
  membersJoins,
  membersJoinDecide,
  membersCode,
  membersPassphrase,
  membersLend,
  membersLent,
  membersMe,
  membersCandidates,
  orgsJoinPolicyGet,
  orgsJoinPolicySet,
  orgsHiringGet,
  orgsHiringSet,
  membersRequest,
  membersRequests,
  membersDecide,
  membersWithdraw,
  membersHire,
  threadsAccess,
  threadsRuleShared,
  threadsShare,
  threadsUnshare,
  threadsApprovalsSet,
  threadsRequest,
  threadsRequests,
  threadsDecide,
  orgsRulesList,
  orgsRulesSet,
  orgsRulesRemove,
  threadsKeepPrivate,
  orgsTeamsRecord,
  orgsTeamsForget,
  threadsManagers,
] as const
