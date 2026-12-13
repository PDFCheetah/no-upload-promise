// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Standard League Ltd
/**
 * The one door between the test browser and the internet.
 *
 * The browser is started so that every connection goes through this small program on your own
 * computer. It can't read secure traffic and doesn't try to. It does two simpler things that don't
 * depend on trusting the page, or the browser's own reports about it:
 *
 * - it counts the bytes that leave, per website;
 * - it can shut. Every open connection is cut and no new one is made until it opens again.
 */
import http from "node:http";
import net from "node:net";

/** The size of a plain request's opening lines, as they are written out. */
const headLength = ({ method, url, rawHeaders }) =>
  `${method} ${url} HTTP/1.1\r\n\r\n`.length + rawHeaders.join("").length + rawHeaders.length * 2;

export async function startProxy() {
  const sockets = new Set();
  const sent = new Map();
  let open = true;
  let refused = 0;
  const asked = [];
  let names = 0;

  const count = (host, bytes) => sent.set(host, (sent.get(host) ?? 0) + bytes);
  const track = (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  };

  const server = http.createServer((request, response) => {
    // Plain http, which in practice means the test websites on your own computer.
    let target;
    try {
      target = new URL(request.url);
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (!open) {
      refused += 1;
      request.socket.destroy();
      return;
    }
    asked.push(target.host);
    count(target.host, headLength(request));
    const onward = http.request(
      target,
      { method: request.method, headers: request.headers },
      (answer) => {
        response.writeHead(answer.statusCode, answer.headers);
        answer.pipe(response);
      },
    );
    onward.on("socket", (socket) => {
      if (!sockets.has(socket)) track(socket);
    });
    onward.on("error", () => response.destroy());
    request.on("data", (chunk) => count(target.host, chunk.length));
    request.pipe(onward);
  });

  server.on("connection", track);
  server.on("connect", (request, client, head) => {
    const at = request.url.lastIndexOf(":");
    const host = request.url.slice(0, at).replace(/^\[|\]$/g, "");
    const port = Number(request.url.slice(at + 1));
    // A website's name is itself something sent, to whoever looks it up, so it is kept and counted
    // as soon as it is asked for, even if nothing is there to connect to.
    if (open) {
      asked.push(request.url);
      count(request.url, request.url.length);
      names += request.url.length;
    }
    if (!open) {
      refused += 1;
      client.destroy();
      return;
    }
    const onward = net.connect(port, host, () => {
      client.write("HTTP/1.1 200 Connection established\r\n\r\n");
      count(request.url, head.length);
      onward.write(head);
      client.on("data", (chunk) => count(request.url, chunk.length));
      client.pipe(onward);
      onward.pipe(client);
    });
    track(onward);
    onward.on("close", () => client.destroy());
    client.on("close", () => onward.destroy());
    client.on("error", () => onward.destroy());
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    address: `http://127.0.0.1:${server.address().port}`,
    /** Cut everything. Nothing gets out until `restore`. */
    cut() {
      open = false;
      for (const socket of sockets) socket.destroy();
    },
    restore() {
      open = true;
    },
    /** Connections the browser tried to make while the door was shut. */
    refused: () => refused,
    /** Every website the browser asked to be connected to, in order. */
    asked: () => [...asked],
    /** How much of what is counted is the names of websites, and not bytes sent to them. */
    names: () => names,
    /** A copy of the bytes sent so far, by website. */
    sent: () => new Map(sent),
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** What left between two readings, largest first. */
export function sentBetween(before, after) {
  return [...after]
    .map(([host, bytes]) => ({ host, bytes: bytes - (before.get(host) ?? 0) }))
    .filter(({ bytes }) => bytes > 0)
    .sort((a, b) => b.bytes - a.bytes);
}
