import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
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

  assert.equal(subscription.params.from, overlapBefore(timestamp));
  assert.equal(storedTimestamp(directory), overlapBefore(timestamp));
});

test('connects again when the server does not complete the handshake', OPTIONS, async (t) => {
  const { server, signal } = await start(t, { connectTimeout: 500, integration: '' });

  /* Leaves the first attempt without an answer */
  const { handleUpgrade } = server;
  const attempted = new Promise<void>((resolve) => {
    server.handleUpgrade = () => {
      server.handleUpgrade = handleUpgrade;
      resolve();
    };
  });
  await attempted;

  await acceptSubscription(server, signal);
});

test('exits when the server refuses the connection with 403', OPTIONS, async (t) => {
  const { server, signal } = await start(t);
  await refuseConnection(server, '403 Forbidden');

  if (!signal.aborted) {
    await once(signal, 'abort');
  }

  assert.equal(signal.reason.message, 'The client exited with code 1');
});

test('exits when the server closes the connection with 1008, after the event being handled', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    integration: `
      console.log('event started');
      await new Promise(resolve => setTimeout(resolve, 2000));
      console.log('event handled');
    `
  });
  const { socket } = await acceptSubscription(server, signal);
  sendEvent(socket, { timestamp: '2026-01-02T00:00:00.001Z' });
  await waitForOutput('event started');

  const exited = once(signal, 'abort');
  socket.close(1008, 'The API key is not valid');
  await waitForOutput('event handled');
  await exited;

  assert.equal(signal.reason.message, 'The client exited with code 1');
});

test('waits before connecting again when the server refuses the connection with 401', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, { integration: '', unauthorizedDelay: 3000 });
  await refuseConnection(server, '401 Unauthorized');

  const refused = performance.now();
  await acceptSubscription(server, signal);
  assert.ok(performance.now() - refused >= 2900);
  await waitForOutput('Check X_SSAPI_KEY');
});

test('waits longer after each failure to connect, until a connection works', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t);
  await refuseConnection(server, '503 Service Unavailable');
  const first = performance.now();
  await refuseConnection(server, '503 Service Unavailable');
  const second = performance.now();
  const { socket } = await acceptSubscription(server, signal);

  assert.ok(second - first >= 900);
  assert.ok(performance.now() - second >= 1900);

  await waitForOutput('Subscribed to the following events:');
  const reconnected = acceptSubscription(server, signal);
  const dropped = performance.now();
  socket.terminate();
  await reconnected;

  /* Would be 4 seconds if the earlier failures still counted */
  assert.ok(performance.now() - dropped < 3000);
});

test('keeps running when the connection drops while subscribing', OPTIONS, async (t) => {
  const { server, signal } = await start(t, { integration: '', subscribeTimeout: 1500 });

  const [socket] = await once(server, 'connection', { signal });
  await nextMessage(socket, signal);

  const reconnected = acceptSubscription(server, signal);
  socket.terminate();
  const { socket: newSocket } = await reconnected;

  /* Longer than the client waits for a response to the first subscribe request */
  await setTimeout(2000, undefined, { signal });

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

  assert.equal(storedTimestamp(directory), overlapBefore(timestamp));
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

  assert.equal(subscription.params.from, overlapBefore(handled));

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

  assert.equal((await reconnected).subscription.params.from, overlapBefore(timestamp));
});

/* The clock of the client can be ahead of the server's */
test('starts ten minutes early without FROM', OPTIONS, async (t) => {
  const started = Date.now();
  const { server, signal } = await start(t, { from: undefined });
  const { subscription } = await acceptSubscription(server, signal);

  const from = Date.parse(subscription.params.from);
  assert.ok(from >= started - 600000 && from <= Date.now() - 600000);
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

  assert.equal((await reconnected).subscription.params.from, overlapBefore(timestamp));
});

test('stores FROM as an ISO 8601 time when an event arrives', OPTIONS, async (t) => {
  const { server, signal, directory } = await start(t, {
    from: '2026-01-01T10:00:00+10:00',
    integration: `throw new Error('Integration failed');`
  });
  const { socket } = await acceptSubscription(server, signal);

  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, { timestamp: '2026-01-02T00:00:00.001Z' });
  await reconnected;

  assert.equal(fs.readFileSync(path.join(directory, '.replay_timestamp'), 'utf8'), storedPositions(FROM, FROM));
});

