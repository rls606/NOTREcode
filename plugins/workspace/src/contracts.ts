import { defineOperation } from '@notrecode/kernel/operation'
import { Thread, ThreadNotFound, ThreadProjectUnavailable, ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { Schema } from 'effect'
import { GitCommandFailed, JjCommandFailed } from './command-errors.ts'
import { threadPullRequestList, threadPullRequestOpen } from './pull-request-contracts.ts'
import { Trailer } from './trailers.ts'
import { cloneOperations } from './clone-contracts.ts'
import { VcsFileChange, vcsOperations } from './vcs-contracts.ts'

export { GitCommandFailed, JjCommandFailed } from './command-errors.ts'
// The VCS graph's one read, for a plugin that validates a packet against the live tip (the swarm's base).
export { vcsDiff, vcsLog, vcsShow } from './vcs-contracts.ts'

const mutates = 'Mutates the project repository: runs only when the user asked for this change.'

const ThreadId = Schema.String.annotate({ description: 'The thread this workspace is isolated for.' })
const RevisionName = Schema.Trimmed.check(Schema.isNonEmpty())
const SnapshotMessage = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(2000)).annotate({ description: 'Description for the snapshot revision.' })

export { baseBookmarkName, localBaseBookmark } from './base.ts'

/**
 * Git-style trailers appended to the description a snapshot or an integrate writes. Opt-in: without the field the
 * description is stored verbatim. A trailer already present with the same key is replaced, so two integrations keep one
 * line, and no commit message is ever built from caller-controlled data beyond these lines.
 */
const Trailers = Schema.optionalKey(Schema.Array(Trailer).check(Schema.isMaxLength(16))).annotate({
  description:
    'Git-style trailers to append to the commit description, for example `[{ key: "Notrecode-Thread", value: "notre://k/thread/t" }]`. Idempotent: a trailer already present is replaced, never duplicated.',
})

/** The version control system of one member repository. */
export const RepoVcs = Schema.Literals(['jj', 'git'])
export type RepoVcs = typeof RepoVcs.Type

/**
 * `member`: a repository the thread may change and integrate. `submodule`: a nested repository inside a git
 * superproject; its commits land through the superproject's gitlink, so it is never integrated on its own.
 */
export const RepoRole = Schema.Literals(['member', 'submodule'])
export type RepoRole = typeof RepoRole.Type

/** One repository of a multi-repo workspace: its own worktree inside the thread workspace, on the thread's branch. */
export const WorkspaceRepo = Schema.Struct({
  /** Path-safe label, unique in the workspace, and the directory name under a multi-repo workspace root. */
  name: Schema.String,
  /** Absolute path of the member repository the worktree was added from. */
  project: Schema.String,
  /** Absolute path of this repository's worktree or JJ workspace. */
  path: Schema.String,
  vcs: RepoVcs,
  /** The revision or branch this repository started from. */
  base: Schema.String,
  role: RepoRole,
})
export type WorkspaceRepo = typeof WorkspaceRepo.Type

/** The workspace as a whole: one vcs for a single-repo project, `multi` when it branches several repositories. */
const WorkspaceVcs = Schema.Literals(['jj', 'git', 'multi'])
type WorkspaceVcs = typeof WorkspaceVcs.Type

/** One repository of a project: a jj or git repository a thread workspace will branch. */
const ProjectRepo = Schema.Struct({
  name: Schema.String,
  /** Absolute path of the repository root (or, for a project path inside a repository, the path given). */
  project: Schema.String,
  vcs: RepoVcs,
  role: RepoRole,
  /** The revision a workspace starts from when it is not the project's base (a submodule's pinned commit). */
  base: Schema.NullOr(Schema.String),
})
type ProjectRepo = typeof ProjectRepo.Type

/**
 * A project and the repositories a thread workspace branches. A single-repo project is one entry, exactly as before; a
 * multi-repo project is an explicit set (a folder of repositories, a .code-workspace file, or a git repository with
 * submodules).
 */
export const Project = Schema.Struct({
  /** Absolute path of the project: a repository, a folder of repositories, or a .code-workspace file. */
  root: Schema.String,
  kind: Schema.Literals(['single', 'multi']),
  /** How the set was found. */
  source: Schema.Literals(['repo', 'folder', 'code-workspace', 'submodules']),
  repos: Schema.Array(ProjectRepo),
  /** `.code-workspace` folders that are not repositories: reported, never branched. */
  skipped: Schema.Array(Schema.String),
})
export type Project = typeof Project.Type

/** One thread workspace as recorded when it was created. `thread` scopes the tools that run inside it. */
export const Workspace = Schema.Struct({
  thread: Schema.String,
  /** Absolute path of the project the workspace was added from (a repository, a folder of repositories, or a .code-workspace file). */
  project: Schema.String,
  /** The workspace name: `thread-<id>` (a JJ workspace name per repository in a multi-repo project). */
  name: Schema.String,
  /**
   * Absolute path of the workspace directory, and the root every file and shell tool resolves against. A multi-repo
   * workspace holds one directory per member repository under it.
   */
  path: Schema.String,
  /** The revision the workspace branched from (`workspaces.snapshot` and `workspaces.integrate` name it). */
  base: Schema.String,
  vcs: WorkspaceVcs,
  createdAt: Schema.Number,
  /**
   * The member repositories of a multi-repo workspace. Empty for a single-repo project, which the fields above describe
   * (a single-repo workspace pays no extra query and no extra row).
   */
  repos: Schema.Array(WorkspaceRepo),
})
export type Workspace = typeof Workspace.Type

/**
 * Every repository of a workspace, including the single-repo case: one entry made from the workspace's own fields. This
 * keeps consumers uniform without a query for a project that spans one repository.
 */
export const workspaceRepos = (workspace: Workspace): ReadonlyArray<WorkspaceRepo> =>
  workspace.repos.length > 0
    ? workspace.repos
    : [
        {
          name:
            workspace.project
              .split('/')
              .filter(part => part.length > 0)
              .at(-1) ?? 'repo',
          project: workspace.project,
          path: workspace.path,
          vcs: workspace.vcs === 'multi' ? 'git' : workspace.vcs,
          base: workspace.base,
          role: 'member',
        },
      ]

/** One revision's diff size against its parent: files touched and lines added and removed. */
const RevisionStats = Schema.Struct({
  files: Schema.Int,
  additions: Schema.Int,
  deletions: Schema.Int,
})

