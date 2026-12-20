---
name: principles-audit
description: Audit one part of NOTREcode (a plugin, package, feature or the kernel) against PRINCIPLES.md (axioms, corollaries, decision test) and the AGENTS.md golden rules — run the mechanical `pnpm run audit <path>` checks, review the rest by hand, produce a findings table (rule → status → evidence path:line → fix), fix the cheap ones and file the rest in plans/14-gap-audit.md. Use when asked to audit, review or check a part against the principles, before landing a new plugin, or when a gap list needs evidence.
---

# Principles audit

Two halves: a **mechanical** pass the script decides, then a **judgment** pass over what syntax cannot see. Findings
are evidence (`path:line`), never impressions. Fix only what is cheap and safe; file everything else.

## 1. Scope

Name the part and its boundary: `packages/kernel`, `plugins/inbox`, "the approvals feature" (list its files). Read
its README, `src/contracts.ts` (or equivalent) and `test/` before judging. Read [PRINCIPLES.md](../../../PRINCIPLES.md)
and the golden rules in [AGENTS.md](../../../AGENTS.md) once per session.

## 2. Mechanical pass

```sh
pnpm run audit <path…>            # markdown table; exit 1 on an `error` finding
pnpm run audit <path…> --json     # for tooling
pnpm run audit <path…> --report   # list only, exit 0
pnpm run audit:self-test          # every rule still fires on a bad source and not on its fix
```

Rules, severities and what each enforces: [references/rules.md](references/rules.md). `warn` rules are heuristics:
confirm each hit by reading the line before you call it a finding; a justified hit gets a one-line reason in the
part's README (not a lint disable). `info` findings (`unexposed-operation`, `unbounded-concurrency`) are decisions to
make explicit, not defects.

Also run the part's own checks: `pnpm exec vitest run <path>`, `pnpm exec oxlint <path>`, `pnpm run typecheck`.

## 3. Judgment pass

Walk [references/checklist.md](references/checklist.md): the five axioms, the decision test and the golden rules,
each with the question to ask and where the evidence usually lives. Mark each row `ok`, `gap`, `n/a` (say why) or
`unknown` (say what would decide it). Typical judgment findings: a missing seam (observers cannot see X), a cache keyed
by caller data with no bound, an exposure that reaches one channel only, a doc that contradicts the code.

## 4. Findings table

One table, both passes merged, ordered error → warn → gap → info:

| #   | Rule                             | Status | Evidence                            | Fix                             | Cost |
| --- | -------------------------------- | ------ | ----------------------------------- | ------------------------------- | ---- |
| 1   | Performance 7 (bound everything) | gap    | `packages/kernel/src/kernel.ts:283` | cap the scoped plan cache (LRU) | M    |

`Cost`: S (minutes, local, no contract change), M (a change with tests), L (a plan decision or contract change).
A complete run: [references/kernel-audit-2026-11-24.md](references/kernel-audit-2026-11-24.md).

## 5. Fix the cheap ones

Fix `S` findings in this change: doc drift, a missing consent sentence, a `hint` on a plugin-local error, a README
section. Each fix gets a check that could fail (a test, the audit rule going quiet, `audit:self-test`). Never fix by
weakening a rule. Contract changes (error fields on the wire, operation inputs) are `M`/`L`: file them.

## 6. File the rest

Append rows to [plans/14-gap-audit.md](../../../plans/14-gap-audit.md) under **Principle gaps** (`P-<n>`, principle,
gap with evidence, status `missing`/`partial`). Do not duplicate an existing row: extend it with the new evidence.
Do not promote or weaken a plan status without the user.

## 7. Report

```
Audited: <part> (<n> files, <m> operations)   Mechanical: <e> error, <w> warn, <i> info
Judgment: <g> gaps, <k> ok, <u> unknown
Fixed: <list>   Filed: P-<n>…   Proof: <command> → <result>
Unverified: <what>
```

## Extend the script

A judgment finding that recurs across parts and is decidable from syntax becomes a rule in
`tooling/audit/rules.ts`, with a bad and a corrected case in `tooling/audit/self-test.ts`. Prefer an oxlint rule when
it should block every edit (see the `adopt-from-reference` skill's lint notes); `audit` is for repository-shape rules
lint cannot see (README, tests, exposure across packages).
