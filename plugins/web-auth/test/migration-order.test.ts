import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { human } from '@notrecode/kernel-test/invocation'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Option, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { migrationLedger, migrations } from '../src/store.ts'
import { webSignIn, webRedeem } from '../src/contracts.ts'
import { webAuthPlugin } from '../src/plugin.ts'
import { WebSessions } from '../src/resolver.ts'

/**
 * Upstream's `005-web-devices` reached this fork after its own `006` and `007` had run on a live home. The runner
 * applies every id it has not recorded, whatever its place in the list, so such a home must still gain `device_days`
 * on its next boot, and a paired device must work there as on a fresh home.
 */

const owner = human('owner')

const columnsOf = (table: string) =>
  Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.map(sql<{ readonly name: string }>`SELECT name FROM pragma_table_info(${table})`, rows => rows.map(row => row.name)),
  )

const codeOf = (link: string): string => link.replace(/^[^#]*#(?:login|join)=/u, '')

describe('web-auth migrations', () => {
  it.effect('a database already at 006 and 007 without 005-web-devices gains device_days on the next boot', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-auth.db')
      yield* TestClock.setTime(1_000_000)
      yield* Effect.gen(function* () {
        // The live home's ledger: every migration of this fork, upstream's device one missing.
        const live = migrations.filter(migration => migration.id !== '005-web-devices')
        assert.includeMembers(
          live.map(migration => migration.id),
          ['005-web-guest-joins', '006-web-guest-removal', '007-web-access-request-role'],
        )
        yield* migrate({ plugin: migrationLedger, migrations: live })
        assert.notInclude(yield* columnsOf('web_sessions'), 'device_days')

        const kernel = yield* makeKernel([webAuthPlugin({})])
        assert.includeMembers(yield* columnsOf('web_logins'), ['device_days', 'approval', 'sharer', 'thread'])
        assert.includeMembers(yield* columnsOf('web_sessions'), ['device_days', 'browser_hash', 'removed_at'])
        assert.includeMembers(yield* columnsOf('web_access_requests'), ['role', 'thread', 'ceiling'])

        // The added column carries a paired device: its session outlives the browser idle window.
        const minted = yield* kernel.invoke(webSignIn, { origin: 'https://mac.tail0000.ts.net', device: true }).pipe(withInvocation(owner))
        const paired = yield* kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.7', userAgent: 'phone-browser' })
        const credentials = yield* WebSessions.fromSql({ sql: yield* SqlClient.SqlClient })
        yield* TestClock.adjust('20 hours')
        assert.isTrue(Option.isSome(yield* credentials(paired.token)))
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  /** One boot of the plugin on a database whose ledger already holds `ran`: every other id applies, and the host binds. */
  const bootAfter = (ran: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-auth.db')
      yield* TestClock.setTime(1_000_000)
      yield* Effect.gen(function* () {
        const known = migrations.map(migration => migration.id)
        assert.includeMembers(known, [...ran], 'every id the earlier home ran is still in the list, unrenamed')
        yield* migrate({ plugin: migrationLedger, migrations: migrations.filter(migration => ran.includes(migration.id)) })
        const missing = known.filter(id => !ran.includes(id))
        assert.isNotEmpty(missing)

        const kernel = yield* makeKernel([webAuthPlugin({})])
        assert.includeMembers(yield* columnsOf('web_logins'), ['host', 'device_days', 'paired_by', 'approval', 'sharer', 'thread'])
        assert.includeMembers(yield* columnsOf('web_sessions'), ['host', 'device_days', 'paired_by', 'browser_hash', 'removed_at'])
        assert.includeMembers(yield* columnsOf('web_guest_joins'), ['host'])
        const sql = yield* SqlClient.SqlClient
        const ledger = yield* sql<{ readonly id: string }>`SELECT id FROM _migrations WHERE plugin = ${migrationLedger}`
        assert.sameMembers(
          ledger.map(row => row.id),
          known,
          'each migration recorded once, whatever order the two sides ran them in',
        )

        const minted = yield* kernel.invoke(webSignIn, { origin: 'https://mac.tail0000.ts.net' }).pipe(withInvocation(owner))
        const refused = yield* Effect.exit(kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.7', host: 'rebound.example' }))
        assert.strictEqual(refused._tag, 'Failure', 'a code is no code on another host')
        const signedIn = yield* kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.7', host: 'mac.tail0000.ts.net' })
        const credentials = yield* WebSessions.fromSql({ sql })
        assert.isTrue(Option.isSome(yield* credentials(signedIn.token, { host: 'mac.tail0000.ts.net' })))
        assert.isTrue(Option.isNone(yield* credentials(signedIn.token, { host: 'rebound.example' })))
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

  it.effect('a fork home at 008-web-guest-index-pr82 gains upstream 007-web-host (and 009) on the next boot', () =>
    bootAfter([
      '001-web-logins',
      '002-web-sessions',
      '003-web-guests',
      '004-web-access-requests',
      '005-web-guest-joins',
      '006-web-guest-removal',
      '007-web-access-request-role',
      '005-web-devices',
      '006-web-paired-by',
      '008-web-guest-index-pr82',
    ]),
  )

  it.effect('an upstream home at 007-web-host gains the fork’s 005 to 009 on the next boot', () =>
    bootAfter(['001-web-logins', '002-web-sessions', '003-web-guests', '004-web-access-requests', '005-web-devices', '006-web-paired-by', '007-web-host']),
  )
})