export const Revision = Schema.Struct({
  changeId: Schema.String,
  commitId: Schema.String,
  description: Schema.String,
  conflicted: Schema.Boolean,
  /** No content change against its parent: a fresh working copy or a description-only edit. */
  empty: Schema.Boolean,
  /** What the revision changed against its parent, when the VCS was asked for it (`workspaces.status` asks). */
  stats: Schema.optionalKey(RevisionStats),
})
export type Revision = typeof Revision.Type

export class WorkspaceNotFound extends Schema.TaggedError<WorkspaceNotFound>()('WorkspaceNotFound', {
  thread: Schema.String,
  hint: Schema.String,
}) {}

export class WorkspaceExists extends Schema.TaggedError<WorkspaceExists>()('WorkspaceExists', {
  thread: Schema.String,
  path: Schema.String,
  hint: Schema.String,
}) {}

/** A workspace is recorded but its directory is gone (deleted by hand, or the disk moved). */
export class WorkspaceMissingDirectory extends Schema.TaggedError<WorkspaceMissingDirectory>()('WorkspaceMissingDirectory', {
  thread: Schema.String,
  path: Schema.String,
  hint: Schema.String,
}) {}

export class WorkspaceProjectNotFound extends Schema.TaggedError<WorkspaceProjectNotFound>()('WorkspaceProjectNotFound', {
  project: Schema.String,
  hint: Schema.String,
}) {}

