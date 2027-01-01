import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { readPrefill } from '../src/prefill-link.ts'

describe('a prefill link', () => {
  it.effect('fills the draft with fill-only commands, the machine first, and never sends', () =>
    Effect.sync(() => {
      const prefill = readPrefill('?q=Fix+the+build&repo=~/src/app&branch=main&environment=studio&thread=t1')
      assert.deepStrictEqual(prefill?.fills, [
        { command: 'composer.host', input: { host: 'studio' } },
        { command: 'composer.folder', input: { project: '~/src/app' } },
        { command: 'composer.where', input: { mode: 'workspace', base: 'main' } },
        { command: 'composer.type', input: { text: 'Fix the build' } },
      ])
      assert.deepStrictEqual(prefill?.filled, ['Runs on studio', 'Folder ~/src/app', 'Workspace from main', 'Prompt'])
      assert.isFalse(prefill?.fills.some(fill => fill.command.startsWith('composer.send')))
    }),
  )

  it.effect('opens the clone dialog prefilled for a repository that is not a folder here', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(readPrefill('?repo=acme/tools')?.fills, [{ command: 'composer.clone', input: { source: 'acme/tools' } }])
    }),
  )

  it.effect('lists a model and a mode for the person to choose, and applies neither', () =>
    Effect.sync(() => {
      const prefill = readPrefill('?prompt=hi&model=opus&mode=auto-edit')
      assert.deepStrictEqual(prefill?.asked, { model: 'opus', mode: 'auto-edit' })
      assert.deepStrictEqual(
        prefill?.fills.map(fill => fill.command),
        ['composer.type'],
      )
    }),
  )

  it.effect('never offers a mode that removes permission checks', () =>
    Effect.sync(() => {
      for (const mode of ['full-access', 'full-auto', 'bypassPermissions'])
        assert.deepStrictEqual(readPrefill(`?q=hi&mode=${mode}`)?.asked, {})
    }),
  )

  it.effect('leaves out a value that does not decode and keeps the others', () =>
    Effect.sync(() => {
      const prefill = readPrefill(`?q=hello&branch=${encodeURIComponent('a b;rm')}&environment=`)
      assert.deepStrictEqual(prefill?.fills, [{ command: 'composer.type', input: { text: 'hello' } }])
      assert.deepStrictEqual(prefill?.strip, { q: null, branch: null, environment: null })
    }),
  )

  it.effect('is nothing on an address that carries no prefill parameter', () =>
    Effect.sync(() => {
      assert.isUndefined(readPrefill('?thread=t1&panel=p2'))
      assert.isUndefined(readPrefill(''))
    }),
  )
})
