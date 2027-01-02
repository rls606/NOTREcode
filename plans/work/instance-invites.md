---
work: plan
id: fr3nd7vx
workstream: rcjhw814
short: Invites
audience: internal
---

# Invite a friend onto the whole installation

Owner, 2026-12-30 (asks `rjp0k459`, `gcrhdd5q`, `dm7j5sz5`, `xzwwjhnz`): "we should make it super easy to invite a friend
on our instance (not a specific thread); without being limited by a 10min link. when giving links (how do we even give
access links btw?) we should be able to set a number of usage / time expiry and/or require a OTP. we should also let the
friend come in by giving them some kind of password (think wifi password) or QR code. lets plan this with the council
first". Status tags as in [plans/README.md](../README.md).

**Resume here** — S1 landed (pull request 208, main f2702aa76277). The rest is built on bookmark `instance-invites-rest`
as one stack for one pull request (owner, 2027-01-01: "finish it all in 1 PR", "dont run verifications for now"):
`#join=` links for members and thread guests, the owner notification, `trustedProxies` with ranges, the passphrase and
the one-time code, the strict machine wall, account lending, the security review's seven fixes (line ^rv7fx2qs), the
Settings › Members screens, Share's This thread / Whole installation and New link. Verified locally on 2027-01-01
(line ^vf3stk8p): the changed unit files, the typecheck of the affected packages, `lint:changed`, `lint:boundaries`,
`regen --check`, `features:check`, and the three system files run one at a time. Pictures at 1280 and 390 px, light and
dark, are in `.tmp/instance-invites/2027-01-01/pictures`; logs are in the same dated folder. `test:remote` was not run:
no fleet worker here. The visual council (Members invite section, join page, printed card, next to Mattermost, Zoom,
Kahoot and qifi.org) scored medians 7, 7.5, 6 (median 7) in round 1 and 7, 6.5, 7 (median 7) in round 2 after its
fixes; rounds in `.tmp/instance-invites/2027-01-01/council-r1` and `council-r2`. What round 2 still names: one result
block for a made invitation with its three ways to share, the installation's name on the join page, a lighter disabled
Join, a format hint, a larger QR code on the card. On 2027-01-02, after the owner's review 41f90280 (passphrase format,
a calmer one-time code panel), the stack was rebased on main 0bcb98a0 and round 3 scored 7 (7, 7.5, 7), round 4 after
its fixes 7.5 (Opus 7.5, Flash 6.5, Flash 8); rounds and pictures in `.tmp/instance-invites/2027-01-02/` (`council-r3`,
`council-r4`, `after-r4`). What round 4 still names is line ^cr5vq8nb; the owner answered the review of these screens (81c92e75) "Good". Later
on 2027-01-02 the stack was rebased on main e8cab8f4 (tip 6f674145): main's person gate replaced the hand-written person
checks, so the four code and passphrase operations carry `personOnly`. Preflight there: red only on main's 11 asks.md
errors; check: red only on tests that pass alone or fail on this host's old node and pnpm (logs in
`.tmp/instance-invites/2027-01-02/rebase-e8cab8f4/`). Then the round-4 polish (line ^cr5vq8nb) was built; council
round 5 scored 7.5 and its join-page points were fixed after it. Next: the open lines below (^rc7dtm2k,
^wn4sbx9h, ^tr6cdk7y), and Q3's looser wall if the owner wants it (question 82e28774).

## How access is given today

| Way in | Who the browser becomes | Reach | Limits |
| --- | --- | --- | --- |
| `web.signIn` link (`#login=`), Pair a phone, Ask to edit | **the owner** (the participant who minted it) | everything | 10 min, single use (`loginTtlSeconds` 30–3600) |
| `invites` (Share › Invite) | `guest:<invite>:<n>` | one thread | 1–10 uses, 5 min – 7 days, match-word approval, 6-char `/join` code (15 min) |
| `members.invite` | the caller of `members.accept` | an organization | single use, 7 days, no browser flow |
| `share-links` | nobody (public page) | one snapshot | passphrase, expiry |

So no way in today makes a friend a separate person on the whole installation: the only installation-wide link hands
over the owner.

