import { writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";

const LOOPBACK_ADDRESS = "127.0.0.1";
const MAX_PORT = 65_535;
const EXIT_USAGE = 64;

const [portText, socketPath, readyFile] = process.argv.slice(2);
const port = Number(portText);

if (socketPath === undefined || readyFile === undefined || !Number.isInteger(port) || port <= 0 || port > MAX_PORT) {
  process.stderr.write("usage: loopback-forwarder <port> <socket-path> <ready-file>\n");
  process.exit(EXIT_USAGE);
}

const server = createServer((client) => {
  const upstream = connect(socketPath);
  client.pipe(upstream);
  upstream.pipe(client);
  client.on("error", () => {
    upstream.destroy();
  });
  upstream.on("error", () => {
    client.destroy();
  });
});

server.listen(port, LOOPBACK_ADDRESS, () => {
  writeFileSync(readyFile, "ready\n");
});
