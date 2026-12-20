// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlLocator, HtmlPlay, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story, TestHost } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import type { ImportableSkill, SkillDetail, SkillSummary } from '../src/contracts.ts'
import { Effect, Layer, Schema, Stream } from 'effect'
import {
  AskRemoveSkill,
  ImportSkill,
  LoadDetail,
  LoadDiff,
  LoadHistory,
  LoadImportable,
  LoadSkills,
  RemoveSkill,
  SkillsMessage,
  SkillsNoDeps,
  skillsUrl,
  FocusDrawer,
} from '../src/ui/skills.ts'
import Island, { Skills } from '../src/ui/skills.ts'
import { skillsBuiltin } from '../src/builtin.ts'
import * as skillsUi from '../src/ui-metadata.ts'
import { noHistory } from './history-fixture.ts'

/**
 * Skills (`plans/work/ui-parity.md` §4.5): `skills.list` with Show (`skills.get`), Remove behind a confirmation, and the other
 * harnesses' folders (`skills.importable` → `skills.import`). Fixed data here, the real folders in
 * `islands.system.test.ts`.
 */

const skill = (name: string, origin: SkillSummary['origin'], over: Partial<SkillSummary> = {}): SkillSummary => ({
  name,
  description: `${name} tells you how to do it`,
  origin,
  path: `/home/me/.notrecode/skills/${name}`,
  files: ['SKILL.md'],
  pack: null,
  ...over,
})

const detail = (name: string): SkillDetail => ({
  ...skill(name, 'installed'),
  instructions: 'Run the failing test first, then make it pass.',
  contents: null,
})

const other = (name: string, status: ImportableSkill['status'], reason: string | null = null): ImportableSkill => ({
  source: 'claude',
  name,
  description: `${name} from Claude Code`,
  path: `/home/me/.claude/skills/${name}`,
  files: ['SKILL.md'],
  status,
  reason,
})

