/**
 * @fileoverview External link previews (Keep-style unfurl cards): URL
 * extraction from note text, best-effort OpenGraph fetching with a
 * bounded-concurrency cache, and the shared card renderer used by the
 * board, editor, and quick view. Previews always render at the bottom
 * of a note's content, below text and checklists, like Google Keep.
 */

import { t } from './i18n';
import { isPublicFetchUrl, isSafeImageUrl } from './url-safety';

const URL_PATTERN = /https?:\/\/[^\s<>"'\]]+/g;
const TRAILING_PUNCT = /[.,;:!?]+$/;

/** Extracts external URLs from note text, de-duplicated in first-seen order. */
export function extractUrls(text: string): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    let url = match[0];
    // Trim sentence punctuation, then closing parens that are unbalanced
    // within the URL (those belong to the surrounding prose or markdown
    // link syntax); repeat until stable.
    for (;;) {
      const beforeParen = url;
      while (url.endsWith(')')) {
        const opens = url.split('(').length - 1;
        const closes = url.split(')').length - 1;
        if (closes <= opens) break;
        url = url.slice(0, -1);
      }
      url = url.replace(TRAILING_PUNCT, '');
      if (url === beforeParen) break;
    }
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
    if (out.length >= 12) break;
  }
  return out;
}

/** Hostname for display, empty when the URL cannot be parsed. */
export function urlHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Decoded OpenGraph/page metadata for one URL. */
export interface LinkMeta {
  title?: string;
  image?: string;
}

const metaCache = new Map<string, LinkMeta>();
const metaInFlight = new Map<string, Promise<LinkMeta>>();
const MAX_CONCURRENT_FETCHES = 3;
let activeFetches = 0;
const fetchQueue: Array<() => void> = [];

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_whole, digits: string) => {
      const codePoint = Number(digits);
      return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : '\uFFFD';
    });
}

const MAX_META_TAGS_SCANNED = 500;

/**
 * Bounded single-pass scanner for <meta property/name content> pairs.
 * Linear in the (already size-capped) HTML: tag boundaries are found with
 * indexOf, quoted attribute values are honored while locating a tag end,
 * comments are skipped, and the scan stops after MAX_META_TAGS_SCANNED
 * meta tags or once every wanted property is found. This replaces a
 * backtracking regex whose hostile-input cost grew quadratically.
 */
export function scanMetaTags(html: string, wantedProperties: string[]): Map<string, string> {
  const wanted = new Set(wantedProperties.map((property) => property.toLocaleLowerCase()));
  const found = new Map<string, string>();
  const lower = html.toLocaleLowerCase();
  let examined = 0;
  let pos = 0;
  while (examined < MAX_META_TAGS_SCANNED && found.size < wanted.size) {
    const lt = lower.indexOf('<', pos);
    if (lt < 0) break;
    if (lower.startsWith('<!--', lt)) {
      const close = lower.indexOf('-->', lt + 4);
      if (close < 0) break;
      pos = close + 3;
      continue;
    }
    if (!lower.startsWith('<meta', lt)) {
      pos = lt + 1;
      continue;
    }
    const after = lower[lt + 5];
    if (after !== undefined && !/[\s/>]/.test(after)) {
      pos = lt + 5;
      continue;
    }
    examined += 1;
    let end = lt + 5;
    let quote: string | null = null;
    while (end < html.length) {
      const char = html[end];
      if (quote) {
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '>') {
        break;
      }
      end += 1;
    }
    if (end >= html.length) break;
    const tag = html.slice(lt, end);
    const attrs = new Map<string, string>();
    const attrPattern = /([a-zA-Z][a-zA-Z0-9-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrPattern.exec(tag)) !== null) {
      const name = attrMatch[1].toLocaleLowerCase();
      if (!attrs.has(name)) attrs.set(name, attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '');
    }
    const property = (attrs.get('property') ?? attrs.get('name') ?? '').trim().toLocaleLowerCase();
    const content = attrs.get('content');
    if (property && wanted.has(property) && content !== undefined && !found.has(property)) {
      found.set(property, decodeEntities(content).trim());
    }
    pos = end + 1;
  }
  return found;
}

/** Extracts one meta property value (see scanMetaTags for the bounds). */
export function extractMetaContent(html: string, property: string): string | undefined {
  return scanMetaTags(html, [property]).get(property.toLocaleLowerCase());
}

