import { Config, Effect, Option } from 'effect'

/** What the language of a reader comes from: their setting, the installation's, then the system's locale variables. */
export interface LanguageSources {
  readonly person?: string | undefined
  readonly installation?: string | undefined
  /** `LC_ALL`, `LC_MESSAGES` and `LANG` in that order, or a browser's languages: first choice first. */
  readonly environment?: ReadonlyArray<string | undefined>
}

/** `fr_CH.UTF-8` → `fr-CH`; `C` and `POSIX` name no language. */
const fromLocale = (value: string): string | undefined => {
  const tag = value.split(/[.@]/u)[0]?.replaceAll('_', '-') ?? ''
  if (tag === '' || tag === 'C' || tag === 'POSIX') return undefined
  return tag
}

const chosen = (value: string | undefined) => (value === undefined || value === '' || value === 'auto' ? undefined : value)

/** The language a reader reads and which source named it. */
export interface ReaderLanguage {
  readonly lang: string
  readonly source: 'person' | 'installation' | 'system' | 'default'
}

/** The language a reader reads: the first set value of person, installation and locale variables, else `en`. */
export const readerLanguage = (sources: LanguageSources): ReaderLanguage => {
  const person = chosen(sources.person)
  if (person !== undefined) return { lang: person, source: 'person' }
  const installation = chosen(sources.installation)
  if (installation !== undefined) return { lang: installation, source: 'installation' }
  for (const value of sources.environment ?? []) {
    if (value === undefined || value === '') continue
    const tag = fromLocale(value)
    if (tag !== undefined) return { lang: tag, source: 'system' }
  }
  return { lang: 'en', source: 'default' }
}

/**
 * This process's locale variables (`LC_ALL`, `LC_MESSAGES`, `LANG`), in that order, `''` for one that is unset: what a
 * terminal surface sends `texts.reader` and `ui.statusItems` as its `locale`.
 */
export const systemLocale: Effect.Effect<ReadonlyArray<string>> = Effect.forEach(['LC_ALL', 'LC_MESSAGES', 'LANG'], name =>
  Effect.map(Config.option(Config.String(name)), value => Option.getOrElse(value, () => '')),
).pipe(Effect.orElseSucceed(() => []))
