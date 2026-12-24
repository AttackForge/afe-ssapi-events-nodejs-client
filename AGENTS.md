# AGENTS.md

Reference NodeJS client for the AttackForge Enterprise Self-Service Events API. Customers clone
it and put their own integration code in `notification()`, so keep it small, readable and easy to
modify. This repository is public: never commit API keys, tenant hostnames or event data.

## Commands

```sh
npm install
HOSTNAME="<tenant host>" EVENTS="vulnerability-created,vulnerability-updated" X_SSAPI_KEY="<key>" node .
npm test
npm run typecheck
```

Needs Node 22.18 or later, which runs `index.ts` directly by stripping its types. There is no linter
or build step. `npm run typecheck` runs `tsc`, which only checks types.

`npm test` runs `index.test.ts` with the test runner built into Node. It starts the client as a child
process against a local mock WebSocket server, so it needs no tenant or API key. It needs `openssl`
on the path to create a throwaway certificate, because the client always connects with `wss://`.
Behaviour the mock does not cover needs a tenant and an API key to check.

The tests send made-up events to the real `notification()`, so in a copy with integration code they
run that code: do not run them where it would act on a live system. The client gets only the
environment variables the tests set, not those of the shell. The event test relies on
`notification()` printing the event. The tests that need an event to fail or take long run a copy of
`index.ts` with their own code as the body of `notification()`.

## Configuration

All configuration is through environment variables:

| Variable | Required | Purpose |
| --- | --- | --- |
| `HOSTNAME` | yes | Tenant host, without a scheme. Some environments, such as containers, already set this to the machine name. |
| `EVENTS` | yes | Comma-separated event types to subscribe to |
| `X_SSAPI_KEY` | yes | API key, sent as the `X-SSAPI-KEY` header |
| `PORT` | no | Defaults to 443 |
| `FROM` | no | ISO 8601 timestamp to replay events from. Used as the client starts, for each event type without a valid position in `.replay_timestamp`. |

## How it works

Everything is in `index.ts` (an ES module, with `ws` as the only runtime dependency). It speaks
JSON-RPC 2.0 over a WebSocket to `/api/ss/events`:

- **Subscribe:** on open, the client sends a `subscribe` request with `events` and `from` for each
  different replay position, with the event types that have it. A request refused with `-32603`, `-32000`
  or `-32001` is sent again on the same connection, after 1 second and then twice as long after each
  further refusal, up to 1 minute. Without an answer in 30 seconds, the client sends a WebSocket ping. The
  answer can be waiting behind the events that the server sent before it, and the reply to the ping then
  waits behind the answer. If the reply arrives first, the client drops the connection and reconnects, with
  the same waits. That reply has no time limit of its own: when nothing arrives, or the client has stopped
  reading, the heartbeat timeout ends the connection. Any other error means that the request itself is wrong, so the client
  exits with code 1. It handles no event before every request is answered. The server sends the replay of
  the first request by itself, then those of the others merged in the order of their timestamps, so
  events keep their order within a type but not always between types with different positions. The type
  of an event that `notification()` failed to handle twice gets a request of its own at the end until the
  event succeeds, because it can depend on one of another type. After each further failure, another of
  the other requests goes first, so that each is replayed before the event. One failure can be temporary,
  and does not change the order.
- **Events:** messages with a `method` and no `id` are events, and go to `notification(method, params)`.
  While 1000 of them wait, the client reads nothing more, heartbeats included, so that a long replay does
  not use up the memory. If that lasts until the heartbeat timeout, the connection drops, and the replay
  after the reconnect has the events that were not read. A client that is slow but reads some of them in
  that time stays connected, because the server would have to send all of the rest again. The limit does not
  apply before every subscribe request is answered: no event is handled until then, and an answer can come
  after the events.
- **Heartbeat:** the server sends `heartbeat` requests, which the client must answer. After 31 seconds in
  which it reads nothing, the client terminates the connection. Any data counts, also a part of a message,
  because a heartbeat waits behind the events that the server sent before it, and a large one can take
  longer than that on a slow link. The server closes a connection that has not replied by the time its next
  heartbeat is due. The client cannot see that a heartbeat is waiting, so 10 seconds after each reply it
  sends another one that no heartbeat asked for, with a null `id`. The server takes a reply with any `id`.
- **Reconnect:** any close triggers a new connection after 1 second, and so does an attempt to connect
  that takes 30 seconds. The wait doubles, up to 1 minute, with each connection in a row that fails or
  ends before every subscribe request is answered. After a `401` it is 5 minutes: the server
  refused the key, but can accept it again, for example once its owner is active again. Older servers also
  send `401` when they could not read the key. After a `403` or close code `1008` the client exits with
  code 1, once it has handled the events it received: the cause has to be fixed first. After
  `notification()` throws, the wait doubles with each further failure of the same event, up to 1 minute.
  The client also closes the connection every hour, because the server stops sending an event type when
  access to it is lost, and does not start again by itself. Subscribing again on the open connection
  would not end a replay under way: its events would then arrive again after the client has forgotten
  them. A user who has lost access to every event is then refused, and the client keeps trying until
  access returns.
- **Replay:** each event type has a replay position of its own. With one for all, the other types would
  move it on while the server is not sending a type, and what was missed of that type would be lost.
  Events are handled one at a time, in order. The server replays only events later than `from`, and can
  publish an event after another with a later timestamp. So once `notification()` has succeeded, the
  replay position becomes ten minutes before the event's `params.timestamp`, or before the present time
  if that is earlier, unless that would move it back, and is sent as `from` on the next subscribe. An
  event that is not later than the replay position moves it to 1 ms before that event until it is
  handled. When it is the first of its type, the position moves to ten minutes before it, but not to
  before `FROM` unless the event itself is earlier, and goes on from there. Events already handled are
  then sent again: the client skips those it remembers, which are the last 1000 of the type it handled
  and any later than the replay position. It recognises them by a hash of the method and the whole of
  `params`. A replayed event holds the fields the user has access to at that time, so after a change of
  access it does not match and is handled again. That is deliberate: matching on the timestamp and record
  ID instead could drop one of two changes to a record in the same millisecond. If `notification()`
  throws, the client drops the connection and reconnects, so the event is replayed until it succeeds.
- **Stored position:** `.replay_timestamp` in the working directory holds a line with the replay position
  and name of each event type, then one with the time, hash and event type of each remembered event later
  than its position, so that a restarted client skips those too. It is read only when the client starts.
  A file with only a timestamp, or with a timestamp and then lines of a time and a hash, as earlier
  versions wrote, is valid and applies to every event type. A position later than the present time is
  limited to it, unless the file has a remembered event of the type: the clock of the client is then
  behind. The file is overwritten in place, never emptied first, so a failed write keeps the positions it
  holds. An event type with no stored position is replayed from `FROM` or else ten minutes before the
  first subscribe, which is stored when the first event arrives.

## Conventions

- Keep the `ENTER YOUR INTEGRATION CODE HERE` comments in `notification()`. The README tells
  customers to look for them.
- Connection state (`pendingRequests`, `heartbeatTimeout`) lives on the WebSocket instance. Helpers
  reach it through `this`, so call them with `.call(this)` and do not make them arrow functions.
- Use only TypeScript syntax that Node can strip: no enums, namespaces or parameter properties.
  `erasableSyntaxOnly` in `tsconfig.json` enforces this.
- Avoid adding dependencies.
- `.replay_timestamp` is runtime state. Do not commit it. Deleting it changes where replay starts.
- When changing configuration or setup steps, update `README.md` too.