/** Removal is refused while the workspace still holds work that no base bookmark contains. */
export class WorkspaceHasChanges extends Schema.TaggedError<WorkspaceHasChanges>()('WorkspaceHasChanges', {
  thread: Schema.String,
  path: Schema.String,
  /** The unintegrated revisions, as `changeId description`. */
  changed: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}

export class WorkspaceInUse extends Schema.TaggedError<WorkspaceInUse>()('WorkspaceInUse', {
  thread: Schema.String,
  path: Schema.String,
  /** Who still works there: the thread's live runs, and other jj workspaces whose `@` sits on this workspace's revisions. */
  holders: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}

export class WorkspaceStorageFailure extends Schema.TaggedError<WorkspaceStorageFailure>()('WorkspaceStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class WorkspaceIoFailure extends Schema.TaggedError<WorkspaceIoFailure>()('WorkspaceIoFailure', {
  path: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** `.notrecode/workspace.json` is unreadable, not JSON, or has a key the recipe does not define. */
export class WorkspaceRecipeInvalid extends Schema.TaggedError<WorkspaceRecipeInvalid>()('WorkspaceRecipeInvalid', {
  file: Schema.NullOr(Schema.String),
  problem: Schema.String,
  hint: Schema.String,
}) {}

/** A setup command failed; the workspace was discarded, so nothing is left half provisioned. */
export class WorkspaceSetupFailed extends Schema.TaggedError<WorkspaceSetupFailed>()('WorkspaceSetupFailed', {
  thread: Schema.String,
  command: Schema.String,
  /** `-1` when the command could not start or ran past the timeout. */
  exitCode: Schema.Int,
  /** The tail of the command's combined output, so the reason is in the error itself. */
  output: Schema.String,
  hint: Schema.String,
}) {}

const CreateError = Schema.Union([
  WorkspaceExists,
  WorkspaceProjectNotFound,
  WorkspaceStorageFailure,
  WorkspaceIoFailure,
  WorkspaceRecipeInvalid,
  WorkspaceSetupFailed,
  JjCommandFailed,
  GitCommandFailed,
])
export type WorkspaceCreateError = typeof CreateError.Type
const GetError = Schema.Union([WorkspaceNotFound, WorkspaceStorageFailure])
const CommandError = Schema.Union([WorkspaceNotFound, WorkspaceMissingDirectory, WorkspaceStorageFailure, JjCommandFailed, GitCommandFailed])
const RemoveError = Schema.Union([
  WorkspaceNotFound,
  WorkspaceMissingDirectory,
  WorkspaceInUse,
  WorkspaceHasChanges,
  WorkspaceStorageFailure,
  WorkspaceIoFailure,
  JjCommandFailed,
  GitCommandFailed,
])

export const workspacesProject = defineOperation({
  id: 'workspaces.project',
  kind: 'query',
  description:
    'The repositories a project spans: a single repository, a .code-workspace file, a folder of repositories, or a git repository with submodules. Every entry names the repository, its version control system and whether it integrates on its own. Read-only and cheap: a single repository costs filesystem checks only.',
  input: Schema.Struct({
    project: Schema.String.annotate({ description: 'Absolute path of a repository, a folder of repositories, or a .code-workspace file.' }),
  }),
  output: Project,
  error: WorkspaceProjectNotFound,
})

/**
 * What a project's recipe withheld because the runtime does not trust that project: `.notrecode/workspace.json` is a
 * cloned repository's to write, so its `setup` commands and its `env` stay un-run until a person grants trust. The
 * workspace is still created — only the commands and the variables are held back — so this rides the create output
 * instead of failing the call.
 */
const RecipeWithheld = Schema.Struct({
  /** The setup commands that did not run, in recipe order. */
  setup: Schema.Array(Schema.String),
  /** Names of the environment variables the recipe would have exported; no value, so nothing secret is echoed. */
  env: Schema.Array(Schema.String),
  /** What a person does next, in their words: the one command that loads the recipe. */
  hint: Schema.String,
})

/** A workspace as `workspaces.create` returns it: the record, plus what its project's recipe withheld. */
const WorkspaceCreated = Schema.Struct({
  ...Workspace.fields,
  /** Present only when the recipe asked for commands or variables in a project the runtime does not trust. */
  recipe: Schema.optionalKey(Schema.Struct({ withheld: RecipeWithheld })),
})
export type WorkspaceCreated = typeof WorkspaceCreated.Type

export const workspacesCreate = defineOperation({
  id: 'workspaces.create',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Creates the thread workspace beside its project (\`<project>/../<project name>-threads/thread-<id>\` unless \`directory\` says otherwise), branched from \`base\`, and records it. One project, one workspace: a folder of repositories, a .code-workspace file or a git repository with submodules gets one worktree (a JJ workspace or a git worktree) per member repository under the thread workspace root, on the thread's branch. Two threads never share one workspace. ${mutates}`,
  input: Schema.Struct({
    thread: ThreadId,
    project: Schema.optionalKey(
      Schema.String.annotate({
        description:
          'Absolute path of the project on the machine that runs this call: a jj or git repository (its root or any workspace inside it), a folder of repositories, or a .code-workspace file. Omit it for the project the thread records, else the installation’s own workspace root; a caller that cannot name this machine’s paths omits it.',
      }),
    ),
    base: Schema.optionalKey(RevisionName).annotate({ description: "Revision the workspace starts from. Defaults to the plugin's configured base (`main`)." }),
    directory: Schema.optionalKey(Schema.String).annotate({
      description: 'Explicit workspace directory. Defaults to `<project>/../<project name>-threads/thread-<id>`.',
    }),
  }),
  output: WorkspaceCreated,
  error: CreateError,
})

export const workspacesGet = defineOperation({
  id: 'workspaces.get',
  kind: 'query',
  exposure: ['ui'],
  description: "A thread's workspace, if it has one, with the member repositories of a multi-repo project.",
  input: Schema.Struct({ thread: ThreadId }),
  output: Workspace,
  error: GetError,
})

export const workspacesList = defineOperation({
  id: 'workspaces.list',
  kind: 'query',
  exposure: ['default'],
  description: 'Every recorded thread workspace, oldest first, optionally only those of one project.',
  input: Schema.Struct({ project: Schema.optionalKey(Schema.String.annotate({ description: 'Only the workspaces of this project path.' })) }),
  output: Schema.Array(Workspace),
  error: WorkspaceStorageFailure,
})

/** One repository's status inside a workspace: a multi-repo project reports one of these per member. */
export const WorkspaceRepoStatus = Schema.Struct({
  name: Schema.String,
  vcs: RepoVcs,
  path: Schema.String,
  /** `jj status` or `git status` in that repository's worktree. */
  status: Schema.String,
  revisions: Schema.Array(Revision),
  /** Every file the workspace changed against its base, working copy included; lines are not counted here. */
  files: Schema.Array(VcsFileChange),
})
export type WorkspaceRepoStatus = typeof WorkspaceRepoStatus.Type

const Status = Schema.Struct({
  workspace: Workspace,
  /** `jj status` (or `git status`) in the workspace: working-copy description, parents and changed files. */
  status: Schema.String,
  /** Revisions above the workspace's base in log order (newest first); includes empty working-copy commits. */
  revisions: Schema.Array(Revision),
  /** Every file the workspace changed against its base, working copy included; a member repository's are under its name. */
  files: Schema.Array(VcsFileChange),
  /** One entry per member repository of a multi-repo workspace; empty for a single-repo project. */
  repos: Schema.Array(WorkspaceRepoStatus),
})

export const workspacesForgeInspection = defineOperation({
  id: 'workspaces.forgeInspection',
  kind: 'query',
  exposure: ['default'],
  description:
    'What a forge would publish from a thread workspace: its GitHub origin split into owner and repository, its single current bookmark, whether the working copy is empty, and the base it branched from. Read-only, and it never returns a remote URL or a credential, so the result is safe to show or log. A multi-repository workspace reports supported: false.',
  input: Schema.Struct({ thread: ThreadId }),
  output: Schema.Struct({
    supported: Schema.Boolean,
    clean: Schema.Boolean,
    owner: Schema.NullOr(Schema.String),
    repo: Schema.NullOr(Schema.String),
    branch: Schema.NullOr(Schema.String),
    base: Schema.String,
  }),
  error: CommandError,
})

/** What the repository's local base bookmark looks like next to its remote-tracking tip. */
export const WorkspaceBase = Schema.Struct({
  state: Schema.Literals(['clean', 'conflicted', 'ahead', 'diverged']),
  /** Absolute path of the repository that holds the base. */
  project: Schema.String,
  /** Local bookmark name (`main`), or the base selector itself when it is not a plain bookmark. */
  base: Schema.String,
  /** Remote-tracking selector (`main@origin`, `trunk()`), null when none resolves. */
  remote: Schema.NullOr(Schema.String),
  /** The selector the thread's workspace recorded (`main` or `main@origin`). */
  startedFrom: Schema.String,
  /** Commits local base has that its remote does not. */
  ahead: Schema.Int,
  /** Commits the remote has that local base does not. */
  behind: Schema.Int,
})
export type WorkspaceBase = typeof WorkspaceBase.Type

export const workspacesBase = defineOperation({
  id: 'workspaces.base',
  kind: 'query',
  exposure: ['ui'],
  description:
    "Whether a thread workspace's base repository needs attention: the local base bookmark is conflicted, ahead of its remote-tracking tip with unpushed commits, or diverged from it. A clean repository answers `clean`; a thread with no workspace or a non-jj repository reads clean. Read-only: it never changes the repository.",
  input: Schema.Struct({ thread: ThreadId }),
  output: WorkspaceBase,
  error: Schema.Union([WorkspaceNotFound, WorkspaceStorageFailure]),
})

export const workspacesRepairBase = defineOperation({
  id: 'workspaces.repairBase',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Points a repository's local base bookmark (\`main\`) at its remote-tracking tip when it is conflicted, ahead or diverged, preserving local-only commits under \`keep/<base>-<commit>\` bookmarks first. A clean base changes nothing. ${mutates}`,
  input: Schema.Struct({
    thread: ThreadId,
    project: Schema.optionalKey(Schema.String).annotate({ description: 'Only repair the repository at this path (the `project` `workspaces.base` named).' }),
  }),
  output: Schema.Struct({
    repaired: Schema.Boolean,
    base: Schema.String,
    remote: Schema.NullOr(Schema.String),
    backedUp: Schema.Array(Schema.String),
  }),
  error: Schema.Union([WorkspaceNotFound, WorkspaceMissingDirectory, WorkspaceStorageFailure, JjCommandFailed]),
})

export const workspacesStatus = defineOperation({
  id: 'workspaces.status',
  kind: 'query',
  exposure: ['default'],
  description:
    "A thread workspace's `jj status` (or `git status`) plus the revisions it holds above its base, per member repository, leaving out those the base already holds under a new commit id (the same first description line, as the History view's Hide landed reads it). Read-only: it never changes the repository.",
  input: Schema.Struct({ thread: ThreadId }),
  output: Status,
  error: CommandError,
})

export const workspacesChanges = defineOperation({
  id: 'workspaces.changes',
  kind: 'query',
  exposure: ['default'],
  description:
    "What a thread workspace holds, in figures: its name, the base it branched from, its bookmark (null when none or several), the revisions it has to land (non-empty ones above its base that the base does not already hold under a new commit id), the files it changed against its base and whether any revision is conflicted. What the context column's Changes card shows. Read-only: it never changes the repository.",
  input: Schema.Struct({ thread: ThreadId }),
  output: Schema.Struct({
    workspace: Schema.String,
    base: Schema.String,
    branch: Schema.NullOr(Schema.String),
    /** Revisions above the base with a content change: what Land integrates. */
    ahead: Schema.Int,
    /** Files changed against the base, working copy included. */
    files: Schema.Int,
    conflicted: Schema.Boolean,
  }),
  error: CommandError,
})

/** One repository's revision inside a workspace. */
export const WorkspaceRepoRevision = Schema.Struct({ name: Schema.String, vcs: RepoVcs, changeId: Schema.String, commitId: Schema.String })
export type WorkspaceRepoRevision = typeof WorkspaceRepoRevision.Type

export const workspacesRevision = defineOperation({
  id: 'workspaces.revision',
  kind: 'query',
  description:
    "The revision a thread workspace's working copy is at: full change id and commit id, per member repository (a JJ `@` or a git `HEAD`), as of the last snapshot. Run records store it per model step. Read-only.",
  input: Schema.Struct({ thread: ThreadId }),
  output: Schema.Struct({ changeId: Schema.String, commitId: Schema.String, repos: Schema.Array(WorkspaceRepoRevision) }),
  error: CommandError,
})

/** One repository's patch inside a multi-repo workspace diff. */
export const WorkspaceRepoDiff = Schema.Struct({
  name: Schema.String,
  vcs: RepoVcs,
  base: Schema.String,
  patch: Schema.String,
  truncated: Schema.Boolean,
})
export type WorkspaceRepoDiff = typeof WorkspaceRepoDiff.Type

export const workspacesDiff = defineOperation({
  id: 'workspaces.diff',
  kind: 'query',
  exposure: ['ui'],
  description:
    'What a thread workspace changed against its base: a `--git` patch of every revision above the base plus the working copy, per member repository. A multi-repo project reports one patch per repository in `repos`; `patch` is the concatenation. Read-only. A patch over `maxBytes` (default 60000; the runner keeps at most 64 KiB of output) is cut at a file boundary and `truncated` is true.',
  input: Schema.Struct({
    thread: ThreadId,
    maxBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 5_000_000 }))),
    revision: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: 'One revision (change id or commit id) to diff against its parent, instead of the workspace against its base.',
    }),
  }),
  output: Schema.Struct({
    thread: Schema.String,
    base: Schema.String,
    patch: Schema.String,
    truncated: Schema.Boolean,
    /** The revision the patch compares, when `revision` named one. */
    revision: Schema.optionalKey(Schema.String),
    /** One entry per member repository of a multi-repo workspace; empty for a single-repo project (its `patch` above). */
    repos: Schema.Array(WorkspaceRepoDiff),
  }),
  error: CommandError,
})

