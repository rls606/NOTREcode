# Web sign-in

How a browser signs in to the web UI a server serves (`web-app`), without ever holding a `server.tokens` value. Every
sign-in surface lives here: sign-in links, owner-approved requests, browser sessions, the Settings sections Sign-out
timer, Signed-in browsers and Phone lock, Pair a phone and Access requests.

- `web.signIn` mints one link: `<origin>/#login=<code>`. The code is 256 random bits, valid ten minutes, stored only as
  its SHA-256.
- The page reads the fragment, strips it with `history.replaceState`, and `POST /web/login` exchanges the code for a
  **browser session** token (`mws_` + 43 base64url, SHA-256 stored, 7 days by default, revocable). The route refuses a
  cross-origin `Origin`, and the token is kept in `localStorage` on that one origin.
- A session acts as the participant who minted the link, with the server's normal `server.expose`: it never widens
  exposure. The one exception is the owner credential `notre serve` mints on loopback or a tailnet address with the
  built-in exposure: its sessions also carry the owner's `@ui` and `@admin` groups, so a fresh home serves a working page
  without editing `server.expose`. `server.expose` remains every other token's ceiling; `web.signIn` says the command
  when a non-owner session is the one missing `@ui`.
- `web.sessions` lists sessions (never a token), `web.revoke { id, confirm: true }` ends one. The runtime re-reads the
  row on every call of the connection the session opened, so a revoke refuses its very next call.
- `web.extend { id, days }` pushes a session's expiry out from now (never backwards, 1–365 days), so a long day, an
  overnight run or an agent working past the deadline keeps its browser signed in instead of needing a new link nobody is
  watching for. Past `sessionMaxDays` from the session's creation the call stops for a person's approval — an agent can
  ask for a longer session but never grant itself one — and a revoked or expired session matches no row, so nothing
  brings it back. Settings › Session is the page's own way in: it shows when this browser signs out and extends it by a
  day or a week; the command line (`notre web extend <id> --days 7`), the agent tool and the MCP tool are the same
  operation.
- **Idle window** (`plugins.builtin.web-auth.config.sessionIdleHours`, 8 hours by default): a session that nobody used for
  that many hours is signed out, counted from its last authenticated call (or its creation, if it was never used). A
  session passed its window is refused by the resolver — a browser already connected is told `signed out after N hours
  idle; open the link again or run notre web sign-in` on its next call — and `web.sessions` keeps listing it with the moment
  it went idle (`idleAt`, also in `--json`) until a sweep ends it. The owner/CLI token is not a browser session and is never idled out. Extending a
  session does not wake it: `web.extend` moves the expiry and still asks a person past `sessionMaxDays`.
- **Paired device** (Pair a phone; `web.signIn { device: true }`): the browser that opens the link is signed in until it is
  revoked or goes `deviceDays` (90 by default) without a call. Each authenticated call pushes its end out from now, it has
  no idle window and no `sessionMaxDays` cap, and `web.sessions` marks its row `paired`. Settings › Signed-in browsers
  names every other row (`Chrome on Android`) with its own Sign out, so a lost phone ends from any signed-in browser.
  A device link for a plain-HTTP origin outside loopback and the tailnet pairs nothing: it signs in an ordinary session
  and its `warnings` say so. On a paired device, Settings offers Sign in on Tailscale (or Internet) for each other https
  or tailnet origin `web.origins` lists; the session that link makes records the device that minted it (`paired_by`), and
  `web.revoke` of any of them ends the whole device, with its unredeemed links.
