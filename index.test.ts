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

  assert.equal(subscription.params.from, timestampBefore(timestamp));
  assert.equal(storedTimestamp(directory), timestampBefore(timestamp));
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

test('saves the timestamp of an event only once it is handled', OPTIONS, async (t) => {
  const { server, signal, directory, waitForOutput } = await start(t, {
    integration: `
      if (params.slow) {
        console.log('slow event started');
        await new Promise(resolve => setTimeout(resolve, 60000));
      }
    `
  });
  const { socket } = await acceptSubscription(server, signal);

  const timestamp = '2026-01-02T00:00:00.001Z';
  sendEvent(socket, { timestamp });
  sendEvent(socket, { timestamp: '2026-01-02T00:00:00.002Z', slow: true });
  sendEvent(socket, { timestamp: '2026-01-02T00:00:00.003Z' });
  await waitForOutput('slow event started');

  /* A heartbeat is answered while an event is being handled */
  const reply = nextMessage(socket, signal);
  socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'heartbeat', id: 'heartbeat-1' }));
  assert.equal((await reply).id, 'heartbeat-1');

  assert.equal(storedTimestamp(directory), timestampBefore(timestamp));
});

test('reconnects and replays an event that notification() failed to handle', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    integration: `
      if (params.fail) {
        throw new Error('Integration failed');
      }
      console.log('handled:', params.timestamp);
    `
  });
  const { socket } = await acceptSubscription(server, signal);

  const handled = '2026-01-02T00:00:00.001Z';
  const failed = '2026-01-02T00:00:00.002Z';
  const later = '2026-01-02T00:00:00.003Z';

  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, { timestamp: handled });
  sendEvent(socket, { timestamp: failed, fail: true });
  sendEvent(socket, { timestamp: later });
  const { socket: newSocket, subscription } = await reconnected;

  assert.equal(subscription.params.from, timestampBefore(handled));

  sendEvent(newSocket, { timestamp: failed });
  sendEvent(newSocket, { timestamp: later });
  const output = await waitForOutput(`handled: ${later}`);

  assert.deepEqual(output.match(/(?<=handled: ).*/g), [handled, failed, later]);
});

test('waits for an event that is still being handled before reconnecting', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    integration: `
      console.log('event started');
      await new Promise(resolve => setTimeout(resolve, 2000));
    `
  });
  const { socket } = await acceptSubscription(server, signal);

  const timestamp = '2026-01-02T00:00:00.001Z';
  sendEvent(socket, { timestamp });
  await waitForOutput('event started');

  const reconnected = acceptSubscription(server, signal);
  socket.terminate();
  await waitForOutput('Waiting for notification() to finish before reconnecting');

  assert.equal((await reconnected).subscription.params.from, timestampBefore(timestamp));
});

test('replays from the first start when no event has been handled', OPTIONS, async (t) => {
  const { server, signal } = await start(t, { from: undefined });
  const { socket, subscription } = await acceptSubscription(server, signal);

  const reconnected = acceptSubscription(server, signal);
  socket.terminate();

  assert.equal((await reconnected).subscription.params.from, subscription.params.from);
});

test('replays from the last handled event when its timestamp cannot be stored', OPTIONS, async (t) => {
  const { server, signal, directory, waitForOutput } = await start(t);
  const { socket } = await acceptSubscription(server, signal);

  /* A directory in place of the file cannot be opened for writing */
  fs.mkdirSync(path.join(directory, '.replay_timestamp'));

  const timestamp = '2026-01-02T00:00:00.001Z';
  sendEvent(socket, { timestamp });
  await waitForOutput(timestamp);

  const reconnected = acceptSubscription(server, signal);
  socket.close();

  assert.equal((await reconnected).subscription.params.from, timestampBefore(timestamp));
});

test('stores FROM as given when an event arrives', OPTIONS, async (t) => {
  const from = '2026-01-01T00:00:00Z';
  const { server, signal, directory } = await start(t, {
    from,
    integration: `throw new Error('Integration failed');`
  });
  const { socket } = await acceptSubscription(server, signal);

  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, { timestamp: '2026-01-02T00:00:00.001Z' });
  await reconnected;

  assert.equal(fs.readFileSync(path.join(directory, '.replay_timestamp'), 'utf8'), from);
});

