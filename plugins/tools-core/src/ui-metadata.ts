import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/** Approval mode: one control per thread, read from the panel’s `threadId`, so two threads’ panels stay apart. */
export const approvalModePanel = {
  _tag: 'PanelKind',
  plugin: 'tools-core',
  id: 'approval-mode',
  title: 'Approval mode',
  category: 'people',
  icon: 'check',
  multiple: true,
  params: ['threadId'],
  description: 'Which tool calls in this thread wait for a person.',
  source: { _tag: 'Island', module: '@notrecode/tools-core/ui/approval-mode' },
} satisfies UiContribution

/** The same mode where a message is written: its name, and a menu that changes it for this thread. */
export const approvalModeChip = {
  _tag: 'SlotItem',
  plugin: 'tools-core',
  slot: 'thread.composer.start',
  id: 'tools-core.approval-mode',
  destinations: [{ slot: 'thread.composer.meter', title: 'footer under the composer' }],
  hideable: { peer: { slot: 'thread.composer.meter', id: 'tools-core.approval-mode-meter' } },
  title: 'Approval mode',
  after: ['core:attach'],
  // An open thread on a wide page shows it on the meter line instead (`approvalModeMeterChip`).
  when: [{ param: 'controls', not: 'meter' }],
  // Both halves are the approvals plugin's: with it off the row keeps what it had instead of an empty chip.
  requires: ['approvals.getMode', 'approvals.setMode'],
  source: { _tag: 'Island', module: '@notrecode/tools-core/ui/approval-mode-chip' },
} satisfies UiContribution

/**
 * The same chip on the meter line under the card, after the thread's folder, where an open thread on a wide page keeps
 * its settings (the threads plugin's `controls`, owner 2026-12-31).
 */
export const approvalModeMeterChip = {
  ...approvalModeChip,
  slot: 'thread.composer.meter',
  id: 'tools-core.approval-mode-meter',
  destinations: [{ slot: 'thread.composer.start', title: 'composer' }],
  hideable: { peer: { slot: 'thread.composer.start', id: 'tools-core.approval-mode' } },
  after: ['core:folder'],
  rank: 200,
  when: [{ param: 'controls', equals: 'meter' }],
} satisfies UiContribution

/**
 * The Files panel (dshfiles' editor: a workspace tree, the file with line numbers, Edit and Save): one thread's
 * workspace, from its `threadId`. `path` and `line` are what an opener names (a mention, a diff row, a check failure);
 * a panel already showing that file is focused instead of opened again.
 */
export const filesPanel = {
  _tag: 'PanelKind',
  plugin: 'tools-core',
  id: 'files',
  title: 'Files',
  category: 'code',
  icon: 'folder',
  multiple: true,
  // A viewer and editor: it takes the pane's width so lines and diffs stay whole.
  pageColumn: false,
  // `goto`: opened by Go to file (⌘P), the panel puts the caret in its Go to file box.
  params: ['threadId', 'path', 'line', 'goto', 'revision'],
  instanceKey: 'path',
  threadLauncher: true,
  description: 'Browse, read and edit the files in the thread’s workspace, and open any file on the machine by path.',
  paletteLabel: 'Open the file tree',
  keywords: 'file tree explorer editor workspace browse code viewer open any file path home volume recent folder markdown',
  // The file finder and tree are the top.
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/tools-core/ui/files' },
} satisfies UiContribution

/** The composer's `@f:`: the workspace's files and folders, ranked by `fs.mentions` (the .gitignore-aware walk). */
export const filesMentionSource = {
  _tag: 'MentionSource',
  plugin: 'tools-core',
  id: 'tools-core.files',
  kind: 'file',
  alias: 'f',
  title: 'Threads and files',
  icon: 'file',
  rank: 30,
  operation: 'fs.mentions',
  input: { query: '{query}', limit: '{limit}' },
  list: 'paths',
  layout: 'paths',
  needsThread: true,
  chip: {
    label: ['{target|name}'],
    card: ['{target}'],
    actions: [
      { label: 'Show in folder', macLabel: 'Show in Finder', command: 'page.toolscore.reveal', input: { path: '{target}' }, local: true },
      { label: 'Open in Files', command: 'page.toolscore.files.open', input: { path: '{target}' } },
      { label: 'Download', command: 'page.toolscore.files.download', input: { path: '{target}' } },
    ],
  },
} satisfies UiContribution

/**
 * Open a thread's Files panel at a file and line (a mention chip's Open in Files, a linked path, an agent pointing at
 * code): a layout move that changes nothing on disk, so an agent may run it as a person does. `thread` names the thread
 * the link sits in; without it the panel opens on the focused thread.
 */
