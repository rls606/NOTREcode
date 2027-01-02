import { Did, HostUrl, Invitation, ResourceId } from '@notrecode/federation/contracts'
import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'

/**
 * A team is a signed roster of installations working on the same repositories, with no central server. The installation
 * that created the team owns the roster and signs every version of it with its Ed25519 installation key; the others store
 * and verify that signature. Joining is a link the owner's installation prints (`notre://<owner key>/team/<uuid>?at=<url>`),
 * which an `open` team takes as is and any other team pairs with a single-use code; the roster names the shared
 * repositories as normalised keys, so `git@github.com:Acme/app.git` and `https://github.com/acme/app` are one team.
 *
 * Schema only: other plugins and clients import this entry without loading the store.
 */

const Name = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120), Schema.isTrimmed())
const RepoKey = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(500))
const Participant = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))

/**
 * What a member may do to the roster. Several admins are allowed; the installation that created the team edits the
 * roster either way, and at least one admin always remains.
 */
export const TeamRole = Schema.Literals(['admin', 'member'])
export type TeamRole = typeof TeamRole.Type

export const TeamMember = Schema.Struct({
  /** The member installation's did:key. The owner verifies it from the signed join request, never from the payload. */
  installation: Did,
  /** Where teammates reach that installation (its federation url). */
  url: HostUrl,
  /** The participant that joined there (a did, or the id the joining installation calls as). */
  participant: Participant,
  /**
   * The person these installations act for: one person's two installations (`laptop`, `linux`) are one person in
   * `team.list`. Self-declared like `name`, so it groups a roster and grants nothing. Absent on a v1 roster: the
   * participant is the person (`Roster.personOf`).
   */
  person: Schema.optionalKey(Participant),
  name: Name,
  role: TeamRole,
  joinedAt: Schema.Int,
})
export type TeamMember = typeof TeamMember.Type

/**
 * Who may join a team: `invite` needs a code the owner minted, `request` files a signed request an admin answers, `open`
 * joins at once. A v1 roster has no field and reads as `invite`. New teams start on `request`.
 */
export const TeamJoinPolicy = Schema.Literals(['invite', 'request', 'open'])
export type TeamJoinPolicy = typeof TeamJoinPolicy.Type

/**
 * One version of a team, as the owner signs it: `notre://<owner key>/team/<uuid>`. `repoKey`, `repos` and `joinPolicy` are
 * optional only so the version an older installation signed keeps verifying byte for byte (`canonicalJson` drops an
 * absent key): read them through `Roster.reposOf` / `Roster.policyOf`, never directly.
 */
export const TeamRoster = Schema.Struct({
  team: ResourceId,
  name: Name,
  /** The first repository identity (`repo-key.ts`) every member shares; a team moves with it. */
  repoKey: RepoKey,
  /** Every repository identity the team shares, `repoKey` first. Absent on a v1 roster: `[repoKey]`. */
  repos: Schema.optionalKey(Schema.Array(RepoKey)),
  /** Who may join. Absent on a v1 roster: `invite`. */
  joinPolicy: Schema.optionalKey(TeamJoinPolicy),
  /** Bumped by every change the owner makes; a member keeps the newest version it saw. */
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  members: Schema.Array(TeamMember),
  issuedAt: Schema.Int,
})
export type TeamRoster = typeof TeamRoster.Type

export const SignedRoster = Schema.Struct({ roster: TeamRoster, signature: Schema.String })
export type SignedRoster = typeof SignedRoster.Type

/**
 * How much a team may see of one project or one thread on this installation. `private` is the default: nobody outside sees
 * it. `team` shows it and lets teammates read it and comment on it. `steerable` also lets them prompt in it, riding the
 * `messages.send` grant; approving a run never rides a level.
 */
export const TeamVisibilityLevel = Schema.Literals(['private', 'team', 'steerable'])
export type TeamVisibilityLevel = typeof TeamVisibilityLevel.Type

