import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { GitCommandFailed, JjCommandFailed } from './command-errors.ts'

/**
 * The version-control history of one repository, for either system: the revision graph a person reads in the VCS graph
 * panel and an agent reads with `vcs.log`, the one revision `vcs.show` details, and the writes the panel offers. Git is
 * the default backend; a jj repository reads through jj when the plugin's jj backend is on (a colocated checkout is
 * then Jujutsu's). Git's uncommitted changes are the revision `@`, as jj's working copy is.
 */

const mutates = 'Writes the repository: runs only when the user asked for it.'

/** The system that owns a repository root. */
export const VcsKind = Schema.Literals(['jj', 'git'])
export type VcsKind = typeof VcsKind.Type

const Root = Schema.optionalKey(
  Schema.Trimmed.check(Schema.isNonEmpty()).annotate({
    description:
      'Absolute path of a repository or any folder inside it. Omit it for the thread’s workspace or project folder (`thread`), else this installation’s workspace root.',
  }),
)
const Thread = Schema.optionalKey(
  Schema.Trimmed.check(Schema.isNonEmpty()).annotate({
    description: 'A thread whose workspace, else whose project folder, is in the repository, when `root` is omitted.',
  }),
)

/** A revision as a caller names it: a jj revset or a git revision, never an option. */
const RevisionRef = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(1_000), Schema.isPattern(/^[^-]/)).annotate({
  description: 'A change id, commit id, bookmark or (jj) revset; `@` is the working copy (git: the uncommitted changes). It cannot start with `-`.',
})

/** A bookmark (jj) or a branch (git) pointing at a revision. `remote` is null for a local one. */
export const VcsRef = Schema.Struct({ name: Schema.String, remote: Schema.NullOr(Schema.String) })
export type VcsRef = typeof VcsRef.Type

/** One lane segment of a graph row: from a lane at the row's top (or node) to a lane at its bottom. */
export const VcsGraphLink = Schema.Struct({
  from: Schema.Int,
  to: Schema.Int,
  /** 0 for the trunk, 1…6 for side branches (`graph-1`…`graph-6`). */
  color: Schema.Int,
  /** The parent is outside the listed revisions: a short fading stub, not a lane. */
  terminal: Schema.Boolean,
})
export type VcsGraphLink = typeof VcsGraphLink.Type

/**
 * A workspace (jj) or worktree (git) whose working copy is a revision, and what to call it: a thread's own workspace is
 * named `thread-<id>`, so it reads its thread's title instead (`label`), and a thread nothing matches leaves the id's
 * short form. `name` is always the workspace's whole name, which a row keeps in its tooltip.
 */
export const VcsWorkspace = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  /** The thread the label came from; null when the name is not a thread workspace, or no thread answered. */
  thread: Schema.NullOr(Schema.String),
})
export type VcsWorkspace = typeof VcsWorkspace.Type

/** Where one revision sits in the graph: its lane and the lanes entering, crossing and leaving its row. */
export const VcsGraphRow = Schema.Struct({
  lane: Schema.Int,
  color: Schema.Int,
  laneCount: Schema.Int,
  incoming: Schema.Array(VcsGraphLink),
  passing: Schema.Array(VcsGraphLink),
  outgoing: Schema.Array(VcsGraphLink),
})
export type VcsGraphRow = typeof VcsGraphRow.Type

export const VcsRevision = Schema.Struct({
  /** The jj change id; the commit id for git, which has no change ids. */
  changeId: Schema.String,
  /** The shortest unique change-id prefix (jj) or the abbreviated commit id (git). */
  shortId: Schema.String,
  /** The start of `shortId` that alone names the revision (jj's shortest unique prefix); empty for git. */
  uniquePrefix: Schema.String,
  commitId: Schema.String,
  /** The description's first line; empty when the revision has none. */
  description: Schema.String,
  /** No content change against its parent: a fresh working copy or a description-only edit. */
  empty: Schema.Boolean,
  author: Schema.String,
  /** Author time, epoch milliseconds. */
  timestamp: Schema.Number,
  /** Parent commit ids, first parent first. */
  parents: Schema.Array(Schema.String),
  bookmarks: Schema.Array(VcsRef),
  tags: Schema.Array(Schema.String),
  /** Workspaces (jj) or worktrees (git) whose working copy is this revision, each with what to call it. */
  workspaces: Schema.Array(VcsWorkspace),
  /** The working copy of the checkout the log was read in (`@`, or git's `HEAD`). */
  workingCopy: Schema.Boolean,
  conflict: Schema.Boolean,
  immutable: Schema.Boolean,
  graph: VcsGraphRow,
})
export type VcsRevision = typeof VcsRevision.Type