test('stores where the replay started once storing it succeeds', OPTIONS, async (t) => {
  const { server, signal, directory } = await start(t, {
    events: 'vulnerability-created',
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

  assert.equal(fs.readFileSync(file, 'utf8'), `${FROM} vulnerability-created`);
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

  assert.equal((await reconnected).subscription.params.from, overlapBefore(timestamp));
});

test('replays from the stored timestamp', OPTIONS, async (t) => {
  const stored = '2026-01-02T00:00:00Z';
  const { server, signal } = await start(t, { stored: `${stored}\n` });
  const { subscription } = await acceptSubscription(server, signal);

  assert.equal(subscription.params.from, '2026-01-02T00:00:00.000Z');
});

test('keeps the stored timestamp when storing a new one fails', OPTIONS, async (t) => {
  const stored = '2026-01-02T00:00:00.001Z';
  const { server, signal, directory } = await start(t, { stored, diskFull: true });
  const { socket } = await acceptSubscription(server, signal);

  const timestamp = '2026-01-03T00:00:00.002Z';
  sendEvent(socket, { timestamp });

  const reconnected = acceptSubscription(server, signal);
  socket.close();

  assert.equal((await reconnected).subscription.params.from, overlapBefore(timestamp));
  assert.equal(fs.readFileSync(path.join(directory, '.replay_timestamp'), 'utf8'), stored);
});

test('replays failed and waiting events that are not later than the replay position', OPTIONS, async (t) => {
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
  const waiting = { timestamp: '2026-01-01T23:00:00.003Z', name: 'waiting' };

  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, handled);
  sendEvent(socket, { ...failed, fail: true });
  sendEvent(socket, waiting);
  const { socket: newSocket, subscription } = await reconnected;

  /* The server replays only events later than from */
  assert.equal(subscription.params.from, '2026-01-01T23:00:00.002Z');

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

test('handles no event before every subscription is answered', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    stored: '2026-01-02T00:00:00.000Z vulnerability-created\n2026-01-03T00:00:00.000Z vulnerability-updated',
    subscribeTimeout: 1500,
    integration: `
      /* Blocks for longer than a subscription may take */
      if (params.block) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
      }
      console.log('handled:', params.timestamp);
    `
  });
  const [socket] = await once(server, 'connection', { signal });
  const requests: any[] = [];

  while (requests.length < 2) {
    const [data] = await once(socket, 'message', { signal });
    requests.push(...[JSON.parse(data.toString())].filter(({ method }) => method === 'subscribe'));
  }

  const [first, second] = requests;
  socket.send(JSON.stringify({ jsonrpc: '2.0', result: first.params.events, id: first.id }));
  sendEvent(socket, { timestamp: '2026-01-04T00:00:00.000Z', block: true });
  await setTimeout(200);
  socket.send(JSON.stringify({ jsonrpc: '2.0', result: second.params.events, id: second.id }));

  /* The client would drop the connection after the first event if the second request had timed out */
  sendEvent(socket, { timestamp: '2026-01-04T00:00:01.000Z' });
  await waitForOutput('handled: 2026-01-04T00:00:01.000Z');
  await setTimeout(200);
  assert.equal(socket.readyState, socket.OPEN);
});

/* Handles no event until the test creates the file */
const WAIT_FOR_RELEASE = `
  while (!await fs.access('release').then(() => true, () => false)) {
    await sleep(20);
  }
  console.log('handled:', params.name);
`;

test('stops reading while too many events wait, then handles all of them in order', OPTIONS, async (t) => {
  const { server, signal, directory, waitForOutput } = await start(t, {
    maxWaitingEvents: 3,
    integration: WAIT_FOR_RELEASE
  });
  const { socket } = await acceptSubscription(server, signal);

  const names = ['1', '2', '3', '4', '5', '6'];
  names.forEach(name => sendEvent(socket, { timestamp: `2026-01-02T00:00:0${name}.000Z`, name }));
  await waitUntilPaused(socket, signal);
  sendEvent(socket, { timestamp: '2026-01-02T00:00:07.000Z', name: 'last' });

  fs.writeFileSync(path.join(directory, 'release'), '');
  const output = await waitForOutput('handled: last');

  assert.deepEqual(output.match(/(?<=handled: ).*/g), [...names, 'last']);
  assert.equal(socket.readyState, socket.OPEN);
});

test('reads the answer to a subscription that comes after too many events', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    maxWaitingEvents: 3,
    integration: `console.log('handled:', params.name);`
  });
  const [socket] = await once(server, 'connection', { signal });
  const { id, params } = await nextMessage(socket, signal);

  const names = ['1', '2', '3', '4', '5', '6'];
  names.forEach(name => sendEvent(socket, { timestamp: `2026-01-02T00:00:0${name}.000Z`, name }));

  /* The client answers only once it has read the events */
  const answer = nextMessage(socket, signal);
  socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'heartbeat', id: 'heartbeat-1' }));
  await answer;

  socket.send(JSON.stringify({ jsonrpc: '2.0', result: params.events, id }));
  const output = await waitForOutput('handled: 6');

  assert.deepEqual(output.match(/(?<=handled: ).*/g), names);
});

test('receives the events it did not read when it reads no heartbeat in time', OPTIONS, async (t) => {
  const { server, signal, directory, waitForOutput } = await start(t, {
    maxWaitingEvents: 3,
    heartbeatTimeout: 2000,
    integration: WAIT_FOR_RELEASE
  });
  const { socket } = await acceptSubscription(server, signal);

  const events = ['1', '2', '3', '4', '5', '6', '7'].map(name => ({
    timestamp: `2026-01-02T00:00:0${name}.000Z`,
    name
  }));
  events.slice(0, -1).forEach(event => sendEvent(socket, event));
  await waitUntilPaused(socket, signal);
  sendEvent(socket, events.at(-1)!);
  await waitForOutput('Too many events are waiting');

  const reconnected = acceptSubscription(server, signal);
  fs.writeFileSync(path.join(directory, 'release'), '');
  const { socket: newSocket, subscription } = await reconnected;
  replayEvents(newSocket, events, subscription.params.from);
  const output = await waitForOutput('handled: 7');

  assert.deepEqual(output.match(/(?<=handled: ).*/g), events.map(({ name }) => name));
});

/* The client stops reading again and again, but reads something before each timeout */
test('stays connected while it slowly handles too many events', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    maxWaitingEvents: 3,
    heartbeatTimeout: 2000,
    integration: `
      await new Promise(resolve => setTimeout(resolve, 400));
      console.log('handled:', params.name);
    `
  });
  const { socket } = await acceptSubscription(server, signal);

  /* Large, so that the client cannot read all of them at once */
  const names = Array.from({ length: 12 }, (_, index) => String(index + 10));
  const padding = 'x'.repeat(200000);
  names.forEach(name => sendEvent(socket, { timestamp: `2026-01-02T00:00:${name}.000Z`, name, padding }));
  const output = await waitForOutput(`handled: ${names.at(-1)}`);

  assert.deepEqual(output.match(/(?<=handled: ).*/g), names);
  assert.doesNotMatch(output, /reconnecting/);
  assert.equal(socket.readyState, socket.OPEN);
});