## Council

Rounds kept in `.tmp/instance-invites/2026-12-30/` and `~/.notrecode/councils/instance-invites` (`council:check record`).
Seats: Claude Opus 5.6 and DeepSeek v4.1 Flash. GPT Astra and Gemini Hydrogen were not seated: no Codex or Copilot
account is signed in.

| Seat | Round 1 (today / proposal) | Round 2 (folded draft) |
| --- | --- | --- |
| Claude Opus | 3 / 8.5 | 7 (8.5 with the fixes below) |
| DeepSeek Flash | 2 / 8 | 6.5 |

Verified on main: `web.signIn` signs in as the minter (`plugins/web-auth/README.md:12`); with no organization every
non-guest call is allowed (`plugins/members/src/policy.ts:614`); a member is allowed everything on a thread it created
before its role is read (`policy.ts:621`) and is never asked for approval there (`policy.ts:670`); `members.accept` joins
the caller (`plugins/members/src/plugin.ts:1111`); the shell sandbox is off by default
(`plugins/tools-core/src/builtin.ts:11`); `/join` code limits key on the remote address
(`plugins/web-auth/src/route.ts:111`); `invites` keeps the link in clear for Copy again (`plugins/invites/src/store.ts:46`);
budgets already scope to a participant (`plugins/budgets/README.md:3`).

## Decisions

