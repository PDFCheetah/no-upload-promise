// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Standard League Ltd
/**
 * What to look for in everything that was sent, and the search for it.
 *
 * - **Markers:** random words planted in the file's name, in its text and in anything typed. They are
 *   drawn fresh for each run, so nothing a website already holds can contain one.
 * - **The file itself:** its lines of words and its pictures, from anywhere in it. One whole line,
 *   or any 64 bytes in a row of a picture, is enough.
 */
import { randomInt } from "node:crypto";
import { brotliDecompressSync, constants, inflateRawSync, inflateSync } from "node:zlib";

const LETTERS = "BCDFGHJKLMNPQRSTVWXZ23456789";
const BLOCK = 16;
/** One block can match by chance. This many different ones can't. */
const ENOUGH = 3;
/** Unpacking one thing that was sent stops here. More than this counts as something not read. */
const MOST = 256 * 1024 * 1024;

export function newMarker(prefix) {
  let text = prefix;
  while (text.length < 14) text += LETTERS[randomInt(LETTERS.length)];
  return text;
}

/** How a marker reads inside Base64, at each of the three places it can fall. */
function base64Forms(bytes) {
  const forms = [];
  for (const offset of [0, 1, 2]) {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes])
      .toString("base64")
      .replace(/=+$/, "");
    // Drop the characters that also depend on whatever sits next to the marker.
    const core = encoded.slice(Math.ceil((4 * offset) / 3), encoded.length - 1);
    forms.push(core, core.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return [...new Set(forms)];
}

function markerForms(what, text) {
  const hex = Buffer.from(text).toString("hex");
  const backwards = [...text].reverse().join("");
  return [
    [what, text],
    [`${what} (lower case)`, text.toLowerCase()],
    [`${what} (backwards)`, backwards],
    [`${what} (backwards, lower case)`, backwards.toLowerCase()],
    [`${what} (hexadecimal)`, hex],
    [`${what} (hexadecimal)`, hex.toUpperCase()],
    [`${what} (UTF-16)`, Buffer.from(text, "utf16le")],
    ...base64Forms(Buffer.from(text)).map((form) => [`${what} (Base64)`, form]),
  ].map(([label, form]) => ({ what: label, bytes: Buffer.from(form) }));
}

/**
 * The file cut into blocks, end to end, so any run of it four blocks long holds three whole ones.
 * `twin` is a second made-up file of the same kind: a block that is also in it is part of the file
 * format, not of this file, and proves nothing.
 */
function blocksOf(pieces, twins) {
  const blocks = new Set();
  for (const piece of pieces) {
    const text = piece.toString("latin1");
    for (let at = 0; at + BLOCK <= text.length; at += BLOCK) {
      const block = text.slice(at, at + BLOCK);
      if (new Set(block).size >= 7) blocks.add(block);
    }
  }
  for (const twin of twins) {
    const text = twin.toString("latin1");
    for (let at = 0; at + BLOCK <= text.length; at += 1) blocks.delete(text.slice(at, at + BLOCK));
  }
  return blocks;
}

const lettersOf = (data) => Buffer.from(data.toString("latin1").replace(/[^a-z]/gi, ""));

/** Everything to look for in one run. */
export function needlesFor({ nameMarker, textMarker, typedMarker, files }) {
  return {
    markers: [
      ...markerForms("the file's name", nameMarker),
      ...markerForms("words from inside the file", textMarker),
      ...markerForms("something typed into the tool", typedMarker),
    ],
    files: files.map(({ label, pieces, twins }) => ({
      what: `part of ${label}`,
      blocks: blocksOf(pieces, twins),
      // The same words with everything between them taken out, for a page that sends them as a list.
      joined: blocksOf(
        pieces.map(lettersOf).filter((letters, i) => letters.length > pieces[i].length / 2),
        [],
      ),
    })),
  };
}

const BASE64 = new Uint8Array(256);
for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/-_") {
  BASE64[letter.charCodeAt(0)] = 1;
}