/** One path a workspace changed, exactly as the VCS names it: a rename's old and new endpoint kept apart (G10). */
export const WorkspacePathChange = Schema.Struct({
  path: Schema.String,
  /** The path a rename or a copy moved the file from; null for every other status. */
  previousPath: Schema.NullOr(Schema.String),
  status: VcsFileChange.fields.status,
})
export type WorkspacePathChange = typeof WorkspacePathChange.Type

/** One repository's exact changed paths, for a multi-repo workspace. */
export const WorkspaceRepoPaths = Schema.Struct({
  name: Schema.String,
  vcs: RepoVcs,
  base: Schema.String,
  paths: Schema.Array(WorkspacePathChange),
})
export type WorkspaceRepoPaths = typeof WorkspaceRepoPaths.Type

export const workspacesPaths = defineOperation({
  id: 'workspaces.paths',
  kind: 'query',
  description:
    'The paths a thread workspace changed against a revision, exactly: a rename’s old and new endpoints are two fields, never one display path. What a claim check (a swarm task’s `own`, a plan order) compares a task’s actual writes with. Read-only.',
  input: Schema.Struct({
    thread: ThreadId,
    from: Schema.optionalKey(RevisionName).annotate({
      description: 'The revision to compare the workspace against. Defaults to the workspace’s recorded base.',
    }),
  }),
  output: Schema.Struct({
    thread: Schema.String,
    base: Schema.String,
    /** Every changed path, in workspace order; a member repository’s paths are under its name in `repos`. */
    paths: Schema.Array(WorkspacePathChange),
    /** One entry per member repository of a multi-repo workspace; empty for a single-repo project. */
    repos: Schema.Array(WorkspaceRepoPaths),
  }),
  error: CommandError,
})

