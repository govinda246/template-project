import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import test from 'node:test';
import {
  createEgressProxy,
  createFrontendProxy,
  createPublicLookup,
  isAllowedFrontendHost,
  isAllowed,
  isPublicAddress,
  parseAllowlist,
  parseClientHello,
  parseConnectTarget,
} from './egress-proxy.mjs';
import { connect } from 'node:net';
import { request as httpRequest } from 'node:http';
import { connect as tlsConnect } from 'node:tls';

test('only accepts local frontend hosts', () => {
  assert.equal(isAllowedFrontendHost('localhost:3000'), true);
  assert.equal(isAllowedFrontendHost('127.0.0.1:3000'), true);
  assert.equal(isAllowedFrontendHost('[::1]:3000'), true);
  assert.equal(isAllowedFrontendHost('devcontainer:3000'), true);
  assert.equal(isAllowedFrontendHost('attacker.example:3000'), false);
  assert.equal(isAllowedFrontendHost('localhost.attacker.example'), false);
  assert.equal(isAllowedFrontendHost(undefined), false);
});

test('parses comments and normalizes exact hostnames', () => {
  assert.deepEqual(
    [...parseAllowlist('# comment\nGitHub.COM\n\nregistry.npmjs.org\n')],
    ['github.com', 'registry.npmjs.org'],
  );
});

test('only permits exact allowlisted HTTPS destinations', () => {
  const allowed = new Set(['github.com']);
  assert.equal(isAllowed({ hostname: 'github.com', port: 443 }, allowed), true);
  assert.equal(isAllowed({ hostname: 'evil.github.com', port: 443 }, allowed), false);
  assert.equal(isAllowed({ hostname: 'github.com', port: 80 }, allowed), false);
  assert.equal(isAllowed({ hostname: '127.0.0.1', port: 443 }, allowed), false);
});

test('rejects malformed CONNECT targets', () => {
  assert.equal(parseConnectTarget({ url: 'https://github.com:443' }), null);
  assert.equal(parseConnectTarget({ url: 'github.com:0' }), null);
  assert.equal(parseConnectTarget({ url: 'github.com:not-a-port' }), null);
});

test('rejects unsupported methods and non-HTTPS ports', async () => {
  const upstream = createTcpServer((socket) => socket.end('upstream'));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  const proxy = createEgressProxy(new Set(['127.0.0.1']));
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');

  try {
    const upstreamAddress = upstream.address();
    const proxyAddress = proxy.address();
    assert.ok(upstreamAddress && typeof upstreamAddress === 'object');
    assert.ok(proxyAddress && typeof proxyAddress === 'object');

    const httpResponse = await fetch(`http://127.0.0.1:${proxyAddress.port}/`);
    assert.equal(httpResponse.status, 405);

    assert.equal(
      isAllowed(
        { hostname: '127.0.0.1', port: upstreamAddress.port },
        new Set(['127.0.0.1']),
      ),
      false,
    );
  } finally {
    proxy.close();
    upstream.close();
    await Promise.all([once(proxy, 'close'), once(upstream, 'close')]);
  }
});

