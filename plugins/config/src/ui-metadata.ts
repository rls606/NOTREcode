import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** Settings › Profiles: the active profile, where it comes from, and the others to switch to. */
export const profileSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'config',
  id: 'profile',
  title: 'Profiles',
  group: 'harness',
  category: 'models',
  rank: 7,
  icon: 'layers',
  // The palette ranks a subsequence of label then keywords: "switch profile" needs a profile word after "switch".
  keywords: 'config configuration switch profile profiles preset layout theme',
  description: 'The active profile, where it comes from, and the others to switch to.',
  source: { _tag: 'Island', module: '@notrecode/config/ui/profiles' },
} satisfies UiContribution

/** Settings › Export and import: the whole setup to a file or a share string, and an export back in with a preview. */
export const portableSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'config',
  id: 'portable',
  title: 'Export and import',
  group: 'harness',
  category: 'models',
  rank: 8,
  icon: 'download',
  keywords: 'export import share backup move setup profile download upload json',
  description: 'Export the whole setup (settings, plugins, layouts, skills, packs) to a file or a share string, and import one with a preview.',
  source: { _tag: 'Island', module: '@notrecode/config/ui/portable' },
} satisfies UiContribution

/**
 * The settings Settings › Code lists, in order; a pack may reorder or trim them. A key the loaded plugins do not have
 * (`workspace.branchPrefix`, `threads.archiveAfterMerge` before their plugins ship them) and a key whose plugin is off
 * are left out by the section.
 */
export const codeSettingKeys: ReadonlyArray<string> = [
  'workspace.workspacesDirectory',
  'workspace.branchPrefix',
  'workspace.autoWorkspace',
  'agent-loop.rememberModePerFolder',
  'threads.autoArchive',
  'threads.archiveAfterMerge',
]

/** One loaded setting as the Code section reads its availability: its key and whether its plugin is off. */
export interface CodeSettingAvailability {
  readonly key: string
  readonly off: boolean
}

/** The keys of `keys` the Code section shows, in order: keys no loaded plugin has and off plugins' keys are left out. */
export const codeSettingKeysShown = (keys: ReadonlyArray<string>, available: ReadonlyArray<CodeSettingAvailability>): ReadonlyArray<string> =>
  keys.filter(key => available.some(entry => entry.key === key && !entry.off))

/**
 * Settings › Code: the settings a thread that writes code needs (where workspaces go, whether a thread gets its own workspace,
 * whether the permission mode is remembered per folder, auto-archiving), gathered from the plugins that own them and
 * drawn by the one settings renderer. Rank 9 keeps Profiles the first config section, whose settings form stays there.
 */
export const codeSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'config',
  id: 'config.code',
  title: 'Code',
  group: 'harness',
  category: 'general',
  rank: 9,
  keywords: 'worktree workspace branch prefix permission mode folder archive merge',
  description: 'Where threads work and what they remember.',
  source: { _tag: 'Island', module: '@notrecode/config/ui/code-section' },
} satisfies UiContribution

/**
 * The History panel: every remembered settings change, who made it, before and after, and Revert as a new change. A log
 * a person reads and acts on, so a rail panel (`opensIn: 'main'`) rather than a Settings section; Settings keeps
 * Profiles and Export and import.
 */
export const historyPanel = {
  _tag: 'PanelKind',
  plugin: 'config',
  id: 'history',
  title: 'History',
  icon: 'history',
  multiple: false,
  rail: true,
  opensIn: 'main',
  keywords: 'history changes undo revert restore log audit settings changed who when before after',
  description: 'Every settings change and who made it, with Revert.',
  source: { _tag: 'Island', module: '@notrecode/config/ui/history' },
} satisfies UiContribution

/**
 * Turn on Fleet from the palette while it is off (Tailscale's and Coder's admin pages start "add your first machine" from
 * one switch): `fleet.enabled` switches the fleet built-in, which the server profile hosts. Once on, the fleet plugin adds
 * its Fleet panel, whose empty state is the first step: Add a machine. A person's call: `config.set` refuses a caller
 * that may not change this installation's settings.
 */
export const fleetSwitchCommand = {
  _tag: 'PageCommand',
  plugin: 'config',
  id: 'page.config.fleeton',
  title: 'Enable Fleet',
  description:
    'Enables the fleet coordinator (`fleet.enabled`): this server then coordinates the machines that run threads, tests and commands, listed in the Fleet panel. Runs only when the person asked.',
  input: { type: 'object', properties: {} },
  authority: 'human',
  run: { _tag: 'Operation', operation: 'config.set', input: { key: 'fleet.enabled', value: true } },
  rows: {
    operation: 'config.get',
    input: { key: 'fleet.enabled' },
    list: 'settings',
    unless: 'value',
    keywords: 'fleet machines workers hosts coordinator',
    label: ['Enable Fleet'],
    runWith: {},
  },
} satisfies UiContribution
