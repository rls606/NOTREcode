import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { contractRows } from '../src/contract-loaders.gen.ts'
import { runtimeContracts } from '../src/contracts.ts'
import { runCliIn, scratch } from './harness.ts'

const root = new URL('../../../', import.meta.url)

const Packages = Schema.fromJsonString(Schema.Struct({ packages: Schema.Array(Schema.String) }))
const Dependencies = Schema.fromJsonString(Schema.Struct({ dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }))

/**
 * Today's `notre ops list --json`, recorded before the contract table became generated: `notre ops` lists the operations this
 * installation provides, so the table that replaces `apps/cli/src/registry.ts` must list the same ids, plus the account
 * commands the help already offers and the table could not reach (the 77 contracts the CLI never listed stay out, an
 * owner question and not a regression). Sorted, so a row moving around the table is not a change.
 */
const recordedIds = `accounts.add
accounts.adopt
accounts.clearRefusal
accounts.declare
accounts.detect
accounts.disable
accounts.enable
accounts.list
accounts.login
accounts.modelSettings
accounts.modelSettings.update
accounts.move
accounts.provision.approve
accounts.provision.list
accounts.provision.plan
accounts.provision.receive
accounts.provision.revoke
accounts.provision.send
accounts.quota
accounts.recovery
accounts.refresh
accounts.remove
accounts.status
accounts.update
activity.list
agent.children
agent.context
agent.context.inject
agent.delegate
agent.events
agent.external.sessions.unposted
agent.external.sessions.wake
agent.interrupt
agent.mode
agent.plan.approve
agent.run
agent.steer
agent.threadRoute
agent.tools
agents.enable
agents.events
agents.get
agents.list
agents.ofThread
agents.remove
agents.save
agents.templates
agents.threads
annotations.add
annotations.list
annotations.remove
annotations.reveal
annotations.send
annotations.update
annotations.watch
approvals.getMode
approvals.setMode
assist.deliver
budgets.get
budgets.list
budgets.override
budgets.remove
budgets.resume
budgets.set
budgets.status
budgets.watch
capabilities.accept
capabilities.grant
capabilities.list
capabilities.revoke
checkpoints.create
checkpoints.diff
checkpoints.list
checkpoints.rewind
code.actions
code.applyAction
code.diagnostics
code.rename
code.renamePreview
code.symbols
comments.add
comments.list
comments.resolve
comments.watch
compute.fork
compute.get
compute.list
compute.microvm.image.build
compute.microvm.probe
compute.providers
compute.provision
compute.release
config.changes
config.diff
config.export
config.get
config.history
config.import
config.location
config.revert
config.schema
config.search
config.set
config.undo
config.unset
config.write
context.compact
decisions.recent
delegation.activity
delegation.callSubagents
delegation.childCounts
delegation.report
delegation.running
delegation.settled
delegation.threadBackgroundJobs
delegation.threadSubagents
delegation.turnChildren
devices.confirm
devices.list
devices.pair
devices.revoke
devices.self
devices.trust
drafts.append
drafts.claim
drafts.create
drafts.cursor
drafts.get
drafts.list
drafts.open
drafts.remove
drafts.snapshot
drafts.update
drafts.watch
drop.accept
drop.audit
drop.decline
drop.keys.get
drop.keys.register
drop.list
drop.open
drop.revoke
drop.send
drop.targets
drop.watch
envelopes.create
envelopes.get
envelopes.invoke
envelopes.list
envelopes.revoke
events.publish
events.recent
events.watch
federation.installation.info
fleet.candidates
fleet.drain
fleet.enroll
fleet.hostForget
fleet.hostSet
fleet.hosts
fleet.run
fleet.workers
fs.applyPatch
fs.browseRoots
fs.checkImages
fs.edit
fs.glob
fs.grep
fs.list
fs.mentions
fs.open
fs.read
fs.readImage
fs.readText
fs.reveal
fs.watch
fs.write
handoff.brief
handoff.list
hosting.export
hosting.import
identities.ensure
inbox.act
inbox.archive
inbox.counts
inbox.get
inbox.list
inbox.markAllRead
inbox.markRead
inbox.markSeen
inbox.markUnread
inbox.readCommitted
inbox.snooze
inbox.threadCounts
inbox.unarchive
inbox.watch
installation.dropLocalChanges
installation.fetchUpdates
installation.keepLocalChanges
installation.update
installation.updates
installation.version
installation.watch
instructions.list
instructions.resolve
integrations.cancel
integrations.dismiss
integrations.enqueue
integrations.list
integrations.move
integrations.retry
integrations.watch
kit.catalog
landing.drop
landing.enqueue
landing.entry
landing.fleetSetup
landing.history
landing.log
landing.queue
landing.reorder
landing.requeue
mcp.approvals.grant
mcp.approvals.list
mcp.approvals.revoke
mcp.servers.add
mcp.servers.config
mcp.servers.disable
mcp.servers.enable
mcp.servers.list
mcp.servers.login
mcp.servers.loginComplete
mcp.servers.logout
mcp.servers.refresh
mcp.servers.remove
memory.apply
memory.archive
memory.clean
memory.digest
memory.dismiss
memory.forget
memory.list
memory.note
memory.proposals
memory.propose
memory.search
memory.unarchive
messages.list
messages.send
messages.watch
models.invoke
models.list
models.list.render
notifications.categories
notifications.deliver
notifications.route
notifications.send
notifications.terminal
notify.act
notify.publish
notify.resolve
onboarding.explainRepo
onboarding.place
onboarding.skip
onboarding.status
operations.contracts
operations.explain
packs.export
packs.install
packs.list
packs.preview
packs.remove
packs.update
page.call
page.tools
pairing.accept
pairing.decide
pairing.methods
pairing.offer
pairing.requests
pairing.watch
plugins.allowNetwork
plugins.anatomy
plugins.applyRecommended
plugins.asset
plugins.catalog
plugins.catalog.addSource
plugins.catalog.checkSource
plugins.catalog.removeSource
plugins.catalog.sources
plugins.configure
plugins.conformance
plugins.create
plugins.disable
plugins.enable
plugins.impact
plugins.info
plugins.install
plugins.isolation
plugins.list
plugins.permissions
plugins.publish
plugins.recommended
plugins.remove
plugins.sync
plugins.update
plugins.whatsNew
plugins.whatsNewAck
portals.attach
portals.audit
portals.close
portals.connect
portals.extend
portals.link
portals.list
portals.open
portals.publish
portals.route
portals.ticket
portals.unpublish
presence.get
presets.apply
presets.install
presets.installPreview
presets.list
presets.preview
processes.count
processes.follow
processes.guardAcquire
processes.guardRelease
processes.input
processes.limits
processes.list
processes.logs
processes.probe
processes.resize
processes.restart
processes.scratchDeclare
processes.scratchList
processes.scratchPark
processes.scratchRestore
processes.shutdown
processes.start
processes.statusLines
processes.stop
processes.watch
projects.clone
projects.cloneProgress
prompts.list
prompts.remove
prompts.save
relay.pair
relay.serve
relay.status
resources.announce
resources.resolve
reviews.accept
reviews.changes
reviews.comment
reviews.decision
reviews.get
reviews.list
reviews.mode
reviews.open
reviews.reject
reviews.requestChanges
reviews.submit
reviews.waiting
revocations.accept
runs.approve
runs.cancel
runs.decideMany
runs.get
runs.kinds
runs.list
runs.pause
runs.recover
runs.reject
runs.resume
runs.retry
runs.signal
runs.start
runs.watch
runtime.info
secrets.backend.get
secrets.backend.names
secrets.backend.remove
secrets.backend.set
secrets.backends
secrets.list
secrets.remove
secrets.set
servers.add
servers.check
servers.suggest
sessions.enable
sessions.import
sessions.importRecent
sessions.index
sessions.search
sessions.settings.apply
sessions.settings.preview
sessions.show
sessions.sources
shell.environment
shell.guard
shell.kill
shell.output
shell.run
skills.add
skills.diff
skills.get
skills.history
skills.import
skills.importable
skills.list
skills.loaded
skills.remove
spaces.create
spaces.get
spaces.link
spaces.list
spaces.media.put
spaces.page.append
spaces.page.create
spaces.page.history
spaces.page.move
spaces.page.patch
spaces.page.read
spaces.page.remove
spaces.page.rename
spaces.page.restore
spaces.page.write
spaces.pin
spaces.pins
spaces.remove
spaces.scopeOf
spaces.search
spaces.unpin
spaces.watch
terminal.close
terminal.follow
terminal.input
terminal.list
terminal.open
terminal.resize
tests.plan
tests.run
thread.pullRequest.list
thread.pullRequest.open
threads.archive
threads.archiveHolds
threads.create
threads.diff
threads.export
threads.fork
threads.get
threads.handoff
threads.housekeeping
threads.import
threads.link
threads.list
threads.model
threads.purge
threads.purgeable
threads.rename
threads.replay
threads.search
threads.setProject
threads.tree
threads.unarchive
threads.watch
tools.call
tools.describe
tools.exposed
tools.ids
tools.list
tools.search
tools.surface
triggers.admit
triggers.check
triggers.create
triggers.disable
triggers.enable
triggers.fire
triggers.get
triggers.history
triggers.list
triggers.remove
triggers.run
triggers.source
triggers.sources
triggers.update
triggers.webhook
trust.grant
trust.revoke
trust.status
usage.archive
usage.dashboard
usage.import
usage.quotaRises
usage.record
usage.report
usage.requests
usage.restore
usage.thread
usage.threadRoutes
usage.threadTiming
vcs.abandon
vcs.bookmark.set
vcs.describe
vcs.diff
vcs.duplicate
vcs.edit
vcs.fetch
vcs.file
vcs.log
vcs.new
vcs.paths
vcs.push
vcs.rebase
vcs.revert
vcs.show
vcs.tag.set
vcs.undo
wake.me
watchtower.diff
watchtower.featuremap
watchtower.report
watchtower.runs
watchtower.scan
watchtower.sources
watchtower.watch
webmcp.offers
webmcp.page
webmcp.pairings
webmcp.tab
whiteboard.create
whiteboard.draw
whiteboard.export
whiteboard.list
whiteboard.read
whiteboard.remove
whiteboard.restore
whiteboard.update
workspace.readRoots
workspace.root
workspaces.autoLand
workspaces.base
workspaces.changes
workspaces.create
workspaces.diff
workspaces.forgeInspection
workspaces.get
workspaces.integrate
workspaces.landAll
workspaces.landReady
workspaces.landing
workspaces.list
workspaces.paths
workspaces.project
workspaces.recipe
workspaces.remove
workspaces.repairBase
workspaces.revision
workspaces.snapshot
workspaces.stack
workspaces.stackDrop
workspaces.stackLand
workspaces.startDefault
workspaces.startOptions
workspaces.startThread
workspaces.status`
  .trim()
  .split('\n')