/** `jj log -r @` printed no revision for a workspace whose folder is there, so nothing can record the change id. */
export class WorkspaceRevisionMissing extends Schema.TaggedError<WorkspaceRevisionMissing>()('WorkspaceRevisionMissing', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** One repository's snapshot result. */
export const WorkspaceRepoSnapshot = Schema.Struct({ name: Schema.String, changeId: Schema.String, description: Schema.String })
export type WorkspaceRepoSnapshot = typeof WorkspaceRepoSnapshot.Type

export const workspacesSnapshot = defineOperation({
  id: 'workspaces.snapshot',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Describes the workspace's current change with \`message\` (a git worktree is committed) and starts a new empty change on top, so the described revision is what \`workspaces.integrate\` will land. A multi-repo project snapshots every member repository in one call. ${mutates}`,
  input: Schema.Struct({ thread: ThreadId, message: SnapshotMessage, trailers: Trailers }),
  output: Schema.Struct({ changeId: Schema.String, description: Schema.String, repos: Schema.Array(WorkspaceRepoSnapshot) }),
  error: Schema.Union([WorkspaceNotFound, WorkspaceMissingDirectory, WorkspaceStorageFailure, WorkspaceRevisionMissing, JjCommandFailed, GitCommandFailed]),
})

/** One repository's integration result. */
export const WorkspaceRepoIntegration = Schema.Struct({
  name: Schema.String,
  vcs: RepoVcs,
  base: Schema.String,
  revisions: Schema.Array(Revision),
  /** Unmerged revisions or paths left by the rebase; empty means it was clean. */
  conflicts: Schema.Array(Revision),
  baseAdvanced: Schema.Boolean,
  upToDate: Schema.Boolean,
  /** The commit the base pointed at when this call read it. */
  baseCommit: Schema.String,
  /** `expectedBaseCommits` named another commit: nothing was rebased or landed here. */
  baseMoved: Schema.Boolean,
  note: Schema.NullOr(Schema.String),
})
export type WorkspaceRepoIntegration = typeof WorkspaceRepoIntegration.Type

export const workspacesIntegrate = defineOperation({
  id: 'workspaces.integrate',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Rebases the workspace's revisions onto its base, then advances that base when it is a local bookmark (or branch) and the rebase is conflict-free. A multi-repo project integrates every member repository in one call: a submodule lands through its superproject. Reports conflicts instead of advancing. Never pushes, fetches or deletes anything. ${mutates}`,
  input: Schema.Struct({
    thread: ThreadId,
    /**
     * Given to each revision being integrated that has no description yet, so the base never advances to
     * `(no description set)`. The backlog fills it with `b:<id> <title>` for an item's attempt.
     */
    description: Schema.optionalKey(
      Schema.NonEmptyString.check(Schema.isMaxLength(2_000)).annotate({ description: 'Description given to each integrated revision that has none yet.' }),
    ),
    land: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'false: rebase onto the base and stop, leaving the base where it is (the integration queue runs the checks in between). Default true.',
    }),
    expectedBaseCommits: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)).annotate({
      description:
        "Repository name → the commit its base must still point at (a previous call's `baseCommits`); a repository whose base moved is left alone and `baseMoved` is true.",
    }),
    trailers: Trailers,
  }),
  output: Schema.Struct({
    thread: Schema.String,
    base: Schema.String,
    /** The workspace's revisions after the rebase, newest first (change ids are stable across it); every repository. */
    revisions: Schema.Array(Revision),
    /** Every conflicted revision in the repository after the rebase; empty means it was clean. */
    conflicts: Schema.Array(Revision),
    /** The base bookmark now points at the integrated revision, in every repository that had work. */
    baseAdvanced: Schema.Boolean,
    /** Every member repository had no non-empty revision above its base, so nothing was rebased. */
    upToDate: Schema.Boolean,
    /** Repository name → the commit its base pointed at when this call read it; every repository. */
    baseCommits: Schema.Record(Schema.String, Schema.String),
    /** At least one repository's base moved since `expectedBaseCommits` was taken, so nothing was landed there. */
    baseMoved: Schema.Boolean,
    /** What to do next, or why the base was left alone. */
    note: Schema.NullOr(Schema.String),
    /** One entry per member repository of a multi-repo workspace; empty for a single-repo project. */
    repos: Schema.Array(WorkspaceRepoIntegration),
  }),
  error: Schema.Union([WorkspaceNotFound, WorkspaceMissingDirectory, WorkspaceStorageFailure, JjCommandFailed, GitCommandFailed]),
})

/** A base that cannot take a stack: batching needs one jj repository and a local bookmark. */
export class WorkspaceStackUnsupported extends Schema.TaggedError<WorkspaceStackUnsupported>()('WorkspaceStackUnsupported', {
  thread: Schema.String,
  reason: Schema.String,
  hint: Schema.String,
}) {}

/** One thread in a batch: the workspace whose revisions are stacked, and the description they get when they have none. */
const StackUnit = Schema.Struct({
  thread: ThreadId,
  description: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(2_000))),
  /**
   * The revision this unit's own revisions currently sit on — the base by default, or the unit before it in the stack.
   * Everything between `from` and the unit's working copy is what this call moves; it is how a batch restacks the
   * entries after a culprit without dragging the culprit's revisions along.
   */
  from: Schema.optionalKey(Schema.String),
  /**
   * The full commit id this unit's working copy (`@`) was at when a person reviewed it. It is compared against the
   * working copy itself before anything is rewritten: a unit found elsewhere is left untouched and comes back with
   * `sourceChanged`, so the caller asks for a fresh review instead of landing what nobody read.
   */
  expectedSource: Schema.optionalKey(Schema.String),
})

/** Where one unit of a stack ended: on the scratch bookmark, or back on the base because it conflicted. */
export const WorkspaceStackUnit = Schema.Struct({
  thread: Schema.String,
  /** The unit's oldest-to-newest tip after the stack: the change id landing names, stable across a rewrite. */
  changeId: Schema.String,
  /**
   * The commit the unit's tip was at after the stack — or, for a unit whose pinned source moved, the commit its working
   * copy was at when the stack looked, which is the one a person reviews next.
   */
  commitId: Schema.String,
  revisions: Schema.Array(Revision),
  /** The revisions the stack left conflicted; non-empty means the unit is back on the base, out of the stack. */
  conflicts: Schema.Array(Revision),
  upToDate: Schema.Boolean,
  /**
   * The unit's working copy was not at its `expectedSource`, so this call left it exactly as it found it: nothing of it
   * was rebased, and it is not part of the stack.
   */
  sourceChanged: Schema.optionalKey(Schema.Boolean),
})
export type WorkspaceStackUnit = typeof WorkspaceStackUnit.Type

export const workspacesStack = defineOperation({
  id: 'workspaces.stack',
  kind: 'mutation',
  description: `Stacks several thread workspaces' revisions on one scratch bookmark that starts at the base, in the order given, so one gate run sees all of them: each unit is rebased onto the previous unit's tip, and a unit whose rebase conflicts is moved back onto the base and reported with its conflicts. A unit given \`expectedSource\` is compared against its working copy first: one found at another commit is not rewritten at all and comes back with \`sourceChanged\`, so a source nobody reviewed is never stacked. With \`fetch\` the base is read from that remote first, so the stack starts where the remote is; without it nothing is fetched. The base itself never moves (use \`workspaces.stackLand\`); nothing is pushed. Deleting the bookmark is \`workspaces.stackDrop\`. ${mutates}`,
  input: Schema.Struct({
    /** The scratch bookmark: created at the base, moved up as each unit stacks. Local, never pushed. */
    bookmark: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({
      description: 'Local bookmark the stack is built on, for example `merge-queue/staging-<run id>`. Created or reset at the base.',
    }),
    units: Schema.Array(StackUnit).check(Schema.isMaxLength(32)).annotate({ description: 'The units, in the order they should stack.' }),
    /** Fetches the base from this remote before reading it: the stack then starts on what the remote has, not on a stale copy. */
    fetch: Schema.optionalKey(Schema.Struct({ remote: Schema.NonEmptyString })),
  }),
  output: Schema.Struct({
    /** The project every unit lives in, and its base. */
    project: Schema.String,
    base: Schema.String,
    /** The commit the base pointed at when the stack started. */
    baseCommit: Schema.String,
    bookmark: Schema.String,
    /** The commit the top of the stack is at: the base commit when no unit could stack. */
    topCommit: Schema.String,
    /** The stack bookmark's revision (a change id) when it holds at least one unit; null when it stayed at the base. */
    topChangeId: Schema.NullOr(Schema.String),
    /** One entry per unit, in the order given. */
    units: Schema.Array(WorkspaceStackUnit),
  }),
  error: Schema.Union([WorkspaceNotFound, WorkspaceMissingDirectory, WorkspaceStorageFailure, WorkspaceStackUnsupported, JjCommandFailed]),
})

