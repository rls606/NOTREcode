/**
 * The address a sign-in's throttles key on (plans/work/instance-invites.md IF10). Behind a reverse proxy every browser
 * arrives from the proxy's address, so one guessing visitor would lock everyone out, or every visitor would share one
 * budget. `trustedProxies` names the proxies whose `X-Forwarded-For` is believed; from anyone else the header is
 * ignored, so a browser that writes its own header never picks the address it is counted under.
 */

/** `::ffff:203.0.113.9` is the IPv4 address a dual-stack socket reports. */
const plain = (address: string): string => {
  const trimmed = address.trim().toLowerCase()
  return trimmed.startsWith('::ffff:') && trimmed.includes('.') ? trimmed.slice('::ffff:'.length) : trimmed
}

/**
 * The client's address: the socket's peer, unless that peer is a trusted proxy, in which case the right-most
 * `X-Forwarded-For` hop that is not itself a trusted proxy. Walking from the right matters: the left-most hop is
 * whatever the browser wrote, and only the hops our own proxies appended can be believed.
 */
export const clientAddress = (input: {
  readonly remote: string | null
  readonly forwardedFor: string | undefined
  readonly trustedProxies: ReadonlyArray<string>
}): string | null => {
  if (input.remote === null) return null
  const trusted = new Set(input.trustedProxies.map(plain))
  if (!trusted.has(plain(input.remote)) || input.forwardedFor === undefined) return input.remote
  const hops = input.forwardedFor
    .split(',')
    .map(hop => hop.trim())
    .filter(hop => hop !== '')
  for (let index = hops.length - 1; index >= 0; index -= 1) {
    const hop = hops[index]
    if (hop !== undefined && !trusted.has(plain(hop))) return hop.slice(0, 100)
  }
  // Every hop was one of our proxies: the request started at a proxy, so that is who it is.
  return input.remote
}