/** One visibility row, as `team.visibility` answers it: the scope it names and the level it now carries. */
const TeamVisibilityRow = Schema.Struct({
  team: ResourceId,
  scope: Schema.Literals(['project', 'thread']),
  /** The local project path (`project`) or the local thread id (`thread`). */
  key: Schema.String,
  level: TeamVisibilityLevel,
  updatedAt: Schema.Int,
})
type TeamVisibilityRow = typeof TeamVisibilityRow.Type

/** One person of a roster and the installations they act through: two machines of one person are one entry. */
export const TeamPerson = Schema.Struct({
  /** The person: the participant did its installations joined as (`Roster.personOf`). */
  person: Participant,
  /** That person's installations, oldest join first. */
  members: Schema.Array(TeamMember),
})
export type TeamPerson = typeof TeamPerson.Type

/** One team as `team.list` answers it: the signed roster, whether its signature verifies here, and who owns it. */
export const TeamView = Schema.Struct({
  signed: SignedRoster,
  verified: Schema.Boolean,
  /** True when this installation created the team: it holds the roster and signs every version. */
  own: Schema.Boolean,
  /** The local project path a created team names; `null` on a joined one. */
  project: Schema.NullOr(Schema.String),
  /** The roster's members grouped by person, so one person's two installations read as one line. Absent before roster v2. */
  people: Schema.optionalKey(Schema.Array(TeamPerson)),
  /**
   * This installation's did, so a reader tells which roster row is its own on a team it joined (M37: that row's face is a
   * person of this installation). Absent from a server before M37.
   */
  self: Schema.optionalKey(Schema.String),
  /**
   * True on the team the caller last picked (M39, D105), so the Team panel and `/team` open on it for that person. Absent
   * on every other team, and on all of them before the caller picked one.
   */
  picked: Schema.optionalKey(Schema.Boolean),
  /** The organization this team is recorded as (M39, D104), so Settings › Members and `notre orgs` name the same team. */
  org: Schema.optionalKey(Schema.String),
})
export type TeamView = typeof TeamView.Type

/** One refusal type with its recovery path. */
export class TeamFailure extends Schema.TaggedError<TeamFailure>()('TeamFailure', {
  reason: Schema.Literals(['storage', 'not-found', 'forbidden', 'no-remote', 'expired', 'invalid', 'unreachable']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The `notre://…/team/…?at=…` link a teammate pastes into `team.join`: the team, and where its owner answers. */
const TeamLinkView = Schema.Struct({
  team: ResourceId,
  /**
   * `notre://<owner key>/team/<uuid>?at=<owner url>`. It carries no secret: the team id is public to whoever may see the
   * roster, and the url is the owner's federation address.
   */
  link: Schema.String,
  url: Schema.String,
})
type TeamLinkView = typeof TeamLinkView.Type

const team = ResourceId.annotate({ description: 'The team id (`notre://…/team/…`), as team.list shows it.' })
const member = Did.annotate({ description: "The member installation's did:key, as team.list shows it." })
const ttl = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 * 24 * 60 * 60 * 1_000 }))

export const teamCreate = defineOperation({
  id: 'team.create',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Creates a team for the repository at `project`: reads its git/jj remote, normalises it into the shared repo key and signs the first roster with this installation’s Ed25519 key. This installation owns the roster. `joinPolicy` says how teammates get in: `invite` mints single-use codes, `request` (the default) files a request an admin answers, `open` lets anyone holding the team link join. A project without a remote cannot join a team. Runs only when the person asked.',
  input: Schema.Struct({
    project: Schema.NonEmptyString,
    name: Schema.optionalKey(Name),
    joinPolicy: Schema.optionalKey(
      TeamJoinPolicy.annotate({
        description:
          '`invite` takes a single-use code from `notre team invite`; `request` (the default) waits for an admin; `open` takes anyone who has the link `notre team link` prints.',
      }),
    ),
  }),
  output: SignedRoster,
  error: TeamFailure,
})

