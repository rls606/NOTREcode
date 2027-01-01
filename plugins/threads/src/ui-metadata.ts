import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * Threads: every thread, grouped by state, project or folder, searchable, with its row actions. One list, so no param; the
 * left sidebar holds it by default (the shell's default layout names this kind).
 */
export const threadListPanel = {
  _tag: 'PanelKind',
  plugin: 'threads',
  id: 'threads',
  title: 'Threads',
  category: 'work',
  icon: 'threads',
  multiple: false,
  description: 'Every thread, grouped by state, project or your own folders, with search, filters and row actions.',
  // A list that fills a sidebar or a pane, as DSH's thread list does: no centered page.
  pageColumn: false,
  keywords: 'conversations sessions history sidebar running working',
  // Lists the threads of the project the page's project scope chooses; its own project picker hides while scope is on.
  project: 'follows',
  // A sidebar’s list: its search and filters are the top.
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/threads/ui/thread-list' },
} satisfies UiContribution

/**
 * A thread row (`data-thread`, the list's rows and a thread's message box): Mod+. lists the exposed operations that take
 * a thread, Archive on Enter and Fork on Mod+Enter (Raycast's action panel). Two field names, because `threads.archive`
 * names it `thread` and `threads.fork` `threadId`.
 */
export const threadRowKind = {
  _tag: 'RowKind',
  plugin: 'threads',
  id: 'threads.thread',
  kind: 'thread',
  title: 'Thread',
  icon: 'chat',
  tone: 'thread',
  attribute: 'data-thread',
  labelPart: 'row-title',
  fields: ['threadId', 'thread'],
  rowActions: [
    'threads.archive',
    'threads.fork',
    'threads.rename',
    'threads.generateTitle',
    'threads.unarchive',
    'threads.export',
    'threads.setProject',
    'threads.diff',
  ],
} satisfies UiContribution

/**
 * The thread header's breadcrumb (owner 2026-12-12, dshfiles' subagent lineage): `Parent / Current ⌄` on a sub-thread,
 * `3 sub-threads ⌄` on a root that has some, each with its model. First in the bar's start group (plan progress 100,
 * ports 200), and on the bar, never in the ⋯: it is where the thread sits.
 */
export const threadBreadcrumb = {
  _tag: 'SlotItem',
  plugin: 'threads',
  slot: 'thread.header.lead',
  id: 'threads.breadcrumb',
  rank: 50,
  title: 'Thread lineage',
  // A phone folds the start chips into the ⋯: the way up and the family list stay on its one line.
  pinned: true,
  requires: ['threads.tree', 'threads.model', 'threads.facts'],
  source: { _tag: 'Island', module: '@notrecode/threads/ui/breadcrumb' },
} satisfies UiContribution

/**
 * The project page's Threads tab (`project.tabs`, contract C5): the thread list pinned to the project its island param
 * names, after the overview.
 */
export const projectThreads = {
  _tag: 'SlotItem',
  plugin: 'threads',
  slot: 'project.tabs',
  id: 'threads.project',
  title: 'Threads',
  after: ['projects.overview'],
  source: { _tag: 'Island', module: '@notrecode/threads/ui/project-threads' },
} satisfies UiContribution

/**
 * Over a folded sidebar's rail (`shell.rail-threads`): the threads that run or need the person — a question or an approval
 * waiting, a last turn that failed — as one tile each, so folding the sidebar no longer hides both. The layout draws it
 * over the rail's views while the area draws no list; the tiles come from one `threads.atWork` read and a press opens the
 * thread. Settings › Page regions hides it like any other item a person arranges.
 */
export const railThreadsItem = {
  _tag: 'SlotItem',
  plugin: 'threads',
  slot: 'shell.rail-threads',
  id: 'threads:rail',
  title: 'Threads that run or need you',
  rank: 100,
  requires: ['threads.atWork'],
  source: { _tag: 'Island', module: '@notrecode/threads/ui/rail-threads' },
} satisfies UiContribution

/** A phone's new-thread page opens on the threads to resume, above its composer (plans/09-decisions.md, Phone landing). */
export const phoneLandingThreads = {
  _tag: 'SlotItem',
  plugin: 'threads',
  slot: 'shell.phone-landing',
  id: 'threads:landing',
  title: 'Threads',
  rank: 100,
  source: { _tag: 'Island', module: '@notrecode/threads/ui/thread-list-landing' },
} satisfies UiContribution

/**
 * The prefill card above the new-thread composer (`threads.prefillLinks`, off by default): a link's `?q=`, `repo`,
 * `branch` and `environment` fill the draft, and the card says so and offers the link's model and mode as choices.
 */
export const prefillCard = {
  _tag: 'SlotItem',
  plugin: 'threads',
  slot: 'thread.composer.dock',
  id: 'threads.prefill-card',
  title: 'Filled from a link',
  rank: 50,
  source: { _tag: 'Island', module: '@notrecode/threads/ui/prefill-card' },
} satisfies UiContribution

/** The first-run card's folder screen: the new-thread page's folder picker, drawn by plugin-manager without importing it. */
export const setupProjectPicker = {
  _tag: 'SlotItem',
  plugin: 'threads',
  slot: 'setup.project',
  id: 'threads.setup-project',
  title: 'Project folder',
  source: { _tag: 'Island', module: '@notrecode/threads/ui/setup-project' },
} satisfies UiContribution

/**
 * The palette's Threads tab (DSH's ⌘K): its recent threads before anything is typed, each with its state and age read from
 * `threads.facts`, then the threads a query finds by title or text; a pick opens the thread.
 */
export const threadsPaletteScope = {
  _tag: 'PaletteScope',
  plugin: 'threads',
  id: 'threads.threads',
  title: 'Threads',
  prefix: 't',
  rank: 10,
  icon: 'chat',
  kind: 'Thread',
  tone: 'thread',
  rowKind: 'thread',
  search: {
    operation: 'threads.search',
    input: { query: '{query}', limit: '{limit}' },
    list: 'hits',
    notSearched: 'notSearched',
    target: 'thread.id',
    label: ['{thread.title}'],
    // The row's mark already says working/waiting/failed, and the palette adds the state word only when it is not idle
    // (council 2026-12-14): project and age are what tell two threads of the same title apart. A thread with no project
    // ran on this machine, the word the composer's own folder chip uses, so the line never reads an age alone.
    source: ['{thread.project|name}', 'This machine'],
    detail: ['{thread.updatedAt|ago}'],
    // An archived hit's actions page offers Unarchive, never a second Archive (council 2026-12-14).
    archived: '{thread.archivedAt}',
  },
  recent: {
    title: 'Recent threads',
    operation: 'threads.list',
    input: { limit: '{limit}' },
    list: 'threads',
    target: 'id',
    label: ['{title}'],
    source: ['{project|name}', 'This machine'],
    detail: ['{updatedAt|ago}'],
    archived: '{archivedAt}',
  },
  facts: { operation: 'threads.facts', input: { threads: '{targets}' }, list: 'facts', match: 'thread' },
  state: ['{facts.state}'],
  open: { command: 'page.thread.open', input: { threadId: '{target}' } },
} satisfies UiContribution

/** The palette's Messages tab: the message a query matched, under its thread's title; a pick opens that thread at that message. */
export const messagesPaletteScope = {
  _tag: 'PaletteScope',
  plugin: 'threads',
  id: 'threads.messages',
  title: 'Messages',
  prefix: 'm',
  rank: 20,
  icon: 'mail',
  kind: 'Message',
  tone: 'message',
  rowKind: 'thread',
  search: {
    operation: 'threads.search',
    input: { query: '{query}', limit: '{limit}' },
    list: 'hits',
    notSearched: 'notSearched',
    target: 'thread.id',
    label: ['{snippet}', '{thread.title}'],
    open: { message: '{message}' },
    // Its own thread is the line a message does not repeat (council round 2): the project and the age place it instead.
    source: ['{thread.project|name}', 'This machine'],
    detail: ['{thread.updatedAt|ago}'],
    archived: '{thread.archivedAt}',
  },
  open: { command: 'page.thread.open', input: { threadId: '{target}' } },
} satisfies UiContribution

/**
 * A query nothing matched, used with a thread (council 2026-12-14, Raycast's `Use "…" with…`): the text becomes a new
 * thread's draft, in its message box, so Enter drafts and never sends. Rank 10: the first row the palette offers, the
 * one Enter runs.
 */
export const draftThreadFallback = {
  _tag: 'PaletteFallback',
  plugin: 'threads',
  id: 'threads.draft',
  rank: 10,
  when: 'noMatches',
  label: ['Draft new thread'],
  icon: 'plus',
  tone: 'thread',
  keywords: 'new thread draft compose write message ask agent',
  command: 'page.thread.new',
  input: { draft: '{query}' },
} satisfies UiContribution

/** A query nothing matched, searched in the messages a thread keeps (the Messages scope, `m:`). */
export const searchMessagesFallback = {
  _tag: 'PaletteFallback',
  plugin: 'threads',
  id: 'threads.search-messages',
  rank: 30,
  when: 'noMatches',
  label: ['Search messages'],
  icon: 'mail',
  tone: 'message',
  keywords: 'search messages chat find text thread',
  command: 'page.palette.open',
  input: { query: 'm:{query}' },
} satisfies UiContribution

/**
 * The composer's `@t:`: the threads by title, with their project and age, a new thread's composer included. In a message,
 * `t:67cd6304` and a bare short id read as the thread's chip once its read finds it.
 */
export const threadsMentionSource = {
  _tag: 'MentionSource',
  plugin: 'threads',
  id: 'threads.threads',
  kind: 'thread',
  alias: 't',
  bareRefs: true,
  title: 'Threads and files',
  icon: 'chat',
  rank: 20,
  operation: 'threads.list',
  input: { limit: 100 },
  list: 'threads',
  target: 'id',
  label: ['{title}'],
  detail: ['{project|tail}', '{updatedAt|ago}'],
  chip: {
    // One read for every thread a draw names, matched back by the id or prefix each was written as.
    read: { operation: 'threads.titles', input: { threads: '{targets}' }, list: 'threads', match: 'ref' },
    label: ['{title}'],
    card: ['{project|tail}', 'Updated {updatedAt|ago}'],
    // The id the read resolved: a short id (`67cd6304`) opens the thread it names.
    open: { command: 'page.thread.open', input: { threadId: '{id}', newTab: true } },
  },
} satisfies UiContribution

/**
 * The composer's `@p:`: the known projects by name, with their folder (`projects.list`). The agent loop reads a
 * `@project:<folder>` token as that project's name, folder and open threads.
 */
export const projectsMentionSource = {
  _tag: 'MentionSource',
  plugin: 'threads',
  id: 'threads.projects',
  kind: 'project',
  alias: 'p',
  title: 'Projects',
  icon: 'folder',
  rank: 35,
  bare: 3,
  operation: 'projects.list',
  input: {},
  list: 'projects',
  target: 'path',
  label: ['{name}'],
  detail: ['{path|tail}'],
  search: ['{name} {path}'],
  chip: {
    read: { operation: 'projects.list', input: {}, list: 'projects', match: 'path' },
    label: ['{name}'],
    card: ['{path}'],
  },
} satisfies UiContribution

/**
 * Sets a project's picture, the one every place that names it draws instead of its initials (`projects.setImage`), or
 * clears it with `image: null` (a logo found in the folder, if any, shows again). The shared picture sheet's Use this
 * picture and the bubbles' Remove image run it.
 */
export const projectImage = {
  _tag: 'PageCommand',
  plugin: 'threads',
  id: 'page.threads.project.image',
  title: "Set a project's picture",
  description:
    'Set the picture the project `path` draws instead of its initials (`image`, a base64 data URL of a PNG, JPEG, WebP or SVG of at most 256 KB), or clear it with `image: null`. Only the picture changes: the folder is never written. Runs only when the person asked.',
  input: PageCommands.input(Schema.Struct({ path: Schema.NonEmptyString, image: Schema.NullOr(Schema.NonEmptyString) })),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'projects.setImage', input: { path: '{input.path}', image: '{input.image}' } },
} satisfies UiContribution
