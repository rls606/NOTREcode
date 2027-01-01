import { Option, Schema } from 'effect'

/**
 * A prefill link (the Claude app's `?q=` links, owner 2027-01-01: distributions "have the same features"): a link that
 * opens the new-thread page with its draft filled in. A link is untrusted, whoever wrote it, so this is the one place it
 * is read: every parameter is decoded by its own Schema (a value that does not decode is left out, the others still
 * fill), the result is only page commands that fill the draft (`composer.type`, `composer.folder`, `composer.clone`,
 * `composer.where`, `composer.host`), never `composer.send`, and what the link asks beyond that (a model, a permission
 * mode) is listed for the person to choose, never applied, and a mode that removes permission checks is not even listed. Once read, the parameters leave the address bar: a draft
 * stays out of URLs.
 */

const text = (max: number) => Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(max))

/** Each parameter a link may carry, with its own Schema. `q` and `prompt` are the same draft text. */
const fields = {
  q: text(100_000),
  prompt: text(100_000),
  repo: text(2048),
  branch: text(256).check(Schema.isPattern(/^[^\s~^:?*[\\]+$/u)),
  environment: text(256),
  model: text(256),
  // Only modes that keep permission checks: a link never offers full-access (or its old name, full-auto).
  mode: Schema.Literals(['ask', 'auto-edit', 'plan']),
} as const

type Field = keyof typeof fields

/** The parameter names a prefill link reads, in the order a link writes them. */
export const prefillParams: ReadonlyArray<Field> = ['q', 'prompt', 'repo', 'branch', 'environment', 'model', 'mode']

/** One page command, as `IslandEvents.RunCommand` names it (without `page.`). */
export interface PrefillCommand {
  readonly command: 'composer.type' | 'composer.folder' | 'composer.clone' | 'composer.where' | 'composer.host'
  readonly input: Readonly<Record<string, string>>
}

/** What a link fills, what it only asks for, and the address bar's patch that removes it. */
export interface Prefill {
  /** The commands that fill the draft, in the order they run: the folder before the workspace that starts from it. */
  readonly fills: ReadonlyArray<PrefillCommand>
  /** What was filled, in the person's words, for the card that says so: `Prompt`, `Folder ~/a`, … */
  readonly filled: ReadonlyArray<string>
  /** What the link asks that the person chooses themselves: a model, a permission mode. Nothing here is applied. */
  readonly asked: { readonly model?: string; readonly mode?: string }
  /** Every prefill parameter the address carried, set to `null`: `PageUrl.patch` removes them. */
  readonly strip: Readonly<Record<string, null>>
}

const decodeField = (name: Field, value: string | null): string | undefined =>
  value === null ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(fields[name])(value))

/** A folder on this machine (`/a`, `~/a`), as the folder chip takes it; anything else is a repository to clone. */
const isFolder = (repo: string) => repo.startsWith('/') || repo.startsWith('~/')

/** The prefill a search string carries, or `undefined` when it carries no prefill parameter at all. */
export const readPrefill = (search: string): Prefill | undefined => {
  const params = new URLSearchParams(search)
  const present = prefillParams.filter(name => params.has(name))
  if (present.length === 0) return undefined
  const value = (name: Field) => decodeField(name, params.get(name))
  const prompt = value('prompt') ?? value('q')
  const repo = value('repo')
  const branch = value('branch')
  const environment = value('environment')
  const model = value('model')
  const mode = value('mode')
  const fills: Array<PrefillCommand> = []
  const filled: Array<string> = []
  // The machine first: the folder and the workspace are read on the machine the thread runs on.
  if (environment !== undefined) {
    fills.push({ command: 'composer.host', input: { host: environment } })
    filled.push(`Runs on ${environment}`)
  }
  if (repo !== undefined && isFolder(repo)) {
    fills.push({ command: 'composer.folder', input: { project: repo } })
    filled.push(`Folder ${repo}`)
  } else if (repo !== undefined) {
    // Cloning stays the person's press: the dialog opens with the source filled in.
    fills.push({ command: 'composer.clone', input: { source: repo } })
    filled.push(`Clone ${repo}`)
  }
  if (branch !== undefined) {
    fills.push({ command: 'composer.where', input: { mode: 'workspace', base: branch } })
    filled.push(`Workspace from ${branch}`)
  }
  if (prompt !== undefined) {
    fills.push({ command: 'composer.type', input: { text: prompt } })
    filled.push('Prompt')
  }
  return {
    fills,
    filled,
    asked: { ...(model === undefined ? {} : { model }), ...(mode === undefined ? {} : { mode }) },
    strip: Object.fromEntries(present.map(name => [name, null])),
  }
}