/** The single-use invite code `team.invite` mints: shown once, stored hashed, and answered the same way a team admin mints it through the owner. */
export const TeamInviteCode = Schema.Struct({ team: ResourceId, code: Schema.String, expiresAt: Schema.Int })
export type TeamInviteCode = typeof TeamInviteCode.Type

export const teamInvite = defineOperation({
  id: 'team.invite',
  kind: 'mutation',
  asksAs: 'invites someone to a team',
  exposure: ['admin'],
  description:
    'Mints a single-use invite code for a team the caller’s installation owns, or forwards the request to the owner when the caller is an admin of a team this installation joined. The code is shown once, stored hashed, and expires (7 days by default). Whoever joins with it becomes a member; a code that was used or expired joins nothing. Runs only when the person asked.',
  input: Schema.Struct({ team, ttlMs: Schema.optionalKey(ttl) }),
  output: TeamInviteCode,
  error: TeamFailure,
})

const joinTarget = Schema.makeFilter((input: { readonly link?: string | undefined; readonly url?: string | undefined; readonly code?: string | undefined }) =>
  input.link !== undefined && (input.url !== undefined || input.code !== undefined)
    ? 'pass a team link, or an owner url with a code, not both'
    : input.link === undefined && (input.url === undefined || input.code === undefined)
      ? 'pass a team link (`notre team link <team>`), or an owner url with an invite code (`notre team invite <team>`)'
      : true,
)

export const teamJoin = defineOperation({
  id: 'team.join',
  kind: 'mutation',
  asksAs: 'joins a team',
  exposure: ['admin'],
  description:
    'Joins the team a link names (`notre team link <team>` prints it), or the team owned by the installation at `url` with an invite code: the request is signed by this installation, the owner adds the member and answers with the signed roster, which this installation verifies and stores. A team whose policy is `open` takes the link alone; an invite-only team answers with the command that mints a code. `person` names the person this installation acts for (default: the participant joining), so one person’s second machine reads as one person. Pass a link, or a url with a code, never both. Runs only when the person asked.',
  input: Schema.Struct({
    link: Schema.optionalKey(
      Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(2_000)).annotate({
        description: 'A team link (`notre://<owner key>/team/<id>?at=<url>`): it names the team and where its owner answers.',
      }),
    ),
    url: Schema.optionalKey(HostUrl.annotate({ description: 'The url of the installation that owns the team; pass it with `code`.' })),
    code: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'The single-use code `notre team invite` minted; pass it with `url`.' })),
    name: Schema.optionalKey(Name),
    person: Schema.optionalKey(Participant),
  }).check(joinTarget),
  output: SignedRoster,
  error: TeamFailure,
})

export const teamList = defineOperation({
  id: 'team.list',
  kind: 'query',
  exposure: ['admin'],
  description: 'The teams this installation created or joined, each with its signed roster and whether that signature verifies here.',
  input: Schema.Struct({}),
  output: Schema.Array(TeamView),
  error: TeamFailure,
})

/**
 * The link a teammate pastes to join: the team id already names the owner's key, and `?at=` says where that installation
 * answers. Read-only, and it reveals nothing a member cannot already read from the roster it holds.
 */
export const teamLink = defineOperation({
  id: 'team.link',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Prints the link that joins a team of this installation: `notre://<owner key>/team/<uuid>?at=<owner url>`. It carries no secret — the team id names the owner’s public key and the url is its federation address — so it is safe to share with the colleagues the team is for. Read-only.',
  input: Schema.Struct({ team }),
  output: TeamLinkView,
  error: TeamFailure,
})

/**
 * Remembers which team a person works in (M39, D105) when this installation is on several: the Team panel and `/team`
 * open on it. It changes nothing anyone else sees; a team named here must be one this installation created or joined.
 */