/** A revision the panel's chips jump to; `changeId` is null when it is not among the listed revisions. */
export const VcsLandmark = Schema.Struct({
  id: Schema.Literals(['current', 'trunk-remote', 'trunk', 'default']),
  label: Schema.String,
  changeId: Schema.NullOr(Schema.String),
})
export type VcsLandmark = typeof VcsLandmark.Type

/**
 * Which checkout of its repository the graph reads: the repository's own folder (`root`), a jj workspace or a git
 * worktree beside it. `repository` is the main folder either way, `name` the workspace's or the worktree's.
 */
export const VcsCheckout = Schema.Struct({
  kind: Schema.Literals(['root', 'workspace', 'worktree']),
  name: Schema.String,
  repository: Schema.String,
})
export type VcsCheckout = typeof VcsCheckout.Type

/** The root resolved to no jj or git repository: the one next step names the path to pass. */
export class VcsRepositoryNotFound extends Schema.TaggedError<VcsRepositoryNotFound>()('VcsRepositoryNotFound', {
  path: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The operation has no meaning for this system (`vcs.undo`, `vcs.rebase` and the other jj rewrites on git). */
export class VcsUnsupported extends Schema.TaggedError<VcsUnsupported>()('VcsUnsupported', {
  vcs: VcsKind,
  message: Schema.String,
  hint: Schema.String,
}) {}

const VcsError = Schema.Union([VcsRepositoryNotFound, VcsUnsupported, JjCommandFailed, GitCommandFailed])

const Located = { root: Schema.String, vcs: VcsKind }

export const vcsLog = defineOperation({
  id: 'vcs.log',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The revision graph of a jj or git repository, newest first: each revision's change and commit ids, first description line, author, time, parents, bookmarks (remote ones named with their remote), tags, the workspaces whose working copy it is, empty and conflict flags, and its graph lane. Without `revset` it lists what is not on the trunk yet — the working copies and the local bookmarks — plus the trunk's head, and leaves out the revisions the trunk already holds, also the ones the trunk landed under a new commit id (`hideLanded`, on by default; `hideLanded: false` lists the trunk's last revisions and those copies with them). Git reads HEAD, the local branches, the remotes' trunks and every worktree's HEAD, under a first revision `@` \"Uncommitted changes\" when the working tree is dirty. Read-only.",
  input: Schema.Struct({
    root: Root,
    thread: Thread,
    revset: Schema.optionalKey(RevisionRef).annotate({
      description: 'A jj revset, or git revisions separated by spaces (`origin/main..HEAD`). Defaults to the current view described above.',
    }),
    paths: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4_096), Schema.isPattern(/^[^-]/))).check(Schema.isMaxLength(20)),
    ).annotate({
      description: 'Only revisions that changed one of these files or folders (relative to the repository root)',
    }),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 }))).annotate({
      description: 'Most revisions to list; default 200.',
    }),
    hideEmpty: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Leave out revisions that change nothing (a parked `wip`), except the current one and those a bookmark names; default false.',
    }),
    hideLanded: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'Leave out the revisions the trunk already holds: its ancestors (the trunk’s own head stays, and so do the working copies), and on jj the work it landed under a new commit id: a revision whose first description line the trunk holds, or an empty one with no description standing on such revisions only, left out only when every descendant the view lists is left out too (the current working copy stays). Default true; false lists them. Ignored when `revset` names the view.',
    }),
  }),
  output: Schema.Struct({
    ...Located,
    /** The revset or revision range that was read. */
    revset: Schema.String,
    revisions: Schema.Array(VcsRevision),
    /** More revisions matched than `limit` listed. */
    truncated: Schema.Boolean,
    landedHidden: Schema.optionalKey(Schema.Int).annotate({
      description:
        'How many landed revisions the view left out (what `hideLanded: false` would add), the trunk’s ancestors and on jj its landed copies, counted up to one past `limit`; 0 when none were or `revset` named the view.',
    }),
    landmarks: Schema.Array(VcsLandmark),
    checkout: VcsCheckout,
  }),
  error: VcsError,
})

