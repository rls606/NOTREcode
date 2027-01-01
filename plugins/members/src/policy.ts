import type { ApprovalPolicy, BuiltinRole, Invitation, Membership, Org, OrgProject, ProjectRule, Right, ThreadGrant, Visibility } from './contracts.ts'
import { builtinRoles, defaultApprovalPolicy, rights } from './contracts.ts'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'
import { subjectOf } from './subject.ts'

/**
 * The access decision as pure data → verdict, so every rule is unit-testable without a kernel. The plugin loads a
 * `Snapshot` from SQLite, hands it here with the caller and the operation, and turns the result into a guard verdict.
 */

export interface CustomRole {
  readonly org: string
  readonly name: string
  readonly operations: ReadonlyArray<string>
}

export interface ThreadSetting {
  readonly visibility: Visibility
  /** Nobody chose the visibility: the thread is only named here for its grants, approvals or rules. */
  readonly unchosen?: true
  readonly grants: ReadonlyArray<ThreadGrant>
  /** Absent: `everyone` (D39). */
  readonly approvals?: ApprovalPolicy
  /** Absent: its project's rules were never applied; `applied` once; `kept-private`: someone opted out, never again (D71). */
  readonly rules?: 'applied' | 'kept-private'
}

export interface Snapshot {
  readonly orgs: ReadonlyArray<Org>
  readonly memberships: ReadonlyArray<Membership>
  readonly roles: ReadonlyArray<CustomRole>
  readonly projects: ReadonlyArray<OrgProject>
  readonly threads: ReadonlyMap<string, ThreadSetting>
  /** Project rules (D70); absent in a snapshot built before any was stored. */
  readonly rules?: ReadonlyArray<ProjectRule>
}

export const emptySnapshot: Snapshot = { orgs: [], memberships: [], roles: [], projects: [], threads: new Map() }

/** What a guard knows about the thread an operation touches. */
export interface ThreadFacts {
  readonly id: string
  readonly project: string | null
  readonly createdBy: string
  /** The threads it was made from (forked, delegated, handed off…), nearest first; absent for a thread made from none. */
  readonly above?: ReadonlyArray<string>
  /** The way up is not known in full: it breaks off, or is longer than one read follows. */
  readonly aboveUnknown?: true
  /** Of a thread an agent made: the thread it works for, and those above it up to the first a person made. Their people keep it. */
  readonly worksFor?: ReadonlyArray<Pick<ThreadFacts, 'id' | 'createdBy'>>
}

/**
 * Which right each guarded operation needs on the thread it names. An operation listed here gets an admit guard; one
 * with no thread in its input (`threads.create`, `runs.start` without a thread) is checked against the caller's role only.
 */
