import { TextsSettings } from './contracts.ts'

/**
 * Read in each call, so switching the installation's or a person's language loads no plugin again: a surface asks
 * `texts.reader` when it draws (`BuiltinPlugin.liveSettings`).
 */
const liveSettings = ['language', 'people'] as const

/**
 * The `texts` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`). Gathers
 * every plugin's English and catalogues, checks them and keeps this installation's rewordings. On by default: setup
 * reads nothing and starts nothing, and with it off every surface shows the English in the code. A changed override
 * loads the next generation with it, so the rewording survives a restart and a hot reload.
 */
export const textsBuiltin = {
  id: 'texts',
  description:
    'The words notrecode shows, in every language: each plugin’s translations, your rewordings (notre texts set) and a check of what is missing or stale (notre texts check).',
  enabledByDefault: true,
  config: TextsSettings,
  personSettings: ['enabled', 'language', 'people', 'overrides'],
  personAsks: {
    language: 'Ask the person to choose it in Settings or with notre config set texts.language <tag>.',
    people: 'Ask the person to choose their own with notre texts set-language <tag>.',
    overrides: 'Ask for it with texts.set or texts.unset: the person sees the change on a card and answers there.',
  },
  liveSettings,
  manifest: {
    tags: ['ui'] as const,
    area: 'general' as const,
    name: 'Texts',
    capabilities: { operations: ['texts.*'] },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async (config: Omit<TextsSettings, (typeof liveSettings)[number]>) => {
    const { textsPlugin } = await import('./plugin.ts')
    return [textsPlugin({ overrides: config.overrides })]
  },
}
