# The No Upload Promise: check it yourself

PDFCheetah says its PDF tools work on your device and never send your file anywhere. You
shouldn't have to take our word for that. This repository lets you test it, on our live website,
with one command. The same test works on any other website that handles files.

```sh
npm install
npx playwright install chromium
npm run check -- merge-pdf
```

You need [Node.js](https://nodejs.org) 22.2 or newer.

## What the check does

It opens the website in a fresh browser and gives it a made-up file, then runs two tests.

**1. Watch it.** The file has random markers hidden in its name and its text, and another marker is
typed in wherever a tool has a box to type in. The browser keeps a log of every byte it sends, and
the check searches all of it for the markers, for the file's own words and pictures, and for
compressed and Base64 copies of any of them. The website can't see the log or change it.

Separately, every byte that leaves the browser is counted, and so are the names of the websites it
asks for. Scrambling a file hides what it says but not its size, so more than 8 KB leaving because of
your file is never a pass, with one exception described below. The log and the count have to agree.

**2. Cut the connection.** The check opens the page, cuts the browser off from the internet, and only
then adds the file. If you still get your finished file, no server did the work.

After each test it connects again if it was cut off, waits 10 seconds, leaves the page and comes back
to it, in case the website kept something to send later. Anything extra that is sent on coming back
counts towards the same 8 KB. Anything over that limit that the check can't explain, and any message
it can't unpack, is "not clear", never a pass.

Here is a real result, from `npm run check -- merge-pdf`. Your numbers will differ a little.

```text
merge-pdf
PASS  Watch it
  Your made-up file: 2.47 MB. Left the browser after you added it: 1.3 KB.
    1.3 KB to www.pdfcheetah.com:443
  Coming back afterwards: 1.2 KB. A visit normally takes 893 B.
PASS  Cut the connection
  Your made-up file: 2.47 MB. Left the browser after you added it: 3.1 KB.
    3.1 KB to www.pdfcheetah.com:443
  Coming back afterwards: 1.5 KB. A visit normally takes 893 B.
  The tool finished its work with no connection.

1 of 1 passed both tests.
```

A check that can't fail proves nothing, so `npm test` runs it against small websites that cheat: they
scramble the file, compress it, send it from a background worker, hide it in web addresses, send it as
you leave, or keep it for your next visit. It has to catch every one. (It needs `openssl`,
which Macs and most Linux computers already have.)

## Use it

| To check                                 | Run                                    |
| ---------------------------------------- | -------------------------------------- |
| One PDFCheetah tool                      | `npm run check -- compress-pdf`        |
| All 62 tools                             | `npm run check -- --all`               |
| Any other website                        | `npm run check -- https://example.com` |
| The rules our workers are served with    | `npm run headers`                      |
| That the check catches cheating websites | `npm test`                             |

For another website, a browser window opens and you use the site yourself. When you press its button
to choose a file, the made-up file is added for you. Read the site's terms before you test it, and
never use a real document. Busy websites often send more than 8 KB of ordinary traffic. That shows as
"not clear", which is not an accusation: it means this check can't tell.

Add `--json results.json` to save every request made after the file was added, with the words of any
short, plain message that was posted. The check runs in Chromium, the browser Chrome and Edge are
built on. `npm run check -- --help` lists its options.

## What our workers can connect to

Most of the work on your PDF happens in background workers. Our website serves five of them with a
rule that makes the browser refuse any fetch, upload or socket they try to open. The others may each
load from one folder: font data for drawing pages, converters for pictures, and language data for
reading text in pictures. Those rules name the same folder on our development site and on your own
computer too, which we use for testing.

`npm run headers` reads the rules from the live website and compares them with
[`headers/worker-headers.json`](headers/worker-headers.json).

## The code that carries your file

[`file-path/`](file-path/) is the code our website uses to carry your file from the page to a worker
and back, keep the working copy in your browser's private storage, and delete it. It is published to
be read. It is not the whole of PDFCheetah, and it won't run as a website by itself.

## What this doesn't show

- **It is not an audit.** We wrote this check, and no outside firm has reviewed it or PDFCheetah.
- **A pass is about one visit.** It says what that page did, in that browser, at that time. That is why
  it is set to run on every tool each week, in public, under this repository's Actions tab.
- **It covers the website's 62 tools, used one job at a time.** It doesn't cover our paid features, our
  desktop app or our browser extension.
- **A small leak could hide.** If a page scrambled a little of your file before sending it, or cut it
  into tiny pieces, the search wouldn't recognise it, and under 8 KB it would pass. A website that
  pads every ordinary visit with junk could hide up to 10 KB more in the next one. The exact counts
  are in every result so that you can judge them.
- **A patient leak could hide.** Something sent more than 10 seconds later, or days later, would be
  missed. `--wait` makes the check wait longer.
- **A website could notice it is being tested.** An automated browser says that it is one, so a
  website could behave well for the check and badly for you. You can repeat the second test yourself, in
  your own browser: open a tool, turn off your Wi-Fi, then add your file.
- **You can't match this code to the live site byte for byte.** The website's scripts are packed before
  they are served. The two tests are the evidence. The code explains how it works.
- **The page itself can reach our server.** It has to, to load and to send the anonymous usage counts
  we list on [our safety page](https://www.pdfcheetah.com/is-pdfcheetah-safe).
- **Files from your own cloud drive travel, by design.** If you open a file from Google Drive,
  OneDrive or iCloud Drive, or save one to it, the file travels between your device and that drive,
  never to us. The check doesn't use a drive.
- **Some PDFs reveal their writing system.** A PDF in Chinese, Japanese or Korean can make the page
  load a character table from our website, and which table it asks for shows the writing system. The
  made-up files are in English, so the check doesn't show this.

**One exception, on Android.** If you share a PDF to the installed PDFCheetah app from another app,
and the app's data on your phone has been cleared, nothing on the phone is there to catch the file, so
Android sends it to our server. The server doesn't read, keep or log it, and the next page tells you it
happened. Adding a file on the website itself isn't affected.

Our [privacy policy](https://www.pdfcheetah.com/privacy) explains both of these.

## If you find a problem

If any tool sends a file, its name or something typed into it, please
[open an issue](../../issues) with the result. For anything sensitive, use the address in our
[`security.txt`](https://www.pdfcheetah.com/.well-known/security.txt). If we confirm it, the
promise comes off that tool, and the
[No Upload Promise page](https://www.pdfcheetah.com/guides/no-upload-promise) records what happened
and when it was fixed.

We don't take outside changes to the code here, because `file-path/` is a copy of what runs on our
website. Issues are read and welcome.

## Licences

| Part                           | Licence                                     |
| ------------------------------ | ------------------------------------------- |
| Everything except `file-path/` | [MIT](LICENSES/MIT.txt)                     |
| `file-path/`                   | [AGPL-3.0-only](LICENSES/AGPL-3.0-only.txt) |
| PDFCheetah's name and logo     | Not licensed                                |

Copyright © 2026 Standard League Ltd.
