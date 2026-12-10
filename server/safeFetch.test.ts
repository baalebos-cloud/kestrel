import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { isPrivateAddress, readTextCapped, safeFetch, UnsafeUrlError } from './safeFetch.ts';

function isUnsafe(err: unknown): boolean {
  const cause = (err as { cause?: unknown })?.cause;
  return err instanceof UnsafeUrlError || cause instanceof UnsafeUrlError;
}

describe('isPrivateAddress', () => {
  it('blocks loopback, RFC1918, CGNAT, link-local and cloud metadata IPv4', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '100.64.0.1',
      '169.254.169.254',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
    ]) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
  });

  it('blocks private, link-local and IPv4-mapped IPv6', () => {
    for (const ip of [
      '::1',
      '::',
      'fe80::1',
      'fd00::1',
      'fc00::abcd',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe', // 169.254.169.254
      '0:0:0:0:0:ffff:10.0.0.1',
      '64:ff9b::a00:1',
      '[::1]',
    ]) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
  });

  it('allows public addresses', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '140.82.112.3', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
      assert.equal(isPrivateAddress(ip), false, ip);
    }
  });

  it('treats non-IP input as blocked', () => {
    assert.equal(isPrivateAddress('example.com'), true);
  });
});

describe('safeFetch', () => {
  let server: http.Server;
  let port = 0;

  before(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/redirect-to-metadata') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/redirect-to-rebind') {
        res.writeHead(302, { location: `http://rebind.example.com:${port}/ok` });
        res.end();
        return;
      }
      if (req.url === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('x'.repeat(50_000));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('hello');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  after(() => {
    server.close();
  });

  // A resolver that maps every test hostname to the local server.
  const resolver = async () => [{ address: '127.0.0.1', family: 4 }];
  // Policy that treats 127.0.0.1 as "public" for the trusted host only, so the
  // tests can exercise the real network path.
  const allowLoopbackOnly = (address: string) => address !== '127.0.0.1' && isPrivateAddress(address);

  it('refuses a public-looking hostname that resolves to loopback (DNS rebinding)', async () => {
    await assert.rejects(
      safeFetch(`http://rebind.example.com:${port}/ok`, {}, { resolver }),
      (err) => isUnsafe(err)
    );
  });

  it('refuses private IP literals before any connection', async () => {
    await assert.rejects(safeFetch('http://[::ffff:7f00:1]/'), (err) => isUnsafe(err));
    await assert.rejects(safeFetch('http://169.254.169.254/latest/'), (err) => isUnsafe(err));
    await assert.rejects(safeFetch('http://localhost/'), (err) => isUnsafe(err));
  });

  it('fetches when the resolved address is allowed', async () => {
    const res = await safeFetch(`http://trusted.example.com:${port}/ok`, {}, {
      resolver,
      isAddressBlocked: allowLoopbackOnly,
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'hello');
  });

  it('re-validates redirect targets (blocks redirect to metadata IP)', async () => {
    await assert.rejects(
      safeFetch(`http://trusted.example.com:${port}/redirect-to-metadata`, {}, {
        resolver,
        isAddressBlocked: allowLoopbackOnly,
      }),
      (err) => isUnsafe(err)
    );
  });

  it('caps response bodies', async () => {
    const res = await safeFetch(`http://trusted.example.com:${port}/big`, {}, {
      resolver,
      isAddressBlocked: allowLoopbackOnly,
    });
    const text = await readTextCapped(res, 1000);
    assert.equal(text.length, 1000);
  });
});
