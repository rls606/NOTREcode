import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The Packs panel the plugin manager contributes (`VISION.md` line 380): browsing packs, previewing one and installing
 * it belongs to this plugin, so its kind is declared next to the plugin and its component is the island the page fetches
 * from `@notrecode/plugin-manager/ui/packs` when the panel is drawn — never with the page's first load.
 */
export const packsPanel = {
  _tag: 'PanelKind',
  plugin: 'plugin-manager',
  id: 'packs',
  title: 'Packs',
  category: 'system',
  description: 'Plugin packs to install in one step.',
  icon: 'install',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/packs' },
} satisfies UiContribution

/**
 * Discover, the marketplace (Raycast Store, VS Code's Extensions): every plugin `plugins.catalog` lists, with its pitch,
 * screenshots and one switch. `plugin` opens it on one plugin's page (the Agent toolkit's owner links); two panels keep
 * their own search, filters and open plugin in the URL (rule 7).
 */
export const discoverPanel = {
  _tag: 'PanelKind',
  plugin: 'plugin-manager',
  id: 'discover',
  title: 'Discover',
  category: 'system',
  description: 'Every plugin this installation has and every plugin its catalogs list, to read about and enable.',
  icon: 'search',
  multiple: true,
  params: ['plugin'],
  keywords: 'discover marketplace store plugins catalog install enable',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/discover' },
} satisfies UiContribution

/**
 * Customize (the desktop apps' Customize): one panel whose tabs are declared as slot items on `customize.tab`, so MCP
 * servers and Plugins sit in one place and a plugin adds a tab of its own without the shell knowing its name. Two panels
 * keep their own tab in the URL (`params: ['tab']`).
 */
export const customizePanel = {
  _tag: 'PanelKind',
  plugin: 'plugin-manager',
  id: 'customize',
  title: 'Customize',
  category: 'system',
  description: 'MCP servers, plugins, and any other tab a plugin adds here.',
  icon: 'settings',
  multiple: true,
  params: ['tab'],
  keywords: 'customize connectors mcp servers plugins add-ons marketplace',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/customize' },
} satisfies UiContribution

/**
 * The Plugins tab of Customize: the Discover marketplace, drawn by the same island, never a copy. Its slot item id is
 * the value the panel's `tab` param carries, so a link opens this tab directly.
 */
export const customizePluginsTab = {
  _tag: 'SlotItem',
  plugin: 'plugin-manager',
  slot: 'customize.tab',
  id: 'plugin-manager.customize.plugins',
  title: 'Plugins',
  rank: 200,
  when: [{ param: 'tab', equals: 'plugin-manager.customize.plugins' }],
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/discover' },
} satisfies UiContribution

/**
 * Customize as a worded place over the sidebar's list, offered hidden until `web.regions` › `shown` names it. On the base
 * where the sidebar has no `shell.sidebar-nav` yet the declaration stays inert until that slot is drawn.
 */
export const customizeSidebarPlace = {
  _tag: 'SlotItem',
  plugin: 'plugin-manager',
  slot: 'shell.sidebar-nav',
  id: 'plugin-manager.customize',
  title: 'Customize',
  icon: 'package',
  rank: 490,
  hiddenByDefault: true,
  source: { _tag: 'Command', command: 'page.panel.open', input: { kind: 'customize' } },
} satisfies UiContribution

/**
 * A plugin suggestion card in the thread's messages (`timeline.part:plugin-manager.suggestion`): the plugin, its pitch,
 * the agent's reason, Install and Not now. Only a person presses Install; the part was posted by plugins.suggest.
 */
export const suggestionCard = {
  _tag: 'SlotItem',
  plugin: 'plugin-manager',
  slot: 'timeline.part:plugin-manager.suggestion',
  id: 'plugin-manager.suggestion',
  title: 'Plugin suggestion',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/suggestion-card' },
} satisfies UiContribution

/**
 * Settings › Plugins (DSH's and VS Code's extension manager): every plugin with its switch, filters, an info sheet with
 * its settings and versions, and install. The section belongs to the plugin that owns the operations it calls, so turning
 * plugin-manager off takes the page with it instead of leaving a section that answers nothing.
 */