export const defaultOperationRights = {
  'threads.get': 'read',
  'threads.export': 'read',
  'threads.fork': 'read',
  'threads.tree': 'read',
  'threads.model': 'read',
  'threads.replay': 'read',
  'threads.turns': 'read',
  // What a thread plans, works on and changed: its words as much as its messages are.
  'todos.get': 'read',
  'workstream.thread': 'read',
  'reviews.waiting': 'read',
  'reviews.changes': 'read',
  'reviews.threadDiff': 'read',
  'workspaces.diff': 'read',
  'workspaces.paths': 'read',
  'workspaces.status': 'read',
  'skills.list': 'read',
  'skills.get': 'read',
  'threads.diff': 'read',
  'threads.access': 'read',
  'messages.list': 'read',
  'messages.find': 'read',
  'messages.watch': 'read',
  'presence.get': 'read',
  'agent.context': 'read',
  'agents.ofThread': 'read',
  'agent.events': 'read',
  'agent.children': 'read',
  'agent.onlyReads': 'read',
  'delegation.childThreads': 'read',
  'runs.get': 'read',
  'runs.list': 'read',
  'runs.watch': 'read',
  'runs.timeline': 'read',
  'runs.children': 'read',
  'runs.inspect': 'read',
  // What its agent did, saw and said, its goals and plans. The reads that may leave out the thread, name a goal, a plan
  // or a folder instead, or list over many threads are decided in thread-content.ts and thread-lists.ts.
  'browser.console': 'read',
  'browser.drawn': 'read',
  'browser.network': 'read',
  'browser.screenshot': 'read',
  'browser.snapshot': 'read',
  'browser.status': 'read',
  'browser.tabs': 'read',
  'browser.view': 'read',
  'catchUp.recap': 'read',
  'checkpoints.list': 'read',
  'delegation.callSubagents': 'read',
  'delegation.pageTurnChildren': 'read',
  'delegation.turnChildren': 'read',
  'delegation.threadBackgroundJobs': 'read',
  'delegation.threadSubagents': 'read',
  'goals.watch': 'read',
  'plans.watch': 'read',
  'threads.subscriptionsWatch': 'read',
  'handoff.brief': 'read',
  // What people set together in a thread is read with the thread. The kinds are what plugins declared, of no thread.
  'sharedPanels.get': 'read',
  'sharedPanels.history': 'read',
  'sharedPanels.watch': 'read',
  // Who looks, and where, is seen by everyone who may read the panel; a reader shows where they are too.
  'sharedPanels.look': 'read',
  'sharedPanels.show': 'read',
  'sharedPanels.kinds': 'read',
  // What a page in the thread reported: everyone who reads the thread sees the count.
  'artifacts.pageErrors.get': 'read',
  'thread.pullRequest.list': 'read',
  'prCockpit.threads.pullRequests': 'read',
  'deviceCockpit.accessibility.read': 'read',
  'deviceCockpit.detail.read': 'read',
  'deviceCockpit.eventLog.watch': 'read',
  'deviceCockpit.foreground.watch': 'read',
  'deviceCockpit.screenshot': 'read',
  'turns.summary': 'read',
  'ui.contextCards': 'read',
  'ui.contextCardsLate': 'read',
  'ui.threadBands': 'read',
  'runs.replay': 'read',
  'shareLinks.preview': 'read',
  // Shared drafts: decided on the thread the draft belongs to, resolved through `drafts.get` (a draft linked to no
  // thread is a guest's refusal, never an open document).
  'drafts.get': 'read',
  'drafts.watch': 'read',
  'drafts.cursor': 'read',
  'drafts.update': 'queue',
  'drafts.open': 'queue',
  // Claiming a revision is the first half of a send from the shared composer: whoever may send may claim.
  'drafts.claim': 'queue',
  // The caller's own unsent text on a thread it may read; the operation answers nobody else's.
  'drafts.kept': 'read',
  'drafts.keep': 'read',
  'drafts.keptWatch': 'read',
  'drafts.snapshot': 'manage',
  'drafts.remove': 'manage',
  // Spaces: decided on the scope the space belongs to, resolved through `spaces.scopeOf` (a thread's rights, a project
  // role or the organization role for a team space). A page body is an owned draft, so `drafts.get`/`drafts.update` above
  // decide on the same project. Creating a team space is a role decision: there is no thread grant to carry `manage`.
  'spaces.create': 'queue',
  'spaces.get': 'read',
  'spaces.remove': 'manage',
  'spaces.page.create': 'queue',
  'spaces.page.read': 'read',
  'spaces.page.write': 'queue',
  'spaces.page.append': 'queue',
  'spaces.page.patch': 'queue',
  'spaces.page.history': 'read',
  'spaces.page.restore': 'queue',
  'spaces.page.remove': 'manage',
  'spaces.page.move': 'queue',
  'spaces.page.rename': 'queue',
  'spaces.media.put': 'queue',
  'spaces.search': 'read',
  'spaces.pin': 'queue',
  'spaces.unpin': 'queue',
  'spaces.pins': 'read',
  'spaces.link': 'queue',
  'spaces.watch': 'read',
  // People's comments (multiplayer M7): a commenter reads and comments without sending to the agent.
  'comments.list': 'read',
  'comments.watch': 'read',
  'comments.add': 'comment',
  'comments.resolve': 'comment',
  'comments.edit': 'comment',
  // What a thing a comment names reads as now, asked before the comment is stored: whoever reads the thread may ask.
  // `comments.anchorKinds` names no thread and lists only declarations, so it is not guarded here.
  'comments.anchorAt': 'read',
  // Line comments (multiplayer M14, D53): drafts are the caller's own on the thread, so even listing them is commenting;
  // a viewer has none. Sending them is a message to the agent, so `queue`, on the thread `to` moves them to as well.
  // Sending them to people (M15) adds the comments' discussions, so `comment`, like `comments.add` each one makes.
  'annotations.list': 'comment',
  'annotations.watch': 'comment',
  'annotations.add': 'comment',
  'annotations.update': 'comment',
  'annotations.remove': 'comment',
  'annotations.reveal': 'comment',
  'annotations.send': 'queue',
  'annotations.discuss': 'comment',
  // Read from the thread's messages, so whoever reads those reads its own among them.
  'annotations.sent': 'read',
  'accounts.next': 'read',
  'messages.send': 'queue',
  // A card of suggested tasks is a message in the thread; starting one from it sends a prompt there or starts a thread in
  // its own workspace under it, as `workspaces.startThread` does; what started is read with the thread.
  'delegation.suggestTasks': 'queue',
  'delegation.startSuggested': 'steer',
  'delegation.suggestedState': 'read',
  // A plugin suggestion card is a message in the thread; installing from it is a person's press (plugins.installSuggested).
  'plugins.suggest': 'queue',
  // The thread's message queue (multiplayer M9): a queued message is a send that waits for the turn, and sending one now
  // is a steer or a new turn.
  'agent.queue.list': 'read',
  'agent.queue.find': 'read',
  'agent.queue.add': 'queue',
  'agent.queue.remove': 'queue',
  'agent.queue.move': 'queue',
  'agent.queue.transfer': 'queue',
  // What it plans, when it wakes, its workspace, its asks and its reviews change with the thread. The ones whose input
  // names a trigger, an ask, a review or a queued landing are decided on the thread it belongs to (thread-writes.ts).
  'todos.write': 'steer',
  'fs.write': 'steer',
  'processes.start': 'steer',
  'processes.stop': 'steer',
  'processes.restart': 'steer',
  // What a process prints and is typed is what the thread's tools say and are asked.
  'processes.logs': 'approve',
  'processes.follow': 'approve',
  'processes.input': 'approve',
  'processes.resize': 'approve',
  'triggers.create': 'steer',
  'triggers.update': 'steer',
  'triggers.enable': 'steer',
  'triggers.disable': 'steer',
  'triggers.remove': 'steer',
  'triggers.runNow': 'steer',
  'wake.me': 'steer',
  'workspaces.create': 'steer',
  'workspaces.snapshot': 'steer',
  'workspaces.repairBase': 'steer',
  'workspaces.stack': 'steer',
  'workspaces.stackDrop': 'steer',
  'workspaces.startThread': 'steer',
  'prCockpit.pullRequests.startThread': 'steer',
  'prCockpit.threads.linkPullRequest': 'steer',
  'prCockpit.threads.unlinkPullRequest': 'steer',
  'deviceCockpit.action.run': 'steer',
  'deviceCockpit.close': 'steer',
  // Its viewer may also tap and type on the device, so seeing the live picture needs what acting needs.
  'deviceCockpit.live.ticket': 'steer',
  'deviceCockpit.open': 'steer',
  'workspaces.integrate': 'approve',
  'workspaces.landReady': 'approve',
  'workspaces.landAll': 'approve',
  'workspaces.stackLand': 'approve',
  'workspaces.remove': 'manage',
  'bestof.discard': 'manage',
  'checkpoints.rewind': 'steer',
  'landing.enqueue': 'approve',
  'integrations.enqueue': 'approve',
  'integrations.dismiss': 'approve',
  'integrations.cancel': 'approve',
  'integrations.retry': 'approve',
  'workstream.link': 'steer',
  'workstream.start': 'queue',
  'workstream.unlink': 'steer',
  'workstream.items.move': 'steer',
  'workstream.sync': 'approve',
  'workstream.asks.capture': 'steer',
  'workstream.asks.merge': 'steer',
  'workstream.asks.close': 'steer',
  'workstream.asks.built': 'steer',
  'workstream.asks.subject': 'steer',
  'workstream.asks.export': 'steer',
  'reviews.accept': 'approve',
  'reviews.reject': 'approve',
  'reviews.requestChanges': 'approve',
  'reviews.comment': 'comment',
  'reviews.markViewed': 'read',
  // Its goals, plans, questions, files and tools: work done in the thread. The ones whose input names a goal, a plan, a
  // question, a landing or a folder, or leaves out the calling thread, are decided on the thread it stands for (thread-work.ts).
  'threads.side.open': 'read',
  // The read of the thread inside this operation is the real guard; this right only holds if that read ever changes.
  'threads.side.ask': 'read',
  'notreui.saved.save': 'read',
  'viewer.open': 'read',
  'threads.subscribe': 'read',
  'threads.side.promote': 'queue',
  'animations.save': 'queue',
  'artifacts.put': 'queue',
  'artifacts.copyNamed': 'queue',
  'artifacts.deliver': 'queue',
  'whiteboard.create': 'queue',
  // Opening a board copies its drawing into the shared panel the first time: a write, like drawing.
  'whiteboard.open': 'edit',
  'whiteboard.draw': 'edit',
  'whiteboard.restore': 'edit',
  'whiteboard.update': 'edit',
  'whiteboard.remove': 'manage',
  'drafts.create': 'queue',
  'drafts.append': 'queue',
  'sharedPanels.set': 'edit',
  // The agent's own values in a shared panel: the same right as `sharedPanels.set`.
  'sharedPanels.change': 'edit',
  // An installed plugin's write of a kind it declares, for the person or agent whose call it answers: the same right.
  'sharedPanels.changeAs': 'edit',
  'sharedPanels.undo': 'edit',
  'sharedPanels.revertRun': 'edit',
  'sharedPanels.restore': 'edit',
  'sharedPanels.compact': 'manage',
  // A page's error reports are kept from people who may post in the thread.
  'artifacts.pageErrors.report': 'queue',
  // Posts the page's reports as the person's message: the right to post.
  'artifacts.pageErrors.tell': 'queue',
  // Copies what an older version kept of a card into its shared panels: a write, like `whiteboard.open`.
  'notreui.card.open': 'edit',
  'questions.ask': 'steer',
  'questions.escalate': 'steer',
  'questions.link': 'steer',
  'questions.unlink': 'steer',
  'goals.create': 'steer',
  'goals.block': 'steer',
  'goals.complete': 'steer',
  'goals.extend': 'steer',
  'goals.pause': 'steer',
  'goals.resume': 'steer',
  'goals.update': 'steer',
  'plans.start': 'steer',
  'plans.cancel': 'steer',
  'plans.extend': 'steer',
  'plans.pause': 'steer',
  'plans.resume': 'steer',
  'projectScripts.run': 'steer',
  'bestof.start': 'steer',
  'swarm.start': 'steer',
  'backlog.start': 'steer',
  'backlog.startSelection': 'steer',
  'prSteward.watch': 'steer',
  'prSteward.check': 'steer',
  'prSteward.stop': 'steer',
  'delegation.resolve': 'steer',
  'threads.mute': 'steer',
  'agent.threadRoute': 'steer',
  'agent.external.sessions.wake': 'steer',
  'accounts.useForThread': 'steer',
  'models.route.set': 'steer',
  'context.compact': 'steer',
  'checkpoints.create': 'steer',
  'checks.run': 'steer',
  'runs.fork': 'steer',
  'runs.skip': 'steer',
  'runs.compensate': 'steer',
  'references.attach': 'steer',
  'references.detach': 'steer',
  'browser.navigate': 'steer',
  'browser.click': 'steer',
  'browser.fill': 'steer',
  'browser.close': 'steer',
  'browser.history': 'steer',
  'browser.hold': 'steer',
  'browser.devtools': 'steer',
  'browser.devtools.send': 'steer',
  'browser.input': 'steer',
  'browser.tab': 'steer',
  'browser.viewport': 'steer',
  'chatBridge.catchUp': 'steer',
  'vcs.abandon': 'steer',
  'vcs.abandon.set': 'steer',
  'vcs.bookmark.set': 'steer',
  'vcs.describe': 'steer',
  'vcs.describe.set': 'steer',
  'vcs.duplicate': 'steer',
  'vcs.edit': 'steer',
  'vcs.fetch': 'steer',
  'vcs.new': 'steer',
  'vcs.rebase': 'steer',
  'vcs.revert': 'steer',
  'vcs.tag.set': 'steer',
  'vcs.undo': 'steer',
  // Fetches a pull request into the repository, and lets go of an export a thread holds.
  'vcs.pullRequest.refs': 'steer',
  'vcs.snapshot.release': 'steer',
  'plans.approve': 'approve',
  'plans.reject': 'approve',
  'envelopes.create': 'approve',
  'thread.pullRequest.open': 'approve',
  'prSteward.merge': 'approve',
  'vcs.pullRequest.merge': 'approve',
  'swarm.land': 'approve',
  'landing.closePullRequest': 'approve',
  'landing.drop': 'approve',
  'landing.requeue': 'approve',
  'vcs.push': 'approve',
  'threads.setProject': 'manage',
  'threads.delete': 'manage',
  'runs.prune': 'manage',
  'chatBridge.bind': 'manage',
  'chatBridge.move': 'manage',
  'chatBridge.unbind': 'manage',
  'chatBridge.route': 'manage',
  'chatBridge.pause': 'manage',
  'chatBridge.resume': 'manage',
  'hosting.export': 'manage',
  'agent.queue.send': 'steer',
  'agent.queue.sendAll': 'steer',
  'agent.queue.pause': 'steer',
  'agent.queue.resume': 'steer',
  'threads.create': 'queue',
  // Health also checks health.list for both thread actions and threads.get for each link.
  // health.threads has no separate role requirement, just like health.list.
  'health.startThread': 'queue',
  'threads.createTemporary': 'queue',
  // A failed run's next step: it starts a thread, and the thread is judged as the person who pressed, by threads.create's own project rule.
  'agent.startNewThread': 'steer',
  'agent.run': 'steer',
  // Its own start asks for `steer` again: someone who may only post still leaves the message, as two calls did.
  'agent.prompt': 'queue',
  'agent.steer': 'steer',
  'agent.steer.deliver': 'steer',
  'agent.interrupt': 'steer',
  'agent.backgroundCommands': 'read',
  'agent.stopBackgroundCommand': 'steer',
  'agent.mode': 'steer',
  'agent.delegate': 'steer',
  'agent.timeLimit': 'steer',
  'threads.handoff': 'steer',
  'advisor.ask': 'steer',
  'runs.start': 'steer',
  'runs.stop': 'steer',
  'runs.pause': 'steer',
  'runs.resume': 'steer',
  'runs.retry': 'steer',
  // A failed run's next step: the compaction spends model tokens and runs the run again, as runs.retry and agent.run do.
  'agent.compactAndContinue': 'steer',
  'runs.signal': 'steer',
  'runs.approve': 'approve',
  'runs.reject': 'approve',
  'runs.decideMany': 'approve',
  'agent.plan.approve': 'approve',
  'threads.rename': 'manage',
  // It renames the thread, so it needs what a rename needs.
  'threads.generateTitle': 'manage',
  'threads.archive': 'manage',
  'threads.unarchive': 'manage',
  'threads.link': 'manage',
  'threads.share': 'manage',
  'threads.unshare': 'manage',
  // Who must approve another person's agent changes is part of sharing the thread (D48).
  'threads.approvals.set': 'manage',
  // Handing a federation capability on a thread to another installation is sharing it.
  'capabilities.grant': 'manage',
  // A public page (multiplayer M23) hands the thread to anyone holding the link or the file: wider than any share, so
  // the creator rule applies too. Preview only reads; share-links' own `publicPages` may narrow this further (D60).
  'shareLinks.create': 'manage',
  'shareLinks.summarize': 'manage',
  'shareLinks.download': 'manage',
  // Portals: its own operations decide on the portal's thread through `threads.access`, with these rights. The ones whose
  // input names a portal rather than a thread (close, extend, ticket, link, connect) are also allowed through the
  // members guard's admit check (access.ts `resolvesOwnThread`), so a guest's ticket or a paired device's channel is
  // decided by the portal, one lookup later, instead of being refused for naming no thread.
  'portals.open': 'manage',
  'portals.close': 'manage',
  'portals.extend': 'manage',
  'portals.audit': 'manage',
  'portals.list': 'read',
  'portals.ticket': 'read',
  'portals.link': 'read',
  'portals.connect': 'read',
  // Letting a bridged chat thread's posters in (multiplayer M45, D116) shares the thread with each of them, so it is
  // decided like sharing: `manage`, and the creator rule below. Turning it off is the same switch.
  'chatBridge.guests': 'manage',
  'chatBridge.approveGuest': 'manage',
  'chatBridge.denyGuest': 'manage',
  // A links-mode verdict rewrites the link's entry file and a plan writes `plans/inbox/` in the project (M50): work on
  // the thread the link was posted in, so who may queue work there decides, never a viewer or another thread's guest.
  'chatBridge.links.verdict': 'queue',
  'chatBridge.links.plan': 'queue',
} satisfies Readonly<Record<string, Right>>

