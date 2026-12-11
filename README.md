# @fastify/static: file handles leak on cancelled HTTP/2 requests

When an HTTP/2 client cancels a request (RST_STREAM) while `@fastify/send` is still checking and opening the file, the `fs.ReadStream` it creates is never destroyed. The file handle stays open until the process exits. On Windows the file and its parent folders can then not be renamed or deleted (EPERM). Over HTTP/1.1 the same test leaks nothing.

## Run

```sh
npm install
node repro.mjs          # fastify + @fastify/static, HTTP/1.1 vs HTTP/2
node node-finished.mjs  # the underlying Node.js behavior, no dependencies
```

`repro.mjs` exits with code 1 when handles leak.

## Cause

1. `reply.sendFile()` / the static route awaits `send()`, which stats the file and then calls `fs.createReadStream()`.
2. If the client cancels the HTTP/2 stream in that window, the `Http2ServerResponse` is already closed when Fastify gets the stream.
3. Fastify's `sendStream` (`lib/reply.js`) destroys the payload only from an `eos(res, ...)` callback. For an already-closed `Http2ServerResponse` that callback never fires (`node-finished.mjs`), while for HTTP/1.1 `ServerResponse` it fires immediately with `ERR_STREAM_PREMATURE_CLOSE`.
4. So the payload stream is never destroyed and its file descriptor leaks.
