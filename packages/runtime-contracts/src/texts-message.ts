import { Hash } from 'effect'
/**
 * The message syntax of `texts`: a strict subset of ICU MessageFormat 1, read the way FormatJS's `intl-messageformat`
 * reads it, so a catalogue written for this formatter renders byte for byte the same through that one
 * (plans/work/i18n.md, "The message syntax"). `{name}`, `{n, number}`, `{n, plural, =0 {…} one {…} other {…}}` with `#`,
 * `{v, select, a {…} other {…}}` and tag pairs `<link>…</link>`. Anything else is refused; `texts-check` words why.
 *
 * Browser-safe and dependency-free: plural rules and numbers come from `Intl`, one cached formatter per language.
 */

/** One piece of a parsed message. */
export type MessageNode =
  | { readonly t: 'text'; readonly value: string }
  | { readonly t: 'arg'; readonly name: string }
  | { readonly t: 'number'; readonly name: string }
  | { readonly t: 'pound' }
  | { readonly t: 'plural'; readonly name: string; readonly arms: Readonly<Record<string, ReadonlyArray<MessageNode>>> }
  | { readonly t: 'select'; readonly name: string; readonly arms: Readonly<Record<string, ReadonlyArray<MessageNode>>> }
  | { readonly t: 'tag'; readonly name: string; readonly children: ReadonlyArray<MessageNode> }

/** Why a message is outside the subset; `texts-check` words each one with its next step. */
export type Refusal =
  | 'closes-nothing'
  | 'stray-closing-tag'
  | 'tag-never-closed'
  | 'brace-never-closed'
  | 'self-closing-tag'
  | 'tag-mismatch'
  | 'no-name'
  | 'expected'
  | 'number-style'
  | 'kind'
  | 'too-deep'
  | 'offset'
  | 'no-selector'
  | 'arm-twice'
  | 'no-other'

/**
 * A message outside the subset: a code, the name or character it concerns, and where. Short on purpose: the formatter
 * ships to every surface, the wording only to the check.
 */
export class MessageRefused extends Error {
  readonly code: Refusal
  readonly subject: string
  readonly at: number
  constructor(code: Refusal, subject: string, at: number) {
    super(`${code} ${subject} at ${at}`)
    this.code = code
    this.subject = subject
    this.at = at
  }
}

/** Plural and select nest at most this deep: a deeper message is two keys, or a select around a plural. */
const maxDepth = 2
const nameChar = /[A-Za-z0-9_]/u
const tagStart = /[A-Za-z]/u

type Context = 'message' | 'plural' | 'select'

