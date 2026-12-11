<!--
Text for the fastify/fastify "Bug report" form (org template fastify/.github).
Each section below is one form field: copy it into the matching field.
-->

## Title

Stream payload is never destroyed when the HTTP/2 stream is reset before `reply.send()`, leaking file descriptors (e.g. `@fastify/static`)

## Prerequisites

- [x] I have written a descriptive issue title
- [x] I have searched existing issues to ensure the bug has not already been reported

## Fastify version

5.12.9 (also 5.12.7 and 6.0.0-alpha.7)

## Plugin version

@fastify/static 11.0.0 (also 10.1.2 and 10.1.12), @fastify/send 4.2.1

## Node.js version

24.16.0

## Operating system

Windows

## Operating system version (i.e. 20.04, 11.3, 10)

11 (10.0.26300)

## Description

With `http2: true`, if the client cancels a request (RST_STREAM) while the handler is still preparing a stream payload, `reply.send(stream)` runs after the `Http2ServerResponse` has already closed. Fastify never destroys that stream. With `@fastify/static` the stream is an `fs.ReadStream` that `@fastify/send` has already opened, so its file descriptor stays open until the process exits. It is not released by closing the HTTP/2 session or by `app.close()`.

Browsers and map clients cancel requests constantly, e.g. tile requests while panning a 3D viewer, so on a long-running server the descriptors pile up. On Windows the served files and their folders can no longer be renamed or deleted (EPERM). On Linux this ends in EMFILE, and deleted files keep using disk space.

In the repro, cancelling 100 requests right after sending them leaks 100 file descriptors over HTTP/2 and none over HTTP/1.1:

```
HTTP/1.1: 100 cancelled requests, 0 file streams opened, 0 never closed
HTTP/2  : 100 cancelled requests, 100 file streams opened, 100 never closed
          after app.close(): 100 still open (handles leak until the process exits)
```

**Cause.** `sendStream` in `lib/reply.js` destroys the payload only inside `eos(res, ...)`. For an `Http2ServerResponse` that is already closed, that callback never fires. For an HTTP/1.1 `ServerResponse` it fires immediately with `ERR_STREAM_PREMATURE_CLOSE`. `node-finished.mjs` in the repro shows this with plain `node:http2` and no Fastify:

```
HTTP/1.1: finished() on already-closed response -> fired (ERR_STREAM_PREMATURE_CLOSE)
HTTP/2  : finished() on already-closed response -> never fired
```

**Possible fix in Fastify.** In `sendStream`, check whether the response is already closed (`res.destroyed`, or `res.stream?.closed` / `res.stream?.destroyed` for HTTP/2) before piping, and destroy the payload in that case. With that guard, the repro leaks 0 descriptors. `sendWebStream` uses the same `eos(res, ...)` pattern, and its `res.destroyed` checks are always `undefined` for `Http2ServerResponse`, so web streams are probably affected too (not tested).

**Node.js side.** The underlying cause is in Node: `Http2ServerResponse` keeps its closed state private (`kState.closed`) and exposes no `closed` or `destroyed`, so `isClosed()` in `lib/internal/streams/utils.js` returns `null` and `finished()` waits for a `close` event that has already fired. HTTP/1.1 `ServerResponse` is covered via `_closed`. Exposing that state on the compat response, like nodejs/node#63003 did for `writableNeedDrain`, would fix this for every library relying on `finished(res)`. It would also fit the direction of nodejs/node#24347 (compat should match HTTP/1) and the current work in nodejs/node#67677. Since a Node fix wouldn't reach older release lines, a guard in `sendStream` is still needed. Happy to open a Node issue as well (`node-finished.mjs` is a dependency-free repro).

**Related issues** (none of them identifies this cause):

- fastify/fastify-static#472 "EMFILE: too many open files": `.mp4` files served on Windows Server hit EMFILE after a few days. It was closed for lack of a reproduction, and this could be the same bug.
- fastify/fastify-static#116 "Sporadic ERR_STREAM_PREMATURE_CLOSE": aborted static file transfers, but only the error log was discussed, not leaked descriptors.

## Link to code that reproduces the bug

https://github.com/jbo023/fastifyleakedhandlerepro

Only `fastify` and `@fastify/static` are needed: `npm install && node repro.mjs` (exits with code 1 when descriptors leak).

## Expected Behavior

When the response is already closed before a stream payload is sent, Fastify destroys the payload stream, as it already does for HTTP/1.1. No file descriptors are left open.