const button = (name: string) => HtmlLocator.role('button', { name })
const inRow = (name: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-skill', name), locator)
const loaded = (skills: ReadonlyArray<SkillSummary>) => SkillsMessage.Loaded({ skills: [...skills] })

describe('Skills on Effect UI', () => {
  it.effect('scene: with no skill it says so and offers the import search that names nothing yet', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      s.resolve(LoadSkills, loaded([]))
        .expect(Locator.text('No skill installed or in the project.'))
        .toExist()
        .click(button('Find skills to import'))
        .expectExact(LoadImportable)
        .resolve(LoadImportable, SkillsMessage.LoadedImportable({ importable: [other('tdd', 'new')] }))
        .expect(Locator.text('tdd from Claude Code'))
        .toExist()
        .expect(Locator.attr('data-import-status', 'new'))
        .toExist()
    }),
  )

  it.effect('scene: a failed read shows why as an alert, and no empty state claims there is nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      s.resolve(LoadSkills, SkillsMessage.Failed({ message: 'SkillsStorageFailure: the skill folders could not be read — check their permissions' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('SkillsStorageFailure: the skill folders could not be read — check their permissions')
        .expect(Locator.text('No skill installed or in the project.'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a compact row names its source, opens a drawer with its instructions, and Remove asks there (owner r17-img13)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      const drawer = Locator.attr('data-skill-drawer', 'tdd')
      s.resolve(LoadSkills, loaded([skill('tdd', 'installed', { pack: 'import:claude' }), skill('repo-map', 'project')]))
        .expect(inRow('tdd', Locator.attr('data-origin', 'installed')))
        .toHaveText('import:claude')
        .expect(inRow('repo-map', Locator.attr('data-origin', 'project')))
        .toHaveText('project')
        // The list is one line per skill: no folder path, file count or action button inline.
        .expect(inRow('tdd', Locator.text('/home/me/.notrecode/skills/tdd')))
        .toBeAbsent()
        .expect(inRow('tdd', button('Remove')))
        .toBeAbsent()
        .click(Locator.attr('data-skill-open', 'tdd'))
        .resolve(skillsUrl.writing, undefined)
        .expectExact(LoadDetail.make({ name: 'tdd' }))
        .expectMount(FocusDrawer({}))
        .resolve(LoadDetail, SkillsMessage.LoadedDetail({ detail: detail('tdd') }))
        .resolve(LoadHistory, SkillsMessage.LoadedHistory({ history: noHistory('tdd') }))
        .expect(drawer)
        .toHaveAttribute('role', 'dialog')
        .expect(Locator.inside(drawer, Locator.text('/home/me/.notrecode/skills/tdd')))
        .toExist()
        .expect(Locator.inside(drawer, Locator.text('Run the failing test first, then make it pass.')))
        .toExist()
        .click(Locator.inside(drawer, button('Remove')))
        .expectExact(AskRemoveSkill.make({ name: 'tdd' }))
        .resolve(AskRemoveSkill, SkillsMessage.Confirmed({ name: 'tdd' }))
        .expectExact(RemoveSkill.make({ name: 'tdd' }))
        .resolve(RemoveSkill, SkillsMessage.Removed({ name: 'tdd', removed: true }))
        // The removed skill was open: its name leaves the address bar with it.
        .resolve(skillsUrl.writing, undefined)
        .expect(Locator.text('Removed tdd.'))
        .toExist()
        .expect(drawer)
        .toBeAbsent()
        .expectExact(LoadSkills)
        .resolve(LoadSkills, loaded([]))
    }),
  )

  it.effect("scene: the drawer lists the commits that changed the skill and opens one commit's diff, or says the history is unknown", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      const drawer = Locator.attr('data-skill-drawer', 'tdd')
      const commit = 'abcdef0123456789abcdef0123456789abcdef01'
      s.resolve(LoadSkills, loaded([skill('tdd', 'installed')]))
        .click(Locator.attr('data-skill-open', 'tdd'))
        .resolve(skillsUrl.writing, undefined)
        .expectMount(FocusDrawer({}))
        .resolve(LoadDetail, SkillsMessage.LoadedDetail({ detail: detail('tdd') }))
        .expect(Locator.inside(drawer, Locator.attr('data-skill-history-loading')))
        .toExist()
        .resolve(
          LoadHistory,
          SkillsMessage.LoadedHistory({
            history: {
              name: 'tdd',
              source: 'checkout',
              commits: [{ commit, title: 'feat(skills): tighten tdd', author: 'Alex', at: 1_766_188_800_000 }],
              reason: null,
            },
          }),
        )
        .expect(Locator.inside(drawer, Locator.text('feat(skills): tighten tdd')))
        .toExist()
        .click(Locator.attr('data-skill-commit', commit))
        .expectExact(LoadDiff.make({ name: 'tdd', commit }))
        .resolve(LoadDiff, SkillsMessage.LoadedDiff({ diff: { name: 'tdd', commit, patch: '+Run the failing test first.', truncated: false } }))
        .expect(Locator.attr('data-skill-diff', commit))
        .toHaveText('+Run the failing test first.')
    }),
  )

  it.effect('scene: a skill with no repository says its history is unknown and why, never an empty list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      s.resolve(LoadSkills, loaded([skill('tdd', 'installed')]))
        .click(Locator.attr('data-skill-open', 'tdd'))
        .resolve(skillsUrl.writing, undefined)
        .expectMount(FocusDrawer({}))
        .resolve(LoadDetail, SkillsMessage.LoadedDetail({ detail: detail('tdd') }))
        .resolve(LoadHistory, SkillsMessage.LoadedHistory({ history: noHistory('tdd') }))
        .expect(Locator.attr('data-skill-history-unknown'))
        .toExist()
        .expect(Locator.attr('data-skill-commits'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a project skill has no Remove in its drawer, and Close puts the drawer away', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      const drawer = Locator.attr('data-skill-drawer', 'repo-map')
      s.resolve(LoadSkills, loaded([skill('repo-map', 'project')]))
        .click(Locator.attr('data-skill-open', 'repo-map'))
        .resolve(skillsUrl.writing, undefined)
        .expectMount(FocusDrawer({}))
        .resolve(LoadDetail, SkillsMessage.LoadedDetail({ detail: { ...detail('repo-map'), origin: 'project' } }))
        .resolve(LoadHistory, SkillsMessage.LoadedHistory({ history: noHistory('repo-map') }))
        .expect(Locator.inside(drawer, button('Remove')))
        .toBeAbsent()
        .click(Locator.inside(drawer, button('Close')))
        .expectExact(skillsUrl.save({ skill: '' }))
        .resolve(skillsUrl.writing, undefined)
        .expect(drawer)
        .toBeAbsent()
    }),
  )

  it.effect('story: an importable row imports by copy, replacing a version only when the files differ', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      s.resolve(LoadSkills, loaded([]))
      s.send(SkillsMessage.ClickedFindImportable())
      s.resolve(
        LoadImportable,
        SkillsMessage.LoadedImportable({ importable: [other('s1', 'new'), other('s2', 'installed'), other('s3', 'differs', 'the SKILL.md differs')] }),
      )
      s.send(SkillsMessage.ClickedImport({ source: 'claude', name: 's1', replace: false })).expectExact(
        ImportSkill.make({ source: 'claude', name: 's1', replace: false }),
      )
      s.resolve(ImportSkill, SkillsMessage.Imported({ skills: [skill('s1', 'installed')] }))
      // The list and the importable rows are both read again: the imported skill is installed, so its row is `installed`.
      s.expectExact(LoadSkills, LoadImportable)
      s.resolve(LoadSkills, loaded([skill('s1', 'installed')]))
      s.resolve(LoadImportable, SkillsMessage.LoadedImportable({ importable: [other('s1', 'installed')] }))
      s.send(SkillsMessage.ClickedImport({ source: 'claude', name: 's3', replace: true })).expectExact(
        ImportSkill.make({ source: 'claude', name: 's3', replace: true }),
      )
      s.resolve(ImportSkill, SkillsMessage.Imported({ skills: [skill('s3', 'installed')] }))
      s.expectExact(LoadSkills, LoadImportable)
      s.resolve(LoadSkills, loaded([skill('s1', 'installed'), skill('s3', 'installed')]))
      s.resolve(LoadImportable, SkillsMessage.LoadedImportable({ importable: [other('s3', 'installed')] }))
      assert.deepStrictEqual(
        s.model.skills.map(row => row.name),
        ['s1', 's3'],
      )
    }),
  )

  it.effect('the import links a shared ~/.agents skill (Nix manages it) and copies any other harness', () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
      const otherSkill = (source: ImportableSkill['source'], name: string): ImportableSkill => ({
        source,
        name,
        description: `${name} from ${source}`,
        path: `/home/me/.${source}/skills/${name}`,
        files: ['SKILL.md'],
        status: 'new',
        reason: null,
      })
      const importable = [otherSkill('agents', 'antislop'), otherSkill('claude', 'tdd')]
      const client = KernelClient.of({
        participant: { id: 'local', kind: 'human' },
        invoke: (operation, input) => {
          calls.push({ operation: operation.id, input })
          const answer = operation.id === 'skills.list' ? [] : operation.id === 'skills.importable' ? importable : [skill('imported', 'installed')]
          return Schema.decodeUnknownEffect(operation.output)(answer).pipe(
            Effect.mapError(error => new Error(`${operation.id} answered a shape its contract does not read: ${error.message}`)),
            Effect.orDie,
          )
        },
        invokeById: () => Effect.die('no invokeById in this test'),
        stream: () => Stream.empty,
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      const component = SkillsNoDeps.pipe(
        Component.provide([
          LoadSkills.layer,
          LoadDetail.layer,
          LoadHistory.layer,
          LoadImportable.layer,
          ImportSkill.layer,
          RemoveSkill.layer,
          AskRemoveSkill.layer.pipe(Layer.provide(PageDialog.layer)),
          Layer.succeed(IslandParams, {}),
        ]),
      )
      const play = yield* HtmlPlay.make(component, {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, client))
      yield* play.expect(Locator.text('No skill installed or in the project.')).toExist()
      yield* play.click(button('Find skills to import'))
      yield* play.expect(Locator.inside(Locator.attr('data-import', 'agents:antislop'), button('Import'))).toExist()
      yield* play.click(Locator.inside(Locator.attr('data-import', 'agents:antislop'), button('Import')))
      yield* play.click(Locator.inside(Locator.attr('data-import', 'claude:tdd'), button('Import')))
      const imports = calls.filter(call => call.operation === 'skills.import')
      assert.deepStrictEqual(imports, [
        { operation: 'skills.import', input: { source: 'agents', names: ['antislop'], mode: 'link', replace: false } },
        { operation: 'skills.import', input: { source: 'claude', names: ['tdd'], mode: 'copy', replace: false } },
      ])
    }),
  )

  it.effect('story: cancelling the confirmation keeps the skill', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      s.resolve(LoadSkills, loaded([skill('tdd', 'installed')]))
      s.send(SkillsMessage.ClickedRemove({ name: 'tdd' }))
      s.resolve(AskRemoveSkill, SkillsMessage.Cancelled())
      assert.deepStrictEqual(s.pending, [], 'a no runs nothing')
      assert.deepStrictEqual(
        s.model.skills.map(row => row.name),
        ['tdd'],
      )
    }),
  )
})

