import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type OperationDef } from '@notrecode/kernel/operation'
import { threadsGet } from '@notrecode/threads/contracts'
import { projectsList } from '@notrecode/threads/projects'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Array, Clock, Effect, Exit, type FileSystem, Option, type Path, Schema } from 'effect'
import { GitCommandFailed } from './command-errors.ts'
import { FileChanges } from './file-changes.ts'
import type { Git } from './git.ts'
import type { Jj } from './jj.ts'
import { makeLandedCopies } from './landed-copies.ts'
import { layoutGraph } from './vcs-graph.ts'
import {
  type VcsCheckout,
  type VcsFileChange,
  type VcsKind,
  type VcsLandmark,
  type VcsRef,
  VcsRepositoryNotFound,
  type VcsRevision,
  type VcsWorkspace,
  VcsUnsupported,
  vcsFetch,
  vcsLog,
  vcsPush,
  vcsAbandon,
  vcsBookmarkSet,
  vcsDescribe,
  vcsDiff,
  vcsDuplicate,
  vcsFile,
  VcsPathNotFound,
  vcsPaths,
  VcsRevisionNotFound,
  vcsEdit,
  vcsNew,
  vcsRebase,
  vcsRevert,
  vcsTagSet,
  vcsShow,
  vcsUndo,
} from './vcs-contracts.ts'
import { workspaceLabels } from './workspace-labels.ts'

/** A log of up to 1000 revisions with their bookmarks is far above the runners' 64 KiB default. */
const logOutputBytes = 4 * 1024 * 1024

const defaultLimit = 200

/** Names a repository calls its trunk: the panel's main landmarks and the graph's straight lane. */
const trunkNames = new Set(['main', 'master', 'trunk'])

/**
 * The revisions a repository counts as its trunk: jj's own `trunk()` (the remote `main`, which a repository with no origin
 * leaves as the root commit), plus the local `main`, `master` and `trunk` bookmarks, so a repository whose main only lives
 * locally still knows what it already holds. VisualJJ reads the same notion of "shipped": every change an ancestor of the
 * trunk is done and hidden from its work-in-progress tree.
 */
const jjTrunk = '(trunk() | bookmarks("main") | bookmarks("master") | bookmarks("trunk"))'

/**
 * The current view: what is not on the trunk yet, up to every workspace's working copy and every local bookmark. With the
 * landed revisions hidden (the default) only the trunk's head joins them, so a side branch keeps a line to join; shown,
 * the trunk's last revisions come too, as they always did. jj's virtual root commit is not a revision anyone made, so it is
 * left out.
 */
const jjWorkRevset = `(${jjTrunk}..(@ | working_copies() | bookmarks()) | ${jjTrunk}) ~ root()`
/** A revset narrowed to the revisions that changed one of `paths` (`files("<path>")`, quotes and backslashes escaped). */
const jjPathRevset = (revset: string, paths: ReadonlyArray<string>) =>
  paths.length === 0 ? revset : `(${revset}) & (${paths.map(file => `files("${file.replace(/[\\"]/g, '\\$&')}")`).join(' | ')})`

const jjFullRevset = `(trunk()..(@ | working_copies() | bookmarks()) | ancestors(trunk(), 10)) ~ root()`

/** What Show landed adds to the current view: the revisions the full view lists and the work-in-progress one leaves out. */
const jjLandedRevset = `(${jjFullRevset}) ~ (${jjWorkRevset})`

/** Every revision the trunk holds: their first description lines name the work the land queue landed under new ids. */
const jjTrunkHistoryRevset = `::${jjTrunk} ~ root()`

/** Trunks whose descriptions stay cached: a few repositories open at once, each read again only when its trunk moves. */
const trunkDescriptionsKept = 4

/**
 * The most revisions the current view reads to fill `limit` once landed copies leave: three in four of a busy repository's
 * work tips can be copies, so the read grows by four until the view is full or this bound is reached.
 */
const landedReadBound = 4_000

/** The remote trunks a git repository's current view starts from: every remote's `main`, `master` and `trunk`. */
const remoteTrunkGlobs = [...trunkNames].map(name => `refs/remotes/*/${name}`)

/** One revision per line as JSON, every string escaped by jj itself (`json(…)`), so no description can break a field. */
const jjRevisionTemplate = [
  '"{\\"changeId\\":" ++ json(change_id)',
  '",\\"shortId\\":" ++ json(stringify(change_id.shortest(4)))',
  '",\\"uniquePrefix\\":" ++ json(change_id.shortest(4).prefix())',
  '",\\"commitId\\":" ++ json(commit_id)',
  '",\\"description\\":" ++ json(description.first_line())',
  '",\\"author\\":" ++ json(author.name())',
  '",\\"timestamp\\":" ++ json(author.timestamp().utc().format("%s"))',
  '",\\"parents\\":" ++ json(parents.map(|c| c.commit_id()))',
  '",\\"localBookmarks\\":" ++ json(local_bookmarks.map(|b| b.name()))',
  '",\\"remoteBookmarks\\":" ++ json(remote_bookmarks.map(|b| stringify(b.name() ++ "@" ++ b.remote())))',
  '",\\"tags\\":" ++ json(tags.map(|t| t.name()))',
  '",\\"workspaces\\":" ++ json(working_copies.map(|w| w.name()))',
  '",\\"workingCopy\\":" ++ json(current_working_copy)',
  '",\\"empty\\":" ++ json(empty)',
  '",\\"conflict\\":" ++ json(conflict)',
  '",\\"immutable\\":" ++ json(immutable)',
  '"}\\n"',
].join(' ++ ')

const JjRevisionLine = Schema.fromJsonString(
  Schema.Struct({
    changeId: Schema.String,
    shortId: Schema.String,
    uniquePrefix: Schema.String,
    commitId: Schema.String,
    description: Schema.String,
    author: Schema.String,
    timestamp: Schema.NumberFromString,
    parents: Schema.Array(Schema.String),
    localBookmarks: Schema.Array(Schema.String),
    remoteBookmarks: Schema.Array(Schema.String),
    tags: Schema.Array(Schema.String),
    workspaces: Schema.Array(Schema.String),
    workingCopy: Schema.Boolean,
    empty: Schema.Boolean,
    conflict: Schema.Boolean,
    immutable: Schema.Boolean,
  }),
)
const decodeJjRevision = Schema.decodeUnknownOption(JjRevisionLine)

const JjShowLine = Schema.fromJsonString(Schema.Struct({ changeId: Schema.String, commitId: Schema.String, description: Schema.String }))
const decodeJjShow = Schema.decodeUnknownOption(JjShowLine)
const jjShowTemplate = '"{\\"changeId\\":" ++ json(change_id) ++ ",\\"commitId\\":" ++ json(commit_id) ++ ",\\"description\\":" ++ json(description) ++ "}\\n"'