test('stores where the replay started once storing it succeeds', OPTIONS, async (t) => {
  const { server, signal, directory } = await start(t, {
    integration: `throw new Error('Integration failed');`
  });
  const { socket } = await acceptSubscription(server, signal);

  /* A directory in place of the file cannot be opened for writing */
  const file = path.join(directory, '.replay_timestamp');
  fs.mkdirSync(file);

  const event = { timestamp: '2026-01-02T00:00:00.001Z' };
  let reconnected = acceptSubscription(server, signal);
  sendEvent(socket, event);
  const { socket: newSocket } = await reconnected;

  fs.rmdirSync(file);

  reconnected = acceptSubscription(server, signal);
  sendEvent(newSocket, event);
  await reconnected;

  assert.equal(fs.readFileSync(file, 'utf8'), FROM);
});

test('replays from the timestamp as received when notification() changes it', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    integration: `
      params.timestamp = 'changed';
      console.log('event handled');
    `
  });
  const { socket } = await acceptSubscription(server, signal);

  const timestamp = '2026-01-02T00:00:00.001Z';
  sendEvent(socket, { timestamp });
  await waitForOutput('event handled');

  const reconnected = acceptSubscription(server, signal);
  socket.close();

  assert.equal((await reconnected).subscription.params.from, timestampBefore(timestamp));
});

test('replays from the stored timestamp', OPTIONS, async (t) => {
  const stored = '2026-01-02T00:00:00Z';
  const { server, signal } = await start(t, { stored: `${stored}\n` });
  const { subscription } = await acceptSubscription(server, signal);

  assert.equal(subscription.params.from, stored);
});

test('keeps the stored timestamp when storing a new one fails', OPTIONS, async (t) => {
  const stored = '2026-01-02T00:00:00.001Z';
  const { server, signal, directory } = await start(t, { stored, diskFull: true });
  const { socket } = await acceptSubscription(server, signal);

  const timestamp = '2026-01-02T00:00:00.002Z';
  sendEvent(socket, { timestamp });

  const reconnected = acceptSubscription(server, signal);
  socket.close();

  assert.equal((await reconnected).subscription.params.from, timestampBefore(timestamp));
  assert.equal(fs.readFileSync(path.join(directory, '.replay_timestamp'), 'utf8'), stored);
});

test('replays failed and waiting events that are not later than the last handled one', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    integration: `
      if (params.fail) {
        throw new Error('Integration failed');
      }
      console.log('handled:', params.name);
    `
  });
  const { socket } = await acceptSubscription(server, signal);

  const handled = { timestamp: '2026-01-02T00:00:00.005Z', name: 'handled' };
  const failed = { timestamp: '2026-01-02T00:00:00.005Z', name: 'failed' };
  const waiting = { timestamp: '2026-01-02T00:00:00.003Z', name: 'waiting' };

  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, handled);
  sendEvent(socket, { ...failed, fail: true });
  sendEvent(socket, waiting);
  const { socket: newSocket, subscription } = await reconnected;

  /* The server replays only events later than from */
  assert.equal(subscription.params.from, '2026-01-02T00:00:00.002Z');

  sendEvent(newSocket, waiting);
  sendEvent(newSocket, handled);
  sendEvent(newSocket, failed);
  const output = await waitForOutput('handled: failed');

  assert.deepEqual(output.match(/(?<=handled: ).*/g), ['handled', 'waiting', 'failed']);
});

test('skips every handled event in a replay of more than it remembers', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    maxHandledEvents: 2,
    integration: `
      if (params.fail) {
        throw new Error('Integration failed');
      }
      console.log('handled:', params.name);
    `
  });
  const { socket } = await acceptSubscription(server, signal);

  const timestamp = '2026-01-02T00:00:00.001Z';
  const names = ['1', '2', '3', '4', '5'];

  const reconnected = acceptSubscription(server, signal);
  names.forEach(name => sendEvent(socket, { timestamp, name }));
  sendEvent(socket, { timestamp, name: 'last', fail: true });
  const { socket: newSocket } = await reconnected;

  names.forEach(name => sendEvent(newSocket, { timestamp, name }));
  sendEvent(newSocket, { timestamp, name: 'last' });
  const output = await waitForOutput('handled: last');

  assert.deepEqual(output.match(/(?<=handled: ).*/g), [...names, 'last']);
});

