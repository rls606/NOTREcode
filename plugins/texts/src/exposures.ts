import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/**
 * What the texts operations offer each channel, as data: the plugin contributes it with `whenLoaded`, so a generation
 * without the mcp plugin skips it. `notre texts` lists, `notre texts check` finds problems, `set`, `unset` and
 * `set-for-models` change this installation's words.
 */

/** One exposure entry: a tool every channel gets, with the CLI spelling and the human rendering. */
type TextsExposureEntry = {
  readonly _tag: 'Tool'
  readonly operation: string
  readonly title: string
  readonly readOnly: boolean
  readonly cli: { readonly path: ReadonlyArray<string> }
  readonly render: { readonly _tag: 'Text'; readonly lines: ReadonlyArray<unknown> }
}

const changed = {
  _tag: 'Text',
  lines: [
    { when: '{message}', lines: ['{lang} {key}: {message}'] },
    { when: '{message|map:=1,*=}', lines: ['{lang} {key}: back to the plugin’s words'] },
  ],
} as const

export const textsExposureEntries = [
  {
    _tag: 'Tool',
    operation: 'texts.list',
    title: 'Texts',
    readOnly: true,
    cli: { path: ['texts'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'texts',
          lines: ['{key}  {shown|head:100}'],
          empty: 'no text matches: notre texts lists every key, --plugin or --prefix narrows it',
        },
        { when: '{texts|count|map:0=,*=1}', lines: ['next: notre texts --json shows each language’s state; notre texts check finds what is wrong'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'texts.check',
    title: 'Check texts',
    readOnly: true,
    cli: { path: ['texts', 'check'] },
    render: {
      _tag: 'Text',
      lines: [{ each: 'problems', lines: ['{lang} {key}: {problem}'], empty: 'every text is clean' }],
    },
  },
  { _tag: 'Tool', operation: 'texts.set', title: 'Reword a text', readOnly: false, cli: { path: ['texts', 'set'] }, render: changed },
  { _tag: 'Tool', operation: 'texts.unset', title: 'Reset a text', readOnly: false, cli: { path: ['texts', 'unset'] }, render: changed },
  {
    _tag: 'Tool',
    operation: 'texts.setForModels',
    title: 'Let models read a reworded text',
    readOnly: false,
    cli: { path: ['texts', 'set-for-models'] },
    render: {
      _tag: 'Text',
      lines: [
        { when: '{forModels|map:true=1,*=}', lines: ['{key}: models now read your English'] },
        { when: '{forModels|map:true=,*=1}', lines: ['{key}: models read the English in the code again'] },
      ],
    },
  },
  {
    _tag: 'Internal',
    operation: 'texts.catalogue',
    reason: 'surface seam: a web, TUI or paired CLI fetches one plugin’s merged catalogue and caches it by hash; texts.list is the exposed read',
  },
  { _tag: 'Internal', operation: 'texts.definitions', reason: 'plugin seam: each plugin contributes its own texts and catalogues with contributeTexts' },
] as const satisfies ReadonlyArray<TextsExposureEntry | Exposure>