/** `name@remote`, split at the last `@` (a bookmark name may hold one, a remote name does not). */
const remoteRef = (text: string): VcsRef => {
  const at = text.lastIndexOf('@')
  return at <= 0 ? { name: text, remote: null } : { name: text.slice(0, at), remote: text.slice(at + 1) }
}

/** A revision before the layout gives it its lane. */
type Unplaced = Omit<VcsRevision, 'graph'>

/** A workspace name before its thread answers: what `vcs.log` labels once all the names of a read are known. */
const unlabelled = (name: string): VcsWorkspace => ({ name, label: name, thread: null })

const lines = (output: string) => output.split('\n').filter(line => line.trim().length > 0)

/** What every repository write answers, and how it fails: the same for each `vcs.*` write. */
type WriteOf<T> = T extends OperationDef<infer _Input, infer Output, infer _Error, 'mutation'> ? Output : never
type ErrorOf<T> = T extends OperationDef<infer _Input, infer _Output, infer Error, 'mutation'> ? Error : never

/** `vcs.rebase`'s `what` as jj's flag. */
const rebaseFlag = { revision: '-r', source: '-s', branch: '-b' } as const

/** The most patch `vcs.diff` returns, and the most `vcs.show` reads to count lines. */
const patchBytes = 512 * 1024

/** The most of one file `vcs.file` hands back: a viewer reads it, and a longer file says it was cut. */
const fileBytes = 1024 * 1024

/**
 * Added and removed lines per file of a git-format patch, by its `+++ b/<path>` (or `--- a/<path>` for a deletion).
 * Null for every file when the patch was cut: a count over part of it would mislead.
 */
const countLines = (patch: string): ReadonlyMap<string, { readonly additions: number; readonly deletions: number }> => {
  const counts = new Map<string, { additions: number; deletions: number }>()
  let file: { additions: number; deletions: number } | undefined
  let removedPath = ''
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = undefined
      removedPath = ''
    } else if (line.startsWith('--- ')) removedPath = line.startsWith('--- a/') ? line.slice(6) : ''
    else if (line.startsWith('+++ ')) {
      const path = line.startsWith('+++ b/') ? line.slice(6) : removedPath
      file = { additions: 0, deletions: 0 }
      counts.set(path, file)
    } else if (file !== undefined && line.startsWith('+')) file.additions += 1
    else if (file !== undefined && line.startsWith('-')) file.deletions += 1
  }
  return counts
}

/** A file's counts in its change summary line: a renamed file's summary names both paths, its patch the new one. */
const withCounts = (files: ReadonlyArray<Omit<VcsFileChange, 'additions' | 'deletions'>>, patch: string): globalThis.Array<VcsFileChange> => {
  const counts = patch.length >= patchBytes ? new Map() : countLines(patch)
  return files.map(file => {
    const counted = counts.get(file.path) ?? counts.get(file.path.split(' => ').at(-1) ?? file.path)
    return { ...file, additions: counted?.additions ?? null, deletions: counted?.deletions ?? null }
  })
}

/**
 * Lays the revisions out and attaches each one's row; the layout's order is the display order. With `joinTo` (the
 * trunk's head while the landed revisions are hidden), a revision whose parents the view all left out is laid out as a
 * child of it, so its lane runs into the trunk it forked from instead of floating; its `parents` stay the real ones.
 */
const placed = (revisions: ReadonlyArray<Unplaced>, joinTo: string | null = null): globalThis.Array<VcsRevision> => {
  const byCommit = new Map(revisions.map(revision => [revision.commitId, revision]))
  const joined = (revision: Unplaced): ReadonlyArray<string> =>
    joinTo !== null &&
    revision.commitId !== joinTo &&
    Array.isReadonlyArrayNonEmpty(revision.parents) &&
    revision.parents.every(parent => !byCommit.has(parent))
      ? [joinTo]
      : revision.parents
  const rows = layoutGraph(
    revisions.map(revision => ({
      commitId: revision.commitId,
      parents: joined(revision),
      bookmarks: revision.bookmarks.flatMap(ref => (ref.remote === null ? [ref.name] : [])),
    })),
  )
  return rows.flatMap(row => {
    const revision = byCommit.get(row.commitId)
    return revision === undefined ? [] : [{ ...revision, graph: row.graph }]
  })
}

/**
 * The work revisions the land queue already landed under a new commit id: a revision `copies` names (its first
 * description line and its change are on the trunk, `makeLandedCopies`' rule), or an empty one with no description standing on landed revisions only (an idle workspace parked on a
 * landed copy or on an older trunk revision; one on the trunk's head is a fresh workspace and stays). An empty described
 * revision a workspace has checked out is never a copy: its matching empty trunk commit shares only the title, and that
 * workspace's thread may be working on it. One leaves only
 * when every descendant the view lists leaves too, so unlanded work keeps the revisions it builds on and the graph stays
 * connected; the trunk's heads and the current working copy always stay. `revisions` is jj's log order, every descendant
 * before its ancestors; a parent the view does not list is the trunk's.
 */
const landedCopies = (input: {
  readonly revisions: ReadonlyArray<Unplaced>
  readonly trunkHeads: ReadonlySet<string>
  readonly copies: ReadonlySet<string>
}): ReadonlySet<string> => {
  const listed = new Set(input.revisions.map(revision => revision.commitId))
  const landed = new Set<string>()
  for (const revision of input.revisions.toReversed()) {
    const description = revision.description.trim()
    const standsOnLanded = revision.parents.every(parent => !listed.has(parent) || landed.has(parent))
    const checkedOutEmpty = revision.empty && revision.workspaces.length > 0
    const isLanded =
      !input.trunkHeads.has(revision.commitId) &&
      (description.length > 0 ? input.copies.has(revision.commitId) && !checkedOutEmpty : revision.empty && standsOnLanded)
    if (isLanded) landed.add(revision.commitId)
  }
  const kept = new Set<string>()
  const hidden = new Set<string>()
  for (const revision of input.revisions) {
    const keep = kept.has(revision.commitId) || !landed.has(revision.commitId) || revision.workingCopy
    if (!keep) {
      hidden.add(revision.commitId)
      continue
    }
    for (const parent of revision.parents) kept.add(parent)
  }
  return hidden
}