/**
 * A viewer reads; a commenter also comments; a member may also send, steer and approve but shares or unshares only the threads it created; owners and admins may do everything. Lists and feeds (`threads.list`,
 * `threads.watch`, …) are filtered per thread instead, and administrative operations check `owner`/`admin` themselves.
 */
const operationsNeeding = (needed: ReadonlyArray<Right>) =>
  Object.entries(defaultOperationRights)
    .filter(([, right]) => needed.includes(right))
    .map(([operation]) => operation)
/** A member shares, unshares, publishes or hands a capability only on threads it created (the creator rule), never by role. */
const sharingOperations = new Set([
  'sharedPanels.compact',
  'threads.share',
  'threads.unshare',
  'threads.approvals.set',
  'capabilities.grant',
  'shareLinks.create',
  'shareLinks.summarize',
  'shareLinks.download',
  'chatBridge.guests',
  'chatBridge.approveGuest',
  'chatBridge.denyGuest',
  // A chat channel or another installation gets the thread itself.
  'chatBridge.bind',
  'chatBridge.move',
  'hosting.export',
])

/** A friend with `members.friendAgents` on: everything a friend reads and comments, plus starting and steering agents, never sharing. */
const friendAgentPatterns = operationsNeeding(['read', 'comment', 'queue', 'steer']).filter(operation => !sharingOperations.has(operation))