export const teamPick = defineOperation({
  id: 'team.pick',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Remembers the team the caller works in, for the Team panel and `/team`: a team id, its name, or its number in `team.list` order (1 is the first). Changes nothing other people see. Runs only when the person picks a team or joins one.',
  input: Schema.Struct({
    team: Schema.NonEmptyString.annotate({ description: 'A team id, a team name, or its 1-based number in `team.list` order.' }),
  }),
  output: Schema.Struct({ team: ResourceId, name: Schema.String }),
  error: TeamFailure,
})

export const teamLeave = defineOperation({
  id: 'team.leave',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Leaves a team on this installation: removes the joined team and its roster. Only the installation that created a team may end it, and only once it is the only member left. Runs only when the person asked.',
  input: Schema.Struct({ team }),
  output: Schema.Struct({ team: ResourceId, left: Schema.Boolean }),
  error: TeamFailure,
})

export const teamRemove = defineOperation({
  id: 'team.remove',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Removes one member from a team this installation owns, or forwards the request to the owner when the caller is an admin of a team this installation joined: it bumps the roster version and re-signs it. Destructive: takes `confirm: true`. The owner cannot remove itself, and the last admin cannot be removed. Runs only when the person asked.',
  input: Schema.Struct({ team, member, confirm: Schema.Literal(true) }),
  output: SignedRoster,
  error: TeamFailure,
})

export const teamPromote = defineOperation({
  id: 'team.promote',
  kind: 'mutation',
  asksAs: 'makes a member of a team an admin',
  exposure: ['admin'],
  description:
    'Makes one member of a team this installation owns an admin, or forwards the request to the owner when the caller is an admin of a team this installation joined; the owner bumps the roster version and re-signs it. Only the installation that created the team changes roles. Runs only when the person asked.',
  input: Schema.Struct({ team, member }),
  output: SignedRoster,
  error: TeamFailure,
})

export const teamDemote = defineOperation({
  id: 'team.demote',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Makes one admin of a team this installation owns a plain member, or forwards the request to the owner when the caller is an admin of a team this installation joined; the owner bumps the roster version and re-signs it. The last admin cannot be demoted: a team always has one. Runs only when the person asked.',
  input: Schema.Struct({ team, member }),
  output: SignedRoster,
  error: TeamFailure,
})

const repoRef = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(500)).annotate({
  description:
    'A repository identity as a project path (its remote is normalised, e.g. `/work/api`) or as the key `team.list` shows (e.g. `github.com/acme/api`).',
})

const repoChange = Schema.makeFilter((input: { readonly add?: string | undefined; readonly remove?: string | undefined }) =>
  input.add === undefined && input.remove === undefined
    ? 'name one of add or remove'
    : input.add !== undefined && input.remove !== undefined
      ? 'name exactly one of add or remove, not both'
      : true,
)

/**
 * A team is keyed by the repositories it shares, first one first. Adding a repository lets its clones become visible under
 * this team (`team.visibility {project}`); removing one takes it out of the roster, and its clones can no longer be set
 * visible. Only the installation that owns the roster changes it, and a roster always keeps one repository.
 */
export const teamRepos = defineOperation({
  id: 'team.repos',
  kind: 'mutation',
  asksAs: 'changes the repositories of a team',
  exposure: ['admin'],
  description:
    'Adds or removes one shared repository on a team this installation owns, bumps the roster version and re-signs it. `add` takes a project path (its remote is normalised) or a repository key; `remove` takes either too, and the last repository cannot be removed. Once a repository is shared, a clone of it can be set visible with `team.visibility`. Name exactly one of `add` or `remove`. Runs only when the person asked.',
  input: Schema.Struct({ team, add: Schema.optionalKey(repoRef), remove: Schema.optionalKey(repoRef) }).check(repoChange),
  output: SignedRoster,
  error: TeamFailure,
})

/**
 * How a team takes new members. The setting travels in the signed roster, so every member reads the same policy from the
 * owner. `team.join` takes a link alone on an `open` team; any other team still needs a minted code there.
 */