/** The four revisions the chips jump to; one not in the list keeps its label with no change id. */
const landmarksOf = (revisions: ReadonlyArray<Unplaced>, defaultWorkspace: string): globalThis.Array<VcsLandmark> => {
  const remoteTrunk = revisions.flatMap(revision =>
    revision.bookmarks.flatMap(ref => (ref.remote !== null && ref.remote !== 'git' && trunkNames.has(ref.name) ? [{ revision, ref }] : [])),
  )[0]
  const localTrunk = revisions.flatMap(revision =>
    revision.bookmarks.flatMap(ref => (ref.remote === null && trunkNames.has(ref.name) ? [{ revision, ref }] : [])),
  )[0]
  const changeOf = (revision: Unplaced | undefined) => revision?.changeId ?? null
  return [
    { id: 'current', label: 'Current', changeId: changeOf(revisions.find(revision => revision.workingCopy)) },
    {
      id: 'trunk-remote',
      label: remoteTrunk === undefined ? `${localTrunk?.ref.name ?? 'main'}@origin` : `${remoteTrunk.ref.name}@${remoteTrunk.ref.remote}`,
      changeId: changeOf(remoteTrunk?.revision),
    },
    { id: 'trunk', label: localTrunk?.ref.name ?? 'main', changeId: changeOf(localTrunk?.revision) },
    {
      id: 'default',
      label: 'Default',
      changeId: changeOf(revisions.find(revision => revision.workspaces.some(workspace => workspace.name === defaultWorkspace))),
    },
  ]
}

/** git's `%D` with `--decorate=full`: `HEAD -> refs/heads/main, tag: refs/tags/v1, refs/remotes/origin/main`. */
const decorations = (text: string) => {
  const bookmarks: globalThis.Array<VcsRef> = []
  const tags: globalThis.Array<string> = []
  let head = false
  for (const item of text.split(', ').map(part => part.trim())) {
    if (item === '') continue
    const ref = item.startsWith('HEAD -> ') ? item.slice('HEAD -> '.length) : item
    if (ref !== item || item === 'HEAD') head = true
    if (ref.startsWith('tag: refs/tags/')) tags.push(ref.slice('tag: refs/tags/'.length))
    if (ref.startsWith('refs/heads/')) bookmarks.push({ name: ref.slice('refs/heads/'.length), remote: null })
    if (ref.startsWith('refs/remotes/')) {
      const [remote = '', ...name] = ref.slice('refs/remotes/'.length).split('/')
      if (name.join('/') !== 'HEAD') bookmarks.push({ name: name.join('/'), remote })
    }
  }
  return { bookmarks, tags, head }
}

/** The empty tree's id: a git root commit with this tree changed nothing. */
const emptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** Git's uncommitted changes as a revision: jj's name for the working copy, the one id no git commit takes in the log. */
const workingCopyId = '@'
/** What `git show` prints for a name no commit answers: an unknown name, or a full id it does not hold. */
const gitMissingRevision = /unknown revision|bad object|bad revision/u
const uncommittedTitle = 'Uncommitted changes'
/** Untracked files each need their own `git diff --no-index`: past this many, the patch lists the first ones only. */
const untrackedPatches = 200

export interface VcsHistoryDependencies {
  readonly jj: Jj
  readonly git: Git
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  /** Read a jj repository through jj; false reads a colocated checkout through git and finds no jj-only one. */
  readonly jjBackend: boolean
}

/**
 * `vcs.log`, `vcs.show`, `vcs.fetch`, `vcs.push` and `vcs.undo`: one repository's history and the writes the History
 * panel's toolbar offers, for jj and git alike. Each call finds its repository from the root it names, else the thread's
 * workspace, else the thread's project folder, else this installation's workspace root (`workspace.root`), and runs the
 * system's CLI there through the plugin's own runners (bounded output, a timeout, one span per command).
 */