/* The server did answer the second request, but the client had stopped reading */
test('says that too many events wait when it does not read the answer to a subscription', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    stored: '2026-01-02T00:00:00.000Z vulnerability-created\n2026-01-03T00:00:00.000Z vulnerability-updated',
    maxWaitingEvents: 3,
    subscribeTimeout: 500,
    heartbeatTimeout: 2000,
    integration: WAIT_FOR_RELEASE
  });
  const [socket] = await once(server, 'connection', { signal });
  let refused = false;

  socket.on('message', (data: Buffer) => {
    const { id, params } = JSON.parse(data.toString());

    if (params.events.includes('vulnerability-updated') && !refused) {
      refused = true;
      socket.send(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id }));
    }
    else {
      socket.send(JSON.stringify({ jsonrpc: '2.0', result: params.events, id }));
    }
  });

  ['1', '2', '3', '4', '5', '6'].forEach(name => sendEvent(socket, { timestamp: `2026-01-04T00:00:0${name}.000Z`, name }));
  await once(socket, 'close', { signal });
  const output = await waitForOutput('Too many events are waiting');

  assert.doesNotMatch(output, /timed out/);
});

/* The connection stays open, so nothing else would show that there is no subscription */
test('handles an event that takes longer than the heartbeat timeout to arrive', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    heartbeatTimeout: 1000,
    integration: `console.log('handled:', params.timestamp);`
  });
  const { socket } = await acceptSubscription(server, signal);

  const timestamp = '2026-01-02T00:00:00.001Z';
  const reconnected = once(server, 'connection', { signal });
  await sendEventSlowly(socket, { timestamp }, 2500, signal);
  const output = await waitForOutput(`handled: ${timestamp}`);
  assert.doesNotMatch(output, /No heartbeat received/);

  /* Nothing more arrives */
  await waitForOutput('No heartbeat received');
  await reconnected;
});

/* The server closes a connection without a reply for too long, and its heartbeat waits behind the event */
test('replies to the server while an event arrives', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    earlyReplyInterval: 500,
    integration: `console.log('handled:', params.timestamp);`
  });
  const { socket } = await acceptSubscription(server, signal);

  const replies: any[] = [];
  socket.on('message', data => replies.push(JSON.parse(data.toString())));

  const timestamp = '2026-01-02T00:00:00.001Z';
  await sendEventSlowly(socket, { timestamp }, 2500, signal);
  const early = [...replies];
  await waitForOutput(`handled: ${timestamp}`);

  assert.ok(early.length >= 2 && early.length <= 5, `${early.length} replies`);

  for (const { jsonrpc, id, result } of early) {
    assert.equal(jsonrpc, '2.0');
    assert.equal(id, null);
    assert.equal(new Date(result).toISOString(), result);
  }
});

/* The client cannot tell this from a large event that stalls right after a heartbeat */
test('replies to the server when nothing arrives after a heartbeat', OPTIONS, async (t) => {
  const { server, signal } = await start(t, { earlyReplyInterval: 1000, integration: '' });
  const { socket } = await acceptSubscription(server, signal);

  /* Shortly before the next reply is due, which the answer puts off */
  await nextMessage(socket, signal);
  await setTimeout(600, undefined, { signal });
  const answer = nextMessage(socket, signal);
  socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'heartbeat', id: 'heartbeat-1' }));
  assert.equal((await answer).id, 'heartbeat-1');

  const answered = performance.now();
  assert.equal((await nextMessage(socket, signal)).id, null);
  assert.ok(performance.now() - answered >= 800);
  assert.equal((await nextMessage(socket, signal)).id, null);
});

test('subscribes again on the same connection when it is refused, waiting longer each time', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t);
  const [socket] = await once(server, 'connection', { signal });
  const { id, params } = await nextMessage(socket, signal);

  let answered = performance.now();
  socket.send(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Forbidden' }, id }));

  const second = await nextMessage(socket, signal);
  assert.ok(performance.now() - answered >= 900);
  assert.deepEqual(second.params, params);

  answered = performance.now();
  socket.send(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: second.id }));
  const third = await nextMessage(socket, signal);
  assert.ok(performance.now() - answered >= 1900);
  assert.deepEqual(third.params, params);

  socket.send(JSON.stringify({ jsonrpc: '2.0', result: params.events, id: third.id }));
  sendEvent(socket, { timestamp: '2026-01-02T00:00:00.001Z' });
  await waitForOutput('method: vulnerability-created');
});

test('handles the events of one subscription while another is refused', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    stored: '2026-01-02T00:00:00.000Z vulnerability-created\n2026-01-03T00:00:00.000Z vulnerability-updated'
  });
  const [socket] = await once(server, 'connection', { signal });

  socket.on('message', (data: Buffer) => {
    const { id, params } = JSON.parse(data.toString());
    const answer = params.events.includes('vulnerability-created')
      ? { result: params.events }
      : { error: { code: -32000, message: 'Server error' } };
    socket.send(JSON.stringify({ jsonrpc: '2.0', ...answer, id }));
  });

  sendEvent(socket, { timestamp: '2026-01-04T00:00:00.000Z' });
  await waitForOutput('method: vulnerability-created');
});

test('connects again when a subscription is not answered, waiting longer each time', OPTIONS, async (t) => {
  const { server, signal } = await start(t, { integration: '', subscribeTimeout: 500 });

  async function leaveUnanswered() {
    const [socket] = await once(server, 'connection', { signal });
    await nextMessage(socket, signal);
    return performance.now();
  }

  const first = await leaveUnanswered();
  const second = await leaveUnanswered();
  await acceptSubscription(server, signal);

  /* The timeout, and then 1 second after the first failure and 2 after the second */
  assert.ok(second - first >= 1400);
  assert.ok(performance.now() - second >= 2400);
});