/** Long runs of Base64, such as a file inside JSON. */
function* base64Runs(data) {
  let start = -1;
  for (let at = 0; at <= data.length; at += 1) {
    if (at < data.length && BASE64[data[at]]) {
      if (start === -1) start = at;
    } else if (start !== -1) {
      if (at - start >= 20) {
        // A web address can run straight into it, so its true start is one of four places.
        const run = data.toString("latin1", start, at);
        for (let skip = 0; skip < 4; skip += 1) yield Buffer.from(run.slice(skip), "base64");
      }
      start = -1;
    }
  }
}

/** Where compressed data begins, past its opening bytes: gzip, and the kind web pages call deflate. */
function* compressedStarts(data) {
  for (let at = data.indexOf("\x1f\x8b\x08", 0, "latin1"); at !== -1;) {
    const flags = data[at + 3];
    let start = at + 10;
    if (flags & 4 && start + 2 <= data.length) start += 2 + data.readUInt16LE(start);
    // An optional name, then an optional comment, each ending in a zero.
    for (const flag of [8, 16]) {
      if (flags & flag) {
        const end = data.indexOf(0, start);
        start = end === -1 ? data.length : end + 1;
      }
    }
    if (flags & 2) start += 2;
    if (start < data.length) yield start;
    at = data.indexOf("\x1f\x8b\x08", at + 1, "latin1");
  }
  for (const opening of ["\x78\x01", "\x78\x5e", "\x78\x9c", "\x78\xda"]) {
    for (let at = data.indexOf(opening, 0, "latin1"); at !== -1;) {
      yield at + 2;
      at = data.indexOf(opening, at + 1, "latin1");
    }
  }
}

/** The data, and whatever it unpacks to, however it was wrapped: up to three times over. */
function unpack(data) {
  const layers = [data];
  let total = data.length;
  let complete = true;
  const add = (layer, into) => {
    if (!layer.length) return;
    total += layer.length;
    if (total > MOST || layers.length > 20_000) complete = false;
    else {
      layers.push(layer);
      into.push(layer);
    }
  };
  let latest = [data];
  for (let depth = 0; depth < 3 && latest.length && complete; depth += 1) {
    const next = [];
    for (const layer of latest) {
      const attempt = (method, bytes) => {
        try {
          add(method(bytes, { maxOutputLength: MOST, finishFlush: constants.Z_SYNC_FLUSH }), next);
        } catch (error) {
          if (error.code === "ERR_BUFFER_TOO_LARGE") complete = false;
        }
      };
      attempt(inflateSync, layer);
      attempt(inflateRawSync, layer);
      try {
        add(brotliDecompressSync(layer, { maxOutputLength: MOST }), next);
      } catch (error) {
        if (error.code === "ERR_BUFFER_TOO_LARGE") complete = false;
      }
      // Both common kinds of compressed data say where they start, so they can be found part-way
      // through something else, such as a form. What follows them is ignored.
      for (const start of compressedStarts(layer)) {
        if (!complete) break;
        attempt(inflateRawSync, layer.subarray(start));
      }
      for (const run of base64Runs(layer)) {
        if (!complete) break;
        add(run, next);
      }
      // `%41` style escapes hide text.
      if (layer.includes(0x25)) {
        const plain = layer
          .toString("latin1")
          .replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
        if (plain.length !== layer.length) add(Buffer.from(plain, "latin1"), next);
      }
    }
    latest = next;
  }
  return { layers, complete };
}

/**
 * What in this data came from the file, its name or what was typed. `complete` is false if some of
 * it couldn't be read, so that nothing found there isn't taken to mean nothing was there.
 */
export function search(data, { markers, files }) {
  const found = new Set();
  const { layers, complete } = unpack(data);
  for (const layer of layers) {
    for (const { what, bytes } of markers) {
      if (!found.has(what) && layer.includes(bytes)) found.add(what);
    }
    if (files.every(({ what }) => found.has(what))) continue;
    for (const [key, data] of [
      ["blocks", layer],
      ["joined", lettersOf(layer)],
    ]) {
      const text = data.toString("latin1");
      const matched = files.map(() => new Set());
      for (let at = 0; at + BLOCK <= text.length; at += 1) {
        const block = text.slice(at, at + BLOCK);
        files.forEach((file, i) => {
          if (file[key].has(block) && matched[i].add(block).size >= ENOUGH) found.add(file.what);
        });
      }
    }
  }
  return { found: [...found], complete };
}
