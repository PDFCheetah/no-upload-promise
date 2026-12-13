// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

/**
 * **Which social app's built-in browser this page is open in, if any.**
 *
 * A link tapped in Threads, Instagram, Facebook or TikTok opens inside that app, not in Safari or
 * Chrome, and those built-in browsers do not always run a page's workers. `errors.ts` reads this to
 * add the one thing that helps: open the page in the phone's own browser.
 *
 * Matched on the tokens each app adds to the user agent. A plain Android WebView (`; wv)`) is not
 * on the list on purpose, because workers run there without trouble, so a reader anywhere else sees
 * no difference.
 *
 * Nothing here leaves the device: the user agent is read in the page, and the answer is not sent
 * anywhere.
 */
export type InAppBrowser =
  | "Threads"
  | "Instagram"
  | "Messenger"
  | "Facebook"
  | "TikTok"
  | "LinkedIn"
  | "Snapchat"
  | "Pinterest";

/**
 * In order: Threads and Messenger first, because Meta's apps share tokens and the more specific
 * one must win. Threads calls itself `Barcelona`, its internal name, on both platforms.
 */
const SIGNATURES: readonly (readonly [InAppBrowser, RegExp])[] = [
  ["Threads", /\bBarcelona [\d.]+/],
  ["Instagram", /\bInstagram [\d.]+/],
  ["Messenger", /FBAN\/Messenger|\bOrca-Android\b/],
  ["Facebook", /FBAN\/|FBAV\/|FB_IAB\//],
  // TikTok's own app tokens only: `BytedanceWebview` is also sent by other apps, and naming the
  // wrong app would send the reader looking for a menu that is not there.
  ["TikTok", /\bmusical_ly_|\btrill_\d|\bTikTok\b/],
  ["LinkedIn", /\bLinkedInApp\b/],
  ["Snapchat", /\bSnapchat\b/],
  ["Pinterest", /\bPinterest\//],
];

/**
 * The app, and the phone's own browser to open the page in instead. On iOS that is Safari: Chrome
 * there runs on the same WebKit view an app's browser does, so it is not the clearly different
 * engine the advice promises. On Android it is Chrome.
 */
export type InAppBrowserMatch = { app: InAppBrowser; openIn: "Safari" | "Chrome" };

export function inAppBrowserFor(userAgent: string): InAppBrowserMatch | null {
  for (const [app, signature] of SIGNATURES) {
    if (signature.test(userAgent)) {
      return { app, openIn: /\b(iPhone|iPad|iPod)\b/.test(userAgent) ? "Safari" : "Chrome" };
    }
  }
  return null;
}

/** The current page's answer; `null` where there is no `navigator`, as on the server. */
export function currentInAppBrowser(): InAppBrowserMatch | null {
  const userAgent = globalThis.navigator?.userAgent;
  return typeof userAgent === "string" ? inAppBrowserFor(userAgent) : null;
}

/** The sentence that follows a failure the reader's browser caused, said in the app's own name. */
export function inAppBrowserAdvice({ app, openIn }: InAppBrowserMatch): string {
  return `This page is open in the ${app} app's built-in browser, which cannot always run this. Open the page in ${openIn} from the app's menu and try again.`;
}

/**
 * An Android link that opens `href` in Chrome, out of the app's WebView. Chrome-only by design:
 * `inAppBrowserFor` names Chrome as the Android browser to switch to, and a package-less intent
 * would show a chooser that some apps' WebViews refuse to raise.
 *
 * The query goes with the page, so it opens where the reader was, and
 * `S.browser_fallback_url` is the page itself, so where Chrome is missing or the WebView refuses an
 * `intent:` link the tap reloads the page rather than showing an unknown-scheme error.
 */
export function chromeIntentUrl(href: string): string {
  const url = new URL(href);
  const scheme = url.protocol.replace(":", "");
  return `intent://${url.host}${url.pathname}${url.search}#Intent;scheme=${scheme};package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(url.href)};end`;
}

/**
 * What to tell a reader about saving a result in an app's browser. On iOS the share sheet's Save to
 * Files works where a download opens the file over the page or does nothing; on Android an app's
 * WebView usually cannot hand a `blob:` download to the system at all.
 */
export function inAppSaveAdvice({ app, openIn }: InAppBrowserMatch, canShare: boolean): string {
  return canShare
    ? `In the ${app} app's browser a download can open the file over this page. Share, then Save to Files, keeps it.`
    : `If nothing downloads, the ${app} app's browser blocked it. Open this page in ${openIn} and run the tool again.`;
}
