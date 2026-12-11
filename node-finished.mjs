// The underlying Node.js behavior, without Fastify:
// stream.finished() attached to a response that the client already closed
// fires for HTTP/1.1 but never fires for HTTP/2 (compat API, Http2ServerResponse).
// Fastify's sendStream relies on finished(res) to destroy the payload stream.
//
//   node node-finished.mjs
import http from 'node:http';
import http2 from 'node:http2';
import { finished } from 'node:stream';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function check(useHttp2) {
  let result = 'never fired';
  const handler = (req, res) => {
    res.on('close', () => {
      // attach after the response is closed, like Fastify does when reply.send(stream) comes late
      setTimeout(() => {
        finished(res, (err) => {
          result = `fired (${err?.code ?? 'no error'})`;
        });
      }, 50);
    });
  };
  const server = useHttp2 ? http2.createServer(handler) : http.createServer(handler);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();

  if (useHttp2) {
    const session = http2.connect(`http://localhost:${port}`);
    const req = session.request({ ':path': '/' });
    req.on('error', () => {});
    await wait(50);
    req.close(http2.constants.NGHTTP2_CANCEL);
    await wait(500);
    session.close();
  } else {
    const req = http.get({ port, path: '/' });
    req.on('error', () => {});
    await wait(50);
    req.destroy();
    await wait(500);
  }
  server.close();
  console.log(`${useHttp2 ? 'HTTP/2  ' : 'HTTP/1.1'}: finished() on already-closed response -> ${result}`);
}

console.log(`node ${process.version}, ${process.platform}`);
await check(false);
await check(true);
process.exit();
