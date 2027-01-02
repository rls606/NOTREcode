import { defineTexts } from '@notrecode/runtime-contracts/texts'
import fr from '../texts/fr.json' with { type: 'json' }

/**
 * The keep-awake plugin's words, one typed function per text (`plans/work/i18n.md`, slice T1): the Awake screen, the
 * status-bar chip, the inhibitor's failure and its fix. Models and logs read `en`; people read their language through the `texts` plugin.
 */
export const keepAwakeTexts = defineTexts('keep-awake', {
  heldBy: { en: '◐ held by {tool}', note: 'Awake screen header while the OS sleep inhibitor is held; tool is caffeinate, systemd-inhibit or powershell.' },
  holding: '{count, plural, one {one piece of work is} other {# pieces of work are}} holding it · until it ends',
  runningUnheld: '! work is running, nothing is held',
  notHeld: { en: '{tool} did not hold it', note: 'Detail when work runs but the inhibitor could not hold.' },
  idle: '○ nothing holds this machine awake',
  idleDetail: '{tool} is not held',
  pluginOff: '{tool} · the plugin is off',
  noInhibitorTool: 'no sleep inhibitor',
  since: 'since {age}',
  chip: { en: 'Keeping awake · {count}', note: 'Status-bar chip while work holds the machine awake; count is the threads and other work holding it.' },
  chipLabel: 'Keeping this machine awake: {count, plural, one {one piece of work is} other {# pieces of work are}} holding it. Open to see what.',
  menuLabel: 'Keeping this machine awake',
  sleepMac: 'Let this Mac sleep',
  sleepMachine: 'Let this machine sleep',
  status: {
    en: 'keep awake {count} holding · {inhibitor}',
    note: '`notre status` and the terminal status line; inhibitor is caffeinate, systemd-inhibit, powershell or none.',
  },
  noInhibitor: { en: 'no sleep inhibitor for {platform}', note: 'platform is a Node platform name: darwin, linux, win32, freebsd…' },
  couldNotStart: 'the sleep inhibitor {command} could not start ({error})',
  hintCaffeinate: 'caffeinate ships with macOS; check `command -v caffeinate`. Meanwhile a long run may be cut short if the machine sleeps.',
  hintSystemd: 'systemd-inhibit ships with systemd; check `command -v systemd-inhibit`. Meanwhile a long run may be cut short if the machine sleeps.',
  hintPowershell:
    'Windows keeps the machine awake through PowerShell calling SetThreadExecutionState; check that `powershell` is on PATH. Meanwhile a long run may be cut short if the machine sleeps.',
  hintNone: 'No sleep inhibitor is known for this platform, so a long run may be cut short if the machine sleeps.',
})

/** The plugin's own catalogues, as the `texts` plugin layers them under the installation's overrides. */
export const keepAwakeCatalogues = [{ name: 'keep-awake/fr.json', lang: 'fr', entries: fr }]
