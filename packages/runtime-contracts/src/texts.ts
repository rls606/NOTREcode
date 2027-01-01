/* oxlint-disable antislop/no-export-bag -- this is the texts contract every plugin writes against (plans/work/i18n.md): `defineTexts`, `render` and the `Text` Schemas are named as the plan names them, and a namespace would put a hop in front of every text call. */
import { Schema } from 'effect'
import { Messages, type Part } from './texts-message.ts'

/**
 * Texts: every text a person reads, declared by its plugin with a stable key and its English, rendered in the reader's
 * language at the surface that shows it (plans/work/i18n.md). A text call returns a `Text`, never a finished string.
 */

/** A date in the reader's language and zone: `at` is epoch milliseconds. */
export const TextDate = Schema.Struct({
  _tag: Schema.Literal('date'),
  at: Schema.Finite,
  style: Schema.optionalKey(Schema.Literals(['date', 'time', 'datetime'])),
})
export type TextDate = typeof TextDate.Type

export interface TextJson {
  readonly key: string
  readonly params: Readonly<Record<string, TextParamJson>>
  readonly en: string
  readonly h: string
}
export interface TextListJson {
  readonly _tag: 'list'
  readonly items: ReadonlyArray<string | TextJson>
  readonly type?: 'conjunction' | 'disjunction'
}
export type TextParamJson = string | number | TextDate | TextListJson | TextJson

/** A list joined in the reader's language: "a, b and c", "a, b ou c". */
const TextList: Schema.Codec<TextListJson> = Schema.Struct({
  _tag: Schema.Literal('list'),
  items: Schema.Array(Schema.Union([Schema.String, Schema.suspend((): Schema.Codec<TextJson> => Text)])),
  type: Schema.optionalKey(Schema.Literals(['conjunction', 'disjunction'])),
})

/** A param: a string or number as given, a typed date or list, or a nested `Text`. */
const TextParam: Schema.Codec<TextParamJson> = Schema.Union([
  Schema.String,
  Schema.Number,
  TextDate,
  Schema.suspend(() => TextList),
  Schema.suspend((): Schema.Codec<TextJson> => Text),
])

/**
 * A text on its way to a reader. `en` is the English a log or an agent reads without any catalogue; `h` is the hash of
 * the English message the sender used: a reader whose plugin has another English for the key renders `en`.
 */
export const Text: Schema.Codec<TextJson> = Schema.Struct({
  key: Schema.String,
  params: Schema.Record(Schema.String, TextParam),
  en: Schema.String,
  h: Schema.String,
})
export type Text = TextJson

/** A typed date param. */
export const textDate = (at: number, style?: TextDate['style']): TextDate => (style === undefined ? { _tag: 'date', at } : { _tag: 'date', at, style })
/** A typed list param. */
export const textList = (items: ReadonlyArray<string | Text>, type?: TextListJson['type']): TextListJson =>
  type === undefined ? { _tag: 'list', items } : { _tag: 'list', items, type }

// --- The params a message takes, read from its literal type -------------------------------------------------------

/** What `{name}` accepts. */
type TextValue = TextParamJson

type Trim<S extends string> = S extends ` ${infer R}` | `\n${infer R}` ? Trim<R> : S extends `${infer R} ` | `${infer R}\n` ? Trim<R> : S
type Add<P, N extends string, V> = P & { readonly [K in Trim<N>]: V }

/** A message body up to the `}` that closes it (or the end): `[params, rest]`. */
type Body<S extends string, P> = S extends `${infer Before}{${infer After}`
  ? Before extends `${string}}${infer Rest}`
    ? [P, `${Rest}{${After}`]
    : Argument<After, P> extends [infer P2, infer Rest extends string]
      ? Body<Rest, P2>
      : [P, '']
  : S extends `${string}}${infer Rest}`
    ? [P, Rest]
    : [P, '']

type Argument<S extends string, P> = S extends `${infer Head}}${infer Rest}`
  ? Head extends `${string}{${string}`
    ? Choice<S, P>
    : Head extends `${infer N},${infer Kind}`
      ? Trim<Kind> extends 'number'
        ? [Add<P, N, number>, Rest]
        : Choice<S, P>
      : [Add<P, Head, TextValue>, Rest]
  : [P, '']

type Choice<S extends string, P> = S extends `${infer N},${infer Kind},${infer Arms}`
  ? Trim<Kind> extends 'plural'
    ? ArmList<Arms, Add<P, N, number>>
    : ArmList<Arms, Add<P, N, string>>
  : [P, '']

