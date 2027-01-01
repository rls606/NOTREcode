import type { Schema } from 'effect'

type Json = Schema.Json

/**
 * Settings that keep one entry per person in one of their fields: `inbox.email` maps every member to their own mail
 * address (M51). The owner sets the relay and may read every row; any other caller reads only their own. Shared, not
 * kept in the config plugin, because more than its reads hand the stored value out: a plugin's config in `plugins.info`
 * and `packs.export`, and `config.resolve` (PR #82 review, must-fix 3). Each of those narrows with these helpers, so a
 * member never reads the rest of the household's addresses through any of them.
 *
 * A person is an id and an installation (PR #82 review, must-fix 5): `local` fields are keyed by the id of someone who
 * lives here, `federated` ones by installation id, then participant id. A caller from installation B reads their own row
 * of the federated field and none of the local one, so the `alice` who lives here is never shown to an `alice` from B.
 */
const personalFields = {
  'inbox.email': [
    { field: 'recipients', keyed: 'local' },
    { field: 'federatedRecipients', keyed: 'federated' },
  ],
  // Each person's own reading language (plans/work/i18n.md, T1d).
  'texts.people': [
    { field: 'local', keyed: 'local' },
    { field: 'federated', keyed: 'federated' },
  ],
} satisfies Readonly<Record<string, ReadonlyArray<{ readonly field: string; readonly keyed: 'local' | 'federated' }>>>

/** Whose rows a non-owner read keeps: the caller's participant id and installation, null for this one. */
export interface PersonalViewer {
  readonly id: string
  readonly installation: string | null
}

const isRecord = (value: Json | undefined): value is { readonly [key: string]: Json } => typeof value === 'object' && value !== null && !Array.isArray(value)

/** One person's row of a per-person record, the rest left out. */
const ownRow = (record: Json, me: PersonalViewer, keyed: 'local' | 'federated'): Json => {
  if (!isRecord(record)) return record
  if (keyed === 'local') {
    const mine = me.installation === null && Object.hasOwn(record, me.id) ? record[me.id] : undefined
    return mine === undefined ? {} : { [me.id]: mine }
  }
  const there = me.installation !== null && Object.hasOwn(record, me.installation) ? record[me.installation] : undefined
  const mine = isRecord(there) && Object.hasOwn(there, me.id) ? there[me.id] : undefined
  return mine === undefined || me.installation === null ? {} : { [me.installation]: { [me.id]: mine } }
}

/** A path below one per-person field (`bob`, or `B` then `alice`), as the caller may read the value found there. */
const ownBelow = (path: ReadonlyArray<string>, stored: Json, me: PersonalViewer, keyed: 'local' | 'federated'): Json => {
  if (keyed === 'local') return me.installation === null && path.length === 1 && path[0] === me.id ? stored : null
  if (me.installation === null || path[0] !== me.installation) return null
  if (path.length === 1) return isRecord(stored) && Object.hasOwn(stored, me.id) && stored[me.id] !== undefined ? { [me.id]: stored[me.id] ?? null } : {}
  return path.length === 2 && path[1] === me.id ? stored : null
}

/**
 * The value a caller that is not the owner may read for `key`, which may be a whole setting or a field path into one
 * (`inbox.email.recipients.bob`, as `config.set` and the history name it). Every other key passes through untouched.
 */
const value = (key: string, stored: Json, me: PersonalViewer): Json => {
  for (const [setting, fields] of Object.entries(personalFields)) {
    if (key === setting)
      return isRecord(stored)
        ? fields.reduce<Json>(
            (narrowed, { field, keyed }) =>
              isRecord(narrowed) && field in narrowed ? { ...narrowed, [field]: ownRow(narrowed[field] ?? null, me, keyed) } : narrowed,
            stored,
          )
        : stored
    for (const { field, keyed } of fields) {
      if (key === `${setting}.${field}`) return ownRow(stored, me, keyed)
      if (key.startsWith(`${setting}.${field}.`)) return ownBelow(key.slice(`${setting}.${field}.`.length).split('.'), stored, me, keyed)
    }
  }
  return stored
}

/** Whether a key names a per-person setting or a path into one: every other key needs no narrowed view at all. */
const covers = (key: string) => Object.keys(personalFields).some(setting => key === setting || key.startsWith(`${setting}.`))

/** `stored` with the leaf at `path` replaced by `narrow` of it; any record missing on the way leaves it as it was. */
const narrowAt = (stored: Json, path: ReadonlyArray<string>, narrow: (leaf: Json) => Json): Json => {
  const [head, ...rest] = path
  if (head === undefined) return narrow(stored)
  if (!isRecord(stored)) return stored
  const child = stored[head]
  return child === undefined ? stored : { ...stored, [head]: narrowAt(child, rest, narrow) }
}

/**
 * A built-in plugin's whole config (`plugins.builtin.<plugin>.config`, what `plugins.info` and a pack carry) with other
 * people's rows left out: `inbox`'s `email.recipients` and `email.federatedRecipients` keep the caller's own row only.
 */
const pluginConfig = (plugin: string, config: Json, me: PersonalViewer): Json =>
  Object.entries(personalFields).reduce((narrowed, [setting, fields]) => {
    const [owner = '', ...path] = setting.split('.')
    return owner === plugin
      ? fields.reduce((inner, { field, keyed }) => narrowAt(inner, [...path, field], leaf => ownRow(leaf, me, keyed)), narrowed)
      : narrowed
  }, config)

