import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog’s skills rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'skills.list',
    cli: { positional: ['query'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: ['{name}  ({origin}[[, pack {pack}]])  {description}'],
          empty: 'no skills; install some with a pack (notre packs install <folder>) or add .agents/skills/<name>/SKILL.md',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'skills.history',
    cli: { positional: ['name'] },
    render: {
      _tag: 'Text',
      lines: ['{name}: history {source}[[ ({reason})]]', { each: 'commits', lines: ['{commit}  {title}  ({author})'], empty: '' }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'skills.diff',
    cli: { positional: ['name', 'commit'] },
    render: { _tag: 'Text', lines: ['{patch}'] },
  },
]