export const teamPolicy = defineOperation({
  id: 'team.policy',
  kind: 'mutation',
  asksAs: 'changes who may join a team',
  exposure: ['admin'],
  description:
    'Sets who may join a team this installation owns: `invite` (only a minted code), `request` (a signed request an admin answers) or `open` (anyone holding the link). `team.join` takes a link alone on an `open` team and a minted code on any other. Bumps the roster version and re-signs it. Runs only when the person asked.',
  input: Schema.Struct({ team, joinPolicy: TeamJoinPolicy.annotate({ description: '`invite`, `request` or `open`.' }) }),
  output: SignedRoster,
  error: TeamFailure,
})

const visibilityTarget = Schema.makeFilter((input: { readonly project?: string | undefined; readonly thread?: string | undefined }) =>
  input.project === undefined && input.thread === undefined
    ? 'name one of project or thread'
    : input.project !== undefined && input.thread !== undefined
      ? 'name exactly one of project or thread, not both'
      : true,
)

/**
 * Visibility is per project and per thread, and a thread's own row wins. A project row needs a local project path whose
 * remote normalises to the team's repository key (the joined installation adopts it as its team project); a thread row
 * needs a thread this installation hosts. Every change reconciles the grants at once.
 */
export const teamVisibility = defineOperation({
  id: 'team.visibility',
  kind: 'mutation',
  asksAs: 'changes what a team sees',
  exposure: ['admin'],
  description:
    'Sets how much a team sees of one of this installation’s projects or threads: `private` (the default: hidden), `team` (teammates see it, read it and comment on it) or `steerable` (they may also prompt in it, gated by this installation’s member roles; approving runs stays the owner’s). Grants are reconciled at once — a raise issues the capability, a downgrade or a private revokes it. Name exactly one of `project` or `thread`. Runs only when the person asked.',
  input: Schema.Struct({
    team,
    project: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: 'The local project path; its git/jj remote must normalise to one of the repositories the team shares.',
    }),
    thread: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: 'A thread this installation hosts: its id, or its `notre://<this installation>/thread/<id>` link.',
    }),
    level: TeamVisibilityLevel.annotate({
      description: '`private` hides it, `team` lets them read and comment on it, `steerable` also lets teammates prompt in it.',
    }),
  }).check(visibilityTarget),
  output: TeamVisibilityRow,
  error: TeamFailure,
})

/** One thread a teammate may see, as `team.feed` lists it: never a message, never a private thread. */
export const TeamFeedRow = Schema.Struct({
  team: ResourceId,
  /** The owner-keyed thread id, the same one `messages.*` takes. */
  thread: ResourceId,
  title: Schema.String,
  /** The team's normalised repository key, not the owner's local path. */
  project: Schema.String,
  /** The owner installation's name in the roster. */
  owner: Schema.String,
  level: Schema.Literals(['team', 'steerable']),
  updatedAt: Schema.Int,
  /**
   * The run going on right now, if any: id and state, never its input or output. `heldUntrusted` says the hold that run
   * only waits for — its project is not trusted on the installation hosting it — and is optional, so a row an installation
   * on an older version served still decodes.
   */
  run: Schema.NullOr(Schema.Struct({ id: Schema.String, status: Schema.String, heldUntrusted: Schema.optionalKey(Schema.Boolean) })),
  /**
   * People watching the thread right now, counted on the installation that hosts it: a count, never who they are. A
   * member still on an older version answers no count, which decodes as nobody rather than breaking the row.
   */
  watchers: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  /** True when a person watches it now; an agent run is reported as `run`, never as an audience. */
  attended: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
})
export type TeamFeedRow = typeof TeamFeedRow.Type

