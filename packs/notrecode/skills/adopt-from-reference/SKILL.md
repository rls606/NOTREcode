---
name: adopt-from-reference
description: Researches how other projects solve a need, compares them with NOTREcode, and records evidence-backed adopt / adapt / reject decisions before planning. Use before planning a new or substantially changed feature, or when asked to compare projects, port a capability, or borrow tooling, rules, or skills.
---

# Adopt from a reference

A reference shows how someone else solved a problem; it does not authorize a change. Research first, then plan only
what fits. An approved whole-plugin port from DSH follows [plans/22-dsh-ports.md](../../../plans/22-dsh-ports.md).

Research workflow adapted from [dshfiles’ plugin-research-plan](https://github.com/astahmer/dshfiles/blob/86f27c2a33fa64e4ecbfd283756e22bf8681b2d4/.agents/skills/plugin-research-plan/SKILL.md) (MIT).

## 1. Scope the borrow

Name the user outcome, scope, explicit skips, and whether the request permits implementation. Separate independent
feature tracks; do not research skipped items. If delegation helps, assign one bounded track per researcher and use
one evidence format. Keep research read-only: no edits to source, runtime state, profiles, or reference checkouts,
and no access to private session data or secrets without explicit authorization.

## 2. Research alternatives before writing a plan

1. Start with `watchtower.sources` ([catalog guide](../../../plugins/watchtower/README.md)) and
   [COMPARISON.md](../../../COMPARISON.md) to shortlist relevant alternatives. A detected feature is a lead, not proof
   of how it works; no detection does not prove absence.
2. Check relevant source under `~/.references/*` and `~/dev/dshfiles`, then look for web prior art beyond the shortlist.
   Prefer versioned source, upstream docs, release notes, and official listings. For each source category, say what
   was unavailable or irrelevant. Cite repository/revision plus file/line, or exact URL plus version or access date.
3. Describe how each alternative actually delivers the outcome, not just whether it has the feature. Compare data
   and behavior ownership, lifecycle, failure modes, supported platforms or versions, licensing, cost, auth, and
   privacy where they affect the decision. Mark unverified claims and missing evidence explicitly.
4. Check notrecode's current code, tests, installed contracts, and relevant plans. Separate an available package from an
   active capability; identify the operation or contribution that owns the behavior today, or name the missing seam.

## 3. Filter

An item passes only if all hold (the coherence filter of plans/15):

1. **No parallel concept**: it lands on an existing operation, plugin, rule set or tool; never a second way to do
   the same thing (one checker per rule, one ledger per fact).
2. **A seam, not a fork**: a contribution, a rule in our plugin, a config default; never vendored code edited in place.
3. **Free when unused**, and **on every channel** when it is a capability.
4. **Fits a principle or closes a gap**: cite the PRINCIPLES/AGENTS rule or the `plans/14-gap-audit.md` row.

Reject what is specific to the reference's runtime (DSH Host files, Cordis, React), what contradicts our conventions,
and what nobody needs yet. A rejection with a reason is as valuable as an adoption.

## 4. Log every item

| Item | Source (path, revision) | Verdict | Why | Where it lands | Proof |
| ---- | ----------------------- | ------- | --- | -------------- | ----- |

Record `adopt` (take as is), `adapt` (keep the intent, reshape it), or `reject` (does not fit), with a sourced reason
for each alternative. If an otherwise viable option is deferred, name what would reopen it. Keep one durable log:
[plans/15-inspiration.md](../../../plans/15-inspiration.md) for product ideas, `references/<topic>.md` beside the skill
for repository guidance. In a report-only request, include the log in the report instead of editing files.

Only then propose the plan: outcome, recommendation (reuse, extend, build, or defer), owner and seams, phased
steps, measurable acceptance checks, risks, and open decisions. Link the log rather than repeating it. Use `feature-plan` for a requested
plan file and `plan-and-delegate` for large implementation batches. A research or plan-only request does not authorize
implementation; if research was delegated, the lead rechecks decisive claims before assigning implementation.

## 5. Provenance and license

Check the reference's license (`LICENSE`, `package.json`). MIT/Apache: keep a header naming the source file and
revision. No license file: name the repo, path and author in a header and the README, and copy only when the author
is the user or permission is explicit. Never copy secrets, local paths or personal config.

## 6. Adapt to NOTREcode

Rename to NOTREcode terms, scope paths to `packages|plugins|apps/*/src`, Effect 4.1 APIs (no `effect/unstable/*`), no
`node:*`, Schema contracts, hints on errors, `<subject> <verb>` spans. Drop options the reference needed and we do not.

## 7. Prove it

Each adopted item gets a check that could fail: a test, a bad/good fixture pair, an audit rule firing. Lint rules are
measured before they are switched on: count findings on the current tree; 0 → `error`; a few → fix them or start at
`warn` and say how many; many → `warn` and file the cleanup. Run the repository checks and report new findings
separately from the baseline.

## 8. Report

```
Reference: <repo>@<rev> <area>   Items: <n> (adopt <a>, adapt <b>, reject <c>, defer <d>)
Landed: <files>   Proof: <command> → <result>
New findings: <rule> <count> (warn) …   Baseline: <what was already failing>
Unverified: <what>
```

## Worked example

[references/dshfiles-lint.md](references/dshfiles-lint.md): dshfiles' ast-grep rules, oxlint config and
`effect-migration` repo rules compared with NOTREcode's `.oxlintrc.json` and `tooling/antislop`, the full log, and the
measured counts that decided `error` vs `warn`. The [dshfiles skills review](references/dshfiles-skills.md) shows how
this workflow assessed overlapping skills without creating a second research skill.
