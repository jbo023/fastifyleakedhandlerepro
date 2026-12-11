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

5.12.9 and main (6.0.0-alpha.7), also 5.12.7

## Plugin version

@fastify/static 11.0.0 (also 10.1.2 and 10.1.12), @fastify/send 4.2.1

## Node.js version

22.19.0, 24.24.0 (also 24.16.0), 26.13.1. All affected.

## Operating system

Windows

## Operating system version (i.e. 20.04, 11.3, 10)

11 (10.0.26300)

## Description

With `http2: true`, if the client cancels a request (RST_STREAM) while the handler is still preparing a stream payload, `reply.send(stream)` runs after the `Http2ServerResponse` has already closed. Fastify never destroys that stream. With `@fastify/static` the stream is an `fs.ReadStream` that `@fastify/send` has already opened, so its file descriptor stays open until the process exits. It is not released by closing the HTTP/2 session or by `app.close()`.

Browsers and map clients cancel requests constantly, e.g. tile requests while panning a 3D viewer, so on a long-running server the descriptors pile up. On Windows the served files and their folders can no longer be renamed or deleted (EPERM). On Linux this ends in EMFILE, and deleted files keep using disk space.

In the repro, cancelling 100 requests right after sending them leaks 100 file descriptors over HTTP/2 and none over HTTP/1.1. The result is the same on Node 22, 24 and 26:

```
HTTP/1.1: 100 cancelled requests, 0 file streams opened, 0 never closed
HTTP/2  : 100 cancelled requests, 100 file streams opened, 100 never closed
          after app.close(): 100 still open (handles leak until the process exits)
```

It is not specific to `@fastify/static` or to file streams. Any payload sent after the reset is never released: Node `Readable`s, legacy streams that only have `close()`, web `ReadableStream`s and `Response` bodies (the latter two go through `sendWebStream`). It happens with every HTTP/2 setup we tried: plain h2c, h2 over TLS, `http2` with `https.allowHTTP1` (for h2 clients), and `serverFactory` with `http2.createServer`. HTTP/1.1 is not affected.

**Cause.** `sendStream` and `sendWebStream` in `lib/reply.js` release the payload only inside `eos(res, ...)`. For an `Http2ServerResponse` that is already closed, that callback never fires. For an HTTP/1.1 `ServerResponse` it fires immediately with `ERR_STREAM_PREMATURE_CLOSE`. `node-finished.mjs` in the repro shows this with plain `node:http2` and no Fastify:

```
HTTP/1.1: finished() on already-closed response -> fired (ERR_STREAM_PREMATURE_CLOSE)
HTTP/2  : finished() on already-closed response -> never fired
```

**Possible fix in Fastify.** At the start of `sendStream` and `sendWebStream`, check whether the HTTP/2 stream is already closed (`res.stream.closed`), and release the payload right away in that case: close stream payloads the same way the existing `eos(res)` handler does, and cancel web streams and `Response` bodies. An error the released stream still emits (e.g. an fs stream whose open fails) is logged like on HTTP/1.1 instead of crashing the process. A reference implementation with tests, based on `main`, is at https://github.com/jbo023/fastify/tree/fix/http2-closed-response-stream-leak. With it, the repro leaks 0 descriptors, HTTP/1.1 behavior is unchanged, and the test suite passes with 100% coverage.

**Node.js side.** The underlying cause is in Node: `Http2ServerResponse` keeps its closed state private (`kState.closed`) and exposes no `closed` or `destroyed`, so `isClosed()` in `lib/internal/streams/utils.js` returns `null` and `finished()` waits for a `close` event that has already fired. HTTP/1.1 `ServerResponse` is covered via `_closed`. This is unchanged in the latest releases (24.24.0, 26.15.0) and on Node's `main` branch. Exposing that state on the compat response, like nodejs/node#63003 did for `writableNeedDrain`, would fix this for every library relying on `finished(res)`. It would also fit the direction of nodejs/node#24347 (compat should match HTTP/1) and the current work in nodejs/node#67677. Since a Node fix wouldn't reach older release lines, a guard in `sendStream` is still needed. Happy to open a Node issue as well (`node-finished.mjs` is a dependency-free repro).

**Related issues** (none of them identifies this cause):

- fastify/fastify-static#472 "EMFILE: too many open files": `.mp4` files served on Windows Server hit EMFILE after a few days. It was closed for lack of a reproduction, and this could be the same bug.
- fastify/fastify-static#116 "Sporadic ERR_STREAM_PREMATURE_CLOSE": aborted static file transfers, but only the error log was discussed, not leaked descriptors.

## Link to code that reproduces the bug

https://github.com/jbo023/fastifyleakedhandlerepro

Only `fastify` and `@fastify/static` are needed: `npm install && node repro.mjs` (exits with code 1 when descriptors leak).

## Expected Behavior

When the response is already closed before a stream payload is sent, Fastify releases the payload (destroys or closes the stream, cancels a web stream or `Response` body), as it already does for HTTP/1.1. No file descriptors are left open.