export const pluginsSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'plugin-manager',
  id: 'plugins',
  title: 'Plugins',
  group: 'harness',
  category: 'general',
  rank: 1,
  icon: 'install',
  keywords: 'plugin extensions add-ons addons marketplace store install enable disable update revert versions packs',
  description: 'Install, enable or disable, update and revert plugins.',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/manager' },
} satisfies UiContribution

/** Settings › Setup: the way back into the first run, whose steps the plugins declare (`onboarding.status`). */
export const setupSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'plugin-manager',
  id: 'setup',
  title: 'Setup',
  group: 'harness',
  category: 'general',
  rank: 9,
  icon: 'listChecks',
  keywords: 'onboarding first run welcome accounts project theme recommended plugins',
  description: 'Walk through the first-run setup again.',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/setup-section' },
} satisfies UiContribution

/**
 * Settings › People & sharing › Sharing (multiplayer M36): solo or shared, and why, in the sentence `notre status` prints;
 * on a solo home, Turn on sharing without a thread to start from. Right after You on a solo home (Members is off there),
 * so a person looking for Members or Invite reads why they are missing; after Members on a shared one. Ranked above
 * Plugins (1) on purpose: Settings draws a plugin's settings form under its lowest-ranked section, and that form belongs
 * under Plugins. The plugin-manager owns `sharing.status` and `sharing.start`, so the section is here even while every
 * people plugin is off.
 */
export const sharingSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'plugin-manager',
  id: 'sharing',
  title: 'Sharing',
  group: 'harness',
  category: 'people',
  rank: 1.5,
  icon: 'home',
  keywords: 'share sharing solo shared single user turn on invite join code team people members second person installation',
  description: 'Whether only you use this installation, and enabling sharing for a second person.',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/sharing-settings' },
} satisfies UiContribution

/**
 * Settings › General › Zen mode: the one place on the page that turns zen on and off (plans/work/zen-mode.md ZM24).
 * Ranked after Plugins (1), whose section draws this plugin's settings form.
 */
export const zenModeSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'plugin-manager',
  id: 'zen-mode',
  title: 'Zen mode',
  group: 'harness',
  category: 'general',
  rank: 3,
  icon: 'moon',
  keywords: 'zen preset simple minimal quiet focus bar phone search leave exit turn off',
  description: 'A calmer page, with four places in the phone’s bottom bar.',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/zen-mode' },
} satisfies UiContribution

/**
 * The What's new panel (Discover G): the change notes of the plugins this installation runs, read through
 * `plugins.whatsNew`, marked read through `plugins.whatsNewAck`. It is a second kind rather than a tab of the packs panel:
 * a person opens it to read news, not to install anything, and it keeps its own presentation state (rule 7).
 */
export const whatsNewPanel = {
  _tag: 'PanelKind',
  plugin: 'plugin-manager',
  id: 'whats-new',
  title: "What's new",
  category: 'system',
  icon: 'bell',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/whats-new' },
} satisfies UiContribution

/**
 * One plugin in detail (owner r18 item 9; VS Code's extension editor, JetBrains' plugin page): its header and the tabs
 * `plugins.info` and `plugins.anatomy` fill. A panel per plugin, opened from Settings › Plugins; two of them keep their
 * own plugin and tab.
 */
export const pluginPanel = {
  _tag: 'PanelKind',
  plugin: 'plugin-manager',
  id: 'plugin',
  title: 'Plugin',
  category: 'system',
  icon: 'install',
  description: 'One plugin: what it is, its settings, what it adds, what it needs and what it may do.',
  params: ['plugin'],
  needs: ['plugin'],
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/plugin' },
} satisfies UiContribution

/**
 * Update NOTREcode (owner round 9, dshfiles' Settings › Update DSH): the revisions the checkout notrecode runs from is
 * behind, Check for updates and Update…, read through `installation.updates`. Its rail item counts those revisions, as
 * the inbox's counts its rows: one declaration, the badges every rail item, tab and launcher row already draw. With none
 * to fetch, it counts in green the revisions the checkout holds that the server does not run yet: a restart runs them.
 * It reads again on each `installation.watch` event, never on a timer.
 */
