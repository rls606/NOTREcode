import { addressChanges, urlRestoredEvent } from '@notrecode/web-plugin/address-changes'
import { pageUrl, type UrlPatch } from '@notrecode/web-plugin/page-url'
import {
  decodePageSettingsUrl,
  encodePageSettingsUrl,
  pageSettingsUrl,
  pageSettingsUrlDefaults,
  pageSettingsUrlKeys,
} from '@notrecode/web-plugin/page-settings-url'
import { SettingsOrigin } from '@notrecode/web-plugin/settings-origin'
import { Option, Schema, Stream } from 'effect'

/**
 * The page URL is the state a link carries: which thread and panel are open, which Settings section. The thread list's
 * search, sort and filter are the threads plugin's own (`p.threads.*`). Everything here is one typed vocabulary —
 * the Effect Schemas below are the only place a parameter's name, its accepted values and its default are written
 * down — and a view reads and writes it through `PageUrl`, never through `location` or `history` itself. Drafts,
 * secrets and transient state (an open menu, a hover, a running mutation) stay out of the URL.
 *
 * Unknown parameters are preserved: `?as=` picks a participant, the boot flags (`BootFlags`) pick a boot path, and a
 * plugin's own parameters (`@notrecode/web-plugin`'s `PanelUrl` and `urlParams`, namespaced `p.<plugin>.…`) ride along untouched.
 */

/**
 * The flags the shell's own boot paths read, before any view or connection exists; each is present or absent. A plugin's
 * page (`?gallery`, `?replay`, a pairing link, the sign-in screen, `?setup`) is a `PageRoute` that reads the address itself.
 */
const BootSearch = Schema.Struct({
  /** `?relay=1`: connect through the relay with the credentials this browser paired with. */
  relay: Schema.optionalKey(Schema.String),
})

/** The boot path a search string asks for: the one place the connection choice reads it. */
export interface BootFlagsState {
  readonly relay: boolean
}

export class BootFlags {
  static readonly read = (search: string): BootFlagsState => {
    const found = Option.getOrElse(Schema.decodeUnknownOption(BootSearch)(Object.fromEntries(new URLSearchParams(search))), (): typeof BootSearch.Type => ({}))
    return { relay: found.relay !== undefined }
  }
}

/** One parameter's change: a value sets it, `null` removes it, an absent name keeps its place and its value. */
export type { UrlPatch } from '@notrecode/web-plugin/page-url'

/** Which sections Settings lists (DSH's All / DSH / Plugins): every one, notrecode's own, or the plugins'. */
export { SettingsOrigin }

/** The page's URL state with every default filled in: what a view reads, and what a link is written from. */
export interface PageUrlState {
  readonly thread: string
  /** The thread's Replay mode playhead, a `threads.replay` marker id; `''` is the live thread. */
  readonly at: string
  readonly panel: string
  /** The panel's kind: a panel id is minted per device, so a link from another device carries the kind it lands on. */
  readonly view: string
  readonly settings: string
  /** Settings' origin filter: All, notrecode or Plugins. */
  readonly settingsIn: SettingsOrigin
  /** Settings' search, over section titles and every setting's key and description. */
  readonly configQ: string
  /** Settings' Modified filter: only what differs from the defaults. */
  readonly configOnly: boolean
  /** The account a Settings section opens on (`settingsAccount`), as a notice's Sign in press asks. */
  readonly account: string
}

/** The state of a page whose URL names nothing: the new-thread page with the default list. */
const initial: PageUrlState = {
  thread: '',
  at: '',
  panel: '',
  view: '',
  ...pageSettingsUrlDefaults,
}

/** A parameter's raw value, `''` when the URL does not carry it. */
const raw = (search: URLSearchParams, name: string): string => search.get(name) ?? ''

const where = (): Location | undefined => (typeof globalThis.location === 'undefined' ? undefined : globalThis.location)

/** The page parameters a view owns, by the view's kind: they mean nothing once that view is off screen. */
const pageOwned = new Map<string, string>(pageSettingsUrlKeys.map(name => [name, 'settings']))

/** The view a parameter belongs to: a page one from the table above, a plugin's `p.<kind>.<name>` to `<kind>`. */
const ownerOf = (name: string): string | undefined => {
  const page = pageOwned.get(name)
  if (page !== undefined) return page
  if (!name.startsWith('p.')) return undefined
  const last = name.lastIndexOf('.')
  return last > 2 ? name.slice(2, last) : undefined
}

/** Each off-screen view's parameters as it left them, by view kind, so showing it again puts them back. */
export type UrlStash = Readonly<Record<string, Readonly<Record<string, string>>>>

/** The page's address bar and its history, as the one vocabulary every view reads and writes the URL through. */
export class PageUrl {
  /** The state of a page whose URL names nothing. */
  static readonly initial: PageUrlState = initial

  /**
   * The state a search string names. Tolerant on purpose: a parameter this build does not know, or a value it cannot
   * decode, is ignored rather than refused, so a link written by another version still opens the page.
   */
  static decode(search: string): PageUrlState {
    const params = new URLSearchParams(search)
    return {
      thread: raw(params, 'thread'),
      at: raw(params, 'at'),
      panel: raw(params, 'panel'),
      view: raw(params, 'view'),
      ...decodePageSettingsUrl(search),
    }
  }