| #   | Topic | Status | Direction |
| --- | ----- | ------ | --------- |
| IF1 | Owner of the feature | `PREFERRED` (council, both seats) | `members.invite` becomes the one installation invite; `web-auth` adds an internal `web.memberSignIn` beside `web.guestSignIn`; `invites` stays the one-thread guest invite. One Invite sheet whose first choice is "This thread" / "Whole installation", one operation behind CLI, MCP, palette and agent tool. No third invite system. |
| IF2 | What the friend becomes | `PREFERRED` (council) | A real participant `person:<id>` minted by the join route itself (never the caller of `members.accept`), its own sessions, never `guest:` and never the owner. Use, membership and session commit together or not at all. |
| IF3 | First invite turns membership on | `PREFERRED` (council) | It creates the installation organization with the owner as owner, after a preview of every `members.candidates` identity (tokens, paired devices, share grantees) that would lose access, with "add them" offered; nothing changes until confirmed. |
| IF4 | Role `friend` | `PREFERRED` (council) | Member minus `approve`, minus admin, minus the creator powers (share, unshare, approval policy, share links, capabilities, chat bridge, export) even on threads it created: a ceiling checked before the creator rule. The sheet says in words what it allows ("reads N threads, starts agents, spends …"). |
| IF5 | What the friend sees | `PREFERRED` (council, both seats) | Only the projects the invite names; none preselected, the owner picks at least one, and the sheet counts the existing threads that become readable. "Whole installation" means one identity on the installation, not every thread. |
| IF6 | Invite knobs | `PREFERRED` (council) | Uses 1 (1–10 in slice 1, more later), invite expiry 7 days (1 h – 30 days), owner approval with two match words on. Unlimited uses or no expiry, when they come, force approval on. |
| IF7 | Friend's access expiry | `PREFERRED` (Opus; Flash wanted 30 days) | Never by default; optional 1 / 7 / 30 days, stored on the membership and checked on every call, so a recovered passkey or a running agent does not outlive it. Browser session 30 days sliding, passkey recovery after. |
| IF8 | "Require an OTP" | `PREFERRED` (council, both seats) | Two labelled choices: "I approve each person" (match words, default) or "Ask for a one-time code" (the existing 6-char `/join` code, single use, 15 min, sent another way). No TOTP: the friend has nothing enrolled yet. |
| IF9 | Link, QR, card, passphrase | `PREFERRED` (council; amended 2027-01-01) | Amendment: every invitation link reads `#join=`, a thread guest link too (line ^gj7wkq2m). Nothing keeps a link: Share's New link renews an invitation's code on request and opening never does (`invites.newLink`, line ^tr4pxn8c); the members link is shown once. One invite, shown as a link `<origin>/#join=<256-bit code>` (fragment, stored hashed), a QR of that same link (an https URL, not the Wi-Fi `WIFI:` format), a printable card (installation name + passphrase, like a Wi-Fi card) and a passphrase typed at `<origin>/join`. Shown once; Copy again rotates (and the same fix lands for `invites`' stored link). |
| IF10 | Passphrase safety | `PREFERRED` (council, both seats; amended 2027-01-01) | Amendment as built: 6 words from the BIP-39 English list (2,048 words, 66 bits; the list is vetted and has a provenance, a 7,776-word list has none in the tree), PBKDF2-SHA256 200,000 rounds; the friend types only the passphrase, so the row is found by a tag (a hash of its first two words, 22 bits) instead of a public name. Throttles: 5 misses per address and 10 per invitation per 15 minutes, 30 tries a minute for the installation, at most 5 browsers waiting per invitation. A new passphrase revokes the old one and turns away every browser still waiting on that invitation, the link's included, since a waiting browser does not record how it came; members stay. Original: Off by default; server-generated, 5 words from a 7,776-word list (~64 bits), slow salted hash, looked up by the invite's public name. Typing it only **asks** to join: owner approval is always required. Per-invite, per-address and installation-wide throttles that never burn the invite; a `trustedProxies` setting so the address is the client's; rotating it cancels pending requests and keeps existing members. |
| IF11 | Revoke | `PREFERRED` (council) | "Stop new joins" or "Also remove the people who joined": signs them out, revokes passkeys, and stops their runs, triggers and processes. |
| IF12 | Machine access | `OPEN` (owner); strict side `DECIDED` (owner's brief, 2027-01-01) | Built: `members.friendAgents` stays off by default, and a friend's agent call stays refused even when it is on (security review 784afe7c item 4): `tools.sandbox` binds `/` read-only, so the home, its keys and a nested `notre` stay readable; the setting's description says so. Who calls at a later dispatch: a removed person's triggers, queue entries and turns are refused when they run (their scope reads `gone`), not disabled at removal (line ^rc7dtm2k). The looser mode ("trusted friends, no sandbox, owner approves every change") waits on Q3. Friend threads never get full access and their agents stay in workspaces. Nothing confines a per-person shell today (sandbox off, full-access runtimes bypass permissions). See question Q3. |
| IF13 | Subscriptions | `DECIDED` (owner, 2026-12-31, question f2c6d472) | The owner lends picked accounts: a per-person account allowlist in S3. The owner's words: "option 2 "i lend picked accounts" tho the "friend" rly is just me from another network/device (like when im visiting my parents etc) so ofc its going to be my accs". So the usual friend is the owner on another device, using their own accounts. Lending to another person is still not checked against the providers' terms (golden rule 7), so S3 records that source before an account is lent to someone else. Built: `members.lend` / `members.lent` and a narrowing of `accounts.select`; the terms are read and recorded in plans/09 ("Lending an account to another person", 2027-01-01): a Claude or ChatGPT subscription may not be made available to anyone else, an API key may serve people through a program that keeps it server-side. Subscriptions stay the owner's (ai-accounts' owner-subscription guard). |
| IF14 | S1 before Q1/Q3 | `DECIDED` (supervisor for the owner, 2026-12-30) | S1 ships with one setting, `members.friendAgents`, off by default: a friend reads and comments but cannot start runs, and no owner account is used on a friend's behalf. The owner's answers to Q1 and Q3 flip it in S3. |
| IF15 | Passphrase timing | `DECIDED` (supervisor for the owner, 2026-12-30) | Passphrase and printable card come right after link + QR, in S2. Question Q2 withdrawn. |

## Waiting on the owner

- ~~Q1 Subscriptions~~: decided, the owner lends picked accounts (IF13, f2c6d472).
- ~~Q2 Passphrase and card in slice 1 vs slice 2~~: decided, S2 (IF15).
- Q3 (question 82e28774, skipped by the owner on 2026-12-31, so it stays open and `members.friendAgents` stays off) Machine wall for friend agents: "trusted friends only, no sandbox, owner approves every change" in slice 1 vs
  require `tools.sandbox: enforce` for friend threads before shipping.

## Slices

- [x] **S1** link + QR, uses/expiry, match-word approval, `friend` role ceiling before the creator rule, named projects, atomic org bootstrap with preview, `web.memberSignIn`, both revokes, access expiry, `members.friendAgents` off (IF14); built on `keep/instance-invites-s1`, lands as pull request 208 from the rls606 fork (owner, fafcfa44); landed: pull request 208 merged, main@upstream f2702aa76277 (checked 2027-01-01). ^fs1kq7vd
  Lines 1–3 are scoped tests green. The owner answered a1bef01d and afd92890 "Good". On de673f21 the owner asked for a more compact link section, a better project picker and a calmer phone layout; the owner answered the round 5 rework (1b463cb8) "Good" (council 6.125, 6.5, 6.5, 6.625: plans/17 MB2).
- [ ] BUILT, tests green 2027-01-01 (web-auth batch): `web.member-join` notification to the owner with Approve and Refuse (xuxrtpom). Left: a look at it in the inbox on a scratch instance. Asked in rjp0k459. ^mj5wq8rt
- [x] The passphrase format (owner's review 41f90280, item 7; digits at least 10, words stay the default, agreed with the relay). `members.passphrase` and `web.memberPassphrase` take an optional `format`, 4 to 10 words or 10 to 16 digits; Members picks 6, 4 or 8 words, 10 or 12 digits. Proof: `member-passphrase.test.ts` 22/22, `members-ui.effect.test.ts` 34/34; the owner answered the review 81c92e75 "Good" (2027-01-02). ^pf4dg7kw
- [ ] BUILT: the screens' polish after round 4 (owner's review 41f90280, items 9 and 10: "the overall layout of this panel is a bit weird tho"; answered "Good" in 81c92e75 at median 7.5, so polish, not a blocker for PR 240). Built on 2027-01-02: the one-time code shows "Type it at … · works until <time>" and a Copy code button (members-ui.effect: the until text and the copy command), a larger join field with a shorter hint at the same size, the form a third of the way down and a flat grey Join until something is typed (guest-join-ui.effect), "digits" instead of "passphrase" and 13 pt helper text on a digits card, space under Shown once. Council round 5 on these screens scored 7.5 (Opus 7.5, Flash 7.25, Flash 7.5; `.tmp/instance-invites/2027-01-02/council-r5`); its join-page points were fixed after it and retaken in `.tmp/instance-invites/2027-01-02/r6/after`, not rescored. Left: a round past 8, and the installation's name on the join page (line ^jn4mvq7e). ^cr5vq8nb
- [ ] The installation's name on the join page, asked by every visual council round (it is what a stranger trusts in Zoom's and Kahoot's join pages): the page is shown before sign-in, so the name would reach anyone with the address. Starts with `megacook` on whether an outsider may see it, then the owner's veto. ^jn4mvq7e
- [x] IF9 kept as written: the members link reads `#join=` (rqyvmnso); proof: the members and web-auth unit batches pass, and the link in the Settings › Members pictures reads `#join=`. Asked in gcrhdd5q. ^mj7fr3kn
- [ ] BUILT, tests green: Share's first choice "This thread / Whole installation" (IF1, nomuostv) for the installation's owner; Whole installation leads to Settings › Members. Pictures at 1280 and 390, light and dark, in `.tmp/instance-invites/2027-01-01/pictures` (share-scope-*). Left: the visual council and the owner's review. Asked in rjp0k459 and 11074505. ^sh8thw2k
- [ ] **S2** passphrase, printable card, one-time-code choice, `trustedProxies`, installation-wide hash throttle (IF15). BUILT, tests green (unsymmks, qvstouml, zukqtzvl), generated operation lists current (`regen --check`). Left: the screens' visual council and review, on the Invite a friend line below. ^fs2pw4mc
- [ ] BUILT, tests green: Settings › Members › Invite a friend shows the passphrase, a printable card and the IF8 choice over `members.passphrase` / `members.code` (vwsxqzqp); the pictures found two faults, fixed: projects named by folder, and a join page that could not take a passphrase. Left: the visual council and the owner's review. ^vb9hsa3e
- [x] New link (IF9, xqtrkzpk): `web.guestRelink` renews an invitation's live code in place, `invites.newLink` calls it on request, Share offers New link where Copy was after a reload, migration 007 drops the stored `link` column. Proof: the unit files, and `remove-guest`, `multiplayer-share` and `members-viewer` system files, each run alone, pass (2027-01-01). ^tr4pxn8c
- [x] A thread guest link reads `#join=` (kpsnlvon), and the login page reads either fragment; proof: the migrated invites (18 files) and web-auth (41 files) unit batches pass. ^gj7wkq2m
- [ ] **S3** per-person account allowlist (IF13) and the machine wall. BUILT, tests green (xnwwqzpm, mslmwopu): the strict wall and account lending; the looser wall mode is not built and is the owner's answer to Q3 (82e28774). Left: the lending screen's visual council, on the line below. ^fs3ac9wz
- [ ] BUILT, tests green: the screen to pick the accounts lent to a friend in Settings › Members, over `members.lend` (vwsxqzqp); pictures in `.tmp/instance-invites/2027-01-01/pictures` (members-lent-*). Left: the visual council and the owner's review. ^ce6dzf5y
- [x] Security review 784afe7c, fixed in this stack, each test run alone; proofs and red-first runs are in the body. ^rv7fx2qs
  (1) grants never lift the friend wall, `friend-wall.test.ts` 10/10, 4 red on the old policy (ulllmzyu); (2) the lent allow-list on every account path and `models.payers`, `lent-accounts.test.ts` 5/5, 2 red before (nvytnnpq); (3) a removed person's scope is `gone`, lent rows and grants dropped, 6/6, red before (qsonuwxw); (4) friend agents stay refused with `friendAgents` on, 9/9, 1 red before (rlnupmmp).
  (5) waiting browsers counted under one permit, `member-guess-burst.test.ts` 5/5, "expected 7 to equal 5" before (tmovtxnu); (6) limits per IPv6 /64, CIDR `trustedProxies`, a normalised hop, a decoy hash, 36/36 across three files, no red-first run (tnqmsurp); (7) `confidential` on the code and passphrase operations keeps them out of trigger events, pin tests 2/2 (pzqppuwz).
- [ ] The stack's verification (asked in 62cd47bb, after the owner's earlier "dont run verifications for now"): local checks, the two system tests alone, pictures; the visual council, two rounds, median 7 both times (what it still names is under "Resume here"); left: `node --run test:remote` (no fleet worker here) and the owner's review. ^vf3stk8p
  Results and the picture folder are under "Resume here".