export const updatePanel = {
  _tag: 'PanelKind',
  plugin: 'plugin-manager',
  id: 'notrecode-update',
  title: 'Update NOTREcode',
  category: 'system',
  icon: 'download',
  multiple: false,
  description: 'How far the NOTREcode checkout is behind its remote branch, and updating it.',
  badge: {
    operation: 'installation.updates',
    field: 'behind',
    otherwise: { field: 'restart', tone: 'success' },
    watch: 'installation.watch',
    watchSnapshot: false,
  },
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/update' },
} satisfies UiContribution

/**
 * The first-run card (`shell.first-run`): the empty new-thread page draws it, or the host's missing step on a remote
 * page. The island reads `onboarding.status` itself and renders nothing once the checklist is complete.
 */
export const firstRunCard = {
  _tag: 'SlotItem',
  plugin: 'plugin-manager',
  slot: 'shell.first-run',
  id: 'plugin-manager.onboarding',
  title: 'Setup',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/first-run' },
} satisfies UiContribution

/**
 * The first visit's hand-over to the setup page (`shell.first-visit`): the island reads `onboarding.status` itself and
 * draws nothing; the setup page opens once for a brand-new installation's owner.
 */
export const firstVisit = {
  _tag: 'SlotItem',
  plugin: 'plugin-manager',
  slot: 'shell.first-visit',
  id: 'plugin-manager.first-visit',
  title: 'First visit',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/first-visit' },
} satisfies UiContribution

/** The status bar's `Update · N` (DSH's chip): drawn only while the checkout is behind, it opens the panel above. */
export const updateChip = {
  _tag: 'SlotItem',
  plugin: 'plugin-manager',
  slot: 'statusbar.items',
  id: 'notrecode-update.chip',
  title: 'Update NOTREcode',
  icon: 'download',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/update-chip' },
} satisfies UiContribution

/**
 * Share on a solo home (multiplayer M34): stands where the invitations plugin draws Share while sharing is off, and turns
 * it on at the person's press. Pinned like that Share, so a phone keeps it mounted for its row in the ⋯; once the home shares the header leaves it out
 * before it loads (`unlessServed`, M36), so a shared home's thread page pays no `sharing.status` read for it.
 */
export const shareEntry = {
  _tag: 'SlotItem',
  plugin: 'plugin-manager',
  slot: 'thread.header.actions',
  id: 'plugin-manager.share-entry',
  title: 'Share',
  pinned: true,
  requires: ['sharing.start'],
  // A shared home draws the invitations plugin's Share here: this one is not even loaded, so a thread page asks nothing.
  unlessServed: ['invites.create'],
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/share-entry' },
} satisfies UiContribution

/**
 * "Share this thread" from the palette (M36), not only from the thread header: a page event (`ShareIntent.event`) the
 * header's Share hears, the invitations plugin's on a shared home and the solo one above on a home only one person uses,
 * so the palette runs the same first-Share flow as a press and nothing is written until Turn on sharing.
 */
export const shareThreadCommand = {
  _tag: 'PageCommand',
  plugin: 'plugin-manager',
  id: 'page.pluginmanager.share',
  title: 'Share this thread',
  description:
    'Open Share for the focused thread. On an installation only its owner uses, it first lists what sharing enables; nothing changes until the person presses Enable sharing. Runs only when the person asked.',
  input: PageCommands.input(Schema.Struct({ threadId: Schema.optionalKey(Schema.NonEmptyString) })),
  authority: 'human',
  needsThread: true,
  run: { _tag: 'PageEvent', event: 'notre:share-thread', input: { threadId: '{threadId}', chosen: '{input.threadId}' } },
  palette: [{ label: 'Share this thread', icon: 'users', keywords: 'share invite people collaborate sharing solo', input: {}, tone: 'thread' }],
} satisfies UiContribution

/** Share in a phone thread's ⋯. The wide header keeps its Share button. */
export const shareThreadMenuItem = {
  _tag: 'MenuItem',
  plugin: 'plugin-manager',
  id: 'share-thread',
  menu: 'tab',
  title: 'Share…',
  icon: 'users',
  group: 'open',
  command: 'page.pluginmanager.share',
  input: { threadId: '{phoneThreadId}' },
} satisfies UiContribution

