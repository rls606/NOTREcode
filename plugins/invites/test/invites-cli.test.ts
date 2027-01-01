import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { webAuthPlugin } from '@notrecode/web-auth'
import { Effect, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'
import { open } from './harness.ts'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Homes, projects, thread ids, invitation ids and login codes: placeholders, so the recording survives a rerun. */
const placeholders = (home: string, project: string, text: string) => [
  [home, '<home>'] as const,
  [project, '<project>'] as const,
  ...[...text.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu)].map(match => [match[0], '<thread>'] as const),
  ...[...text.matchAll(/inv_[a-z2-7]{16}/gu)].map(match => [match[0], '<invite>'] as const),
  ...[...text.matchAll(/#join=[A-Za-z0-9_-]{43}/gu)].map(match => [match[0], '#join=<code>'] as const),
  ...[...text.matchAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/gu)].map(match => [match[0], '<time>'] as const),
]

/**
 * The recorded invites session the catalog page and the feature proof cite (AGENTS.md golden rule 9). It walks the
 * commands a person runs once: name the URL a guest's browser reaches, start a thread, invite Bea as a member, list the
 * invitation, then revoke it.
 */
describe('invites in the CLI', () => {
  live(
    'notre invites creates, lists and revokes an invitation',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const session: Array<string> = []
        const step = (command: string, result: { readonly output: string }) => session.push(`$ ${command}`, result.output.trimEnd(), '')

        const configured = yield* run(['config', 'set', 'web-auth.publicUrl', 'https://mates.tail1234.ts.net:7340'])
        assert.isTrue(configured.success, configured.output)
        step('notre config set web-auth.publicUrl https://mates.tail1234.ts.net:7340', configured)

        // Invitations are multiplayer: off in the shipped default, on once a person turns them (and the membership
        // they belong to) on.
        const members = yield* run(['plugins', 'enable', 'members'])
        assert.isTrue(members.success, members.output)
        step('notre plugins enable members', members)
        const enabled = yield* run(['plugins', 'enable', 'invites'])
        assert.isTrue(enabled.success, enabled.output)
        step('notre plugins enable invites', enabled)

        const createdThread = yield* run(['threads', 'new', 'Pairing'])
        assert.isTrue(createdThread.success, createdThread.output)
        const thread = createdThread.stdout.split('\n')[0] ?? ''
        assert.match(thread, /^[0-9a-f-]{36}$/u, 'threads new prints the thread id')
        step('notre threads new Pairing', createdThread)

        const invited = yield* run(['invites', 'create', thread, '--role', 'member', '--target', 'person', '--name', 'Bea'])
        assert.isTrue(invited.success, invited.output)
        assert.include(invited.output, '#join=', 'the link carries a one-time code in its fragment')
        assert.include(invited.output, 'https://mates.tail1234.ts.net:7340/?thread=', 'the link uses the named public URL')
        const inviteId = /inv_[a-z2-7]{16}/u.exec(invited.stdout)?.[0]
        assert.isDefined(inviteId, 'the create output names the invitation')
        step('notre invites create <thread> --role member --target person --name Bea', invited)

        const listed = yield* run(['invites', 'list', thread])
        assert.isTrue(listed.success, listed.output)
        assert.include(listed.stdout, inviteId ?? '')
        assert.include(listed.stdout, 'member')
        assert.include(listed.stdout, 'pending', 'nobody joined yet')
        step('notre invites list <thread>', listed)

        const revoked = yield* run(['invites', 'revoke', inviteId ?? '', '--yes'])
        assert.isTrue(revoked.success, revoked.output)
        assert.include(revoked.output, 'revoked')
        step('notre invites revoke <invite> --yes', revoked)

        const audited = yield* run(['invites', 'audit', thread])
        assert.isTrue(audited.success, audited.output)
        assert.include(audited.stdout, 'created')
        assert.include(audited.stdout, 'revoked')
        step('notre invites audit <thread>', audited)

        // A missing invitation keeps a next step instead of a bare error (obvious-or-guided).
        const missing = yield* run(['invites', 'revoke', 'inv_aaaaaaaaaaaaaaaa', '--yes'])
        assert.isFalse(missing.success)
        assert.include(missing.failure?.message ?? '', 'no invitation')
        assert.include(missing.failure?.hint ?? '', 'invites list')

        const text = session.join('\n')
        yield* recordOutput({
          directory: 'plugins/invites/artifacts',
          name: 'invites-session',
          command:
            'notre invites … (one session: name the public URL, create a thread, invite Bea as a member, list the invitation, revoke it, read its audit trail)',
          text,
          replace: placeholders(dirs.home, dirs.project, text),
        })
      }),
    // Six in-process CLI boots of the full profile, each opening the scratch home's SQLite file: measured ~1.2 s per run.
    60_000,
  )

  live(
    'the owner lets a waiting browser in, and shows an in-person code, from the terminal',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const ok = (args: ReadonlyArray<string>) => Effect.tap(run(args), result => Effect.sync(() => assert.isTrue(result.success, result.output)))
        yield* ok(['config', 'set', 'web-auth.publicUrl', 'https://mates.tail1234.ts.net:7340'])
        yield* ok(['plugins', 'enable', 'members'])
        yield* ok(['plugins', 'enable', 'invites'])
        const thread = (yield* ok(['threads', 'new', 'Pairing'])).stdout.split('\n')[0] ?? ''
        const invite = (name: string) => ok(['invites', 'create', thread, '--role', 'member', '--target', 'person', '--name', name])

        // Bea's browser opens the link on the same installation: the sign-in route's own operation, on the same database.
        const link = /https:\/\/\S+#join=[A-Za-z0-9_-]{43}/u.exec((yield* invite('Bea')).stdout)?.[0] ?? ''
        const waiting = yield* Effect.gen(function* () {
          return yield* Effect.flip(open(yield* makeKernelWithBus([webAuthPlugin()]), link))
        }).pipe(Effect.scoped, Effect.provide(SqlitePlatform.node({ filename: path.join(dirs.home, 'data', 'notrecode.sqlite') })))
        if (waiting._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${waiting._tag}`)
        assert.include((yield* ok(['invites', 'approve', waiting.matchCode])).output, waiting.matchCode)
        assert.isFalse((yield* run(['invites', 'approve', waiting.matchCode])).success, 'one decision per browser')

        const inviteId = /inv_[a-z2-7]{16}/u.exec((yield* invite('Cy')).stdout)?.[0] ?? ''
        assert.match((yield* ok(['invites', 'code', inviteId])).output, /[0-9ABCDEFGHJKMNPQRSTVWXYZ]{3}[ -]?[0-9ABCDEFGHJKMNPQRSTVWXYZ]{3}/u)
      }),
    // Nine in-process CLI boots of the full profile, as above.
    60_000,
  )
})