const parser = (source: string) => {
  let i = 0
  const refuse = (code: Refusal, subject = ''): never => {
    throw new MessageRefused(code, subject, i)
  }
  const spaces = () => {
    while (i < source.length && /\s/u.test(source[i] ?? '')) i++
  }
  const word = () => {
    let name = ''
    while (i < source.length && nameChar.test(source[i] ?? '')) name += source[i++]
    return name
  }
  const expect = (char: string) => {
    if (source[i] !== char) refuse('expected', char)
    i++
  }

  /** ICU's apostrophe rule as `intl-messageformat` reads it: `''` is one apostrophe; `'` quotes only before a syntax character. */
  const quoted = (context: Context): string | undefined => {
    const next = source[i + 1]
    if (next === "'") {
      i += 2
      return "'"
    }
    const quotes = next === '{' || next === '}' || next === '<' || next === '>' || (next === '#' && context === 'plural')
    if (!quotes) return undefined
    i++
    let out = ''
    while (i < source.length) {
      if (source[i] === "'") {
        if (source[i + 1] === "'") {
          out += "'"
          i += 2
          continue
        }
        i++
        return out
      }
      out += source[i]
      i++
    }
    return out
  }

  const message = (context: Context, depth: number, closingTag: string | undefined): Array<MessageNode> => {
    const nodes: Array<MessageNode> = []
    let text = ''
    const flush = () => {
      if (text !== '') nodes.push({ t: 'text', value: text })
      text = ''
    }
    while (i < source.length) {
      const char = source[i]
      if (char === "'") {
        const literal = quoted(context)
        if (literal !== undefined) {
          text += literal
          continue
        }
        text += char
        i++
        continue
      }
      if (char === '{') {
        flush()
        nodes.push(argument(depth))
        continue
      }
      if (char === '}') {
        if (context === 'message' && depth === 0) refuse('closes-nothing')
        flush()
        return nodes
      }
      if (char === '#' && context === 'plural') {
        flush()
        nodes.push({ t: 'pound' })
        i++
        continue
      }
      if (char === '<' && source[i + 1] === '/') {
        if (closingTag === undefined) refuse('stray-closing-tag')
        flush()
        return nodes
      }
      if (char === '<' && tagStart.test(source[i + 1] ?? '')) {
        flush()
        nodes.push(tag(context, depth))
        continue
      }
      text += char
      i++
    }
    if (closingTag !== undefined) refuse('tag-never-closed', closingTag)
    if (context !== 'message' || depth > 0) refuse('brace-never-closed')
    flush()
    return nodes
  }

  const tag = (context: Context, depth: number): MessageNode => {
    i++
    const name = word()
    if (source[i] === '/') refuse('self-closing-tag', name)
    expect('>')
    const children = message(context, depth, name)
    const close = `</${name}>`
    if (source.slice(i, i + close.length) !== close) refuse('tag-mismatch', name)
    i += close.length
    return { t: 'tag', name, children }
  }

  const argument = (depth: number): MessageNode => {
    i++
    spaces()
    const name = word()
    if (name === '') refuse('no-name')
    spaces()
    if (source[i] === '}') {
      i++
      return { t: 'arg', name }
    }
    expect(',')
    spaces()
    const kind = word()
    spaces()
    if (kind === 'number') {
      if (source[i] === ',') refuse('number-style', name)
      expect('}')
      return { t: 'number', name }
    }
    if (kind !== 'plural' && kind !== 'select') refuse('kind', kind)
    if (depth >= maxDepth) refuse('too-deep', name)
    expect(',')
    const arms: Record<string, ReadonlyArray<MessageNode>> = {}
    for (;;) {
      spaces()
      if (source[i] === '}') {
        i++
        break
      }
      if (source.startsWith('offset:', i)) refuse('offset', name)
      const exact = source[i] === '=' && kind === 'plural'
      if (exact) i++
      const selector = (exact ? '=' : '') + word()
      if (selector === '' || selector === '=') refuse('no-selector', name)
      if (Object.hasOwn(arms, selector)) refuse('arm-twice', selector)
      spaces()
      expect('{')
      arms[selector] = message(kind === 'plural' ? 'plural' : 'select', depth + 1, undefined)
      expect('}')
    }
    if (!Object.hasOwn(arms, 'other')) refuse('no-other', name)
    return kind === 'plural' ? { t: 'plural', name, arms } : { t: 'select', name, arms }
  }

  return () => message('message', 0, undefined)
}

const parsed = new Map<string, ReadonlyArray<MessageNode>>()

const cached = <V>(make: (lang: string) => V) => {
  const all = new Map<string, V>()
  return (lang: string): V => {
    const known = all.get(lang)
    if (known !== undefined) return known
    const made = make(lang)
    all.set(lang, made)
    return made
  }
}

const numberFormat = cached(lang => new Intl.NumberFormat(lang))

/** A formatted piece: text, or a tag pair whose children the surface renders (a link, an emphasis). */
export type Part = string | { readonly tag: string; readonly children: ReadonlyArray<Part> }

/** Thrown when a message needs a param the call did not give, or a plural gets no number. */
class MessageValueMissing extends Error {}

const merge = (parts: Array<Part>): Array<Part> => {
  const out: Array<Part> = []
  for (const part of parts) {
    const last = out.at(-1)
    if (typeof part === 'string' && typeof last === 'string') out[out.length - 1] = last + part
    else if (part !== '') out.push(part)
  }
  return out
}

const arm = (arms: Readonly<Record<string, ReadonlyArray<MessageNode>>>, key: string) => (Object.hasOwn(arms, key) ? arms[key] : undefined)