type ArmList<S extends string, P> = S extends `${infer Selector}{${infer After}`
  ? Selector extends `${string}}${infer Rest}`
    ? [P, `${Rest}{${After}`]
    : Body<After, P> extends [infer P2, infer Rest extends string]
      ? ArmList<Rest, P2>
      : [P, '']
  : S extends `${string}}${infer Rest}`
    ? [P, Rest]
    : [P, '']

type Flat<P> = { readonly [K in keyof P]: P[K] }

/** The params object a message takes: `{count, plural, …}` is a number, `{name}` any `TextValue`. */
type MessageParams<S extends string> = Flat<Body<S, {}>[0]>

// --- Declaring texts ------------------------------------------------------------------------------------------------

/** One text as declared: its English, or its English with a note for the translator. */
export type TextDeclaration = string | { readonly en: string; readonly note?: string }

type English<D extends TextDeclaration> = D extends string ? D : D extends { readonly en: infer E extends string } ? E : string

type TextCall<S extends string> = keyof MessageParams<S> extends never ? () => Text : (params: MessageParams<S>) => Text

/** One declared text, as the `texts` plugin and a catalogue read it. */
interface TextEntry {
  readonly key: string
  readonly en: string
  readonly note?: string
  readonly h: string
}

/** A plugin's declared texts: their keys, English and notes. */
export interface TextsDefinition {
  readonly plugin: string
  readonly entries: ReadonlyArray<TextEntry>
}

export const textsDefinition: unique symbol = Symbol.for('notrecode/texts.definition')

/** Anything that carries a plugin's declared texts: what `defineTexts` returns, as a screen or a contribution names it. */
export interface TextsCarrier {
  readonly [textsDefinition]: TextsDefinition
}

export type Texts<D extends Readonly<Record<string, TextDeclaration>>> = { readonly [K in keyof D]: TextCall<English<D[K]>> } & TextsCarrier

/** The English of a `Text`, tags dropped, dates in UTC: what a log, a stack or a model reads. */
const english = (message: string, params: Readonly<Record<string, TextValue>>): string =>
  Messages.join(
    Messages.format({ nodes: Messages.parse(message), lang: 'en', params, valueText: (value, lang) => valueText(value, { lang, timeZone: 'UTC' }, undefined) }),
  )

/**
 * Declares a plugin's texts: one function per key, typed from its message, each returning a `Text`. Nothing is parsed
 * until a text is used; `textsProblems` (`./texts-check`) is the registration check.
 */
export const defineTexts = <const D extends Readonly<Record<string, TextDeclaration>>>(plugin: string, declarations: D): Texts<D> => {
  const entries: Array<TextEntry> = []
  const calls: Record<string, (params?: Readonly<Record<string, TextValue>>) => Text> = {}
  for (const [name, declaration] of Object.entries(declarations)) {
    const en = typeof declaration === 'string' ? declaration : declaration.en
    const note = typeof declaration === 'string' ? undefined : declaration.note
    const key = `${plugin}.${name}`
    let h: string | undefined
    entries.push({
      key,
      en,
      get h() {
        h ??= Messages.hash(en)
        return h
      },
      ...(note === undefined ? {} : { note }),
    })
    calls[name] = (params = {}) => {
      h ??= Messages.hash(en)
      return { key, params, en: english(en, params), h }
    }
  }
  // SAFETY: `calls` holds one function per key of `declarations`, each taking the params its message names (the
  // formatter reads them by name), so the object is a `Texts<D>`; TypeScript cannot follow a mapped type built in a loop.
  // oxlint-disable-next-line antislop/no-chained-type-assertions -- see SAFETY above: the loop builds the mapped type.
  return Object.assign(calls, { [textsDefinition]: { plugin, entries } }) as unknown as Texts<D>
}

// --- Catalogues and readers -----------------------------------------------------------------------------------------

/** A translated or overridden message; `source` is the hash of the English it was made from (absent for an override). */
interface CatalogueEntry {
  readonly message: string
  readonly source?: string
}

/** One layer of messages in one language: a plugin's `fr.json`, a language pack, the installation's overrides. */
export interface TextLayer {
  readonly name: string
  readonly lang: string
  readonly entries: Readonly<Record<string, string | CatalogueEntry>>
}

/** The merged layers: the declared English per key, and the last layer's message per language and key. */
export interface Catalogue {
  readonly declared: (key: string) => TextEntry | undefined
  readonly entry: (lang: string, key: string) => CatalogueEntry | undefined
}

