import { createConnection, createServer, type Socket } from 'node:net';
import { chmodSync, readFileSync, existsSync, lstatSync, unlinkSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createDesktopStore } from '../desktop/store.js';
import { loadDesktopConfig, parseDesktopConfig } from '../desktop/config.js';

export function startGateway(socketPath: string, credentialFile: string, assetFile?: string) {
  const credentials: Record<string, string> = JSON.parse(readFileSync(credentialFile, 'utf8'));
  if (!Object.keys(credentials).length || Object.values(credentials).some(s => typeof s !== 'string' || s.length < 32)) throw Error('Invalid processor credentials');
  const clients = new Set<Socket>();
  const server = createServer(socket => {
    clients.add(socket); let buffer = '', processor: string | undefined; let pending = Promise.resolve(); let queued = 0;
    socket.on('close', () => clients.delete(socket)); socket.on('error', () => socket.destroy());
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk; if (Buffer.byteLength(buffer) > 262144) { socket.destroy(); return; }
      while (buffer.includes('\n')) {
        const index = buffer.indexOf('\n'), line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        if (++queued > 32) { socket.destroy(); return; }
        pending = pending.then(() => {
          queued--;
          let id: unknown = null;
          try {
            const request = JSON.parse(line); id = request.id ?? null;
            if (request.protocolVersion !== 1) throw Error('UNSUPPORTED_VERSION');
            const a = request.params ?? {}; let result: unknown;
            if (request.method === 'session.open') {
              const expected = credentials[a.processorId];
              const supplied = typeof a.token === 'string' ? a.token : '';
              if (!expected || Buffer.byteLength(expected) !== Buffer.byteLength(supplied) || !timingSafeEqual(Buffer.from(expected), Buffer.from(supplied))) throw Error('UNAUTHORIZED');
              processor = a.processorId; result = { authenticated: true };
            } else {
              if (!processor) throw Error('UNAUTHORIZED');
              if (!['events.claim', 'events.ack', 'events.renew', 'rooms.get', 'rooms.members', 'members.familiarity', 'capabilities.describe', 'history.read', 'commands.submit', 'commands.get'].includes(request.method)) throw Error('UNKNOWN_METHOD');
              let config = loadDesktopConfig();
              if(assetFile && (request.method==='capabilities.describe'||request.method==='commands.submit'&&a.action?.type==='message.sendAsset')){
                config=parseDesktopConfig({...config,processorAssets:JSON.parse(readFileSync(assetFile,'utf8'))});
              }
              const store = createDesktopStore(config);
              if (a.accountId !== undefined && a.accountId !== config.accountId) throw Error('ROOM_NOT_ASSIGNED');
              result = request.method === 'commands.submit' ? store.processorSend(processor, a) : store.processorCall(processor, request.method, a);
            }
            if (!socket.destroyed) socket.write(JSON.stringify({ protocolVersion: 1, id, result }) + '\n');
          } catch (error) { if (!socket.destroyed) socket.write(JSON.stringify({ protocolVersion: 1, id, error: { code: error instanceof Error ? error.message : 'INTERNAL_ERROR' } }) + '\n'); }
        });
      }
    });
  });
  const listen = () => server.listen(socketPath, () => chmodSync(socketPath, 0o600));
  if (existsSync(socketPath)) {
    if (!lstatSync(socketPath).isSocket()) throw Error('Socket path is occupied');
    const probe = createConnection(socketPath);
    probe.setTimeout(1000, () => { probe.destroy(); server.emit('error', Error('Socket probe timed out')); });
    probe.once('connect', () => { probe.destroy(); server.emit('error', Error('Gateway is already listening')); });
    probe.once('error', (error: NodeJS.ErrnoException) => {
      probe.destroy();
      if (error.code !== 'ECONNREFUSED') { server.emit('error', error); return; }
      unlinkSync(socketPath); listen();
    });
  } else listen();
  return { server, close: () => { for (const client of clients) client.destroy(); server.close(() => { if (existsSync(socketPath)) unlinkSync(socketPath); }); } };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [socket, credentials, assets] = process.argv.slice(2); if (!socket || !credentials) throw Error('Usage: server SOCKET CREDENTIAL_FILE [ASSET_REGISTRY]');
  const gateway = startGateway(socket, credentials, assets);
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => gateway.close());
}
