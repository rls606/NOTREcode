import { type Catalogue, makeCatalogue, type TextLayer, type TextsDefinition } from '@notrecode/runtime-contracts/texts'
import { TextChecks } from '@notrecode/runtime-contracts/texts-check'
import type { TextsBundle } from '@notrecode/runtime-contracts/texts-contribution'
import { Messages } from '@notrecode/runtime-contracts/texts-message'
import { Record } from 'effect'
import type { TextCatalogue } from '@notrecode/runtime-contracts/texts-reads'
import type { TextOverrides, TextProblem, TextRow, TextState } from './contracts.ts'

/** The pseudo-language: every declared text accented and padded, so an untranslated or clipped string shows at a glance. */
const pseudoLanguage = 'en-XA'

const accents = new Map(
  Object.entries({
    a: 'á',
    e: 'é',
    i: 'í',
    o: 'ó',
    u: 'ú',
    c: 'ç',
    n: 'ñ',
    A: 'Á',
    E: 'É',
    I: 'Í',
    O: 'Ó',
    U: 'Ú',
    C: 'Ç',
    N: 'Ñ',
  }),
)

/**
 * A message in the pseudo-language: letters of the text accented, placeholders, plural headers and tags untouched, about a
 * third longer and bracketed. ICU text sits at an even brace depth (the message, then each arm), syntax at an odd one.
 */
const pseudo = (message: string): string => {
  let depth = 0
  let inTag = false
  let letters = 0
  let out = ''
  for (const char of message) {
    if (char === '{') depth++
    else if (char === '}') depth--
    else if (depth % 2 === 0 && char === '<') inTag = true
    else if (inTag && char === '>') inTag = false
    const text = depth % 2 === 0 && !inTag && char !== '}' && char !== '>'
    if (text && /\p{L}/u.test(char)) letters++
    out += text ? (accents.get(char) ?? char) : char
  }
  return `[${out}${' ·'.repeat(Math.ceil(letters / 6))}]`
}

/** The declared texts of every bundle, as the catalogue reads them. */
const definitionsOf = (bundles: ReadonlyArray<TextsBundle>): ReadonlyArray<TextsDefinition> =>
  bundles.map(bundle => ({
    plugin: bundle.plugin,
    entries: bundle.entries.map(entry => ({ ...entry, h: Messages.hash(entry.en) })),
  }))

/** The installation's overrides as the last layer of each language. */
const overrideLayers = (overrides: TextOverrides): ReadonlyArray<TextLayer> =>
  Object.entries(overrides).map(([lang, entries]) => ({
    name: 'overrides',
    lang,
    entries: Record.map(entries, override => override.message),
  }))

/** Every layer in order: each plugin's catalogues, the pseudo-language, then the installation's overrides. */
const layersOf = (bundles: ReadonlyArray<TextsBundle>, overrides: TextOverrides): ReadonlyArray<TextLayer> => [
  ...bundles.flatMap(bundle => bundle.layers),
  {
    name: 'pseudo',
    lang: pseudoLanguage,
    entries: Object.fromEntries(bundles.flatMap(bundle => bundle.entries.map(entry => [entry.key, pseudo(entry.en)]))),
  },
  ...overrideLayers(overrides),
]

/** The catalogue a reader on this server renders with. */
const catalogueOf = (bundles: ReadonlyArray<TextsBundle>, overrides: TextOverrides): Catalogue =>
  makeCatalogue(definitionsOf(bundles), layersOf(bundles, overrides))

/** The languages a plugin's catalogues or the overrides name, English last when only overrides name it. */
const languagesOf = (bundles: ReadonlyArray<TextsBundle>, overrides: TextOverrides): ReadonlyArray<string> =>
  [...new Set([...bundles.flatMap(bundle => bundle.layers.map(layer => layer.lang)), ...Object.keys(overrides)])].sort()

/** Each plugin's own message for a key in one language, with the hash of the English it was made from. */
const ownEntry = (bundle: TextsBundle, lang: string, key: string): { readonly message: string; readonly source?: string } | undefined => {
  let found: { readonly message: string; readonly source?: string } | undefined
  for (const layer of bundle.layers) {
    if (layer.lang !== lang) continue
    const entry = layer.entries[key]
    if (entry !== undefined) found = typeof entry === 'string' ? { message: entry } : entry
  }
  return found
}

const usable = (english: string, message: string, lang: string) => TextChecks.translation({ english, translation: message, lang }).length === 0

/** One text's state in one language, and the message that language shows. */
interface TextStateOf {
  readonly state: TextState
  readonly message: string | null
}

const stateOf = (input: {
  readonly bundle: TextsBundle
  readonly entry: TextsBundle['entries'][number]
  readonly lang: string
  readonly overrides: TextOverrides
}): TextStateOf => {
  const override = input.overrides[input.lang]?.[input.entry.key]
  if (override !== undefined) return { state: usable(input.entry.en, override.message, input.lang) ? 'overridden' : 'broken', message: override.message }
  const own = ownEntry(input.bundle, input.lang, input.entry.key)
  if (own === undefined) return { state: 'missing', message: null }
  if (!usable(input.entry.en, own.message, input.lang)) return { state: 'broken', message: own.message }
  if (own.source !== undefined && own.source !== Messages.hash(input.entry.en)) return { state: 'stale', message: own.message }
  return { state: 'translated', message: own.message }
}