export const VcsFileChange = Schema.Struct({
  path: Schema.String,
  status: Schema.Literals(['added', 'modified', 'deleted', 'renamed', 'copied']),
  /** Lines the revision added and removed in this file; null when the revision's patch was too large to count. */
  additions: Schema.NullOr(Schema.Int),
  deletions: Schema.NullOr(Schema.Int),
})
export type VcsFileChange = typeof VcsFileChange.Type

/** Neither the revision nor its fallback names a revision of the repository (abandoned, garbage-collected, never fetched). */
export class VcsRevisionNotFound extends Schema.TaggedError<VcsRevisionNotFound>()('VcsRevisionNotFound', {
  revision: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export const vcsShow = defineOperation({
  id: 'vcs.show',
  kind: 'query',
  exposure: ['ui'],
  description:
    "One revision of a jj or git repository: its whole description and the files it changed, with each file's status and its added and removed line counts. Read-only.",
  input: Schema.Struct({ root: Root, thread: Thread, revision: RevisionRef }),
  output: Schema.Struct({ ...Located, changeId: Schema.String, commitId: Schema.String, description: Schema.String, files: Schema.Array(VcsFileChange) }),
  error: Schema.Union([...VcsError.members, VcsRevisionNotFound]),
  // A chip asks for any revision-shaped code in a message; "no such revision" answers it, it is not a failure.
  outcomes: ['VcsRevisionNotFound'],
})

const WriteOutput = Schema.Struct({
  ...Located,
  /** What the command printed, trimmed: jj and git report fetches, pushes and undos on stderr. */
  output: Schema.String,
})

export const vcsFetch = defineOperation({
  id: 'vcs.fetch',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Fetches a jj or git repository's remotes (\`jj git fetch\`, \`git fetch\`): remote bookmarks and branches move, local work is untouched. ${mutates}`,
  input: Schema.Struct({
    root: Root,
    thread: Thread,
    remote: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isPattern(/^[^-]/))).annotate({
      description: 'One remote to fetch; default the system’s own default (jj: `git.fetch`, git: the upstream or origin).',
    }),
  }),
  output: WriteOutput,
  error: VcsError,
})

export const vcsPush = defineOperation({
  id: 'vcs.push',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Pushes to a remote (\`jj git push\`, \`git push\`): without \`bookmark\`, jj pushes the tracked bookmarks that moved and git pushes the current branch to its upstream. Never forced. Requires \`confirm: true\`. ${mutates}`,
  input: Schema.Struct({
    root: Root,
    thread: Thread,
    bookmark: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isPattern(/^[^-]/))).annotate({
      description: 'One bookmark (jj) or branch (git) to push.',
    }),
    confirm: Schema.Literal(true).annotate({ description: 'Must be true: everyone with access to the remote sees what is pushed.' }),
  }),
  output: WriteOutput,
  error: VcsError,
})

export const vcsUndo = defineOperation({
  id: 'vcs.undo',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Undoes the last jj operation (\`jj undo\`); \`jj redo\` or the operation log brings it back. Git has no operation log, so a git repository refuses. ${mutates}`,
  input: Schema.Struct({ root: Root, thread: Thread }),
  output: WriteOutput,
  error: VcsError,
})

/** DSH's lazy patch: one revision's unified diff, or one file's, read when a person opens it. */
export const vcsDiff = defineOperation({
  id: 'vcs.diff',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The unified (git-format) patch of one revision of a jj or git repository, or of one file of it (`path`, relative to the root). Bounded: `truncated` says the patch was cut at its first 512 KB. Read-only.',
  input: Schema.Struct({
    root: Root,
    thread: Thread,
    revision: RevisionRef,
    path: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4_096))).annotate({
      description: 'One file, relative to the repository root.',
    }),
  }),
  output: Schema.Struct({ ...Located, patch: Schema.String, truncated: Schema.Boolean }),
  error: VcsError,
})

