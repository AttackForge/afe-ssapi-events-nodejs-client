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
| `FROM` | no | ISO 8601 timestamp to replay events from. Used only when `.replay_timestamp` is empty or cannot be opened as the client starts. |

## How it works

Everything is in `index.ts` (an ES module, with `ws` as the only runtime dependency). It speaks
JSON-RPC 2.0 over a WebSocket to `/api/ss/events`:

- **Subscribe:** on open, the client sends a `subscribe` request with `events` and `from`. It exits
  with code 1 if the request fails or gets no response within 5 seconds.
- **Events:** messages with a `method` and no `id` are events, and go to `notification(method, params)`.
- **Heartbeat:** the server sends `heartbeat` requests, which the client must answer. After 31
  seconds without one, the client terminates the connection.
- **Reconnect:** any close triggers a new connection after 1 second. After `notification()` throws,
  the wait doubles with each further failure of the same event, up to 1 minute.
- **Replay:** events are handled one at a time, in order. The server replays only events later than
  `from`, and several events can have the same timestamp. So once `notification()` has succeeded, the
  replay position becomes 1 ms before the event's `params.timestamp`, and is sent as `from` on the
  next subscribe. An event that is not later than the replay position first moves it to 1 ms before
  that event. Events already handled are then sent again: the client skips those it remembers, which
  are the last 1000 it handled and any not earlier than the event handled last. If `notification()`
  throws, the client drops the connection and reconnects, so the event is replayed until it succeeds.
- **Stored position:** `.replay_timestamp` in the working directory holds the replay position on its
  first line, then the time and hash of each remembered event later than it, one per line, so that a
  restarted client skips those too. It is read only when the client starts. A file with only a timestamp is
  valid. The file is overwritten in place, never emptied first, so a failed write keeps the
  timestamp it holds. With no stored timestamp, the replay starts from `FROM` or else the time of the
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