test('handles every equal event that has no timestamp', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    integration: `console.log('handled:', params.name);`
  });
  const { socket } = await acceptSubscription(server, signal);

  sendEvent(socket, { name: 'equal' });
  sendEvent(socket, { name: 'equal' });
  sendEvent(socket, { name: 'last' });
  const output = await waitForOutput('handled: last');

  assert.deepEqual(output.match(/(?<=handled: ).*/g), ['equal', 'equal', 'last']);
});

test('waits longer after each failure of the same event', OPTIONS, async (t) => {
  const { server, signal } = await start(t, {
    integration: `
      if (params.fail) {
        throw new Error('Integration failed');
      }
    `
  });
  let { socket } = await acceptSubscription(server, signal);

  /* Returns how long the client takes to subscribe again */
  async function failEvent(name: string) {
    const reconnected = acceptSubscription(server, signal);
    const started = performance.now();
    sendEvent(socket, { timestamp: '2026-01-02T00:00:00.002Z', name, fail: true });
    ({ socket } = await reconnected);

    return performance.now() - started;
  }

  await failEvent('first');

  /* Another event that succeeds does not shorten the wait */
  sendEvent(socket, { timestamp: '2026-01-02T00:00:00.001Z' });
  assert.ok(await failEvent('first') >= 1900);

  /* Would be 4 seconds if the failures of another event counted */
  assert.ok(await failEvent('second') < 3500);
});

test('waits after a failure when the connection dropped before it', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    integration: `
      console.log('event started');
      await new Promise(resolve => setTimeout(resolve, 2000));
      throw new Error('Integration failed');
    `
  });
  const { socket } = await acceptSubscription(server, signal);

  sendEvent(socket, { timestamp: '2026-01-02T00:00:00.001Z' });
  await waitForOutput('event started');

  const started = performance.now();
  const reconnected = acceptSubscription(server, signal);
  socket.terminate();
  await reconnected;

  /* 2 seconds until the event fails and 1 second after it */
  assert.ok(performance.now() - started >= 2800);
});

/* The first replay position is the time of the client, whose clock can be ahead of the server's */
test('replays a failed event that is earlier than the first start', OPTIONS, async (t) => {
  const { server, signal, directory } = await start(t, {
    from: undefined,
    integration: `throw new Error('Integration failed');`
  });
  const { socket } = await acceptSubscription(server, signal);

  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, { timestamp: '2026-01-02T00:00:00.002Z' });

  /* The server replays only events later than from */
  const from = '2026-01-02T00:00:00.001Z';
  assert.equal((await reconnected).subscription.params.from, from);
  assert.equal(fs.readFileSync(path.join(directory, '.replay_timestamp'), 'utf8'), from);
});

test('stores the timestamp when only the file itself can be written', OPTIONS, async (t) => {
  const { server, signal, directory } = await start(t, { stored: FROM });
  const { socket } = await acceptSubscription(server, signal);

  fs.chmodSync(directory, 0o555);

  try {
    const timestamp = '2026-01-02T00:00:00.001Z';
    sendEvent(socket, { timestamp });

    const reconnected = acceptSubscription(server, signal);
    socket.close();
    await reconnected;

    assert.equal(storedTimestamp(directory), timestampBefore(timestamp));
  }
  finally {
    fs.chmodSync(directory, 0o755);
  }
});

test('stores a timestamp when the stored content is longer', OPTIONS, async (t) => {
  const { server, signal, directory } = await start(t, { stored: `${FROM}\n${'x'.repeat(200)}` });
  const { socket } = await acceptSubscription(server, signal);

  const timestamp = '2026-01-02T00:00:00.001Z';
  sendEvent(socket, { timestamp });

  const reconnected = acceptSubscription(server, signal);
  socket.close();
  await reconnected;

  assert.equal(storedTimestamp(directory), timestampBefore(timestamp));
});