const Listed = Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })))

describe('the ids `notre ops` lists', () => {
  it.live(
    '`notre ops list --json` lists exactly the recorded ids',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'list', '--json'] })
        assert.isTrue(listed.success, listed.output)
        const ids = Schema.decodeUnknownSync(Listed)(listed.stdout).map(operation => operation.id)
        assert.deepStrictEqual(ids.toSorted(), recordedIds)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    // One in-process registry run; measured alone at load 37: 1.1 s.
    15_000,
  )
})

/**
 * The twelve account contracts `plugins/ai-accounts/src/exposures.ts` marks as tools, so `notre --help --all` prints an
 * `accounts` verb for each and the tool surface offers it too. A command the help promises must be in the registry that
 * scripts and agents read: `notre ops describe accounts.adopt` is how a caller learns the schema of the verb it just saw.
 */
const accountToolIds = [
  'accounts.add',
  'accounts.adopt',
  'accounts.declare',
  'accounts.detect',
  'accounts.disable',
  'accounts.enable',
  'accounts.list',
  'accounts.login',
  'accounts.quota',
  'accounts.refresh',
  'accounts.remove',
  'accounts.status',
]

/** The account operations a model-routing seam owns: no `notre` verb, no tool, nothing for `notre ops` to offer. */
const accountInternalIds = ['accounts.markRefused', 'accounts.observeRateLimits', 'accounts.rank', 'accounts.select']