// Node自身のTLS clientでCONNECT tunnelを使い、proxyが中継したbyte列を観測する。
async function tunnelTls(servername, payload) {
  const received = [];
  const upstream = createTcpServer((socket) => {
    socket.on('data', (chunk) => received.push(chunk));
    socket.on('error', () => {});
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  const warnings = [];
  const proxy = createEgressProxy(
    new Set(['github.com']),
    { warn: (message) => warnings.push(message), error() {} },
    {
      connectUpstream: () => connect(upstream.address().port, '127.0.0.1'),
      helloTimeoutMs: 500,
    },
  );
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');

  const client = connect(proxy.address().port, '127.0.0.1');
  client.on('error', () => {});
  try {
    client.write('CONNECT github.com:443 HTTP/1.1\r\nHost: github.com:443\r\n\r\n');
    await once(client, 'data');
    let tlsClient;
    if (payload) {
      client.write(payload);
    } else {
      tlsClient = tlsConnect({ socket: client, servername });
      tlsClient.on('error', () => {});
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    tlsClient?.destroy();
    return { warnings, forwarded: Buffer.concat(received) };
  } finally {
    client.destroy();
    proxy.close();
    upstream.close();
    await Promise.all([once(proxy, 'close'), once(upstream, 'close')]);
  }
}

test('forwards a tunnel only when the TLS SNI matches the CONNECT host', async () => {
  const accepted = await tunnelTls('github.com');
  assert.deepEqual(accepted.warnings, []);
  assert.equal(parseClientHello(accepted.forwarded).serverName, 'github.com');

  const mismatched = await tunnelTls('attacker.example');
  assert.equal(mismatched.forwarded.length, 0);
  assert.deepEqual(mismatched.warnings, [
    'egress-proxy: 403 denied TLS github.com:443 (SNI mismatch)',
  ]);
});

test('blocks non-TLS data through an allowed tunnel', async () => {
  const result = await tunnelTls('github.com', 'SSH-2.0-exfiltration\r\n');

  assert.equal(result.forwarded.length, 0);
  assert.match(result.warnings[0], /\(not TLS\)$/u);
});

test('reassembles a ClientHello split across TLS records', async () => {
  const { forwarded } = await tunnelTls('github.com');
  const handshake = forwarded.subarray(5, 5 + forwarded.readUInt16BE(3));
  const record = (fragment) => {
    const header = Buffer.from([0x16, 0x03, 0x01, 0, 0]);
    header.writeUInt16BE(fragment.length, 3);
    return Buffer.concat([header, fragment]);
  };
  const split = Buffer.concat([
    record(handshake.subarray(0, 40)),
    record(handshake.subarray(40)),
  ]);

  assert.equal(parseClientHello(split).serverName, 'github.com');
  assert.equal(parseClientHello(split.subarray(0, 50)).incomplete, true);
  assert.ok(parseClientHello(record(Buffer.from([1, 0, 0, 2, 3, 3]))).error);
});

test('refuses allowlisted names that resolve to non-public addresses', async () => {
  for (const address of [
    '127.0.0.1',
    '10.0.0.5',
    '169.254.169.254',
    '172.18.0.2',
    '::1',
    '::ffff:192.168.0.1',
    'fd00::1',
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress('140.82.112.3'), true);

  const lookup = createPublicLookup((_hostname, _options, callback) =>
    callback(null, [
      { address: '140.82.112.3', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]),
  );
  const error = await new Promise((resolve) => lookup('github.com', {}, resolve));
  assert.match(error.message, /non-public/u);
});

test('logs denied CONNECT destinations', async () => {
  const warnings = [];
  const proxy = createEgressProxy(new Set(['github.com']), {
    warn(message) {
      warnings.push(message);
    },
    error() {},
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');

  try {
    const proxyAddress = proxy.address();
    assert.ok(proxyAddress && typeof proxyAddress === 'object');

    const client = connect(proxyAddress.port, '127.0.0.1');
    client.write('CONNECT api.example.com:443 HTTP/1.1\r\nHost: api.example.com\r\n\r\n');
    const response = await once(client, 'data');

    assert.match(response[0].toString(), /^HTTP\/1\.1 403 Forbidden/u);
    assert.deepEqual(warnings, [
      'egress-proxy: 403 denied CONNECT api.example.com:443',
    ]);
  } finally {
    proxy.close();
    await once(proxy, 'close');
  }
});

test('does not throw when a CONNECT client resets', async () => {
  const errors = [];
  const proxy = createEgressProxy(new Set(['github.com']), {
    warn() {},
    error(message) {
      errors.push(message);
    },
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');

  try {
    const proxyAddress = proxy.address();
    assert.ok(proxyAddress && typeof proxyAddress === 'object');

    const client = connect(proxyAddress.port, '127.0.0.1');
    client.on('error', () => {});
    client.write(
      'CONNECT github.com:443 HTTP/1.1\r\nHost: github.com\r\n\r\n',
    );
    client.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(proxy.listening, true);
  } finally {
    proxy.close();
    await once(proxy, 'close');
  }
});

test('forwards frontend requests to the selected internal host', async () => {
  const upstream = createHttpServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end(`${request.headers.host}:${request.url}`);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress === 'object');

  const frontend = createFrontendProxy('127.0.0.1', upstreamAddress.port);
  frontend.listen(0, '127.0.0.1');
  await once(frontend, 'listening');

  try {
    const frontendAddress = frontend.address();
    assert.ok(frontendAddress && typeof frontendAddress === 'object');
    const response = await new Promise((resolve, reject) => {
      const request = httpRequest(
        {
          hostname: '127.0.0.1',
          port: frontendAddress.port,
          path: '/game?mode=test',
          headers: { host: `localhost:${frontendAddress.port}` },
        },
        resolve,
      );
      request.on('error', reject);
      request.end();
    });
    let responseBody = '';
    for await (const chunk of response) {
      responseBody += chunk;
    }
    assert.equal(response.statusCode, 200);
    assert.equal(
      responseBody,
      `localhost:${frontendAddress.port}:/game?mode=test`,
    );
  } finally {
    frontend.close();
    upstream.close();
    await Promise.all([once(frontend, 'close'), once(upstream, 'close')]);
  }
});

test('rejects DNS rebinding hosts before forwarding', async () => {
  let forwarded = false;
  const upstream = createHttpServer((_request, response) => {
    forwarded = true;
    response.end('unexpected');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress === 'object');

  const frontend = createFrontendProxy('127.0.0.1', upstreamAddress.port);
  frontend.listen(0, '127.0.0.1');
  await once(frontend, 'listening');

  try {
    const frontendAddress = frontend.address();
    assert.ok(frontendAddress && typeof frontendAddress === 'object');
    const response = await new Promise((resolve, reject) => {
      const request = httpRequest(
        {
          hostname: '127.0.0.1',
          port: frontendAddress.port,
          headers: { host: 'attacker.example' },
        },
        resolve,
      );
      request.on('error', reject);
      request.end();
    });
    response.resume();
    await once(response, 'end');
    assert.equal(response.statusCode, 421);
    assert.equal(forwarded, false);
  } finally {
    frontend.close();
    upstream.close();
    await Promise.all([once(frontend, 'close'), once(upstream, 'close')]);
  }
});