/** The rows `texts.list` answers. */
const rowsOf = (input: {
  readonly bundles: ReadonlyArray<TextsBundle>
  readonly overrides: TextOverrides
  readonly plugin?: string | undefined
  readonly prefix?: string | undefined
  readonly lang?: string | undefined
}): ReadonlyArray<TextRow> => {
  const languages = input.lang === undefined ? languagesOf(input.bundles, input.overrides) : [input.lang]
  return input.bundles
    .filter(bundle => input.plugin === undefined || bundle.plugin === input.plugin)
    .flatMap(bundle =>
      bundle.entries
        .filter(entry => input.prefix === undefined || entry.key.startsWith(input.prefix))
        .map(entry => {
          const english = input.overrides['en']?.[entry.key]
          return {
            key: entry.key,
            plugin: bundle.plugin,
            source: entry.en,
            shown: english !== undefined && usable(entry.en, english.message, 'en') ? english.message : entry.en,
            note: entry.note ?? null,
            languages: languages.map(lang => ({ lang, ...stateOf({ bundle, entry, lang, overrides: input.overrides }) })),
          }
        }),
    )
}

/** One plugin's merged messages in one language, usable ones only, and their hash. */
const pluginCatalogue = (input: {
  readonly bundles: ReadonlyArray<TextsBundle>
  readonly overrides: TextOverrides
  readonly plugin: string
  readonly lang: string
}): TextCatalogue => {
  const bundle = input.bundles.find(candidate => candidate.plugin === input.plugin)
  const entries: { [key: string]: string } = {}
  // `fr-CH` reads its own messages first, then `fr`'s: the English stays in the code, never in the answer.
  const parts = input.lang.split('-')
  const chain = parts.map((_, index) => parts.slice(0, parts.length - index).join('-')).filter(lang => lang.toLowerCase() !== 'en')
  for (const entry of bundle?.entries ?? []) {
    for (const lang of chain) {
      const override = input.overrides[lang]?.[entry.key]?.message
      const pseudoLayer = lang.toLowerCase() === pseudoLanguage.toLowerCase()
      const message = override ?? (pseudoLayer ? pseudo(entry.en) : ownEntry(bundle ?? { plugin: '', entries: [], layers: [] }, lang, entry.key)?.message)
      if (message === undefined || !usable(entry.en, message, lang)) continue
      entries[entry.key] = message
      break
    }
  }
  const hash = Messages.hash(JSON.stringify(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : 1))))
  return { plugin: input.plugin, lang: input.lang, hash, entries }
}

/** What `texts.check` answers: syntax, placeholders and plurals, stale and English-overridden translations, orphan keys. */
const problemsOf = (input: {
  readonly bundles: ReadonlyArray<TextsBundle>
  readonly overrides: TextOverrides
  readonly plugin?: string | undefined
  readonly lang?: string | undefined
}): ReadonlyArray<TextProblem> => {
  const bundles = input.bundles.filter(bundle => input.plugin === undefined || bundle.plugin === input.plugin)
  const problems: Array<TextProblem> = TextChecks.definitions(definitionsOf(bundles)).map(problem => {
    const [key = '', ...rest] = problem.split(': ')
    return { key, lang: 'en', problem: rest.join(': ') }
  })
  const declared = new Map(input.bundles.flatMap(bundle => bundle.entries.map(entry => [entry.key, entry.en] as const)))
  const wanted = (lang: string) => input.lang === undefined || input.lang === lang
  for (const bundle of bundles)
    for (const layer of bundle.layers) {
      if (!wanted(layer.lang)) continue
      for (const [key, raw] of Object.entries(layer.entries)) {
        const english = declared.get(key)
        const entry = typeof raw === 'string' ? { message: raw } : raw
        if (english === undefined) {
          problems.push({ key, lang: layer.lang, problem: `${layer.name} names a key no plugin declares` })
          continue
        }
        for (const problem of TextChecks.translation({ english, translation: entry.message, lang: layer.lang }))
          problems.push({ key, lang: layer.lang, problem })
        if (entry.source !== undefined && entry.source !== Messages.hash(english))
          problems.push({ key, lang: layer.lang, problem: 'stale: the English changed since this was translated' })
        if (input.overrides['en']?.[key] !== undefined)
          problems.push({ key, lang: layer.lang, problem: 'the English is overridden here: the translation may need to follow the new words' })
      }
    }
  for (const [lang, entries] of Object.entries(input.overrides)) {
    if (!wanted(lang)) continue
    for (const [key, override] of Object.entries(entries)) {
      const english = declared.get(key)
      if (english === undefined) {
        if (input.plugin === undefined) problems.push({ key, lang, problem: 'an override of a key no loaded plugin declares' })
        continue
      }
      if (input.plugin !== undefined && !key.startsWith(`${input.plugin}.`)) continue
      for (const problem of TextChecks.translation({ english, translation: override.message, lang }))
        problems.push({ key, lang, problem: `override ${problem}` })
    }
  }
  return problems
}

/** How the `texts` plugin reads the contributed bundles and the overrides. */
export class TextCatalogues {
  static readonly pseudoLanguage = pseudoLanguage
  /** A message in the pseudo-language `en-XA`. */
  static readonly pseudo = pseudo
  /** The catalogue a reader on this server renders with. */
  static readonly catalogue = catalogueOf
  /** The rows `texts.list` answers. */
  static readonly rows = rowsOf
  /** One plugin's merged, usable messages in one language, and their hash. */
  static readonly plugin = pluginCatalogue
  /** What `texts.check` answers. */
  static readonly problems = problemsOf
}