/** The formatter: parse once, format in one language, hash. */
export class Messages {
  /** The message's nodes, parsed once per source; throws `MessageRefused` for a message outside the subset. */
  static parse(source: string): ReadonlyArray<MessageNode> {
    const known = parsed.get(source)
    if (known !== undefined) return known
    const nodes = parser(source)()
    parsed.set(source, nodes)
    return nodes
  }

  /** Whether a message parses: a catalogue entry that does not is skipped at render, never shown. */
  static parses(source: string): boolean {
    try {
      Messages.parse(source)
      return true
    } catch (error) {
      if (error instanceof MessageRefused) return false
      throw error
    }
  }

  /** Every placeholder and tag a message names, sorted: a translation must name the same ones. */
  static placeholders(nodes: ReadonlyArray<MessageNode>): ReadonlyArray<string> {
    const names = new Set<string>()
    const walk = (list: ReadonlyArray<MessageNode>) => {
      for (const node of list) {
        if (node.t === 'arg' || node.t === 'number') names.add(node.name)
        else if (node.t === 'plural' || node.t === 'select') {
          names.add(node.name)
          for (const body of Object.values(node.arms)) walk(body)
        } else if (node.t === 'tag') {
          names.add(`<${node.name}>`)
          walk(node.children)
        }
      }
    }
    walk(nodes)
    return [...names].sort()
  }

  static readonly pluralRules = cached(lang => new Intl.PluralRules(lang))

  /**
   * The message's nodes formatted in one language, with the same choices as `intl-messageformat`'s `formatToParts`: a
   * string or number param prints as given; any other value goes through `valueText` (a nested text, a typed date).
   */
  static format<V extends object>(input: {
    readonly nodes: ReadonlyArray<MessageNode>
    readonly lang: string
    readonly params: Readonly<Record<string, string | number | V>>
    readonly valueText: (value: V, lang: string) => string
  }): ReadonlyArray<Part> {
    const { lang, params, valueText } = input
    const value = (name: string) => {
      const given = params[name]
      if (given === undefined) throw new MessageValueMissing(`the message needs {${name}}`)
      return given
    }
    const run = (nodes: ReadonlyArray<MessageNode>, pound: number | undefined): Array<Part> => {
      const out: Array<Part> = []
      for (const node of nodes) {
        switch (node.t) {
          case 'text':
            out.push(node.value)
            break
          case 'pound':
            if (pound !== undefined) out.push(numberFormat(lang).format(pound))
            break
          case 'arg': {
            const given = value(node.name)
            out.push(typeof given === 'string' || typeof given === 'number' ? String(given) : valueText(given, lang))
            break
          }
          case 'number':
            out.push(numberFormat(lang).format(Number(value(node.name))))
            break
          case 'tag':
            out.push({ tag: node.name, children: merge(run(node.children, pound)) })
            break
          case 'select':
            out.push(...run(arm(node.arms, String(value(node.name))) ?? node.arms.other ?? [], undefined))
            break
          case 'plural': {
            const count = value(node.name)
            if (typeof count !== 'number') throw new MessageValueMissing(`{${node.name}, plural} needs a number`)
            const body = arm(node.arms, `=${count}`) ?? arm(node.arms, Messages.pluralRules(lang).select(count)) ?? node.arms.other ?? []
            out.push(...run(body, count))
            break
          }
        }
      }
      return out
    }
    return merge(run(input.nodes, undefined))
  }

  /** Parts as one string: a tag becomes what `tags` makes of its children, or its children alone. */
  static join(parts: ReadonlyArray<Part>, tags?: Readonly<Record<string, (children: string) => string>>): string {
    return parts.map(part => (typeof part === 'string' ? part : (tags?.[part.tag] ?? (children => children))(Messages.join(part.children, tags)))).join('')
  }

  /**
   * A short, stable hash of a message (Effect's string hash, base 36): a `Text`'s `h` and a translation's `source`. Not
   * `ContentHash` from `@notrecode/kernel/hash`: every plugin that declares texts loads this module, and importing it from
   * here made that module a hub most unit test files load (G15).
   */
  static hash(source: string): string {
    return (Hash.string(source) >>> 0).toString(36)
  }
}
