# AGENTS.md

Reference NodeJS client for the AttackForge Enterprise Self-Service Events API. Customers clone
it and put their own integration code in `notification()`, so keep it small, readable and easy to
modify. This repository is public: never commit API keys, tenant hostnames or event data.

## Commands

```sh
npm install
HOSTNAME="<tenant host>" EVENTS="vulnerability-created,vulnerability-updated" X_SSAPI_KEY="<key>" node .
```

There are no tests, linter or build step. `node --check index.js` checks syntax only; checking
behaviour needs a tenant and an API key, or a local mock WebSocket server using TLS (the client
always connects with `wss://`).

## Configuration

All configuration is through environment variables:

| Variable | Required | Purpose |
| --- | --- | --- |
| `HOSTNAME` | yes | Tenant host, without a scheme. Some environments, such as containers, already set this to the machine name. |
| `EVENTS` | yes | Comma-separated event types to subscribe to |
| `X_SSAPI_KEY` | yes | API key, sent as the `X-SSAPI-KEY` header |
| `PORT` | no | Defaults to 443 |
| `FROM` | no | ISO 8601 timestamp to replay events from. Used only when `.replay_timestamp` cannot be opened. |

## How it works

Everything is in `index.js` (CommonJS, with `ws` as the only dependency). It speaks JSON-RPC 2.0
over a WebSocket to `/api/ss/events`:

- **Subscribe:** on open, the client sends a `subscribe` request with `events` and `from`. It exits
  with code 1 if the request fails or gets no response within 5 seconds.
- **Events:** messages with a `method` and no `id` are events, and go to `notification(method, params)`.
- **Heartbeat:** the server sends `heartbeat` requests, which the client must answer. After 31
  seconds without one, the client terminates the connection.
- **Reconnect:** any close triggers a new connection after 1 second.
- **Replay:** each event's `params.timestamp` is written to `.replay_timestamp` in the working
  directory, and is sent as `from` on the next subscribe. It is stored before `notification()`
  runs, so an event whose handler fails is not guaranteed to be replayed.

## Conventions

- Keep the `ENTER YOUR INTEGRATION CODE HERE` comments in `notification()`. The README tells
  customers to look for them.
- Connection state (`pendingRequests`, `heartbeatTimeout`) lives on the WebSocket instance. Helpers
  reach it through `this`, so call them with `.call(this)` and do not make them arrow functions.
- Avoid adding dependencies.
- `.replay_timestamp` is runtime state. Do not commit it. Deleting it changes where replay starts.
- When changing configuration or setup steps, update `README.md` too.
