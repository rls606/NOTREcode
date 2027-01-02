---
work: plan
id: 9h7pr8jd
workstream: rcjhw814
short: Wording
audience: internal
---

# Every text in the glossary's words, with the right number of them

The owner asked (2027-01-01): "now that the glossary PR has been merged; we also want to start 1 opus 5.5 subagent to
plan & rewrite every text/messages we have everywhere to use that glossary properly and also to strive to get a very good
UX by using the right amount of words and not a surplus (or a lack of). im sure there are a lot of places where we could
reduce the number of words/phrases & have a better UX overall; just by having a better wording. lets go. btw dont run
many verifications for now so we can focus on building stuff without overloading the machine. we will run most of the
verifications steps afterwards. code changes first"

Follows [terminology.md](terminology.md): the words come from [GLOSSARY.md](../../GLOSSARY.md); this pass fixes how many
of them a string uses. Verification is deferred by the owner: every line below says "rewritten, not verified yet" until
the checks under ^83d8jwkg pass.

Resume here: bookmark `ux-writing/rebased` (the line duplicated onto main 0e57bfee, then rebased onto 02080c41; `ux-writing/rewrite` stays as
written); the next open line below, top to bottom.

## Writing rules

1. The glossary word and verb, always; no synonym. A concept with no row gets one in GLOSSARY.md in the same revision.
2. Lead with what the person needs: the result, then the one next step. Delete a sentence that repeats the title, the
   label or the control, or explains how it works inside.
3. Labels 1-3 words. Buttons: a verb, plus its object when the object is not obvious. Setting descriptions: one
   sentence; a second only for a consequence the person would regret missing. Empty state: what goes here, plus one
   action. Error: what happened, plus what to do.
4. Sentence case, active voice, present tense, plain words. No filler (please, simply, just, successfully, in order to,
   currently, note that), no apology, no exclamation mark.
5. Too short is a fault too: keep the words that prevent a wrong click, name what a destructive action deletes, and keep
   the recovery path of every error (AGENTS.md, Writing plugins 4). Never drop a unit, default, limit, security or cost
   warning, nor the "runs only when the person asked" and explicit opt-in clauses of operation descriptions.
6. Shortened visible text keeps a meaningful accessible name. Placeholders and interpolations stay intact. Synonyms stay
   in search `keywords`.
7. Text only: no behaviour, layout, identifier, operation id, setting key or stored format changes. A fix that needs
   more than words is one line under "Needs more than words".
8. Refined against real strings: "This setting…", "Whether to…", "Allows you to…" openings go; a description starts with
   what the thing does or shows ("Shows…", "Sends…"). "Click"/"tap" become the control's own verb. A parenthesis that
   restates the label goes.

## Areas, in the order a person reads them

- [x] a. Web shell, thread, composer, thread list, inbox, permission requests, questions: 18 strings; rewritten, not verified yet ^exc6hv7j
- [x] b. Empty, loading and error states, toasts, notifications, confirm dialogs: 33 strings; rewritten, not verified yet ^d5sg93sa
- [x] c. Settings: titles and descriptions: 26 of the longest descriptions (every default, limit, unit and warning kept); rewritten, not verified yet. The other ~930 setting strings were read in the dump and left as they are ^sf3gqaqy
- [x] d. Onboarding, accounts, plugins page: 5 strings (the rest already read well after the terminology sweep); rewritten, not verified yet ^w971msss
- [x] e. Every other plugin panel: 16 strings here, plus the panel empty states and confirms counted under b; rewritten, not verified yet ^tz8vkvkf
- [x] f. CLI help, output and errors; TUI: 17 strings (the longest `serve` help texts, CLI hints, TUI and assist flags); rewritten, not verified yet. Generated copies (`apps/cli/src/contributed-syntax.gen.ts`, `docs/start/quick-start.transcript.txt`, `apps/cli/artifacts/`) wait for regen ^d8abbvcd
- [x] g. Operation and field descriptions: 28 strings (21 write-consent clauses say "person" as the glossary does, the audit hint with them, doubled "Changes nothing. Read-only." and two lines of `questions.ask`); rewritten, not verified yet. The long descriptions were read and kept: each sentence carries a rule, and the `agents.send` one is quoted by a TUI screen snapshot. `apps/web/src/web/shell-actions.ts` keeps "user" (open PR file) ^zdde8rne
- [x] h. READMEs and docs/: glossary pass, 19 strings ("message box" → composer, "conversation" → thread or messages, "change set" → changes, "turn on" → enable, the write clause in the plugin guide and hello-plugin); rewritten, not verified yet. Release notes keep their words: they are history ^xktr33dq
- [x] h2. A prose trim of docs/guide and the plugin READMEs beyond glossary words: docs/guide already carries no filler; 14 strings in 11 plugin READMEs (turn on/off → enable/disable, an owner-round reference); rewritten, not verified yet. The leftovers README keeps "Turn off" because it quotes the clean-up button ^p3wq7k2n

## Second pass (supervisor, 2027-01-01: "the pass is too light for the ask")

