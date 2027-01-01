import { assert, describe, it } from '@effect/vitest'
import { membersCode, membersInvite, membersPassphrase } from '../src/contracts.ts'

// Security review of c0851749, item 7: an operation trigger hands the input and output of the call it watches to whoever
// armed it, an agent too, and that agent's thread keeps them. A code or a passphrase that lets a person join is for the
// owner who asked for it alone, so these operations are confidential: the trigger's event says only how the call ended
// (plugins/triggers/test/watch-enabled.test.ts proves what `confidential` withholds).
describe('the operations that show a way to join keep it out of observers', () => {
  it('members.code, members.passphrase and members.invite are confidential', () => {
    assert.deepStrictEqual(
      [membersCode, membersPassphrase, membersInvite].map(operation => [operation.id, operation.confidential]),
      [
        ['members.code', true],
        ['members.passphrase', true],
        ['members.invite', true],
      ],
    )
  })
})
