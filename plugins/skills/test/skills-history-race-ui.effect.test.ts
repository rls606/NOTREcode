// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { SkillDetail, SkillSummary } from '../src/contracts.ts'
import { Effect } from 'effect'
import { LoadDetail, LoadHistory, LoadSkills, SkillsMessage, SkillsNoDeps, skillsUrl, FocusDrawer } from '../src/ui/skills.ts'
import { noHistory } from './history-fixture.ts'

/**
 * Settings › Skills reads one skill's instructions at a time (`skills.get`), and that answer can land after the person
 * moved on: Back closed the skill, or another row's Show was pressed. The section keeps the skill it asked for apart
 * from the detail it draws (`skills-component.ts`), so a late answer or a late failure for a skill it no longer wants
 * changes nothing, and the row it waits on says it is reading rather than carrying the previous skill's instructions.
 *
 * The address bar's ownership is unchanged: `skill` still names the open skill, and a dropped answer never puts it back.
 */

/** The address bar moved, as Back and Forward move it: what the island's `popstate` subscription reads next. */
const at = (search: string) => globalThis.history.replaceState(null, '', search === '' ? '/' : `/${search}`)

const skill = (name: string): SkillSummary => ({
  name,
  description: `${name} tells you how to do it`,
  origin: 'installed',
  path: `/home/me/.notrecode/skills/${name}`,
  files: ['SKILL.md'],
  pack: null,
})

const detail = (name: string): SkillDetail => ({
  ...skill(name),
  instructions: `Write the ${name} notes first.`,
  contents: null,
})

const loaded = (skills: ReadonlyArray<SkillSummary>) => SkillsMessage.Loaded({ skills: [...skills] })

