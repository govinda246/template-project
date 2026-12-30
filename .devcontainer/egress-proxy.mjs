import { createServer, request as httpRequest } from 'node:http';
import { lookup } from 'node:dns';
import { readFileSync } from 'node:fs';
import { BlockList, connect, isIP } from 'node:net';
import { fileURLToPath } from 'node:url';

const DEFAULT_ALLOWLIST_PATH = fileURLToPath(
  new URL('./egress-allowlist.txt', import.meta.url),
);
const FRONTEND_HOSTS = new Set([
  '127.0.0.1',
  '[::1]',
  'devcontainer',
  'localhost',
]);
const MAX_CLIENT_HELLO_BYTES = 64 * 1024;
const MAX_CONNECTIONS = 256;

// 許可hostnameのDNS応答が差し替えられても、内部networkやmetadata endpointへ到達させない。
const NON_PUBLIC_ADDRESSES = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) {
  NON_PUBLIC_ADDRESSES.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
]) {
  NON_PUBLIC_ADDRESSES.addSubnet(network, prefix, 'ipv6');
}

export function isPublicAddress(address) {
  const family = isIP(address);
  return (
    family !== 0 &&
    !NON_PUBLIC_ADDRESSES.check(address, family === 6 ? 'ipv6' : 'ipv4')
  );
}

export function createPublicLookup(resolve = lookup) {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) {
        callback(error);
        return;
      }
      if (
        addresses.length === 0 ||
        !addresses.every(({ address }) => isPublicAddress(address))
      ) {
        callback(new Error(`${hostname} resolved to a non-public address`));
        return;
      }
      if (options.all) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0].address, addresses[0].family);
      }
    });
  };
}

function serverNameFromHello(body) {
  // version(2) + random(32)の後に、長さ付きのsession_id、cipher_suites、compressionが続く。
  let offset = 34;
  for (const lengthBytes of [1, 2, 1]) {
    offset += lengthBytes + body.readUIntBE(offset, lengthBytes);
  }
  const end = offset + 2 + body.readUInt16BE(offset);
  if (end !== body.length) {
    throw new Error('invalid extensions length');
  }
  offset += 2;

  let serverName;
  while (offset < end) {
    const type = body.readUInt16BE(offset);
    const size = body.readUInt16BE(offset + 2);
    offset += 4;
    if (offset + size > end) {
      throw new Error('invalid extension');
    }
    if (type === 0) {
      const extension = body.subarray(offset, offset + size);
      if (
        serverName !== undefined ||
        extension.readUInt16BE(0) !== size - 2 ||
        extension[2] !== 0 ||
        extension.readUInt16BE(3) !== size - 5
      ) {
        throw new Error('invalid server_name');
      }
      serverName = extension.toString('ascii', 5).toLowerCase();
    }
    offset += size;
  }
  return serverName;
}

export function parseClientHello(data) {
  const fragments = [];
  let collected = 0;
  let offset = 0;
  try {
    // ClientHelloは複数のTLS recordに分割されることがある。
    for (;;) {
      if (collected >= 4) {
        const handshake = Buffer.concat(fragments, collected);
        if (handshake[0] !== 1) {
          return { error: 'not a ClientHello' };
        }
        const length = handshake.readUIntBE(1, 3);
        if (collected >= length + 4) {
          const serverName = serverNameFromHello(handshake.subarray(4, length + 4));
          return serverName ? { serverName } : { error: 'missing SNI' };
        }
      }
      if (offset < data.length && data[offset] !== 0x16) {
        return { error: 'not TLS' };
      }
      if (offset + 5 > data.length) {
        return { incomplete: true };
      }
      const size = data.readUInt16BE(offset + 3);
      if (data[offset + 1] !== 3 || size === 0 || size > 16_384) {
        return { error: 'invalid TLS record' };
      }
      if (offset + 5 + size > data.length) {
        return { incomplete: true };
      }
      fragments.push(data.subarray(offset + 5, offset + 5 + size));
      collected += size;
      offset += 5 + size;
    }
  } catch {
    return { error: 'malformed ClientHello' };
  }
}