export const workspacesStackLand = defineOperation({
  id: 'workspaces.stackLand',
  kind: 'mutation',
  description: `Advances the base bookmark to one revision of a stack, refusing when the base moved since the stack was built (\`expectedBaseCommit\`). Only the caller's gate result decides what lands: this operation moves the bookmark, and with \`push\` publishes exactly that commit to that remote in one non-forced push; without \`push\` nothing is pushed. A push that publishes nothing puts the local base back and fetches the remote: a remote already carrying the landing is success, a remote that moved is \`baseMoved\` (stack and gate again), anything else is a failed landing that \`pushNote\` explains. ${mutates}`,
  input: Schema.Struct({
    /** Any workspace of the stack: it names the project, the base and its repository. */
    thread: ThreadId,
    /** The stack revision to land, as the change id \\`workspaces.stack\\` reported for the unit. */
    revision: Schema.Trimmed.check(Schema.isNonEmpty()),
    expectedBaseCommit: Schema.optionalKey(Schema.String).annotate({
      description: 'The commit the base must still point at; when it moved, nothing lands and `baseMoved` is true.',
    }),
    /**
     * Pushes the landed base to this remote, once and never forced: only the commit the caller's gate accepted may be
     * published. A push that fails fetches the remote instead of rebuilding the landing here, because a stack no gate
     * ran on must never reach the base.
     */
    push: Schema.optionalKey(Schema.Struct({ remote: Schema.NonEmptyString })),
  }),
  output: Schema.Struct({
    base: Schema.String,
    /** The commit the base pointed at before this call. */
    baseCommit: Schema.String,
    /** The commit the base points at afterwards; the same as `baseCommit` when nothing landed. */
    landedCommit: Schema.String,
    baseAdvanced: Schema.Boolean,
    baseMoved: Schema.Boolean,
    /** Whether the checked commit reached the remote; false when no `push` was asked for, or when the push published nothing. */
    pushed: Schema.Boolean,
    /** Why the push published nothing, with the command that publishes the landing once the remote accepts it. Null otherwise. */
    pushNote: Schema.NullOr(Schema.String),
  }),
  error: Schema.Union([WorkspaceNotFound, WorkspaceMissingDirectory, WorkspaceStorageFailure, WorkspaceStackUnsupported, JjCommandFailed]),
})

export const workspacesStackDrop = defineOperation({
  id: 'workspaces.stackDrop',
  kind: 'mutation',
  description: `Deletes the scratch bookmark a stack was built on, leaving every revision where it stands: what a batch does on its way out, success or failure. A bookmark that is already gone is reported, not an error. ${mutates}`,
  input: Schema.Struct({ thread: ThreadId, bookmark: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)) }),
  output: Schema.Struct({ bookmark: Schema.String, dropped: Schema.Boolean }),
  error: Schema.Union([WorkspaceNotFound, WorkspaceMissingDirectory, WorkspaceStorageFailure, WorkspaceStackUnsupported, JjCommandFailed]),
})

export const workspacesRemove = defineOperation({
  id: 'workspaces.remove',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Forgets a thread workspace in JJ and deletes its directory, then drops the record. Requires \`confirm: true\`; unless \`force: true\`, refuses while the thread has a live run or another jj workspace's \`@\` sits on its revisions, and while it still holds unintegrated changes. ${mutates}`,
  input: Schema.Struct({
    thread: ThreadId,
    confirm: Schema.Literal(true).annotate({ description: 'Must be true: forgetting a workspace and deleting its folder cannot be undone here.' }),
    force: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Also discard unintegrated changes, remove a workspace still in use, and forget one whose directory is already gone.',
    }),
  }),
  output: Schema.Struct({ thread: Schema.String, name: Schema.String, path: Schema.String }),
  error: RemoveError,
})

/** What a workspace recipe allocates and exports. `applied` says whether a workspace was provisioned with it. */
const WorkspaceRecipeView = Schema.Struct({
  thread: Schema.String,
  project: Schema.String,
  /** The workspace directory, when the thread already has one. */
  workspace: Schema.NullOr(Schema.String),
  /** The project's per-workspace offset; the same slot is reused for as long as the workspace exists. */
  slot: Schema.Int,
  /** The `.notrecode/workspace.json` that was read, or `null` when the defaults apply. */
  source: Schema.NullOr(Schema.String),
  setup: Schema.Array(Schema.String),
  /** Effective copy globs: the recipe's plus `.worktreeinclude` patterns. A match holding a secret is withheld. */
  copy: Schema.Array(Schema.String),
  /** Ports resolved for this slot (`base + slot`). */
  ports: Schema.Record(Schema.String, Schema.Int),
  /** Environment exported to setup commands and to processes: slot, workspace path, named ports and `PORT`. */
  environment: Schema.Record(Schema.String, Schema.String),
  /** Project files the recipe matches and copies; only untracked ones are listed. */
  files: Schema.Array(Schema.String),
  /**
   * Matches a copy rule made that a secret deny-list kept out (`.env*` with values in it, private keys, credential
   * stores), the same way `files` is shaped. Empty once the recipe sets `allowSecrets: true`.
   */
  withheld: Schema.Array(Schema.String),
  /** Whether the recipe carries those secrets: `allowSecrets` in `.notrecode/workspace.json`, off unless set. */
  allowSecrets: Schema.Boolean,
  /** `true` when the workspace was created with this recipe (so `files` are what was copied). */
  applied: Schema.Boolean,
})
type WorkspaceRecipeView = typeof WorkspaceRecipeView.Type

const RecipeError = Schema.Union([
  WorkspaceNotFound,
  WorkspaceProjectNotFound,
  WorkspaceRecipeInvalid,
  WorkspaceStorageFailure,
  WorkspaceIoFailure,
  JjCommandFailed,
  GitCommandFailed,
])