export const filesOpenCommand = {
  _tag: 'PageCommand',
  plugin: 'tools-core',
  id: 'page.toolscore.files.open',
  title: 'Open a file in the Files panel',
  description:
    'Open the Files panel of `thread` (default: the focused thread) at `path` (a workspace file) and `line`, or on its tree when neither is given; a panel already showing that file is focused instead. `revision` (a jj or git commit) shows the file read-only as that revision held it.',
  input: PageCommands.input(
    Schema.Struct({
      thread: Schema.optionalKey(Schema.NonEmptyString),
      path: Schema.optionalKey(Schema.String),
      line: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
      revision: Schema.optionalKey(Schema.NonEmptyString),
    }),
  ),
  authority: 'any',
  needsThread: true,
  run: {
    _tag: 'OpenPanel',
    kind: 'files',
    params: { threadId: '{input.thread}', path: '{input.path}', line: '{input.line}', revision: '{input.revision}' },
  },
} satisfies UiContribution

/**
 * Go to file from anywhere on the page (VS Code's Quick Open, ⌘P / Ctrl+P): the focused thread's Files panel opens, or
 * comes forward, with the caret in its Go to file box. The browser's print dialog never opens: the page has nothing to
 * print, and the panel's own ⌘P inside it answers first. The panel is keyed by the path it shows and this names none, so
 * a Files panel already open for the thread is focused, keeping its file, and one opens only when none is.
 */
export const filesGoToFileCommand = {
  _tag: 'PageCommand',
  plugin: 'tools-core',
  id: 'page.toolscore.files.goto',
  title: 'Go to file',
  description:
    'Open the focused thread’s Files panel with the caret in its Go to file box, as ⌘P / Ctrl+P does anywhere on the page: type a workspace file name, or an absolute (`/…`) or home (`~/…`) path to open any file on the machine (a folder browses there). The Files panel already open for that thread is focused, and one opens only when none is. Read-only.',
  input: PageCommands.input(Schema.Struct({})),
  authority: 'any',
  readOnly: true,
  needsThread: true,
  keys: ['Mod+P'],
  palette: [
    { label: 'Go to file', icon: 'search', keywords: 'file files path quick open jump goto find browse home volume drive absolute markdown', input: {} },
  ],
  run: { _tag: 'OpenPanel', kind: 'files', params: { goto: 'file' } },
} satisfies UiContribution

/**
 * Every workspace path the page links (an answer's `[the file](src/a.ts:42)`, the review diff head, a failing test's
 * location, a Problems row) opens in Files, on the link's thread and line: priority 1, above host-open's editor (0),
 * as VS Code opens a path in its own editor before an external one. `address` makes the path a link too: a middle click or
 * Cmd+click shows the file in a browser tab.
 */
export const filesPathOpener = {
  _tag: 'PathOpener',
  plugin: 'tools-core',
  id: 'files',
  title: 'Open in Files',
  command: 'page.toolscore.files.open',
  input: { thread: '{threadId}', path: '{path}', line: '{line}', revision: '{revision}' },
  priority: 1,
  address: { file: '{path}', thread: '{threadId}' },
} satisfies UiContribution

/**
 * A page an agent wrote (an HTML report an answer names) opens as a page, in a browser tab of its own (`file-page.ts`,
 * sandboxed), with Copy link beside it. A surface that runs the command instead of following the address opens it in Files.
 * It is what the agent made, so it opens as it is on disk now, whether or not version control holds it.
 */
export const pagePathOpener = {
  _tag: 'PathOpener',
  plugin: 'tools-core',
  id: 'page',
  title: 'Open in a new tab',
  command: 'page.toolscore.files.open',
  input: { thread: '{threadId}', path: '{path}' },
  extensions: ['html', 'htm'],
  priority: 4,
  unversioned: true,
  address: { file: '{path}', thread: '{threadId}' },
  newTab: true,
} satisfies UiContribution

/**
 * Download one file to this browser (VS Code's explorer Download…, GitHub's Download raw file): an archive or a build
 * output an answer names, or the file the Files panel shows. `fs.download` makes a link that lives a few minutes and the
 * browser saves it as it saves any download, whatever its size. A person's choice: the file leaves the machine.
 */
export const filesDownloadCommand = {
  _tag: 'PageCommand',
  plugin: 'tools-core',
  id: 'page.toolscore.files.download',
  title: 'Download a file',
  description:
    "Download `path` to this browser: a file in the focused thread's workspace, or an absolute or `~/…` path on the server for its owner. The browser saves it as any download, whatever its size. A folder is refused: archive it first. Runs only when the person asked.",
  input: PageCommands.input(Schema.Struct({ path: Schema.NonEmptyString })),
  authority: 'human',
  needsThread: true,
  run: { _tag: 'Download', operation: 'fs.download', input: { path: '{input.path}', thread: '{threadId}' }, field: 'url' },
} satisfies UiContribution

