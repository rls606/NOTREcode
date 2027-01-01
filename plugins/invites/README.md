# invites

Anyone who may share the thread can invite **one person** or **anyone with the link**. Guests can read and comment by default.
Choose **View** for read-only access or **Prompt agents** to allow sending and steering. Guests need no account.
`invites.list` shows who joined through each link. `invites.revoke` stops new joins or removes access entirely.

The plugin owns no policy. It composes operations that already exist:

1. `threads.share` grants the invitation's guest pattern `guest:<inviteId>:*` exactly the invitation's rights.
2. `web.guestSignIn` mints the capped, expiring browser link; each use signs in the next `guest:<inviteId>:<n>` and the
   session credential carries the `@guest` ceiling, so the transport refuses anything outside that family.
3. The [`members`](../members) rule decides every guest call on the one granted thread, with or without an organization:
   a guest reaches nothing else, and a call without a thread is refused.
4. `participants.setFor` names a one-person invitation's guest, `web.guestSessions` says who joined, and
   `web.guestRevoke` ends the browser sessions and unused links.

## Roles and bounds

Personal invitations work once. A shared link has a limit of 1 to 10 browsers. Each browser that starts a request
spends a use, even if refused. Links expire after 24 hours by default. Choose between 5 minutes and 7 days at creation.

- `viewer` can read.
- `commenter` can read and comment.
- `member` can read, send and steer. By default, each browser waits for a person to let it in. On a shared link, the
  creator can choose **Right away** (`immediate: true`). Anyone with that link can make the agent work on your machine and accounts.

A live invitation never grants owner or admin rights. For a static public page, use [share-links](../share-links).

## An outsider signs in with a code (D65–D69)

A named person's link is **single use and binds to the first browser** that opens it. That browser does not sign in at
once: it shows "Waiting for Sam to let you in" with two words (`amber-otter`) and polls. The sharer compares the words and
decides from Share's People with access ("Ana is waiting · amber-otter · Safari on iPhone", Approve / Deny), from the
notification that carries the same actions, or from the terminal:

```sh
notre invites pending <thread>     # who waits, with the two words and the browser
notre invites approve amber-otter  # or: notre invites deny amber-otter
```

Approve starts the session with the invitation's role on that thread only. Deny, or ten minutes with no answer, and the
page says so. Any other browser on that link reads "This link was already used — ask Sam for a new one". On a shared prompt link with approval, each browser waits
separately and has its own pair of words. Only a person may approve or deny a request.

**In person**, Share's **Show code** on an unused personal invitation gives six characters (32-symbol alphabet with no O, I or L,
15 minutes, one use, stored hashed) and a QR of `<origin>/join`. The guest opens `/join`, types the code and is in with
the invitation's role, with no separate approval. Send the code by a different channel than the link. Five wrong codes
from one address, or a burst from everywhere, are refused (HTTP 429).

No guest approves runs. `invites.create` refuses `approve: true`, and `threads.share` refuses `approve` or `manage`
on any guest pattern. A joined guest's row reads "Ana · Guest · Safari on iPhone · joined 5 min ago" with Revoke: the sharer reads a
browser-and-device summary of the browser's user agent and the join time, never the raw string or an address.

## The link origin

The link is built on the address a guest's browser reaches, in this order:

1. `--origin <url>` on the invitation;
2. `plugins.builtin.web-auth.config.publicUrl` (a VPS, a reverse proxy, a tailnet name, a tunnel);
3. the address this server bound, when that is a tailnet one (`*.ts.net`, `100.64.0.0/10`, `fd7a:115c:a1e0::/48`).

A loopback or other plain-HTTP origin is refused: it would only open on this machine. With no usable URL,
`invites.create` fails `no-origin`, names the three fixes and mints nothing.

## Who may invite

`invites.create`, `invites.list` and `invites.revoke` require the right to share the thread. When no organization exists,
only the installation owner may invite. A guest never
invites. With `members` not loaded the call fails `members-off` and points at `notre plugins enable members` **before**
sharing anything or minting a credential.

`invites.list` without a thread lists every live invitation for the installation owner and only the caller's own for
anyone else; Settings › Multiplayer reads it that way.

`invites.audit` is `@admin` (it is the read that names who acted), with the same owner-or-manage decision. Every
operation has a denial test: a token without the right, a member viewer, and a guest.

## Revoking

If a link leaks, use `invites.revoke { id, confirm: true, stopOnly: true }` to stop new joins and close pending requests.
Existing guests keep their access. Check who joined through the link and remove individual guests as needed.

`invites.revoke { id, confirm: true }` fails closed, in this order:

1. remove the grant (`threads.unshare` of `guest:<inviteId>:*`); a failure here changes nothing else;
2. end the browser sessions and unused links (`web.guestRevoke`);
3. mark the invitation revoked and record the event.

So a guest loses the thread even if ending its session fails, and a failed revoke never leaves a half-revoked
invitation. A second revoke is a no-op. Removing the grant also ends the guest's open watches, because the members guards
wrap subscriptions.