export const workspacesRecipe = defineOperation({
  id: 'workspaces.recipe',
  kind: 'query',
  exposure: ['admin'],
  description:
    "The effective workspace recipe of a thread: the project's `.notrecode/workspace.json` (plus `.worktreeinclude` copy patterns), the workspace's port slot with resolved ports, the environment to export to setup commands and to `processes.start`, the untracked files the recipe copies and the matches a secret deny-list withholds (``.env`` with values in it, private keys), which only `allowSecrets` in the recipe lifts. Works before the workspace exists, so a caller can inspect what creation will do: the project is the one it names, else the one the thread records, else the installation's own workspace root. Read-only.",
  input: Schema.Struct({
    thread: ThreadId,
    /** Project repository: the one to preview, when the thread has no workspace yet and the caller names one. */
    project: Schema.optionalKey(
      Schema.String.annotate({
        description:
          'Absolute path of the project on the machine that runs this call, for a preview before `workspaces.create`. Omit it for the project the thread records, else the installation’s own workspace root.',
      }),
    ),
  }),
  output: WorkspaceRecipeView,
  error: RecipeError,
})

/**
 * Where a new thread works, as t3code's "Current checkout / New worktree" and DSH's "own workspace": `folder` edits the
 * project checkout itself, `workspace` gives the thread its own JJ workspace (or git worktree) from a base.
 */
const StartMode = Schema.Literals(['folder', 'workspace'])

const ProjectPath = Schema.Trimmed.check(Schema.isNonEmpty()).annotate({
  description: 'Absolute path of the project on the machine that runs this call.',
})

const Base = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200))

/** The revision a ref or workspace points at, as a picker row shows it: when, who and what. */
const LastRevision = {
  /** Committer time in epoch milliseconds; `null` for a conflicted bookmark that points at no one revision. */
  date: Schema.NullOr(Schema.Number),
  author: Schema.String,
  /** The first line of its description; `''` when it has none. */
  description: Schema.String,
}

const StartBase = Schema.Struct({
  /** What `workspaces.startThread` takes as `base`: `main`, `main@origin` (jj) or `origin/main` (git). */
  base: Schema.String,
  /** The bookmark or branch name without its remote. */
  name: Schema.String,
  /** The remote it tracks (`origin`); `null` for a local bookmark or branch. */
  remote: Schema.NullOr(Schema.String),
  ...LastRevision,
})

const StartWorkspace = Schema.Struct({
  /** The jj workspace's or git worktree's name (a git worktree's is its branch, else its folder). */
  name: Schema.String,
  /** Its checkout, absolute: a thread started there works in this folder. */
  path: Schema.String,
  ...LastRevision,
})

export const StartOptions = Schema.Struct({
  /** The project the answer is about, absolute; `''` when the call named none and the installation has no root. */
  project: Schema.String,
  /** Its version control; `null` for a folder no workspace can come from, which only runs threads in place. */
  vcs: Schema.NullOr(Schema.Literals(['jj', 'git', 'multi'])),
  /**
   * Bookmarks (jj) or branches (git), local and remote, most recently committed first, at most 50 of each; the default
   * first.
   */
  bases: Schema.Array(StartBase),
  /**
   * The project's other jj workspaces or git worktrees, newest first, at most 50: a thread can start in one. Threads' own
   * workspaces (`thread-<id>`) are left out.
   */
  workspaces: Schema.Array(StartWorkspace),
  /** The base a new workspace starts from unless one is picked: the remembered one, else the plugin's, else the newest. */
  base: Schema.String,
  /** The remembered choice for this project; `folder` until a person picks another, and always for a non-repository. */
  mode: StartMode,
})
export type StartOptions = typeof StartOptions.Type

export const workspacesStartOptions = defineOperation({
  id: 'workspaces.startOptions',
  kind: 'query',
  exposure: ['default'],
  description:
    'What a new thread in a project can start from: whether the project is a jj or git repository (so it can get its own workspace), its local and remote bookmarks or branches newest first with the date, author and description of the revision each points at, its other existing jj workspaces or git worktrees but threads’ own thread-<id> ones (a thread can start in one by taking its path as the project), the default base, and the remembered choice between working in the folder and in a new workspace. A folder that is no repository answers vcs null and mode folder. Read-only.',
  input: Schema.Struct({
    project: Schema.optionalKey(ProjectPath).annotate({ description: 'The project folder; omitted asks about the installation’s own workspace root.' }),
  }),
  output: StartOptions,
  error: WorkspaceStorageFailure,
})

export const workspacesStartDefault = defineOperation({
  id: 'workspaces.startDefault',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Remember where new threads in a project work: `folder` (the checkout itself) or `workspace` (a new workspace from `base`). The next new thread there starts with this choice. Runs only when the user asked.',
  input: Schema.Struct({
    project: ProjectPath,
    mode: StartMode.annotate({ description: '`folder` works in the project checkout; `workspace` gives each new thread its own workspace.' }),
    base: Schema.optionalKey(Base).annotate({ description: 'The bookmark or branch new workspaces start from; omitted keeps the project default.' }),
  }),
  output: Schema.Struct({ project: Schema.String, mode: StartMode, base: Schema.NullOr(Schema.String) }),
  error: WorkspaceStorageFailure,
})

export const workspacesStartThread = defineOperation({
  id: 'workspaces.startThread',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Create a thread in its own workspace from `base`. If checkout fails, the thread stays open and the error explains what to fix before retrying `workspaces.create`. Pass `parent` to nest a retry or follow-up under its original thread. Runs only when the user asked.',
  input: Schema.Struct({
    title: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({ description: 'The thread title.' }),
    project: Schema.optionalKey(ProjectPath).annotate({
      description: 'The project the workspace branches; omitted uses the installation’s own workspace root.',
    }),
    base: Schema.optionalKey(Base).annotate({ description: 'The bookmark or branch to start from; omitted uses the plugin’s base (`main`).' }),
    parent: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description:
        'The thread this one is made from (id or unique prefix), recorded as its parent as `threads.create` does; it must exist and be readable by the caller.',
    }),
  }),
  output: Schema.Struct({ thread: Thread, workspace: Workspace }),
  error: Schema.Union([
    ThreadNotFound,
    ThreadsStorageFailure,
    ThreadProjectUnavailable,
    WorkspaceExists,
    WorkspaceProjectNotFound,
    WorkspaceStorageFailure,
    WorkspaceIoFailure,
    WorkspaceRecipeInvalid,
    WorkspaceSetupFailed,
    JjCommandFailed,
    GitCommandFailed,
  ]),
})

/**
 * Where one thread workspace stands with landing (DSH's Workspaces page): `needs-you` waits on the person (a question, an
 * approval, a missing description), `ready` can land, `blocked` cannot yet (a conflict, a working agent, a missing
 * folder), `stale` is work the base moved past that nobody touched for the stale window, `clean` has nothing to land.
 */
