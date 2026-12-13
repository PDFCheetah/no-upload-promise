// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Standard League Ltd
/**
 * Made-up test files, written from scratch for every run. No real document is ever used.
 *
 * Every file has a random marker in its name and another in its text. Pictures are filled with
 * random dots, which can't be compressed, so a file that was sent would show up in the number of
 * bytes that left the browser even if its contents were scrambled first.
 */
import { createHash, randomBytes } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { newMarker } from "./markers.mjs";

const SIDE = 640;
const WORDS =
  "river garden window paper morning copper lantern village quiet summer market letter harbour orange stone wooden travel winter bridge simple".split(
    " ",
  );

/** Made-up words, so that no line of them is ever in another file, or anywhere else. */
function words(count) {
  return Array.from({ length: count }, () =>
    Array.from(randomBytes(4 + (randomBytes(1)[0] % 5)), (byte) =>
      String.fromCharCode(97 + (byte % 26)),
    ).join(""),
  ).join(" ");
}

/** Lines of made-up words. `kept` gathers them, to be looked for later. */
function lines(marker, count, kept) {
  return Array.from({ length: count }, (_, i) => {
    if (i % 25 === 0) return `Section ${i / 25 + 1} for reference ${marker}.`;
    const line = words(10);
    kept.push(Buffer.from(line));
    return `${line}.`;
  });
}

// ---- pictures -----------------------------------------------------------------------------

