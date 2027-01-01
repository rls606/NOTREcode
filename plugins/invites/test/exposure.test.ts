import { assert, describe, it } from '@effect/vitest'
import { exposureOf, guestExposure } from '@notrecode/runtime-contracts/exposure-groups'
import { makeInvitesPlugin } from '../src/plugin.ts'

/** `server.expose` expanded as the server expands it, over every operation this plugin registers. */
const operations = makeInvitesPlugin().operations ?? []
const expand = (expose: ReadonlyArray<string>) => exposureOf({ expose, operations })

/**
 * The invites family's exposure, pinned as data (invite-collab §2.7): creating, listing and revoking an invitation is a
 * thread header action a full client reaches and a `@default` token never does; `invites.audit` names who acted and is
 * the read that starts at `@admin` (executor rule 11); a guest reaches none of them, it is what an invitation created.
 * Editing a list here is a permission change, not a feature.
 */
const manageFamily = [
  'invites.create',
  'invites.list',
  'invites.revoke',
  // One guest of a link for anyone leaves alone (multiplayer D86): a manage action like revoke.
  'invites.removeGuest',
  'invites.newLink',
  'invites.reset',
  // The sharer's side of a guest sign-in (multiplayer D66–D68): list who waits, let in or turn away, show a code.
  'invites.pending',
  'invites.approve',
  'invites.deny',
  'invites.code',
  // A named person's phone pairs through the relay from Share (multiplayer D133): the same manage action as a code.
  'invites.phoneLink',
  // A thread opened to requests from a relay phone (multiplayer M58, D142): the same manage action as a link.
  'invites.askLink',
] as const
const invitesIn = (operations: ReadonlyArray<string>) => operations.filter(operation => operation.startsWith('invites.'))

describe('invites exposure', () => {
  it('serves creating, listing and revoking to a full client, and never to a @default token', () => {
    assert.deepStrictEqual(invitesIn([...expand(['@ui'])]).sort(), [...manageFamily].sort())
    for (const operation of manageFamily) {
      assert.notInclude([...expand(['@default'])], operation, `${operation} manages access, so a @default token is refused`)
      assert.include(expand(['@default', '@ui']), operation, `a full client serves ${operation}`)
    }
  })

  it('keeps invites.audit on @admin: it names who acted, like every read of other people’s sessions', () => {
    assert.deepStrictEqual(invitesIn([...expand(['@admin'])]), ['invites.audit'])
    assert.notInclude(expand(['@default']), 'invites.audit')
    assert.notInclude(expand(['@default', '@ui']), 'invites.audit')
    assert.include(expand(['@default', '@admin']), 'invites.audit')
  })

  it('gives a guest no invitation operation at all: an invitation is what made it a guest', () => {
    for (const operation of [...manageFamily, 'invites.audit']) {
      assert.notInclude([...expand(['@guest'])], operation, `a guest must be refused ${operation}`)
      assert.notInclude(expand([guestExposure]), operation, `${operation} is outside the @guest ceiling`)
    }
    assert.deepStrictEqual(invitesIn([...expand(['@guest'])]), [])
  })
})