/** What a write by someone who is not the owner stores: the value with the rows it left out put back, or a refusal. */
type KeptRows = { readonly _tag: 'Kept'; readonly value: Json | undefined } | { readonly _tag: 'Refused' }

const refusedRows: KeptRows = { _tag: 'Refused' }

/** Where a path below a per-person setting leads: a record of rows, one person's row (or below it), or anything else. */
const placeOf = (
  fields: ReadonlyArray<{ readonly field: string; readonly keyed: 'local' | 'federated' }>,
  path: ReadonlyArray<string>,
  me: PersonalViewer,
): 'rows' | 'mine' | 'theirs' | 'free' => {
  const [head, ...row] = path
  if (head === undefined) return 'rows'
  const keyed = fields.find(each => each.field === head)?.keyed
  if (keyed === undefined) return 'free'
  const own = keyed === 'local' ? (me.installation === null ? [me.id] : null) : me.installation === null ? null : [me.installation, me.id]
  if (row.length < (keyed === 'local' ? 1 : 2)) return 'rows'
  return own !== null && own.every((part, index) => part === row[index]) ? 'mine' : 'theirs'
}

/**
 * What to store when someone who is not the owner writes `next` over `stored` at `key` (`undefined` unsets it). Their
 * reads leave other people's rows out (`value` above), so what they send back lacks them: storing it as sent would
 * delete every address they could not see (PR #82 review of 2026-12-22). A row the write leaves out stays as stored.
 *
 * Refused: a write that names another person's row, whatever it holds (accepting the stored address alone would tell a
 * guess from the truth), and an unset, or a value that is no record, over rows of other people. `replay` is an undo or a
 * revert, whose value comes from the history rather than the caller: it may carry their rows, unchanged only.
 */
const kept = (options: {
  readonly key: string
  readonly stored: Json | undefined
  readonly next: Json | undefined
  readonly me: PersonalViewer
  readonly replay: boolean
}): KeptRows => {
  const found = Object.entries(personalFields).find(([setting]) => options.key === setting || options.key.startsWith(`${setting}.`))
  if (found === undefined) return { _tag: 'Kept', value: options.next }
  const [setting, fields] = found
  const place = (path: ReadonlyArray<string>) => placeOf(fields, path, options.me)

  /** Whether a stored value holds a row of someone else at or below `path`. */
  const holdsTheirs = (path: ReadonlyArray<string>, stored: Json | undefined): boolean => {
    if (stored === undefined) return false
    const at = place(path)
    return at === 'theirs' || (at === 'rows' && isRecord(stored) && Object.entries(stored).some(([name, below]) => holdsTheirs([...path, name], below)))
  }
  /** Only other people's rows of a stored value: what is left of a record the write left out whole. */
  const onlyTheirs = (path: ReadonlyArray<string>, stored: Json): Json | undefined => {
    if (!holdsTheirs(path, stored)) return undefined
    if (place(path) === 'theirs' || !isRecord(stored)) return stored
    const rows: Array<readonly [string, Json]> = []
    for (const [name, below] of Object.entries(stored)) {
      const left = onlyTheirs([...path, name], below)
      if (left !== undefined) rows.push([name, left])
    }

    return Object.fromEntries(rows)
  }
  const merged = (path: ReadonlyArray<string>, stored: Json | undefined, next: Json | undefined): KeptRows => {
    const at = place(path)
    if (at === 'free' || at === 'mine') return { _tag: 'Kept', value: next }
    if (at === 'theirs') return options.replay && JSON.stringify(stored) === JSON.stringify(next) ? { _tag: 'Kept', value: next } : refusedRows
    if (!isRecord(next)) return holdsTheirs(path, stored) ? refusedRows : { _tag: 'Kept', value: next }
    const before = isRecord(stored) ? stored : {}
    const rows: Array<readonly [string, Json]> = []
    // The stored order first: a save that changed nothing must compare equal to what was there.
    for (const name of new Set([...Object.keys(before), ...Object.keys(next)])) {
      const was = Object.hasOwn(before, name) ? before[name] : undefined
      if (!Object.hasOwn(next, name)) {
        if (options.replay && holdsTheirs([...path, name], was)) return refusedRows
        const left = was === undefined ? undefined : onlyTheirs([...path, name], was)
        if (left !== undefined) rows.push([name, left])
        continue
      }
      const below = merged([...path, name], was, next[name])
      if (below._tag === 'Refused') return below
      if (below.value !== undefined) rows.push([name, below.value])
    }
    return { _tag: 'Kept', value: Object.fromEntries(rows) }
  }
  const path = options.key === setting ? [] : options.key.slice(setting.length + 1).split('.')
  return merged(path, options.stored, options.next)
}

/** What a refused write answers: whose rows they are, and the operation that writes the caller's own. */
const refusal = (key: string) => ({
  message: `${key} holds other people's rows, and only the owner writes those`,
  hint: 'Leave their rows out: a save keeps them as they are. Change your own address with `notre inbox email set-address <you@example.com>` (`inbox.email.setAddress`), or ask the owner.',
})

/** The viewer an invocation's participant reads as: their id and installation, null for someone who lives here. */
const viewerOf = (participant: { readonly id: string; readonly installation?: string | null | undefined }): PersonalViewer => ({
  id: participant.id,
  installation: participant.installation ?? null,
})

export const PersonalFields = { value, covers, pluginConfig, kept, refusal, viewerOf } as const