  /** `search` with the patch applied: `null` removes a parameter, a value sets it, the others keep their order. */
  static patch(search: string, changes: UrlPatch): string {
    const params = new URLSearchParams(search)
    for (const [name, value] of Object.entries(changes)) {
      if (value === null) params.delete(name)
      else params.set(name, value)
    }
    const query = params.toString()
    return query === '' ? '' : `?${query}`
  }

  /**
   * `search` holding only the parameters of the views on screen. A parameter belongs to the view that reads it (Settings'
   * search and filters to Settings, `p.<kind>.<name>` to that panel kind); among `owners`, the views a layout can hide,
   * one not `showing` has its parameters moved to the stash, and one showing again gets its stashed ones back unless the
   * address bar already names them. What no listed view owns (the thread, the participant, a sidebar list) stays.
   */
  static scope(options: {
    readonly search: string
    readonly owners: ReadonlyArray<string>
    readonly showing: ReadonlyArray<string>
    readonly stash: UrlStash
  }) {
    const params = new URLSearchParams(options.search)
    const stash: Record<string, Record<string, string>> = {}
    for (const [owner, kept] of Object.entries(options.stash)) {
      if (!options.showing.includes(owner)) {
        stash[owner] = { ...kept }
        continue
      }
      for (const [name, value] of Object.entries(kept)) if (!params.has(name)) params.set(name, value)
    }
    for (const [name, value] of Array.from(params)) {
      const owner = ownerOf(name)
      if (owner === undefined || !options.owners.includes(owner) || options.showing.includes(owner)) continue
      stash[owner] = { ...stash[owner], [name]: value }
      params.delete(name)
    }
    const query = params.toString()
    return { search: query === '' ? '' : `?${query}`, stash }
  }

  /** The URL state of the page as it stands; the defaults when there is no address bar. */
  static read(): PageUrlState {
    const location = where()
    return location === undefined ? initial : PageUrl.decode(location.search)
  }

  /**
   * Writes one parameter change to the address bar. `push` adds a history entry (opening a thread or a Settings
   * section from elsewhere: Back returns to where the user was), `replace` refines the current one (a keystroke in the
   * list search, a sort toggle) so a long search does not fill the history with its own letters. An unchanged patch
   * touches nothing, so two views patching different parameters never fight: each keeps the other's. Nothing happens
   * outside a browser (a test, a replay page, a worker), where the module stays usable.
   */
  static write(changes: UrlPatch, mode: 'push' | 'replace' = 'replace'): void {
    const location = where()
    if (location === undefined || typeof globalThis.history === 'undefined') return
    const search = PageUrl.patch(location.search, changes)
    if (search === location.search) return
    const url = `${location.pathname}${search}${location.hash}`
    if (mode === 'push') globalThis.history.pushState(null, '', url)
    else globalThis.history.replaceState(null, '', url)
  }

  /**
   * Loads the page at `changes` applied to the address bar: a full load, for a page that hands over to another one.
   * `replace` takes the current entry's place, so Back skips the page that handed over.
   */
  static go(changes: UrlPatch, mode: 'push' | 'replace' = 'push'): void {
    const location = where()
    if (location === undefined) return
    const url = `${location.pathname}${PageUrl.patch(location.search, changes)}`
    if (mode === 'replace') location.replace(url)
    else location.assign(url)
  }

  /**
   * Back and Forward — the browser's own signal that the address bar changed under the page — and a view's parameters
   * put back as it shows again (`restored`), which a view maps to the message that reads the URL into its model. Empty
   * where there is no history to walk (a test, a replay page, a worker), so the subscription a view always makes costs
   * nothing there.
   */
  static readonly changes: Stream.Stream<void> = addressChanges

  /** Says that `scope` put a view's parameters back: a `replaceState` fires no `popstate`, so the views hear this instead. */
  static restored(): void {
    if (typeof globalThis.window !== 'undefined') globalThis.window.dispatchEvent(new Event(urlRestoredEvent))
  }

  /** The address bar's search as it stands, for the plugin parameters this module does not decode itself. */
  static search(): string {
    return where()?.search ?? ''
  }
}

// What a plugin's panel reads of the same address bar (`@notrecode/web-plugin/page-url`): the thread it shows and that
// thread's Replay playhead. The panel moves into `plugins/threads` (`4f-panel`), and the page keeps the URL itself.
pageUrl.provide({
  read: () => {
    const state = PageUrl.read()
    return { thread: state.thread, at: state.at }
  },
  search: () => PageUrl.search(),
  write: (changes, mode) => PageUrl.write(changes, mode),
  changes: PageUrl.changes,
})

// What a plugin's Settings view reads and writes of the same address bar (`@notrecode/web-plugin/page-settings-url`):
// the Settings section, origin, search and Modified filter, and a section's own parameter patch. The part moves into
// `plugins/config` (`A24`), and the page keeps the URL itself.
const settingsRead = () => {
  const state = PageUrl.read()
  return { settings: state.settings, settingsIn: state.settingsIn, configQ: state.configQ, configOnly: state.configOnly, account: state.account }
}
pageSettingsUrl.provide({
  read: settingsRead,
  write: changes => PageUrl.write(encodePageSettingsUrl(changes)),
  patch: changes => PageUrl.write(changes),
  changes: PageUrl.changes.pipe(Stream.map(settingsRead)),
})