- **Passkey recovery** (Save a passkey on the paired phone's own row; Sign in with a passkey on the sign-in page): a
  paired phone saves a WebAuthn passkey (`/web/passkey/challenge`, `/web/passkey/save`, user verification required), and
  when its session ends it signs back in with it (`/web/passkey/recover/challenge`, `/web/passkey/recover`) as the same
  person, as a new paired session of the same device. That recovery ends the device's earlier sessions on this host by
  expiry, so one device holds one live session per host. The passkey belongs to the device: an expired device keeps it,
  and `web.revoke` of the device (or any of its sessions) revokes it; `web.passkeyRemove` removes the passkey alone and
  leaves the device signed in. Synced passkeys (iCloud Keychain, Google Password Manager) are accepted and marked
  `synced` in `web.sessions`: the key is copied to the person's other devices, so **anyone who can unlock that person's
  passkey account can recover this sign-in**. The RP ID is the host name the phone paired on: after a rename the passkey
  no longer signs in and the phone pairs again. Every refused recovery answers the phone with the same words (an unknown,
  another person's and a revoked passkey look alike); the precise reason goes only to the `web-auth: passkey recovery`
  log record and span (person, device, host, result, reason — never the challenge or the signature). Challenges live five
  minutes, are single-use and bound to the host (and, for saving, to the session); open recovery challenges are capped at
  five per address and failed recoveries at ten a minute per address (HTTP 429).
- **Ask the owner** (the sign-in page's Request access button, with an optional name): `web.requestAccess` creates a
  pending request that expires in five minutes and shows a two-word match code while the page polls
  `web.requestStatus`. The owner gets a `web.access-request` notification (neutral contract, kind owned by this plugin, audience the configured owner) with Approve and Deny actions that run `web.approveAccess` / `web.denyAccess` with the request id as the clicker, re-checked when they run; deciding the request anywhere closes it. The owner also sees the request in `notre web requests` (or the Access
  requests panel), compares the code and approves (`web.approveAccess`) or denies (`web.denyAccess`). Approval hands the
  browser a session on its next poll, acting as the approving owner; denial and expiry say so and the page falls back to
  a sign-in link. The browser's request id is stored only as a hash and never appears in a list, a notification or a span;
  pending requests are capped at 5 per address and 20 per installation (HTTP 429), and nothing is granted without the
  owner's explicit action.
- **Ask for one thread** (multiplayer D91–D92): the sign-in page on a thread's own address (`/?thread=<id>`) asks to
  join that thread and offers View (picked), Comment and Full access; a request naming a thread but no role is View. The
  owner's notification, `notre web requests` and the Access requests panel say what was asked ("asks to view
  “Review”"); Approve grants exactly that, and the owner may grant less (`as: "viewer"`, the panel's View only) but
  never more. A View or Comment approval admits the browser through the `invites` plugin (`invites.admit`) as a
  one-use invitation's numbered guest (`guest:<inviteId>:1`, the `@guest` ceiling, that thread's read or read+comment
  grant), listed in the thread's Share, so Remove there ends the live view. A View or Comment request with no thread is
  refused before it waits; a request with no thread is the installation sign-in it always was.
- `web.guestSignIn` / `web.guestSessions` / `web.guestRevoke` / `web.guestRemove` are the `invites` plugin's plumbing, Internal (no group, no
  tool): an invitation's link (`<origin>/?thread=<id>#join=<code>`: a guest joins as a new guest, never as the person who shared it) signs in numbered guests (`guest:<inviteId>:<n>`), each session carrying the `@guest`
  ceiling, so a browser joiner reaches only the one thread its invitation shared and only that operation family. Each asks
  whether the caller may share the invitation's thread, which `web_guest_links` keeps after the link itself is used up.
- `web.memberSignIn` is the `members` plugin's plumbing, Internal: `members.invite` mints an installation invitation's
  link, `<origin>/#join=<code>`. `#join=` asks to join as a new person (`person:<id>`), where `#login=` signs in as whoever
  minted the link; the page reads and drops both fragments the same way and `/web/login` redeems both. A join always
  waits for the installation owner's approval (`members.joinDecide`).
- `web.memberPassphrase` and `web.memberCode` are the same plumbing (IF8–IF10), Internal, installation owner only.
  A passphrase is six words of the BIP-39 list (66 bits) unless the caller picks another `format`: 4 to 10 words, or 10
  to 16 digits like a PIN, shown in groups of four. Digits start at ten because a wrong one finds no row, so only the
  limit of 30 tries a minute from everywhere slows a guesser: about 1.3 million tries over a link's 30 days, below 1 in
  7,000 of 10^10. It is typed at `<origin>/join` like a Wi-Fi password and only asks to join: the browser waits with two
  match words for the owner. It is stored as a tag (hash of its first two words or four digits, to find the row) and a PBKDF2 hash; typing it never spends the invitation (`members.admit` does, at approval). Wrong tries are
  refused after 5 per address per 15 minutes, 10 per invitation per 15 minutes, or 30 a minute from everywhere, and at
  most 5 browsers wait on one invitation. Making a new passphrase replaces the old one and turns away every browser still
  waiting on that invitation. A one-time code (six characters, fifteen minutes, one use) is the owner's approval: it
  admits a new person at once and spends one use of the invitation's newest live link.
- `web.participantRevoke` is the `members` plugin's plumbing, Internal: once `members.remove` leaves a person in no
  organization or project, it ends their browser sessions and unused sign-in links and revokes their passkeys. The
  installation owner is never signed out; a retried `members.remove` runs it again.

`web.redeem` is never exposed: only the `/web/login` route calls it, as a service, and it is rate limited to 20 failed
redeems a minute per address.

## No sign-in at this machine

Even with web-auth on, a server bound to loopback lets the page at this machine in without signing in (owner,
2026-12-04: "no sign-in friction when local"). `GET /web/local` hands the page the same per-process owner credential as
below, but only for a request at a loopback `Host` with no proxy header (`Forwarded`, `X-Forwarded-For`,
`X-Forwarded-Host`, `X-Real-IP`); a request whose `Origin` is not exactly this server's own (another site, or a page on
another loopback port such as a dev server) is refused with 403. Everyone else
(a tailnet proxy, a rebinding page, an invitation, a pairing link, a remote client) signs in exactly as before, and a
login or invitation link opened here still signs that browser in as the link says. `localSignIn: true` asks for
sign-in here too, and setting `publicUrl` (a proxy forwards other machines to this bind) does the same.

