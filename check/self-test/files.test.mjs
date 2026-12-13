// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Standard League Ltd
import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { chromium } from "playwright";
import { FILE_KINDS, makeFiles } from "../files.mjs";
import { needlesFor, newMarker, search } from "../markers.mjs";
import { TASKS } from "../pdfcheetah.mjs";

const markers = () => ({
  nameMarker: newMarker("NQ"),
  textMarker: newMarker("TQ"),
  typedMarker: newMarker("PQ"),
});

test("every kind of made-up file can be recognised, and is not mistaken for another", async () => {
  const browser = await chromium.launch();
  try {
    for (const kind of FILE_KINDS) {
      const mine = markers();
      const files = await makeFiles([kind], mine, browser);
      const needles = needlesFor({ ...mine, files });
      const finds = (data) => search(data, needles).found;
      const [{ buffer, name }] = files;
      assert.ok(finds(buffer).length, `${kind}: the whole file`);
      assert.ok(finds(gzipSync(buffer)).length, `${kind}: compressed`);
      assert.ok(
        finds(Buffer.from(`{"d":"${buffer.toString("base64")}"}`)).length,
        `${kind}: Base64`,
      );
      assert.ok(finds(Buffer.from(encodeURIComponent(name))).length, `${kind}: name`);
      const [other] = await makeFiles([kind], markers(), browser);
      assert.deepEqual(search(other.buffer, needles).found, [], `${kind}: another file`);
    }
  } finally {
    await browser.close();
  }
});

test("every task uses a file this program can make", () => {
  for (const [name, { files }] of Object.entries(TASKS)) {
    for (const kind of files) assert.ok(FILE_KINDS.includes(kind), `${name}: ${kind}`);
  }
});