/* A first write that fails leaves the file empty */
test('replays from FROM when the stored timestamp is empty', OPTIONS, async (t) => {
  const { server, signal } = await start(t, { stored: '' });
  const { subscription } = await acceptSubscription(server, signal);

  assert.equal(subscription.params.from, FROM);
});

test('stores the timestamp in the file that a symbolic link points to', OPTIONS, async (t) => {
  const { server, signal, directory } = await start(t);
  const { socket } = await acceptSubscription(server, signal);

  const target = path.join(directory, 'storage', 'timestamp');
  fs.mkdirSync(path.dirname(target));
  fs.symlinkSync(target, path.join(directory, '.replay_timestamp'));

  const timestamp = '2026-01-02T00:00:00.001Z';
  sendEvent(socket, { timestamp });

  const reconnected = acceptSubscription(server, signal);
  socket.close();
  await reconnected;

  assert.equal(storedTimestamp(directory), timestampBefore(timestamp));
  assert.equal(fs.existsSync(target), true);
});

test('receives the other events with the timestamp of the last one after a reconnect', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    integration: `console.log('handled:', params.name);`
  });
  const { socket } = await acceptSubscription(server, signal);

  const timestamp = '2026-01-02T00:00:00.001Z';
  const events = ['1', '2', '3'].map(name => ({ timestamp, name }));

  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, events[0]);
  socket.close();
  const { socket: newSocket, subscription } = await reconnected;

  replayEvents(newSocket, events, subscription.params.from);
  const output = await waitForOutput('handled: 3');

  assert.deepEqual(output.match(/(?<=handled: ).*/g), ['1', '2', '3']);
});

test('receives the other events with the timestamp of the last one after a restart', OPTIONS, async (t) => {
  const integration = `console.log('handled:', params.name);`;
  const timestamp = '2026-01-02T00:00:00.001Z';
  const events = ['1', '2', '3', '4'].map(name => ({ timestamp, name }));

  const first = await start(t, { integration });
  const { socket } = await acceptSubscription(first.server, first.signal);

  /* The client stores the timestamp before it reconnects */
  const reconnected = acceptSubscription(first.server, first.signal);
  sendEvent(socket, events[0]);
  sendEvent(socket, events[1]);
  socket.close();
  await reconnected;

  const stored = fs.readFileSync(path.join(first.directory, '.replay_timestamp'), 'utf8');
  const second = await start(t, { integration, stored });
  const { socket: newSocket, subscription } = await acceptSubscription(second.server, second.signal);

  replayEvents(newSocket, events, subscription.params.from);
  const output = await second.waitForOutput('handled: 4');

  assert.deepEqual(output.match(/(?<=handled: ).*/g), ['3', '4']);
});

test('skips a handled event after two restarts when an earlier one was handled after it', OPTIONS, async (t) => {
  const integration = `console.log('handled:', params.name);`;
  const late = { timestamp: '2026-01-02T00:00:10.000Z', name: 'late' };
  const early = { timestamp: '2026-01-02T00:00:05.000Z', name: 'early' };
  const between = { timestamp: '2026-01-02T00:00:07.000Z', name: 'between' };
  const last = { timestamp: '2026-01-02T00:00:11.000Z', name: 'last' };

  /* Runs a client until it has handled the events, and returns what it stored */
  async function run(events: { timestamp: string }[], stored?: string) {
    const { server, signal, directory } = await start(t, { integration, stored });
    const { socket } = await acceptSubscription(server, signal);

    /* The client stores the events before it reconnects */
    const reconnected = acceptSubscription(server, signal);
    events.forEach(event => sendEvent(socket, event));
    socket.close();
    await reconnected;

    return fs.readFileSync(path.join(directory, '.replay_timestamp'), 'utf8');
  }

  const stored = await run([between], await run([late, early]));
  const { server, signal, waitForOutput } = await start(t, { integration, stored });
  const { socket, subscription } = await acceptSubscription(server, signal);

  replayEvents(socket, [early, between, late, last], subscription.params.from);
  const output = await waitForOutput('handled: last');

  assert.deepEqual(output.match(/(?<=handled: ).*/g), ['last']);
});