## Phone lock

Optional, and off until you set it. In Settings › Phone lock, type a four-digit PIN and how many minutes a phone may sit
unused (5 by default, 1–1440). From then on:

- Every phone and tablet you are signed in on locks after that many minutes, and at once with **Lock now**. The page
  covers itself, then draws the PIN screen in place of the app. The right PIN reopens the address the phone was on.
- The server holds the lock, not the page: a locked phone's session is refused on every call, an open connection
  included, so reloading or editing the page does not get around it.
- Computers never lock. Guests of an invitation have no PIN.
- Four wrong PINs are free. The fifth makes the next try wait one minute, then five, fifteen and sixty.
- A phone needs the current PIN to change or turn off the lock. **Forgot it?** Change it from a desktop browser signed in as
  you, or run `notre web pin remove` on the server.

The PIN is stored as a salted hash and never listed or logged. Three limits: a phone is known by what its browser says
(user agent, then touch), so one that asks for the desktop site is locked only once its page has reported touch; the page
this machine opens without signing in never locks; and notifications still show on the phone's own lock screen.

## Sign-in off

`notre plugins disable web-auth` makes notrecode usable with no sign-in at all, on this machine only, the way Jupyter, Vite
and Docker Desktop's dashboards behave on localhost:

- The page at `http://127.0.0.1:<port>` opens straight into the app. It reads `GET /web/local`, which answers a
  credential minted per server process (never written anywhere) that speaks for the installation's participant, so the
  owner's own authority applies. A reload asks again, so a restarted server is picked up.
- Every sign-in surface leaves with the plugin: no sign-in screen, no sign-in links, no Sign-out timer, Signed-in
  browsers or Phone lock in Settings, no Pair a phone.