/** The path is no file of the revision: it did not exist yet, was removed, or names a folder. */
export class VcsPathNotFound extends Schema.TaggedError<VcsPathNotFound>()('VcsPathNotFound', {
  path: Schema.String,
  revision: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const AtRevisionError = Schema.Union([VcsRepositoryNotFound, VcsRevisionNotFound, JjCommandFailed, GitCommandFailed])

const RepoPath = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4_096), Schema.isPattern(/^[^-]/)).annotate({
  description: 'A file, relative to the repository root.',
})

const AtRevision = {
  root: Root,
  thread: Thread,
  revision: RevisionRef,
  fallback: Schema.optionalKey(RevisionRef).annotate({
    description:
      'Read here when `revision` names nothing any more: the commit id beside a jj change id, for a change that was abandoned. A change id survives a rebase, a commit id does not.',
  }),
}

/** The revision a read answered at: the one asked for, or its fallback. */
const Answered = { ...Located, changeId: Schema.String, commitId: Schema.String }

/** A file as a revision held it: what an answer's link opens, the version the answer was written against. */
export const vcsFile = defineOperation({
  id: 'vcs.file',
  kind: 'query',
  exposure: ['ui'],
  description:
    "One file's text as a revision of a jj or git repository held it (`jj file show`, `git show <rev>:<path>`), whatever the working copy holds now. Bounded: a file over 1 MB is `truncated` and a file that is not text is `binary`; either way `text` is empty. Read-only.",
  input: Schema.Struct({ ...AtRevision, path: RepoPath }),
  output: Schema.Struct({ ...Answered, path: Schema.String, text: Schema.String, binary: Schema.Boolean, truncated: Schema.Boolean }),
  error: Schema.Union([AtRevisionError, VcsPathNotFound]),
})

/** Which of some paths were files at a revision: one read for every file a message names. */
export const vcsPaths = defineOperation({
  id: 'vcs.paths',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Which of `paths` were files at a revision of a jj or git repository (`jj file list`, `git ls-tree`): `present` lists them in the order asked; a folder, a path added later or one removed before is left out. Read-only.',
  input: Schema.Struct({ ...AtRevision, paths: Schema.Array(RepoPath).check(Schema.isMinLength(1), Schema.isMaxLength(200)) }),
  output: Schema.Struct({ ...Answered, present: Schema.Array(Schema.String) }),
  error: AtRevisionError,
})

/** A name a bookmark or a tag takes: what jj accepts, never a flag. */
const RefName = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200), Schema.isPattern(/^[^-\s][^\s]*$/)).annotate({
  description: 'A bookmark or tag name, such as `main` or `v1.2`.',
})

const OneRevision = Schema.Struct({ root: Root, thread: Thread, revision: RevisionRef })