/* FROM is used only while no timestamp is stored, so a start that gets no event must not store one */
test('stores the time of the first start only when an event arrives', OPTIONS, async (t) => {
  const { server, signal, directory, waitForOutput } = await start(t, {
    from: undefined,
    integration: `
      console.log('event started');
      await new Promise(resolve => setTimeout(resolve, 60000));
    `
  });
  const { socket, subscription } = await acceptSubscription(server, signal);
  await waitForOutput('Subscribed to the following events:');

  const file = path.join(directory, '.replay_timestamp');
  assert.equal(fs.existsSync(file), false);

  sendEvent(socket, { timestamp: '2099-01-02T00:00:00.001Z' });
  await waitForOutput('event started');

  assert.equal(fs.readFileSync(file, 'utf8'), subscription.params.from);
});

/* Starts the mock server and a client connected to it. Both are stopped when the test ends. */
/* The client is index.ts, or a copy with the given integration code in notification(). */
async function start(t: TestContext, options: {
  integration?: string,
  from?: string,
  stored?: string,
  diskFull?: boolean,
  maxHandledEvents?: number
} = {}) {
  const { integration, from, stored, diskFull, maxHandledEvents } = { from: FROM, ...options };

  /* The client stores .replay_timestamp in its working directory */
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ssapi-events-'));

  if (stored !== undefined) {
    fs.writeFileSync(path.join(directory, '.replay_timestamp'), stored);
  }

  const https = createServer({ cert: fs.readFileSync(certificate), key: fs.readFileSync(key) });
  const server = new WebSocketServer({ server: https });
  https.listen(0, 'localhost');
  await once(https, 'listening');

  const script = integration === undefined
    ? path.join(import.meta.dirname, 'index.ts')
    : copyClient(directory, integration, maxHandledEvents);

  /* A file size limit of 0 lets the client create files but not write to them, as on a full disk */
  const limit = diskFull ? 'ulimit -f 0; ' : '';

  const client = spawn('/bin/sh', ['-c', `${limit}exec "$0" "$1"`, process.execPath, script], {
    cwd: directory,
    /* Not the environment of the shell, which can hold credentials for an integration */
    env: {
      NODE_EXTRA_CA_CERTS: certificate,
      HOSTNAME: 'localhost',
      PORT: String((https.address() as AddressInfo).port),
      EVENTS: 'vulnerability-created, vulnerability-updated',
      X_SSAPI_KEY: API_KEY,
      FROM: from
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

    return output;
  }

  return { server, signal, directory, waitForOutput };
}

/* Writes a copy of index.ts to the directory, with the given code in place of the integration code */
/* and, when given, another MAX_HANDLED_EVENTS */
function copyClient(directory: string, integration: string, maxHandledEvents = 1000) {
  const limit = 'const MAX_HANDLED_EVENTS = 1000;';
  let source = fs.readFileSync(path.join(import.meta.dirname, 'index.ts'), 'utf8');
  assert.ok(source.includes(limit));
  source = source.replace(limit, `const MAX_HANDLED_EVENTS = ${maxHandledEvents};`);

  const notification = /(async function notification\(.*\) \{\n)[^]*?(\n\}\n)/;
  assert.match(source, notification);

  const script = path.join(directory, 'index.mts');
  fs.writeFileSync(script, source.replace(notification, (_, start, end) => start + integration + end));
  fs.symlinkSync(path.join(import.meta.dirname, 'node_modules'), path.join(directory, 'node_modules'));

  return script;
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

/* Sends the events that the server would replay, which are only those later than from */
function replayEvents(socket: WebSocket, events: { timestamp: string }[], from: string) {
  events
    .filter(({ timestamp }) => Date.parse(timestamp) > Date.parse(from))
    .forEach(event => sendEvent(socket, event));
}

/* The client replays from 1 ms before the last event, because the server replays only later events */
function timestampBefore(timestamp: string) {
  return new Date(Date.parse(timestamp) - 1).toISOString();
}

/* Handled events follow the timestamp in the file, each on its own line */
function storedTimestamp(directory: string) {
  return fs.readFileSync(path.join(directory, '.replay_timestamp'), 'utf8').split('\n')[0].trim();
}