test('waits for the answer to a subscription behind an event that arrives slowly', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    stored: storedPositions('2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z'),
    subscribeTimeout: 600,
    integration: `console.log('handled:', params.timestamp);`
  });
  const [socket] = await once(server, 'connection', { signal });
  const requests: any[] = [];
  socket.on('message', (data: Buffer) => requests.push(JSON.parse(data.toString())));
  await waitForSubscriptions(socket, requests, 2, signal);

  const [first, refused] = requests;
  socket.send(JSON.stringify({ jsonrpc: '2.0', result: first.params.events, id: first.id }));
  socket.send(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Server error' }, id: refused.id }));
  await waitForSubscriptions(socket, requests, 3, signal);

  const timestamp = '2026-01-04T00:00:00.000Z';
  const sent = sendEventSlowly(socket, { timestamp }, 2000, signal);
  socket.send(JSON.stringify({ jsonrpc: '2.0', result: requests[2].params.events, id: requests[2].id }));
  await sent;
  await waitForOutput(`handled: ${timestamp}`);
  const output = await waitForOutput(`Subscribed to the following events: [ '${refused.params.events[0]}' ]`);

  assert.doesNotMatch(output, /timed out/);
  assert.equal(socket.readyState, socket.OPEN);
});

test('connects again when other messages arrive but no answer to a subscription', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, { integration: '', subscribeTimeout: 500 });
  const [socket] = await once(server, 'connection', { signal });
  const reconnected = once(server, 'connection', { signal });

  while (socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'heartbeat', id: 'heartbeat-1' }));
    sendEvent(socket, { timestamp: '2026-01-02T00:00:00.001Z', text: 'x'.repeat(2000) });
    await setTimeout(100, undefined, { signal });
  }

  await waitForOutput('timed out');
  await reconnected;
});

/* A server can answer only the last of several pings */
test('connects again when only a later ping is answered', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    stored: storedPositions('2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z'),
    subscribeTimeout: 500,
    integration: ''
  });
  server.options.autoPong = false;
  const [socket] = await once(server, 'connection', { signal });
  const requests: any[] = [];
  const pings: Buffer[] = [];
  socket.on('message', (data: Buffer) => requests.push(JSON.parse(data.toString())));
  socket.on('ping', (data: Buffer) => pings.push(data));

  while (pings.length < 2) {
    await once(socket, 'ping', { signal });
  }

  const reconnected = once(server, 'connection', { signal });
  const [unanswered, { id, params }] = requests;
  socket.send(JSON.stringify({ jsonrpc: '2.0', result: params.events, id }));
  socket.pong(pings[1]);
  await waitForOutput(`Subscription request ${unanswered.id} timed out`);
  await reconnected;
});

test('exits when a subscription is refused because the request is wrong', OPTIONS, async (t) => {
  const { server, signal } = await start(t);
  const [socket] = await once(server, 'connection', { signal });
  const { id } = await nextMessage(socket, signal);
  socket.send(JSON.stringify({ jsonrpc: '2.0', error: { code: -32602, message: 'Invalid params' }, id }));

  if (!signal.aborted) {
    await once(signal, 'abort');
  }

  assert.equal(signal.reason.message, 'The client exited with code 1');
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

  /* Two events that take turns to fail, as when events of two types fail and each is then asked for last */
  await failEvent('first');
  await failEvent('second');

  /* Another event that succeeds does not shorten the wait */
  sendEvent(socket, { timestamp: '2026-01-02T00:00:00.001Z' });
  const wait = await failEvent('first');
  assert.ok(wait >= 1900);

  /* Would be 4 seconds if the failures of another event counted */
  assert.ok(wait < 3500);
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
  const from = overlapBefore('2026-01-02T00:00:00.002Z');
  assert.equal((await reconnected).subscription.params.from, from);
  assert.equal(storedTimestamp(directory), from);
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

    assert.equal(storedTimestamp(directory), overlapBefore(timestamp));
  }
  finally {
    fs.chmodSync(directory, 0o755);
  }
});

test('stores a timestamp when the stored content is longer', OPTIONS, async (t) => {
  const { server, signal, directory } = await start(t, { stored: `${FROM}\n${'x'.repeat(2000)}` });
  const { socket } = await acceptSubscription(server, signal);

  const timestamp = '2026-01-02T00:00:00.001Z';
  sendEvent(socket, { timestamp });

  const reconnected = acceptSubscription(server, signal);
  socket.close();
  await reconnected;

  assert.equal(storedTimestamp(directory), overlapBefore(timestamp));

  /* Nothing is left of the longer content */
  assert.match(fs.readFileSync(path.join(directory, '.replay_timestamp'), 'utf8'), /^(\S+ ){1,2}\S+(\n(\S+ ){1,2}\S+)*$/);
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

  assert.equal(storedTimestamp(directory), overlapBefore(timestamp));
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

  const { from } = subscription.params;
  assert.equal(fs.readFileSync(file, 'utf8'), storedPositions(from, from));
});

test('replays each event type from its own position', OPTIONS, async (t) => {
  const { server, signal, directory } = await start(t);
  const { socket } = await acceptSubscription(server, signal);

  const timestamp = '2026-01-02T00:00:00.001Z';
  sendEvent(socket, { timestamp });

  const reconnected = acceptSubscription(server, signal);
  socket.close();
  const { socket: newSocket, subscriptions } = await reconnected;

  const expected = [
    { events: ['vulnerability-created'], from: overlapBefore(timestamp) },
    { events: ['vulnerability-updated'], from: FROM }
  ];
  assert.deepEqual(await waitForSubscriptions(newSocket, subscriptions, 2, signal), expected);

  /* A restarted client subscribes in the same way */
  const stored = fs.readFileSync(path.join(directory, '.replay_timestamp'), 'utf8');
  const second = await start(t, { stored, from: '2026-01-03T00:00:00.000Z' });
  const restarted = await acceptSubscription(second.server, second.signal);

  assert.deepEqual(
    await waitForSubscriptions(restarted.socket, restarted.subscriptions, 2, second.signal),
    expected
  );
});

