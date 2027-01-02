/**
 * A client reuses an idle keep-alive connection. When serve closes it after
 * node's default 5 s (Bun fires at about 6 s), a request sent at that moment
 * dies with ECONNRESET, which two CI tests hit (GBRA-2421).
 */
import { expect, test } from 'bun:test';
import express from 'express';
import { connect, type AddressInfo } from 'node:net';
import { listenOrRefuse } from '../src/commands/serve-http-listen.ts';

test('a connection idle for 8 seconds still answers the next request', async () => {
  const app = express();
  app.get('/health', (_req, res) => { res.send('ok'); });
  const server = await listenOrRefuse(app, 0, '127.0.0.1');
  const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
  let received = '';
  let closed = false;
  socket.on('data', d => { received += d.toString(); });
  socket.on('close', () => { closed = true; });
  socket.on('error', () => { closed = true; });
  const answers = () => received.split('HTTP/1.1 200').length - 1;
  const request = async (n: number) => {
    socket.write('GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    for (let i = 0; i < 100 && answers() < n && !closed; i++) await Bun.sleep(20);
    return answers();
  };
  try {
    expect(await request(1)).toBe(1);
    await Bun.sleep(8_000);
    expect({ closed, answers: await request(2) }).toEqual({ closed: false, answers: 2 });
  } finally {
    socket.destroy();
    server.close();
  }
}, 30_000);
