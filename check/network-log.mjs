// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Standard League Ltd
/**
 * Reads the browser's own record of everything it sent.
 *
 * Chromium can write a network log: every byte that goes out, written down by the browser before it
 * is encrypted. It sits below the page, so it has what pages, background workers, shared workers,
 * service workers and sockets send, and what is sent in the moment you leave. A page can't see it,
 * change it or tell that it is there.
 *
 * This takes the log apart into requests and bodies so that each can be searched.
 */
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { constants, inflateRawSync } from "node:zlib";

const PREFACE = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");
const WANTED = [
  "SOCKET_BYTES_SENT",
  "SSL_SOCKET_BYTES_SENT",
  "HTTP2_SESSION",
  "HTTP2_SESSION_INITIALIZED",
  "HTTP2_SESSION_SEND_HEADERS",
];

export const logArguments = (path) => [
  `--log-net-log=${path}`,
  "--net-log-capture-mode=Everything",
];

/** The log's events, one a line, keeping only the kinds this needs. */
async function* events(path) {
  let kinds;
  let offset = 0;
  for await (const line of createInterface({
    input: createReadStream(path),
    crlfDelay: Infinity,
  })) {
    if (!kinds) {
      if (!line.startsWith('{"constants"')) continue;
      const { constants: known } = JSON.parse(`${line.replace(/,\s*$/, "")}}`);
      for (const name of WANTED) {
        if (known.logEventTypes[name] === undefined) {
          throw new Error(`This browser's network log has no ${name}, so it can't be read`);
        }
      }
      kinds = new Map(WANTED.map((name) => [known.logEventTypes[name], name]));
      offset = Number(known.timeTickOffset);
      continue;
    }
    const type = /"type":(\d+)\}[\],}\s]*$/.exec(line);
    if (!type || !kinds.has(Number(type[1]))) continue;
    let event;
    try {
      event = JSON.parse(line.replace(/(?:,|\]\}?,?)\s*$/, ""));
    } catch {
      continue;
    }
    yield {
      kind: kinds.get(event.type),
      at: Number(event.time) + offset,
      source: event.source.id,
      params: event.params ?? {},
    };
  }
  if (!kinds) throw new Error("The browser wrote no network log");
}

/**
 * WebSocket messages are scrambled with a key sent beside them, and are often compressed. This puts
 * them back. `complete` is false if any of it couldn't be read.
 */
export function socketMessages(data) {
  const parts = [];
  const packed = [];
  let complete = true;
  let inPacked = false;
  let at = 0;
  while (at < data.length) {
    if (at + 2 > data.length || !(data[at + 1] & 0x80) || data[at] & 0x30) {
      return { parts: [...parts, data.subarray(at)], complete: false };
    }
    const last = data[at] & 0x80;
    const kind = data[at] & 0x0f;
    let length = data[at + 1] & 0x7f;
    let start = at + 2;
    if (length === 126 && start + 2 <= data.length) {
      length = data.readUInt16BE(start);
      start += 2;
    } else if (length === 127 && start + 8 <= data.length) {
      length = Number(data.readBigUInt64BE(start));
      start += 8;
    }
    const key = data.subarray(start, start + 4);
    const body = Buffer.from(data.subarray(start + 4, start + 4 + length));
    for (let i = 0; i < body.length; i += 1) body[i] ^= key[i % 4];
    if (kind >= 8) {
      // Not part of a message: a goodbye, or a "still here". It can carry words of its own.
      parts.push(body);
    } else {
      // Only a message's first piece says whether it is compressed.
      if (kind !== 0) inPacked = Boolean(data[at] & 0x40);
      (inPacked ? packed : parts).push(body);
      if (inPacked && last) packed.push(Buffer.from([0, 0, 0xff, 0xff]));
    }
    at = start + 4 + length;
  }
  if (packed.length) {
    try {
      parts.push(inflateRawSync(Buffer.concat(packed), { finishFlush: constants.Z_SYNC_FLUSH }));
    } catch {
      parts.push(...packed);
      complete = false;
    }
  }
  return { parts: [Buffer.concat(parts), ...parts], complete };
}

