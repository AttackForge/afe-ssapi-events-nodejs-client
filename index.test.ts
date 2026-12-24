import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';

/* Runs index.ts as a child process against a local mock of the Events API. */
/* The made-up events reach notification(), so any integration code there runs on them. */

const API_KEY = 'test-key';
const FROM = '2026-01-01T00:00:00.000Z';
const OPTIONS = { timeout: 15000 };

let certificates: string;
let certificate: string;
let key: string;

/* The client always connects using TLS, so create a throwaway certificate for it to trust */
before(() => {
  certificates = fs.mkdtempSync(path.join(os.tmpdir(), 'ssapi-events-cert-'));
  certificate = path.join(certificates, 'cert.pem');
  key = path.join(certificates, 'key.pem');

  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    '-keyout', key, '-out', certificate
  ], { stdio: 'pipe' });
});

after(() => {
  fs.rmSync(certificates, { recursive: true, force: true });
});

test('sends the API key and subscribes to the events', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t);
  const { request, subscription } = await acceptSubscription(server, signal);

  assert.equal(request.url, '/api/ss/events');
  assert.equal(request.headers['x-ssapi-key'], API_KEY);

  assert.equal(subscription.jsonrpc, '2.0');
  assert.equal(subscription.method, 'subscribe');
  assert.deepEqual(subscription.params, {
    events: ['vulnerability-created', 'vulnerability-updated'],
    from: FROM
  });

  await waitForOutput('Subscribed to the following events:');
});

test('answers a heartbeat', OPTIONS, async (t) => {
  const { server, signal } = await start(t);
  const { socket } = await acceptSubscription(server, signal);

  const reply = nextMessage(socket, signal);
  socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'heartbeat', id: 'heartbeat-1' }));
  const { jsonrpc, id, result } = await reply;

  assert.equal(jsonrpc, '2.0');
  assert.equal(id, 'heartbeat-1');
  assert.equal(new Date(result).toISOString(), result);
});

/* Relies on notification() printing the event */
test('delivers an event to notification()', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t);
  const { socket } = await acceptSubscription(server, signal);

  const params = { timestamp: '2026-01-02T03:04:05.678Z', vulnerability: { id: 'example' } };
  sendEvent(socket, params);

  await waitForOutput('method: vulnerability-created\n');
  await waitForOutput(JSON.stringify(params, null, '  '));
});

test('reconnects and replays from the last event', OPTIONS, async (t) => {
  const { server, signal, directory } = await start(t);
  const { socket } = await acceptSubscription(server, signal);

  const timestamp = '2026-01-02T03:04:05.678Z';
  sendEvent(socket, { timestamp });

  const reconnected = acceptSubscription(server, signal);
  socket.close();
  const { subscription } = await reconnected;

  assert.equal(subscription.params.from, timestamp);
  assert.equal(fs.readFileSync(path.join(directory, '.replay_timestamp'), 'utf8'), timestamp);
});

test('keeps running when the connection drops while subscribing', OPTIONS, async (t) => {
  const { server, signal } = await start(t);

  const [socket] = await once(server, 'connection', { signal });
  await nextMessage(socket, signal);

  const reconnected = acceptSubscription(server, signal);
  socket.terminate();
  const { socket: newSocket } = await reconnected;

  /* Longer than the client waits for a response to the first subscribe request */
  await setTimeout(5000, undefined, { signal });

  const reply = nextMessage(newSocket, signal);
  newSocket.send(JSON.stringify({ jsonrpc: '2.0', method: 'heartbeat', id: 'heartbeat-1' }));
  assert.equal((await reply).id, 'heartbeat-1');
});

/* Starts the mock server and a client connected to it. Both are stopped when the test ends. */
async function start(t: TestContext) {
  /* The client stores .replay_timestamp in its working directory */
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ssapi-events-'));

  const https = createServer({ cert: fs.readFileSync(certificate), key: fs.readFileSync(key) });
  const server = new WebSocketServer({ server: https });
  https.listen(0, 'localhost');
  await once(https, 'listening');

  const client = spawn(process.execPath, [path.join(import.meta.dirname, 'index.ts')], {
    cwd: directory,
    /* Not the environment of the shell, which can hold credentials for an integration */
    env: {
      NODE_EXTRA_CA_CERTS: certificate,
      HOSTNAME: 'localhost',
      PORT: String((https.address() as AddressInfo).port),
      EVENTS: 'vulnerability-created, vulnerability-updated',
      X_SSAPI_KEY: API_KEY,
      FROM
    },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  const exited = once(client, 'exit');

  /* The client goes first: it writes to the directory and reconnects while it runs */
  t.after(async () => {
    signal.removeEventListener('abort', printOutput);
    client.kill();
    await exited;

    server.clients.forEach(socket => socket.terminate());
    https.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  /* Ends every wait when the test times out or the client exits early */
  const clientExit = new AbortController();
  client.once('exit', (code) => {
    clientExit.abort(new Error(`The client exited with code ${code}`));
  });
  const signal = AbortSignal.any([t.signal, clientExit.signal]);
  signal.addEventListener('abort', printOutput);

  let output = '';
  client.stdout.setEncoding('utf8').on('data', (data) => {
    output += data;
  });

  function printOutput() {
    console.error(`${signal.reason}. Output of the client:\n${output}`);
  }

  async function waitForOutput(text: string) {
    while (!output.includes(text)) {
      await once(client.stdout, 'data', { signal });
    }
  }

  return { server, signal, directory, waitForOutput };
}

/* Waits for a client to connect and subscribe, and confirms the subscription */
async function acceptSubscription(server: WebSocketServer, signal: AbortSignal) {
  const [socket, request] = await once(server, 'connection', { signal });
  const subscription = await nextMessage(socket, signal);

  socket.send(JSON.stringify({
    jsonrpc: '2.0',
    result: subscription.params.events,
    id: subscription.id
  }));

  return { socket: socket as WebSocket, request, subscription };
}

async function nextMessage(socket: WebSocket, signal: AbortSignal) {
  const [data] = await once(socket, 'message', { signal });
  return JSON.parse(data.toString());
}

function sendEvent(socket: WebSocket, params: object) {
  socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'vulnerability-created', params }));
}
