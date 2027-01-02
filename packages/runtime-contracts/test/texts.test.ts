import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { TextChecks } from '../src/texts-check.ts'
import { Messages } from '../src/texts-message.ts'
import {
  defineTexts,
  errorTexts,
  makeCatalogue,
  render,
  renderParts,
  Text,
  TextErrorFields,
  textDate,
  textList,
  textsDefinition,
  type Reader,
} from '../src/texts.ts'

const texts = defineTexts('keep-awake', {
  holders: '{count, plural, one {# thread keeps} other {# threads keep}} this machine awake',
  noInhibitor: { en: 'No sleep inhibitor on {platform}.', note: 'platform is linux, darwin or win32' },
  installHint: 'Install {tool}, then retry.',
  idle: 'Nothing keeps this machine awake.',
  since: 'Awake since {at}, held by {who}.',
  settings: 'Change it in <link>Settings</link>.',
})

const fr = {
  name: 'keep-awake fr',
  lang: 'fr',
  entries: {
    'keep-awake.holders': '{count, plural, one {# fil maintient} many {# de fils maintiennent} other {# fils maintiennent}} cette machine éveillée',
    'keep-awake.noInhibitor': 'Aucun inhibiteur de veille sur {platform}.',
    'keep-awake.installHint': 'Installez {tool}, puis réessayez.',
    'keep-awake.since': 'Éveillée depuis {at}, retenue par {who}.',
    'keep-awake.settings': 'Changez-le dans les <link>Réglages</link>.',
  },
}

const catalogue = makeCatalogue([texts[textsDefinition]], [fr])
const french: Reader = { lang: 'fr', timeZone: 'UTC', catalogue }
const englishReader: Reader = { lang: 'en', timeZone: 'UTC', catalogue }

/** One message formatted in one language, as a catalogue entry is. */
const formatIn = (lang: string, message: string, params: Record<string, number | string>) =>
  Messages.join(Messages.format({ nodes: Messages.parse(message), lang, params, valueText: String }))

describe('texts: the message subset', () => {
  it.each([
    ['fr', '{n, plural, one {# fil} many {# de fils} other {# fils}}', [0, 1, 2, 1000000], ['0 fil', '1 fil', '2 fils', '1 000 000 de fils']],
    ['ru', '{n, plural, one {# нить} few {# нити} many {# нитей} other {# нити}}', [1, 3, 5, 21, 1.5], ['1 нить', '3 нити', '5 нитей', '21 нить', '1,5 нити']],
    [
      'ar',
      '{n, plural, zero {صفر} one {واحد} two {اثنان} few {قليل} many {كثير} other {آخر}}',
      [0, 1, 2, 3, 11, 100],
      ['صفر', 'واحد', 'اثنان', 'قليل', 'كثير', 'آخر'],
    ],
    ['ja', '{n, plural, other {#本のスレッド}}', [1, 5], ['1本のスレッド', '5本のスレッド']],
  ] as const)('picks the CLDR plural category in %s', (lang, message, counts, wanted) => {
    const got = counts.map(n => formatIn(lang, message, { n }).replaceAll('\u202f', ' ').replaceAll('\u00a0', ' '))
    assert.deepStrictEqual(got, [...wanted])
  })

  it('prefers an exact arm to the category', () => {
    assert.strictEqual(formatIn('en', '{n, plural, =0 {no thread} one {# thread} other {# threads}}', { n: 0 }), 'no thread')
    assert.strictEqual(formatIn('en', '{n, plural, =0 {no thread} one {# thread} other {# threads}}', { n: 1 }), '1 thread')
  })

  it('reads apostrophes as ICU does: two make one, one quotes only a syntax character', () => {
    assert.strictEqual(formatIn('en', "it''s {n}", { n: 2 }), "it's 2")
    assert.strictEqual(formatIn('en', "don't stop", { n: 0 }), "don't stop")
    assert.strictEqual(formatIn('en', "a '{literal}' brace", { n: 0 }), 'a {literal} brace')
    assert.strictEqual(formatIn('en', "{n, plural, other {'#' is # }}", { n: 3 }), '# is 3 ')
  })

  it('refuses an ASCII apostrophe before a placeholder and names the typographic one', () => {
    const problems = TextChecks.message("Installez l'{tool}")
    assert.isTrue(
      problems.some(problem => problem.includes('’')),
      problems.join('\n'),
    )
    assert.deepStrictEqual(TextChecks.message('Installez l’{tool}'), [])
  })

  it.each([
    ['{n, plural, offset:1 one {#} other {#}}', 'offset'],
    ['{n, selectordinal, one {#st} other {#th}}', 'outside the subset'],
    ['{at, date, short}', 'typed date'],
    ['{n, number, percent}', 'style'],
    ['{n, plural, one {#}}', 'other'],
    ['{a, select, x {{b, select, y {{c, plural, other {#}}} other {}}} other {}}', 'too deep'],
    ['a } b', 'closes nothing'],
    ['<b>bold', 'never closed'],
  ])('refuses %s with the next step', (message, words) => {
    const problems = TextChecks.message(message)
    assert.isTrue(
      problems.some(problem => problem.includes(words)),
      `${message}: ${problems.join(' | ')}`,
    )
  })

  it('keeps tag pairs structured for the surface, and drops them in a plain string', () => {
    assert.deepStrictEqual(renderParts(texts.settings(), french), ['Changez-le dans les ', { tag: 'link', children: ['Réglages'] }, '.'])
    assert.strictEqual(render(texts.settings(), { ...french, tags: { link: children => `[${children}]` } }), 'Changez-le dans les [Réglages].')
    assert.strictEqual(texts.settings().en, 'Change it in Settings.')
  })
})

