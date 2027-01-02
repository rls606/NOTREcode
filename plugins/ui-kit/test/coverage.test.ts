// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, beforeAll, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { KitCatalogs } from '../src/catalog.ts'

/**
 * The kit's coverage check: every shared component has an example. A shared component is a `@effect/ui-kit` component
 * some view imports, or a package export of the shared UI packages that is not listed below as something else (a
 * service, a helper, a renderer the page drives). A new export therefore fails here until it either declares a
 * `<component>.kit.ts` entry or says here why it draws nothing of its own.
 */

const notComponents = new Map<string, string>(
  Object.entries({
    '@notrecode/web-plugin': 'the island contract (IslandParams, IslandEvents)',
    '@notrecode/web-plugin/island-params': 'param decoding',
    '@notrecode/web-plugin/shared-modules': 'what the page lends prebuilt islands, as data',
    '@notrecode/web-plugin/url': 'link parameters',
    '@notrecode/web-plugin/url-state': 'URL state',
    '@notrecode/web-plugin/address-changes': 'address bar events',
    '@notrecode/web-plugin/client': 'the kernel connection',
    '@notrecode/web-plugin/browser-device': "this browser's device id in localStorage",
    '@notrecode/web-plugin/gallery-keys': 'the keys of an open image viewer, read on the window',
    '@notrecode/web-plugin/density': 'the page density: a root attribute and the size variables',
    '@notrecode/web-plugin/module': 'module loading',
    '@notrecode/web-plugin/module-schema': "the whole of Effect's Schema a plugin module gets",
    '@notrecode/web-plugin/errors': 'error wording',
    '@notrecode/web-plugin/setting-reads': 'the settings a page draws, as values',
    '@notrecode/web-plugin/hover-card': 'the hover card surface class tokens; the views that draw it are covered by their own entries',
    '@notrecode/web-plugin/plugin-needs': 'setup data',
    '@notrecode/web-plugin/chunk-load': 'chunk loading',
    '@notrecode/web-plugin/page-part': 'loads a part of the page; the part draws',
    '@notrecode/web-plugin/dialog': 'the page dialog service; the shell draws it as the Alert dialog entry',
    '@notrecode/web-plugin/ask-person': 'asks through the page dialog',
    '@notrecode/web-plugin/page-panels': 'a service',
    '@notrecode/web-plugin/focused-thread': 'a service',
    '@notrecode/web-plugin/scoped-project': 'a service',
    '@notrecode/web-plugin/shared-panel': 'the live values of a shared panel; the view draws them',
    '@notrecode/web-plugin/shared-panel-kept': "what a tab keeps of a shared panel's unsent changes, and the count before a sign-out; it draws nothing",
    '@notrecode/web-plugin/state-port': 'answers the notre.state messages of sandboxed frames; it draws nothing',
    '@notrecode/web-plugin/frame-state': 'opens the shared panel a plugin frame declared; the frame body draws its line',
    '@notrecode/web-plugin/project-drag': 'the project drag contract, as data',
    '@notrecode/web-plugin/page-focus': 'a DOM attribute name',
    '@notrecode/web-plugin/page-address': 'the origin a copied link names',
    '@notrecode/web-plugin/clipboard': 'copying',
    '@notrecode/web-plugin/copied-message': 'the copied message format',
    '@notrecode/web-plugin/download': "the browser's own download of a file the server streams",
    '@notrecode/web-plugin/theme-scene-resolution': 'a backdrop canvas size calculation; the theme scene draws',
    '@notrecode/web-plugin/quote-marks': 'quote parsing',
    '@notrecode/web-plugin/shell-channel': 'a page channel',
    '@notrecode/web-plugin/since-facts': 'a page channel',
    '@notrecode/web-plugin/command-presses': 'a page channel',
    '@notrecode/web-plugin/toast': 'a sink; the thread list draws the toast',
    '@notrecode/web-plugin/texts': "the reader's language and one plugin's messages, as data; each view draws its own words",
    '@notrecode/web-plugin/viewer': 'remote viewing',
    '@notrecode/web-plugin/host-call': 'host calls',
    '@notrecode/web-plugin/slot-items': 'slot data',
    '@notrecode/web-plugin/menu-items': 'menu data',
    '@notrecode/web-plugin/path-openers': 'opener data',
    '@notrecode/web-plugin/code-block-actions': 'action data',
    '@notrecode/web-plugin/query-answers': 'query cache',
    '@notrecode/web-plugin/live-read': 'keeps a read up to date; the view that uses it draws',
    '@notrecode/web-plugin/live-trouble': 'what the reads of one list say together; the Out-of-date line entry draws it',
    '@notrecode/web-plugin/outbox': 'the messages this device keeps until the server has them, as data',
    '@notrecode/web-plugin/shortcut-keys': 'the words of a shortcut, as text',
    '@notrecode/web-plugin/status-item': 'the renderer of declared status items; they draw as the Header chip entry',
    '@notrecode/web-plugin/side-thread': 'the contract of a thread shown beside its own; the plugin that owns it draws the bar',
    '@notrecode/web-plugin/status-rows': "a declared status item's list; the Runs scenes draw it",
    '@notrecode/web-plugin/folder-picker': 'a request bus',
    '@notrecode/web-plugin/phone-look': 'the switch of the floating phone look: what it draws loads on its own while the look is on',
    '@notrecode/web-plugin/composer': "the page's composer, lent to plugins",
    '@notrecode/web-plugin/page-bridge': 'the messages between a sandboxed page and the view that shows it',
    '@notrecode/web-plugin/page-sources': 'page services',
    '@notrecode/web-plugin/phone-list': 'phone row order and the kept reading place',
    '@notrecode/web-plugin/reach-edge': 'scroll prefetch',
    '@notrecode/web-plugin/theme-decoration': 'theme pictures',
    '@notrecode/web-plugin/theme-scene': 'theme pictures',
    '@notrecode/web-plugin/theme-scene-worker': 'theme pictures',
    '@notrecode/web-plugin/highlight': 'a tokenizer; drawn by the Markdown entry',
    '@notrecode/web-plugin/highlight-tones': "the tokenizer's colours; drawn by the Markdown entry",
    '@notrecode/web-plugin/inline-refs': 'reference parsing; drawn by the Markdown entry',
    '@notrecode/web-plugin/operation-form': "a placeholder the page fills with an operation's form",
    '@notrecode/web-plugin/settings-form': "a placeholder the page fills with a plugin's settings",
    '@notrecode/web-plugin/web-client': "builds a plugin's part of the page's connection",
    '@notrecode/web-plugin/page-batch': 'joins the reads of a drawn page',
    '@notrecode/web-plugin/waiting-line': 'the order in which the page sends its reads',
    '@notrecode/web-plugin/runtime-info': 'a shared read',
    '@notrecode/web-plugin/id-picker-component':
      "the shell's picker for a model, account or secret setting, fed by the installation's own lists; its popup is the Combobox entry's",
    '@notrecode/web-plugin/id-picker-control': "registers the shell's picker as a setting control",
    '@notrecode/web-plugin/fuzzy': 'ranks rows by what was typed',
    '@notrecode/web-plugin/share-intent': 'a hand-off between two dialogs',
    '@notrecode/web-plugin/hovered-row': 'what a row drawn by a slot item tells the list whose hover card shows it',
    '@notrecode/web-plugin/list-hands': 'a stream of pointer, key and scroll activity for a list',
    '@notrecode/web-plugin/model-short-name': 'short text for model and agent names',
    '@notrecode/web-plugin/hover-intent': 'the open and close timing of a shared hover card; the card is the Preview card entry',
    '@notrecode/web-plugin/safe-triangle': 'the geometry that keeps a hover card open while the mouse heads for it; it draws nothing',
    '@notrecode/web-plugin/reload-save': 'a save the page runs before it reloads',
    '@notrecode/web-plugin/reload-quiet': 'counts input before a reload',
    '@notrecode/web-plugin/document-column': 'marks and widths the page column handle reads',
    '@notrecode/web-plugin/find-marks': 'highlights text the timeline drew',
    '@notrecode/web-plugin/scroll-place': 'scrolling',
    '@notrecode/web-plugin/in-view': 'watches scrolling',
    '@notrecode/web-plugin/composer-route': 'what a composer runs with, as data',
    '@notrecode/web-plugin/settings-fix': 'a channel to a settings section',
    '@notrecode/web-plugin/settings-origin': 'a URL parameter',
    '@notrecode/web-plugin/settings-sections-part': "the seam the config plugin's Settings list is held through; the page draws it",
    '@notrecode/web-plugin/turn-list': 'the turns of a thread, as data',
    '@notrecode/web-plugin/thread-guesses': 'what a press changes on a thread before the server answers, as data',
    '@notrecode/web-plugin/asked-operations': 'operations an island may ask for',
    '@notrecode/web-plugin/transient': 'a Schema annotation',
    '@notrecode/web-plugin/device-store': 'a value in localStorage',
    '@notrecode/web-plugin/strip-fold': 'which strips above the composer are open, as data',
    '@notrecode/web-plugin/link': 'what a press on a link does; it adds no look',
    '@notrecode/web-plugin/approval-views': 'which views answer an approval, as data',
    '@notrecode/web-plugin/panel-channel': 'one channel per panel',
    '@notrecode/web-plugin/draft-annotations': 'the draft annotations this page is saving or sending, as data',
    '@notrecode/web-plugin/thread-titles': 'reads thread titles',
    '@notrecode/web-plugin/thread-starts': 'where a new thread begins on the event log',
    '@notrecode/web-plugin/id-scope': 'element ids',
    '@notrecode/web-plugin/palette-command': "a command's id and input",
    '@notrecode/web-plugin/composer-requests': 'a request bus',
    '@notrecode/web-plugin/composer-answers': 'a channel',
    '@notrecode/web-plugin/compact-age': 'age wording',
    '@notrecode/web-plugin/visibility': 'whether the page is shown',
    '@notrecode/web-plugin/panel-drawn': 'whether a panel is on screen',
    '@notrecode/web-plugin/change-signals': 'when a view reads again',
    '@notrecode/web-plugin/page-signal-timing': 'when a view hears a change, as the page hands it over',
    '@notrecode/web-plugin/signal-timing': 'when a view hears a change',
    '@notrecode/web-plugin/followed-watch': 'which events of an operation make a view read again',
    '@notrecode/web-plugin/page-registry': "the page's registry of kinds and slot items",
    '@notrecode/web-plugin/thread-header-channels': 'channels to the header islands',
    '@notrecode/web-plugin/open-link': 'opens a link from code',
    '@notrecode/web-plugin/settings-form/labels': 'label wording',
    '@notrecode/web-plugin/settings-form/shape': "reads a setting's Schema",
    '@notrecode/web-plugin/settings-form/styles': 'the styles the form controls share',
    '@notrecode/web-plugin/page-route': 'address parsing',
    '@notrecode/web-plugin/page-theme': 'theme choices, as data',
    '@notrecode/web-plugin/page/gallery': 'the `?gallery` page itself, drawn in place of the app',
    '@notrecode/web-plugin/run-control': 'the run facts two cards share',
    '@notrecode/web-plugin/thread-launchers': 'which views the thread header offers',
    '@notrecode/web-plugin/format': 'text formatting',
    '@notrecode/web-plugin/page-url': 'URL state',
    '@notrecode/web-plugin/page-settings-url': 'URL state',
    '@notrecode/web-plugin/settings-filter': "the search and headings of Settings' sections, as data",
    '@notrecode/web-plugin/settings-groups': 'the sections of Settings, as data',
    '@notrecode/web-plugin/settings-panel-link': 'which view a settings section links to',
    '@notrecode/web-plugin/context-column': "the context column's place, as data",
    '@notrecode/web-plugin/page-settings': 'reads page settings',
    '@notrecode/web-plugin/followed-reads': 'a read kept until it changes',
    '@notrecode/web-plugin/fleet-link': 'the state of a link to a machine',
    '@notrecode/web-plugin/add-machine-draft': 'a draft, as data',
    '@notrecode/web-plugin/add-flow': "a seam; each plugin's own dialog draws",
    '@notrecode/web-plugin/thread-views': 'a seam; the plugins that own the two views draw them',
    '@notrecode/web-plugin/presence-reads': 'a seam for reads',
    '@notrecode/web-plugin/agent-reads': 'a seam for reads',
    '@notrecode/web-plugin/attachment-reads': 'a seam for reads',
    '@notrecode/web-plugin/testing': 'test harness',
    '@notrecode/web-plugin/testing-registry': 'test harness',
    '@notrecode/web-plugin/testing-popover-api': 'test harness',
    '@notrecode/web-plugin/theme': 'the theme, as data',
    '@notrecode/web-plugin/theme-part': "the theme's state and commands; Settings and the rail draw the choice",
    '@notrecode/web-plugin/tab-menu-view': "the shell's tab menu, drawn by the page around its own tabs; its rows are the Menu entry's",
    '@notrecode/web-plugin/rail-offers': 'remembers which rail tabs were offered',
    '@notrecode/web-plugin/panel-offers': 'which views a menu offers, as data',
    '@notrecode/web-plugin/theme-painter': 'paints theme variables on the document',
    '@notrecode/web-plugin/unless-not-exposed': 'an error handler',
    '@notrecode/web-plugin/ui-source': 'reads source attributes',
    '@notrecode/web-plugin/vite-ui-source': 'a dev server transform',
    '@notrecode/web-plugin/kit': 'this kit',
    '@notrecode/web-plugin/kit-entries': 'this kit',
    '@notrecode/docklayout': 'the layout plugin',
    '@notrecode/docklayout/builtin': 'the built-in declaration, as data',
    '@notrecode/docklayout/contracts': 'operations',
    '@notrecode/docklayout/plugin': 'the layout plugin',
    '@notrecode/docklayout/sources': 'panel sources',
    '@notrecode/docklayout/ui/body': 'the panel registry',
    '@notrecode/docklayout/actions': 'page commands',
    '@notrecode/docklayout/ui/model': "the dock's model",
    '@notrecode/docklayout/ui/update': "the dock's update",
    // Measured 2026-12-06 (`node apps/web/src/bundle-size.ts`): any lazy chunk loading the dock's view, statically or
    // through import(), makes Rolldown fold the thread view's chunk into the entry (71 kB → 111 kB gz). The page itself
    // is the dock's live example until that is solved (plans/31-deferred.md).
    '@notrecode/docklayout/ui/view': 'the page draws it around every panel',
  }),
)

