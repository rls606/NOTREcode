// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { ThreadRegions } from '@notrecode/threads/web/thread-regions'
import type { Schema } from 'effect'
import { Effect, Layer } from 'effect'
import { ThreadPanelMessage, ThreadPanelModel, ThreadPanelPart } from '../src/ui/thread-panel-part.ts'

/**
 * An item in the composer's dock (the prefill card) drafts a setting for the thread the first message creates: the
 * dock's own row hands its items' events to the panel, as the composer's rows do, so the draft is not dropped.
 */

const panel = 'p-dock'

const HostMessage = UiSchema.TaggedEnum({ Panel: { message: ThreadPanelMessage } })

type ItemEvent = (item: string, event: Schema.Json) => typeof HostMessage.Type | undefined

const mountNewThread = (handlers: Map<string, ItemEvent | undefined>) =>
  Effect.gen(function* () {
    const scene = yield* SceneKernel.make({ scene: 'composer-dock-events', fixtures: [] })
    const kernel = Layer.succeed(KernelClient, KernelClient.of(scene.client))
    const host = Html.component({ name: 'composer-dock-events', model: ThreadPanelModel, message: HostMessage }).make({
      init: $ => $.set(ThreadPanelPart.init().model),
      update: ($, message) => $.set(ThreadPanelPart.update($.model, message.message).model),
      view: (h, model) =>
        ThreadPanelPart.view(h, model, {
          trail: () => null,
          launchers: () => null,
          popover: () => null,
          headerSlot: () => null,
          headerLead: () => null,
          context: () => null,
          contextColumn: 'column',
          contextWidth: 320,
          onboarding: () => null,
          landing: () => null,
          region: (name, _core, onItemEvent, folds) => {
            handlers.set(`${name}:${String(folds)}`, onItemEvent)
            return h.div.attr('data-ui-region', name)
          },
          panel,
          phone: false,
          title: model.threadView.title,
          label: null,
          shared: () => null,
          wrap: message => HostMessage.Panel({ message }),
        }),
    })
    const element = document.createElement('div')
    document.body.append(element)
    yield* Effect.addFinalizer(() => Effect.sync(() => element.remove()))
    yield* BrowserHost.mountEffect(host, {}, element, { head: false }).pipe(Effect.provide(Layer.provideMerge(ThreadPanelPart.layer, kernel)))
  })

describe('the composer dock’s items', () => {
  it.effect('a setting an item of the dock drafts reaches the new thread’s panel', () =>
    Effect.gen(function* () {
      const handlers = new Map<string, ItemEvent | undefined>()
      yield* mountNewThread(handlers)
      const dock = handlers.get(`${ThreadRegions.composerDock}:false`)
      assert.isDefined(dock, 'the dock row hands its items’ events to the panel')
      const message = dock?.('threads.prefill-card', { _tag: 'ThreadSettingDrafted', key: 'approvals.mode', value: 'auto-edit' })
      assert.isDefined(message, 'the drafted setting becomes a panel message')
    }).pipe(Effect.scoped),
  )
})
