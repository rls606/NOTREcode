import { assert, describe, it } from '@effect/vitest'
import { clientAddress, limitKey } from '../src/client-address.ts'

// plans/work/instance-invites.md IF10: the sign-in throttles key on the client's address, and `trustedProxies` decides
// whose `X-Forwarded-For` is believed.
describe('the address a sign-in is counted under', () => {
  it('is the socket peer when no proxy is trusted, whatever header the browser sends', () => {
    assert.strictEqual(clientAddress({ remote: '203.0.113.9', forwardedFor: '198.51.100.1', trustedProxies: [] }), '203.0.113.9')
  })

  it('ignores a spoofed header from a peer that is not a trusted proxy', () => {
    assert.strictEqual(clientAddress({ remote: '203.0.113.9', forwardedFor: '198.51.100.1', trustedProxies: ['127.0.0.1'] }), '203.0.113.9')
  })

  it('believes the hop a trusted proxy appended', () => {
    assert.strictEqual(clientAddress({ remote: '127.0.0.1', forwardedFor: '198.51.100.7', trustedProxies: ['127.0.0.1'] }), '198.51.100.7')
  })

  it('takes the right-most untrusted hop, so a browser cannot choose its address by writing the header itself', () => {
    assert.strictEqual(
      clientAddress({ remote: '127.0.0.1', forwardedFor: '1.2.3.4, 198.51.100.7, 10.0.0.2', trustedProxies: ['127.0.0.1', '10.0.0.2'] }),
      '198.51.100.7',
    )
  })

  it('reads a dual-stack peer as its IPv4 address', () => {
    assert.strictEqual(clientAddress({ remote: '::ffff:127.0.0.1', forwardedFor: '198.51.100.7', trustedProxies: ['127.0.0.1'] }), '198.51.100.7')
  })

  it('stays the proxy when the trusted proxy forwarded no header, or only proxy hops', () => {
    assert.strictEqual(clientAddress({ remote: '127.0.0.1', forwardedFor: undefined, trustedProxies: ['127.0.0.1'] }), '127.0.0.1')
    assert.strictEqual(clientAddress({ remote: '127.0.0.1', forwardedFor: ' , 127.0.0.1', trustedProxies: ['127.0.0.1'] }), '127.0.0.1')
  })

  it('is unknown when the transport knows no peer', () => {
    assert.isNull(clientAddress({ remote: null, forwardedFor: '198.51.100.7', trustedProxies: ['127.0.0.1'] }))
  })

  it('trusts a proxy named by a range, in IPv4 and IPv6 (security review of c0851749, item 6)', () => {
    assert.strictEqual(clientAddress({ remote: '10.1.2.3', forwardedFor: '198.51.100.7', trustedProxies: ['10.0.0.0/8'] }), '198.51.100.7')
    assert.strictEqual(clientAddress({ remote: 'fd00::5', forwardedFor: '198.51.100.7', trustedProxies: ['fd00::/8'] }), '198.51.100.7')
    assert.strictEqual(clientAddress({ remote: '11.0.0.1', forwardedFor: '198.51.100.7', trustedProxies: ['10.0.0.0/8'] }), '11.0.0.1')
    assert.strictEqual(
      clientAddress({ remote: '10.0.0.1', forwardedFor: '198.51.100.7, 10.9.9.9', trustedProxies: ['10.0.0.0/8'] }),
      '198.51.100.7',
    )
  })

  it('reads a hop without its port or brackets, so a port never makes a fresh budget (review item 6)', () => {
    assert.strictEqual(clientAddress({ remote: '127.0.0.1', forwardedFor: '198.51.100.7:51234', trustedProxies: ['127.0.0.1'] }), '198.51.100.7')
    assert.strictEqual(clientAddress({ remote: '127.0.0.1', forwardedFor: '[2001:DB8::1]:443', trustedProxies: ['127.0.0.1'] }), '2001:db8::1')
  })
})

describe('the key a sign-in limit counts an address under (review item 6)', () => {
  it('is the /64 of an IPv6 address, however it is written', () => {
    assert.strictEqual(limitKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64')
    assert.strictEqual(limitKey('2001:0db8:0001:0002:ffff:ffff:ffff:ffff'), '2001:db8:1:2::/64')
    assert.strictEqual(limitKey('[2001:db8:1:2::9]:443'), '2001:db8:1:2::/64')
    assert.strictEqual(limitKey('::1'), '0:0:0:0::/64')
  })

  it('is the address itself for IPv4, a dual-stack IPv4 and anything that is not an address', () => {
    assert.strictEqual(limitKey('203.0.113.9'), '203.0.113.9')
    assert.strictEqual(limitKey('::ffff:203.0.113.9'), '203.0.113.9')
    assert.strictEqual(limitKey('unknown'), 'unknown')
  })
})