// CONNECT先と同じSNIを持つTLSだけを通し、平文や別hostへのtunnel流用を防ぐ。
function requireMatchingClientHello(
  socket,
  head,
  hostname,
  timeoutMs,
  { accept, reject },
) {
  let buffered = head;
  const finish = (reason) => {
    clearTimeout(timeout);
    socket.off('data', onData);
    socket.off('end', onEnd);
    socket.off('close', onClose);
    if (reason) {
      reject(reason);
    } else {
      accept(buffered);
    }
  };
  const inspect = () => {
    const result = parseClientHello(buffered);
    if (result.incomplete && buffered.length <= MAX_CLIENT_HELLO_BYTES) {
      return;
    }
    if (result.serverName === hostname) {
      finish();
      return;
    }
    finish(result.error ?? (result.serverName ? 'SNI mismatch' : 'ClientHello too large'));
  };
  const onData = (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    inspect();
  };
  const onClose = () => clearTimeout(timeout);
  // half-openのまま残さないよう、ClientHello前に送信を終えたclientは切断する。
  const onEnd = () => socket.destroy();
  const timeout = setTimeout(() => finish('ClientHello timeout'), timeoutMs);
  socket.on('data', onData);
  socket.once('end', onEnd);
  socket.once('close', onClose);
  if (buffered.length > 0) {
    inspect();
  }
}

export function parseAllowlist(contents) {
  return new Set(
    contents
      .split(/\r?\n/u)
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line && !line.startsWith('#')),
  );
}

export function parseConnectTarget(request) {
  const match = /^([a-z0-9.-]+):(\d+)$/iu.exec(request.url ?? '');
  if (!match) {
    return null;
  }

  const port = Number.parseInt(match[2], 10);
  if (port < 1 || port > 65_535) {
    return null;
  }

  return { hostname: match[1].toLowerCase(), port };
}

export function isAllowed(target, allowedHosts) {
  // hostnameは完全一致、portは443だけ。サブドメインや平文HTTPを暗黙許可しない。
  return target.port === 443 && allowedHosts.has(target.hostname);
}

