# The code that carries your file

This is the code PDFCheetah's website runs. Only comments differ: each file has a licence line added,
and some comments were rewritten for readers here. The files cover the path your file takes
on your device: from the page to a background worker, into your browser's private storage while a
job runs, from one tool to the next, and then deletion.

Start with these:

| File                                                | What it does                                                                                       |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `src/lib/document-engine/worker-client.ts`          | Starts a worker, gives it the file, and stops it                                                   |
| `src/lib/document-engine/worker-entry.ts`           | The worker's side of that conversation                                                             |
| `src/lib/document-engine/worker-protocol.ts`        | The shape of the messages they exchange                                                            |
| `src/lib/document-engine/storage/opfs-job-store.ts` | Keeps working copies in the browser's private storage                                              |
| `src/lib/document-engine/handoff.ts`                | Passes a finished file to the next tool without saving it to your downloads                        |
| `src/lib/document-engine/local-data.ts`             | "Delete local files": removes what the tools have kept                                             |
| `src/lib/document-engine/start-cleanup.ts`          | Clears old copies when you next open the site                                                      |
| `src/pwa/share-target.ts`                           | Receives a PDF shared to the installed Android app, and says so if the phone sent it to us instead |

The code inside the workers that edits, compresses and converts PDFs isn't here. You don't need it
to check the promise: the check sees everything that leaves the browser, whatever code sent it.

To check that the files are complete and fit together:

```sh
npx -p typescript tsc --noEmit -p file-path
```

Licensed under [AGPL-3.0-only](../LICENSES/AGPL-3.0-only.txt).
