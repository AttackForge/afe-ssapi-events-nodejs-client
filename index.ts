import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';

type EventParams = {
  timestamp?: string;
  [key: string]: any;
};

type PendingRequest = {
  request: object;
  success: (result: unknown, id: string) => void;
  failure: (error: unknown, id: string) => void;
  timeout: NodeJS.Timeout;
};

/* WebSocket with the connection state used by this client */
type Client = WebSocket & {
  pendingRequests: Record<string, PendingRequest>;
  heartbeatTimeout?: NodeJS.Timeout;
  eventFailedAt?: number;
};

/* Events are handled one at a time, in the order they arrive */
let eventQueue = Promise.resolve();

/* Where the replay starts on the next subscribe. The stored copy is read only when the client starts. */
let replayTimestamp: string | undefined;

/* Whether .replay_timestamp holds replayTimestamp and the events handled after it */
let replayTimestampStored = false;

/* Hashes and times of the last events handled, because a replay includes events already handled */
const handledEvents = new Map<string, number>();
const MAX_HANDLED_EVENTS = 1000;

/* Failures of the event that failed last. Each one doubles the wait before the event is replayed. */
let failures = 0;
let failedEvent: string | undefined;
const RECONNECT_DELAY = 1000;
const MAX_RECONNECT_DELAY = 60000;

async function notification(method: string, params: EventParams) {
  console.log('method:', method);
  console.log('params:');
  console.log(JSON.stringify(params, null, '  '));

  /* ENTER YOUR INTEGRATION CODE HERE */
  /* method contains the event type e.g. vulnerability-created */
  /* params contains the event body e.g. JSON object with timestamp & vulnerability details */
}

async function main() {
  await connect();
}

async function connect() {
  if (process.env.HOSTNAME === undefined) {
    console.error('Environment variable HOSTNAME is undefined');
    process.exit(1);
  }

  if (process.env.EVENTS === undefined) {
    console.error('Environment variable EVENTS is undefined');
    process.exit(1);
  }

  if (process.env.X_SSAPI_KEY === undefined) {
    console.error('Environment variable X_SSAPI_KEY is undefined');
    process.exit(1);
  }

  let port = '443';

  if (process.env.PORT !== undefined) {
    port = process.env.PORT;
  }

  const ws = new WebSocket(`wss://${process.env.HOSTNAME}:${port}/api/ss/events`, undefined, {
    headers: {
      'X-SSAPI-KEY': process.env.X_SSAPI_KEY
    },
  }) as Client;

  ws.on('error', function(error) {
    console.error(error);
  });

  ws.on('close', function() {
    clearTimeout(ws.heartbeatTimeout);

    /* Not set when the connection never opened */
    for (const pendingRequest of Object.values(ws.pendingRequests ?? {})) {
      clearTimeout(pendingRequest.timeout);
    }

    setTimeout(async () => {
      /* Not printed when the queue is empty, because the await below then ends first */
      const waiting = setTimeout(() => {
        console.log('Waiting for notification() to finish before reconnecting');
      }, 0);

      /* Events still being handled decide where the replay starts */
      await eventQueue;
      clearTimeout(waiting);

      if (ws.eventFailedAt !== undefined) {
        await sleep(Math.max(ws.eventFailedAt + retryDelay() - performance.now(), 0));
      }

      connect();
    }, RECONNECT_DELAY)
  });

  ws.on('message', async function(data) {
    try {
      const payload = JSON.parse(data.toString());

      if (payload.jsonrpc === '2.0') {
        if ('method' in payload && !('id' in payload)) {
          queueEvent.call(ws, payload.method, payload.params);
        }
        else if ('method' in payload && 'id' in payload) {
          if (payload.method === 'heartbeat') {
            ws.send(JSON.stringify({
              jsonrpc: "2.0",
              result: new Date().toISOString(),
              id: payload.id
            }));

            await heartbeat.call(ws);
          }
        }
        else if ('result' in payload && 'id' in payload) {
          if (payload.id in ws.pendingRequests) {
            clearTimeout(ws.pendingRequests[payload.id].timeout);
            ws.pendingRequests[payload.id].success(payload.result, payload.id);
          }
        }
        else if ('error' in payload && 'id' in payload) {
          if (payload.id in ws.pendingRequests) {
            clearTimeout(ws.pendingRequests[payload.id].timeout);
            ws.pendingRequests[payload.id].failure(payload.error, payload.id);
          }
        }
        else {
          console.error('unsupported message format')
        }
      }
    }
    catch (err) {
      console.error('error parsing message');
      console.error(err);
    }
  });

  ws.on('open', async function() {
    ws.pendingRequests = {};

    await heartbeat.call(ws);
    await subscribe.call(ws);
  });
}

function retryDelay() {
  return Math.min(RECONNECT_DELAY * 2 ** (failures - 1), MAX_RECONNECT_DELAY);
}