`invites.removeGuest { id, guest, confirm: true }` ends one guest of a link for anyone and keeps the link (D86): that
guest's sessions end (`web.guestRemove`), its sockets close at once and an open stream ends at the 15 s credential
recheck, while the grant, the link and every other guest stay. The same browser cannot sign in with that link again
(D87, by its `notrecode.device` id; another browser still can). A named person's invitation is that
one guest, so it is revoked whole, never removed.

## Operations

Every operation is exposed through `exposeTools`: one declaration gives the agent tool, the MCP tool, `notre invites …` and
the palette action.

| Operation                                                                                  | Kind                  | What it does                                                                                                                                                  |
| ------------------------------------------------------------------------------------------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invites.create {thread, role, target, name?, ttlSeconds?, maxUses?, immediate?, origin?}` | mutation              | Shares the thread with the guest pattern, mints the browser link, names a one-person guest, records the invitation.                                           |
| `invites.list {thread}`                                                                    | query                 | The thread's invitations newest first: status, uses, and who joined (numbered guest and profile name). Never a code, a token or an address.                   |
| `invites.revoke {id, confirm: true, stopOnly?}`                                            | mutation, destructive | Stop new joins only, or revoke access for all guests of the invitation.                                                                                       |
| `invites.removeGuest {id, guest, confirm: true}`                                           | mutation, destructive | One guest of a link for anyone leaves (D86): its sessions end, the link and the other guests stay; that browser cannot rejoin with it.                        |
| `invites.audit {thread}`                                                                   | query, `@admin`       | The thread's newest invitation events: created, joined, revoked, removed, refused with its reason. Participant ids only.                                      |
| `invites.newLink {id}`                                                                     | mutation              | A new code for a live invitation (IF9): the old link stops, guests and uses stay. The server keeps no link. Null once revoked, expired or used up.             |
| `invites.reset {id, confirm: true}`                                                        | mutation, destructive | Revokes the invitation (grant, then its sessions and code) and creates one like it; returns the new link (D43).                                               |
| `invites.pending {thread}`                                                                 | query                 | Browsers waiting for approval: the name, the two words, the browser on its device, when it stops waiting (D66).                                               |
| `invites.approve {code}` / `invites.deny {code}`                                           | mutation              | Let in, or turn away, the browser showing those two words (D67). An unknown, expired or decided code gets one answer.                                         |
| `invites.code {id}`                                                                        | mutation              | A six-character code for an unused personal invitation, typed on `<origin>/join` (D68). A new one replaces the previous one.                                  |
| `invites.admit {thread, role, name?, expiresAt}`                                           | mutation, Internal    | web-auth's plumbing (D92): the browser an owner approved from the sign-in page becomes a one-use `viewer` or `commenter` invitation's guest, listed in Share. |

## Share | Publish (multiplayer M23)

Share in the thread header has two tabs. **Share** is the sheet above (invite by name, general access, people, who needs
approval). **Publish** makes a read-only public page with [`share-links`](../share-links); with that plugin off the tab
says so, and who can turn it on. Everything public is redacted on the server (`shareLinks.preview`), never only in the
page:

1. **Whole | Range | Summary.** Range has a from and a to picker over the thread's messages; **Share from here** on a
   message's menu opens Share on Publish with the range starting at that message. Summary drafts with **Generate** (one
   model call, only on the press) into a text box the person edits; the edited text is what is published.
2. **Preview** lists exactly what the page will serve, with what redaction replaced marked and counted ("1 secret, 1 path
   hidden"), and a **Hide** on each message.
3. **Expiry**: 1 day, 7 days (the default, `defaultExpiryDays`) or 30 days; **Never** only where `policy.never` allows it.
4. **Publish & copy** publishes a snapshot, copies its link on the public origin and shows it with Copy and a QR code.
   **Download** saves the same page as a file, and says a file cannot be revoked.
5. **This thread's public pages**, with their views and expiry, each with **Revoke** (it asks first).
6. When `publicPages` is `off`, or `admins` and the caller is not the installation owner, the tab says why and who can
   change it, and draws no Publish or Download; pages already published keep their Revoke.

On a phone Share is a bottom sheet and every Publish control is 44 px tall. Proof:
`plugins/invites/test/publish.effect.test.ts` and `plugins/invites/test/publish.system.test.ts` (captures in
`plugins/invites/artifacts/publish-*.webp`).

## Configuration (`plugins.builtin.invites.config`)

| Field         | Default | Meaning                                                                                       |
| ------------- | ------- | --------------------------------------------------------------------------------------------- |
| `ttlSeconds`  | 86400   | How long a link stays redeemable when the invitation does not say (5 minutes to 7 days).      |
| `maxUses`     | 10      | How many browser sessions an "anyone with the link" invitation signs in by default (1 to 10). |
| `auditEvents` | 1000    | How many audit events one thread keeps; the oldest go first.                                  |

## Evidence

`plugins/invites/test/invites.test.ts` drives real threads, members, participants and web-app plugins on a real SQLite
file: a created link redeemed into a guest that reaches only its thread, the roles' refusals, every denial, a revoke that
removes access before it ends sessions, and the bounded audit trail. `plugins/invites/artifacts/invites-session.txt` records
`notre invites create`, `list`, `revoke` and `audit` on a scratch installation (refresh it with `NOTRECODE_SCREENSHOTS=1`).