async function fetchMetaUncached(url: string): Promise<LinkMeta> {
  // Opening a note must never surprise-contact loopback or private-network
  // addresses embedded in untrusted note content.
  if (!isPublicFetchUrl(url)) return {};
  let timer: number | undefined;
  try {
    const { requestUrl } = await import('obsidian');
    const response = await Promise.race([
      requestUrl({ url, throw: false, headers: { accept: 'text/html' } }),
      new Promise<null>((resolve) => {
        timer = window.setTimeout(() => resolve(null), 6000);
      }),
    ]);
    if (!response || response.status < 200 || response.status >= 400) return {};
    const html = response.text.slice(0, 200000);
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const meta: LinkMeta = {};
    const ogTags = scanMetaTags(html, ['og:title', 'og:image']);
    const ogTitle = ogTags.get('og:title');
    const pageTitle = titleMatch
      ? decodeEntities(titleMatch[1]).trim().replace(/\s+/g, ' ')
      : undefined;
    if (ogTitle) meta.title = ogTitle;
    else if (pageTitle) meta.title = pageTitle;
    const image = ogTags.get('og:image');
    if (image) {
      let resolved = image;
      try {
        resolved = new URL(image, url).toString();
      } catch {
        // Keep the raw value; the safety checks below decide whether to use it.
      }
      // A preview thumbnail is also a network fetch: only public http(s)
      // destinations (or inert raster data:) may be loaded.
      if (
        isPublicFetchUrl(resolved) ||
        (isSafeImageUrl(resolved) && resolved.startsWith('data:'))
      ) {
        meta.image = resolved;
      }
    }
    return meta;
  } catch {
    return {};
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
  }
}

function scheduleFetch(url: string): Promise<LinkMeta> {
  const existing = metaInFlight.get(url);
  if (existing) return existing;
  const promise = new Promise<LinkMeta>((resolve) => {
    const run = (): void => {
      activeFetches += 1;
      void fetchMetaUncached(url)
        .catch((): LinkMeta => ({}))
        .then((meta) => {
          metaCache.set(url, meta);
          activeFetches -= 1;
          metaInFlight.delete(url);
          resolve(meta);
          const next = fetchQueue.shift();
          next?.();
        });
    };
    if (activeFetches < MAX_CONCURRENT_FETCHES) run();
    else fetchQueue.push(run);
  });
  metaInFlight.set(url, promise);
  return promise;
}

/** Returns cached metadata for a URL, fetching it (bounded, cached) when asked. */
export function linkMeta(url: string, fetch: boolean): LinkMeta | undefined {
  const cached = metaCache.get(url);
  if (cached || !fetch) return cached;
  void scheduleFetch(url);
  return undefined;
}

/** Subscribes to a URL's metadata arriving (immediately when cached). */
export function onLinkMeta(url: string, callback: (meta: LinkMeta) => void): void {
  const cached = metaCache.get(url);
  if (cached) {
    callback(cached);
    return;
  }
  void scheduleFetch(url).then(callback);
}

const MAX_PREVIEWS = 5;

/**
 * Renders link preview cards into a host element (bottom of note
 * content). Cards appear instantly with domain + URL; OpenGraph title
 * and thumbnail fill in asynchronously when fetching is enabled.
 */
export function renderLinkPreviews(
  host: HTMLElement,
  urls: string[],
  options: { fetchMeta: boolean },
): void {
  host.empty();
  if (!urls.length) {
    host.addClass('is-empty');
    return;
  }
  host.removeClass('is-empty');
  const shown = urls.slice(0, MAX_PREVIEWS);
  for (const url of shown) {
    const card = host.createEl('a', {
      cls: 'mb-link-card',
      attr: { href: url, target: '_blank', rel: 'noopener', 'data-link-url': url },
    });
    card.addEventListener('click', (event) => event.stopPropagation());
    const thumb = card.createSpan({ cls: 'mb-link-thumb' });
    const host2 = urlHost(url);
    thumb.setText((host2.split('.')[0]?.[0] ?? '•').toLocaleUpperCase());
    const body = card.createSpan({ cls: 'mb-link-body' });
    const titleEl = body.createSpan({ cls: 'mb-link-title', text: host2 || url });
    body.createSpan({ cls: 'mb-link-domain', text: host2 });
    const known = linkMeta(url, options.fetchMeta);
    const apply = (meta: LinkMeta): void => {
      if (!card.isConnected) return;
      if (meta.title) titleEl.textContent = meta.title;
      if (meta.image && isSafeImageUrl(meta.image)) {
        const img = thumb.createEl('img', {
          cls: 'mb-link-thumb-img',
          attr: { src: meta.image, alt: '', loading: 'lazy' },
        });
        img.addEventListener('load', () => thumb.addClass('has-image'));
        img.addEventListener('error', () => img.remove());
      }
    };
    if (known) apply(known);
    else if (options.fetchMeta) onLinkMeta(url, apply);
  }
  if (urls.length > MAX_PREVIEWS) {
    host.createDiv({
      cls: 'mb-link-more',
      text: t('linkPreview.moreLinks', { count: urls.length - MAX_PREVIEWS }),
    });
  }
}
