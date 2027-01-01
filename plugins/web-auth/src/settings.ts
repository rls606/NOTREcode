import { WebUrl } from '@notrecode/runtime-contracts/servers'
import { Effect, Schema } from 'effect'

/**
 * `plugins.builtin.web-auth.config`: how a browser signs in to the served web UI (sign-in links, sessions, sign-in
 * requests). Every field has a default, so `{}` works.
 */
export const WebAuthOptions = Schema.Struct({
  /** The origin a browser reaches this server at, when the bound address is not it (a VPS, a reverse proxy, a tailnet name). */
  publicUrl: Schema.optionalKey(WebUrl).annotate({
    description: 'The origin a browser reaches this server at, when the bound address is not it (a VPS, a reverse proxy, a tailnet name).',
  }),
  /**
   * Sign in on this machine too. Default false: on a loopback bind the page at this machine opens straight into the app,
   * and only other machines (a tailnet name, a proxy, an invitation) sign in. The server reads it.
   */
  localSignIn: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Ask for sign-in on this machine too. Default false: on a loopback bind the page at this machine opens straight into the app.',
  }),
  /** How long a sign-in link stays redeemable. Default 600. */
  loginTtlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 3_600 }))).annotate({
    description: 'How long a sign-in link stays redeemable. Default 600.',
  }),
  /** How long a browser session lives. Default 7, capped by the configured maximum. */
  sessionDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 }))).annotate({
    description: 'How long a browser session lives. Default 7, capped by the configured maximum.',
  }),
  /**
   * The longest a browser session may live, and the lifetime `web.extend` may reach without a person's approval. Default
   * 7 days.
   */
  sessionMaxDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 }))).annotate({
    description: 'The longest a browser session may live, and the lifetime `web.extend` may reach without a person approving it. Default 7 days.',
  }),
  /**
   * How long a browser session may go unused before it is signed out, in hours, counted from its last authenticated call
   * (or its creation while it was never used). Default 8 hours.
   */
  // The description sits on the encoded side: the settings catalog reads the JSON Schema of what a config file holds.
  sessionIdleHours: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 720 }))
    .annotate({
      description: 'How long a browser session may go unused before it is signed out, in hours (1–720), counted from its last authenticated call. Default 8.',
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(8))),
  /**
   * How long a paired device stays signed in after its last use. Each use pushes the end out again, and a paired device
   * has no idle window of hours: it ends only when unused this long, or when revoked. Default 90 days.
   */
  deviceDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 730 }))).annotate({
    description:
      'How long a paired device (Pair a phone) stays signed in after its last use; each use pushes the end out again, and only a revoke or this long unused ends it. Default 90.',
  }),
  /** How long an owner-approved access request stays open. Default 300 (five minutes). */
  requestTtlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3_600 }))).annotate({
    description: 'How long an access request the served page creates stays open before it expires. Default 300 (five minutes).',
  }),
  /** How many pending access requests one address may hold. Default 5. */
  requestLimitPerAddress: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))).annotate({
    description: 'How many pending access requests one address may hold at once. Default 5; more are refused with HTTP 429.',
  }),
  /** How many pending access requests the installation may hold. Default 20. */
  requestLimit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 }))).annotate({
    description: 'How many pending access requests this installation may hold at once. Default 20; more are refused with HTTP 429.',
  }),
  /**
   * Hosts (`host` or `host:port`) whose plain-HTTP origin mints links anyway: loopback and tailnet origins need no
   * entry. The page shows a warning bar for such an origin, since the session token then travels in the clear.
   */
  tailnetLogins: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(200))).check(Schema.isMaxLength(20))).annotate({
    description:
      'Tailscale sign-ins (`you@github`) that open the page through `tailscale serve` as the installation owner, with no link. Only safe while tailscale serve is the one way in: a reverse proxy that passes Tailscale-User-Login through would sign anyone in. Default none.',
  }),
  /**
   * The reverse proxies (their addresses as the server sees them) whose `X-Forwarded-For` names the browser. The
   * sign-in throttles count per browser address; behind a proxy every browser arrives from the proxy, so without this
   * one guessing visitor slows everyone. The header is ignored from any other address. Default none.
   */
  trustedProxies: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(100))).check(Schema.isMaxLength(20))).annotate({
    description:
      'The addresses of your reverse proxies, one address or a range (for example 127.0.0.1 when Caddy or nginx runs on this machine, or 10.0.0.0/8): sign-in limits then count each browser by the address the proxy forwards in X-Forwarded-For, an IPv6 browser by its /64. The header is ignored from any other address. Default none.',
  }),
  allowInsecureOrigins: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100))).check(Schema.isMaxLength(32)),
  ).annotate({
    description:
      'Hosts (`host` or `host:port`) whose plain-HTTP origin mints links anyway: loopback and tailnet origins need no entry. The page shows a warning bar for such an origin, since the session token then travels in the clear.',
  }),
})
export type WebAuthOptions = typeof WebAuthOptions.Encoded

export const webAuthDefaults = {
  loginTtlSeconds: 600,
  sessionDays: 7,
  sessionMaxDays: 7,
  sessionIdleHours: 8,
  deviceDays: 90,
  requestTtlSeconds: 300,
  requestLimitPerAddress: 5,
  requestLimit: 20,
} as const

export interface ResolvedWebAuthOptions {
  readonly publicUrl: string | undefined
  readonly loginTtlSeconds: number
  readonly sessionDays: number
  readonly sessionMaxDays: number
  /** Hours a session may go unused before it is refused. */
  readonly sessionIdleHours: number
  /** Days a paired device lives past its last use. */
  readonly deviceDays: number
  readonly requestTtlSeconds: number
  readonly requestLimitPerAddress: number
  readonly requestLimit: number
  readonly allowInsecureOrigins: ReadonlyArray<string>
  /** Lowercased. */
  readonly tailnetLogins: ReadonlyArray<string>
}

export const resolveWebAuthOptions = (options: WebAuthOptions): ResolvedWebAuthOptions => ({
  publicUrl: options.publicUrl,
  loginTtlSeconds: options.loginTtlSeconds ?? webAuthDefaults.loginTtlSeconds,
  sessionDays: Math.min(options.sessionDays ?? webAuthDefaults.sessionDays, options.sessionMaxDays ?? webAuthDefaults.sessionMaxDays),
  sessionMaxDays: options.sessionMaxDays ?? webAuthDefaults.sessionMaxDays,
  sessionIdleHours: options.sessionIdleHours ?? webAuthDefaults.sessionIdleHours,
  deviceDays: options.deviceDays ?? webAuthDefaults.deviceDays,
  requestTtlSeconds: options.requestTtlSeconds ?? webAuthDefaults.requestTtlSeconds,
  requestLimitPerAddress: options.requestLimitPerAddress ?? webAuthDefaults.requestLimitPerAddress,
  requestLimit: options.requestLimit ?? webAuthDefaults.requestLimit,
  allowInsecureOrigins: options.allowInsecureOrigins ?? [],
  tailnetLogins: (options.tailnetLogins ?? []).map(login => login.trim().toLowerCase()),
})