/** Merges definitions and layers; a later layer wins per language and key. */
export const makeCatalogue = (definitions: ReadonlyArray<TextsDefinition>, layers: ReadonlyArray<TextLayer> = []): Catalogue => {
  const declared = new Map<string, TextEntry>()
  for (const definition of definitions) for (const entry of definition.entries) declared.set(entry.key, entry)
  const byLang = new Map<string, Map<string, CatalogueEntry>>()
  for (const layer of layers) {
    const lang = layer.lang.toLowerCase()
    const merged = byLang.get(lang) ?? new Map<string, CatalogueEntry>()
    byLang.set(lang, merged)
    for (const [key, entry] of Object.entries(layer.entries)) merged.set(key, typeof entry === 'string' ? { message: entry } : entry)
  }
  return { declared: key => declared.get(key), entry: (lang, key) => byLang.get(lang.toLowerCase())?.get(key) }
}

/** Who reads: their language (BCP 47), zone, the catalogue they read from and how a tag pair renders as text. */
export interface Reader {
  readonly lang: string
  readonly timeZone?: string
  readonly catalogue?: Catalogue
  readonly tags?: Readonly<Record<string, (children: string) => string>>
}

/** `fr-CH` → `fr-ch`, `fr`; English last, where the source English answers. */
const languageChain = (lang: string): ReadonlyArray<string> => {
  const parts = lang.toLowerCase().split('-')
  const chain: Array<string> = []
  for (let length = parts.length; length > 0; length--) chain.push(parts.slice(0, length).join('-'))
  if (!chain.includes('en')) chain.push('en')
  return chain
}

const dateFormat = (lang: string, style: TextDate['style'], timeZone: string | undefined) =>
  new Intl.DateTimeFormat(lang, {
    ...(style === 'time' ? {} : { dateStyle: 'medium' as const }),
    ...(style === 'date' || style === undefined ? {} : { timeStyle: 'short' as const }),
    ...(timeZone === undefined ? {} : { timeZone }),
  })

const valueText = (value: TextDate | TextListJson | Text, reader: Reader, catalogue: Catalogue | undefined): string => {
  if (!('_tag' in value)) return catalogue === undefined ? value.en : render(value, reader)
  if (value._tag === 'date') return dateFormat(reader.lang, value.style, reader.timeZone).format(value.at)
  const items = value.items.map(item => (typeof item === 'string' ? item : valueText(item, reader, catalogue)))
  return new Intl.ListFormat(reader.lang, { type: value.type ?? 'conjunction' }).format(items)
}

/** The message a reader reads for a text, and the language it formats in; `undefined` when only `en` is safe. */
const chosen = (text: Text, reader: Reader): { readonly message: string; readonly lang: string } | undefined => {
  const catalogue = reader.catalogue
  const declared = catalogue?.declared(text.key)
  if (catalogue === undefined || declared === undefined || declared.h !== text.h) return undefined
  const names = Messages.placeholders(Messages.parse(declared.en)).join()
  for (const lang of languageChain(reader.lang)) {
    const entry = catalogue.entry(lang, text.key)
    if (entry === undefined || !Messages.parses(entry.message)) continue
    if (Messages.placeholders(Messages.parse(entry.message)).join() !== names) continue
    return { message: entry.message, lang: lang === 'en' ? englishLocale(reader.lang) : lang }
  }
  return { message: declared.en, lang: englishLocale(reader.lang) }
}

/** An English reader keeps their region's numbers and dates (`en-GB`); anyone else reads the fallback in plain `en`. */
const englishLocale = (lang: string) => (lang.toLowerCase().startsWith('en') ? lang : 'en')

/** A text as parts in the reader's language: tag pairs stay structured for a surface that renders them (a link). */
export const renderParts = (text: Text, reader: Reader): ReadonlyArray<Part> => {
  const pick = chosen(text, reader)
  if (pick === undefined) return [text.en]
  const local: Reader = { ...reader, lang: pick.lang }
  return Messages.format({
    nodes: Messages.parse(pick.message),
    lang: pick.lang,
    params: text.params,
    valueText: value => valueText(value, local, reader.catalogue),
  })
}

/** A text as one string in the reader's language: the explicit escape for the rare place that needs a string. */
export const render = (text: Text, reader: Reader): string => Messages.join(renderParts(text, reader), reader.tags)

// --- Errors ---------------------------------------------------------------------------------------------------------

/**
 * The fields an error adds to carry its texts. `message` and `hint` stay English strings (logs, stacks, `instanceof
 * Error` readers and wire peers read them); `errorTexts` fills them from the texts' `en`.
 */
export const TextErrorFields = {
  text: Text,
  hintText: Schema.optionalKey(Text),
  message: Schema.String,
  hint: Schema.String,
}

/** The error props for a text and its hint: `{ text, hintText, message, hint }`. */
export const errorTexts = (text: Text, hintText?: Text): { readonly text: Text; readonly hintText?: Text; readonly message: string; readonly hint: string } =>
  hintText === undefined ? { text, message: text.en, hint: '' } : { text, hintText, message: text.en, hint: hintText.en }

export type { Part } from './texts-message.ts'