export function isAllowedFrontendHost(value) {
  if (typeof value !== 'string' || value.length > 255) {
    return false;
  }

  try {
    const parsed = new URL(`http://${value}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return false;
    }
    return FRONTEND_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function createEgressProxy(
  allowedHosts,
  logger = console,
  {
    connectUpstream = ({ hostname, port }) =>
      connect({ host: hostname, port, lookup: createPublicLookup() }),
    helloTimeoutMs = 10_000,
  } = {},
) {
  const server = createServer((_request, response) => {
    // 通常HTTPではforward proxyとして働かず、HTTPS CONNECTだけを受け付ける。
    response.writeHead(405, { connection: 'close' });
    response.end('Only HTTPS CONNECT requests are allowed.\n');
  });
  server.maxConnections = MAX_CONNECTIONS;

  server.on('connect', (request, clientSocket, head) => {
    const target = parseConnectTarget(request);
    if (!target || !isAllowed(target, allowedHosts)) {
      const destination = target
        ? `${target.hostname}:${target.port}`
        : request.url ?? '<malformed>';
      logger.warn(`egress-proxy: 403 denied CONNECT ${destination}`);
      clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }

    // 許可済みhostnameへのTLSトンネル。内容は復号・検査しないため内容安全性は保証しない。
    const destination = `${target.hostname}:${target.port}`;
    const upstream = connectUpstream(target);
    let established = false;
    const connectTimeout = setTimeout(() => {
      upstream.destroy(new Error('Upstream connection timed out'));
    }, 10_000);

    upstream.once('connect', () => {
      clearTimeout(connectTimeout);
      established = true;
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      requireMatchingClientHello(clientSocket, head, target.hostname, helloTimeoutMs, {
        accept(hello) {
          upstream.write(hello);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
          // 転送量を残し、不自然な大量送信を後から追跡できるようにする。
          upstream.once('close', () => {
            logger.info?.(
              `egress-proxy: closed ${destination} sent=${upstream.bytesWritten} received=${upstream.bytesRead}`,
            );
          });
        },
        reject(reason) {
          logger.warn(`egress-proxy: 403 denied TLS ${destination} (${reason})`);
          clientSocket.destroy();
          upstream.destroy();
        },
      });
    });

    upstream.on('error', (error) => {
      clearTimeout(connectTimeout);
      if (
        clientSocket.destroyed ||
        error.code === 'ECONNRESET'
      ) {
        return;
      }
      logger.error(
        `egress-proxy: 502 upstream failure for ${destination}: ${error.message}`,
      );
      if (established) {
        clientSocket.destroy();
      } else {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      }
    });
    clientSocket.on('error', () => upstream.destroy());
    clientSocket.on('close', () => upstream.destroy());
  });

  server.on('clientError', (_error, socket) => {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });

  return server;
}

export function createFrontendProxy(hostname, port) {
  // ブラウザーからの3000番をsandbox内Viteへ中継する。外部公開先とは別の入口。
  const server = createServer((request, response) => {
    if (!isAllowedFrontendHost(request.headers.host)) {
      response.writeHead(421, { connection: 'close' });
      response.end('Misdirected Request\n');
      return;
    }

    const upstream = httpRequest(
      {
        hostname,
        port,
        method: request.method,
        path: request.url,
        headers: request.headers,
      },
      (upstreamResponse) => {
        response.writeHead(
          upstreamResponse.statusCode ?? 502,
          upstreamResponse.headers,
        );
        upstreamResponse.pipe(response);
      },
    );

    upstream.on('error', () => {
      if (!response.headersSent) {
        response.writeHead(502, { connection: 'close' });
      }
      response.end('Development server is unavailable.\n');
    });
    request.pipe(upstream);
  });

  server.on('upgrade', (request, clientSocket, head) => {
    if (!isAllowedFrontendHost(request.headers.host)) {
      clientSocket.end('HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\n\r\n');
      return;
    }

    const upstream = connect(port, hostname);
    upstream.once('connect', () => {
      const headers = request.headers;
      upstream.write(
        `${request.method} ${request.url} HTTP/${request.httpVersion}\r\n`,
      );
      for (const [name, value] of Object.entries(headers)) {
        if (value !== undefined) {
          upstream.write(`${name}: ${Array.isArray(value) ? value.join(', ') : value}\r\n`);
        }
      }
      upstream.write('\r\n');
      if (head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.end());
    clientSocket.on('error', () => upstream.destroy());
    clientSocket.on('close', () => upstream.destroy());
  });

  return server;
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const allowlistPath = process.env.ALLOWLIST_FILE ?? DEFAULT_ALLOWLIST_PATH;
  const allowedHosts = parseAllowlist(readFileSync(allowlistPath, 'utf8'));
  if (allowedHosts.size === 0) {
    // 空のallowlistを「全許可」と解釈しない。
    throw new Error(`Refusing to start with an empty allowlist: ${allowlistPath}`);
  }

  const server = createEgressProxy(allowedHosts);
  server.listen(3128, '0.0.0.0', () => {
    console.log(`Egress proxy listening with ${allowedHosts.size} allowed hosts`);
  });

  const frontendTarget = process.env.FRONTEND_PROXY_TARGET;
  if (frontendTarget) {
    const frontendPort = Number.parseInt(
      process.env.FRONTEND_PROXY_PORT ?? '3000',
      10,
    );
    const frontendProxy = createFrontendProxy(frontendTarget, frontendPort);
    frontendProxy.listen(3000, '0.0.0.0', () => {
      console.log(`Frontend proxy listening for ${frontendTarget}:${frontendPort}`);
    });
  }
}