- Two guards keep it on this machine. `notre serve` (and a live rebind) refuses any bind but loopback (`localhost`,
  `127.0.0.0/8`, `::1`) with "turn sign-in on with `notre plugins enable web-auth`, or `notre config set server.host
  127.0.0.1`"; a LAN, tailnet or `0.0.0.0` bind needs sign-in. And every request must name a loopback `Host` and, when
  it carries one, a loopback `Origin`: a page that rebinds its own DNS name to 127.0.0.1 is refused with 403 before any
  route, the transport included. `/web/local` itself also needs the `Origin`, when sent, to be this server's own
  (same host and port), so a page on another loopback port gets no credential.
- `server.tokens` keep working as before for the CLI, MCP clients and peers.

## Configuration

`plugins.builtin.web-auth.config`:

| Field                    | Default | Meaning                                                                                                  |
| ------------------------ | ------- | -------------------------------------------------------------------------------------------------------- |
| `localSignIn`            | `false` | Ask for sign-in on this machine too; by default a loopback bind lets this machine's page straight in.    |
| `publicUrl`              | —       | The origin a browser reaches, when the bound address is not it (a VPS, a reverse proxy, a tailnet name). |
| `loginTtlSeconds`        | `600`   | How long a sign-in link stays redeemable (30–3600).                                                      |
| `sessionDays`            | `7`     | How long a browser session lives (1–365), capped by `sessionMaxDays`.                                    |
| `sessionMaxDays`         | `7`     | The longest a session may live, and what `web.extend` may reach without a person's approval (1–365).     |
| `sessionIdleHours`       | `8`     | Hours a session may go unused before it is signed out (1–720).                                           |
| `deviceDays`             | `90`    | Days a paired device may go unused before it is signed out (1–730); each use pushes its end out.         |
| `requestTtlSeconds`      | `300`   | How long an owner-approved access request waits (1–3600).                                                |
| `requestLimitPerAddress` | `5`     | Pending access requests one address may hold; more are refused with HTTP 429.                            |
| `requestLimit`           | `20`    | Pending access requests the installation may hold; more are refused with HTTP 429.                       |
| `allowInsecureOrigins`   | `[]`    | Hosts (`host` or `host:port`) whose plain-HTTP origin mints links anyway.                                |
| `tailnetLogins`          | `[]`    | Tailscale logins that open the page through `tailscale serve` as the owner, with no link.                |
| `trustedProxies`         | `[]`    | Reverse proxy addresses whose `X-Forwarded-For` names the browser the sign-in limits count.              |

Plain HTTP is accepted for loopback (`localhost`, `127.0.0.0/8`, `::1`) and tailnet origins (`100.64.0.0/10`,
`fd7a:115c:a1e0::/48`, `*.ts.net`). Any other origin needs https, unless `allowInsecureOrigins` names it: then the link
is minted with a warning that the page shows as a warning bar, because the session token travels in the clear.

`trustedProxies` matters behind Caddy, nginx or a tunnel: every browser then reaches the server from the proxy's address,
so the failed-code limits (per address) would count all visitors as one. With the proxy's address listed, the limits
count the right-most `X-Forwarded-For` hop that is not itself a listed proxy; from any other address the header is
ignored, so a browser never picks the address it is counted under (`src/client-address.ts`).

`tailnetLogins` trusts the `Tailscale-User-Login` header `tailscale serve` sets, and only on a request that reached this
machine's loopback, under a `*.ts.net` Host, with no Funnel or cloudflared marker. Leave it empty while anything else
(a reverse proxy, `notre web lan` behind one) can forward that header to the server.

```sh
notre config set server.expose '["@default","@ui"]'
notre web sign-in --origin https://worker-a.example.ts.net:3000
notre web sessions
notre web revoke <id> --confirm
notre web requests                     # who asks; compare the two-word match code
notre approve <match code>             # or notre deny <match code>; the waiting page shows the command
```

## Operations

| Operation                                                                                      | Kind     | Exposure        | Purpose                                                                             |
| ---------------------------------------------------------------------------------------------- | -------- | --------------- | ----------------------------------------------------------------------------------- |
| `web.signIn`                                                                                   | mutation | `@admin`        | Mint a single-use sign-in link (with a terminal QR code).                           |
| `web.redeem`                                                                                   | mutation | none (Internal) | Exchange a code for a session token; the `/web/login` route calls it.               |
| `web.sessions`                                                                                 | query    | `@admin`        | List browser sessions; never a token.                                               |
| `web.revoke`                                                                                   | mutation | `@admin`        | End a session; `confirm: true` required.                                            |
| `web.extend`                                                                                   | mutation | `@admin`, `@ui` | Push a session's expiry out; past `sessionMaxDays` a person approves it.            |
| `web.passkeyRemove`                                                                            | mutation | `@admin`        | Remove a paired device's passkey alone; the device stays signed in.                 |
| `web.passkeyChallenge`, `web.passkeySave`, `web.passkeyRecoverChallenge`, `web.passkeyRecover` | mutation | none (Internal) | The `/web/passkey/*` routes' save and recovery steps.                               |
| `web.pinStatus`                                                                                | query    | none (Internal) | Whether this browser locks, is locked, and when.                                    |
| `web.pinSave`, `web.pinClear`, `web.pinUnlock`, `web.pinActivity`                              | mutation | none (Internal) | The `/web/pin/*` routes' steps: set, turn off, unlock, and report use or Lock now.  |
| `web.pinRemove`                                                                                | mutation | `@admin`        | Remove a forgotten phone PIN: your own, or anyone's as the owner.                   |
| `web.requestAccess`                                                                            | mutation | none (Internal) | A browser asks the owner to sign it in; the `/web/request` route calls it.          |
| `web.requestStatus`                                                                            | query    | none (Internal) | The browser's poll for one request; approved answers its one session token.         |
| `web.accessRequests`                                                                           | query    | `@admin`        | Pending requests with their match codes; never the browser's request id.            |
| `web.approveAccess`                                                                            | mutation | `@admin`        | Approve one pending request as asked or less: the owner, or a guest of its thread.  |
| `web.denyAccess`                                                                               | mutation | `@admin`        | Refuse one pending request, finally.                                                |
| `web.guestSignIn`                                                                              | mutation | none (Internal) | An invitation's capped, expiring browser link for one thread.                       |
| `web.guestSessions`                                                                            | query    | none (Internal) | Who signed in through one invitation, or a page of them; never a token or address.  |
| `web.guestRevoke`                                                                              | mutation | none (Internal) | End one invitation's guests: their next call is refused, unused codes stop working. |
| `web.guestRemove`                                                                              | mutation | none (Internal) | End one guest of an invitation; its browser cannot sign in with that link again.    |
| `web.guestRequests`                                                                            | query    | none (Internal) | Browsers waiting on named links, by guest prefix: two words, browser, expiry (D66). |
| `web.guestDecide`                                                                              | mutation | none (Internal) | Approve or deny one waiting browser by its two words; the invites plugin calls it.  |
| `web.guestCode`                                                                                | mutation | none (Internal) | A six-character, 15-minute, single-use code for one link, stored hashed (D68).      |
| `web.participantRevoke`                                                                        | mutation | none (Internal) | Sign one person out of every browser and revoke their passkeys.                     |

## A guest's first browser and the in-person code

A login row made for one named person (`approval`) binds to the first browser that redeems it: `/web/login` answers
HTTP 202 with `GuestWaiting` (a request id the browser keeps, two words, the sharer's name, the thread) and parks the
browser in `web_guest_joins`, storing only the SHA-256 of the request id. The page polls `/web/request/status` until the
sharer approves (a `@guest` session on that thread, minted at the poll), denies, or ten minutes pass; a second browser on
the link gets `This link was already used — ask <sharer> for a new one`. `<origin>/join` takes a six-character code
(`web.guestCode`, stored as a hash next to the link, 15 minutes, one use) and signs in at once; five wrong codes from one
address, or a burst from everywhere, answer 429. Minting a link, listing or deciding who waits, listing or ending guests and minting a code all ask
members whether the caller may share that thread (`src/thread-sharer.ts`) and refuse without a yes, also while members is off. The sharer's rows read the browser only as `Safari on iPhone` (`src/device.ts`);
the raw user agent and the address stay in the store, as an access request's do. Nothing runs while nobody waits: no timer, expiry is read at the next poll.

## Where it plugs in

`src/contracts.ts` holds the operations, `src/settings.ts` the config, `src/store.ts` the SQLite tables
(`web_logins`, `web_sessions`, `web_access_requests`; an invitation's prefix, ceiling and use cap live on the login row,
and a request stores only the hash of the browser's request id), `src/resolver.ts` the transport credential resolver, and
`src/plugin.ts` the implementations plus their CLI/exposure entries. The approved browser session is minted when the
page polls, so the store never holds a raw session token. The runtime
registers the resolver after `server.tokens` misses and mounts the sign-in route (`POST /web/login`, `/web/request`,
`/web/request/status`) on the server profile; absent that wiring, the plugin only answers its operations. The tables
keep their `web-app` migration ledger key from before the split, so an existing installation never re-creates them.