const builtinPatterns = {
  owner: ['*'],
  admin: ['*'],
  member: Object.keys(defaultOperationRights).filter(operation => !sharingOperations.has(operation)),
  friend: operationsNeeding(['read', 'comment']),
  commenter: operationsNeeding(['read', 'comment']),
  viewer: operationsNeeding(['read']),
} satisfies Readonly<Record<BuiltinRole, ReadonlyArray<string>>>

const isBuiltinRole = (role: string): role is BuiltinRole => builtinRoles.some(name => name === role)

/**
 * An invitation someone may still accept: a use left, not revoked, not past its expiry. While one is open it promises its
 * role, so `orgs.roles.remove` keeps that role (M52 review).
 */
const openInvitation = (invitation: Pick<Invitation, 'uses' | 'maxUses' | 'revokedAt' | 'expiresAt'>, at: number) =>
  invitation.uses < invitation.maxUses && invitation.revokedAt === null && invitation.expiresAt > at

/** `*`, an exact id, or `prefix.*`. */
const matches = (pattern: string, operation: string) =>
  pattern === '*' || pattern === operation || (pattern.endsWith('.*') && operation.startsWith(pattern.slice(0, -1)))

/**
 * The invite ids no grant pattern may name. `chat` was once meant as the chat-bridge's guest prefix; chat guests are
 * `bridge:<platform>:<user>` now (one scheme, M50), and the id stays reserved so no invitation's `guest:chat:*` could
 * ever read as a share to every chat poster — anyone posting in an open channel, spending the owner's tokens.
 */