const Manifest = Schema.fromJsonString(Schema.Struct({ name: Schema.String, exports: Schema.Record(Schema.String, Schema.Json) }))

const exportsOf = (manifest: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const parsed = yield* fs.readFileString(manifest).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Manifest)))

    return Object.keys(parsed.exports).map(key => (key === '.' ? parsed.name : `${parsed.name}/${key.slice(2)}`))
  })

const kitImport = /import\s+\{([^}]*)\}\s+from\s+'@effect\/ui-kit'/gu
const componentName = /^[A-Z][A-Za-z]*$/u
const notComponentName = /(?:Events|Parts|Element|Props|Item)$/u

/** The `@effect/ui-kit` components one source file imports. */
const kitComponentsIn = (text: string) =>
  [...text.matchAll(kitImport)]
    .flatMap(match => (match[1] ?? '').split(','))
    .map(part => part.trim())
    .filter(name => componentName.test(name) && !notComponentName.test(name))

/**
 * Every `@effect/ui-kit` component a view of this repository imports. It reads every source file, so the reads overlap:
 * one after another they passed the 10 s limit on a busy fleet host (cascade, 2026-12-23).
 */
const usedKitComponents = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(import.meta.dirname, '../../..')
  const sourceFiles = Effect.fn(function* (source: string) {
    if (!(yield* fs.exists(source))) return []
    const files = yield* fs.readDirectory(source, { recursive: true })

    return files.filter(file => file.endsWith('.ts') && !file.endsWith('.kit.ts')).map(file => path.join(source, file))
  })
  const areas = yield* Effect.forEach(['apps', 'packages', 'plugins'], area =>
    fs.readDirectory(path.join(root, area)).pipe(Effect.map(names => names.map(name => path.join(root, area, name, 'src')))),
  )
  const files = (yield* Effect.forEach(areas.flat(), sourceFiles, { concurrency: 16 })).flat()
  const used = yield* Effect.forEach(files, file => fs.readFileString(file).pipe(Effect.map(kitComponentsIn)), { concurrency: 32 })

  return [...new Set(used.flat())].sort()
})

