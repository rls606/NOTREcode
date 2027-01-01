import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Stream } from 'effect'
import { LoginLink } from '../src/web/link-fragment.ts'

/** A tab's address and history, as the page reads and rewrites them. */
const tab = (hash: string) => {
  const address = { hash, pathname: '/', search: '?thread=t1' }
  const replaced: Array<string> = []
  return {
    address,
    replaced,
    history: {
      replaceState: (_data: null, _unused: string, url: string) => {
        replaced.push(url)
        address.hash = ''
      },
    },
  }
}

describe('a login link in the fragment', () => {
  it('is taken once and leaves the address before anything awaits', () => {
    const page = tab('#login=abc')
    assert.strictEqual(LoginLink.take(page), 'abc')
    assert.deepStrictEqual(page.replaced, ['/?thread=t1'])
    assert.strictEqual(LoginLink.take(page), '', 'the code is gone after one read')
  })

  // plans/work/instance-invites.md IF9: an installation invitation reads `#join=`, and leaves the address just the same.
  it('takes an installation invitation from `#join=` the same way', () => {
    const page = tab('#join=def')
    assert.strictEqual(LoginLink.take(page), 'def')
    assert.deepStrictEqual(page.replaced, ['/?thread=t1'])
  })

  it('leaves any other fragment alone', () => {
    const page = tab('#pair=xyz')
    assert.strictEqual(LoginLink.take(page), '')
    assert.deepStrictEqual(page.replaced, [])
  })

  // QA 2026-12-11 row 8: a signed-out tab already at `/` opening `/#login=…` only changed the fragment, so the page never
  // loaded again and the code sat unused in the address.
  it.effect('opened in a tab already on the page, it arrives as a code through hashchange', () =>
    Effect.gen(function* () {
      const page = tab('')
      const target = new EventTarget()
      const codes = yield* LoginLink.opened({ target, page }).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild)
      yield* Effect.yieldNow
      page.address.hash = '#other'
      target.dispatchEvent(new Event('hashchange'))
      page.address.hash = '#login=fresh'
      target.dispatchEvent(new Event('hashchange'))
      assert.deepStrictEqual([...(yield* Fiber.join(codes))], ['fresh'])
      assert.deepStrictEqual(page.replaced, ['/?thread=t1'], 'the code left the address')
    }),
  )
})
