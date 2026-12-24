# AttackForge Enterprise Self-Service Events API
## NodeJS Client v2.0.0

  * [Git](https://github.com/AttackForge/afe-ssapi-events-nodejs-client.git)
  * [Support](https://support.attackforge.com/app/automations-and-integrations/self-service-events-api)

## Overview

This is a reference NodeJS client for the Self-Service Events API. It connects to your AttackForge
Enterprise tenant over a secure WebSocket, subscribes to the events you choose, and passes each one to a
function where you add your own integration code. It reconnects when the connection drops, and receives
the events it missed.

You can use the Self-Service Events API to:

  * Receive real-time notifications on vulnerabilities for your projects,
  and export them into your vulnerability management and/or ticketing systems.
  * Receive real-time notifications on vulnerabilities for your projects,
  and update your existing dashboard applications with live notifications.
  * Receive real-time notifications on new projects and changes to existing projects.
  * Receive real-time notifications when testing starts & stops daily on your projects.
  * Receive real-time notifications when vulnerabilities are ready for retesting,
  closed or re-opened.
  * Receive real-time notifications on audit logs and user activities.

## Prerequisites

In order to receive events, you must first get access to events by your administrators.

Authentication to the Self-Service Events API is controlled using an API key.

If you do not already have an existing API key, you can generate one within the AttackForge application.

You can also check which events you have access to within the AttackForge application.

In order to access the Self-Service Events API, you must meet the following conditions:

  * You must have a valid Self-Service API key;
  * You must be provided with access to Events by the Administrators;
  * You must have NodeJS v22.18+ installed;
  * You must have NPM installed;
  * You must have network access to your AttackForge Enterprise tenant.

Your key is static and does not expire. You can request a new key at any time within the application.

The client always connects over TLS (`wss://`), and sends your API key when it connects.

## Accessing the Events API

Access to the Events API, including scope of data available, is restricted to the users' data within 
the application. This means that an Administrators' API key cannot access all events or data in the system.

By default, every user in the system does not have access to any of the Events. 
Access to the Events API must be provided explicitly by an Administrator, and is controlled on an 
individual event basis.

A user can see their access to the Events API by viewing the My Events section within the SSAPI module 
in the application. An Administrator can provide access to the Events API for a user by accessing 
the Users module.

## Setting up your client

### Step 1: Download the NodeJS client
You can download or clone the NodeJS client from AttackForge public Git repository:

#### Website
* [Web](https://github.com/AttackForge/afe-ssapi-events-nodejs-client.git)

#### Clone
	git clone https://github.com/AttackForge/afe-ssapi-events-nodejs-client.git

#### Direct download
* [Zip](https://github.com/AttackForge/afe-ssapi-events-nodejs-client/archive/refs/heads/main.zip)

### Step 2: Install dependencies
Using a terminal, navigate to the directory where you downloaded the client in Step 1.

	$ cd ~/Documents/afe-ssapi-events-nodejs-client

Using NPM, install dependencies from package.json.

	$ npm install

### Step 3: Run client
Run the following command, substituting the variables below with your configuration details:

	$ HOSTNAME="YOUR-AFE-HOSTNAME" EVENTS="YOUR-EVENTS" X_SSAPI_KEY="YOUR-API-KEY" node .

An example is included below for reference:

	$ HOSTNAME="demo.attackforge.com" EVENTS="vulnerability-created,vulnerability-updated" X_SSAPI_KEY="YOUR-API-KEY" node .

If your client is successfully subscribed to the events, you should see similar output in your terminal:

	Subscribed to the following events: [ 'vulnerability-created', 'vulnerability-updated' ]

After a restart there can be several of these lines, because event types with different replay positions
are subscribed to separately. The client also reconnects every hour, so that events resume after your
access to them was removed and then restored.

Your client is now working and you will see new events output to the terminal as they are 
pushed from AttackForge.

## Configuration

The client is configured with environment variables:

| Variable | Required | Purpose |
| --- | --- | --- |
| `HOSTNAME` | Yes | Hostname of your tenant, without `https://`. Some environments, such as containers, already set this to the machine name, so make sure to override it. |
| `EVENTS` | Yes | Comma-separated list of the event types to subscribe to |
| `X_SSAPI_KEY` | Yes | Your Self-Service API key |
| `PORT` | No | Port to connect to. Defaults to 443. |
| `FROM` | No | ISO 8601 timestamp to receive past events from, e.g. `2026-01-31T00:00:00.000Z`. Used only for event types with no stored replay position. See [Missed events](#missed-events). |

Keep your API key out of source control.

## Adding your integration code

You can now work on your integration code to start actioning these events.
Open index.ts with a text editor - the file is located in your client directory.
Your code will replace the following section within this file:

	/* ENTER YOUR INTEGRATION CODE HERE */
	/* method contains the event type e.g. vulnerability-created */
	/* params contains the event body e.g. JSON object with timestamp & vulnerability details */

### How events are handled

  * Events are handled one at a time, in the order they arrive. After a reconnect or restart, the missed
  events of one type arrive before those of another, so an update can arrive before the event that created
  the record. Throw an error for such an update: from its second failure on, the client asks for the events
  of another type first each time it reconnects, until the update succeeds. With several event types, it can
  take a few more failures until the event that created the record arrives first. If the same event keeps
  failing, catch the error to skip it.
  * An event counts as handled when `notification()` finishes without an error, so use `await` for any
  asynchronous work in it.
  * If your code throws an error, the client reconnects and receives that event again. Later events wait
  until it succeeds. The client waits 1 second before it reconnects, and twice as long after each further
  failure of that event, up to 1 minute.
  * To skip an event that cannot be handled, catch the error.
  * The same event can arrive more than once, for example when the client stops while handling it, or
  when your access to some of its fields changes before it is replayed. Make sure that your code
  can handle an event twice.
  * The client does not limit how long `notification()` can take. While it runs, no other event is handled,
  and the client does not reconnect if the connection drops. Set a time limit on any request your code
  makes, so that one without a response throws an error instead of blocking the client.

### Checking your changes

The client is written in TypeScript. NodeJS runs index.ts directly, so there is no build step: save your
changes and run the client again. NodeJS does not check types. To check them, run:

	$ npm run typecheck

The tests run the client against a local mock server, so they do not need a tenant or an API key. They need
`openssl` to be installed. To run them:

	$ npm test

The tests send made-up events to your `notification()` code. Do not run them where that code would act on a
live system.

## Missed events

The client keeps a replay position for each event type in a file named `.replay_timestamp`, in the
directory you run it from. The position is ten minutes before the latest event handled, because events do
not always arrive in the order of their timestamps. When the client reconnects or restarts, it receives the
events of each type later than its position, and skips those it remembers handling.

  * On the first start there is no stored position, so the client receives events from `FROM`, or from ten
  minutes before it starts when `FROM` is not set, in case its clock is ahead of the server's. A time in
  `FROM` without a time zone is the local time of the client.
  * Once a position is stored for an event type, `FROM` is ignored for it. An event type that you add to
  `EVENTS` later has none, so it starts from `FROM` or ten minutes before the client starts. To use `FROM`
  again for every type, stop the client and delete the file.
  * AttackForge keeps events for three weeks. Older ones are not received, whatever the value of `FROM` or the
  stored position.
  * Keep the file when you move or redeploy the client. In a container, store it on a volume. If it is lost,
  events sent while the client was stopped are missed unless you set `FROM`.
  * Run each copy of the client from its own directory, so that they do not share the file.

## Troubleshooting

  * **The client exits with "Environment variable ... is undefined":** set the variable it names.
  * **"Subscription request ... failed" and "Trying again":** the server refused the subscription because of a
  temporary error, or because you have no access to any event (code `-32001`). The client tries again after
  1 second, and waits twice as long after each further failure, up to 1 minute. It receives events once your
  access is given or restored, without a restart.
  * **"Subscription request ... timed out":** the server did not answer within 30 seconds, and no answer was
  on its way behind other events. The client reconnects and tries again, waiting longer each time in the same way.
  * **The client exits with "The request is wrong":** the server refused the subscription for a reason that
  trying again does not change. Check the error printed before it, and the values of `EVENTS` and `FROM`. The
  client does not restart itself after it exits.
  * **The client exits with "Trying again does not help":** the server refused the connection with status 403,
  or closed it because your API key or the AttackForge licence is no longer valid. Fix the cause, then start the
  client again.
  * **"Check X_SSAPI_KEY":** the server refused the connection with status 401, because the API key is missing
  or wrong, or the account of its owner has expired or is inactive. The client tries again every 5 minutes, so
  it recovers once the key is accepted. Older versions of AttackForge also answer 401 when they could not read
  the key, which passes by itself.
  * **The client keeps printing connection errors:** it tries again after 1 second, and waits twice as long after
  each further failure, up to 1 minute. Check `HOSTNAME`, `PORT` and your network access to the tenant.
  * **"Waiting for notification() to finish before reconnecting":** the connection dropped, or was closed for
  the hourly reconnect, while your code was still handling an event. The client reconnects when your code
  finishes.
  * **"Too many events are waiting":** events arrive faster than your code handles them. The client handles the
  1000 that wait, then reconnects and receives the rest. In a long replay this can happen many times, and
  each time an update can arrive before the event that created the record. See
  [How events are handled](#how-events-are-handled).

## License

[MIT](LICENSE)