/** One connection using HTTP/1.1: requests one after another. */
function* readOne(data) {
  let at = 0;
  while (at < data.length) {
    const end = data.indexOf("\r\n\r\n", at);
    const head = end === -1 ? "" : data.toString("latin1", at, end);
    const first = /^([A-Z]+) (\S+) HTTP\/1\.[01]\r?\n?/.exec(head);
    if (!first) {
      // Not a request. Searched as it is, rather than passed over.
      yield { method: "data", url: "", parts: [data.subarray(at)] };
      return;
    }
    const header = (name) => new RegExp(`^${name}: *(.*)$`, "im").exec(head)?.[1].trim();
    const host = header("host") ?? "";
    const url =
      /^https?:/.test(first[2]) || first[1] === "CONNECT" ? first[2] : `//${host}${first[2]}`;
    const request = { method: first[1], url, parts: [Buffer.from(head, "latin1")] };
    let next = end + 4;
    if (/websocket/i.test(header("upgrade") ?? "")) {
      const rest = data.subarray(next);
      const messages = socketMessages(rest);
      request.parts.push(...messages.parts);
      request.complete = messages.complete;
      next = data.length;
    } else if (/chunked/i.test(header("transfer-encoding") ?? "")) {
      const pieces = [];
      for (;;) {
        const line = data.indexOf("\r\n", next);
        const length =
          line === -1 ? Number.NaN : Number.parseInt(data.toString("latin1", next, line), 16);
        if (!(length > 0)) {
          next = line === -1 ? data.length : line + 4;
          break;
        }
        pieces.push(data.subarray(line + 2, line + 2 + length));
        next = line + 4 + length;
      }
      request.parts.push(Buffer.concat(pieces));
    } else {
      const length = Number(header("content-length") ?? 0);
      if (length > 0) request.parts.push(data.subarray(next, next + length));
      next += length;
    }
    yield request;
    at = next;
  }
}

/** One connection using HTTP/2: many requests at once, cut into frames. Gives each one's body. */
function bodiesOfTwo(data) {
  const bodies = new Map();
  let at = PREFACE.length;
  while (at + 9 <= data.length) {
    const length = data.readUIntBE(at, 3);
    const type = data[at + 3];
    const flags = data[at + 4];
    const stream = data.readUInt32BE(at + 5) & 0x7fffffff;
    if (type === 0 && length) {
      let body = data.subarray(at + 9, at + 9 + length);
      if (flags & 0x8) body = body.subarray(1, body.length - body[0]);
      if (!bodies.has(stream)) bodies.set(stream, []);
      bodies.get(stream).push(body);
    }
    at += 9 + length;
  }
  return new Map([...bodies].map(([stream, pieces]) => [stream, Buffer.concat(pieces)]));
}

/** Everything the browser sent, as requests, and how many bytes the log accounts for. */
export async function readLog(path) {
  const plain = new Map();
  const raw = new Map();
  const times = new Map();
  const sockets = new Map();
  const heads = [];
  let bytes = 0;
  for await (const { kind, at, source, params } of events(path)) {
    if (kind === "SOCKET_BYTES_SENT" || kind === "SSL_SOCKET_BYTES_SENT") {
      const into = kind === "SOCKET_BYTES_SENT" ? raw : plain;
      if (kind === "SOCKET_BYTES_SENT") bytes += params.byte_count;
      if (params.bytes === undefined) {
        if (params.byte_count) throw new Error("The browser's network log left out what was sent");
        continue;
      }
      if (!into.has(source)) into.set(source, []);
      into.get(source).push(Buffer.from(params.bytes, "base64"));
      times.set(source, at);
    } else if (kind === "HTTP2_SESSION_SEND_HEADERS") {
      heads.push({ at, session: source, stream: params.stream_id, headers: params.headers ?? [] });
    } else if (params.source_dependency) {
      sockets.set(source, params.source_dependency.id);
    }
  }

  const requests = [];
  const bodies = new Map();
  for (const [source, pieces] of plain) {
    const data = Buffer.concat(pieces);
    if (data.subarray(0, PREFACE.length).equals(PREFACE)) bodies.set(source, bodiesOfTwo(data));
    else for (const request of readOne(data)) requests.push({ at: times.get(source), ...request });
  }
  for (const [source, pieces] of raw) {
    // The encrypted copy of something already read above, after its opening line.
    const data = Buffer.concat(pieces);
    for (const request of readOne(data)) {
      if (plain.has(source) && request.method === "data") continue;
      requests.push({ at: times.get(source), ...request });
    }
  }
  for (const { at, session, stream, headers } of heads) {
    const value = (name) =>
      headers.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2) ?? "";
    const connection = bodies.get(sockets.get(session));
    const body = connection?.get(stream);
    connection?.delete(stream);
    const parts = [Buffer.from(headers.join("\n"))];
    let complete = true;
    if (body) {
      const messages = value(":protocol") === "websocket" ? socketMessages(body) : undefined;
      parts.push(...(messages?.parts ?? [body]));
      complete = messages?.complete ?? true;
    }
    requests.push({
      at,
      method: value(":method"),
      url: `${value(":scheme")}://${value(":authority")}${value(":path")}`,
      parts,
      complete,
    });
  }
  // A body whose request wasn't found is still something sent.
  for (const [source, left] of bodies) {
    for (const body of left.values()) {
      requests.push({ at: times.get(source), method: "data", url: "", parts: [body] });
    }
  }
  // The line that asks the proxy for a website goes no further than the proxy.
  const toProxy = requests
    .filter(({ method }) => method === "CONNECT")
    .reduce((sum, { parts }) => sum + parts[0].length + 4, 0);
  return { requests, bytes: bytes - toProxy };
}