/** What a link to an archive, installer or package, document, media or data file means: a file to take home, not to read. */
const archives = ['zip', 'tar', 'gz', 'tgz', 'bz2', 'tbz2', 'xz', 'txz', 'zst', '7z', 'rar', 'lz4', 'lzma']
const installers = ['dmg', 'pkg', 'iso', 'img', 'exe', 'msi', 'deb', 'rpm', 'apk', 'aab', 'ipa', 'appimage', 'jar', 'war', 'whl', 'vsix', 'xpi', 'crx']
const documents = ['pdf', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'epub']
const media = ['mp3', 'mp4', 'mov', 'mkv', 'webm', 'wav', 'flac', 'ogg', 'm4a']
const dataFiles = ['sqlite', 'db', 'parquet', 'bin', 'wasm']

/**
 * The files Files cannot show and a person wants on their own machine (an archive, an installer or package, an office
 * document, a recording, a database): a link to one downloads it, above Files (1), which could only say "Binary file".
 * Anything else still opens in Files, whose bar downloads it too. Above the code viewer (2) as well, which claims every
 * link pinned to a revision and has no code to show here; the file downloads as it is on disk now, and a build output no
 * revision holds (`unversioned`) downloads too.
 */
export const downloadPathOpener = {
  _tag: 'PathOpener',
  plugin: 'tools-core',
  id: 'download',
  title: 'Download',
  command: 'page.toolscore.files.download',
  input: { path: '{path}' },
  extensions: [...archives, ...installers, ...documents, ...media, ...dataFiles],
  priority: 3,
  unversioned: true,
} satisfies UiContribution

/** A file reference's Show in Finder, as a typed page command: a person's choice, since a window opens on the server's screen. */
export const revealPageCommand = {
  _tag: 'PageCommand',
  plugin: 'tools-core',
  id: 'page.toolscore.reveal',
  title: 'Show a file in Finder',
  description:
    "Show a workspace file or folder in the file manager of the machine notrecode runs on (`fs.reveal`), as a file reference's Show in Finder does. Only on that machine; runs only when the person asked.",
  input: PageCommands.input(Schema.Struct({ path: Schema.NonEmptyString })),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'fs.reveal', input: { path: '{input.path}' } },
} satisfies UiContribution

/**
 * The palette's Files tab (`f:`): the focused thread's workspace files a query names; a pick mentions the file in that
 * thread's message box, as the composer's `@f:` does.
 */
export const filesPaletteScope = {
  _tag: 'PaletteScope',
  plugin: 'tools-core',
  id: 'tools-core.files',
  title: 'Files',
  prefix: 'f',
  rank: 30,
  icon: 'file',
  kind: 'File',
  tone: 'file',
  search: { operation: 'fs.mentions', input: { query: '{query}', limit: '{limit}' }, list: 'paths' },
  open: { command: 'page.composer.type', input: { text: ' @file:{target} ', append: true } },
  needsThread: true,
} satisfies UiContribution

/** A query nothing matched, searched in the focused thread's files (the Files scope, `f:`). */
export const searchFilesFallback = {
  _tag: 'PaletteFallback',
  plugin: 'tools-core',
  id: 'tools-core.search-files',
  rank: 40,
  when: 'noMatches',
  label: ['Search files'],
  icon: 'search',
  tone: 'file',
  keywords: 'search files path find folder workspace',
  // The Files scope searches the focused thread's workspace: with no thread the row would lead nowhere.
  needsThread: true,
  command: 'page.palette.open',
  input: { query: 'f:{query}' },
} satisfies UiContribution

/**
 * A query that spells a path, opened as one (council 2026-12-14): the Files panel of the focused thread shows the file,
 * a folder browses there. The pattern is what "looks like a path" means: a separator, a home marker, or a dotted
 * extension, and the row is listed last, after what could be made or searched.
 */
export const openPathFallback = {
  _tag: 'PaletteFallback',
  plugin: 'tools-core',
  id: 'tools-core.open-path',
  rank: 50,
  when: 'path',
  pattern: '[/\\\\~]|\\.[A-Za-z0-9]+$',
  label: ['Open {query}'],
  icon: 'file',
  tone: 'file',
  keywords: 'open path file folder browse editor',
  // A path opens in the focused thread's Files panel.
  needsThread: true,
  command: 'page.toolscore.files.open',
  input: { path: '{query}' },
} satisfies UiContribution
