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
  failure: (error: { code?: number } | null, id: string) => void;
  timeout: NodeJS.Timeout;
  /* The number of the ping sent when the request timed out */
  ping?: number;
};

/* WebSocket with the connection state used by this client */
type Client = WebSocket & {
  pendingRequests: Record<string, PendingRequest>;
  heartbeatTimeout?: NodeJS.Timeout;
  earlyReplyTimeout?: NodeJS.Timeout;
  reconnectTimeout?: NodeJS.Timeout;
  /* The earliest time to connect again */
  retryAt?: number;
  /* Set when an event failed, so that those after it wait for its replay */
  eventFailed?: boolean;
  /* Settles once every subscribe request is answered, or the connection is closed */
  subscribed: Promise<void>;
  endSubscribing: () => void;
  /* Set once every subscribe request is answered */
  answered?: boolean;
  /* How many events wait to be handled */
  waitingEvents?: number;
  /* How many pings the client has sent */
  pings?: number;
};

/* Events are handled one at a time, in the order they arrive */
let eventQueue = Promise.resolve();

type Replay = {
  /* Where the replay starts on the next subscribe */
  from: string;
  /* Hashes and times of the last events handled, because a replay includes events already handled */
  handledEvents: Map<string, number>;
};

/* The replay of each event type. One position for all types would lose events of a type that the */
/* server stops sending for a time. The stored copy is read only when the client starts. */
const replays = new Map<string, Replay>();

/* Whether .replay_timestamp holds the replay of every event type */
let replaysStored = false;

/* How long before the latest event the replay starts, because one with an earlier timestamp can be */
/* published after it */
const REPLAY_OVERLAP = 600000;

/* The most events to remember of each type, apart from those that a replay would include */
const MAX_HANDLED_EVENTS = 1000;

/* The client stops reading while this many events wait to be handled, or a long replay could use up the memory */
const MAX_WAITING_EVENTS = 1000;

/* How long the client goes without any data before it connects again. The server sends a heartbeat every 25 seconds. */
const HEARTBEAT_TIMEOUT = 31000;

/* How long after the last heartbeat reply the client sends another one, without a heartbeat to answer. The server */
/* closes a connection that has not replied by the time its next heartbeat is due, but its heartbeats wait behind the */
/* events that it sent before them. The client cannot see that they do, so it always sends these. */
const EARLY_REPLY_INTERVAL = 10000;

/* How long connecting can take before the client tries again */
const CONNECT_TIMEOUT = 30000;

/* How long a subscribe request can go without an answer before the client checks that none is on its way */
const SUBSCRIBE_TIMEOUT = 30000;

/* Errors that can pass: an internal error, a server error, and no access to any event. Others mean that the */
/* request itself is wrong. */
const TEMPORARY_ERRORS = [-32603, -32000, -32001];

/* Connections in a row that failed, or ended before every subscribe request had an answer */
let failedConnections = 0;

/* How long to wait after a 401. The server refused the API key, but can accept it again, for example once its */
/* owner is active again. Older servers also answer 401 when they could not read the key. */
const UNAUTHORIZED_DELAY = 300000;

/* Reconnecting restores event types that the server stopped sending while access to them was lost. Subscribing */
/* again on the same connection would not end a replay under way, whose events would then arrive twice. */
const RECONNECT_INTERVAL = 3600000;

/* Failures of each event since it last succeeded, by its hash, with the last to fail at the end. Each one */
/* doubles the wait before the event is replayed. Counted for each, because events of two types that both */
/* fail take turns. */
const failures = new Map<string, { type: string, time: number, count: number }>();
const RECONNECT_DELAY = 1000;
const MAX_RECONNECT_DELAY = 60000;

