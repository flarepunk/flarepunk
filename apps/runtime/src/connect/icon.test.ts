import { iconCandidates, pickIconHref, resolveIconUrl } from "./icon.ts";

function assertEqual<T>(actual: T, expected: T, message: string) {
  if (actual !== expected) throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
}

function assertDeepEqual(actual: unknown, expected: unknown, message: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}\nactual: ${JSON.stringify(actual)}\nexpected: ${JSON.stringify(expected)}`);
  }
}

const page = "https://example.com/app/";

assertEqual(resolveIconUrl("/favicon-32.png", page), "https://example.com/favicon-32.png", "relative icon");
assertEqual(resolveIconUrl("https://cdn.example.com/og.png", page), "https://cdn.example.com/og.png", "absolute cdn");
assertEqual(resolveIconUrl("data:image/png;base64,xx", page), null, "skip data");
assertEqual(resolveIconUrl("javascript:alert(1)", page), null, "skip javascript");
assertEqual(resolveIconUrl("http://example.com/x.png", page), null, "http rejected");
assertEqual(resolveIconUrl("//cdn.example.com/a.png", page), "https://cdn.example.com/a.png", "protocol-relative");

const appleFirst = `
  <link rel="icon" href="/favicon.ico">
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
  <meta property="og:image" content="https://example.com/og.png">
`;
assertEqual(pickIconHref(appleFirst, page), "https://example.com/apple-touch-icon.png", "apple-touch beats favicon and og");

const pngOverIco = `
  <link rel="icon" type="image/x-icon" href="/favicon.ico">
  <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
`;
assertEqual(pickIconHref(pngOverIco, page), "https://example.com/favicon-32.png", "png icon beats ico");

const svgOverPng = `
  <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
`;
assertEqual(pickIconHref(svgOverPng, page), "https://example.com/favicon.svg", "svg icon beats small png");

const ogFallback = `<meta property="og:image" content="/share.jpg">`;
assertEqual(pickIconHref(ogFallback, page), "https://example.com/share.jpg", "og:image when no icons");

const twitter = `<meta name="twitter:image" content="https://example.com/tw.png">`;
assertEqual(pickIconHref(twitter, page), "https://example.com/tw.png", "twitter:image when no icons");

const empty = iconCandidates("", page);
assertDeepEqual(empty, ["https://example.com/favicon.ico"], "empty html still offers /favicon.ico");

const quoted = `<link rel='apple-touch-icon' href='/touch.png'>`;
assertEqual(pickIconHref(quoted, page), "https://example.com/touch.png", "single-quoted attrs");

console.log("icon tests passed");
