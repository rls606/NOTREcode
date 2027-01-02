import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** The status-bar chip: "Keeping awake · N" while a hold is active, nothing while the machine is idle. */
export const keepAwakeChip = {
  _tag: 'SlotItem',
  plugin: 'keep-awake',
  slot: 'statusbar.items',
  id: 'keep-awake.chip',
  title: 'Keeping awake',
  icon: 'sun',
  source: { _tag: 'Island', module: '@notrecode/keep-awake/ui/chip' },
} satisfies UiContribution

/** What holds this machine awake (`keepAwake.status`), for `notre status`: the holders counted and the inhibitor named. */
export const keepAwakeStatusItem = {
  _tag: 'StatusItem',
  plugin: 'keep-awake',
  id: 'holders',
  title: 'Keeping awake',
  icon: 'sun',
  query: { operation: 'keepAwake.status', field: 'holders' },
  label: ['keep awake {count} holding · {inhibitor}'],
  texts: ['keep-awake.status'],
  hiddenByDefault: true,
  drawnBy: keepAwakeChip.id,
} satisfies UiContribution