Each line says strings judged / changed / kept. Changed strings are in the before/after table the i18n plan reuses
(`.tmp/ux-writing/2027-01-01/changes.md` in the main checkout).

- [x] Write-consent clause: one wording, "Runs only when the person asked." and its variants, across 168 descriptions; rewritten, not verified yet
- [x] a, b, d, e again: everything a person sees without asking. 928 panel strings over the long-text cut and 60 plugin descriptions judged / about 110 changed (60 plugin descriptions say what a person gets, empty states name one action, push, zen mode and public pages say enable and disable) / the rest kept; rewritten, not verified yet
- [x] c again: setting descriptions. 203 with three or more sentences or over 220 characters judged / 25 changed (two sentences at most, doubled defaults and plan references gone) / 178 kept: each extra sentence carries a default, a limit, a cost or a security consequence; rewritten, not verified yet
- [x] f again: CLI summaries and flag help. About 139 long ones judged / 1 changed (trust says settings) / the rest kept: already one line with its default; rewritten, not verified yet
- [x] g again: operation descriptions. 3,316 scanned for plan references and repeated clauses, the 18 longest read / 8 changed (plan 32, D69, D86, D122, owner decision D43 and 2, a doubled read-only) / the rest kept: agents read them as the tool's rules, and "Internal seam" / "Adapter seam" mark operations no person sees

- [x] Rebased onto main 0e57bfee (2027-01-01): the two conflicts resolved (agents threads empty state, reviews README
      Tests section), the texts main added since f2702aa7 read with the same rules / 9 changed (agent history says
      enable and disable, the Shared page says project, a pull request file says changes, a username for the invite,
      two loading and empty labels trimmed), generated CLI tables regenerated, 4 recordings and screens retaken
- [x] Rebased again onto main 02080c41 (2027-01-01, draft PR 239): the paired-servers sign-in link conflict resolved
      (main's `personOnly` step and undo, the person asked), main's new undo texts read with the same rules / 3 changed
      (composer, disable twice); regen left the generated files unchanged
- [x] Write-consent leftover: 139 old clauses found / 139 changed / 0 kept: 82 in `plugins/**/src` and
      `packages/**/src` (81 operation descriptions and 1 plugin-edit hint), 54 page-command descriptions in
      `apps/web/src/web/shell-actions.ts`, and 3 feature summaries in `features.json`, all to "Runs only when the person
      asked." and its variants; 2 tests updated, generated tables and docs regenerated. Skipped nothing in scope; the
      open-PR files (`packs/notre*`, `plugins/invites`, `plugins/members`, `plugins/web-auth`, `plugins/threads/src/ui/*`)
      were not touched. rewritten, not verified yet ^r5qk8v3m

## Left alone

- `packs/notret3`, `packs/notrecodex`, `packs/notreclaude` and their look and theme code: they copy t3code, Codex and
  Claude on purpose.
- `plugins/drop*` and the any-plugin-off work ([drop-finish.md](drop-finish.md), [any-plugin-off.md](any-plugin-off.md)).
- The config scope-to-layer rename (^k7zq3c9w) and the open decisions under ^37ds81b2: today's wording stays.
- [ ] After the open PRs merge (notret3/pack, notrecodex/pack, notreclaude/pack on `fork`; instance-invites-s1 landed as #208), the
      strings of these files, skipped because those branches change them: see the list below ^m0s4wm6d
- [x] The three files whose title for the composer was still "message box" (`plugins/tools-core/src/ui-metadata.ts`,
      `plugins/usage/src/ui-metadata.ts`, `plugins/web-preferences/src/regions-page.ts`) say "composer", done before the
      pull requests because one menu used both words (lead, 2027-01-02). Proof: the
      step "Move to composer" of `apps/web/test/thread-regions.system.test.ts` passes; the test still fails later, on the
      phone, for an older cause ^m2c6pz4r

Files skipped for the open PRs: `plugins/mcp/src/plugin.ts` ("the message box of the web app"), `apps/web/src/web/shell-actions.ts` (four "Run only when the user asked."), `plugins/sessions/README.md` ("its conversation arrives" → "its messages arrive"), and most of `apps/web/src/web/shell/`, `plugins/threads/src/ui/` rail and thread-list files

## Needs more than words

None found: every string read in areas a–h could be fixed by its words alone.

## Verify afterwards

- [ ] Deferred by the owner: `node --run test:remote -- preflight` on the tip (registrations and generated files
      change), the unit files that quote a changed string (`vitest related` over the stack), the system tests that
      quote one, `node --run regen` (generated CLI tables, `docs/reference/*`), `node --run proofs:generate`, the boot
      rows and feature map, `apps/cli/build.ts --no-binaries` for the CLI help, and one visual review (desktop and
      phone) of every changed screen. Known stale copies: the TUI snapshots `flow-plugins-info-80x24.txt` (health
      description) and `flow-mail-answer-form`, `contributed-help.gen.ts`, `contributed-syntax.gen.ts`,
      `exposed/builtin-operations.gen.ts`, `marketplace.gen.json`, `docs/start/quick-start.transcript.txt` and the
      recorded CLI artifacts ^83d8jwkg