describe('the account commands the help promises', () => {
  it.live(
    '`notre ops describe accounts.adopt --json` answers the contract `notre accounts adopt` promises, and `ops list` carries the twelve',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const described = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'describe', 'accounts.adopt', '--json'] })
        assert.isTrue(described.success, described.output)
        const adoption = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({
              id: Schema.Literal('accounts.adopt'),
              kind: Schema.Literal('mutation'),
              input: Schema.Struct({
                $schema: Schema.String,
                type: Schema.Literal('object'),
                properties: Schema.Struct({ kinds: Schema.Unknown }),
              }),
              output: Schema.Struct({
                $schema: Schema.String,
                type: Schema.Literal('object'),
                properties: Schema.Struct({ adopted: Schema.Unknown, skipped: Schema.Unknown }),
              }),
            }),
          ),
        )(described.stdout)
        assert.strictEqual(adoption.id, 'accounts.adopt')

        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'list', '--json'] })
        assert.isTrue(listed.success, listed.output)
        const ids = Schema.decodeUnknownSync(Listed)(listed.stdout).map(operation => operation.id)
        for (const id of accountToolIds) assert.include(ids, id, `${id} is an exposed account tool: \`notre ops describe ${id}\` answers it`)
        for (const id of accountInternalIds) assert.notInclude(ids, id, `${id} is a model-routing seam, not a command: \`notre ops\` offers no verb for it`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    // Two in-process registry runs; measured alone at load 37: 1.1 s each.
    15_000,
  )
})

