import { MessageRefused, Messages, type MessageNode, type Refusal } from './texts-message.ts'
import type { TextsDefinition } from './texts.ts'

/**
 * The checks of `texts`, for registration and `texts.check`: what a message or a translation breaks, in words with the
 * next step. Kept out of `./texts` so the wording never ships to a surface that only renders.
 */

/** Each refusal in words, with the step that fixes it; `subject` is the name, tag or character it concerns. */
const wording = {
  'closes-nothing': () => 'a "}" closes nothing: remove it, or quote a literal brace as \'}\'',
  'stray-closing-tag': () => 'a closing tag opens nothing: remove it, or pair it with an opening tag',
  'tag-never-closed': tag => `<${tag}> is never closed: end it with </${tag}>`,
  'brace-never-closed': () => 'a "{" is never closed: close every brace you open',
  'self-closing-tag': tag => `<${tag}/> closes itself: write <${tag}></${tag}>, or leave the tag out`,
  'tag-mismatch': tag => `<${tag}> is closed by another tag: end it with </${tag}>`,
  'no-name': () => 'a placeholder without a name: name it, as in {count}, with letters, digits and _ only',
  expected: char => `expected "${char}": write {name}, {name, number}, {name, plural, …} or {name, select, …}`,
  'number-style': name => `{${name}, number, …} has a style: drop it, numbers format in the reader’s language`,
  kind: kind =>
    `{…, ${kind}} is outside the subset: ${
      kind === 'date' || kind === 'time'
        ? 'pass a typed date param and write {name}'
        : kind === 'selectordinal'
          ? 'split into two keys, or use a select'
          : 'use {name}, number, plural or select'
    }`,
  'too-deep': () => 'plural and select nest too deep: split into two keys',
  offset: () => 'plural offset is outside the subset: split into two keys, or use a select',
  'no-selector': () => 'an arm without a selector: write one {…} other {…}',
  'arm-twice': arm => `the arm "${arm}" appears twice: keep one`,
  'no-other': name => `{${name}, …} has no "other" arm: add other {…}`,
} satisfies Record<Refusal, (subject: string) => string>

const worded = (error: MessageRefused) => `${wording[error.code](error.subject)} (at character ${error.at})`

/**
 * What a message breaks: a syntax outside the subset, or an ASCII apostrophe before a brace, which ICU reads as a
 * quote (`l'{tool}` prints `{tool}`). Empty when the message is fine.
 */
const messageProblems = (source: string): ReadonlyArray<string> => {
  const problems: Array<string> = []
  try {
    Messages.parse(source)
  } catch (error) {
    if (!(error instanceof MessageRefused)) throw error
    problems.push(worded(error))
  }
  if (/'[{}]/u.test(source.replaceAll("''", ''))) problems.push('an ASCII apostrophe before a brace quotes it: write ’ instead')
  return problems
}

/**
 * What a translation breaks next to its English: its own syntax, other placeholder names, or a plural that misses a
 * category the language has in CLDR (an `other`-only plural is allowed).
 */
const translationProblems = (input: { readonly english: string; readonly translation: string; readonly lang: string }): ReadonlyArray<string> => {
  const own = messageProblems(input.translation)
  if (own.length > 0) return own
  const problems: Array<string> = []
  const english = Messages.placeholders(Messages.parse(input.english)).join(', ')
  const nodes = Messages.parse(input.translation)
  const translated = Messages.placeholders(nodes).join(', ')
  if (english !== translated) problems.push(`names ${translated || 'no placeholder'} where the English names ${english || 'none'}`)
  const categories = Messages.pluralRules(input.lang).resolvedOptions().pluralCategories
  const walk = (list: ReadonlyArray<MessageNode>) => {
    for (const node of list) {
      if (node.t === 'plural') {
        const arms = Object.keys(node.arms).filter(arm => !arm.startsWith('='))
        const otherOnly = arms.length === 1
        const missing = categories.filter(category => !arms.includes(category))
        if (!otherOnly && missing.length > 0) problems.push(`{${node.name}, plural} misses ${missing.join(', ')} for ${input.lang}`)
      }
      if (node.t === 'plural' || node.t === 'select') for (const arm of Object.values(node.arms)) walk(arm)
      if (node.t === 'tag') walk(node.children)
    }
  }
  walk(nodes)
  return problems
}

/** What registration refuses in a definition: a key declared twice across definitions, or a message outside the subset. */
const textsProblems = (definitions: ReadonlyArray<TextsDefinition>): ReadonlyArray<string> => {
  const seen = new Set<string>()
  const problems: Array<string> = []
  for (const definition of definitions)
    for (const entry of definition.entries) {
      if (seen.has(entry.key)) problems.push(`${entry.key}: declared twice`)
      seen.add(entry.key)
      for (const problem of messageProblems(entry.en)) problems.push(`${entry.key}: ${problem}`)
    }
  return problems
}

/** The checks registration and `texts.check` run. */
export class TextChecks {
  /** What a message breaks: a syntax outside the subset, or an ASCII apostrophe before a brace. */
  static readonly message = messageProblems
  /** What a translation breaks next to its English: syntax, placeholder names, plural categories. */
  static readonly translation = translationProblems
  /** What registration refuses in definitions: a key declared twice, a message outside the subset. */
  static readonly definitions = textsProblems
}