/* Doubles with each failure in a row */
function retryDelay(count: number) {
  return Math.min(RECONNECT_DELAY * 2 ** (count - 1), MAX_RECONNECT_DELAY);
}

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

  if (eventTypes().length === 0) {
    console.error('Environment variable EVENTS has no event types');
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
    handshakeTimeout: CONNECT_TIMEOUT
  }) as Client;

  ws.subscribed = new Promise((resolve) => {
    ws.endSubscribing = resolve;
  });

  ws.on('error', function(error) {
    console.error(error);
  });

  /* Any data shows that the server is there, also a part of a message. A heartbeat cannot arrive during a large event, */
  /* or before the events that the server sent ahead of it, which can take longer than the timeout on a slow link. */
  ws.on('upgrade', function({ socket }) {
    socket.on('data', () => {
      heartbeat.call(ws);
    });
  });

  /* The reply to a ping sent when a subscribe request timed out. An answer sent before it would have arrived. */
  ws.on('pong', function(data) {
    const latest = Number(data.toString());

    /* Also the requests of earlier pings, because the server can reply to only the last of several */
    const unanswered = Object.entries(ws.pendingRequests ?? {}).find(([, { ping }]) => ping !== undefined && ping <= latest);

    if (unanswered !== undefined) {
      dropConnection.call(ws, `Subscription request ${unanswered[0]} timed out - reconnecting`);
    }
  });

  ws.on('unexpected-response', function(_request, { statusCode }) {
    console.log(`The server refused the connection with status ${statusCode}`);

    if (statusCode === 403) {
      console.log('Trying again does not help until the cause is fixed - exiting');
      process.exit(1);
    }

    if (statusCode === 401) {
      console.log(`Check X_SSAPI_KEY - trying again in ${UNAUTHORIZED_DELAY / 1000} s`);
      ws.retryAt = performance.now() + UNAUTHORIZED_DELAY;
    }

    ws.terminate();
  });

  ws.on('close', function(code, reason) {
    clearTimeout(ws.heartbeatTimeout);
    clearTimeout(ws.earlyReplyTimeout);
    clearTimeout(ws.reconnectTimeout);
    ws.endSubscribing();

    /* Not set when the connection never opened */
    for (const pendingRequest of Object.values(ws.pendingRequests ?? {})) {
      clearTimeout(pendingRequest.timeout);
    }

    if (!ws.answered) {
      failedConnections++;
      ws.retryAt = Math.max(ws.retryAt ?? 0, performance.now() + retryDelay(failedConnections));
    }

    setTimeout(async () => {
      /* Not printed when the queue is empty, because the await below then ends first */
      const waiting = setTimeout(() => {
        console.log('Waiting for notification() to finish before reconnecting');
      }, 0);

      /* Events still being handled decide where the replay starts */
      await eventQueue;
      clearTimeout(waiting);

      if (code === 1008) {
        console.log(`The server closed the connection: ${reason}`);
        console.log('Trying again does not help until the cause is fixed - exiting');
        process.exit(1);
      }

      if (ws.retryAt !== undefined) {
        await sleep(Math.max(ws.retryAt - performance.now(), 0));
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
            replyToHeartbeat.call(ws, payload.id);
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

    ws.reconnectTimeout = setTimeout(() => {
      ws.terminate();
    }, RECONNECT_INTERVAL);

    heartbeat.call(ws);
    scheduleEarlyReply.call(ws);
    await subscribe.call(ws);
  });
}

function queueEvent(this: Client, method: string, params: EventParams) {
  this.waitingEvents = (this.waitingEvents ?? 0) + 1;
  limitWaitingEvents.call(this);

  eventQueue = eventQueue.then(async () => {
    /* Integration code that blocks the client would use up the time for the answers still to come */
    await this.subscribed;

    this.waitingEvents!--;
    limitWaitingEvents.call(this);

    /* Read first, because the integration code can change params */
    const time = Date.parse(params?.timestamp ?? '');

    /* A replayed event has the same hash, unless the user's access to its fields changed. It is then */
    /* handled again. Comparing only the time and record could drop one of two changes in the same ms. */
    const hash = createHash('sha256').update(JSON.stringify([method, params])).digest('base64');

    /* The server sends only the event types subscribed to, which all have a replay */
    const replay = replays.get(method) ?? newReplay(new Date().toISOString());
    replays.set(method, replay);

    /* The server replays only events later than the replay position, so move it to before this one until */
    /* it is handled */
    const position = Date.parse(replay.from);

    if (time <= position) {
      let from = time - 1;

      /* The first event shows that the replay started too late, so others before it can still arrive. Those */
      /* from before FROM are not wanted. */
      if (replay.handledEvents.size === 0) {
        from = Math.min(from, Math.max(time - REPLAY_OVERLAP, Date.parse(process.env.FROM || '') || 0));
      }

      replay.from = new Date(from).toISOString();
      replaysStored = false;
    }

    /* Not stored earlier, because FROM is ignored once a timestamp is stored */
    if (!replaysStored) {
      await storeReplays();
    }

    /* An earlier event failed, so this one is replayed after it */
    if (this.eventFailed) {
      return;
    }

    /* Without a valid timestamp, an equal event can be a new one. The server finds the events to replay by */
    /* their timestamp, so it does not send such an event again. */
    if (Number.isNaN(time) || !replay.handledEvents.has(hash)) {
      try {
        await notification.call(this, method, params);

        /* Also those of earlier events of the type. They came before this one in the replay, so they no longer */
        /* fail, but can have another hash than when they did. */
        for (const [failedHash, failure] of failures) {
          if (failure.type === method && !(failure.time > time)) {
            failures.delete(failedHash);
          }
        }
      }
      catch (err) {
        const count = (failures.get(hash)?.count ?? 0) + 1;
        const delay = retryDelay(count);
        failures.delete(hash);
        failures.set(hash, { type: method, time, count });
        console.error(`error handling event - reconnecting in ${delay / 1000} s to replay it`);
        console.error(err);

        this.eventFailed = true;
        this.retryAt = Math.max(this.retryAt ?? 0, performance.now() + delay);
        this.terminate();
        return;
      }
    }

    if (!Number.isNaN(time)) {
      /* The server holds back new events until a replay ends, so this does not pass events still to be replayed. */
      /* Never ends up further back, because the events before the position can be forgotten. Only where the first */
      /* replay starts can move back: it is later than new events when the clock of the client is ahead. */
      const earliest = replay.handledEvents.size > 0 ? position : Date.parse(replay.from);
      /* Not past the present time, or one event with a wrong time would lose the later ones. */
      const newPosition = Math.max(earliest, Math.min(time, Date.now()) - REPLAY_OVERLAP);

      if (newPosition !== Date.parse(replay.from)) {
        replay.from = new Date(newPosition).toISOString();
        replaysStored = false;
      }

      if (!replay.handledEvents.has(hash)) {
        rememberEvent(replay, hash, time);
        replaysStored = false;
      }

      /* Skipping an event of a replay usually changes nothing */
      if (!replaysStored) {
        await storeReplays();
      }
    }
  });
}

/* Stops reading while too many events wait. Not before every subscribe request is answered: no event is handled */
/* until then, and an answer can come after the events. */
function limitWaitingEvents(this: Client) {
  if (this.answered && this.waitingEvents! >= MAX_WAITING_EVENTS) {
    this.pause();
  }
  else if (this.isPaused) {
    this.resume();
  }
}

function newReplay(from: string): Replay {
  /* In one format, because the server refuses some of those that can be parsed, and stored lines are split on spaces */
  /* Not past the present time, or events until then would be missed */
  return { from: new Date(Math.min(Date.parse(from), Date.now())).toISOString(), handledEvents: new Map() };
}

function rememberEvent({ from, handledEvents }: Replay, hash: string, time: number) {
  const position = Date.parse(from);
  handledEvents.set(hash, time);

  /* Forgets the oldest first, but none that is still to come in a replay */
  for (const [handledHash, handledTime] of handledEvents) {
    if (handledEvents.size <= MAX_HANDLED_EVENTS) {
      break;
    }

    if (!(handledTime > position)) {
      handledEvents.delete(handledHash);
    }
  }
}

function replyToHeartbeat(this: Client, id: string | number | null) {
  this.send(JSON.stringify({
    jsonrpc: "2.0",
    result: new Date().toISOString(),
    id: id
  }));

  scheduleEarlyReply.call(this);
}

function scheduleEarlyReply(this: Client) {
  clearTimeout(this.earlyReplyTimeout);

  /* The server takes a reply with any id. This one answers no heartbeat in particular. */
  this.earlyReplyTimeout = setTimeout(() => {
    replyToHeartbeat.call(this, null);
  }, EARLY_REPLY_INTERVAL);
}

/* Starts the time without any data again */
function heartbeat(this: Client) {
  clearTimeout(this.heartbeatTimeout);

  this.heartbeatTimeout = setTimeout(() => {
    dropConnection.call(this, 'No heartbeat received - reconnecting');
  }, HEARTBEAT_TIMEOUT);
}

/* Ends a connection on which the client waited too long for a message */
function dropConnection(this: Client, reason: string) {
  /* While paused, the client does not read heartbeats or answers either. The replay has the events not read, */
  /* because the server gives every event a timestamp. */
  /* The server sends a replay without waiting for the client, so staying connected would only move the waiting */
  /* events to the memory of the server. A client that is slow but still reads some of them stays connected: it gets */
  /* through them, and after a reconnect the server would have to send all of the rest again. */
  console.log(this.isPaused ? 'Too many events are waiting - reconnecting once they are handled' : reason);
  this.terminate();
}

async function loadReplays() {
  if (replays.size > 0) {
    return;
  }

  try {
    const lines = (await fs.readFile('.replay_timestamp', 'utf8')).trim().split('\n').map(x => x.trim());

    /* Checked first, because a timestamp can contain a space. One followed by an event type is not a date. */
    if (!Number.isNaN(Date.parse(lines[0]))) {
      loadSharedReplay(lines);
    }
    else {
      loadStoredReplays(lines);
    }

    if (replays.size > 0) {
      console.log('Loaded replay timestamps from storage:', [...replays].map(([type, { from }]) => `${from} ${type}`));
    }
    else if (lines[0] !== '') {
      console.log('Invalid timestamp stored in ".replay_timestamp"');
    }
  }
  catch {
    /* Nothing is stored before the first event */
  }

  const missing = eventTypes().filter(type => !replays.has(type));

  /* Also a type added to EVENTS after the others were stored */
  if (missing.length > 0 && replays.size > 0) {
    console.log('No valid timestamp stored for:', missing);
  }

  if (missing.length > 0) {
    /* Earlier than now, because the clock of the client can be ahead of the server's */
    const start = process.env.FROM || new Date(Date.now() - REPLAY_OVERLAP).toISOString();

    if (process.env.FROM) {
      if (Number.isNaN(Date.parse(start))) {
        console.error('Environment variable FROM is not a valid ISO 8601 timestamp:', start);
        process.exit(1);
      }

      console.log('Loaded replay timestamp from environment:', start);
    }

    missing.forEach(type => replays.set(type, newReplay(start)));
  }
  else {
    replaysStored = true;
  }
}

/* Loads what a client stored that kept one position, and the events handled after it, for all types */
function loadSharedReplay([from, ...handled]: string[]) {
  for (const type of eventTypes()) {
    const replay = newReplay(from);

    for (const line of handled) {
      const [time, hash] = line.split(' ');
      replay.handledEvents.set(hash, Date.parse(time));
    }

    replays.set(type, replay);
  }
}

/* Each line has a time and an event type, with a hash between them when it is of a handled event */
function loadStoredReplays(lines: string[]) {
  for (const line of lines) {
    const fields = line.split(' ');
    const [time, type] = [fields[0], fields[fields.length - 1]];

    if (fields.length === 2 && !Number.isNaN(Date.parse(time))) {
      replays.set(type, { from: new Date(time).toISOString(), handledEvents: new Map() });
    }
    else if (fields.length === 3) {
      replays.get(type)?.handledEvents.set(fields[1], Date.parse(time));
    }
  }

  /* A position that comes from a handled event is right, even when it is past the present time: the clock of */
  /* the client is then behind. Moved back, events already handled would be handled again. */
  for (const [type, { from, handledEvents }] of replays) {
    if (handledEvents.size === 0) {
      replays.set(type, newReplay(from));
    }
  }
}

/* Writes everything each time, to stay simple. That takes about 1 ms with 1,000 events later than their position, */
/* and 7 ms with 10,000, so the client keeps up with a burst of events. */
async function storeReplays() {
  let filehandle: fs.FileHandle | undefined;
  replaysStored = false;

  /* The positions go first, because a write that is cut short loses the end */
  const positions = [...replays].map(([type, { from }]) => `${from} ${type}`);

  /* The replay includes the events handled after the position, so a restarted client has to skip them */
  const handled = [...replays].flatMap(([type, { from, handledEvents }]) => {
    const position = Date.parse(from);

    return [...handledEvents]
      .filter(([, time]) => time > position)
      .map(([hash, time]) => `${new Date(time).toISOString()} ${hash} ${type}`);
  });
  const content = [...positions, ...handled].join('\n');

  try {
    /* Not emptied first, so that a failed write leaves the stored positions as they were */
    filehandle = await fs.open('.replay_timestamp', fs.constants.O_WRONLY | fs.constants.O_CREAT);
    const { size } = await filehandle.stat();

    /* Spaces cover the rest of longer content, and are ignored when it is loaded if they cannot be cut off */
    await filehandle.writeFile(content.padEnd(size));
    await filehandle.sync();
    await filehandle.truncate(Buffer.byteLength(content));
    replaysStored = true;
  }
  catch (err) {
    console.error(err);
  }
  finally {
    await filehandle?.close();
  }
}

function eventTypes() {
  return process.env.EVENTS!.split(',').map(x => x.trim()).filter(x => x !== '');
}

async function subscribe(this: Client) {
  await loadReplays();

  /* The connection can close while the client waits */
  if (this.readyState !== WebSocket.OPEN) {
    return;
  }

  /* One request for each replay position, with every event type that has it. The server accepts a request */
  /* when the user has access to any event type, even one that is not in it, and leaves the types without */
  /* access out of the result. So losing access to one type does not make its request fail. */
  /* The server sends the events of one request in the order of their timestamps, so an event comes after the */
  /* one it depends on, unless its record changed while the server was still building the first event. */
  const typesByPosition = new Map<string, string[]>();
  const wanted = eventTypes();

  /* An event that keeps failing can depend on one of another type, so its type gets a request of its own. */
  /* Not after one failure, which can be temporary: events that depend on the failed one would then go first. */
  const failing = [...failures.values()].filter(({ type, count }) => count > 1 && wanted.includes(type)).at(-1);

  for (const [type, { from }] of replays) {
    if (wanted.includes(type) && type !== failing?.type) {
      typesByPosition.set(from, [...typesByPosition.get(from) ?? [], type]);
    }
  }

  let requests = [...typesByPosition];

  if (failing !== undefined) {
    /* The server sends the replay of the first request by itself, and merges those of the others in the order */
    /* of their timestamps. So each of the other requests goes first in turn, one after each failure. */
    const first = (failing.count - 2) % Math.max(requests.length, 1);
    requests = [...requests.slice(first), ...requests.slice(0, first), [replays.get(failing.type)!.from, [failing.type]]];
  }

  for (const [from, types] of requests) {
    sendSubscription.call(this, types, from);
  }
}

function sendSubscription(this: Client, events: string[], from: string, attempt = 1) {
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
      endRequest.call(this, id);
    },
    failure: (error, id) => {
      console.log(`Subscription request ${id} failed`);
      console.log(error);

      if (!TEMPORARY_ERRORS.includes(error?.code ?? 0)) {
        console.log('The request is wrong - exiting');
        process.exit(1);
      }

      const delay = retryDelay(attempt);
      console.log(`Trying again in ${delay / 1000} s`);

      /* Counts as answered, so that events of the types already subscribed to do not wait for this one */
      endRequest.call(this, id);

      /* The connection stays open, and heartbeats keep arriving, so nothing else shows that there is no subscription */
      setTimeout(() => {
        if (this.readyState === WebSocket.OPEN) {
          sendSubscription.call(this, events, from, attempt + 1);
        }
      }, delay);
    },
    /* The server answers without waiting for a replay to end, so a long one does not use up this time */
    /* But the answer waits behind the events sent before it, which can take longer on a slow link. The reply to a */
    /* ping waits behind the answer, so the client drops the connection only when that arrives first. It has no time */
    /* limit, as every WebSocket server has to reply to a ping. Without one, the hourly reconnect ends the wait. */
    timeout: setTimeout(() => {
      this.pings = (this.pings ?? 0) + 1;
      this.pendingRequests[request.id].ping = this.pings;
      this.ping(String(this.pings));
    }, SUBSCRIBE_TIMEOUT)
  };

  this.send(JSON.stringify(request));
}

function endRequest(this: Client, id: string) {
  delete this.pendingRequests[id];

  if (Object.keys(this.pendingRequests).length === 0) {
    this.answered = true;
    failedConnections = 0;
    this.endSubscribing();
  }
}

main().catch((err) => {
  console.error(err);
});