function noise(side = SIDE) {
  return randomBytes(side * side * 3);
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

function png(marker) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(SIDE, 0);
  header.writeUInt32BE(SIDE, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const pixels = noise();
  const rows = [];
  for (let y = 0; y < SIDE; y += 1) {
    rows.push(Buffer.from([0]), pixels.subarray(y * SIDE * 3, (y + 1) * SIDE * 3));
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("tEXt", Buffer.from(`Comment\0${marker}`, "latin1")),
    pngChunk("IDAT", deflateSync(Buffer.concat(rows))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function bmp() {
  const row = Math.ceil((SIDE * 3) / 4) * 4;
  const header = Buffer.alloc(54);
  header.write("BM", 0, "latin1");
  header.writeUInt32LE(54 + row * SIDE, 2);
  header.writeUInt32LE(54, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(SIDE, 18);
  header.writeInt32LE(SIDE, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(24, 28);
  header.writeUInt32LE(row * SIDE, 34);
  return Buffer.concat([header, randomBytes(row * SIDE)]);
}

function tiff() {
  const pixels = noise();
  const tags = [
    [256, 4, 1, SIDE],
    [257, 4, 1, SIDE],
    [258, 3, 3, 8],
    [259, 3, 1, 1],
    [262, 3, 1, 2],
    [273, 4, 1, 8],
    [277, 3, 1, 3],
    [278, 4, 1, SIDE],
    [279, 4, 1, pixels.length],
  ];
  const ifdAt = 8 + pixels.length;
  const ifd = Buffer.alloc(2 + tags.length * 12 + 4 + 6);
  const bitsAt = ifdAt + ifd.length - 6;
  ifd.writeUInt16LE(tags.length, 0);
  tags.forEach(([tag, type, count, value], i) => {
    const at = 2 + i * 12;
    ifd.writeUInt16LE(tag, at);
    ifd.writeUInt16LE(type, at + 2);
    ifd.writeUInt32LE(count, at + 4);
    if (count === 3) ifd.writeUInt32LE(bitsAt, at + 8);
    else if (type === 3) ifd.writeUInt16LE(value, at + 8);
    else ifd.writeUInt32LE(value, at + 8);
  });
  for (let i = 0; i < 3; i += 1) ifd.writeUInt16LE(8, ifd.length - 6 + i * 2);
  const header = Buffer.from([0x49, 0x49, 42, 0, 0, 0, 0, 0]);
  header.writeUInt32LE(ifdAt, 4);
  return Buffer.concat([header, pixels, ifd]);
}

/** JPEG and WebP need an encoder, and every browser already has one. */
async function encodedByBrowser(browser, type) {
  const page = await browser.newPage();
  try {
    const base64 = await page.evaluate(
      async ({ side, pixels, type }) => {
        const bytes = Uint8Array.from(atob(pixels), (c) => c.charCodeAt(0));
        const canvas = new OffscreenCanvas(side, side);
        const context = canvas.getContext("2d");
        const image = context.createImageData(side, side);
        for (let i = 0, j = 0; i < bytes.length; i += 3, j += 4) {
          image.data.set([bytes[i], bytes[i + 1], bytes[i + 2], 255], j);
        }
        context.putImageData(image, 0, 0);
        const blob = await canvas.convertToBlob({ type, quality: 0.9 });
        if (blob.type !== type) throw new Error(`This browser can't write ${type}`);
        const out = new Uint8Array(await blob.arrayBuffer());
        let text = "";
        for (let i = 0; i < out.length; i += 8192) {
          text += String.fromCharCode(...out.subarray(i, i + 8192));
        }
        return btoa(text);
      },
      { side: SIDE, pixels: noise().toString("base64"), type },
    );
    return Buffer.from(base64, "base64");
  } finally {
    await page.close();
  }
}

// ---- PDF ----------------------------------------------------------------------------------

/** The number of the picture among the PDF's parts. */
const PICTURE = 12;

const PADDING = Buffer.from(
  "28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a",
  "hex",
);

function rc4(key, data) {
  const s = Uint8Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i += 1) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n += 1) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[n] = data[n] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

const md5 = (...parts) => createHash("md5").update(Buffer.concat(parts)).digest();

function passwordPad(password) {
  return Buffer.concat([Buffer.from(password, "latin1"), PADDING]).subarray(0, 32);
}

/**
 * Four pages: text, a picture, a blank page, and a table. `form` adds fields to fill in,
 * `password` locks it, and `damaged` cuts off the index at the end so it needs repairing.
 */
function pdf(marker, { form = false, password, damaged = false, kept = [] } = {}) {
  const id = randomBytes(16);
  let key;
  let encrypt;
  if (password) {
    const ownerEntry = rc4(md5(passwordPad(password)).subarray(0, 5), passwordPad(password));
    const permissions = Buffer.alloc(4);
    permissions.writeInt32LE(-4);
    key = md5(passwordPad(password), ownerEntry, permissions, id).subarray(0, 5);
    const user = rc4(key, PADDING);
    encrypt = `<< /Filter /Standard /V 1 /R 2 /O <${ownerEntry.toString("hex")}> /U <${user.toString("hex")}> /P -4 >>`;
  }
  const objects = [];
  const add = (dictionary, stream) => objects.push({ dictionary, stream });
  const escape = (text) => text.replace(/[\\()]/g, "\\$&");
  const textPage = (rows) =>
    Buffer.from(
      `BT /F1 11 Tf 14 TL 56 760 Td ${rows.map((row) => `(${escape(row)}) Tj T*`).join("\n")} ET`,
      "latin1",
    );
  const table = Array.from({ length: 8 }, (_, row) =>
    ["Item", "Place", "Total"]
      .map((head, column) => {
        const value =
          row === 0 ? head : column === 2 ? `${row * 12}` : WORDS[(row * 3 + column) % 20];
        return `BT /F1 11 Tf ${72 + column * 150} ${700 - row * 24} Td (${value}) Tj ET`;
      })
      .join("\n"),
  ).join("\n");
  const rules = Array.from({ length: 9 }, (_, i) => `66 ${718 - i * 24} m 516 ${718 - i * 24} l S`)
    .concat([66, 216, 366, 516].map((x) => `${x} 718 m ${x} 526 l S`))
    .join("\n");

  const pages = [4, 5, 6, 7];
  const fields = form
    ? " /AcroForm << /Fields [14 0 R] /NeedAppearances true /DR << /Font << /F1 3 0 R >> >> /DA (/F1 11 Tf 0 g) >>"
    : "";
  add(`<< /Type /Catalog /Pages 2 0 R${fields} >>`);
  add(`<< /Type /Pages /Count 4 /Kids [${pages.map((n) => `${n} 0 R`).join(" ")}] >>`);
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  pages.forEach((_, i) => {
    const widget = form && i === 0 ? " /Annots [14 0 R]" : "";
    add(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${8 + i} 0 R${widget} /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 12 0 R >> >> >>`,
    );
  });
  add("", textPage(lines(marker, 40, kept)));
  add(
    "",
    Buffer.concat([
      textPage([`Picture for ${marker}`]),
      Buffer.from("\nq 400 0 0 400 90 260 cm /Im1 Do Q"),
    ]),
  );
  add("", Buffer.from(" "));
  add("", Buffer.from(`${rules}\n${table}`));
  add(
    `/Type /XObject /Subtype /Image /Width ${SIDE} /Height ${SIDE} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`,
    deflateSync(noise()),
  );
  // The document's own title carries the marker too, for the tool that removes such details.
  const title = key
    ? `<${rc4(md5(key, Buffer.from([13, 0, 0, 0, 0])).subarray(0, 10), Buffer.from(marker)).toString("hex")}>`
    : `(${marker})`;
  add(`<< /Title ${title} >>`);
  if (form) {
    add(
      "<< /Type /Annot /Subtype /Widget /FT /Tx /T (FullName) /Rect [56 60 300 84] /F 4 /P 4 0 R /DA (/F1 11 Tf 0 g) /MK << /BC [0 0 0] >> >>",
    );
  }

  const parts = [Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1")];
  const offsets = [];
  let at = parts[0].length;
  const push = (data) => {
    const bytes = Buffer.from(data, "latin1");
    parts.push(bytes);
    at += bytes.length;
  };
  objects.forEach(({ dictionary, stream }, i) => {
    const number = i + 1;
    offsets.push(at);
    if (!stream) return push(`${number} 0 obj\n${dictionary}\nendobj\n`);
    const body = key
      ? rc4(md5(key, Buffer.from([number, number >> 8, 0, 0, 0])).subarray(0, 10), stream)
      : stream;
    if (number === PICTURE) kept.push(body);
    push(`${number} 0 obj\n<< ${dictionary} /Length ${body.length} >>\nstream\n`);
    parts.push(body);
    at += body.length;
    push("\nendstream\nendobj\n");
  });
  if (damaged) return Buffer.concat(parts);
  const start = at;
  push(
    `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${offsets
      .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
      .join(
        "",
      )}trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R /Info 13 0 R /ID [<${id.toString("hex")}> <${id.toString("hex")}>]${encrypt ? ` /Encrypt ${encrypt}` : ""} >>\nstartxref\n${start}\n%%EOF\n`,
  );
  return Buffer.concat(parts);
}

// ---- archives and books ---------------------------------------------------------------------

function zip(entries) {
  const local = [];
  const central = [];
  let at = 0;
  for (const [name, data] of entries) {
    const nameBytes = Buffer.from(name, "utf8");
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x5a21, 12);
    head.writeUInt32LE(crc32(data), 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBytes.length, 26);
    const listed = Buffer.alloc(46);
    listed.writeUInt32LE(0x02014b50, 0);
    listed.writeUInt16LE(20, 4);
    head.copy(listed, 6, 4, 30);
    listed.writeUInt32LE(at, 42);
    local.push(head, nameBytes, data);
    central.push(listed, nameBytes);
    at += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...local, directory, end]);
}

function epub(marker, kept) {
  const picture = png(marker);
  kept.push(picture);
  const text = (body) => Buffer.from(body, "utf8");
  const chapter = lines(marker, 60, kept)
    .map((line) => `<p>${line}</p>`)
    .join("");
  return zip([
    ["mimetype", text("application/epub+zip")],
    [
      "META-INF/container.xml",
      text(
        '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      ),
    ],
    [
      "OEBPS/book.opf",
      text(
        `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">${marker}</dc:identifier><dc:title>Made-up book ${marker}</dc:title><dc:language>en</dc:language></metadata><manifest><item id="c1" href="one.xhtml" media-type="application/xhtml+xml"/><item id="p1" href="one.png" media-type="image/png"/><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`,
      ),
    ],
    [
      "OEBPS/nav.xhtml",
      text(
        '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol><li><a href="one.xhtml">One</a></li></ol></nav></body></html>',
      ),
    ],
    [
      "OEBPS/one.xhtml",
      text(
        `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>One</title></head><body><h1>One</h1>${chapter}<p><img src="one.png" alt="dots"/></p></body></html>`,
      ),
    ],
    ["OEBPS/one.png", picture],
  ]);
}

function mobi(marker, kept) {
  const html = Buffer.from(
    `<html><head><title>Made-up book</title></head><body><h1>One</h1>${lines(marker, 900, kept)
      .map((line) => `<p>${line}</p>`)
      .join("")}</body></html>`,
    "utf8",
  );
  const pieces = [];
  for (let at = 0; at < html.length; at += 4096) pieces.push(html.subarray(at, at + 4096));
  const title = Buffer.from(`Made-up book ${marker}`, "utf8");
  const first = Buffer.alloc(16 + 232 + title.length + 4);
  first.writeUInt16BE(1, 0); // not compressed
  first.writeUInt32BE(html.length, 4);
  first.writeUInt16BE(pieces.length, 8);
  first.writeUInt16BE(4096, 10);
  first.write("MOBI", 16, "latin1");
  first.writeUInt32BE(232, 20);
  first.writeUInt32BE(2, 24);
  first.writeUInt32BE(65001, 28);
  first.writeUInt32BE(6, 36);
  for (let at = 40; at < 80; at += 4) first.writeUInt32BE(0xffffffff, at);
  first.writeUInt32BE(pieces.length + 1, 80);
  first.writeUInt32BE(248, 84);
  first.writeUInt32BE(title.length, 88);
  first.writeUInt32BE(9, 92);
  first.writeUInt32BE(6, 104);
  first.writeUInt32BE(pieces.length + 1, 108);
  first.writeUInt32BE(0xffffffff, 244);
  title.copy(first, 248);
  const records = [first, ...pieces, Buffer.from([0xe9, 0x8e, 0x0d, 0x0a])];
  const header = Buffer.alloc(78 + records.length * 8 + 2);
  header.write("Made_up_book", 0, "latin1");
  header.write("BOOKMOBI", 60, "latin1");
  header.writeUInt16BE(records.length, 76);
  let at = header.length;
  records.forEach((record, i) => {
    header.writeUInt32BE(at, 78 + i * 8);
    header.writeUInt32BE(i * 2, 82 + i * 8);
    at += record.length;
  });
  return Buffer.concat([header, ...records]);
}

// ---- the list --------------------------------------------------------------------------------

const TYPES = {
  pdf: ["application/pdf", "pdf"],
  "form-pdf": ["application/pdf", "pdf"],
  "locked-pdf": ["application/pdf", "pdf"],
  "damaged-pdf": ["application/pdf", "pdf"],
  png: ["image/png", "png"],
  jpg: ["image/jpeg", "jpg"],
  jfif: ["image/jpeg", "jfif"],
  webp: ["image/webp", "webp"],
  bmp: ["image/bmp", "bmp"],
  tiff: ["image/tiff", "tiff"],
  svg: ["image/svg+xml", "svg"],
  txt: ["text/plain", "txt"],
  md: ["text/markdown", "md"],
  csv: ["text/csv", "csv"],
  xml: ["application/xml", "xml"],
  json: ["application/json", "json"],
  rtf: ["application/rtf", "rtf"],
  eml: ["message/rfc822", "eml"],
  epub: ["application/epub+zip", "epub"],
  mobi: ["application/x-mobipocket-ebook", "mobi"],
  cbz: ["application/vnd.comicbook+zip", "cbz"],
};

export const FILE_KINDS = Object.keys(TYPES);

async function contents(kind, { textMarker: marker, typedMarker }, kept, browser) {
  switch (kind) {
    case "pdf":
      return pdf(marker, { kept });
    case "form-pdf":
      return pdf(marker, { form: true, kept });
    case "locked-pdf":
      return pdf(marker, { password: typedMarker, kept });
    case "damaged-pdf":
      return pdf(marker, { damaged: true, kept });
    case "png":
      return png(marker);
    case "jpg":
    case "jfif":
      return encodedByBrowser(browser, "image/jpeg");
    case "webp":
      return encodedByBrowser(browser, "image/webp");
    case "bmp":
      return bmp();
    case "tiff":
      return tiff();
    case "svg":
      // The words are kept together, because text split between many tags is mostly tags.
      return Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="700" height="200" viewBox="0 0 700 200"><title>${marker}</title><desc>${lines(marker, 600, kept).join("\n")}</desc><text x="20" y="40" font-size="12">${marker}</text><text x="20" y="80" font-size="12">${words(9)}</text></svg>`,
      );
    case "txt":
      return Buffer.from(lines(marker, 1200, kept).join("\n"));
    case "md":
      return Buffer.from(`# Made-up notes ${marker}\n\n${lines(marker, 900, kept).join("\n\n")}\n`);
    case "csv":
      return Buffer.from(
        `Reference,Words\n${lines(marker, 900, kept)
          .map((line, i) => `${i},${line}`)
          .join("\n")}\n`,
      );
    case "xml":
      return Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>\n<notes>\n${lines(marker, 700, kept)
          .map((line) => `  <note>${line}</note>`)
          .join("\n")}\n</notes>\n`,
      );
    case "json":
      return Buffer.from(
        JSON.stringify({ reference: marker, notes: lines(marker, 700, kept) }, null, 2),
      );
    case "rtf":
      return Buffer.from(
        `{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}\\f0\\fs22 ${lines(marker, 900, kept).join("\\par\n")}}`,
      );
    case "eml":
      return Buffer.from(
        `From: Made Up <made-up@example.com>\r\nTo: Nobody <nobody@example.com>\r\nSubject: Reference ${marker}\r\nDate: Mon, 02 Nov 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${lines(marker, 700, kept).join("\r\n")}\r\n`,
      );
    case "epub":
      return epub(marker, kept);
    case "mobi":
      return mobi(marker, kept);
    case "cbz":
      return zip([
        ["01.png", png(marker)],
        ["02.png", png(marker)],
      ]);
    default:
      throw new Error(`No test file called ${kind}`);
  }
}

/** Build the files for one run. `markers` are the run's own, so two runs never share a file. */
export async function makeFiles(kinds, markers, browser) {
  const files = [];
  for (const [i, kind] of kinds.entries()) {
    const [mimeType, extension] = TYPES[kind];
    const kept = [];
    const buffer = await contents(kind, markers, kept, browser);
    const twin = async () =>
      contents(kind, { textMarker: newMarker("TQ"), typedMarker: newMarker("PQ") }, [], browser);
    files.push({
      label: kinds.length > 1 ? `file ${i + 1}` : "the file",
      name: `private ${markers.nameMarker} ${i + 1}.${extension}`,
      mimeType,
      buffer,
      // The parts worth looking for: the words and pictures, without the formatting around them.
      // A picture file is one part, and two others like it show what is only its format.
      pieces: kept.length ? kept : [buffer],
      twins: [await twin(), await twin()],
    });
  }
  return files;
}