export const LandingState = Schema.Literals(['needs-you', 'ready', 'blocked', 'stale', 'clean'])
export type LandingState = typeof LandingState.Type

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const LandingRow = Schema.Struct({
  thread: Schema.String,
  /** The thread's title; `''` when the thread is gone. */
  title: Schema.String,
  /** The workspace's name (its directory's), for the copy action and a gone thread's row. */
  workspace: Schema.String,
  path: Schema.String,
  base: Schema.String,
  /** Revisions above the base that are not the empty working copy. */
  pending: Count,
  /** Revisions the base has that the workspace lacks; null when it could not be counted. */
  behind: Schema.NullOr(Count),
  state: LandingState,
  /** Why it waits on the person or is blocked, in one sentence; `''` otherwise. */
  reason: Schema.String,
  /** When its newest pending revision was last rewritten, epoch ms; null when it has none. */
  changedAt: Schema.NullOr(Schema.Number),
})
export type LandingRow = typeof LandingRow.Type

export const LandingCounts = Schema.Struct({ needsYou: Count, ready: Count, blocked: Count, stale: Count, clean: Count })
export type LandingCounts = typeof LandingCounts.Type

export const LandingProject = Schema.Struct({
  /** Absolute path of the project, as `workspaces.list` records it. */
  project: Schema.String,
  /** Its last path segment: what a section header says. */
  name: Schema.String,
  counts: LandingCounts,
  /** Each thread workspace of this project lands on its own once it is ready and its checks passed (`workspaces.autoLand`). */
  autoLand: Schema.Boolean,
  rows: Schema.Array(LandingRow),
})
export type LandingProject = typeof LandingProject.Type

export const workspacesLanding = defineOperation({
  id: 'workspaces.landing',
  kind: 'query',
  exposure: ['default'],
  description:
    'Every thread workspace, grouped by project, with what landing it needs: pending revisions, how far its base moved ahead, and one state (needs-you, ready, blocked, stale, clean) with the reason, plus each project’s counts. Projects that wait on the person come first. `activity` is `unknown` when no runs or questions plugin answered, so a working thread may read as ready. Read-only.',
  input: Schema.Struct({
    project: Schema.optionalKey(Schema.String).annotate({ description: 'Only this project (its absolute path, as `notre workspaces list` prints it).' }),
    staleAfterDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 365 }))).annotate({
      description: 'Days without a change after which work the base moved past is stale; 0 turns the rule off. Default 7.',
    }),
  }),
  output: Schema.Struct({
    projects: Schema.Array(LandingProject),
    activity: Schema.Literals(['known', 'unknown']),
  }),
  error: Schema.Union([WorkspaceStorageFailure]),
})

/** One workspace a Land all touched: landed, stopped by a conflict, or refused with the reason. */
export const LandAllOutcome = Schema.Struct({
  thread: Schema.String,
  title: Schema.String,
  outcome: Schema.Literals(['landed', 'conflicted', 'failed', 'planned']),
  /** What happened, or why it did not land, in one sentence. */
  note: Schema.String,
})
export type LandAllOutcome = typeof LandAllOutcome.Type

export const workspacesLandAll = defineOperation({
  id: 'workspaces.landAll',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Lands every ready thread workspace of one project, one after the other, through \`workspaces.integrate\` (a conflict is reported, never forced, and the next one still lands). Without \`confirm: true\` it changes nothing and returns the workspaces it would land as \`planned\`. Never pushes. ${mutates}`,
  input: Schema.Struct({
    project: Schema.String.annotate({ description: 'The project whose ready workspaces land (its absolute path).' }),
    confirm: Schema.optionalKey(Schema.Boolean).annotate({ description: 'true lands them; omitted returns the plan and changes nothing.' }),
  }),
  output: Schema.Struct({ project: Schema.String, outcomes: Schema.Array(LandAllOutcome) }),
  error: Schema.Union([WorkspaceStorageFailure]),
})

export const workspacesAutoLand = defineOperation({
  id: 'workspaces.autoLand',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Turns a project's Auto on or off: on, each of its thread workspaces lands on its base by itself through \`workspaces.integrate\` when an agent's turn ends with the project checks passed on that revision and the workspace is ready (described, conflict-free, no question waiting). A workspace whose checks failed or did not run never lands; each landing leaves an inbox entry with how to take it back. Off by default. ${mutates}`,
  input: Schema.Struct({
    project: Schema.String.annotate({ description: 'The project (its absolute path, as `notre workspaces list` prints it).' }),
    enabled: Schema.Boolean.annotate({ description: '`true` turns Auto on for the project; `false` turns it off.' }),
  }),
  output: Schema.Struct({ project: Schema.String, enabled: Schema.Boolean }),
  error: Schema.Union([WorkspaceStorageFailure]),
})

export const workspacesLandReady = defineOperation({
  id: 'workspaces.landReady',
  kind: 'mutation',
  description: `Lands one thread workspace through \`workspaces.integrate\` when its project's Auto is on, it is ready, and \`checkedCommit\` — the commit a passed project-checks run covered — is still its working copy's. Otherwise it changes nothing and says why. The project checks call it at the end of an agent's turn; the thread's own turn does not count as working. ${mutates}`,
  input: Schema.Struct({
    thread: ThreadId,
    checkedCommit: Schema.String.annotate({ description: 'The workspace commit a passed check run covered (`checks.runs` → `revision`).' }),
  }),
  output: Schema.Struct({
    outcome: Schema.Literals(['landed', 'skipped', 'conflicted']),
    /** Why it did not land, or what landed, in one sentence. */
    note: Schema.String,
  }),
  error: Schema.Union([WorkspaceNotFound, WorkspaceStorageFailure]),
})

export const workspaceOperations = [
  workspacesLanding,
  workspacesLandAll,
  workspacesAutoLand,
  workspacesLandReady,
  workspacesProject,
  threadPullRequestOpen,
  threadPullRequestList,
  workspacesCreate,
  workspacesGet,
  workspacesList,
  workspacesStatus,
  workspacesBase,
  workspacesRepairBase,
  workspacesChanges,
  workspacesForgeInspection,
  workspacesRevision,
  workspacesDiff,
  workspacesPaths,
  workspacesSnapshot,
  workspacesIntegrate,
  workspacesStack,
  workspacesStackLand,
  workspacesStackDrop,
  workspacesRemove,
  workspacesRecipe,
  workspacesStartOptions,
  workspacesStartDefault,
  workspacesStartThread,
  ...cloneOperations,
  ...vcsOperations,
] as const