/** DSH's Describe…: a revision's whole description, replaced. */
export const vcsDescribe = defineOperation({
  id: 'vcs.describe',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Replaces the description of one jj revision (\`jj describe\`); \`vcs.undo\` reverts it. ${mutates}`,
  input: Schema.Struct({
    root: Root,
    thread: Thread,
    revision: RevisionRef,
    message: Schema.String.check(Schema.isMaxLength(20_000)).annotate({ description: 'The whole new description; an empty one clears it.' }),
  }),
  output: WriteOutput,
  error: VcsError,
})

/** DSH's Edit this change: the working copy moves onto the revision itself. */
export const vcsEdit = defineOperation({
  id: 'vcs.edit',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Makes one jj revision the working copy, so file edits amend it (\`jj edit\`); \`vcs.undo\` moves back. ${mutates}`,
  input: OneRevision,
  output: WriteOutput,
  error: VcsError,
})

/** DSH's New change here: an empty child the working copy moves to. */
export const vcsNew = defineOperation({
  id: 'vcs.new',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Starts an empty jj revision on top of one revision and moves the working copy to it (\`jj new\`). ${mutates}`,
  input: OneRevision,
  output: WriteOutput,
  error: VcsError,
})

/** DSH's Duplicate: a copy of the revision beside it, on the same parents. */
export const vcsDuplicate = defineOperation({
  id: 'vcs.duplicate',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Copies one jj revision onto the same parents (\`jj duplicate\`); the original stays. ${mutates}`,
  input: OneRevision,
  output: WriteOutput,
  error: VcsError,
})

/** DSH's Revert onto @: a new revision that undoes this one's changes, on top of the working copy. */
export const vcsRevert = defineOperation({
  id: 'vcs.revert',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Adds a revision that undoes one revision's changes, on top of the working copy (\`jj revert -o @\`; git: \`git revert --no-edit\`, a commit on HEAD). ${mutates}`,
  input: OneRevision,
  output: WriteOutput,
  error: VcsError,
})

/** DSH's Rebase branch onto… and a dropped revision: what moves is the revision, it with its descendants, or its whole branch. */
export const vcsRebase = defineOperation({
  id: 'vcs.rebase',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Moves jj revisions onto another (\`jj rebase\`): \`revision\` alone (its children stay on its parent), \`source\` it with its descendants, or \`branch\` every revision of its branch not on the destination. Conflicts stay recorded in the revisions. ${mutates}`,
  input: Schema.Struct({
    root: Root,
    thread: Thread,
    revision: RevisionRef,
    onto: RevisionRef,
    what: Schema.optionalKey(Schema.Literals(['revision', 'source', 'branch'])).annotate({ description: 'What moves; default `source`.' }),
  }),
  output: WriteOutput,
  error: VcsError,
})

/** DSH's Set bookmark… and a dropped bookmark: creates the bookmark or moves it, backwards and sideways too. */
export const vcsBookmarkSet = defineOperation({
  id: 'vcs.bookmark.set',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Creates a bookmark (jj) or branch (git) on one revision or moves it there, also backwards or sideways (\`jj bookmark set --allow-backwards\`, \`git branch --force\`). ${mutates}`,
  input: Schema.Struct({ root: Root, thread: Thread, name: RefName, revision: RevisionRef }),
  output: WriteOutput,
  error: VcsError,
})

/** A dropped tag: creates the tag or moves it (`jj tag set --allow-move`). */
export const vcsTagSet = defineOperation({
  id: 'vcs.tag.set',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Creates a tag on one revision or moves it there (\`jj tag set --allow-move\`, \`git tag --force\`). ${mutates}`,
  input: Schema.Struct({ root: Root, thread: Thread, name: RefName, revision: RevisionRef }),
  output: WriteOutput,
  error: VcsError,
})

/** DSH's Abandon…: the revision leaves the history, its children move onto its parent. */
export const vcsAbandon = defineOperation({
  id: 'vcs.abandon',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Abandons one jj revision: it leaves the history and its children move onto its parent (\`jj abandon\`); \`vcs.undo\` brings it back. Requires \`confirm: true\`. ${mutates}`,
  input: Schema.Struct({
    root: Root,
    thread: Thread,
    revision: RevisionRef,
    confirm: Schema.Literal(true).annotate({ description: 'Required: abandoning rewrites the history.' }),
  }),
  output: WriteOutput,
  error: VcsError,
})

export const vcsOperations = [
  vcsLog,
  vcsShow,
  vcsDiff,
  vcsFile,
  vcsPaths,
  vcsFetch,
  vcsPush,
  vcsUndo,
  vcsDescribe,
  vcsEdit,
  vcsNew,
  vcsDuplicate,
  vcsRevert,
  vcsRebase,
  vcsBookmarkSet,
  vcsTagSet,
  vcsAbandon,
] as const
