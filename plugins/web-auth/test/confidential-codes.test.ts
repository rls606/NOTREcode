import { assert, describe, it } from '@effect/vitest'
import { webMemberCode, webMemberPassphrase } from '../src/contracts.ts'

// Security review of c0851749, item 7: the web sign-in side of members.code and members.passphrase returns the same code
// and passphrase, so an operation trigger watching it must not hand them on either.
describe('the web operations that make a way to join keep it out of observers', () => {
  it('web.memberCode and web.memberPassphrase are confidential', () => {
    assert.deepStrictEqual(
      [webMemberCode, webMemberPassphrase].map(operation => [operation.id, operation.confidential]),
      [
        ['web.memberCode', true],
        ['web.memberPassphrase', true],
      ],
    )
  })
})