/** One teammate that did not answer, with the reason and the next step: a feed never hides an unreachable member. */
export const TeamFeedProblem = Schema.Struct({
  member: Did,
  /** The address the call was sent to; null when the roster no longer lists the installation. */
  url: Schema.NullOr(HostUrl),
  problem: Schema.String,
  hint: Schema.String,
})
export type TeamFeedProblem = typeof TeamFeedProblem.Type

export const TeamFeed = Schema.Struct({
  /** Newest first, one row per thread, from every member of every selected team. */
  rows: Schema.Array(TeamFeedRow),
  problems: Schema.Array(TeamFeedProblem),
  /** Signed invitations this call accepted, so the next read of those threads works. */
  accepted: Schema.Int,
})
export type TeamFeed = typeof TeamFeed.Type

/**
 * The activity feed of a team: one signed call per teammate, each answering only the threads the caller may see plus the
 * invitations it needs. `private` threads never appear, and neither does a transcript.
 */
export const teamFeed = defineOperation({
  id: 'team.feed',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Lists the threads of every teammate’s that this installation may see (team or steerable), newest first, with the run going on in each, plus one entry per teammate that did not answer and the invitations it accepted on the way. Private threads never appear and no transcript is included. It refreshes the teams first (`team.sync`), so poll it for live updates; open a row with `messages.watch` on its thread id, and read the last answer with no network through `team.recent`.',
  input: Schema.Struct({ team: Schema.optionalKey(team).annotate({ description: 'Only this team; every team of this installation when omitted.' }) }),
  output: TeamFeed,
  error: TeamFailure,
})

/** One row the last feed listed, as the federation cache holds it: the thread, its title and owner, and the run reported. */
const TeamRecentRow = Schema.Struct({
  team: Schema.String,
  thread: ResourceId,
  title: Schema.String,
  owner: Did,
  run: Schema.NullOr(Schema.Struct({ id: Schema.String, status: Schema.String })),
  /** When the feed last listed the row here. */
  fetchedAt: Schema.Int,
})

/** What the last feed recorded: its rows, newest fetch first, and how old the oldest of them is. */
const TeamRecent = Schema.Struct({
  rows: Schema.Array(TeamRecentRow),
  /** The oldest fetch behind these rows: a reader knows how stale the stalest row is. Null when nothing was fetched yet. */
  fetchedAt: Schema.NullOr(Schema.Int),
})
type TeamRecent = typeof TeamRecent.Type

/**
 * The network half of `team.feed`, named: it re-reads a joined team's roster from its owner, asks every teammate for the
 * rows this installation may see, accepts what they share, and records the rows in the federation cache.
 */
export const teamSync = defineOperation({
  id: 'team.sync',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Refreshes this installation’s teams from their members: re-reads the roster of a team it joined from its owner, asks every teammate for the rows it may see (four at a time, `team.feedTimeoutMs` each), accepts what they share and records the rows in the federation cache. A member that does not answer is a problem, never a slower feed. Runs only when the person asked; `team.feed` runs it before reading.',
  input: Schema.Struct({ team: Schema.optionalKey(team).annotate({ description: 'Only this team; every team of this installation when omitted.' }) }),
  output: TeamFeed,
  error: TeamFailure,
})

export const teamRecent = defineOperation({
  id: 'team.recent',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The team feed as the last sync recorded it in the federation cache: each row’s thread, title, owner and run, and when it was fetched — read from this installation’s database with no network call, so it answers offline and on a wedged network. Refresh it with `team.sync` (or `team.feed`).',
  input: Schema.Struct({ team: Schema.optionalKey(team).annotate({ description: 'Only this team; every team of this installation when omitted.' }) }),
  output: TeamRecent,
  error: TeamFailure,
})

/** One comment a teammate left on a thread, stored on the thread's owner and never read by an agent. */
export const TeamComment = Schema.Struct({
  id: Schema.String,
  thread: ResourceId,
  /** The participant id that wrote it, on the installation it came from. */
  author: Schema.String,
  /**
   * The installation the author came from, as the reader sees it: `null` for the reader's own, absent on a comment left
   * before it was recorded (M37). With `author` it names the person whose picture the comment shows, never a guess.
   */
  installation: Schema.optionalKey(Schema.NullOr(Schema.String)),
  text: Schema.String,
  at: Schema.Int,
})
export type TeamComment = typeof TeamComment.Type