export const vcsHistoryContributions = ({ jj, git, fs, path, jjBackend }: VcsHistoryDependencies): ReadonlyArray<Contribution> => {
  const notFound = (target: string, message: string, hint: string) => new VcsRepositoryNotFound({ path: target, message, hint })

  /** An absolute project folder the thread was started in, or undefined (no thread, no folder, a label). */
  const threadFolder = (thread: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const read = yield* kernel.invoke(threadsGet, { thread }).pipe(Effect.exit)

      if (Exit.isFailure(read)) return undefined
      const project = read.value.project
      return project !== null && path.isAbsolute(project) ? project : undefined
    })

  /** The project folder used last (`projects.list`, newest use first), or undefined when none is known. */
  const newestProject = Effect.gen(function* () {
    const kernel = yield* Kernel
    const listed = yield* kernel.invoke(projectsList, {}).pipe(Effect.exit)

    return Exit.isSuccess(listed) ? listed.value.projects[0]?.path : undefined
  })

  /**
   * The directory a call names: its root, else the thread's workspace, else the folder the thread was started in, else
   * the installation's workspace root, else (a server started without a project) the project folder used last. A
   * thread's folder needs no `--project`: a server without one reads it the same.
   */
  const startOf = Effect.fn('vcs start resolve')(function* (input: { readonly root?: string | undefined; readonly thread?: string | undefined }) {
    if (input.root !== undefined) return path.resolve(input.root)
    const kernel = yield* Kernel
    const invocation = yield* CurrentInvocation
    const thread = input.thread ?? invocation.scope.thread
    const folder = thread === undefined ? undefined : yield* threadFolder(thread)
    const threadScope = thread === undefined ? invocation.scope : { ...invocation.scope, thread }
    const scope = folder === undefined ? threadScope : { ...threadScope, project: folder }
    const answer = yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation({ ...invocation, scope }), Effect.exit)
    if (Exit.isSuccess(answer)) return answer.value.root
    if (folder !== undefined) return folder
    const recent = thread === undefined ? yield* newestProject : undefined
    if (recent !== undefined) return recent
    return yield* notFound(
      '(none)',
      'No repository to read: this thread has no project folder, and the server was started without one.',
      'Start a thread in a project folder, or pick a repository (`--root <path>`).',
    )
  })

  /** The jj workspace a root is: `.jj/repo` is the store itself in the repository's own folder, a file naming it elsewhere. */
  const jjCheckout = Effect.fn('vcs checkout jj')(function* (root: string) {
    const pointer = yield* fs.readFileString(path.join(root, '.jj', 'repo')).pipe(Effect.option)
    const repository = Option.isSome(pointer) ? path.dirname(path.dirname(path.resolve(root, '.jj', pointer.value.trim()))) : root
    const listed = yield* jj
      .text(['workspace', 'list', '-T', 'name ++ "\\t" ++ root ++ "\\n"'], { cwd: root, ignoreWorkingCopy: true })
      .pipe(Effect.orElseSucceed(() => ''))

    const name = lines(listed).flatMap(line => {
      const [named = '', folder = ''] = line.split('\t')
      return folder === root ? [named] : []
    })[0]
    const checkout: VcsCheckout = { kind: repository === root ? 'root' : 'workspace', name: name ?? 'default', repository }
    return checkout
  })

  /** The git worktree a top level is: a linked worktree's common directory is the main checkout's `.git`. */
  const gitCheckout = Effect.fn('vcs checkout git')(function* (root: string) {
    const common = yield* git.text(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root }).pipe(Effect.option)

    const repository = Option.isSome(common) && path.basename(common.value) === '.git' ? path.dirname(common.value) : root
    const checkout: VcsCheckout = { kind: repository === root ? 'root' : 'worktree', name: path.basename(root), repository }
    return checkout
  })

  /**
   * The repository the directory is in, asked of the CLIs themselves so a workspace's subfolder finds its root: jj first
   * when its backend is on, because a colocated checkout is Jujutsu's, then git. The commands run in the checkout the
   * folder is in, so `@` and HEAD are that workspace's or worktree's.
   */
  const locate = Effect.fn('vcs locate')(function* (input: { readonly root?: string | undefined; readonly thread?: string | undefined }) {
    const start = yield* startOf(input)
    // No `jj` on this machine fails the probe the same way: the repository reads through git.
    const jjRoot = jjBackend ? yield* jj.root({ cwd: start }).pipe(Effect.option) : Option.none()
    if (Option.isSome(jjRoot)) return { root: jjRoot.value, vcs: 'jj' as const }
    const gitRoot = yield* git.text(['rev-parse', '--show-toplevel'], { cwd: start }).pipe(Effect.option)
    if (Option.isSome(gitRoot)) return { root: gitRoot.value, vcs: 'git' as const }
    return yield* notFound(
      start,
      `${start} is not inside a git or jj repository.`,
      `Run \`git init\` (or \`jj git init\`) in ${start}, or pick another repository (\`--root <path>\`).`,
    )
  })

  const jjLog = Effect.fn('vcs log jj')(function* (root: string, revset: string, limit: number) {
    // The one snapshot a History refresh takes: the revset names `@`, so it has to see the edits no jj command recorded
    // yet. Everything else that refresh reads (`vcs checkout`, the frozen revision a row shows) skips the snapshot.
    const output = yield* jj.text(['log', '--no-graph', '-r', revset, '--limit', String(limit + 1), '-T', jjRevisionTemplate], {
      cwd: root,
      maxOutputBytes: logOutputBytes,
    })

    const revisions = lines(output).flatMap((line): globalThis.Array<Unplaced> => {
      const decoded = decodeJjRevision(line)
      if (Option.isNone(decoded)) return []
      const raw = decoded.value
      return [
        {
          changeId: raw.changeId,
          shortId: raw.shortId,
          uniquePrefix: raw.uniquePrefix,
          commitId: raw.commitId,
          description: raw.description,
          empty: raw.empty,
          author: raw.author,
          timestamp: raw.timestamp * 1000,
          parents: raw.parents,
          bookmarks: [...raw.localBookmarks.map((name): VcsRef => ({ name, remote: null })), ...raw.remoteBookmarks.map(remoteRef)],
          tags: raw.tags,
          workspaces: raw.workspaces.map(unlabelled),
          workingCopy: raw.workingCopy,
          conflict: raw.conflict,
          immutable: raw.immutable,
        },
      ]
    })
    return { revisions, defaultWorkspace: 'default', extra: 0, revset, landedHidden: 0 }
  })

  /**
   * How many revisions the current view left out as landed, counted up to `limit + 1` (one past says "more"): the same
   * request's log took the snapshot, so this read skips it.
   */
  const jjLandedHidden = Effect.fn('vcs landed hidden jj')(function* (root: string, limit: number) {
    const output = yield* jj.text(['log', '--no-graph', '-r', jjLandedRevset, '--limit', String(limit + 1), '-T', '"x\\n"'], {
      cwd: root,
      ignoreWorkingCopy: true,
    })

    return lines(output).length
  })

  const landedCopiesOf = makeLandedCopies(jj)

  /**
   * Trunk descriptions under the trunk heads' commit ids: the panel refreshes often, the trunk rarely moves. Every
   * workspace of a repository has the same heads, so they share one entry (keyed by root, serve held one 1.35 MB copy
   * per workspace the panel opened). The oldest entry leaves past `trunkDescriptionsKept`: a moved trunk's old heads.
   */
  const trunkDescriptionsByHeads = new Map<string, ReadonlySet<string>>()

  /** The trunk's heads and every first description line it holds, read again only when a head moved. */
  const jjTrunkDescriptions = Effect.fn('vcs trunk descriptions jj')(function* (root: string) {
    const heads = lines(yield* jj.text(['log', '--no-graph', '-r', jjTrunk, '-T', 'commit_id ++ "\\n"'], { cwd: root, ignoreWorkingCopy: true }))
    const key = heads.toSorted().join(' ')
    const cached = trunkDescriptionsByHeads.get(key)
    if (cached !== undefined) return { heads: new Set(heads), descriptions: cached }

    const output = yield* jj.text(['log', '--no-graph', '-r', jjTrunkHistoryRevset, '-T', 'description.first_line() ++ "\\n"'], {
      cwd: root,
      ignoreWorkingCopy: true,
      maxOutputBytes: logOutputBytes,
    })
    const descriptions = new Set(lines(output).map(line => line.trim()))
    trunkDescriptionsByHeads.set(key, descriptions)
    const oldest = trunkDescriptionsByHeads.keys().next()
    if (trunkDescriptionsByHeads.size > trunkDescriptionsKept && oldest.done !== true) trunkDescriptionsByHeads.delete(oldest.value)

    return { heads: new Set(heads), descriptions }
  })

  /**
   * The current view with the landed copies left out (`landedCopies`): read past `limit` when copies leave, so the view
   * still lists `limit` revisions, up to `landedReadBound`. `landedHidden` counts the copies it left out.
   */
  const jjWorkLog = Effect.fn('vcs log jj work')(function* (root: string, limit: number) {
    let readLimit = limit
    for (;;) {
      const read = yield* jjLog(root, jjWorkRevset, readLimit)
      const trunk = yield* jjTrunkDescriptions(root)
      // The cached trunk titles narrow the read: only a revision whose title the trunk holds can be a copy.
      const copies = yield* landedCopiesOf({
        cwd: root,
        base: jjTrunk,
        candidates: read.revisions.flatMap(revision => {
          const subject = revision.description.trim()
          return subject !== '' && !trunk.heads.has(revision.commitId) && trunk.descriptions.has(subject) ? [{ commitId: revision.commitId, subject }] : []
        }),
      })
      const hidden = landedCopies({ revisions: read.revisions, trunkHeads: trunk.heads, copies })
      const revisions = read.revisions.filter(revision => !hidden.has(revision.commitId))
      const exhausted = read.revisions.length <= readLimit || readLimit >= landedReadBound
      if (exhausted || revisions.length > limit) return { ...read, revisions, landedHidden: hidden.size }
      readLimit = Math.min(readLimit * 4, landedReadBound)
    }
  })

  /** Every worktree of a git repository: its folder name and the commit its HEAD is at. */
  const gitWorktrees = (root: string) =>
    Effect.map(git.text(['worktree', 'list', '--porcelain'], { cwd: root }), output =>
      output.split('\n\n').flatMap(block => {
        const folder = block.split('\n').find(line => line.startsWith('worktree '))
        const head = block.split('\n').find(line => line.startsWith('HEAD '))
        return folder === undefined || head === undefined ? [] : [{ name: path.basename(folder.slice('worktree '.length)), head: head.slice('HEAD '.length) }]
      }),
    )

  /** HEAD's commit, or null on a branch with no commit yet. */
  const gitHead = (root: string) =>
    Effect.map(git.raw(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: root }), result => (result.exitCode === 0 ? result.stdout.trim() : null))

  /**
   * The refs a git repository's trunk lives at: the remotes' `main`, `master` and `trunk` branches, else the local ones, so a
   * repository that was never pushed still knows which of its commits main holds.
   */
  const gitTrunkRefs = Effect.fn('vcs trunk refs git')(function* (root: string) {
    const remote = lines(yield* git.text(['for-each-ref', '--format=%(refname)', ...remoteTrunkGlobs], { cwd: root }))
    if (Array.isReadonlyArrayNonEmpty(remote)) return remote

    return lines(yield* git.text(['for-each-ref', '--format=%(refname)', ...[...trunkNames].map(name => `refs/heads/${name}`)], { cwd: root }))
  })

  const gitLog = Effect.fn('vcs log git')(function* (
    root: string,
    revset: string | undefined,
    limit: number,
    hideLanded: boolean,
    paths: ReadonlyArray<string>,
  ) {
    const worktrees = yield* gitWorktrees(root)
    const head = yield* gitHead(root)
    const format = ['%H', '%h', '%P', '%T', '%an', '%at', '%D', '%s'].join('%x1f')
    // The current view: HEAD, every local branch, every worktree's HEAD and the remotes' trunks, so a side branch has a
    // line to join. With the landed commits hidden, the trunks' parents are excluded, which leaves out everything the
    // trunk already holds and keeps its own head. Revisions a caller names come after `--end-of-options`, so none of them
    // can be read as a flag.
    const currentView = [
      ...(head === null ? [] : ['HEAD']),
      '--branches',
      ...remoteTrunkGlobs.map(glob => `--glob=${glob}`),
      ...worktrees.flatMap(worktree => (/^0+$/.test(worktree.head) ? [] : [worktree.head])),
    ]
    // `ref^@` is a ref's parents: excluding them excludes every commit the trunk holds, its head aside.
    const exclusions = hideLanded && revset === undefined ? (yield* gitTrunkRefs(root)).map(ref => `${ref}^@`) : []
    const view = [...currentView, ...(Array.isReadonlyArrayEmpty(exclusions) ? [] : ['--not', ...exclusions])]
    const revisions = revset === undefined ? view : ['--end-of-options', ...revset.split(/\s+/)]
    const pathspec = Array.isReadonlyArrayEmpty(paths) ? [] : ['--', ...paths]
    const output = yield* git.text(
      ['log', '--no-color', '--topo-order', '--decorate=full', `--format=%x1e${format}`, '-n', String(limit + 1), ...revisions, ...pathspec],
      {
        cwd: root,
        maxOutputBytes: logOutputBytes,
      },
    )
    const records = output
      .split('\u001e')
      .map(record => record.trim())
      .filter(record => record.length > 0)
      .map(record => {
        const [commitId = '', shortId = '', parents = '', tree = '', author = '', time = '0', decorated = '', ...subject] = record.split('\u001f')
        return {
          commitId,
          shortId,
          parents: parents.split(' ').filter(parent => parent.length > 0),
          tree,
          author,
          time,
          decorated,
          subject: subject.join('\u001f'),
        }
      })
    const trees = new Map(records.map(record => [record.commitId, record.tree]))
    const current = path.basename(root)
    const unplaced = records.map((record): Unplaced => {
      const decoration = decorations(record.decorated)
      const firstParent = record.parents[0]
      const parentTree = firstParent === undefined ? emptyTree : trees.get(firstParent)
      return {
        changeId: record.commitId,
        shortId: record.shortId,
        uniquePrefix: '',
        commitId: record.commitId,
        description: record.subject,
        empty: parentTree === record.tree,
        author: record.author,
        timestamp: Number(record.time) * 1000,
        parents: record.parents,
        bookmarks: decoration.bookmarks,
        tags: decoration.tags,
        workspaces: worktrees.filter(worktree => worktree.head === record.commitId).map(worktree => unlabelled(worktree.name)),
        workingCopy: decoration.head && worktrees.some(worktree => worktree.name === current && worktree.head === record.commitId),
        conflict: false,
        immutable: false,
      }
    })
    const uncommitted = revset === undefined && Array.isReadonlyArrayEmpty(paths) ? yield* gitUncommitted(root, head) : null

    const listed = uncommitted === null ? unplaced : [uncommitted, ...unplaced.map(revision => ({ ...revision, workingCopy: false }))]
    // The landed commits the view left out: every ancestor of the trunks' parents, counted up to one past `limit`.
    const landedHidden = Array.isReadonlyArrayEmpty(exclusions)
      ? 0
      : Number((yield* git.text(['rev-list', '--count', `--max-count=${limit + 1}`, ...exclusions], { cwd: root })).trim()) || 0

    return {
      revisions: listed,
      defaultWorkspace: worktrees[0]?.name ?? current,
      extra: uncommitted === null ? 0 : 1,
      landedHidden,
      revset: revset ?? ['HEAD --branches', ...(Array.isReadonlyArrayEmpty(exclusions) ? [] : ['--not', ...exclusions])].join(' '),
    }
  })

  /** Uncommitted paths: staged, unstaged and untracked, each once (`git status --porcelain`). */
  const gitStatus = (root: string) =>
    Effect.map(git.text(['status', '--porcelain=v1', '--untracked-files=all', '--no-renames'], { cwd: root, maxOutputBytes: logOutputBytes }), output =>
      lines(output).map(line => ({ code: line.slice(0, 2), path: line.slice(3) })),
    )

  /**
   * Git's working copy as the graph's top row, like jj's `@` (VS Code's Git Graph "Uncommitted changes"): staged,
   * unstaged and untracked changes on top of HEAD. Null when the working tree is clean.
   */
  const gitUncommitted = Effect.fn('vcs uncommitted git')(function* (root: string, head: string | null) {
    const status = yield* gitStatus(root)
    if (status.length === 0) return null
    const now = yield* Clock.currentTimeMillis
    const author = yield* git.raw(['config', 'user.name'], { cwd: root })

    const unplaced: Unplaced = {
      changeId: workingCopyId,
      shortId: workingCopyId,
      uniquePrefix: '',
      commitId: workingCopyId,
      description: uncommittedTitle,
      empty: false,
      author: author.exitCode === 0 ? author.stdout.trim() : '',
      timestamp: now,
      parents: head === null ? [] : [head],
      bookmarks: [],
      tags: [],
      workspaces: [],
      workingCopy: true,
      // `UU`, `AA`, `DU`…: a path git left unmerged.
      conflict: status.some(entry => entry.code.includes('U') || entry.code === 'AA' || entry.code === 'DD'),
      immutable: false,
    }
    return unplaced
  })

  /** The working copy's patch against HEAD (the empty tree before a first commit), untracked files included. */
  const gitUncommittedPatch = Effect.fn('vcs uncommitted patch git')(function* (root: string, path?: string) {
    const base = (yield* gitHead(root)) ?? emptyTree
    const tracked = yield* git.text(['diff', '--no-color', '-M', base, '--', ...(path === undefined ? [] : [path])], {
      cwd: root,
      maxOutputBytes: logOutputBytes,
    })
    const untracked = (yield* gitStatus(root)).filter(entry => entry.code === '??' && (path === undefined || entry.path === path)).slice(0, untrackedPatches)
    const added = yield* Effect.forEach(
      untracked,
      entry => Effect.map(git.raw(['diff', '--no-color', '--no-index', '--', '/dev/null', entry.path], { cwd: root }), result => result.stdout.trimEnd()),
      { concurrency: 4 },
    )

    return [tracked, ...added].filter(part => part.length > 0).join('\n')
  })

  const gitUncommittedShow = Effect.fn('vcs uncommitted show git')(function* (root: string) {
    const base = (yield* gitHead(root)) ?? emptyTree
    const changes = yield* git.text(['diff', '--name-status', '-M', base], { cwd: root, maxOutputBytes: logOutputBytes })
    const untracked = (yield* gitStatus(root)).filter(entry => entry.code === '??')
    const patch = yield* gitUncommittedPatch(root)

    const files = withCounts(
      [...FileChanges.fromGitNameStatus(changes), ...untracked.map(entry => ({ path: entry.path, status: FileChanges.statusOf('A') }))],
      patch,
    )
    return { changeId: workingCopyId, commitId: workingCopyId, description: uncommittedTitle, files }
  })

  /**
   * One revision's git-format patch, or one file's, cut at `patchBytes` (the bound keeps the end, so it reads one byte
   * more). A frozen revision answers from JJ's last snapshot; the working copy row (`@`) is what the snapshot is for.
   */
  const jjPatch = (root: string, revision: string, path?: string) =>
    jj.text(['diff', '--git', '-r', revision, ...(path === undefined ? [] : ['--', `root-file:${JSON.stringify(path)}`])], {
      cwd: root,
      maxOutputBytes: logOutputBytes,
      ignoreWorkingCopy: revision !== workingCopyId,
    })
  const gitPatch = (root: string, revision: string, path?: string) =>
    git.text(['show', '--format=', '--patch', '--no-color', '-M', '--end-of-options', revision, ...(path === undefined ? [] : ['--', path])], {
      cwd: root,
      maxOutputBytes: logOutputBytes,
    })

  /** A path as a jj fileset names it exactly, whatever characters it holds. */
  const rootFile = (path: string) => `root-file:${JSON.stringify(path)}`

  /** The revision a read answers at: `revision`, else `fallback` when the first names nothing any more. */
  const atRevision = Effect.fn('vcs at revision')(function* (
    located: { readonly root: string; readonly vcs: 'jj' | 'git' },
    input: { readonly revision: string; readonly fallback?: string | undefined },
  ) {
    const resolve = (revision: string) =>
      located.vcs === 'jj'
        ? jj
            .text(['log', '--no-graph', '-r', revision, '--limit', '1', '-T', 'change_id ++ " " ++ commit_id'], {
              cwd: located.root,
              ignoreWorkingCopy: true,
            })
            .pipe(
              Effect.map(line => {
                const [changeId = '', commitId = ''] = line.split(' ')
                return commitId === '' ? null : { changeId, commitId }
              }),
              Effect.orElseSucceed(() => null),
            )
        : git
            .raw(['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`], { cwd: located.root })
            .pipe(Effect.map(result => (result.exitCode === 0 ? { changeId: result.stdout.trim(), commitId: result.stdout.trim() } : null)))
    const first = yield* resolve(input.revision)
    if (first !== null) return first
    const second = input.fallback === undefined ? null : yield* resolve(input.fallback)
    if (second !== null) return second
    return yield* new VcsRevisionNotFound({
      revision: input.revision,
      message: `No revision ${input.revision}${input.fallback === undefined ? '' : ` or ${input.fallback}`} in ${located.root}.`,
      hint: 'The change was abandoned or its commit collected: open the current version instead.',
    })
  })

  /** Which of `paths` the commit holds as files, in the order asked. */
  const filesAt = Effect.fn('vcs files at')(function* (
    located: { readonly root: string; readonly vcs: 'jj' | 'git' },
    commitId: string,
    paths: ReadonlyArray<string>,
  ) {
    const listed =
      located.vcs === 'jj'
        ? yield* jj.text(['file', 'list', '-r', commitId, '--', ...paths.map(rootFile)], {
            cwd: located.root,
            maxOutputBytes: logOutputBytes,
            ignoreWorkingCopy: true,
          })
        : yield* git.text(['ls-tree', '-r', '-z', '--name-only', '--end-of-options', commitId, '--', ...paths], {
            cwd: located.root,
            maxOutputBytes: logOutputBytes,
          })
    const files = new Set(listed.split(located.vcs === 'jj' ? '\n' : '\u0000'))

    return paths.filter(path => files.has(path))
  })

  const revisionNotFound = (root: string, revision: string) =>
    new VcsRevisionNotFound({ revision, message: `No revision ${revision} in ${root}.`, hint: 'Pick a revision the graph lists, or refresh it.' })

  const jjShow = Effect.fn('vcs show jj')(function* (root: string, revision: string) {
    // A row of the graph names a frozen revision: three reads, none of which may snapshot. The uncommitted row is `@`.
    const frozen = revision !== workingCopyId
    const head = yield* jj.text(['log', '--no-graph', '-r', revision, '--limit', '1', '-T', jjShowTemplate], { cwd: root, ignoreWorkingCopy: frozen }).pipe(
      Effect.catchIf(
        failed => failed.kind === 'missing-revision',
        () => Effect.fail(revisionNotFound(root, revision)),
      ),
    )
    const decoded = decodeJjShow(head)
    if (Option.isNone(decoded)) return yield* notFound(root, `jj printed no revision for ${revision}.`, 'Pick a revision the graph lists, or refresh it.')
    const summary = yield* jj.text(['diff', '--summary', '-r', decoded.value.commitId], {
      cwd: root,
      maxOutputBytes: logOutputBytes,
      ignoreWorkingCopy: frozen,
    })
    const patch = yield* jjPatch(root, decoded.value.commitId)

    const files = withCounts(FileChanges.fromJjSummary(summary), patch)
    return { ...decoded.value, files }
  })

  const gitShow = Effect.fn('vcs show git')(function* (root: string, revision: string) {
    const head = yield* git.text(['show', '--no-patch', '--no-color', '--format=%H%x1f%B', '--end-of-options', revision], { cwd: root }).pipe(
      Effect.catchIf(
        failed => gitMissingRevision.test(failed.stderr),
        () => Effect.fail(revisionNotFound(root, revision)),
      ),
    )
    const [commitId = '', ...body] = head.split('\u001f')
    const changes = yield* git.text(['diff-tree', '--no-commit-id', '--name-status', '-r', '-M', '--root', '--end-of-options', commitId], {
      cwd: root,
      maxOutputBytes: logOutputBytes,
    })
    const patch = yield* gitPatch(root, commitId)

    const files = withCounts(FileChanges.fromGitNameStatus(changes), patch)
    return { changeId: commitId, commitId, description: body.join('\u001f').trim(), files }
  })

  /** Runs one git write and keeps both streams: git reports fetches and pushes on stderr. */
  const gitReport = (
    args: ReadonlyArray<string>,
    cwd: string,
    hint = 'Read the stderr message: the remote may need credentials, an upstream branch (`git push -u origin <branch>`) or a fetch first.',
  ) =>
    Effect.flatMap(git.raw(args, { cwd }), result =>
      result.exitCode === 0
        ? Effect.succeed(
            [result.stdout, result.stderr]
              .map(stream => stream.trim())
              .filter(stream => stream.length > 0)
              .join('\n'),
          )
        : Effect.fail(
            new GitCommandFailed({
              command: ['git', ...args].join(' '),
              exitCode: result.exitCode,
              stderr: result.stderr,
              hint,
            }),
          ),
    )

  /**
   * One write the VCS graph's menu or a drop runs, as its own operation: the jj arguments it means and, when git has the
   * same move, git's; each value a decoded revision or name. A write git has no clean match for refuses there with the
   * way to do it, and so does one aimed at git's uncommitted changes, which have no commit to name yet.
   */
  const historyWrite = <I extends { readonly root?: string; readonly thread?: string }>(
    operation: OperationDef<I, WriteOf<typeof vcsEdit>, ErrorOf<typeof vcsEdit>, 'mutation'>,
    backends: { readonly jj: (input: I) => ReadonlyArray<string>; readonly git?: (input: I) => ReadonlyArray<string> },
  ) =>
    contribute(operation).impl({
      name: `vcs-${operation.id.slice('vcs.'.length).replace('.', '-')}`,
      run: input =>
        Effect.gen(function* () {
          const located = yield* locate(input)
          if (located.vcs === 'jj') return written(located, yield* jj.report([...backends.jj(input)], { cwd: located.root }))
          const gitArgs = backends.git
          if (gitArgs === undefined)
            return yield* new VcsUnsupported({
              vcs: 'git',
              message: `${operation.id} rewrites a Jujutsu history; this repository is git.`,
              hint: 'Run the matching git command in a terminal, or colocate the repository with `jj git init --colocate`.',
            })
          if ('revision' in input && input.revision === workingCopyId)
            return yield* new VcsUnsupported({
              vcs: 'git',
              message: 'Uncommitted changes have no commit yet to name.',
              hint: 'Commit them first (`git commit`), then pick the new commit.',
            })

          const hint = 'Read the stderr message: a branch checked out in a worktree moves with `git reset` there, and a revert needs a clean working tree.'
          return written(located, yield* gitReport(gitArgs(input), located.root, hint))
        }),
    })

  const written = (located: { readonly root: string; readonly vcs: VcsKind }, output: string) => ({ root: located.root, vcs: located.vcs, output })

  return [
    contribute(vcsLog).impl({
      name: 'vcs-log',
      run: input =>
        Effect.gen(function* () {
          const located = yield* locate(input)
          const limit = input.limit ?? defaultLimit
          // The Schema's decoding default answers a transport's omitted field; `kernel.invoke` hands its typed input straight
          // to the implementation, so the same default is applied here.
          const hideLanded = input.hideLanded ?? true
          const paths = input.paths ?? []
          // A path filter reads the full view: the work view's landed-copy pass has no path-aware read.
          const jjWorkView = located.vcs === 'jj' && hideLanded && input.revset === undefined && paths.length === 0
          const read =
            located.vcs === 'git'
              ? yield* gitLog(located.root, input.revset, limit, hideLanded, paths)
              : jjWorkView
                ? yield* jjWorkLog(located.root, limit)
                : yield* jjLog(located.root, jjPathRevset(input.revset ?? jjFullRevset, paths), limit)
          const checkout = located.vcs === 'jj' ? yield* jjCheckout(located.root) : yield* gitCheckout(located.root)
          const landedHidden = jjWorkView ? Math.min(read.landedHidden + (yield* jjLandedHidden(located.root, limit)), limit + 1) : read.landedHidden
          // Git's uncommitted row comes on top of the `limit` commits, never in place of one.
          const listed = read.revisions.slice(0, limit + read.extra)
          const landmarks = landmarksOf(listed, read.defaultWorkspace)
          // Empty revisions leave before the lanes are laid out, so the graph draws what is shown; the current one and one a
          // bookmark names stay (a bookmark is a place to come back to).
          const current = landmarks.find(landmark => landmark.id === 'current')?.changeId ?? null
          const kept = (revision: Unplaced) => !revision.empty || revision.changeId === current || revision.bookmarks.length > 0
          const shown = input.hideEmpty === true ? listed.filter(kept) : listed
          // While the landed revisions are hidden, a branch that forked from one joins the trunk's head in the graph.
          const trunkChange =
            landmarks.find(landmark => landmark.id === 'trunk')?.changeId ?? landmarks.find(landmark => landmark.id === 'trunk-remote')?.changeId
          const trunkHead = hideLanded && input.revset === undefined ? shown.find(revision => revision.changeId === trunkChange)?.commitId : undefined
          const revisions = placed(shown, trunkHead ?? null)
          // One read of the threads that own these workspaces, so the graph names them instead of their `thread-<id>` folders.
          const kernel = yield* Kernel
          const labels = yield* workspaceLabels({ kernel, names: revisions.flatMap(revision => revision.workspaces.map(workspace => workspace.name)) })

          return {
            root: located.root,
            vcs: located.vcs,
            revset: read.revset,
            revisions: revisions.map(revision => ({
              ...revision,
              workspaces: revision.workspaces.map(workspace => labels.get(workspace.name) ?? workspace),
            })),
            truncated: read.revisions.length > limit + read.extra,
            landedHidden,
            landmarks,
            checkout,
          }
        }),
    }),
    contribute(vcsShow).impl({
      name: 'vcs-show',
      run: input =>
        Effect.gen(function* () {
          const located = yield* locate(input)
          const shown =
            located.vcs === 'jj'
              ? yield* jjShow(located.root, input.revision)
              : input.revision === workingCopyId
                ? yield* gitUncommittedShow(located.root)
                : yield* gitShow(located.root, input.revision)

          return { root: located.root, vcs: located.vcs, ...shown }
        }),
    }),
    contribute(vcsDiff).impl({
      name: 'vcs-diff',
      run: input =>
        Effect.gen(function* () {
          const located = yield* locate(input)
          const gitRead = () =>
            input.revision === workingCopyId ? gitUncommittedPatch(located.root, input.path) : gitPatch(located.root, input.revision, input.path)
          const patch = located.vcs === 'jj' ? yield* jjPatch(located.root, input.revision, input.path) : yield* gitRead()

          return { root: located.root, vcs: located.vcs, patch: patch.slice(0, patchBytes), truncated: patch.length > patchBytes }
        }),
    }),
    contribute(vcsPaths).impl({
      name: 'vcs-paths',
      run: input =>
        Effect.gen(function* () {
          const located = yield* locate(input)
          const at = yield* atRevision(located, input)
          const present = yield* filesAt(located, at.commitId, input.paths)

          return { ...located, ...at, present }
        }),
    }),
    contribute(vcsFile).impl({
      name: 'vcs-file',
      run: input =>
        Effect.gen(function* () {
          const located = yield* locate(input)
          const at = yield* atRevision(located, input)
          // `jj file show` of a folder prints every file under it: only a path the revision holds as a file is read.
          const [present] = yield* filesAt(located, at.commitId, [input.path])
          if (present === undefined)
            return yield* new VcsPathNotFound({
              path: input.path,
              revision: input.revision,
              message: `${input.path} is no file of revision ${input.revision}.`,
              hint: 'It was added later, removed before, or is a folder: open the current version instead.',
            })
          const text =
            located.vcs === 'jj'
              ? yield* jj.raw(['file', 'show', '-r', at.commitId, '--', rootFile(input.path)], {
                  cwd: located.root,
                  maxOutputBytes: fileBytes + 1,
                  ignoreWorkingCopy: true,
                })
              : (yield* git.raw(['cat-file', 'blob', `${at.commitId}:${input.path}`], { cwd: located.root, maxOutputBytes: fileBytes + 1, untrimmed: true }))
                  .stdout
          // Over the bound the reader keeps the tail behind a marker: no part of it is the file's start, so none is shown.
          const truncated = new TextEncoder().encode(text).length > fileBytes
          const binary = !truncated && text.includes('\u0000')

          return { ...located, ...at, path: input.path, text: truncated || binary ? '' : text, binary, truncated }
        }),
    }),
    contribute(vcsFetch).impl({
      name: 'vcs-fetch',
      run: input =>
        Effect.gen(function* () {
          const located = yield* locate(input)
          const remote = input.remote === undefined ? [] : [input.remote]
          if (located.vcs === 'jj') {
            const output = yield* jj.report(['git', 'fetch', ...(input.remote === undefined ? [] : ['--remote', input.remote])], {
              cwd: located.root,
            })
            return written(located, output)
          }

          return written(located, yield* gitReport(['fetch', '--no-color', ...remote], located.root))
        }),
    }),
    contribute(vcsPush).impl({
      name: 'vcs-push',
      run: input =>
        Effect.gen(function* () {
          const located = yield* locate(input)
          if (located.vcs === 'jj') {
            const output = yield* jj.report(['git', 'push', ...(input.bookmark === undefined ? [] : ['--bookmark', input.bookmark])], {
              cwd: located.root,
            })
            return written(located, output)
          }

          const branch = input.bookmark === undefined ? [] : ['origin', input.bookmark]
          return written(located, yield* gitReport(['push', '--no-color', ...branch], located.root))
        }),
    }),
    historyWrite(vcsDescribe, { jj: input => ['describe', '-r', input.revision, '-m', input.message] }),
    historyWrite(vcsEdit, { jj: input => ['edit', '-r', input.revision] }),
    historyWrite(vcsNew, { jj: input => ['new', '-r', input.revision] }),
    historyWrite(vcsDuplicate, { jj: input => ['duplicate', '-r', input.revision] }),
    historyWrite(vcsRevert, { jj: input => ['revert', '-r', input.revision, '-o', '@'], git: input => ['revert', '--no-edit', input.revision] }),
    historyWrite(vcsRebase, { jj: input => ['rebase', rebaseFlag[input.what ?? 'source'], input.revision, '-o', input.onto] }),
    // Neither a name nor a revision can start with `-` (their Schemas), so git reads both as operands.
    historyWrite(vcsBookmarkSet, {
      jj: input => ['bookmark', 'set', '--allow-backwards', '-r', input.revision, '--', input.name],
      git: input => ['branch', '--force', input.name, input.revision],
    }),
    historyWrite(vcsTagSet, {
      jj: input => ['tag', 'set', '--allow-move', '-r', input.revision, '--', input.name],
      git: input => ['tag', '--force', input.name, input.revision],
    }),
    historyWrite(vcsAbandon, { jj: input => ['abandon', '-r', input.revision] }),
    contribute(vcsUndo).impl({
      name: 'vcs-undo',
      run: input =>
        Effect.gen(function* () {
          const located = yield* locate(input)
          if (located.vcs === 'git')
            return yield* new VcsUnsupported({
              vcs: 'git',
              message: 'Git keeps no operation log, so there is no last operation to undo.',
              hint: 'Find the previous state with `git reflog`, then move back to it with `git reset` in a terminal.',
            })

          return written(located, yield* jj.report(['undo'], { cwd: located.root }))
        }),
    }),
  ]
}
