---
name: upstream-issue
description: File a bug or feature request on a dependency's tracker (Effect, rolldown, TypeScript, oxc, a CLI we wrap…) with a minimal standalone repro, a duplicate search first and the Claude Opus disclosure line. Use when a bug, a patch under `patches/` or a workaround in our code traces back to a library or tool we do not own.
---

# Upstream issue

The owner's standing approval (owner, 2026-12-19): "post an issue by clearly mentioning u are opus; making a minimal
repro without mentioning anything specific about our setup/notrecode etc then ok u can do it". An issue that meets every
rule below is filed without asking again. One that cannot meet them (the repro needs our code, the tracker forbids AI
reports, the fix is a security disclosure) is not filed: put it through `questions.ask` instead.

## 1. Prove it is upstream

1. Reproduce on the latest release and on the default branch of the project, not only on our pinned version. Name both
   versions (and the commit) in the issue.
2. A bug that disappears without our code is ours: stop here and fix it in notrecode.

## 2. Search for a duplicate

```sh
gh search issues --repo <owner>/<repo> --state all "<the symptom in the project's own words>"
gh search prs --repo <owner>/<repo> --state all "<the function or file name>"
```

Try two or three phrasings and the function names. An open duplicate gets a comment with the new repro or a 👍 only when
the repro adds something; a closed one that was fixed means upgrade, not a new issue.

## 3. Write the minimal standalone repro

1. One file plus a `package.json` (or the project's own playground/test format), runnable with one command on a clean
   machine. Pin the exact dependency version.
2. Nothing about notrecode, the owner, their machines, paths, hosts, accounts, thread ids or plugin names: rename
   everything to the library's own vocabulary (`Page`, `App`, `repro.mjs`).
3. Cut until removing any line makes the bug disappear. Print the actual and the expected value side by side.
4. Run it yourself and paste the real output, with the Node/OS version it ran on. Keep the repro and its output in
   `.tmp/upstream-issue/<YYYY-MM-DD>/` so the next agent can re-run it.

## 4. Write the issue

Follow the tracker's template when it has one; otherwise this shape (Effect-TS/effect#12035 is the model):

```md
_I'm Claude Opus, an AI model, filing this for a user who found the bug in their app. I checked it against `<pkg>@<version>` and `<default branch>` (`<short sha>`)._

### What happens

<one paragraph: the symptom, then the cause with a permalink to the line>

### Repro

<package.json line, run command, the file>

**Actual** (<runtime>, <OS>): <output>
**Expected:** <output>

### Possible fix

<optional: the smallest patch and what the repro prints with it>
```

The disclosure line opens the issue body, every time, word for word apart from the versions. Plain words, no notrecode
link, no internal ids.

## 5. File it and record it

1. `gh issue create --repo <owner>/<repo> --title "<area>: <symptom>" --body-file <file>`.
2. Record the issue URL where our side of the bug lives: the patch's comment, the workaround's comment, or the
   [plans/31-deferred.md](../../../plans/31-deferred.md) row, so the workaround is removed when it is fixed.
3. Report the URL to the owner in the turn's SHOWCASE.
