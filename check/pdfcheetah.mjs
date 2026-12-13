// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Standard League Ltd
/**
 * How to use each of PDFCheetah's tools, the way a person would: add the file, press the main
 * button, press Download. Where a tool has a box to type in, a marked word goes into it, because
 * the promise covers what you type as well as your file.
 */
export const SITE = "https://www.pdfcheetah.com";

const WAIT = 120_000;
const button = (page, name) => page.getByRole("main").getByRole("button", { name }).first();

async function addFiles(page, files) {
  await page.locator("main input[type=file]").first().setInputFiles(files);
}

async function press(page, name) {
  await button(page, name).click({ timeout: WAIT });
}

async function download(page, name = /^Download/) {
  const ready = button(page, name);
  await ready.waitFor({ timeout: WAIT });
  const [file] = await Promise.all([
    page.waitForEvent("download", { timeout: WAIT }),
    ready.click(),
  ]);
  return file;
}

/** Most tools: add, change something if needed, press the main button, download. */
function tool(files, main, change) {
  return {
    files: [files].flat(),
    async run(page, kit) {
      await addFiles(page, kit.files);
      if (change) await change(page, kit);
      await press(page, main);
      return download(page);
    },
  };
}

const type =
  (label) =>
  async (page, { typed }) => {
    await page.getByRole("main").getByLabel(label).first().fill(typed, { timeout: WAIT });
  };

const pictures = (kind) => tool(kind, /^Create PDF from/);