- [ ] A removed person's triggers and queue entries are refused when they run, not disabled at removal: disable them in `members.remove` so the owner sees them stop. Starts with the next members change. From review 784afe7c item 3. ^rc7dtm2k
- [ ] The owner's own agents have the same sandbox weakness as friends': `tools.sandbox` binds `/` read-only, so an agent reads the home and its keys, and `env -u NOTRE_AGENT_ID notre …` runs the CLI as the owner. Needs a sandbox that hides the home and a CLI that refuses an agent shell. From review 784afe7c item 4. ^wn4sbx9h
- [x] The decoy hash on a wrong passphrase with no live row has no test (timing is not asserted by rule); add one that counts the verify call. From review 784afe7c item 6. Proof: each slow check leaves a `web passphrase check` span; `member-passphrase.test.ts` "a passphrase whose tag finds no row still runs one slow hash" passes, and fails (`expected [] to deeply equal [ true ]`) with the decoy removed. ^dc8hsh3t
- [ ] An agent that calls `members.code` or `members.passphrase` keeps the answer in its transcript; `confidential` covers trigger events only. Decide whether tool results of confidential operations are redacted in transcripts. From review 784afe7c item 7. ^tr6cdk7y
- [x] With membership enforced, a person who is neither a member nor a thread guest gets no account at all (the lent allow-list answers none); say so in the error with the next step. From review 784afe7c item 2. Proof: the error now reads "not a member of this installation (never invited, or removed)" and names `notre members invite`; `lent-accounts.test.ts` 7/7 pass, with the new "someone who was never a member nor a guest" test (the old "no longer a member" wording fails it). ^nm5acc2q