const reservedInviteIds: ReadonlySet<string> = new Set(['chat'])

/** The one grant pattern a caller may use: an invitation's guests, never a bare wildcard and never a reserved id. */
const guestGrantPattern = /^guest:([a-z0-9_]+):\*$/

const inviteIdOf = (grant: string) => guestGrantPattern.exec(grant)?.[1]

const isGuestGrantPattern = (grant: string) => {
  const inviteId = inviteIdOf(grant)
  return inviteId !== undefined && !reservedInviteIds.has(inviteId)
}

/** Whether a thread grant names the subject: exactly, or one invitation's guests through `guest:<inviteId>:*`. */
const grantMatches = (grant: string, subject: string) => grant === subject || (isGuestGrantPattern(grant) && subject.startsWith(grant.slice(0, -1)))

/** An organization grant (`org:<id>`, a project rule's or a share with a team) names every member of that organization. */
const orgOfGrant = (grant: string) => (grant.startsWith('org:') ? grant.slice(4) : undefined)

/**
 * Whether a thread grant holds for a person: it names them, or it names an organization they are a member of. A guest is
 * never reached through an organization grant.
 */
const grantHolds = (snapshot: Snapshot, grant: string, subject: string) => {
  if (grantMatches(grant, subject)) return true
  const org = orgOfGrant(grant)
  return org !== undefined && !isGuestSubject(subject) && snapshot.memberships.some(row => row.org === org && row.participant === subject)
}

/**
 * Membership is on once people made an organization. A team's organization (M39, D104) never turns it on: joining a team
 * must not start refusing this installation's threads to the people who used them before.
 */
const enforced = (snapshot: Snapshot) => snapshot.orgs.some(org => org.team === undefined)

/** The organizations that mirror a team: their members follow a signed roster, never an edit here. */
const teamOrgs = (snapshot: Snapshot): ReadonlySet<string> => new Set(snapshot.orgs.flatMap(org => (org.team === undefined ? [] : [org.id])))

/**
 * The organization a project's threads belong to: the one that claimed the project, else the default one. A team's
 * organization holds a project only when someone claimed it there; it is never the fallback.
 */
const orgOf = (snapshot: Snapshot, project: string | null): Org | undefined => {
  const claimed = project === null ? undefined : snapshot.projects.find(entry => entry.project === project)
  return (
    snapshot.orgs.find(org => org.id === claimed?.org) ??
    snapshot.orgs.find(org => org.isDefault && org.team === undefined) ??
    snapshot.orgs.find(org => org.team === undefined)
  )
}

/** A project role overrides the organization role in that project. */
const membershipOf = (snapshot: Snapshot, options: { readonly org: string; readonly subject: string; readonly project: string | null }) => {
  const rows = snapshot.memberships.filter(row => row.org === options.org && row.participant === options.subject)
  return rows.find(row => options.project !== null && row.project === options.project) ?? rows.find(row => row.project === null)
}

