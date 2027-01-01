/** What the language of a reader comes from: their setting, the installation's, then the system's locale variables. */
export interface LanguageSources {
  readonly person?: string | undefined
  readonly installation?: string | undefined
  /** `LC_ALL`, `LC_MESSAGES` and `LANG`, in that order, as the environment holds them. */
  readonly environment?: ReadonlyArray<string | undefined>
}

/** `fr_CH.UTF-8` → `fr-CH`; `C` and `POSIX` name no language. */
const fromLocale = (value: string): string | undefined => {
  const tag = value.split(/[.@]/u)[0]?.replaceAll('_', '-') ?? ''
  if (tag === '' || tag === 'C' || tag === 'POSIX') return undefined
  return tag
}

const chosen = (value: string | undefined) => (value === undefined || value === '' || value === 'auto' ? undefined : value)

/** The language a reader reads: the first set value of person, installation and locale variables, else `en`. */
export const readerLanguage = (sources: LanguageSources): string => {
  const explicit = chosen(sources.person) ?? chosen(sources.installation)
  if (explicit !== undefined) return explicit
  for (const value of sources.environment ?? []) {
    if (value === undefined || value === '') continue
    const tag = fromLocale(value)
    if (tag !== undefined) return tag
  }
  return 'en'
}