describe('kit coverage', () => {
  // The first load imports every shared component with its examples, 10 s with an empty module cache on the Linux fleet
  // host. It is paid here, once, so the cases time the checks and not the imports.
  beforeAll(() => Effect.runPromise(KitCatalogs.load()), 120_000)

  it.effect('every shared component has a kit entry with at least one example', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '../../..')
      const loaded = yield* KitCatalogs.load()
      assert.deepStrictEqual(
        loaded.filter(source => source.failure !== undefined).map(source => `${source.source}: ${source.failure}`),
        [],
      )
      const entries = loaded.flatMap(source => source.entries)
      const covered = new Set(entries.filter(entry => entry.examples.length > 0).flatMap(entry => entry.covers))
      const shared = [
        ...(yield* usedKitComponents).map(name => `@effect/ui-kit#${name}`),
        ...(yield* exportsOf(path.join(root, 'packages/web-plugin/package.json'))),
        ...(yield* exportsOf(path.join(root, 'plugins/docklayout/package.json'))),
      ].filter(specifier => !notComponents.has(specifier))
      assert.deepStrictEqual(
        shared.filter(specifier => !covered.has(specifier)),
        [],
        'add a <component>.kit.ts entry covering each, or list it in notComponents with the reason it draws nothing',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('entry and example ids are unique and every example has code to copy', () =>
    Effect.gen(function* () {
      const entries = (yield* KitCatalogs.load()).flatMap(source => source.entries)
      const ids = entries.map(entry => entry.id)
      assert.deepStrictEqual(
        ids.filter((id, index) => ids.indexOf(id) !== index),
        [],
      )
      for (const entry of entries) {
        const examples = entry.examples.map(example => example.id)
        assert.deepStrictEqual(
          examples.filter((id, index) => examples.indexOf(id) !== index),
          [],
          entry.id,
        )
        for (const example of entry.examples) assert.notStrictEqual(example.code.trim(), '', `${entry.id}/${example.id}`)
      }
    }),
  )
})