const commentText = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(4_000))
const threadRef = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(500)).annotate({
  description: 'A thread id, or its `notre://<owner>/thread/<id>` link (the id a commit trailer carries).',
})

/**
 * Comments live on the thread's owner and travel over federation with the grant that level `team` issues; they never become
 * messages, so the agent loop never reads them.
 */
export const teamComment = defineOperation({
  id: 'team.comment',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Leaves a comment on one of this installation’s threads, or on a teammate’s thread this installation holds a team grant for. The comment is stored on the thread’s owner and never becomes a thread message, so the agent never reads it. Runs only when the person asked.',
  input: Schema.Struct({ thread: threadRef, text: commentText }),
  output: TeamComment,
  error: TeamFailure,
})

export const teamComments = defineOperation({
  id: 'team.comments',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The comments on a thread, oldest first: this installation’s own, or a teammate’s thread it holds a team grant for, read from the owner where they are stored. Never a thread message.',
  input: Schema.Struct({ thread: threadRef }),
  output: Schema.Struct({ comments: Schema.Array(TeamComment) }),
  error: TeamFailure,
})

/**
 * Served to peers: the threads of one team this installation hosts that the caller may see, plus the signed invitations the
 * caller still has to accept. Resource-free and reachable only through the signed federation channel; a caller whose
 * installation is not in the roster is refused.
 */
export const teamPeerFeed = defineOperation({
  id: 'team.peer.feed',
  kind: 'query',
  description:
    'Answers a member installation with the threads of this installation’s that the member may see, and the signed invitations it needs to read them. Internal: member installations call it through the signed federation channel; a caller that is not in the roster gets `forbidden`, and private threads are never listed.',
  input: Schema.Struct({ team }),
  output: Schema.Struct({ rows: Schema.Array(TeamFeedRow), invitations: Schema.Array(Invitation) }),
  error: TeamFailure,
})

/**
 * Served to peers: a signed join request from the installation at `url`, carrying either the code the owner minted or the
 * team a link named. Resource-free and reachable only through the signed federation channel (`peers.ask`). The owner takes
 * the caller's installation did from the verified request, never from this payload.
 */ export const teamPeerJoin = defineOperation({
  id: 'team.peer.join',
  kind: 'mutation',
  description:
    'Answers a member installation joining a team this installation owns: checks the invite code (valid, unexpired, single use) or, without one, that the named team is open, then adds the member, bumps the roster version and answers with the signed roster. Internal: people join with team.join, which calls this, so it runs only when the person asked to join.',
  input: Schema.Struct({
    team: Schema.optionalKey(team).annotate({ description: 'The team a link named; required when no code is presented.' }),
    code: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'The invite code the joiner presents; it also names the team.' }),
    url: HostUrl,
    participant: Participant,
    name: Name,
    person: Schema.optionalKey(Participant),
  }),
  output: SignedRoster,
  error: TeamFailure,
})

/**
 * Served to peers: the signed roster of a team the caller's installation is a member of. Resource-free and reachable only
 * through the signed federation channel; a caller whose installation is not in the roster is refused.
 */
export const teamPeerRoster = defineOperation({
  id: 'team.peer.roster',
  kind: 'query',
  description:
    'Answers a member installation with the signed roster of its team. Internal: member installations call it through the signed federation channel; a caller that is not in the roster gets `forbidden`.',
  input: Schema.Struct({ team }),
  output: SignedRoster,
  error: TeamFailure,
})

/**
 * What an admin of a joined team may ask the owner to do. The owner still decides: it checks the caller installation's
 * role in its current roster and applies the action with the same rules the local operation uses.
 */