describe('Settings › Skills follows the skill the person asked for last', () => {
  it.effect('Back before the answer lands: its instructions and its failure never reach the section', () =>
    Effect.gen(function* () {
      at('')
      const s = yield* Story.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      s.resolve(LoadSkills, loaded([skill('alpha'), skill('beta')]))
        .send(SkillsMessage.ClickedShow({ name: 'alpha' }))
        // Show puts the open skill in the address bar.
        .expectHas(skillsUrl.save({ skill: 'alpha' }, 'push'))
        .resolve(skillsUrl.writing, undefined)
        .expectExact(LoadDetail.make({ name: 'alpha' }))
        // The read is in flight when Back moves the address bar: the section is told so before `skills.get` answered.
        .keepPending(LoadDetail)

      at('')
      s.send(SkillsMessage.OpenedByUrl({ query: '', name: '' }))
      assert.isNull(s.model.detail)

      // The answer for the skill Back closed arrives anyway: it is not the skill asked for now, so it is dropped.
      s.resolve(LoadDetail, SkillsMessage.LoadedDetail({ detail: detail('alpha') }))
      assert.isNull(s.model.detail, 'a closed skill’s late instructions stay out of the section')
      assert.deepStrictEqual(s.pending, [], 'the dropped answer did not put the skill back in the address bar')

      // Its failure is dropped too: the section shows no error about a skill it is not showing.
      s.send(SkillsMessage.FailedDetail({ name: 'alpha', message: 'SkillsStorageFailure: the skill folder could not be read' }))
      assert.strictEqual(s.model.error, '', 'a closed skill’s late failure is not the section’s error')
    }),
  )

  it.effect('a second Show wins: the first skill’s answer, arriving later, is not drawn', () =>
    Effect.gen(function* () {
      at('')
      const s = yield* Story.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      s.resolve(LoadSkills, loaded([skill('alpha'), skill('beta')]))
        .send(SkillsMessage.ClickedShow({ name: 'alpha' }))
        .resolve(skillsUrl.writing, undefined)
        .expectExact(LoadDetail.make({ name: 'alpha' }))
        .keepPending(LoadDetail)
        .send(SkillsMessage.ClickedShow({ name: 'beta' }))
        .resolve(skillsUrl.writing, undefined)
        .expectHas(LoadDetail.make({ name: 'beta' }))
      assert.strictEqual(s.model.requested, 'beta', 'the section waits on the skill asked for last')

      // A's answer lands first, while the section waits on B: nothing is drawn for A.
      s.resolve(LoadDetail.make({ name: 'alpha' }), SkillsMessage.LoadedDetail({ detail: detail('alpha') }))
      const early = s.model.detail
      assert.isNull(early, 'the earlier skill’s answer is not the one the section waits on')
      s.resolve(LoadDetail.make({ name: 'beta' }), SkillsMessage.LoadedDetail({ detail: detail('beta') }))
      s.resolve(LoadHistory, SkillsMessage.LoadedHistory({ history: noHistory('beta') }))
      assert.strictEqual(s.model.detail?.name, 'beta')
    }),
  )

  it.effect('scene: a second Show replaces the first skill’s instructions with its own reading row', () =>
    Effect.gen(function* () {
      at('')
      const s = yield* HtmlScene.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      s.resolve(LoadSkills, loaded([skill('alpha'), skill('beta')]))
        .click(Locator.attr('data-skill-open', 'alpha'))
        .resolve(skillsUrl.writing, undefined)
        .expectExact(LoadDetail.make({ name: 'alpha' }))
        .expectMount(FocusDrawer({}))
        .resolve(LoadDetail, SkillsMessage.LoadedDetail({ detail: detail('alpha') }))
        .resolve(LoadHistory, SkillsMessage.LoadedHistory({ history: noHistory('alpha') }))
        .expect(Locator.text('Write the alpha notes first.'))
        .toExist()
        // The next Show names the row it reads and drops the instructions it replaces: no stale instructions while it waits.
        .click(Locator.attr('data-skill-open', 'beta'))
        .resolve(skillsUrl.writing, undefined)
        .expectHas(LoadDetail.make({ name: 'beta' }))
        .expect(Locator.attr('data-skill-loading', 'beta'))
        .toExist()
        .expect(Locator.text('Write the alpha notes first.'))
        .toBeAbsent()
        .resolve(LoadDetail.make({ name: 'beta' }), SkillsMessage.LoadedDetail({ detail: detail('beta') }))
        .resolve(LoadHistory, SkillsMessage.LoadedHistory({ history: noHistory('beta') }))
        .expect(Locator.attr('data-skill-detail', 'beta'))
        .toExist()
        .expect(Locator.text('Write the beta notes first.'))
        .toExist()
        .expect(Locator.attr('data-skill-loading'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: an answer for the skill Back closed draws nothing, not even a reading row', () =>
    Effect.gen(function* () {
      at('')
      const s = yield* HtmlScene.make(SkillsNoDeps, {}).pipe(Effect.map(s => s.resolve(skillsUrl.reading, skillsUrl.defaults)))
      s.resolve(LoadSkills, loaded([skill('alpha')]))
        .click(Locator.attr('data-skill-open', 'alpha'))
        .resolve(skillsUrl.writing, undefined)
        .expectExact(LoadDetail.make({ name: 'alpha' }))
        .expectMount(FocusDrawer({}))
        .keepPending(LoadDetail)
      // Back: the address bar names no skill, and the section's popstate subscription is what tells it.
      at('')
      s.subscription('skillsUrl', SkillsMessage.OpenedByUrl({ query: '', name: '' }))
        .expect(Locator.attr('data-skill-loading'))
        .toBeAbsent()
        .expect(Locator.attr('data-skill-detail'))
        .toBeAbsent()
        // The answer arrives anyway: nothing is drawn, and no error names a skill the section left.
        .resolve(LoadDetail, SkillsMessage.LoadedDetail({ detail: detail('alpha') }))
        .expect(Locator.attr('data-skill-detail'))
        .toBeAbsent()
        .expect(Locator.text('Write the alpha notes first.'))
        .toBeAbsent()
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
    }),
  )
})