describe('the generated contract table', () => {
  it.effect('every listed id comes from a generated row or the runtime, and no hand-written registry remains', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const project = yield* path.fromFileUrl(root)
      // The point of `tooling/plugin-contracts`: `notre ops` reads a table generated from the distribution, not a list of
      // static plugin imports in the CLI.
      assert.isFalse(
        yield* fs.exists(path.join(project, 'apps/cli/src/registry.ts')),
        'apps/cli/src/registry.ts is back: the table is apps/cli/src/contract-loaders.gen.ts (tooling/plugin-contracts)',
      )
      const rows = yield* Effect.forEach(contractRows, row =>
        Effect.map(
          Effect.promise(() => row.operations()),
          operations => ({ package: row.package, ids: operations.map(operation => operation.id) }),
        ),
      )
      assert.deepStrictEqual([...rows.flatMap(row => row.ids), ...runtimeContracts.map(operation => operation.id)].sort(), recordedIds)

      // A row is an import: a package the build does not ship, or one the CLI does not declare, fails at run time.
      const shipped = new Set(Schema.decodeUnknownSync(Packages)(yield* fs.readFileString(path.join(project, 'packages/runtime/distribution.json'))).packages)
      const declared = new Set(
        Object.keys(Schema.decodeUnknownSync(Dependencies)(yield* fs.readFileString(path.join(project, 'apps/cli/package.json'))).dependencies ?? {}),
      )
      for (const row of rows) {
        assert.isTrue(shipped.has(row.package), `${row.package} is in the contract table and not in packages/runtime/distribution.json`)
        assert.isTrue(declared.has(row.package), `${row.package} is in the contract table and apps/cli/package.json does not declare it`)
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