describe('texts: a Text on its way to a reader', () => {
  it('carries its English, key and message hash, and renders in the reader’s language', () => {
    const text = texts.holders({ count: 2 })
    assert.strictEqual(text.key, 'keep-awake.holders')
    assert.strictEqual(text.en, '2 threads keep this machine awake')
    assert.strictEqual(render(text, french), '2 fils maintiennent cette machine éveillée')
    assert.strictEqual(render(text, englishReader), '2 threads keep this machine awake')
  })

  it('renders the sender’s English when the reader’s plugin has another English for the key (an older h)', () => {
    const older = { ...texts.holders({ count: 2 }), h: 'older', en: '2 threads hold this machine awake' }
    assert.strictEqual(render(older, french), '2 threads hold this machine awake')
  })

  it('renders typed dates, lists and nested texts in the reader’s language', () => {
    const text = texts.since({ at: textDate(Date.UTC(2027, 0, 1, 9, 5), 'date'), who: textList(['a', 'b', texts.idle()]) })
    assert.strictEqual(text.en, 'Awake since Jan 1, 2027, held by a, b, and Nothing keeps this machine awake..')
    assert.strictEqual(render(text, french), 'Éveillée depuis 1 janv. 2027, retenue par a, b et Nothing keeps this machine awake..')
  })

  it('round-trips through its Schema as JSON', () => {
    const text = texts.since({ at: textDate(0), who: textList([texts.holders({ count: 1 })], 'disjunction') })
    const json = Schema.encodeSync(Schema.fromJsonString(Text))(text)
    assert.deepStrictEqual(Schema.decodeSync(Schema.fromJsonString(Text))(json), text)
  })

  it.effect('gives two concurrent readers in two languages their own language', () =>
    Effect.gen(function* () {
      const readers = Array.from({ length: 200 }, (_, index) => (index % 2 === 0 ? french : englishReader))
      const lines = yield* Effect.forEach(readers, (reader, index) => Effect.yieldNow.pipe(Effect.map(() => render(texts.holders({ count: index }), reader))), {
        concurrency: 'unbounded',
      })
      lines.forEach((line, index) => assert.include(line, index % 2 === 0 ? 'maintien' : 'keep', line))
    }),
  )
})

