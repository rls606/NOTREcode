import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Schema } from 'effect'
import { type EditRequest, PluginOperationFailed } from './contracts.ts'

/**
 * Whether a change was asked for in words (plans/work/plugin-source.md, "What needs the person"): the request must be a
 * message a PERSON wrote in that thread. `threads.turns` has a turn only for a message a person opened (an agent's mail
 * opens none), and `messages.list` then carries what they wrote; both are read through the kernel, so nothing here
 * imports the threads plugin.
 */

const TurnsAnswer = Schema.Struct({
  turns: Schema.Array(Schema.Struct({ seq: Schema.Int })),
  missingBefore: Schema.optionalKey(Schema.Int),
})

const MessagesAnswer = Schema.Struct({ messages: Schema.Array(Schema.Struct({ seq: Schema.Int, parts: Schema.Array(Schema.Json) })) })

/** The part of a message a reader sees as the person's words: text written for the agent only (`audience`) is not theirs. */
const PersonText = Schema.Struct({ _tag: Schema.Literal('Text'), text: Schema.String, audience: Schema.optionalKey(Schema.Undefined) })

const decodeTurns = Schema.decodeUnknownEffect(TurnsAnswer)
const decodeMessages = Schema.decodeUnknownEffect(MessagesAnswer)
const decodePersonText = Schema.decodeUnknownOption(PersonText)

const unreadable = (request: EditRequest) =>
  new PluginOperationFailed({
    message: `the thread ${request.thread} could not be read, so what the person asked for is not known`,
    hint: 'Check the id with `notre threads list` and that the threads plugin is on, then apply again with the seq of their message (`threads.turns` lists the turns a person opened).',
  })

const notThere = (request: EditRequest) =>
  new PluginOperationFailed({
    message: `#${request.seq} of thread ${request.thread} is not a message a person wrote, so no one asked for this change`,
    hint: 'A change runs only when the person asked for it: take the seq of their message from `threads.turns` and apply again, or ask them in the thread first (questions.ask) and wait for their words.',
  })

/** The words of the person's message, `null` when it carried none (only a picture, say): the record keeps what they asked without inventing it. */
export const personRequest = Effect.fn('plugin edit request')(function* (request: EditRequest) {
  const kernel = yield* Kernel
  // The turns from that message on: a turn exists only for a message a person opened, and an agent's mail opens none.
  const turns = yield* kernel.invokeEncoded('threads.turns', { thread: request.thread, from: request.seq }).pipe(
    Effect.flatMap(decodeTurns),
    Effect.mapError(() => unreadable(request)),
  )
  const turn = turns.turns.find(each => each.seq === request.seq)
  if (turn === undefined)
    return yield* turns.missingBefore !== undefined && turns.missingBefore > request.seq
      ? new PluginOperationFailed({
          message: `the older messages of thread ${request.thread} are still being added, so #${request.seq} cannot be read yet`,
          hint: 'Apply again in a minute, once the outstanding messages are added.',
        })
      : notThere(request)
  const message = yield* kernel.invokeEncoded('messages.list', { thread: request.thread, cursor: request.seq - 1, limit: 1, view: 'page' }).pipe(
    Effect.flatMap(decodeMessages),
    Effect.mapError(() => unreadable(request)),
    Effect.map(page => page.messages.find(each => each.seq === request.seq)),
  )
  if (message === undefined) return yield* notThere(request)
  const words = message.parts
    .flatMap(part => Option.toArray(decodePersonText(part)))
    .map(part => part.text)
    .join('\n')
    .trim()

  return { thread: request.thread, seq: request.seq, words: words === '' ? null : words }
})