describe('the Skills panel is the skills plugin’s own panel, and Settings keeps only its configuration', () => {
  it('is listed by the plugin as a rail panel drawn by its island, and contributes no Settings section of its own', () => {
    assert.deepInclude(skillsUi.skillsPanel, { _tag: 'PanelKind', plugin: 'skills', id: 'skills', rail: true, opensIn: 'main' })
    assert.deepStrictEqual(skillsUi.skillsPanel.source, { _tag: 'Island', module: '@notrecode/skills/ui/skills' })
    assert.deepStrictEqual(Object.keys(skillsUi).sort(), ['skillsMentionSource', 'skillsPanel'], 'the skills list is no Settings section any more')
    assert.strictEqual(Island.component, Skills)
  })

  it('exposes the skills options as the built-in config, so Settings › Skills lists that form', () => {
    assert.deepStrictEqual(Object.keys(skillsBuiltin.config.fields), ['projectRoots'])
  })

  it.effect('draws the shared panel page: the Skills header above its list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      s.resolve(LoadSkills, loaded([skill('tdd', 'installed')]))
        .expect(Locator.attr('data-panel-header', ''))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-panel-header', ''), Locator.text('Skills')))
        .toExist()
        .expect(Locator.attr('data-skill-list', ''))
        .toExist()
    }),
  )

  // Writing-plugins rule 7: the Settings dialog and a Settings tab are two instances; each keeps its own read.
  it.effect('two instances keep their own state: a failed read in one leaves the other’s answer alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      const second = yield* HtmlScene.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      first.resolve(LoadSkills, SkillsMessage.Failed({ message: 'boom' }))
      second.resolve(LoadSkills, SkillsMessage.Loaded({ skills: [] }))
      first.expect(HtmlLocator.role('alert')).toExist().expect(Locator.attr('data-skills-empty', '')).toBeAbsent()
      second.expect(Locator.attr('data-skills-empty', '')).toExist().expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )
})

describe('the Skills panel keeps its search and open skill in the URL', () => {
  it.effect('scene: a link opens the panel on its search and asks for the skill it names', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SkillsNoDeps, {})
      s.resolve(LoadSkills, loaded([skill('tdd', 'installed'), skill('repo-map', 'project')]))
        .resolve(skillsUrl.reading, { q: 'tdd', skill: 'tdd' })
        .expectExact(LoadDetail.make({ name: 'tdd' }))
        .expectMount(FocusDrawer({}))
        .resolve(LoadDetail, SkillsMessage.LoadedDetail({ detail: detail('tdd') }))
        .resolve(LoadHistory, SkillsMessage.LoadedHistory({ history: noHistory('tdd') }))
        .expect(Locator.attr('data-skill-drawer', 'tdd'))
        .toExist()
    }),
  )
})
