import { Stream } from 'effect'

/** One parameter's change: a value sets it, `null` removes it, an absent name keeps its place and its value. */
export type UrlPatch = Readonly<Record<string, string | null>>

/**
 * What a panel reads of the page's address bar — the fields a panel acts on, not the page's whole vocabulary: the thread
 * it shows and that thread's Replay playhead. The shell keeps the URL and its history (`apps/web/src/web/url-state.ts`) and
 * names this view at boot, the `page-registry` shape, so a plugin's panel reads and writes a link without naming a page
 * type. Outside a page, and before the shell names one, nothing is written and `read` is the page that names nothing.
 */
export interface PageUrlView {
  /** The fields a panel acts on, as the address bar names them now. */
  readonly read: () => { readonly thread: string; readonly at: string }
  /** The address bar's query as it stands (`?q=…`), for a view that decodes parameters of its own, such as a prefill link. */
  readonly search: () => string
  /** Writes one parameter change: `push` adds a history entry, `replace` refines the current one. */
  readonly write: (changes: UrlPatch, mode?: 'push' | 'replace') => void
  /** Back, Forward, and a view's parameters put back as it shows again. */
  readonly changes: Stream.Stream<void>
}

const empty: PageUrlView = { read: () => ({ thread: '', at: '' }), search: () => '', write: () => undefined, changes: Stream.empty }

let view: PageUrlView = empty

/** The page's address bar as a panel reads it. */
export const pageUrl = {
  of: (): PageUrlView => view,
  provide: (next: PageUrlView): void => {
    view = next
  },
}