export const TASKS = {
  "add-page-numbers-to-pdf": tool("pdf", "Create numbered PDF", type("Before the number")),
  "add-page-to-pdf": tool("pdf", /^Export|^Create/, (page) =>
    press(page, "Duplicate selected pages"),
  ),
  "bates-numbering": tool("pdf", /^Bates number/, type("Prefix")),
  "bmp-to-pdf": pictures("bmp"),
  "cbz-to-pdf": pictures("cbz"),
  "compare-pdf": {
    files: ["pdf", "pdf"],
    async run(page, { files }) {
      await addFiles(page, files[0]);
      await button(page, "Add the second PDF").waitFor({ timeout: WAIT });
      await addFiles(page, files[1]);
      await press(page, "Compare PDFs");
      return download(page);
    },
  },
  "compress-pdf": tool("pdf", "Make this PDF smaller"),
  "crop-pdf": tool("pdf", "Create cropped PDF", (page) =>
    page.getByRole("main").getByLabel("Narrow trim").check({ timeout: WAIT }),
  ),
  "csv-to-pdf": tool("csv", "Create PDF"),
  "delete-pdf-pages": tool("pdf", "Create trimmed PDF", async (page) => {
    await page.getByRole("main").getByLabel("Pages", { exact: true }).fill("2", { timeout: WAIT });
    await press(page, "Delete selected pages");
  }),
  "edit-pdf": tool("pdf", "Create edited PDF", async (page, { typed }) => {
    await press(page, "Add text");
    await press(page, /^Place/);
    await page.getByRole("main").getByLabel("Text", { exact: true }).fill(typed, { timeout: WAIT });
  }),
  "eml-to-pdf": tool("eml", "Create PDF"),
  "epub-to-pdf": tool("epub", "Create PDF"),
  "extract-images-from-pdf": tool("pdf", "Extract images"),
  "extract-pdf-pages": tool("pdf", /^Extract 2 pages$/, (page) =>
    page.getByRole("main").getByLabel("Pages", { exact: true }).fill("1-2", { timeout: WAIT }),
  ),
  "fill-pdf-form": tool("form-pdf", "Save filled PDF", type("FullName")),
  "flatten-pdf": tool("form-pdf", "Create flattened PDF"),
  "image-to-pdf": pictures("png"),
  "jfif-to-pdf": pictures("jfif"),
  "jpg-to-pdf": pictures("jpg"),
  "json-to-pdf": tool("json", "Create PDF"),
  "markdown-to-pdf": tool("md", "Create PDF"),
  "merge-pdf": tool(["pdf", "pdf"], /^Merge \d+ pages$/),
  "mobi-to-pdf": tool("mobi", "Create PDF"),
  "multiple-pages-per-sheet": tool("pdf", /^Create/),
  "organize-pdf": tool("pdf", /^Export|^Create/, (page) => press(page, "Reverse all pages")),
  "password-protect-pdf": tool("pdf", "Lock this PDF", async (page, kit) => {
    await type("Set password to lock this PDF")(page, kit);
    await type("Type it again")(page, kit);
  }),
  "pdf-dark-mode": tool("pdf", "Create dark PDF"),
  "pdf-to-a4": tool("pdf", "Resize pages"),
  "pdf-to-black-and-white": tool("pdf", "Create grayscale PDF"),
  "pdf-to-csv": tool("pdf", /^Convert \d+ pages? to CSV$/),
  "pdf-to-epub": tool("pdf", /^Convert \d+ pages? to EPUB$/, type("Title")),
  "pdf-to-html": tool("pdf", /^Convert \d+ pages? to HTML$/, type("Page title")),
  "pdf-to-image": tool("pdf", /^Convert \d+ pages?/),
  "pdf-to-jpg": tool("pdf", /^Convert \d+ pages? to JPG$/),
  "pdf-to-json": tool("pdf", "Export as JSON"),
  "pdf-to-markdown": tool("pdf", /^Convert \d+ pages? to Markdown$/),
  "pdf-to-png": tool("pdf", /^Convert \d+ pages? to PNG$/),
  "pdf-to-text": tool("pdf", /^Extract text from \d+ pages?$/),
  "pdf-to-tiff": tool("pdf", /^Convert \d+ pages? to TIFF$/),
  "pdf-to-zip": tool("pdf", /^Create ZIP of/),
  "photo-to-pdf": pictures("jpg"),
  "png-to-pdf": pictures("png"),
  "remove-blank-pages-from-pdf": tool("pdf", "Create the shorter PDF", async (page) => {
    await page.getByRole("main").getByLabel("Pages", { exact: true }).fill("3", { timeout: WAIT });
    await press(page, "Remove selected pages");
  }),
  "remove-metadata-from-pdf": tool("pdf", "Create cleaned PDF", type("Subject")),
  "repair-pdf": tool("damaged-pdf", "Repair PDF"),
  "resize-pdf": tool("pdf", "Make this PDF smaller"),
  "reverse-pdf-pages": tool("pdf", "Create reversed PDF"),
  "rotate-pdf": tool("pdf", "Create rotated PDF", (page) => press(page, "Rotate right 90°")),
  "rtf-to-pdf": tool("rtf", "Create PDF"),
  "scan-to-pdf": tool("jpg", /^Create/),
  "screenshot-to-pdf": pictures("png"),
  "sign-pdf": tool("pdf", "Create signed PDF", async (page, { typed }) => {
    await press(page, "Type it");
    await page.getByRole("main").getByRole("textbox").first().fill(typed, { timeout: WAIT });
    await press(page, "Add to page 1");
  }),
  "split-pdf": tool("pdf", "Create PDFs and ZIP", (page) =>
    page
      .getByRole("main")
      .getByLabel(/^Every page separately/)
      .check({ timeout: WAIT }),
  ),
  "summarize-pdf": tool("pdf", /^Summarize/),
  "svg-to-pdf": tool("svg", "Create PDF"),
  "text-to-pdf": tool("txt", "Create PDF"),
  "tiff-to-pdf": pictures("tiff"),
  "unlock-pdf": tool("locked-pdf", "Remove the password", async (page, kit) => {
    await type("This PDF’s password")(page, kit);
    await press(page, "Open this PDF");
  }),
  "watermark-pdf": tool("pdf", "Create watermarked PDF", type("The word")),
  "webp-to-pdf": pictures("webp"),
  "xml-to-pdf": tool("xml", "Create PDF"),
};