export const TeamAdminAction = Schema.Literals(['invite', 'remove', 'promote', 'demote'])
export type TeamAdminAction = typeof TeamAdminAction.Type

/**
 * Served to peers: one roster action an admin of a joined installation asks the owner to apply. Resource-free and
 * reachable only through the signed federation channel; the owner takes the caller's installation did from the verified
 * request, never from this payload, and verifies that installation's role in the roster it currently holds. It re-signs
 * the roster and answers it, or the invite code it minted for `invite`.
 */
export const teamPeerAdmin = defineOperation({
  id: 'team.peer.admin',
  kind: 'mutation',
  description:
    'Applies one roster action for an admin of a team this installation owns: checks the caller installation’s role in the current roster, applies `invite`, `remove`, `promote` or `demote` with the same rules the local operations use, and answers the re-signed roster or the invite code. Internal: people call team.invite and friends on a joined installation, which forwards here; a caller that is not an admin gets `forbidden`. Runs only when an admin asked for the action.',
  input: Schema.Struct({
    team,
    action: TeamAdminAction.annotate({ description: '`invite` mints a code, the other three change the roster in place.' }),
    input: Schema.Json.annotate({ description: 'What the action carries: `{}` or `{ttlMs}` for invite, `{member}` for the rest.' }),
  }),
  output: Schema.Union([TeamInviteCode, SignedRoster]),
  error: TeamFailure,
})

/** What a commit or a link resolves to: this thread, whether this installation holds it, and how to get it. */
export const TeamResolution = Schema.Struct({
  /** The ref as the caller passed it (`HEAD`, a revision, a `notre://` id or a served URL). */
  ref: Schema.String,
  /** The owner-keyed thread id the ref names, or null when the commit has no trailer and the ref is not a link. */
  thread: Schema.NullOr(ResourceId),
  /** `local`: this installation holds it; `held`: a peer does and this installation was granted read access; `none`: neither. */
  access: Schema.Literals(['local', 'held', 'none']),
  title: Schema.NullOr(Schema.String),
  /** What to do when `access` is `none`; null when the thread resolved here. */
  hint: Schema.NullOr(Schema.String),
})
export type TeamResolution = typeof TeamResolution.Type

/**
 * A commit or a link back to its thread. A commit carries the link as the `Notrecode-Thread` trailer a workspace snapshot
 * or integrate stamps; a link is `notre://<owner key>/thread/<id>` itself, or a served UI URL that carries it. Read-only.
 */
export const teamResolve = defineOperation({
  id: 'team.resolve',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Resolves a commit (`notre thread-of <commit>`) or a notrecode thread link (pass the link instead of a commit) to the thread it names: reads the commit description with `jj log -r <ref> -T description`, falling back to `git log -1 --format=%B`, parses the `Notrecode-Thread` trailer the team plugin stamps, and answers whether this installation holds the thread, another installation does, or nothing matches, with the next step. Read-only.',
  input: Schema.Struct({
    ref: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(2_000)).annotate({
      description: 'A revision (`HEAD`, a commit id, a bookmark) or a thread link (`notre://…/thread/…`, or the served UI URL that carries one).',
    }),
    project: Schema.optionalKey(Schema.String).annotate({
      description: 'The project whose commits are read; default: the project this call runs in.',
    }),
  }),
  output: TeamResolution,
  error: TeamFailure,
})

export const operations = [
  teamCreate,
  teamInvite,
  teamJoin,
  teamLink,
  teamList,
  teamPick,
  teamLeave,
  teamRemove,
  teamPromote,
  teamDemote,
  teamRepos,
  teamPolicy,
  teamVisibility,
  teamFeed,
  teamSync,
  teamRecent,
  teamComment,
  teamComments,
  teamPeerJoin,
  teamPeerRoster,
  teamPeerAdmin,
  teamPeerFeed,
  teamResolve,
] as const