/* The server sends the replay of the first request first, and the event that fails can depend on one of another type */
test('asks last for the event type that failed twice, until it succeeds', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    events: 'vulnerability-updated, vulnerability-created',
    stored: '2026-01-02T00:00:00.000Z vulnerability-updated\n2026-01-03T00:00:00.000Z vulnerability-created',
    integration: `
      if (method === 'vulnerability-updated' && !globalThis.created) {
        throw new Error('The vulnerability does not exist');
      }
      globalThis.created = true;
      console.log('handled:', method);
    `
  });
  const created = { timestamp: '2026-01-04T00:00:00.000Z' };
  const updated = { timestamp: '2026-01-04T00:00:01.000Z' };

  let reconnected = acceptSubscription(server, signal);

  /* Replays the events in the order of the requests */
  async function replay({ socket, subscriptions }: Awaited<ReturnType<typeof acceptSubscription>>) {
    for (const { events } of await waitForSubscriptions(socket, subscriptions, 2, signal)) {
      sendEvent(socket, events[0] === 'vulnerability-created' ? created : updated, events[0]);
    }
  }

  const requested: string[] = [];

  /* The first failure can be a temporary one, which must not let events of other types go first */
  for (let i = 0; i < 3; i++) {
    const connection = await reconnected;
    reconnected = acceptSubscription(server, signal);
    await replay(connection);
    requested.push(connection.subscriptions[0].params.events[0]);
  }

  const output = await waitForOutput('handled: vulnerability-updated');
  assert.deepEqual(output.match(/(?<=handled: ).*/g), ['vulnerability-created', 'vulnerability-updated']);

  server.clients.forEach(socket => socket.terminate());
  const { socket, subscriptions } = await reconnected;
  await waitForSubscriptions(socket, subscriptions, 2, signal);
  requested.push(subscriptions[0].params.events[0]);

  assert.deepEqual(requested, [
    'vulnerability-updated', 'vulnerability-updated', 'vulnerability-created', 'vulnerability-updated'
  ]);
});

/* The server sends the replay of the first request by itself, and merges those of the others by timestamp */
test('asks first for each of the other event types in turn while an event keeps failing', OPTIONS, async (t) => {
  const { server, signal } = await start(t, {
    events: 'project-updated, vulnerability-created, vulnerability-updated',
    stored: '2026-01-01T00:00:00.000Z project-updated\n'
      + storedPositions('2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
    integration: `throw new Error('The vulnerability does not exist');`
  });
  const requested: string[][][] = [];
  let reconnected = acceptSubscription(server, signal);

  for (const count of [2, 2, 3, 3]) {
    const { socket, subscriptions } = await reconnected;
    const requests = await waitForSubscriptions(socket, subscriptions, count, signal);
    requested.push(requests.map(({ events }) => events));

    reconnected = acceptSubscription(server, signal);
    /* Not awaited after the last one, when the test ends */
    reconnected.catch(() => {});
    sendEvent(socket, { timestamp: '2026-01-03T00:00:00.000Z' }, 'vulnerability-updated');
  }

  const together = [['project-updated'], ['vulnerability-created', 'vulnerability-updated']];
  assert.deepEqual(requested, [
    together,
    together,
    [['project-updated'], ['vulnerability-created'], ['vulnerability-updated']],
    [['vulnerability-created'], ['project-updated'], ['vulnerability-updated']]
  ]);
});

/* A replayed event has other fields when the access of the user to them changed */
test('does not ask last for an event type whose failed event was replayed with other fields', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    stored: '2026-01-02T00:00:00.000Z vulnerability-created\n2026-01-03T00:00:00.000Z vulnerability-updated',
    integration: `
      if (params.fail) {
        throw new Error('Integration failed');
      }
      console.log('handled:', method);
    `
  });
  const timestamp = '2026-01-04T00:00:00.000Z';
  let reconnected = acceptSubscription(server, signal);

  for (const params of [{ timestamp, fail: true }, { timestamp, fail: true }, { timestamp }]) {
    const { socket } = await reconnected;
    reconnected = acceptSubscription(server, signal);
    sendEvent(socket, params);
  }

  await waitForOutput('handled: vulnerability-created');
  server.clients.forEach(socket => socket.terminate());

  const { socket, subscriptions } = await reconnected;
  const requests = await waitForSubscriptions(socket, subscriptions, 2, signal);
  assert.deepEqual(requests.map(({ events }) => events[0]), ['vulnerability-created', 'vulnerability-updated']);
});

test('reconnects at an interval, and skips the handled events in the replay', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    reconnectInterval: 1000,
    integration: `console.log('handled:', method, params.name);`
  });
  const { socket } = await acceptSubscription(server, signal);

  const handled = { timestamp: '2026-01-02T00:00:00.005Z', name: '1' };
  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, handled);
  const { socket: newSocket, subscriptions } = await reconnected;

  assert.deepEqual(await waitForSubscriptions(newSocket, subscriptions, 2, signal), [
    { events: ['vulnerability-created'], from: overlapBefore(handled.timestamp) },
    { events: ['vulnerability-updated'], from: FROM }
  ]);

  /* Published earlier, after access to its type was restored */
  sendEvent(newSocket, handled);
  sendEvent(newSocket, { timestamp: '2026-01-02T00:00:00.001Z', name: '2' }, 'vulnerability-updated');
  const output = await waitForOutput('handled: vulnerability-updated 2');

  assert.deepEqual(output.match(/(?<=handled: ).*/g), ['vulnerability-created 1', 'vulnerability-updated 2']);
});

test('loads a stored timestamp that all event types share', OPTIONS, async (t) => {
  const integration = `console.log('handled:', params.name);`;
  const from = '2026-01-02T00:00:00.000Z';
  const events = ['1', '2'].map(name => ({ timestamp: '2026-01-02T00:00:00.001Z', name }));
  const hash = createHash('sha256').update(JSON.stringify(['vulnerability-created', events[0]])).digest('base64');

  const { server, signal, waitForOutput } = await start(t, {
    integration,
    stored: `${from}\n${events[0].timestamp} ${hash}`
  });
  const { socket, subscription } = await acceptSubscription(server, signal);

  assert.deepEqual(subscription.params, { events: ['vulnerability-created', 'vulnerability-updated'], from });

  replayEvents(socket, events, from);
  const output = await waitForOutput('handled: 2');

  assert.deepEqual(output.match(/(?<=handled: ).*/g), ['2']);
});

