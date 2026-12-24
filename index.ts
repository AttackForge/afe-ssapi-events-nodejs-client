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
  eventFailed?: boolean;
};

/* Events are handled one at a time, in the order they arrive */
let eventQueue = Promise.resolve();

/* Where the replay starts on the next subscribe. The stored copy is read only when the client starts. */
let replayTimestamp: string | undefined;

/* Whether .replay_timestamp holds replayTimestamp */
let replayTimestampStored = false;

/* Hashes of the last events handled, because a replay can include events that were already handled */
const handledEvents = new Set<string>();
const MAX_HANDLED_EVENTS = 1000;

/* Failures in a row. Each one doubles the wait before the event is replayed. */
let failures = 0;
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

      /* RECONNECT_DELAY has already passed */
      if (ws.eventFailed) {
        await sleep(retryDelay() - RECONNECT_DELAY);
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
    const hash = createHash('sha256').update(JSON.stringify([method, params])).digest('base64');

    /* The server replays only events later than the replay position, so move it to before this one */
    if (replayTimestamp !== undefined && Date.parse(timestamp ?? '') <= Date.parse(replayTimestamp)) {
      replayTimestamp = new Date(Date.parse(timestamp!) - 1).toISOString();
      replayTimestampStored = false;
    }

    /* Not stored earlier, because FROM is ignored once a timestamp is stored */
    if (replayTimestamp !== undefined && !replayTimestampStored) {
      await storeReplayTimestamp(replayTimestamp);
    }

    /* An earlier event failed, so this one is replayed after it */
    if (this.eventFailed) {
      return;
    }

    /* Without a timestamp, an equal event can be a new one */
    if (!timestamp || !handledEvents.has(hash)) {
      try {
        await notification.call(this, method, params);
      }
      catch (err) {
        failures++;
        console.error(`error handling event - reconnecting in ${retryDelay() / 1000} s to replay it`);
        console.error(err);

        this.eventFailed = true;
        this.terminate();
        return;
      }

      failures = 0;
      handledEvents.add(hash);

      if (handledEvents.size > MAX_HANDLED_EVENTS) {
        /* A Set keeps the order in which values were added, so the first is the oldest */
        handledEvents.delete(handledEvents.values().next().value!);
      }
    }

    if (timestamp) {
      replayTimestamp = timestamp;
      await storeReplayTimestamp(timestamp);
    }
  });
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
    const stored = (await filehandle.readFile('utf8')).trim();

    if (!Number.isNaN(Date.parse(stored))) {
      timestamp = stored;
      replayTimestampStored = true;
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
  replayTimestampStored = false;

  try {
    /* The file can be a symbolic link, and does not exist before the first event */
    const file = await fs.realpath('.replay_timestamp').catch(() => '.replay_timestamp');

    try {
      /* Written to another file first, so that a failed write leaves the stored timestamp as it was */
      await fs.writeFile(`${file}.tmp`, timestamp, { flush: true });
      await fs.rename(`${file}.tmp`, file);
    }
    catch (err) {
      /* The file cannot be replaced when it is mounted into a container or its directory is read-only */
      if (!['EACCES', 'EBUSY', 'EPERM', 'EROFS'].includes((err as NodeJS.ErrnoException).code ?? '')) {
        throw err;
      }

      await fs.writeFile(file, timestamp, { flush: true });
    }

    replayTimestampStored = true;
  }
  catch (err) {
    console.error(err);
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

