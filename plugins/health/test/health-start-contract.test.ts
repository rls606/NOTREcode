import { assert, describe, it } from '@effect/vitest'
import { healthStartThread } from '@notrecode/runtime-contracts/health'

describe('health.startThread declaration', () => {
  it('asks before an agent starts a Health thread with an unsent draft', () => {
    assert.strictEqual(healthStartThread.asksAs, 'starts a thread with an unsent draft about a Health finding')
    assert.isUndefined(healthStartThread.personOnly)
    assert.isUndefined(healthStartThread.changesFiles)
  })

  it('says in its description that it runs only when the person asked', () => {
    assert.include(healthStartThread.description, 'Runs only when the person asked.')
  })
})