test('replays an event type without a stored position from FROM', OPTIONS, async (t) => {
  const stored = '2026-01-02T00:00:00.000Z';
  const { server, signal } = await start(t, { stored: `${stored} vulnerability-created` });
  const { socket, subscriptions } = await acceptSubscription(server, signal);

  assert.deepEqual(await waitForSubscriptions(socket, subscriptions, 2, signal), [
    { events: ['vulnerability-created'], from: stored },
    { events: ['vulnerability-updated'], from: FROM }
  ]);
});

test('names the event types whose stored position is damaged', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    stored: '2026-01-02T00:00:00.000Z vulnerability-created\n2026-01-02T00:0 vulnerability-updated'
  });
  await acceptSubscription(server, signal);

  await waitForOutput(`No valid timestamp stored for: [ 'vulnerability-updated' ]`);
});

test('receives an event that is published late after a reconnect and after a restart', OPTIONS, async (t) => {
  const integration = `console.log('handled:', params.name);`;
  const first = { timestamp: '2026-01-02T00:00:00.000Z', name: 'first' };
  const late = { timestamp: '2026-01-02T00:05:00.000Z', name: 'late' };
  const later = { timestamp: '2026-01-02T00:05:30.000Z', name: 'later' };
  const latest = { timestamp: '2026-01-02T00:09:00.000Z', name: 'latest' };

  /* Fewer than the replay includes, all of which the client has to remember */
  const { server, signal, directory, waitForOutput } = await start(t, { integration, maxHandledEvents: 1 });
  const { socket } = await acceptSubscription(server, signal);

  let reconnected = acceptSubscription(server, signal);
  sendEvent(socket, first);
  sendEvent(socket, latest);
  socket.close();
  const { socket: newSocket, subscription } = await reconnected;

  assert.equal(subscription.params.from, overlapBefore(latest.timestamp));

  reconnected = acceptSubscription(server, signal);
  replayEvents(newSocket, [first, late, latest], subscription.params.from);
  newSocket.close();
  const { subscription: afterLate } = await reconnected;

  assert.deepEqual((await waitForOutput('handled: late')).match(/(?<=handled: ).*/g), ['first', 'latest', 'late']);

  /* An earlier event does not move the replay back */
  assert.equal(afterLate.params.from, overlapBefore(latest.timestamp));

  const stored = fs.readFileSync(path.join(directory, '.replay_timestamp'), 'utf8');
  const second = await start(t, { integration, stored });
  const restarted = await acceptSubscription(second.server, second.signal);

  replayEvents(restarted.socket, [first, late, later, latest], restarted.subscription.params.from);
  sendEvent(restarted.socket, { timestamp: '2026-01-02T00:09:01.000Z', name: 'last' });
  const output = await second.waitForOutput('handled: last');

  assert.deepEqual(output.match(/(?<=handled: ).*/g), ['later', 'last']);
});

/* The client can have forgotten the events after the earlier one, so a replay must not include them */
test('keeps the replay position when it has handled an event that is earlier', OPTIONS, async (t) => {
  const { server, signal, directory } = await start(t);
  const { socket } = await acceptSubscription(server, signal);

  const timestamp = '2026-01-02T00:30:00.000Z';
  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, { timestamp });
  sendEvent(socket, { timestamp: '2026-01-02T00:00:00.000Z' });
  socket.close();

  assert.equal((await reconnected).subscription.params.from, overlapBefore(timestamp));
  assert.equal(storedTimestamp(directory), overlapBefore(timestamp));
});

/* Events from before FROM can have been handled in another way, such as by an import */
test('does not replay the events before FROM when the first event is earlier', OPTIONS, async (t) => {
  const { server, signal, directory } = await start(t, { from: '2026-01-02T00:05:00.000Z' });
  const { socket } = await acceptSubscription(server, signal);

  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, { timestamp: '2026-01-02T00:04:59.900Z' });
  socket.close();

  /* The server replays only events later than from */
  assert.equal((await reconnected).subscription.params.from, '2026-01-02T00:04:59.899Z');
  assert.equal(storedTimestamp(directory), '2026-01-02T00:04:59.899Z');
});

/* The clock of the client can be ahead of the server's */
test('moves a starting position that is later than the first event', OPTIONS, async (t) => {
  const { server, signal, directory } = await start(t, { from: undefined });
  const { socket } = await acceptSubscription(server, signal);

  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, { timestamp: '2026-01-02T00:01:00.000Z' });
  sendEvent(socket, { timestamp: '2026-01-02T00:02:00.000Z' });
  socket.close();

  assert.equal((await reconnected).subscription.params.from, overlapBefore('2026-01-02T00:02:00.000Z'));
  assert.equal(storedTimestamp(directory), overlapBefore('2026-01-02T00:02:00.000Z'));
});

test('does not move the replay position past the present time', OPTIONS, async (t) => {
  const { server, signal } = await start(t);
  const { socket } = await acceptSubscription(server, signal);

  /* The clock of the server was a day ahead for the first event */
  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, { timestamp: new Date(Date.now() + 86400000).toISOString() });
  sendEvent(socket, { timestamp: new Date().toISOString() });
  socket.close();

  const { from } = (await reconnected).subscription.params;
  assert.ok(Date.parse(from) <= Date.now() - 600000);
});

/* The clock of the server was ahead for the last event that an earlier version of the client handled */
test('does not load a stored timestamp that is later than the present time', OPTIONS, async (t) => {
  const tomorrow = new Date(Date.now() + 86400000).toISOString();
  const { server, signal } = await start(t, { stored: `${tomorrow}\n${tomorrow} hash` });
  const { subscription } = await acceptSubscription(server, signal);

  assert.ok(Date.parse(subscription.params.from) <= Date.now());
});

