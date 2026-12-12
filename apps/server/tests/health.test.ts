import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import { createApiServer, loadApiConfig } from '../src/index.js';

describe('loadApiConfig', () => {
  it('memakai SERVER_PORT dan SERVER_HOST dari environment', () => {
    const config = loadApiConfig({ SERVER_PORT: '4321', SERVER_HOST: '0.0.0.0' });
    assert.equal(config.port, 4321);
    assert.equal(config.host, '0.0.0.0');
  });

  it('jatuh ke PORT bila SERVER_PORT tidak ada', () => {
    assert.equal(loadApiConfig({ PORT: '5555' }).port, 5555);
  });

  it('memakai default saat nilai tidak sah, bukan NaN', () => {
    for (const bad of ['', 'abc', '-1', '3.5', '3000abc', '70000']) {
      const config = loadApiConfig({ SERVER_PORT: bad });
      assert.equal(config.port, 3000, `SERVER_PORT=${bad}`);
    }
    assert.equal(loadApiConfig({}).host, '127.0.0.1');
  });

  it('menerima 0 sebagai "OS pilih port bebas"', () => {
    assert.equal(loadApiConfig({ SERVER_PORT: '0' }).port, 0);
  });
});

describe('GET /health', () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    // Port 0: OS memilih port bebas, jadi tes tidak bentrok dengan apa pun.
    server = createApiServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${String(address.port)}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it('mengembalikan 200 dengan status "ok"', async () => {
    const response = await fetch(`${baseUrl}/health`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    assert.equal(response.headers.get('cache-control'), 'no-store');

    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body['status'], 'ok');
    assert.equal(typeof body['release'], 'string');
    assert.equal(typeof body['version'], 'string');
    assert.equal(typeof body['uptimeSeconds'], 'number');
  });

  it('melayani /healthz sebagai alias', async () => {
    const response = await fetch(`${baseUrl}/healthz`);
    assert.equal(response.status, 200);
  });

  it('mengembalikan 404 JSON untuk rute yang tidak ada', async () => {
    const response = await fetch(`${baseUrl}/tidak-ada`);
    assert.equal(response.status, 404);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body['error'], 'NOT_FOUND');
  });

  it('menolak metode selain GET pada /health', async () => {
    const response = await fetch(`${baseUrl}/health`, { method: 'POST' });
    assert.equal(response.status, 404);
  });
});
