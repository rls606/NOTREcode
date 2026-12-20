---
name: traces-first
description: Read the stored operation traces before editing code when something is slow, failing or hanging — `notre traces list`, `notre traces get` and `runs.inspect` name the span that owns the time or the error, and the span name leads to the operation or work unit that produces it. Use when a turn, tool call, operation, plugin call or web request is slow or fails without an obvious cause.
---

# Traces first

Adapted from [dshfiles' traces-first](https://github.com/astahmer/dshfiles/blob/02dc38242e2e9bc9905650b2d2788e1b12951d13/.agents/skills/traces-first/SKILL.md) (MIT).

With the tracing plugin loaded, every operation call records one `op <id>` span and its work units add named spans
(`agent thread settings`, `model call`, `run activity`, `LanguageModel.streamText`, or the `<subject> <verb>` span of
[AGENTS.md](../../../AGENTS.md) "Writing plugins"). The store answers `traces.list`, `traces.get` and `runs.inspect`;
a span name is a string in the code that owns it. Read the trace before guessing from source.

## 0. Is tracing on?

Tracing ships off (`plugins.builtin.tracing.enabled`). An empty list means nothing was recorded, not that nothing was
slow. The settings and retention are in [the tracing doc](../../../docs/catalog/tracing.md); do not enable tracing or
restart the app behind the user's back. To reproduce a slow path, use the scripted scratch instance of
[verify-notrecode](../verify-notrecode/SKILL.md) instead of the live home.

## 1. Find the trace

```sh
notre traces list --run-id <run>                 # one run's traces, newest first
notre ops run traces.list '{"thread":"<thread>","errors":true,"limit":20}'
```

`traces.list` filters: `runId`, `thread`, `operation` (exact operation id, e.g. `models.invoke`), `correlationId`,
`errors` (any failed span), `since` (epoch ms, inclusive) and `limit` (1–1000). The table is
`STARTED MS SPANS ERR ROOT RUN TRACE`; `ROOT` is the root span's name (`op agent.run`), or the earliest span when the
root was not stored.

`notre runs inspect <run>` is the one-shot join: the run journal timeline, every trace that touched the run as span
trees, the guard verdicts recorded under those traces' correlation ids, and the run thread's usage. Start there when
the slow or failed unit is a run. Recorded output: [runs-inspect.txt](../../../plugins/observability/artifacts/runs-inspect.txt).

## 2. Read the span tree

`notre traces get <trace>` prints the tree depth-first with offset and duration per span and `✗` on a failed one; the
recorded shape is in [traces-get.txt](../../../plugins/observability/artifacts/traces-get.txt). Read it top-down:

1. The **deepest long span** owns the time. `op runs.body` → `run activity` → `op models.invoke` → `model call` →
   `LanguageModel.streamText` means the provider call, not the run driver; fix the layer the span names.
2. A long parent with short children spends time **between** spans: a queue, a lock, an approval wait, or untraced work
   in the parent. `runs.inspect`'s timeline and `decisions` name a wait or a denial; a gap with neither is a missing
   span, not proof of speed.
3. A `✗` span carries identities and counts only — the tracer never records payloads. Take its operation id and
   correlation id to the code, and check `notre health list` for a background failure from the same source; the span's
   `attributes` say which input class it was.
4. Filters are exact: `operation` matches an operation id, not a substring of the span name. `spans` counts stored
   spans, so a trace cut by retention is partial.
5. The store's reads are not traced, so refreshing the list never pushes the trace you are looking at out of the
   retention window.

## 3. Open the code the span names

1. `op <id>` → `defineOperation({ id: '<id>'` in the owning plugin.
2. A named work span → its `Effect.withSpan('<name>')` (or `Effect.fn` name) in the plugin that owns the work.
3. `run drive`, `run activity`, `review open`, `agent thread settings` are work units of `plugins/runs`,
   `plugins/reviews` and `plugins/agent-loop`.

Search the exact string; a span name is a literal in the plugin that owns it.

## When the trace is not enough

1. No span covers the slow part: that work is missing a span. Add one at the work-unit boundary the next time that
   code changes (identities and counts only, per [AGENTS.md](../../../AGENTS.md) "Writing plugins"), with a test that
   would fail without it — never add a span to every call "just in case".
2. Browser time (render, long tasks, a slow chunk) has no spans: prove it with [verify-notrecode](../verify-notrecode/SKILL.md)
   and the shared `performance-optimization` measurement loop.
3. Tokens and cost over days: `notre usage report`, not traces; the trace store is retention-bounded.
4. A refusal with no failure: `notre ops run decisions.recent` lists guard verdicts. A `✗` with no refusal is a real
   exception.
5. A store error carries its recovery in `hint` (make `NOTRECODE_HOME` writable, or turn the store off).

## Report

Name the trace id, the owning span and its duration, the code path it points at, what was changed or deliberately
left open, and what was not verified. A trace that rules layers out is a valid answer: say which layers it cleared.
