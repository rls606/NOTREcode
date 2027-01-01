/**
 * The address a sign-in's throttles key on (plans/work/instance-invites.md IF10). Behind a reverse proxy every browser
 * arrives from the proxy's address, so one guessing visitor would lock everyone out, or every visitor would share one
 * budget. `trustedProxies` names the proxies whose `X-Forwarded-For` is believed; from anyone else the header is
 * ignored, so a browser that writes its own header never picks the address it is counted under.
 */

/**
 * One address as the throttles and the proxy list compare it: lower case, no port (`203.0.113.9:51234`,
 * `[2001:db8::1]:443`), no zone (`fe80::1%eth0`), and a dual-stack `::ffff:203.0.113.9` read as its IPv4 address.
 */
const plain = (address: string): string => {
  let text = address.trim().toLowerCase()
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    text = end === -1 ? text.slice(1) : text.slice(1, end)
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(text)) text = text.slice(0, text.lastIndexOf(':'))
  text = text.split('%')[0] ?? text
  return text.startsWith('::ffff:') && text.includes('.') ? text.slice('::ffff:'.length) : text
}

const ipv4Bits = (address: string): bigint | null => {
  const parts = address.split('.')
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null
  return parts.reduce((bits, part) => (bits << 8n) | BigInt(part), 0n)
}

/** The eight 16-bit groups of an IPv6 address, `::` expanded and an IPv4 tail counted as two groups. */
const ipv6Groups = (address: string): ReadonlyArray<number> | null => {
  if (!address.includes(':') || !/^[0-9a-f:.]+$/.test(address)) return null
  const halves = address.split('::')
  if (halves.length > 2) return null
  const groupsOf = (text: string): Array<number> | null => {
    if (text === '') return []
    const out: Array<number> = []
    for (const piece of text.split(':')) {
      if (piece.includes('.')) {
        const bits = ipv4Bits(piece)
        if (bits === null) return null
        out.push(Number(bits >> 16n), Number(bits & 0xffffn))
      } else if (/^[0-9a-f]{1,4}$/.test(piece)) out.push(Number.parseInt(piece, 16))
      else return null
    }
    return out
  }
  const head = groupsOf(halves[0] ?? '')
  const tail = halves.length === 2 ? groupsOf(halves[1] ?? '') : []
  if (head === null || tail === null) return null
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null
  return [...head, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => 0), ...tail]
}

/** The address as bits with its width, or null when it is not an IP address. */
const bitsOf = (address: string): { readonly bits: bigint; readonly width: 32 | 128 } | null => {
  const v4 = ipv4Bits(address)
  if (v4 !== null) return { bits: v4, width: 32 }
  const groups = ipv6Groups(address)
  return groups === null ? null : { bits: groups.reduce((bits, group) => (bits << 16n) | BigInt(group), 0n), width: 128 }
}

/** Whether `address` is the proxy `entry` names: one address, or a range such as `10.0.0.0/8` or `fd00::/8`. */
const isProxy = (address: string, entry: string): boolean => {
  const slash = entry.indexOf('/')
  if (slash === -1) return plain(entry) === address
  const range = bitsOf(plain(entry.slice(0, slash)))
  const at = bitsOf(address)
  const length = Number(entry.slice(slash + 1))
  if (range === null || at === null || range.width !== at.width || !Number.isInteger(length) || length < 0 || length > range.width) return false
  const shift = BigInt(range.width - length)
  return range.bits >> shift === at.bits >> shift
}

/**
 * The client's address: the socket's peer, unless that peer is a trusted proxy, in which case the right-most
 * `X-Forwarded-For` hop that is not itself a trusted proxy. Walking from the right matters: the left-most hop is
 * whatever the browser wrote, and only the hops our own proxies appended can be believed. A trusted entry may be a
 * range (`10.0.0.0/8`); the hop comes back without its port, so `198.51.100.7:51234` and `198.51.100.7` count as one.
 */
export const clientAddress = (input: {
  readonly remote: string | null
  readonly forwardedFor: string | undefined
  readonly trustedProxies: ReadonlyArray<string>
}): string | null => {
  if (input.remote === null) return null
  const trusted = (address: string) => input.trustedProxies.some(entry => isProxy(plain(address), entry))
  if (!trusted(input.remote) || input.forwardedFor === undefined) return input.remote
  const hops = input.forwardedFor
    .split(',')
    .map(hop => hop.trim())
    .filter(hop => hop !== '')
  for (let index = hops.length - 1; index >= 0; index -= 1) {
    const hop = hops[index]
    if (hop !== undefined && !trusted(hop)) return plain(hop).slice(0, 100)
  }
  // Every hop was one of our proxies: the request started at a proxy, so that is who it is.
  return input.remote
}

/**
 * The key a sign-in limit counts an address under. One IPv6 host usually holds a whole /64 and picks a fresh address in
 * it at will, so an IPv6 address counts as its /64; an IPv4 address, or anything that is not an IP address, as itself.
 */
export const limitKey = (address: string): string => {
  const text = plain(address)
  const groups = ipv4Bits(text) === null ? ipv6Groups(text) : null
  return groups === null
    ? text
    : `${groups
        .slice(0, 4)
        .map(group => group.toString(16))
        .join(':')}::/64`
}