function queueEvent(this: Client, method: string, params: EventParams) {
  eventQueue = eventQueue.then(async () => {
    /* Read first, because the integration code can change params */
    const timestamp = params?.timestamp;

    /* The server replays an event as it first sent it, so the hash is the same */
    const hash = createHash('sha256').update(JSON.stringify([method, params])).digest('base64');

    /* The server replays only events later than the replay position, so move it to before this one */
    if (replayTimestamp !== undefined && Date.parse(timestamp ?? '') <= Date.parse(replayTimestamp)) {
      replayTimestamp = timestampBefore(timestamp!);
      replayTimestampStored = false;
    }

    /* Not stored earlier, because FROM is ignored once a timestamp is stored */
    if (replayTimestamp !== undefined && !replayTimestampStored) {
      await storeReplayTimestamp(replayTimestamp);
    }

    /* An earlier event failed, so this one is replayed after it */
    if (this.eventFailedAt !== undefined) {
      return;
    }

    /* Without a timestamp, an equal event can be a new one */
    if (!timestamp || !handledEvents.has(hash)) {
      try {
        await notification.call(this, method, params);
      }
      catch (err) {
        failures = hash === failedEvent ? failures + 1 : 1;
        failedEvent = hash;
        console.error(`error handling event - reconnecting in ${retryDelay() / 1000} s to replay it`);
        console.error(err);

        this.eventFailedAt = performance.now();
        this.terminate();
        return;
      }
    }

    if (timestamp) {
      rememberEvent(hash, Date.parse(timestamp));

      /* Other events with this timestamp can still be to come, so the replay includes this one */
      replayTimestamp = timestampBefore(timestamp);
      await storeReplayTimestamp(replayTimestamp);
    }
  });
}

/* Returns the time 1 ms earlier, or the timestamp as it is when it cannot be parsed */
function timestampBefore(timestamp: string) {
  const time = Date.parse(timestamp);

  return Number.isNaN(time) ? timestamp : new Date(time - 1).toISOString();
}

function rememberEvent(hash: string, time: number) {
  handledEvents.set(hash, time);

  /* Forgets the oldest first, but none that is still to come in a replay */
  for (const [handledHash, handledTime] of handledEvents) {
    if (handledEvents.size <= MAX_HANDLED_EVENTS) {
      break;
    }

    if (!(handledTime >= time)) {
      handledEvents.delete(handledHash);
    }
  }
}

async function heartbeat(this: Client) {
  clearTimeout(this.heartbeatTimeout);

  this.heartbeatTimeout = setTimeout(() => {
    this.terminate();
  }, 30000 + 1000);
}

async function loadReplayTimestamp() {
  if (replayTimestamp !== undefined) {
    return replayTimestamp;
  }

  let filehandle: fs.FileHandle | undefined;
  let timestamp = new Date().toISOString();

  try {
    filehandle = await fs.open('.replay_timestamp', 'r');
    const [stored, ...handled] = (await filehandle.readFile('utf8')).trim().split('\n').map(x => x.trim());

    if (stored === '') {
      throw new Error('Left empty by a first write that failed, so the same as no file');
    }

    if (!Number.isNaN(Date.parse(stored))) {
      timestamp = stored;
      replayTimestampStored = true;

      for (const line of handled) {
        const [time, hash] = line.split(' ');
        handledEvents.set(hash, Date.parse(time));
      }

      console.log('Loaded replay timestamp from storage:', timestamp);
    }
    else {
      console.log('Invalid timestamp stored in ".replay_timestamp"');
    }
  }
  catch {
    if (process.env.FROM) {
      console.log('Loaded replay timestamp from environment:', process.env.FROM);
      timestamp = process.env.FROM;
    }
  }
  finally {
    if (filehandle !== undefined) {
      await filehandle.close();
    }

    replayTimestamp = timestamp;
    return timestamp;
  }
}

async function storeReplayTimestamp(timestamp: string) {
  let filehandle: fs.FileHandle | undefined;
  replayTimestampStored = false;

  /* The replay includes the events handled after the timestamp, so a restarted client has to skip them */
  const handled = [...handledEvents]
    .filter(([, time]) => time > Date.parse(timestamp))
    .map(([hash, time]) => `${new Date(time).toISOString()} ${hash}`);
  const content = [timestamp, ...handled].join('\n');

  try {
    /* Not emptied first, so that a failed write leaves the stored timestamp as it was */
    filehandle = await fs.open('.replay_timestamp', fs.constants.O_WRONLY | fs.constants.O_CREAT);
    const { size } = await filehandle.stat();

    /* Spaces cover the rest of longer content, and are ignored when it is loaded */
    await filehandle.writeFile(content.padEnd(size));
    await filehandle.sync();
    replayTimestampStored = true;
  }
  catch (err) {
    console.error(err);
  }
  finally {
    await filehandle?.close();
  }
}

async function subscribe(this: Client) {
  const events = process.env.EVENTS!.split(',').map(x => x.trim());
  const from = await loadReplayTimestamp();

  /* The connection can close while the timestamp is loading */
  if (this.readyState !== WebSocket.OPEN) {
    return;
  }

  const request = {
    jsonrpc: "2.0",
    method: "subscribe",
    params: {
      events: events,
      from: from
    },
    id: randomUUID().toString()
  }

  this.pendingRequests[request.id] = {
    request: request,
    success: (result, id) => {
      console.log('Subscribed to the following events:', result);

      delete this.pendingRequests[request.id];
    },
    failure: (error, id) => {
      console.log(`Subscription request ${id} failed - exiting`);
      console.log(error);

      delete this.pendingRequests[request.id];

      process.exit(1);
    },
    timeout: setTimeout(() => {
      console.log(`Subscription request ${request.id} timed out - exiting`);

      delete this.pendingRequests[request.id];

      process.exit(1);
    }, 5000)
  };

  this.send(JSON.stringify(request));
}

main().catch((err) => {
  console.error(err);
});