const patternsOf = (
  snapshot: Snapshot,
  options: { readonly org: string; readonly role: string; readonly friendAgents?: boolean | 'walled' | undefined },
): ReadonlyArray<string> =>
  options.role === 'friend' && options.friendAgents === true
    ? friendAgentPatterns
    : isBuiltinRole(options.role)
      ? builtinPatterns[options.role]
      : (snapshot.roles.find(role => role.org === options.org && role.name === options.role)?.operations ?? [])

const isAdminRole = (role: string | undefined) => role === 'owner' || role === 'admin'

const owners = (snapshot: Snapshot, org: string) => snapshot.memberships.filter(row => row.org === org && row.role === 'owner' && row.project === null)

export type Decision = { readonly allowed: true } | { readonly allowed: false; readonly reason: string }

const allow: Decision = { allowed: true }
const deny = (reason: string): Decision => ({ allowed: false, reason })

/** What a guest is told of any thread its invitation does not open to it: one answer, with what to do next. */
const guestRefused = (options: { readonly subject: string; readonly right: Right | undefined }): Decision & { readonly allowed: false } => ({
  allowed: false,
  reason: `guest ${options.subject} has no ${options.right ?? 'access'} grant on that thread; ask the person who invited you for a new invitation with that right`,
})

export interface DecideOptions {
  readonly snapshot: Snapshot
  readonly subject: string
  /** Participant ids that own the installation (the configured local participant): allowed everything. */
  readonly installationOwners: ReadonlySet<string>
  readonly operation: string
  readonly right: Right | undefined
  readonly thread: ThreadFacts | undefined
  /** The project of a call without a thread (`threads.create { project }`, the invocation's scope). */
  readonly project: string | null
  readonly defaultVisibility: Visibility
  /**
   * `members.friendAgents`: whether a friend may start and steer agents (off: it reads and comments only). `walled`: the
   * setting is on but no sandbox confines a friend's shell yet, so a friend still reads and comments only and the refusal
   * of an agent call says why (plans/work/instance-invites.md, the strict machine wall).
   */
  readonly friendAgents?: boolean | 'walled'
}

/** The way out of the strict machine wall, in a person's words: the setting that confines a friend's shell. */
export const friendWallHint =
  'friends start agents only once the OS sandbox keeps a shell away from this installation’s home, its tokens and the provider sign-ins, and today’s `tools.sandbox` enforce mode still lets a shell read them; until then friends read and comment, and their agents run on their own installation'

/** Why a friend reads and comments only while the owner keeps friend agents off, and the owner's way to change it. */
export const friendAgentsOffHint =
  'friend agents are off on this installation, so friends read and comment only; the owner turns them on with `notre config set members.friendAgents true` (their agents then still wait for a sandbox that confines a friend’s shell)'

/** Whether any thread is private: by the default, or because somebody chose it. */
const keepsPrivate = (options: { readonly snapshot: Snapshot; readonly defaultVisibility: Visibility }): boolean =>
  options.defaultVisibility === 'private' || options.snapshot.threads.values().some(setting => setting.visibility === 'private' && setting.unchosen !== true)

const chosenFor = (snapshot: Snapshot, thread: string): ThreadSetting | undefined => {
  const setting = snapshot.threads.get(thread)
  return setting === undefined || setting.unchosen === true ? undefined : setting
}

/** Whether a changed setting may open the threads below this one, which follow it while nobody chose for them. */
const opensBelow = (options: { readonly before: Snapshot; readonly after: Snapshot; readonly thread: string }): boolean => {
  const before = chosenFor(options.before, options.thread)?.visibility
  const after = chosenFor(options.after, options.thread)?.visibility

  return before !== after && after !== 'private'
}

const settingOf = (options: { readonly snapshot: Snapshot; readonly thread: ThreadFacts; readonly defaultVisibility: Visibility }): ThreadSetting => {
  const chosen = (thread: string) => chosenFor(options.snapshot, thread)
  const own = chosen(options.thread.id)
  if (own !== undefined) return own
  const named: ThreadSetting = { grants: [], ...options.snapshot.threads.get(options.thread.id), visibility: options.defaultVisibility, unchosen: true }
  // It holds what the thread above it says: while nobody chose for it, it is as private as the nearest one chosen.
  const source = options.thread.above?.map(chosen).find(setting => setting !== undefined)
  // What is not known above it counts as private.
  const kept = source === undefined ? options.thread.aboveUnknown === true : source.visibility === 'private'
  if (!kept) return named

  // A project rule shares new threads of the project, not what a thread kept private leads to.
  return { ...named, visibility: 'private', grants: named.grants.filter(grant => grant.via !== 'project-rule') }
}

/** Whether granted rights hold one right: `queue` also edits the shared panels, `edit` alone never sends a message. */
const covers = (granted: ReadonlyArray<Right>, right: Right) => granted.includes(right) || (right === 'edit' && granted.includes('queue'))

/**
 * The rule, in order: a guest is decided by its invitation's grant on the thread it names — with or without an
 * organization, and only there — so a browser joiner never inherits the open single-user behavior; no organization →
 * allowed (today's single-user behavior); installation owner → allowed;
 * owner or admin of the thread's organization → allowed; a member who created the thread → allowed; an explicit grant
 * of the needed right → allowed (also for a non-member guest), except that a friend's grant only opens a private thread
 * and their role still decides; a private thread → refused; not a member → refused;
 * otherwise the member's role decides by operation pattern.
 */