describe('texts: layers, stale and broken translations', () => {
  it('lets a later layer override one text in one language, English included', () => {
    const overridden = makeCatalogue(
      [texts[textsDefinition]],
      [fr, { name: 'overrides', lang: 'en', entries: { 'keep-awake.installHint': 'Install {tool} first.' } }],
    )
    assert.strictEqual(render(texts.installHint({ tool: 'x' }), { lang: 'en', catalogue: overridden }), 'Install x first.')
    assert.strictEqual(render(texts.installHint({ tool: 'x' }), { lang: 'fr', catalogue: overridden }), 'Installez x, puis réessayez.')
    // A model reads the source English whatever the overrides say.
    assert.strictEqual(texts.installHint({ tool: 'x' }).en, 'Install x, then retry.')
  })

  it('falls back from a region to its language, and from a missing entry to English', () => {
    assert.strictEqual(render(texts.installHint({ tool: 'x' }), { lang: 'fr-CH', catalogue }), 'Installez x, puis réessayez.')
    assert.strictEqual(render(texts.idle(), french), 'Nothing keeps this machine awake.')
  })

  it('never renders a translation whose placeholders differ from the English', () => {
    const broken = makeCatalogue([texts[textsDefinition]], [{ name: 'bad', lang: 'fr', entries: { 'keep-awake.installHint': 'Installez {outil}.' } }])
    assert.strictEqual(render(texts.installHint({ tool: 'x' }), { lang: 'fr', catalogue: broken }), 'Install x, then retry.')
  })

  it('names what a translation breaks: placeholders and plural categories', () => {
    const english = '{count, plural, one {# thread} other {# threads}}'
    assert.deepStrictEqual(TextChecks.translation({ english, translation: '{count, plural, one {# fil} many {# de fils} other {# fils}}', lang: 'fr' }), [])
    assert.deepStrictEqual(TextChecks.translation({ english, translation: '{count, plural, other {# fils}}', lang: 'fr' }), [])
    assert.include(TextChecks.translation({ english, translation: '{count, plural, one {# fil} other {# fils}}', lang: 'fr' }).join(), 'misses many')
    assert.include(TextChecks.translation({ english, translation: '{n, plural, one {# fil} other {# fils}}', lang: 'fr' }).join(), 'names n')
  })

  it('refuses a key declared twice and a message outside the subset at registration', () => {
    const bad = defineTexts('keep-awake', { holders: 'x', odd: '{n, selectordinal, other {#}}' })
    const problems = TextChecks.definitions([texts[textsDefinition], bad[textsDefinition]])
    assert.isTrue(problems.some(problem => problem.startsWith('keep-awake.holders: declared twice')))
    assert.isTrue(problems.some(problem => problem.startsWith('keep-awake.odd:')))
    assert.deepStrictEqual(TextChecks.definitions([texts[textsDefinition]]), [])
  })

  it('parses a message once, whatever the number of calls', () => {
    const source = '{count, plural, one {# thread keeps} other {# threads keep}} this machine awake'
    assert.strictEqual(Messages.parse(source), Messages.parse(source))
  })
})

class NoInhibitor extends Schema.TaggedError<NoInhibitor>()('NoInhibitor', { platform: Schema.String, ...TextErrorFields }) {}

describe('texts: errors', () => {
  it('shows English in a log line, never [object Object], and keeps its texts for a surface', () => {
    const error = new NoInhibitor({
      platform: 'linux',
      ...errorTexts(texts.noInhibitor({ platform: 'linux' }), texts.installHint({ tool: 'systemd-inhibit' })),
    })
    assert.strictEqual(error.message, 'No sleep inhibitor on linux.')
    assert.strictEqual(error.hint, 'Install systemd-inhibit, then retry.')
    assert.include(String(error), 'No sleep inhibitor on linux.')
    assert.notInclude(String(error), '[object Object]')
    assert.strictEqual(render(error.text, french), 'Aucun inhibiteur de veille sur linux.')
  })
})

// Typed params: a missing or mistyped param is a type error (checked by the T0 type-checking measurement).
export const typed = () => [
  texts.holders({ count: 1 }),
  texts.idle(),
  // @ts-expect-error count is a number
  texts.holders({ count: 'one' }),
  // @ts-expect-error platform is required
  texts.noInhibitor({}),
  texts.since({ at: textDate(0), who: 'me' }),
  sent.after({ who: 'a', n: 1, where: 'b' }),
  // @ts-expect-error where follows the plural and is required
  sent.after({ who: 'a', n: 1 }),
]

const sent = defineTexts('t', { after: '{who} sent {n, plural, one {# file} other {# files}} to {where}' })