/* The clock of the client can be behind while it starts. Events before the position would be handled again. */
test('keeps a stored position that is later than the present time when an event was handled', OPTIONS, async (t) => {
  const position = new Date(Date.now() + 3600000).toISOString();
  const handled = new Date(Date.now() + 4200000).toISOString();
  const { server, signal } = await start(t, {
    stored: `${storedPositions(position, position)}\n${handled} hash vulnerability-created`
  });
  const { socket, subscriptions } = await acceptSubscription(server, signal);
  const [created, updated] = (await waitForSubscriptions(socket, subscriptions, 2, signal))
    .sort((a, b) => a.events[0].localeCompare(b.events[0]));

  assert.deepEqual(created, { events: ['vulnerability-created'], from: position });

  /* No event of this type shows that the position is right, so the clock was ahead when it was stored */
  assert.deepEqual(updated.events, ['vulnerability-updated']);
  assert.ok(Date.parse(updated.from) <= Date.now());
});

test('loads a stored position from a FROM that contains spaces', OPTIONS, async (t) => {
  const { server, signal, directory } = await start(t, { from: '2026-01-01 00:00:00 +00:00' });
  const { socket } = await acceptSubscription(server, signal);

  /* The client stores the positions before it reconnects */
  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, { timestamp: '2026-01-02T00:00:00.001Z' });
  socket.close();
  await reconnected;

  const stored = fs.readFileSync(path.join(directory, '.replay_timestamp'), 'utf8');
  const second = await start(t, { stored, from: undefined });
  const restarted = await acceptSubscription(second.server, second.signal);
  const [, updated] = await waitForSubscriptions(restarted.socket, restarted.subscriptions, 2, second.signal);

  assert.deepEqual(updated, { events: ['vulnerability-updated'], from: FROM });
});

test('loads a stored timestamp that all event types share and that contains a space', OPTIONS, async (t) => {
  const { server, signal } = await start(t, { stored: '2026-01-02 00:00:00Z' });
  const { subscription } = await acceptSubscription(server, signal);

  assert.equal(subscription.params.from, '2026-01-02T00:00:00.000Z');
});

test('does not store again when it skips a handled event', OPTIONS, async (t) => {
  const { server, signal, directory, waitForOutput } = await start(t, {
    integration: `console.log('handled:', params.name);`
  });
  const { socket } = await acceptSubscription(server, signal);

  const handled = { timestamp: '2026-01-02T00:00:00.001Z', name: 'handled' };
  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, handled);
  socket.close();
  const { socket: newSocket } = await reconnected;

  /* Storing again would create the file */
  const file = path.join(directory, '.replay_timestamp');
  fs.rmSync(file);
  sendEvent(newSocket, handled);
  sendEvent(newSocket, { name: 'last' });
  await waitForOutput('handled: last');

  assert.equal(fs.existsSync(file), false);
});

test('exits when EVENTS has no event types', OPTIONS, async (t) => {
  const { signal } = await start(t, { events: ' , ' });

  if (!signal.aborted) {
    await once(signal, 'abort');
  }

  assert.equal(signal.reason.message, 'The client exited with code 1');
});

/* The server accepts this offset, but the client cannot compare the time with those of events */
test('exits when FROM cannot be read', { timeout: 5000 }, async (t) => {
  const { signal } = await start(t, { from: '2026-01-01T00:00:00+10' });

  if (!signal.aborted) {
    await once(signal, 'abort');
  }

  assert.equal(signal.reason.message, 'The client exited with code 1');
});

test('handles an event with an invalid timestamp without moving the replay position', OPTIONS, async (t) => {
  const { server, signal, waitForOutput } = await start(t, {
    integration: `console.log('handled:', params.name);`
  });
  const { socket } = await acceptSubscription(server, signal);

  const reconnected = acceptSubscription(server, signal);
  sendEvent(socket, { timestamp: 'invalid', name: 'invalid' });
  await waitForOutput('handled: invalid');
  socket.close();

  assert.equal((await reconnected).subscription.params.from, FROM);
});

test('replays from FROM when the stored content is invalid', OPTIONS, async (t) => {
  const { server, signal } = await start(t, { stored: 'invalid' });
  const { subscription } = await acceptSubscription(server, signal);

  assert.equal(subscription.params.from, FROM);
});