const decide = (options: DecideOptions): Decision => {
  const compact = options.operation === 'sharedPanels.compact'
  const ownerOnly = 'Ask the thread creator or an administrator to compact panel history.'
  if (isGuestSubject(options.subject)) {
    if (compact) return deny(ownerOnly)
    if (options.thread === undefined)
      return deny(`a guest acts only on the thread it was invited to, and ${options.operation} names none; ask for a new invitation to that thread`)
    const right = options.right
    const setting = settingOf({ snapshot: options.snapshot, thread: options.thread, defaultVisibility: options.defaultVisibility })
    if (right !== undefined && setting.grants.some(grant => grantMatches(grant.participant, options.subject) && covers(grant.rights, right))) return allow
    return guestRefused({ subject: options.subject, right })
  }
  if (!enforced(options.snapshot) || options.installationOwners.has(options.subject)) return allow
  const project = options.thread === undefined ? options.project : options.thread.project
  const org = orgOf(options.snapshot, project)
  if (org === undefined) return allow
  const membership = membershipOf(options.snapshot, { org: org.id, subject: options.subject, project })
  if (isAdminRole(membership?.role)) return allow
  // A delegated manage grant does not transfer ownership of history.
  if (compact && (!membership || options.thread?.createdBy !== options.subject)) return deny(ownerOnly)
  if (options.thread !== undefined) {
    // The creator rule: a friend never holds the creator powers (share, unshare, approval policy, share links, export).
    if (membership !== undefined && membership.role !== 'friend' && options.thread.createdBy === options.subject) return allow
    const setting = settingOf({ snapshot: options.snapshot, thread: options.thread, defaultVisibility: options.defaultVisibility })
    const right = options.right
    const granted = (grants: ReadonlyArray<ThreadGrant>) =>
      right !== undefined && grants.some(grant => grantHolds(options.snapshot, grant.participant, options.subject) && covers(grant.rights, right))
    const held = granted(setting.grants)
    // A grant lets a friend past a private thread, never past the friend ceiling: their role decides the operation below,
    // so a shared thread's queue grant starts no agent while the wall is up, and no grant makes a friend approve or share.
    if (held && membership?.role !== 'friend') return allow
    // The people of the thread an agent made it for are not shut out of it while nobody chose for it; their role still decides, below.
    const theirs = (options.thread.worksFor ?? []).some(
      thread => thread.createdBy === options.subject || granted(options.snapshot.threads.get(thread.id)?.grants ?? []),
    )
    if (!held && setting.visibility === 'private' && !(setting.unchosen === true && theirs))
      return deny(
        `thread ${options.thread.id} is private and ${options.subject} has no ${right ?? 'access'} grant on it; ask its creator or an admin of ${org.id} to run \`notre threads share ${options.thread.id} --with ${options.subject}\``,
      )
  }
  if (membership === undefined)
    return deny(
      `${options.subject} is not a member of organization ${org.id}${project === null ? '' : ` (project ${project})`}; ask an owner or admin to run \`notre members add ${org.id} ${options.subject} --role member\` or to send an invitation (\`notre members invite ${org.id}\`)`,
    )
  if (
    patternsOf(options.snapshot, { org: org.id, role: membership.role, friendAgents: options.friendAgents }).some(pattern =>
      matches(pattern, options.operation),
    )
  )
    return allow
  if (membership.role === 'friend' && options.friendAgents !== true && friendAgentPatterns.some(pattern => matches(pattern, options.operation)))
    return deny(
      options.friendAgents === 'walled'
        ? `${options.subject} may not run ${options.operation} yet: ${friendWallHint}`
        : `${options.subject} may not run ${options.operation}: ${friendAgentsOffHint}`,
    )
  return deny(
    `role ${membership.role} in ${org.id} does not allow ${options.operation}; ask an owner or admin to change the role (\`notre members update ${org.id} ${options.subject} --role member\`) or to grant ${options.right ?? 'it'} on the thread`,
  )
}

/** Every right the subject holds on one thread, for `threads.access`. */
const threadRights = (options: Omit<DecideOptions, 'operation' | 'right' | 'project'> & { readonly thread: ThreadFacts }): ReadonlyArray<Right> =>
  rights.filter(right =>
    Object.entries(defaultOperationRights).some(
      ([operation, needed]) => needed === right && decide({ ...options, operation, right, project: options.thread.project }).allowed,
    ),
  )

/** The thread's approval policy (D48): what `threads.approvals.set` stored, else the installation's default (D39). */
const approvalPolicyOf = (options: {
  readonly snapshot: Snapshot
  readonly thread: ThreadFacts
  readonly defaultVisibility: Visibility
  readonly defaultApprovals?: ApprovalPolicy
}): ApprovalPolicy => settingOf(options).approvals ?? options.defaultApprovals ?? defaultApprovalPolicy

/**
 * Whether an agent's workspace change in a turn `subject` started must be approved first (D48). The sharer — the
 * installation owner or the thread's creator — never is: they keep the access they have locally. Everyone else follows
 * the thread's policy; under `by-role` a person who may approve on the thread is not asked to approve their own turn.
 */
