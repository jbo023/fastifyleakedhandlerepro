// @fastify/static leaks file handles when an HTTP/2 client cancels a request
// before the file stream is sent. HTTP/1.1 runs the same test as a control.
//
//   npm install
//   node repro.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import http2 from 'node:http2';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';

// Track every file stream @fastify/send opens (it calls fs.createReadStream at runtime).
const streams = [];
const createReadStream = fs.createReadStream;
fs.createReadStream = (...args) => {
  const stream = createReadStream(...args);
  streams.push(stream);
  return stream;
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fastify-static-leak-'));
fs.writeFileSync(path.join(root, 'file.bin'), Buffer.alloc(32 * 1024));

const REQUESTS = 100;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function run(useHttp2) {
  const app = Fastify({ http2: useHttp2 });
  await app.register(fastifyStatic, { root });
  await app.listen({ port: 0 });
  const { port } = app.server.address();
  const start = streams.length;

  const session = useHttp2 ? http2.connect(`http://localhost:${port}`) : null;
  const requests = [];
  for (let i = 0; i < REQUESTS; i++) {
    requests.push(
      new Promise((resolve) => {
        // cancel right after sending, while @fastify/send is still stat-ing / opening the file
        if (useHttp2) {
          const req = session.request({ ':path': '/file.bin' });
          req.on('error', () => {});
          setImmediate(() => {
            req.close(http2.constants.NGHTTP2_CANCEL);
            resolve();
          });
        } else {
          const req = http.get({ port, path: '/file.bin' });
          req.on('error', () => {});
          setImmediate(() => {
            req.destroy();
            resolve();
          });
        }
      }),
    );
  }
  await Promise.all(requests);
  await wait(1000);

  const opened = streams.slice(start);
  const leaked = opened.filter((s) => !s.closed).length;
  console.log(
    `${useHttp2 ? 'HTTP/2  ' : 'HTTP/1.1'}: ${REQUESTS} cancelled requests, ` +
      `${opened.length} file streams opened, ${leaked} never closed`,
  );

  session?.close();
  await app.close();
  await wait(500);
  const stillOpen = opened.filter((s) => !s.closed).length;
  if (stillOpen) {
    console.log(`          after app.close(): ${stillOpen} still open (handles leak until the process exits)`);
  }
  return stillOpen;
}

console.log(`node ${process.version}, ${process.platform}`);
await run(false);
const leaked = await run(true);
try {
  fs.rmSync(root, { recursive: true, force: true });
} catch (err) {
  // on Windows the leaked handles keep the files from being deleted
  console.log(`could not delete ${root}: ${err.code}`);
}
process.exitCode = leaked ? 1 : 0;
process.exit();