/* Starts the mock server and a client connected to it. Both are stopped when the test ends. */
/* The client is index.ts, or a copy with the given integration code in notification(). */
async function start(t: TestContext, options: {
  integration?: string,
  from?: string,
  stored?: string,
  diskFull?: boolean,
  maxHandledEvents?: number,
  reconnectInterval?: number,
  connectTimeout?: number,
  subscribeTimeout?: number,
  unauthorizedDelay?: number,
  maxWaitingEvents?: number,
  heartbeatTimeout?: number,
  earlyReplyInterval?: number,
  events?: string
} = {}) {
  const { integration, from, stored, diskFull, events, ...constants } = {
    from: FROM,
    events: 'vulnerability-created, vulnerability-updated',
    ...options
  };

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
    : copyClient(directory, integration, constants);

  /* A file size limit of 0 lets the client create files but not write to them, as on a full disk */
  const limit = diskFull ? 'ulimit -f 0; ' : '';

  const client = spawn('/bin/sh', ['-c', `${limit}exec "$0" "$1"`, process.execPath, script], {
    cwd: directory,
    /* Not the environment of the shell, which can hold credentials for an integration */
    env: {
      NODE_EXTRA_CA_CERTS: certificate,
      HOSTNAME: 'localhost',
      PORT: String((https.address() as AddressInfo).port),
      EVENTS: events,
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
/* and, when given, other values of its constants */
function copyClient(directory: string, integration: string, {
  maxHandledEvents = 1000,
  reconnectInterval = 3600000,
  connectTimeout = 30000,
  subscribeTimeout = 30000,
  unauthorizedDelay = 300000,
  maxWaitingEvents = 1000,
  heartbeatTimeout = 31000,
  earlyReplyInterval = 10000
}) {
  let source = fs.readFileSync(path.join(import.meta.dirname, 'index.ts'), 'utf8');

  function setConstant(name: string, value: number) {
    const constant = new RegExp(`(?<=^const ${name} = )\\d+(?=;$)`, 'm');
    assert.match(source, constant);
    source = source.replace(constant, String(value));
  }

  setConstant('MAX_HANDLED_EVENTS', maxHandledEvents);
  setConstant('RECONNECT_INTERVAL', reconnectInterval);
  setConstant('CONNECT_TIMEOUT', connectTimeout);
  setConstant('SUBSCRIBE_TIMEOUT', subscribeTimeout);
  setConstant('UNAUTHORIZED_DELAY', unauthorizedDelay);
  setConstant('MAX_WAITING_EVENTS', maxWaitingEvents);
  setConstant('HEARTBEAT_TIMEOUT', heartbeatTimeout);
  setConstant('EARLY_REPLY_INTERVAL', earlyReplyInterval);

  const notification = /(async function notification\(.*\) \{\n)[^]*?(\n\}\n)/;
  assert.match(source, notification);

  const script = path.join(directory, 'index.mts');
  fs.writeFileSync(script, source.replace(notification, (_, start, end) => start + integration + end));
  fs.symlinkSync(path.join(import.meta.dirname, 'node_modules'), path.join(directory, 'node_modules'));

  return script;
}

/* Answers the next attempt to connect with the status, and accepts those after it */
async function refuseConnection(server: WebSocketServer, status: string) {
  const { handleUpgrade } = server;

  await new Promise<void>((resolve) => {
    server.handleUpgrade = (request, socket) => {
      server.handleUpgrade = handleUpgrade;
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      resolve();
    };
  });
}

/* Waits for a client to connect and subscribe, and confirms this and every later subscription. */
/* The subscription is the first one that has vulnerability-created. All are in subscriptions. */
async function acceptSubscription(server: WebSocketServer, signal: AbortSignal) {
  const [socket, request] = await once(server, 'connection', { signal }) as [WebSocket, IncomingMessage];
  const subscriptions: any[] = [];

  socket.on('message', (data) => {
    const message = JSON.parse(data.toString());

    if (message.method === 'subscribe') {
      subscriptions.push(message);
      socket.send(JSON.stringify({ jsonrpc: '2.0', result: message.params.events, id: message.id }));
    }
  });

  const hasCreated = ({ params }: any) => params.events.includes('vulnerability-created');

  while (!subscriptions.some(hasCreated)) {
    await once(socket, 'message', { signal });
  }

  return { socket, request, subscription: subscriptions.find(hasCreated), subscriptions };
}

/* Waits until the client has sent the number of subscriptions, and returns their params */
async function waitForSubscriptions(socket: WebSocket, subscriptions: any[], count: number, signal: AbortSignal) {
  while (subscriptions.length < count) {
    await once(socket, 'message', { signal });
  }

  return subscriptions.map(({ params }) => params);
}

async function nextMessage(socket: WebSocket, signal: AbortSignal) {
  const [data] = await once(socket, 'message', { signal });
  return JSON.parse(data.toString());
}

/* Sends heartbeats until the client leaves one without an answer, because it no longer reads */
async function waitUntilPaused(socket: WebSocket, signal: AbortSignal) {
  let answered = true;

  while (answered) {
    const answer = nextMessage(socket, AbortSignal.any([signal, AbortSignal.timeout(700)]));
    socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'heartbeat', id: 'heartbeat' }));
    answered = await answer.then(() => true, () => false);
    signal.throwIfAborted();

    if (answered) {
      await setTimeout(100);
    }
  }
}

function sendEvent(socket: WebSocket, params: object, method = 'vulnerability-created') {
  socket.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
}

/* Sends an event as one message, in parts over a number of milliseconds, as on a slow link. What the server sends */
/* in the meantime, such as the reply to a ping, goes after it. */
async function sendEventSlowly(socket: WebSocket, params: object, duration: number, signal: AbortSignal) {
  const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'vulnerability-created', params }));

  /* The header of a text message, with its length in the last two bytes */
  const header = Buffer.from([0x81, 126, 0, 0]);
  header.writeUInt16BE(payload.length, 2);

  const message = Buffer.concat([header, payload]);
  const parts = 20;
  const size = Math.ceil(message.length / parts);

  /* ws can only send a whole message */
  const connection = (socket as any)._socket;
  const write = connection.write.bind(connection);
  const waiting: any[][] = [];
  connection.write = (...args: any[]) => waiting.push(args);

  for (let start = 0; start < message.length; start += size) {
    await setTimeout(duration / parts, undefined, { signal });
    write(message.subarray(start, start + size));
  }

  connection.write = write;
  waiting.forEach(args => write(...args));
}

/* Sends the events that the server would replay, which are only those later than from */
function replayEvents(socket: WebSocket, events: { timestamp: string }[], from: string) {
  events
    .filter(({ timestamp }) => Date.parse(timestamp) > Date.parse(from))
    .forEach(event => sendEvent(socket, event));
}

/* The client replays from ten minutes before the latest event it handled */
function overlapBefore(timestamp: string) {
  return new Date(Date.parse(timestamp) - 600000).toISOString();
}

/* The position of vulnerability-created */
function storedTimestamp(directory: string) {
  const stored = fs.readFileSync(path.join(directory, '.replay_timestamp'), 'utf8');
  return stored.match(/^(\S+) vulnerability-created$/m)?.[1];
}

/* What the client stores before it has handled an event */
function storedPositions(created: string, updated: string) {
  return `${created} vulnerability-created\n${updated} vulnerability-updated`;
}
