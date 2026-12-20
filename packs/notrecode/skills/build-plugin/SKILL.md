---
name: build-plugin
description: Build a built-in notrecode plugin end to end in this monorepo — package and exports, contracts and the server side in Effect, an Effect UI island as a dock panel, registration in the distribution, features.json, scenes, tests, the lint/knip/composition guards, and proof on the real app. Use when adding a plugin under plugins/, or a panel, operation or island to one. Complements docs/guide/plugin-author.md (installable plugins) with what a built-in needs and what bites.
---

# Build a built-in plugin

Read first, do not repeat here:

1. [docs/guide/plugin-author.md](../../../docs/guide/plugin-author.md): manifest, contracts, `definePlugin`, exposure,
   panels and slots, the plugin UI API, config, grants, conformance.
2. [docs/guide/hello-plugin/](../../../docs/guide/hello-plugin/) and [docs/guide/hello-panel/](../../../docs/guide/hello-panel/):
   the smallest working operation and panel.
3. [CONTRIBUTING.md](../../../CONTRIBUTING.md#plugin-anatomy): the folder shape. Copy a recent built-in of the same kind
   (`plugins/host-monitor` is a good panel + operations + CLI one).

## 1. Package

1. `plugins/<id>/package.json`: `name` `@notrecode/<id>`, `notrecode.id`, `exports` for `.`, `./builtin`,
   `./contracts` and, with a panel, `./ui-metadata` and `./ui/<panel>`. List only deps a source imports: knip fails an
   unused one (`@effect/ui-kit`, `@notrecode/web-testing` were dead weight in branch-map).
2. `plugins/<id>/test/package.json` (`@notrecode/<id>-test`) holds the test-only deps.
3. No barrels, no `node:*`, no `as` casts. Pure modules with three or more exports trip `antislop/no-export-bag`: add a
   file-level `/* oxlint-disable antislop/no-export-bag -- <why this is one seam> */` as other plugins do.
4. Do not export what only the file uses: knip's cap for a new workspace is 0 exports, types and deps.

## 2. Server side

1. `src/contracts.ts`: `defineOperation` with Schema input/output and a `Schema.TaggedError` carrying `message` + `hint`.
   Leave `exposure` default unless it must stay UI-only (see 5.3).
2. `src/plugin.ts`: state in `setup`; `contribute(op).impl({ name, strength: 'default', run })`. Reach another plugin
   only through `Kernel.invoke` and its `contracts` export.
3. Optional sources: check `(yield* kernel.operations)` for a plugin that is off, and `CallerGrant` (`grant.has(id)`)
   for a caller who may not call it, before invoking; report each as unavailable, never as empty data. In the scratch app
   the browser grant only covers loaded plugins, so an off plugin looks like "no access" unless you check both.
4. Expose to CLI/agents with `whenLoaded(exposeTools({ name, entries: [{ _tag: 'Tool', operation, title, readOnly,
   cli: { path }, render }] }))`, typed `ToolExposure`. Without a Tool entry, `node --run regen` fails `cli-exposed`
   with `BuiltinOperationsMissing` for an enabled built-in.
5. `src/builtin.ts`: data only (`enabledByDefault`, config Schema, `manifest.capabilities.operations`, `load` importing
   `./plugin.ts`).

## 3. Front end (island panel)

1. `src/ui-metadata.ts`: a `PanelKind` with `source: { _tag: 'Island', module: '@notrecode/<id>/ui/<panel>' }`, `params`,
   `multiple`. `contributeUi` it from `plugin.ts`.
2. `src/ui/<panel>.ts`: `Html.component(...).make({ init, update, subscriptions, view })`, default export
   `{ component, events }`. Kernel reads are a `Command.Service` layer over `KernelClient`.
3. Only `KernelClient`, `IslandParams` and the page services are allowed island requirements: provide anything else
   (`FocusedThread.layer`) into the Command layer with `Layer.provide`, then `Component.provide([...])`.
4. Shareable state goes in `PanelUrl.make` (`@notrecode/web-plugin/url-state`); each instance keeps its own names.
5. Raw DOM (canvas, SVG, wheel, pointermove, ResizeObserver) lives in a `Mount.makeStream`; arg changes arrive on its
   `changes` stream, no remount. Key (`key('…')`) any element that conditionally wraps a mount, or the scene test
   reports "step removed a mount".
6. The web build narrows `@effect/ui` and `@effect/ui/html` to a few namespaces (`apps/web/src/vite-config.ts`):
   `import { HtmlKeyboard } from '@effect/ui/html'` passes typecheck and unit tests but fails the production build with
   `MISSING_EXPORT`. Import it by path: `import * as HtmlKeyboard from '@effect/ui/html/HtmlKeyboard'`, and add that
   path to `pageDependencies` (`optimizeDeps.include`) in the same file, or `apps/web/test/vite-optimize-deps.test.ts`
   fails.
7. Buttons: `buttonClasses.iconSm` hides text; use it only with a mask glyph. Text buttons are `ghostSm` /
   `secondarySm`. Colours are `var(--notre-color-*)` tokens; styles via `css` from `@notrecode/design/css`.
8. Live refresh: `changeSignals({ watch: [...] })` (`@notrecode/web-plugin/change-signals`) and `pageTurns.steps`.
   No jj/VCS change stream exists.
9. No native `title` attribute inside the shell (`apps/web/test/native-title-guard.test.ts`): use `data-tip`.
10. A `Component.provide` whose layers read the panel's params (`IslandParams`, `FocusedThread`) takes `{ local: true }`,
    or every panel of the kind shares the first one's params (`apps/web/test/island-local-provide.test.ts`).
11. Canvas perf: keep long strokes out of the transformed world group. A long (dashed or `vector-effect:
    non-scaling-stroke`) line there is re-rasterised whole on every pan frame: the branch-map mockup's 200k-unit dashed
    line made pan frames 250 ms, 17 ms once it moved to a screen-space layer clipped to the viewport. Draw such lines in
    screen space, and only touch world attributes when their look changes, not on every pan frame.
12. Control radius: chips and controls use the `sm`/`md` radius token (`var(--notre-radius-md)`), never a full round
    (`999px`, `50%`) unless the shape is a true circle or dot (`apps/web/test/control-radius.test.ts`).
13. Kit first: before writing a chip, row, picker, empty state, hover card or popover, look it up in the kit
    (`kit.catalog`, `packages/web-plugin/src/*.kit.ts`): a status-bar segment is `statusChip`, a panel's nothing-to-show
    is `PanelParts.empty`. A shape you are about to copy from another plugin goes into `@notrecode/web-plugin` with its
    `<component>.kit.ts` entry in the same change, then both sites import it (`plugins/ui-kit/test/kit-reuse.test.ts`).

## 4. Register

1. `packages/runtime/distribution.json`: the package and `profile.config.plugins.builtin.<id>`.
2. Add the id to the builtin order lists in `packages/runtime/test/builtins.test.ts`,
   `packages/runtime/test/runtime.test.ts`, `apps/cli/test/w1.test.ts`.
3. A panel: `apps/web/package.json` dependency. This grows composition guard G9: freeze with
   `node tooling/composition/guards.ts --write apps-deps`, and say so in the revision. `ui/scenes.ts` imports
   `@notrecode/ui-scenes/contracts`: add `"@notrecode/ui-scenes": "workspace:*"` to the plugin's `devDependencies`.
4. `pnpm install`, then `node --run regen` (islands, sdk, CLI snapshot, marketplace, docs reference, lockfile).
5. `node packages/ui-scenes/src/main.ts --print > packages/ui-scenes/index.json`, then `pnpm run fmt` (the print is unformatted).

## 5. Docs and features

1. `plugins/<id>/README.md`, `docs/catalog/<id>.md` (frontmatter `readme:`), a VISION.md line (`◐` + `missing:`).
2. A row in `.agents/skills/verify-notrecode/references/feature-map.md` for the operation namespace, in the revision
   that registers the operation (the gate reads every operation against it). Put it away from rows main is editing: a
   row next to a changed line can be lost when the line is rebased.
3. `features.json`: proofs quote test names verbatim; a web surface needs `{ kind: 'screenshot', desktop, phone }` or a
   `debt`; a `cli` surface needs a `{ kind: 'cli', recording: 'plugins/<id>/artifacts/<name>.txt' }` proof and
   `evidence.cli.recordings`. The check's hint says `apps/cli/artifacts/`, but a recording there fails composition guard
   G11 (`tooling/composition/test/evidence-home.test.ts`): keep every proof inside the plugin. An `evidence: {}` surface
   counts as uncovered and breaks the surfaces cap. Check one plugin with `node --run features:check -- --plugin <id>`.
4. `ui/scenes.ts`: `defineScenes` with empty/loading/error/populated/phone. Fixture outputs are `Schema.Json`; type a
   helper param as `typeof Schema.Json.Type`. Tests import the default export and decode the fixture with the snapshot
   Schema, so the fixture is not a second export knip flags.

## 6. Tests (real kernel, no mocks)

1. Operation: a fixture plugin contributes the other plugins' operations (`whenLoaded(contribute(op).impl(...))`);
   `Effect.provideService(CallerGrant, new Set([...]))` for the grant path; `TestClock.setTime` for windows.
   Fixture rows must match the current contract (an integration's `requestedBy` is `{ kind, id, installation }`).
2. Island: `HtmlScene.make(NoDeps, {})`, `.resolve(url.reading, …)`, `.resolve(Command, msg)`, `.mounted(Mount, value)`
   for every new mount. Matchers: `toHaveText(string | RegExp)`, `toHaveAttribute`, `toExist`, `toBeAbsent`,
   `toHaveCount`; there is no `toContainText` nor model access, so expose state as `data-*` attributes.
3. Pure geometry: assert invariants (no crossings, no label overlap, determinism), then mutate the code once to see the
   test fail.

## 7. Checks (scoped; one heavy check at a time)

1. `./node_modules/.bin/vitest run <file> --run` per test file.
2. `node tooling/typecheck/main.ts --include plugins/<id>`, then `node --run typecheck`.
3. `pnpm run lint` (oxlint `--deny-warnings`, knip caps, cycles). `pnpm run fmt`.
4. `node --run features:check`, `node verification/src/scratch/main.ts map --check`,
   `node tooling/composition/guards.ts`.
5. The web build tests for a new island: `apps/web/test/styles.test.ts`, `bundle-budget.test.ts`.
6. Never the full suite on a loaded host; `node --run test:select` picks the affected files.

## 8. Real app

1. `node verification/src/scratch/main.ts up --project <a jj repo> --evidence <dir>`; export the printed
   `NOTRECODE_VERIFY_DIR` (see the `verify-notrecode` skill).
2. Open a panel by URL: `shot --name <id> --at '/?view=<panel-kind>' --expect '<text only the loaded data shows>'`.
   Expecting the tab title shoots the "Loading…" frame.
3. `notre -- <cli path> --root <repo>`: the scratch `notre` runs on its own empty project, so pass the repository.
4. The kernel side does not hot-reload in scratch: `down` and `up` after a plugin.ts change. `down` stops only your
   instance.
5. Copy kept captures into `plugins/<id>/artifacts/` and cite them in `features.json`.