const asksApproval = (
  options: Omit<DecideOptions, 'operation' | 'right' | 'project'> & { readonly thread: ThreadFacts; readonly defaultApprovals?: ApprovalPolicy },
): boolean => {
  const org = orgOf(options.snapshot, options.thread.project)
  const membership = org === undefined ? undefined : membershipOf(options.snapshot, { org: org.id, subject: options.subject, project: options.thread.project })
  if (options.installationOwners.has(options.subject) || (options.thread.createdBy === options.subject && membership?.role !== 'friend')) return false
  const policy = approvalPolicyOf(options)
  if (policy === 'nobody') return false
  if (policy === 'everyone') return true
  return !decide({ ...options, operation: 'runs.approve', right: 'approve', project: options.thread.project }).allowed
}

/**
 * The role an administrative call acts with in an organization. A team's organization (M39, D104) answers none (M43): its
 * roles come from a roster another installation signs, so being a team's owner or admin there must never pass for owning
 * or administering anything here (candidates, hiring, join requests); the roster's own commands manage the team.
 */
const roleIn = (options: { readonly snapshot: Snapshot; readonly org: string; readonly subject: string }) =>
  teamOrgs(options.snapshot).has(options.org) ? undefined : membershipOf(options.snapshot, { org: options.org, subject: options.subject, project: null })?.role

/** Who `from` reports to, then who that one reports to, up the organization-wide lines; stops at a repeat so a bad row cannot loop. */
const reportingChain = (options: {
  readonly snapshot: Snapshot
  readonly org: string
  readonly from: string
  readonly seen?: ReadonlyArray<string>
}): ReadonlyArray<string> => {
  const seen = [...(options.seen ?? []), options.from]
  const next = options.snapshot.memberships.find(row => row.org === options.org && row.participant === options.from && row.project === null)?.reportsTo ?? null
  return next === null || seen.includes(next) ? seen : reportingChain({ snapshot: options.snapshot, org: options.org, from: next, seen })
}

/** A person this installation has no account for: a guest, or someone another installation vouches for. */
interface Subject {
  readonly id: string
  readonly outside: boolean
}

/** Whether `writer` holds every role right `reader` holds, organization by organization and project by project. */
const rolesCover = (options: { readonly snapshot: Snapshot; readonly writer: string; readonly reader: string }) => {
  const { snapshot, writer, reader } = options
  const theirs = snapshot.memberships.filter(row => row.participant === reader || row.participant === writer)

  return theirs.every(({ org, project }) => {
    const held = membershipOf(snapshot, { org, subject: reader, project })?.role
    const own = membershipOf(snapshot, { org, subject: writer, project })?.role
    if (held === undefined || held === own || own === 'owner') return true
    if (isAdminRole(held) || own === undefined) return false
    const patterns = patternsOf(snapshot, { org, role: own })

    return (
      own === 'admin' || patternsOf(snapshot, { org, role: held }).every(needed => patterns.some(pattern => pattern === needed || matches(pattern, needed)))
    )
  })
}

/**
 * Whether what `writer` writes may join a turn that runs for `reader` (owner 2026-12-26): only when the writer may do
 * all the reader may, on the thread and by role, since the turn acts for the reader. `reader` undefined is a turn that
 * runs for no person, which nothing narrows. Someone from outside never covers someone from here.
 */
const joinsTurnOf = (options: {
  readonly snapshot: Snapshot
  readonly writer: Subject
  readonly reader: Subject | undefined
  readonly installationOwners: ReadonlySet<string>
  readonly thread: ThreadFacts
  readonly defaultVisibility: Visibility
  readonly defaultApprovals?: ApprovalPolicy
  readonly friendAgents?: boolean
}): boolean => {
  const { snapshot, writer, reader, installationOwners } = options
  if (installationOwners.has(writer.id) || (!writer.outside && !enforced(snapshot))) return true
  if (reader === undefined || installationOwners.has(reader.id) || (writer.outside && !reader.outside)) return false
  if (asksApproval({ ...options, subject: writer.id }) && !asksApproval({ ...options, subject: reader.id })) return false
  const setting = settingOf(options)
  // Someone from outside holds what was shared with them and nothing else, whatever this installation leaves open.
  const held = (subject: Subject): ReadonlyArray<Right> =>
    subject.outside
      ? setting.grants.filter(grant => grantMatches(grant.participant, subject.id)).flatMap(grant => grant.rights)
      : threadRights({ ...options, subject: subject.id })
  const own = held(writer)

  return held(reader).every(right => own.includes(right)) && rolesCover({ snapshot, writer: writer.id, reader: reader.id })
}

export const Policy = {
  subjectOf,
  enforced,
  teamOrgs,
  orgOf,
  membershipOf,
  reportingChain,
  patternsOf,
  isAdminRole,
  isBuiltinRole,
  openInvitation,
  builtinPatterns,
  owners,
  matches,
  /**
   * A browser joiner of one invitation (`guest:<inviteId>:<n>`, numbered per use, minted only by `web.guestSignIn`), or a
   * person posting in a chat thread bridged to a notrecode thread (`bridge:<platform>:<user>`, multiplayer M45, D116).
   * Both hold only their exact grant on the thread they were admitted to, even where no organization is enforced: a
   * bridged person reached the thread through an open channel, not through an account the owner trusts.
   */
  isGuest: isGuestSubject,
  guestRefused,
  isGuestGrantPattern,
  grantMatches,
  grantHolds,
  orgOfGrant,
  decide,
  threadRights,
  roleIn,
  settingOf,
  keepsPrivate,
  opensBelow,
  approvalPolicyOf,
  asksApproval,
  joinsTurnOf,
}