/**
 * Share in every thread's ⋯, a wide page's too (the Claude app's session menu has it): what `shareInThreadMenu: 'always'`
 * contributes instead of the phone-only row. Opening Share still shares nothing until the person presses a button in it.
 */
export const shareThreadMenuItemAlways = {
  ...shareThreadMenuItem,
  input: { threadId: '{threadId}' },
} satisfies UiContribution

/**
 * Join a team (multiplayer M39, D105): the form a teammate's invite link is pasted into, from any page. It lives here, not
 * in the team plugin, because a solo home has no team plugin yet: Join enables sharing and loads it first.
 */
export const joinTeamPanel = {
  _tag: 'PanelKind',
  plugin: 'plugin-manager',
  id: 'join-team',
  title: 'Join a team',
  category: 'people',
  icon: 'users',
  description: 'Join a team with the invite link a teammate sent. On an installation only you use, sharing, federation and the Team plugin are enabled first.',
  keywords: 'join team code invite link teammate',
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/join-team' },
} satisfies UiContribution

/**
 * "Join with a code" from the palette (M39; D100 left it out because a solo home had no team plugin to join with): it
 * opens the form above, so nothing is written until the person presses Join there.
 */
export const joinTeamCommand = {
  _tag: 'PageCommand',
  plugin: 'plugin-manager',
  id: 'page.pluginmanager.join',
  title: 'Join with a code',
  description:
    'Open the Join a team form, where a person pastes the invite link a teammate sent. On an installation only a person uses, Join enables sharing and loads federation and the Team plugin first; nothing changes until a person presses Join. Runs only when the person asked.',
  input: PageCommands.input(Schema.Struct({})),
  authority: 'human',
  run: { _tag: 'OpenPanel', kind: 'join-team' },
  palette: [{ label: 'Join with a code', icon: 'users', keywords: 'join team code invite link teammate', input: {} }],
} satisfies UiContribution

/**
 * Solo or shared (plans/work/solo-and-team.md M5): one line under `notre status` › Installation, the same sentence
 * Settings › People & sharing shows. Hidden on a bar: it changes once in an installation's life.
 */
export const sharingStatusItem = {
  _tag: 'StatusItem',
  plugin: 'plugin-manager',
  id: 'sharing',
  title: 'Solo or shared',
  icon: 'users',
  query: { operation: 'sharing.status' },
  label: ['sharing {summary}'],
  section: 'Installation',
  hiddenByDefault: true,
} satisfies UiContribution

/**
 * Solo, shared or team as one word on a status line (multiplayer M44): the TUI line and the web bar draw it only once a
 * person adds it (`tui.statusItems`, the bar's menu), since most homes never change mode. The shared modes draw in the
 * accent, so a home that lets other people in says so at a glance. `notre status` already prints the `sharing`
 * sentence, so this item's `lines` names a field `sharing.status` never answers and it prints no second row there.
 */
export const sharingModeStatusItem = {
  _tag: 'StatusItem',
  plugin: 'plugin-manager',
  id: 'sharing-mode',
  title: 'Solo, shared or team',
  icon: 'users',
  query: { operation: 'sharing.status' },
  label: ['{mode}'],
  tones: { field: 'mode', values: { shared: 'accent', team: 'accent' } },
  hiddenByDefault: true,
  lines: 'statusLines',
} satisfies UiContribution

/**
 * A plugin row (`data-plugin`, Settings › Plugins and Discover): Mod+. lists the plugin manager's exposed operations that
 * take the plugin's `id`, Info on Enter and Disable on Mod+Enter.
 */
export const pluginRowKind = {
  _tag: 'RowKind',
  plugin: 'plugin-manager',
  id: 'plugins.plugin',
  kind: 'plugin',
  title: 'Plugin',
  icon: 'package',
  attribute: 'data-plugin',
  fields: ['id'],
  rowActions: ['plugins.info', 'plugins.disable', 'plugins.enable', 'plugins.configure', 'plugins.remove'],
} satisfies UiContribution
