import { createHash } from "node:crypto";
import * as cheerio from "cheerio";
import { logger } from "./logger";
import { createCrawlRetryTracker, createCrawlRetryBudget, type CrawlRetryBudget, type RetryMetadata } from "./crawl-retry-tracker";
import { LANG_PREFIX_RE, getPathLanguage as urlLang } from "./language-path";
import { checkHttpsRedirect, type HttpsRedirectStatus } from "./https-redirect";
export { checkHttpsRedirect } from "./https-redirect";
import type { CrawlExclusionMatcher } from "./crawl-exclusions.js";
import {
  classifyFetchError,
  fetchErrorCause,
  classifyHttpStatus,
  detectBlockedContent,
  type CrawlFailReason,
} from "./fetch-diagnostics";

export interface CrawledPage {
  url: string;
  finalUrl?: string;
  html: string;
  contentType: string | null;
  statusCode: number;
  responseTime: number;
  ttfb: number;
  retries?: number;
}

export interface HreflangVariant {
  lang: string;
  url: string;
}

export interface CrawlFailure {
  url: string;
  reason: CrawlFailReason;
  statusCode?: number;
  retries?: number;
}

export interface CrawlReliability {
  attempted: number;
  succeeded: number;
  failed: number;
  failures: CrawlFailure[];
  timedOut?: boolean;
  techPhaseMs?: number;
  pagePhaseMs?: number;
  maxPages?: number;
  serverErrors?: number;
  transientErrors?: number;
  recoveredAfterRetry?: number;
}

export interface SitemapResolution {
  topLevelEntries: number;
  filesRead: number;
  filesFailed: number;
  filesSkipped: number;
  nested: boolean;
  nestedExample: string[] | null;
  complete: boolean;
  pageUrlCount: number;
  hasImage: boolean;
  hasVideo: boolean;
}

export interface CrawlResult {
  pages: CrawledPage[];
  skipped: { otherLanguage: number; excludedPath: number; duplicate: number; nonContent: number; urls: string[] };
  siteLanguage: SiteLanguage;
  languageVariant: { from: string; to: string; fromLang: string | null; toLang: "de" | "en" } | null;
  homepageFailReason?: CrawlFailReason | null;
  homepageRedirect?: { from: string; to: string } | null;
  timedOut: boolean;
  techPhaseMs?: number;
  pagePhaseMs?: number;
  robotsTxt: string | null;
  sitemapXml: string | null;
  sitemapResolution?: SitemapResolution | null;
  llmsTxt: string | null;
  htmlSitemapHtml: string | null;
  htmlSitemapUrl: string | null;
  sitemapType: "xml" | "xml_index" | "html" | "none";
  robotsTxtExists: boolean;
  sitemapXmlExists: boolean;
  llmsTxtExists: boolean;
  robotsTxtStatus?: TechnicalFileStatus;
  sitemapStatus?: TechnicalFileStatus;
  llmsTxtStatus?: TechnicalFileStatus;
  httpsRedirect?: HttpsRedirectStatus;
  hreflangVariants: HreflangVariant[];
  reliability: CrawlReliability;
}

export type SiteTechFiles = Pick<CrawlResult,
  "robotsTxt" | "robotsTxtExists" | "robotsTxtStatus" | "llmsTxt" | "llmsTxtExists" |
  "llmsTxtStatus" | "sitemapXml" | "sitemapXmlExists" | "htmlSitemapHtml" |
  "htmlSitemapUrl" | "sitemapType" | "sitemapStatus" | "sitemapResolution" |
  "homepageRedirect" | "httpsRedirect">;

export type TechnicalFileStatus = "found" | "missing" | "error";

type FetchTimingResult = Awaited<ReturnType<typeof fetchWithTiming>>;
type TechnicalFetchGuard = (url: string) => boolean;

export interface TechFileFetchResult {
  status: TechnicalFileStatus;
  resp?: FetchTimingResult;
  statusCode?: number;
  reason?: CrawlFailReason;
  durationMs: number;
}

// ─── Priority scoring (unchanged from before) ─────────────────────────────────

const PRIORITY_PATTERNS: Array<{ score: number; pattern: RegExp }> = [
  {
    score: 100,
    pattern:
      /produkt|product|products|produkte|loesungen|solutions|leistungen|services|anwendungen|applications|use-case|usecases|anwendungsfall/i,
  },
  {
    score: 80,
    pattern:
      /referenzen|references|kundenstimmen|testimonials|case-study|fallstudie|anwendungsbeispiel|beispiele|examples/i,
  },
  { score: 60, pattern: /news|blog|presse|press|aktuell|artikel|article|insights/i },
  { score: 40, pattern: /technologie|technology|innovation|industrie|industry/i },
];

const EXTRA_FETCH_ALLOWANCE = 12;
const REDIRECT_DUPLICATE_ALLOWANCE = 20;

// 2-3 letter language codes with optional region, e.g. "de", "en", "zh-CN", "pt-BR"

function scoreUrl(urlStr: string, matcher: CrawlExclusionMatcher): number {
  if (matcher.isExcluded(urlStr)) return 0;
  for (const { score, pattern } of PRIORITY_PATTERNS) {
    if (pattern.test(urlStr)) return score;
  }
  return 20;
}

const DE_STOPWORDS = new Set(
  "der die das und ist sind mit für von den dem des eine einen auch oder werden nicht auf im zum zur sich bei wir unsere unser".split(" "),
);
const EN_STOPWORDS = new Set(
  "the and of with for you are this that from our your they have been will more about which".split(" "),
);
const BOILERPLATE_PATTERN = /cookie|consent|borlabs|recaptcha|privacy|banner/i;
export const CONTENT_LANGUAGE_OVERRIDE_MIN_CHARS = 800;

export function contentFingerprint(html: string): string | null {
  const $ = cheerio.load(html);
  $("script, style, noscript").remove();
  const text = ($("body").length ? $("body").text() : $.root().text())
    .replace(/\s+/g, " ").toLowerCase().trim();
  return text.length < 200 ? null : createHash("sha1").update(text).digest("hex");
}

export interface PageLanguageDetection {
  lang: "de" | "en" | null;
  source: "content" | "declared" | null;
  declared: string | null;
}

export interface SiteLanguage {
  lang: "de" | "en" | null;
  source: "content" | "declared" | "preferred" | "url" | "hreflang" | null;
  declared: string | null;
  mismatch: boolean;
}

function extractMainText($: cheerio.CheerioAPI): string {
  $("script, style, noscript, iframe, nav, header, footer").remove();
  $("[class], [id]").each((_, el) => {
    if (BOILERPLATE_PATTERN.test(`${$(el).attr("class") ?? ""} ${$(el).attr("id") ?? ""}`)) {
      $(el).remove();
    }
  });
  const content = $("main").length === 1
    ? $("main")
    : $("article").length === 1
      ? $("article")
      : $("body").first();
  return content.text().replace(/\s+/g, " ").trim();
}

export function isThinPage(html: string, minChars: number): boolean {
  return extractMainText(cheerio.load(html)).length < minChars;
}

export function isNonContentPage(page: { html: string; contentType: string | null }): "non_html" | "image_only" | null {
  if (page.contentType !== null && page.contentType !== "text/html" && page.contentType !== "application/xhtml+xml") {
    return "non_html";
  }
  const $ = cheerio.load(page.html);
  $("script, style, noscript").remove();
  const body = $("body");
  const text = body.text().replace(/\s+/g, " ").trim();
  return text.length < 20 && body.find("img").length > 0 ? "image_only" : null;
}

interface PageLanguageEvidence extends PageLanguageDetection {
  mainTextLength: number;
}

/** Keep text length internal: callers of the public detector retain its result shape. */
function detectPageLanguageEvidence(html: string): PageLanguageEvidence {
  let declared: string | null = null;
  let mainTextLength = 0;
  try {
    const $ = cheerio.load(html);
    declared = $("html").first().attr("lang")?.trim().toLowerCase().split("-")[0] || null;
    const text = extractMainText($);
    mainTextLength = text.length;
    const fallback = (): PageLanguageEvidence => {
      const lang = declared === "de" || declared === "en" ? declared : null;
      return { lang, source: lang ? "declared" : null, declared, mainTextLength };
    };
    if (text.length < 200) {
      return fallback();
    }

    let deTotal = 0;
    let enTotal = 0;
    const deWords = new Set<string>();
    const enWords = new Set<string>();
    for (const word of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
      if (DE_STOPWORDS.has(word)) {
        deTotal++;
        deWords.add(word);
      }
      if (EN_STOPWORDS.has(word)) {
        enTotal++;
        enWords.add(word);
      }
    }
    const lang = deTotal >= enTotal * 1.5 && deTotal >= 5 && deWords.size >= 4 ? "de"
      : enTotal >= deTotal * 1.5 && enTotal >= 5 && enWords.size >= 4 ? "en" : null;
    if (lang && declared !== null && lang !== declared && text.length < CONTENT_LANGUAGE_OVERRIDE_MIN_CHARS) return fallback();
    return { lang, source: lang ? "content" : null, declared, mainTextLength };
  } catch {
    return { lang: null, source: null, declared, mainTextLength };
  }
}

/** Classify main text; overriding a declaration requires at least 800 characters. */
export function detectPageLanguageDetailed(html: string): PageLanguageDetection {
  const { mainTextLength: _, ...detection } = detectPageLanguageEvidence(html);
  return detection;
}

export function detectPageLanguage(html: string): "de" | "en" | null {
  return detectPageLanguageDetailed(html).lang;
}

/** Explicit selection is never filtered; use the first five pages as evidence. */
export function determineSiteLanguage(pages: Array<Pick<CrawledPage, "html">>): SiteLanguage {
  const detections = pages.slice(0, 5).map((page) => detectPageLanguageEvidence(page.html));
  const declarations = new Map<string, number>();
  for (const detection of detections) {
    if (detection.declared !== null) declarations.set(detection.declared, (declarations.get(detection.declared) ?? 0) + 1);
  }
  const ranked = [...declarations].sort((a, b) => b[1] - a[1]);
  const declared = ranked.length === 0 ? null
    : ranked[0][1] === ranked[1]?.[1] ? detections[0]?.declared ?? null : ranked[0][0];
  const votes = { de: 0, en: 0 };
  for (const detection of detections) {
    if (detection.source === "content" && detection.lang) votes[detection.lang]++;
  }
  let lang: SiteLanguage["lang"] = votes.de === votes.en
    ? (declared === "de" || declared === "en" ? declared : null)
    : votes.de > votes.en ? "de" : "en";
  let source: SiteLanguage["source"] = votes.de !== votes.en ? "content" : lang ? "declared" : null;
  if ((declared === "de" || declared === "en") && lang !== declared) {
    const disagreements = detections.filter(d => d.source === "content" && d.lang === lang && d.lang !== declared);
    const sufficient = pages.length === 1
      ? disagreements.length === 1 && disagreements[0].mainTextLength >= CONTENT_LANGUAGE_OVERRIDE_MIN_CHARS
      : disagreements.length >= 2;
    if (!sufficient) { lang = declared; source = "declared"; }
  }
  return { lang, source, declared, mismatch: declared !== null && lang !== null && declared !== lang };
}

// Existing analysis-engine import uses this name for the main site's language.
export const pageLanguage = detectPageLanguage;

// ─── Rule 3: language preference ─────────────────────────────────────────────
// de=2, en=1, neutral (no prefix)=1, anything else=0

function getLangPriority(pathname: string): number {
  const lang = urlLang(pathname);
  if (!lang) return 1; // no curated language prefix → neutral
  if (lang === "de") return 2;
  if (lang === "en") return 1;
  return 0;
}

// ─── Rule 4: path ceiling ─────────────────────────────────────────────────────

function isWithinStartPath(pathname: string, startPath: string): boolean {
  if (startPath === "/" || startPath === "") return true;
  return pathname === startPath || pathname.startsWith(startPath + "/");
}

// ─── Rule 1+2+5: category extraction + depth ──────────────────────────────────

/**
 * Returns the "first meaningful path segment" after the domain/language prefix.
 * Only curated language prefixes (e.g. /de/, /en/, /zh-CN/) are skipped.
 */
function extractCategory(pathname: string, startPath: string): string {
  // Strip the start path prefix first
  let rel = pathname;
  if (startPath.length > 1 && rel.startsWith(startPath)) {
    rel = rel.slice(startPath.length);
  }
  rel = rel.replace(/^\/+/, "");

  const segments = rel.split("/").filter(Boolean);

  // Skip a leading language prefix segment
  let startIdx = 0;
  if (segments[0] && urlLang(`/${segments[0]}/`) !== null) {
    startIdx = 1;
  }

  return segments[startIdx] || "__root__";
}

/**
 * Depth = number of path segments below the start path.
 */
function extractDepth(pathname: string, startPath: string): number {
  let rel = pathname;
  if (startPath.length > 1 && rel.startsWith(startPath)) {
    rel = rel.slice(startPath.length);
  }
  return rel.split("/").filter(Boolean).length;
}

// ─── Internal queue entry ─────────────────────────────────────────────────────

interface QueueEntry {
  url: string;
  contentScore: number; // 20–100 from PRIORITY_PATTERNS
  category: string;
  depth: number;
  langPriority: number; // 0–2
}

function makeEntry(rawUrl: string, startPath: string, matcher: CrawlExclusionMatcher): QueueEntry {
  const url = normalizeUrl(rawUrl);
  const parsed = new URL(url);
  const pathname = parsed.pathname;
  return {
    url,
    contentScore: scoreUrl(url, matcher),
    category: extractCategory(pathname, startPath),
    depth: extractDepth(pathname, startPath),
    langPriority: getLangPriority(pathname),
  };
}

/**
 * Sort a category queue: shallower first, then higher lang priority, then higher content score.
 */
function sortCategoryQueue(q: QueueEntry[]): void {
  q.sort(
    (a, b) =>
      a.depth - b.depth ||
      b.langPriority - a.langPriority ||
      b.contentScore - a.contentScore,
  );
}


// ─── Fetching ─────────────────────────────────────────────────────────────────

export async function fetchWithTiming(
  url: string,
  timeoutMs = 15000,
  canFetchUrl?: (url: string) => boolean,
): Promise<{ html: string; contentType: string | null; statusCode: number; responseTime: number; ttfb: number; finalUrl: string; retryAfter: string | null }> {
  const start = Date.now();
  let ttfb = 0;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;

  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("fetch-timeout"));
      }, timeoutMs);
    });

    const work = (async () => {
      const cookies = new Map<string, Map<string, string>>();
      let currentUrl = url;
      let redirects = 0;
      while (true) {
        controller.signal.throwIfAborted();
        if (canFetchUrl && !canFetchUrl(currentUrl)) {
          throw Object.assign(new Error("Page fetch blocked by selection"), { code: "PAGE_FETCH_BLOCKED", url: currentUrl });
        }
        const hostname = new URL(currentUrl).hostname;
        const jar = cookies.get(hostname);
        const response = await fetch(currentUrl, {
          signal: controller.signal,
          headers: {
            "User-Agent": "GAIOAnalyzer/1.0 (Website Audit Tool)",
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            ...(jar?.size ? { Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") } : {}),
          },
          redirect: "manual",
        });
        for (const cookie of response.headers.getSetCookie()) {
          const pair = cookie.split(";", 1)[0];
          const equals = pair.indexOf("=");
          if (equals <= 0) continue;
          const hostCookies = cookies.get(hostname) ?? new Map<string, string>();
          hostCookies.set(pair.slice(0, equals).trim(), pair.slice(equals + 1).trim());
          cookies.set(hostname, hostCookies);
        }
        const location = response.headers.get("location");
        if ([301, 302, 303, 307, 308].includes(response.status) && location) {
          await response.body?.cancel();
          if (redirects >= 10) {
            throw new Error("Redirect hop limit exceeded", { cause: { code: "REDIRECT_LOOP" } });
          }
          redirects++;
          currentUrl = new URL(location, currentUrl).href;
          continue;
        }
        ttfb = Date.now() - start;
        const html = await response.text();
        return {
          html,
          contentType: response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? null,
          statusCode: response.status,
          responseTime: Date.now() - start,
          ttfb,
          finalUrl: response.url || currentUrl,
          retryAfter: response.headers.get("retry-after"),
        };
      }
    })();

    return await Promise.race([work, timeoutPromise]);
  } finally {
    clearTimeout(timer!);
  }
}

export async function fetchTechFile(
  url: string,
  timeoutMs: number,
  canFetch?: TechnicalFetchGuard,
): Promise<TechFileFetchResult> {
  const startedAt = Date.now();
  let attempts = 0;
  let result: TechFileFetchResult | null = null;
  let cause: ReturnType<typeof fetchErrorCause> | undefined;

  while (attempts < 2) {
    if (canFetch && !canFetch(url)) {
      if (result) break;
      return { status: "missing", durationMs: Date.now() - startedAt };
    }
    attempts++;
    try {
      const resp = await fetchWithTiming(url, timeoutMs);
      cause = undefined;
      if (resp.statusCode === 200) {
        result = { status: "found", resp, statusCode: resp.statusCode, durationMs: Date.now() - startedAt };
        break;
      }
      if (resp.statusCode >= 400 && resp.statusCode < 500 && resp.statusCode !== 429) {
        result = {
          status: "missing",
          resp,
          statusCode: resp.statusCode,
          reason: classifyHttpStatus(resp.statusCode),
          durationMs: Date.now() - startedAt,
        };
        break;
      }
      result = {
        status: "error",
        resp,
        statusCode: resp.statusCode,
        reason: classifyHttpStatus(resp.statusCode),
        durationMs: Date.now() - startedAt,
      };
    } catch (err) {
      cause = fetchErrorCause(err);
      const classified = classifyFetchError(err);
      const reason = err instanceof Error && err.message === "fetch-timeout" ? "timeout" : classified;
      result = { status: "error", reason, durationMs: Date.now() - startedAt };
      logger.debug({ url, reason, cause, err }, "Technical file fetch failed");
      if (["redirect_loop", "dns", "tls_chain", "tls_other"].includes(reason)) break;
    }

    if (attempts < 2) {
      if (canFetch && !canFetch(url)) break;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }

  const finalResult = result ?? {
    status: "error" as const,
    reason: "unknown" as const,
    durationMs: Date.now() - startedAt,
  };
  if (finalResult.status !== "found") {
    let file = url;
    try {
      file = new URL(url).pathname || url;
    } catch {
      // Keep the full URL when it cannot be parsed.
    }
    const fields = {
      file,
      url,
      statusCode: finalResult.statusCode,
      reason: finalResult.reason,
      durationMs: finalResult.durationMs,
      attempts,
      cause,
    };
    if (finalResult.status === "error") {
      logger.warn(fields, "technical file not retrieved");
    } else {
      logger.info(fields, "technical file not retrieved");
    }
  }
  return finalResult;
}

// ─── HTML parsing helpers ─────────────────────────────────────────────────────

function extractHreflangVariants(html: string, baseUrl: string): HreflangVariant[] {
  const $ = cheerio.load(html);
  const variants: HreflangVariant[] = [];

  $('link[rel="alternate"][hreflang]').each((_, el) => {
    const lang = $(el).attr("hreflang");
    const href = $(el).attr("href");
    if (!lang || !href) return;
    try {
      const resolved = new URL(href, baseUrl);
      resolved.hash = "";
      variants.push({ lang, url: resolved.href });
    } catch {
      // skip
    }
  });

  return variants;
}

function compareHreflangVariants(a: HreflangVariant, b: HreflangVariant): number {
  if (a.lang === "x-default") return -1;
  if (b.lang === "x-default") return 1;
  return a.lang.localeCompare(b.lang);
}

function htmlLinkBase($: cheerio.CheerioAPI, finalUrl: string): string {
  const href = $("base").first().attr("href");
  if (href !== undefined) {
    try {
      const resolved = new URL(href, finalUrl);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") return resolved.href;
    } catch {
      // Ignore an invalid base; subsequent base elements do not override it.
    }
  }
  return finalUrl;
}

function extractInternalLinks(
  html: string,
  baseUrl: string,
  siteKey: string,
  canon: (url: string) => string,
  startPath: string,
  excludedUrls: Set<string>,
  onExcludedPath: (url: string) => void,
  matcher: CrawlExclusionMatcher,
  isExcludedUrl?: (url: string) => boolean,
): Array<{ url: string }> {
  const $ = cheerio.load(html);
  const linkBase = htmlLinkBase($, baseUrl);
  const seen = new Set<string>();
  const results: Array<{ url: string }> = [];

  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;
    try {
      const resolved = new URL(href, linkBase);
      if (hostKey(resolved.hostname) !== siteKey) return;
      if (!resolved.protocol.startsWith("http")) return;

      const url = canon(resolved.href);

      if (seen.has(url)) return;
      seen.add(url);
      if (excludedUrls.has(url)) return;
      if (isExcludedUrl?.(url)) {
        onExcludedPath(url);
        return;
      }

      // Rule 4: path ceiling
      const pathname = new URL(url).pathname;
      if (!isWithinStartPath(pathname, startPath)) return;

      // Score must be non-zero (excludes blacklisted/binary URLs)
      if (matcher.isExcluded(url)) {
        if (matcher.countsInReport(url)) onExcludedPath(url);
        return;
      }
      if (scoreUrl(url, matcher) === 0) return;

      results.push({ url });
    } catch {
      // skip
    }
  });

  return results;
}

function parseSitemapUrls(
  xml: string,
  siteKey: string,
  canon: (url: string) => string,
): string[] {
  const urls: string[] = [];
  const locRegex = /<loc>(.*?)<\/loc>/gi;
  let match: RegExpExecArray | null;
  while ((match = locRegex.exec(xml)) !== null) {
    try {
      const url = new URL(match[1].trim());
      if (hostKey(url.hostname) === siteKey) urls.push(canon(url.href));
    } catch {
      // skip
    }
  }
  return urls;
}

/** Normalise a URL string: strip hash, remove redundant trailing slash. */
export function normalizeUrl(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    u.hash = "";
    if (u.pathname !== "/" && u.pathname.endsWith("/")) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.href;
  } catch {
    return urlStr;
  }
}

function hostKey(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, "");
}

function firstPathSegment(pathname: string): string {
  return pathname.split("/")[1] || "";
}

function isForeignBranch(
  branch: string,
  foreignBranchHits: Map<string, number>,
  acceptedBranches: Set<string>,
): boolean {
  return branch !== "" && (foreignBranchHits.get(branch) ?? 0) >= 2 && !acceptedBranches.has(branch);
}

function addToQueue(
  categoryQueues: Map<string, QueueEntry[]>,
  queuedUrls: Set<string>,
  dirtyQueues: Set<QueueEntry[]>,
  entry: QueueEntry,
  visited: Set<string>,
  hreflangUrlSet: Set<string>,
  targetLang: string | null,
  foreignBranchHits: Map<string, number>,
  acceptedBranches: Set<string>,
  onOtherLanguage: (url: string) => void,
): void {
  if (visited.has(entry.url) || hreflangUrlSet.has(entry.url)) return;
  const pathname = new URL(entry.url).pathname;
  const language = urlLang(pathname);
  const branch = firstPathSegment(pathname);
  if (targetLang && ((language && language !== targetLang) || isForeignBranch(branch, foreignBranchHits, acceptedBranches))) {
    onOtherLanguage(entry.url);
    return;
  }
  if (!categoryQueues.has(entry.category)) categoryQueues.set(entry.category, []);
  const q = categoryQueues.get(entry.category)!;
  if (queuedUrls.has(entry.url)) return;
  queuedUrls.add(entry.url);
  q.push(entry);
  dirtyQueues.add(q);
}

// ─── Public API ───────────────────────────────────────────────────────────────

function isEmptyHtmlResponse(response: FetchTimingResult): boolean {
  return response.statusCode >= 200 && response.statusCode < 300 &&
    (response.contentType === null || response.contentType === "text/html") &&
    Buffer.byteLength(response.html.trim(), "utf8") < 100;
}

function isExplicitHomepage(pageUrl: string, inputUrl: string): boolean {
  if (normalizeUrl(pageUrl) === normalizeUrl(inputUrl)) return true;
  try {
    const pathname = new URL(pageUrl).pathname;
    return pathname === "/" || (pathname.split("/").filter(Boolean).length === 1 && urlLang(pathname) !== null);
  } catch { return false; }
}

async function fetchPageWithRetry(
  url: string,
  timeoutMs = 15000,
  canFetchUrl?: (url: string) => boolean,
  deadline?: number,
  discoveryFetch = false,
  retryBudget?: CrawlRetryBudget,
): Promise<FetchTimingResult & { retries: number } & RetryMetadata> {
  let retries = 0;
  let networkRetries = 0;
  let retriesExhausted = false;
  const maxRetries = discoveryFetch || !retryBudget || retryBudget.allowsRetries() ? 2 : 0;
  let firstTransientStatus: RetryMetadata["transientStatus"];
  const metadata = () => ({
    retries,
    ...(retriesExhausted ? { retriesExhausted: true } : {}),
    ...(retries > 0 && firstTransientStatus !== undefined ? { transientStatus: firstTransientStatus } : {}),
  });
  const finishResponse = (response: FetchTimingResult) => {
    if (isEmptyHtmlResponse(response)) {
      throw Object.assign(new Error("Empty HTML response"), {
        code: "EMPTY_RESPONSE", statusCode: response.statusCode, ...metadata(),
      });
    }
    return Object.assign(response, metadata());
  };
  while (true) {
    let response: FetchTimingResult | undefined;
    let error: unknown;
    let delayMs: number;
    try {
      // Homepage discovery has always been exempt from the expired technical
      // deadline; competitors rely on it before their reserved page phase.
      const remaining = deadline === undefined || (discoveryFetch && retries === 0)
        ? timeoutMs : Math.min(timeoutMs, deadline - Date.now());
      if (remaining <= 0) throw new Error("fetch-timeout");
      response = await fetchWithTiming(url, remaining, canFetchUrl);
      const empty = isEmptyHtmlResponse(response);
      if (retries === 0 && (response.statusCode >= 500 || response.statusCode === 429 || empty)) firstTransientStatus = response.statusCode;
      if (retries >= maxRetries || (!empty && ![429, 502, 503, 504].includes(response.statusCode))) {
        retriesExhausted = retries >= 2;
        return finishResponse(response);
      }
      delayMs = retries === 0 ? 1000 : 2000;
      if (response.statusCode === 429) {
        const header = response.retryAfter?.trim();
        const seconds = header && /^\d+(?:\.\d+)?$/.test(header) ? Number(header) * 1000 : NaN;
        const dateDelay = header ? Date.parse(header) - Date.now() : NaN;
        const requested = Number.isFinite(seconds) ? seconds : dateDelay;
        delayMs = Number.isFinite(requested) ? Math.min(5000, Math.max(0, requested)) : 3000;
      }
    } catch (err) {
      error = err;
      const reason = classifyFetchError(err);
      if (retries === 0 && reason === "timeout") firstTransientStatus = "timeout";
      const retryable = ["timeout", "connection_reset", "unknown"].includes(reason);
      const blocked = (err as { code?: string })?.code === "PAGE_FETCH_BLOCKED";
      if (blocked || retries >= maxRetries || networkRetries >= 1 || !retryable) {
        retriesExhausted = !blocked && (retries >= 2 || (networkRetries >= 1 && retryable));
        Object.assign(err as object, metadata());
        throw err;
      }
      Object.assign(err as object, metadata());
      delayMs = 1000;
    }
    // Keep the last HTTP outcome when there is no budget for another attempt.
    if (deadline !== undefined && Date.now() + delayMs >= deadline) {
      if (response) return finishResponse(response);
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (deadline !== undefined && Date.now() >= deadline) {
      if (response) return finishResponse(response);
      throw error;
    }
    retries++;
    if (!response) networkRetries++;
    logger.debug({ url, retries, delayMs, statusCode: response?.statusCode,
      reason: error ? classifyFetchError(error) : "http_error",
      ...(error ? { cause: fetchErrorCause(error) } : {}) }, "Retrying page fetch");
  }
}

export async function fetchPage(
  url: string,
  opts?: { deadline?: number; retryBudget?: CrawlRetryBudget; onFailure?: (reason: CrawlFailReason, retries: number, statusCode?: number) => void; onOutcome?: (metadata: RetryMetadata, succeeded: boolean) => void },
): Promise<CrawledPage | null> {
  try {
    const data = await fetchPageWithRetry(url, 15000, undefined, opts?.deadline, false, opts?.retryBudget);
    opts?.onOutcome?.(data, data.statusCode < 400);
    opts?.retryBudget?.record(data, data.statusCode < 400);
    return { url, ...data };
  } catch (err) {
    opts?.onOutcome?.(err as RetryMetadata, false);
    opts?.retryBudget?.record(err as RetryMetadata, false);
    const reason = classifyFetchError(err);
    opts?.onFailure?.(reason, (err as { retries?: number }).retries ?? 0, (err as { statusCode?: number }).statusCode);
    logger.warn({ url, reason, retries: (err as { retries?: number }).retries ?? 0, cause: fetchErrorCause(err), err }, "Failed to fetch page");
    return null;
  }
}

// ─── Sitemap discovery helpers ────────────────────────────────────────────────

function parseSitemapDeclarations(robotsTxt: string): string[] {
  const urls: string[] = [];
  for (const rawLine of robotsTxt.split("\n")) {
    const line = rawLine.trim();
    if (line.toLowerCase().startsWith("sitemap:")) {
      const u = line.slice("sitemap:".length).trim();
      if (u) urls.push(u);
    }
  }
  return urls;
}

const SITEMAP_MAX_FILES = 100;
const SITEMAP_MAX_URLS = 50_000;
const SITEMAP_MAX_CHARS = 20_000_000;
const SITEMAP_TIME_BUDGET_MS = 25_000;

function sitemapEntries(xml: string): string[] {
  return [...xml.matchAll(/<sitemap\b[^>]*>[\s\S]*?<\/sitemap>/gi)]
    .map(([block]) => block.match(/<loc>\s*([\s\S]*?)\s*<\/loc>/i)?.[1].trim())
    .filter((url): url is string => Boolean(url));
}

function prioritizeSitemapEntries(entries: string[], preferredLang: string | null): string[] {
  if (!preferredLang || !/^[a-z]{2,3}$/i.test(preferredLang)) return entries;
  const token = new RegExp(`(^|[^a-z])${preferredLang.toLowerCase()}([^a-z]|$)`);
  const preferred: string[] = [];
  const rest: string[] = [];
  for (const url of entries) {
    let pathAndSearch: string;
    try {
      const parsed = new URL(url);
      pathAndSearch = parsed.pathname + parsed.search;
    } catch {
      pathAndSearch = url;
    }
    (token.test(pathAndSearch.toLowerCase()) ? preferred : rest).push(url);
  }
  return [...preferred, ...rest];
}

async function resolveSitemapIndex(
  indexUrl: string,
  indexXml: string,
  preferredLang: string | null,
  canFetch?: TechnicalFetchGuard,
): Promise<{ mergedXml: string; resolution: SitemapResolution }> {
  const start = Date.now();
  const topEntries = prioritizeSitemapEntries(sitemapEntries(indexXml), preferredLang);
  const resolution: SitemapResolution = {
    topLevelEntries: topEntries.length, filesRead: 0, filesFailed: 0, filesSkipped: 0,
    nested: false, nestedExample: null, complete: false, pageUrlCount: 0,
    hasImage: false, hasVideo: false,
  };
  const queue = topEntries.map((url) => ({ url, level: 1 }));
  const pages = new Map<string, string | null>();
  let next = 0;
  let filesStarted = 1; // Include the already-fetched top-level index in the file budget.
  let charsRead = indexXml.length;
  let urlCapHit = false;
  let firstNestedOrder = Infinity;

  const inFlight = new Set<Promise<void>>();
  while (next < queue.length || inFlight.size > 0) {
    while (next < queue.length && inFlight.size < 4 &&
           filesStarted < SITEMAP_MAX_FILES && charsRead < SITEMAP_MAX_CHARS &&
           Date.now() - start < SITEMAP_TIME_BUDGET_MS && !urlCapHit) {
      if (canFetch && !canFetch(queue[next].url)) break;
      const order = next++;
      const { url, level } = queue[order];
      filesStarted++;
      const work = (async () => {
        try {
          const remaining = SITEMAP_TIME_BUDGET_MS - (Date.now() - start);
          const resp = await fetchWithTiming(url, Math.min(10000, remaining));
          if (resp.statusCode !== 200) {
            resolution.filesFailed++;
            return;
          }
          charsRead += resp.html.length;
          if (/<urlset\b/i.test(resp.html)) {
            resolution.filesRead++;
            resolution.hasImage ||= resp.html.includes("image:") || resp.html.includes("xmlns:image");
            resolution.hasVideo ||= resp.html.includes("video:") || resp.html.includes("xmlns:video");
            for (const [block] of resp.html.matchAll(/<url\b[^>]*>[\s\S]*?<\/url>/gi)) {
              const loc = block.match(/<loc>\s*([\s\S]*?)\s*<\/loc>/i)?.[1].trim();
              if (!loc || pages.has(loc)) continue;
              if (pages.size >= SITEMAP_MAX_URLS) {
                urlCapHit = true;
                break;
              }
              const lastmod = block.match(/<lastmod>\s*([\s\S]*?)\s*<\/lastmod>/i)?.[1].trim() ?? null;
              pages.set(loc, lastmod);
            }
            if (pages.size >= SITEMAP_MAX_URLS) urlCapHit = true;
          } else if (/<sitemapindex\b/i.test(resp.html)) {
            resolution.filesRead++;
            resolution.nested = true;
            const rawChildren = sitemapEntries(resp.html);
            const children = prioritizeSitemapEntries(rawChildren, preferredLang);
            if (order < firstNestedOrder) {
              firstNestedOrder = order;
              resolution.nestedExample = [indexUrl, url, ...(rawChildren.length ? [rawChildren[0]] : [])];
            }
            if (level === 1) {
              queue.splice(next, 0, ...children.map((child) => ({ url: child, level: 2 })));
            } else {
              resolution.filesSkipped++;
            }
          } else {
            resolution.filesFailed++;
          }
        } catch {
          resolution.filesFailed++;
        }
      })();
      inFlight.add(work);
      void work.finally(() => inFlight.delete(work));
    }
    if (inFlight.size === 0) break;
    await Promise.race(inFlight);
  }
  resolution.filesSkipped += queue.length - next;
  if (canFetch) {
    for (const { url } of queue.slice(next)) canFetch(url);
  }
  resolution.pageUrlCount = pages.size;
  resolution.complete = resolution.filesFailed === 0 && resolution.filesSkipped === 0 && !urlCapHit;
  const lines = [...pages].map(([loc, lastmod]) =>
    `<url><loc>${loc}</loc>${lastmod === null ? "" : `<lastmod>${lastmod}</lastmod>`}</url>`);
  return { mergedXml: `<urlset>\n${lines.join("\n")}\n</urlset>`, resolution };
}

interface SitemapDiscoveryResult {
  sitemapXml: string | null;
  sitemapResolution: SitemapResolution | null;
  htmlSitemapHtml: string | null;
  htmlSitemapUrl: string | null;
  sitemapXmlExists: boolean;
  sitemapType: "xml" | "xml_index" | "html" | "none";
  sitemapStatus: TechnicalFileStatus;
}

async function discoverSitemap(
  origin: string,
  robotsTxt: string | null,
  homepageHtml: string,
  homepageUrl: string,
  preferredLang: string | null,
  canFetch?: TechnicalFetchGuard,
): Promise<SitemapDiscoveryResult> {
  const none: SitemapDiscoveryResult = {
    sitemapXml: null, sitemapResolution: null, htmlSitemapHtml: null, htmlSitemapUrl: null,
    sitemapXmlExists: false, sitemapType: "none", sitemapStatus: "missing",
  };
  let hadError = false;
  let cause: ReturnType<typeof fetchErrorCause> | undefined;

  // Step 1: /sitemap.xml
  {
    const fetched = await fetchTechFile(`${origin}/sitemap.xml`, 10000, canFetch);
    hadError ||= fetched.status === "error";
    const resp = fetched.resp;
    if (fetched.status === "found" && resp) {
      if (resp.html.includes("<urlset")) {
        return { ...none, sitemapXml: resp.html, sitemapXmlExists: true, sitemapType: "xml", sitemapStatus: "found" };
      }
      if (resp.html.includes("<sitemapindex")) {
        const { mergedXml, resolution } = await resolveSitemapIndex(`${origin}/sitemap.xml`, resp.html, preferredLang, canFetch);
        return { ...none, sitemapXml: mergedXml, sitemapResolution: resolution, sitemapXmlExists: true, sitemapType: "xml_index", sitemapStatus: "found" };
      }
    }
  }

  // Step 2: /sitemap_index.xml
  {
    const fetched = await fetchTechFile(`${origin}/sitemap_index.xml`, 10000, canFetch);
    hadError ||= fetched.status === "error";
    const resp = fetched.resp;
    if (fetched.status === "found" && resp?.html.includes("<sitemapindex")) {
      const { mergedXml, resolution } = await resolveSitemapIndex(`${origin}/sitemap_index.xml`, resp.html, preferredLang, canFetch);
      return { ...none, sitemapXml: mergedXml, sitemapResolution: resolution, sitemapXmlExists: true, sitemapType: "xml_index", sitemapStatus: "found" };
    }
  }

  // Step 3: robots.txt Sitemap: declarations
  if (robotsTxt) {
    for (const sitemapUrl of parseSitemapDeclarations(robotsTxt)) {
      if (canFetch && !canFetch(sitemapUrl)) continue;
      try {
        const resp = await fetchWithTiming(sitemapUrl, 10000);
        if (resp.statusCode === 429 || resp.statusCode >= 500) hadError = true;
        if (resp.statusCode === 200) {
          if (resp.html.includes("<sitemapindex")) {
            const { mergedXml, resolution } = await resolveSitemapIndex(sitemapUrl, resp.html, preferredLang, canFetch);
            return { ...none, sitemapXml: mergedXml, sitemapResolution: resolution, sitemapXmlExists: true, sitemapType: "xml_index", sitemapStatus: "found" };
          }
          if (resp.html.includes("<urlset")) {
            return { ...none, sitemapXml: resp.html, sitemapXmlExists: true, sitemapType: "xml", sitemapStatus: "found" };
          }
        }
      } catch (err) {
        cause = fetchErrorCause(err);
        hadError = true;
      }
    }
  }

  // Step 4A: HTML sitemap — known paths
  const htmlPaths = [
    "/sitemap", "/sitemap/", "/sitemap.html", "/sitemap.htm",
    "/sitemap/index.html", "/site-map", "/site-map.html",
    "/sitemaps", "/sitemaps.html", "/de/sitemap", "/en/sitemap",
  ];
  for (const path of htmlPaths) {
    const url = `${origin}${path}`;
    if (canFetch && !canFetch(url)) continue;
    try {
      const resp = await fetchWithTiming(url, 8000);
      if (resp.statusCode === 429 || resp.statusCode >= 500) hadError = true;
      if (resp.statusCode === 200 && resp.html.toLowerCase().includes("<html") && resp.html.length > 500) {
        return { ...none, htmlSitemapHtml: resp.html, htmlSitemapUrl: url, sitemapType: "html", sitemapStatus: "found" };
      }
    } catch (err) {
      cause = fetchErrorCause(err);
      hadError = true;
    }
  }

  // Step 4B: HTML sitemap — homepage link search
  if (homepageHtml) {
    const $ = cheerio.load(homepageHtml);
    const linkBase = htmlLinkBase($, homepageUrl);
    let foundUrl: string | null = null;
    $("a[href]").each((_, el) => {
      if (foundUrl) return;
      const href = $(el).attr("href") ?? "";
      const text = $(el).text().trim();
      if (
        href.toLowerCase().includes("sitemap") &&
        /sitemap|site\s*map|seitenübersicht|übersicht/i.test(text)
      ) {
        try {
          const resolved = new URL(href, linkBase);
          if (resolved.protocol === "http:" || resolved.protocol === "https:") foundUrl = resolved.href;
        } catch { /* skip */ }
      }
    });
    if (foundUrl && (!canFetch || canFetch(foundUrl))) {
      try {
        const resp = await fetchWithTiming(foundUrl, 8000);
        if (resp.statusCode === 429 || resp.statusCode >= 500) hadError = true;
        if (resp.statusCode === 200 && resp.html.toLowerCase().includes("<html") && resp.html.length > 500) {
          return { ...none, htmlSitemapHtml: resp.html, htmlSitemapUrl: foundUrl, sitemapType: "html", sitemapStatus: "found" };
        }
      } catch (err) {
        cause = fetchErrorCause(err);
        hadError = true;
      }
    }
  }

  const finalResult = { ...none, sitemapStatus: hadError ? "error" as const : "missing" as const };
  const fields = { file: "Sitemap", url: origin, status: finalResult.sitemapStatus, cause };
  if (finalResult.sitemapStatus === "error") {
    logger.warn(fields, "technical file not retrieved");
  } else {
    logger.info(fields, "technical file not retrieved");
  }
  return finalResult;
}

export async function fetchSiteTechFiles(
  inputUrl: string,
  opts?: { onHomepage?: (html: string) => void },
): Promise<SiteTechFiles> {
  const base = new URL(inputUrl);
  const result: SiteTechFiles = {
    httpsRedirect: "unknown",
    homepageRedirect: null,
    robotsTxt: null,
    robotsTxtExists: false,
    robotsTxtStatus: "missing",
    llmsTxt: null,
    llmsTxtExists: false,
    llmsTxtStatus: "missing",
    sitemapXml: null,
    sitemapResolution: null,
    sitemapXmlExists: false,
    htmlSitemapHtml: null,
    htmlSitemapUrl: null,
    sitemapType: "none",
    sitemapStatus: "missing",
  };

  const httpsCheck = checkHttpsRedirect(inputUrl);
  const robotsResult = await fetchTechFile(`${base.protocol}//${base.hostname}/robots.txt`, 10000);
  result.robotsTxtStatus = robotsResult.status;
  const robotsResp = robotsResult.resp;
  if (robotsResult.status === "found" && robotsResp && robotsResp.html.length < 100_000) {
    result.robotsTxt = robotsResp.html;
    result.robotsTxtExists = true;
  }

  const llmsResult = await fetchTechFile(`${base.protocol}//${base.hostname}/llms.txt`, 10000);
  result.llmsTxtStatus = llmsResult.status;
  const llmsResp = llmsResult.resp;
  if (llmsResult.status === "found" && llmsResp && llmsResp.html.length > 0 && llmsResp.html.length < 200_000) {
    result.llmsTxt = llmsResp.html;
    result.llmsTxtExists = true;
  }

  let canonicalOrigin = base.origin;
  let canonicalHomepageUrl = inputUrl;
  let homepageHtml = "";
  try {
    const homePage = await fetchWithTiming(inputUrl);
    const finalHost = new URL(homePage.finalUrl).hostname;
    if (hostKey(finalHost) !== hostKey(base.hostname)) {
      result.homepageRedirect = { from: inputUrl, to: homePage.finalUrl };
      logger.warn(
        { from: inputUrl, to: homePage.finalUrl, fromHost: base.hostname, toHost: finalHost },
        "Homepage redirected to another host",
      );
    }
    if (homePage.statusCode < 400) {
      const finalUrl = new URL(homePage.finalUrl);
      if (hostKey(finalUrl.hostname) === hostKey(base.hostname)) {
        canonicalOrigin = finalUrl.origin;
      }
      canonicalHomepageUrl = homePage.finalUrl;
      homepageHtml = homePage.html;
      opts?.onHomepage?.(homepageHtml);
    }
  } catch {
    // Continue sitemap discovery with the input origin and no homepage HTML.
  }

  const sitemap = await discoverSitemap(canonicalOrigin, result.robotsTxt, homepageHtml, canonicalHomepageUrl, homepageHtml ? detectPageLanguage(homepageHtml) : null);
  return { ...result, ...sitemap, httpsRedirect: await httpsCheck };
}

export async function fetchExplicitPages(
  inputUrl: string,
  explicitUrls: string[],
  opts?: { onProgress?: (done: number, total: number) => void; skipTechFiles?: boolean },
): Promise<CrawlResult> {
  const BATCH_DEADLINE_MS = Math.min(explicitUrls.length * 20_000, 180_000);
  const results: Array<CrawledPage | null> = new Array(explicitUrls.length).fill(null);
  const completed = new Array<boolean>(explicitUrls.length).fill(false);
  const failureReasons = new Map<number, CrawlFailReason>();
  const failureRetries = new Map<number, number>();
  const failureStatuses = new Map<number, number>();
  const retryTracker = createCrawlRetryTracker();
  const retryBudget = createCrawlRetryBudget(inputUrl);
  const loopStart = Date.now();
  let done = 0;

  for (const [index, pageUrl] of explicitUrls.entries()) {
    if (Date.now() - loopStart >= BATCH_DEADLINE_MS) break;
    results[index] = await fetchPage(pageUrl, {
      deadline: loopStart + BATCH_DEADLINE_MS,
      retryBudget: isExplicitHomepage(pageUrl, inputUrl) ? undefined : retryBudget,
      onFailure: (reason, retries, statusCode) => {
        failureReasons.set(index, reason); failureRetries.set(index, retries);
        if (statusCode !== undefined) failureStatuses.set(index, statusCode);
      },
      onOutcome: retryTracker.record,
    });
    completed[index] = true;
    opts?.onProgress?.(++done, explicitUrls.length);
  }

  const skipped: CrawlResult["skipped"] = { otherLanguage: 0, excludedPath: 0, duplicate: 0, nonContent: 0, urls: [] };
  const successfulFetches = results.filter(
    (page): page is CrawledPage => page !== null && page.statusCode < 400,
  );
  const pages = results.filter((page, index): page is CrawledPage => {
    if (page === null || page.statusCode >= 400) return false;
    if (index !== 0 && normalizeUrl(page.url) !== normalizeUrl(inputUrl) && isNonContentPage(page) !== null) {
      skipped.nonContent++;
      if (skipped.urls.length < 10) skipped.urls.push(page.url);
      return false;
    }
    return true;
  });
  const hreflangVariants: HreflangVariant[] = [];
  for (const page of pages) {
    for (const variant of extractHreflangVariants(page.html, page.finalUrl ?? page.url)) {
      if (!hreflangVariants.some((h) => h.lang === variant.lang && h.url === variant.url)) {
        hreflangVariants.push(variant);
      }
    }
  }
  hreflangVariants.sort(compareHreflangVariants);
  const result: CrawlResult = {
    pages,
    httpsRedirect: "unknown",
    siteLanguage: determineSiteLanguage(pages),
    languageVariant: null,
    skipped,
    timedOut: false,
    robotsTxt: null,
    sitemapXml: null,
    sitemapResolution: null,
    llmsTxt: null,
    htmlSitemapHtml: null,
    htmlSitemapUrl: null,
    sitemapType: "none",
    robotsTxtExists: false,
    sitemapXmlExists: false,
    llmsTxtExists: false,
    hreflangVariants,
    reliability: {
      attempted: explicitUrls.length,
      succeeded: successfulFetches.length,
      failed: explicitUrls.length - successfulFetches.length,
      failures: results.flatMap<CrawlFailure>((page, index) => {
        if (!completed[index]) {
          return [{ url: explicitUrls[index], reason: "timeout" as const }];
        }
        if (page === null) {
          return [{ url: explicitUrls[index], reason: failureReasons.get(index) ?? "unknown", retries: failureRetries.get(index) ?? 0,
            ...(failureStatuses.has(index) ? { statusCode: failureStatuses.get(index) } : {}) }];
        }
        if (page.statusCode >= 400) {
          return [{
            url: explicitUrls[index],
            reason: "http_error" as const,
            statusCode: page.statusCode,
            retries: page.retries ?? 0,
          }];
        }
        return [];
      }).slice(0, 25),
    },
  };

  if (pages.length > 0 && !opts?.skipTechFiles) {
    Object.assign(result, await fetchSiteTechFiles(inputUrl));
  }
  logger.info({ host: new URL(inputUrl).hostname, siteLanguage: result.siteLanguage, switched: false, readmittedPages: 0 }, "site language determined");
  retryTracker.finish(result.reliability);
  return result;
}

export async function crawlSite(
  inputUrl: string,
  maxPages = 16,
  opts: {
    exclusionMatcher: CrawlExclusionMatcher;
    deadlineMs?: number;
    techPhaseBudgetMs?: number;
    minPagePhaseMs?: number;
    mainSite?: boolean;
    preferredLang?: string;
    minTextChars?: number;
    onProgress?: (done: number, total: number) => void;
    seedPages?: CrawledPage[];
    excludeUrls?: string[];
    onHomepage?: (html: string) => void;
  },
): Promise<CrawlResult> {
  if (!opts?.exclusionMatcher) throw new Error("crawlSite requires an exclusion matcher");
  const matcher = opts.exclusionMatcher;
  const base = new URL(inputUrl);
  const baseDomain = base.hostname;
  let siteKey = hostKey(base.hostname);
  let canonicalProtocol = base.protocol;
  let canonicalHost = base.host;
  const canon = (url: string): string => {
    try {
      const normalized = new URL(normalizeUrl(url));
      if (hostKey(normalized.hostname) === siteKey) {
        normalized.protocol = canonicalProtocol;
        normalized.host = canonicalHost;
      }
      return normalized.href;
    } catch {
      return url;
    }
  };
  const CRAWL_DEADLINE_MS = opts?.deadlineMs ?? 90_000;
  const crawlStart = Date.now();
  const skippedTechnicalUrls = new Set<string>();
  const canFetchTechnical: TechnicalFetchGuard | undefined = opts?.techPhaseBudgetMs === undefined
    ? undefined
    : (url) => {
      if (Date.now() - crawlStart <= opts.techPhaseBudgetMs!) return true;
      skippedTechnicalUrls.add(url);
      return false;
    };
  // Rule 4: path ceiling — normalise to no trailing slash
  let startPath = base.pathname.replace(/\/+$/, "") || "/";

  const result: CrawlResult = {
    pages: [],
    httpsRedirect: "unknown",
    siteLanguage: { lang: null, source: null, declared: null, mismatch: false },
    languageVariant: null,
    skipped: { otherLanguage: 0, excludedPath: 0, duplicate: 0, nonContent: 0, urls: [] },
    homepageFailReason: null,
    homepageRedirect: null,
    timedOut: false,
    robotsTxt: null,
    sitemapXml: null,
    llmsTxt: null,
    htmlSitemapHtml: null,
    htmlSitemapUrl: null,
    sitemapType: "none",
    robotsTxtExists: false,
    sitemapXmlExists: false,
    llmsTxtExists: false,
    robotsTxtStatus: "missing",
    sitemapStatus: "missing",
    llmsTxtStatus: "missing",
    hreflangVariants: [],
    reliability: { attempted: 0, succeeded: 0, failed: 0, failures: [] },
  };
  const excludedPathUrls = new Set<string>();
  const seenFingerprints = new Map<string, string>();
  const recordExcludedPath = (url: string) => {
    if (excludedPathUrls.has(url)) return;
    excludedPathUrls.add(url);
    result.skipped.excludedPath++;
    if (result.skipped.urls.length < 10) result.skipped.urls.push(url);
  };
  const skippedLanguagePages: CrawledPage[] = [];
  const skippedLanguageUrls = new Set<string>();
  const foreignBranchHits = new Map<string, number>();
  const acceptedBranches = new Set<string>();
  const recordOtherLanguage = (url: string) => {
    if (skippedLanguageUrls.has(url)) return;
    skippedLanguageUrls.add(url);
    result.skipped.otherLanguage++;
    if (result.skipped.urls.length < 10) result.skipped.urls.push(url);
  };
  let targetLang: "de" | "en" | null = null;
  let provisionalLanguage = false;
  const contentLanguageVotes: Array<"de" | "en"> = [];
  let switchedLanguage = false;
  let readmittedPages = 0;
  const logSiteLanguage = () => {
    // Final aggregate evidence must meet the site-level override threshold.
    // Explicit URL/preferred/hreflang choices keep their chosen language.
    if (result.pages.length > 0 && result.siteLanguage.source === "content") {
      result.siteLanguage = determineSiteLanguage(result.pages);
    }
    const { declared, lang } = result.siteLanguage;
    result.siteLanguage.mismatch = declared !== null && lang !== null && declared !== lang;
    logger.info({ host: baseDomain, requestedLang: opts?.preferredLang ?? null, siteLanguage: result.siteLanguage, switched: switchedLanguage, readmittedPages }, "site language determined");
  };

  const retryTracker = createCrawlRetryTracker();
  const retryBudget = createCrawlRetryBudget(inputUrl);
  const finish = () => {
    retryTracker.finish(result.reliability);
    return result;
  };
  const fetchTrackedPage = async (...args: Parameters<typeof fetchPageWithRetry>) => {
    try {
      const page = await fetchPageWithRetry(args[0], args[1], args[2], args[3], args[4], retryBudget);
      const succeeded = page.statusCode < 400 && detectBlockedContent(page.html, page.finalUrl) === null;
      retryTracker.record(page, succeeded);
      if (!args[4]) retryBudget.record(page, succeeded);
      return page;
    } catch (error) {
      retryTracker.record(error as RetryMetadata, false);
      if (!args[4]) retryBudget.record(error as RetryMetadata, false);
      throw error;
    }
  };
  function recordFailure(url: string, reason: CrawlFailReason, statusCode?: number, retries = 0) {
    result.reliability.failed++;
    if (statusCode !== undefined && statusCode >= 500 && statusCode < 600) {
      result.reliability.serverErrors = (result.reliability.serverErrors ?? 0) + 1;
    }
    if (result.reliability.failures.length < 25) {
      result.reliability.failures.push({
        url,
        reason,
        retries,
        ...(statusCode !== undefined ? { statusCode } : {}),
      });
    }
  }

  // Run alongside the existing tech phase without changing page selection or its budgets.
  const httpsCheck = checkHttpsRedirect(inputUrl);

  // ── robots.txt ────────────────────────────────────────────────────────────
  {
    const robotsResult = await fetchTechFile(`${base.protocol}//${baseDomain}/robots.txt`, 10000, canFetchTechnical);
    result.robotsTxtStatus = robotsResult.status;
    const robotsResp = robotsResult.resp;
    if (robotsResult.status === "found" && robotsResp && robotsResp.html.length < 100_000) {
      result.robotsTxt = robotsResp.html;
      result.robotsTxtExists = true;
    }
  }

  // ── llms.txt ──────────────────────────────────────────────────────────────
  {
    const llmsResult = await fetchTechFile(`${base.protocol}//${baseDomain}/llms.txt`, 10000, canFetchTechnical);
    result.llmsTxtStatus = llmsResult.status;
    const llmsResp = llmsResult.resp;
    if (
      llmsResult.status === "found" &&
      llmsResp &&
      llmsResp.html.length > 0 &&
      llmsResp.html.length < 200_000
    ) {
      result.llmsTxt = llmsResp.html;
      result.llmsTxtExists = true;
    }
  }

  const visited = new Set<string>();
  const seedMode = opts?.seedPages !== undefined;
  const excludedUrls = new Set((opts?.excludeUrls ?? []).map(normalizeUrl));
  const excludedPaths = new Set([...excludedUrls].flatMap((url) => {
    try {
      const parsed = new URL(url);
      return parsed.search ? [] : [`${parsed.origin}${parsed.pathname}`];
    } catch {
      return [];
    }
  }));
  const isExcluded = (url: string) => {
    const normalized = normalizeUrl(url);
    const parsed = new URL(normalized);
    return excludedUrls.has(normalized) || excludedPaths.has(`${parsed.origin}${parsed.pathname}`);
  };
  const seeds = (opts?.seedPages ?? []).slice(0, maxPages);
  result.pages.push(...seeds);
  for (const page of seeds) {
    visited.add(canon(page.url));
    if (page.finalUrl) visited.add(canon(page.finalUrl));
    const fingerprint = contentFingerprint(page.html);
    if (fingerprint) seenFingerprints.set(fingerprint, page.url);
  }
  for (const url of excludedUrls) {
    visited.add(canon(url));
    recordExcludedPath(url);
  }
  const hreflangUrlSet = new Set<string>();

  // When the start path already contains a language prefix (e.g. /de, /en),
  // hreflang alternates within that same prefix are valid content pages —
  // do NOT quarantine them (Rule 4 already blocks other-language URLs).
  // When the start path is at the root (/), quarantine ALL hreflang URLs to
  // prevent the crawler from wasting budget on language duplicates.
  let startPathHasLangPrefix = LANG_PREFIX_RE.test(startPath + "/");

  function quarantineHreflang(variants: HreflangVariant[]): void {
    for (const v of variants) {
      // Always store for display
      if (!result.hreflangVariants.some((h) => h.url === v.url && h.lang === v.lang)) {
        result.hreflangVariants.push(v);
      }
      // Only block URLs that fall outside our crawl scope
      const canonicalVariantUrl = canon(v.url);
      if (startPathHasLangPrefix) {
        // Crawl scope = startPath; block only URLs outside it
        try {
          const vPath = new URL(canonicalVariantUrl).pathname;
          if (!isWithinStartPath(vPath, startPath)) {
            hreflangUrlSet.add(canonicalVariantUrl);
          }
        } catch {
          hreflangUrlSet.add(canonicalVariantUrl);
        }
      } else {
        // Root-level crawl: block all hreflang alternates to avoid language sprawl
        hreflangUrlSet.add(canonicalVariantUrl);
      }
    }
  }

  // Per-category queues (Rule 5 data structure)
  const categoryQueues = new Map<string, QueueEntry[]>();
  const queuedUrls = new Set<string>();
  const dirtyQueues = new Set<QueueEntry[]>();
  // Per-category crawl counts for the 25% cap (Rule 1)
  const categoryCounts = new Map<string, number>();

  // ── Step 1: Fetch homepage first (special — always crawl it) ──────────────
  let homepageUrl = inputUrl;
  visited.add(canon(homepageUrl));

  let homepageHtml = "";
  let homepageFinalUrl = homepageUrl;
  let canonicalHomepageUrl = canon(homepageUrl);
  const homeSeed = seeds.find((page) => normalizeUrl(page.url) === normalizeUrl(homepageUrl) || (page.finalUrl && normalizeUrl(page.finalUrl) === normalizeUrl(homepageUrl)));
  const fetchDiscoveryPage = async (url: string, timeoutMs = 15000) => {
    let cachedDestination: CrawledPage | undefined;
    try {
      return await fetchTrackedPage(url, timeoutMs, seedMode ? (target) => {
        cachedDestination = seeds.find((page) => normalizeUrl(page.url) === normalizeUrl(target) || (page.finalUrl && normalizeUrl(page.finalUrl) === normalizeUrl(target)));
        return !cachedDestination;
      } : undefined, crawlStart + CRAWL_DEADLINE_MS, true);
    } catch (error) {
      if ((error as { code?: string })?.code === "PAGE_FETCH_BLOCKED" && cachedDestination) {
        return { ...cachedDestination, finalUrl: cachedDestination.finalUrl ?? cachedDestination.url };
      }
      throw error;
    }
  };
  let reusedHomepage = Boolean(homeSeed);
  if (!homeSeed) result.reliability.attempted++;
  try {
    let homePage = homeSeed ? { ...homeSeed, finalUrl: homeSeed.finalUrl ?? homeSeed.url } : await fetchDiscoveryPage(homepageUrl);
    try {
      const finalUrl = new URL(homePage.finalUrl);
      if (hostKey(finalUrl.hostname) !== siteKey) {
        result.homepageRedirect = { from: inputUrl, to: homePage.finalUrl };
        logger.warn(
          { from: inputUrl, to: homePage.finalUrl, fromHost: base.hostname, toHost: finalUrl.hostname },
          "Homepage redirected to another host",
        );
      }
      if (hostKey(finalUrl.hostname) === siteKey) {
        canonicalProtocol = finalUrl.protocol;
        canonicalHost = finalUrl.host;
      }
    } catch {
      // Keep the input origin.
    }
    canonicalHomepageUrl = canon(homePage.finalUrl);
    homepageFinalUrl = homePage.finalUrl;
    visited.add(canonicalHomepageUrl);
    homepageHtml = homePage.html;
    let detection = detectPageLanguageDetailed(homepageHtml);
    let preferred = opts?.preferredLang ?? (detection.source === "content"
      ? detection.lang
      : detection.declared);
    let source: SiteLanguage["source"] = opts?.preferredLang !== undefined ? "preferred"
      : detection.source === "content" ? "content" : (preferred === "de" || preferred === "en") ? "declared" : null;
    if (opts?.preferredLang !== undefined) {
      const inputLanguage = urlLang(base.pathname);
      const hasPreferredVariant = extractHreflangVariants(homepageHtml, homePage.finalUrl)
        .some((variant) => variant.lang.trim().toLowerCase().split("-")[0] === opts.preferredLang?.toLowerCase());
      if (inputLanguage === "de" || inputLanguage === "en") {
        preferred = inputLanguage;
        source = "url";
      } else if (!seedMode && detection.source === "content" && detection.lang !== opts.preferredLang && !hasPreferredVariant) {
        preferred = detection.lang;
        source = "content";
      }
    }
    targetLang = preferred === "de" || preferred === "en" ? preferred : null;
    const variantLang = opts?.preferredLang === undefined ? "de" : targetLang;
    if (variantLang && urlLang(base.pathname) === null && source !== "url" && detection.lang !== variantLang) {
      const originalUrl = homePage.finalUrl;
      const originalHost = new URL(originalUrl).hostname;
      const variant = extractHreflangVariants(homepageHtml, originalUrl)
        .map((entry) => {
          const lang = entry.lang.trim().toLowerCase();
          const rank = lang === variantLang ? 0 : lang === `${variantLang}-${variantLang}` ? 1
            : lang.startsWith(`${variantLang}-`) ? 2 : 3;
          return { ...entry, rank };
        })
        .filter((entry) => entry.rank < 3 && hostKey(new URL(entry.url).hostname) === hostKey(originalHost)
          && normalizeUrl(entry.url) !== normalizeUrl(originalUrl))
        .sort((a, b) => a.rank - b.rank)[0];
      if (variant) {
        const context = { host: originalHost, from: originalUrl, to: variant.url, fromLang: detection.lang, toLang: variantLang };
        const remaining = CRAWL_DEADLINE_MS - (Date.now() - crawlStart);
        if (remaining <= 0) {
          logger.warn({ ...context, reason: "timeout" }, "language variant unavailable");
        } else {
          const variantSeed = seeds.find((page) => normalizeUrl(page.url) === normalizeUrl(variant.url) || (page.finalUrl && normalizeUrl(page.finalUrl) === normalizeUrl(variant.url)));
          if (!variantSeed) result.reliability.attempted++;
          try {
            const variantPage = variantSeed ? { ...variantSeed, finalUrl: variantSeed.finalUrl ?? variantSeed.url }
              : await fetchDiscoveryPage(variant.url, Math.min(15000, remaining));
            const variantBlocked = detectBlockedContent(variantPage.html, variantPage.finalUrl);
            const finalVariantUrl = new URL(variantPage.finalUrl);
            if (variantPage.statusCode >= 400 || variantBlocked !== null ||
                hostKey(finalVariantUrl.hostname) !== hostKey(originalHost) ||
                normalizeUrl(variantPage.finalUrl) === normalizeUrl(originalUrl)) {
              const reason = variantBlocked ?? (variantPage.statusCode >= 400 ? classifyHttpStatus(variantPage.statusCode) : "unknown");
              if (!variantSeed) recordFailure(variant.url, reason, variantPage.statusCode, variantPage.retries);
              logger.warn({ ...context, reason, statusCode: variantPage.statusCode }, "language variant unavailable");
            } else {
              // The original entry was fetched, but only the variant is evaluated.
              const originalBlocked = detectBlockedContent(homePage.html, originalUrl);
              if (homePage.statusCode < 400 && originalBlocked === null) {
                if (!homeSeed) result.reliability.succeeded++;
              }
              else if (!homeSeed) recordFailure(originalUrl, originalBlocked ?? classifyHttpStatus(homePage.statusCode), homePage.statusCode, homePage.retries);
              homePage = variantPage;
              // Cached seed responses were accounted for by the selection phase.
              reusedHomepage = Boolean(variantSeed);
              homepageUrl = variant.url;
              homepageHtml = variantPage.html;
              siteKey = hostKey(finalVariantUrl.hostname);
              canonicalProtocol = finalVariantUrl.protocol;
              canonicalHost = finalVariantUrl.host;
              startPath = new URL(variant.url).pathname.replace(/\/+$/, "") || "/";
              startPathHasLangPrefix = LANG_PREFIX_RE.test(startPath + "/");
              canonicalHomepageUrl = canon(variantPage.finalUrl);
              homepageFinalUrl = variantPage.finalUrl;
              visited.add(canon(homepageUrl));
              visited.add(canonicalHomepageUrl);
              detection = detectPageLanguageDetailed(homepageHtml);
              targetLang = variantLang;
              source = "hreflang";
              result.languageVariant = { from: originalUrl, to: variantPage.finalUrl, fromLang: context.fromLang, toLang: variantLang };
              logger.info({ ...context, to: variantPage.finalUrl }, "language variant selected");
            }
          } catch (err) {
            const reason = err instanceof Error && err.message === "fetch-timeout" ? "timeout" : classifyFetchError(err);
            recordFailure(variant.url, reason, (err as { statusCode?: number }).statusCode, (err as { retries?: number }).retries);
            logger.warn({ ...context, reason, cause: fetchErrorCause(err), err }, "language variant unavailable");
          }
        }
      }
    }
    provisionalLanguage = opts?.preferredLang === undefined && source !== "content" && source !== "hreflang";
    opts?.onHomepage?.(homepageHtml);
    result.siteLanguage = {
      lang: targetLang, source, declared: detection.declared,
      mismatch: detection.declared !== null && targetLang !== null && detection.declared !== targetLang,
    };
    const blocked = detectBlockedContent(homepageHtml, homePage.finalUrl);
    if (homePage.statusCode < 400 && blocked === null) {
      if (!seedMode && !isExcluded(canonicalHomepageUrl)) {
        const fingerprint = contentFingerprint(homepageHtml);
        if (fingerprint) seenFingerprints.set(fingerprint, canonicalHomepageUrl);
        result.pages.push({
        url: canonicalHomepageUrl,
        finalUrl: homepageFinalUrl,
        html: homepageHtml,
        contentType: homePage.contentType,
        statusCode: homePage.statusCode,
        responseTime: homePage.responseTime,
        ttfb: homePage.ttfb,
        retries: homePage.retries,
        });
      }
      acceptedBranches.add(firstPathSegment(new URL(canonicalHomepageUrl).pathname));
      if (!reusedHomepage) result.reliability.succeeded++;
      opts?.onProgress?.(result.pages.length, maxPages);
    } else {
      const reason = blocked ?? classifyHttpStatus(homePage.statusCode);
      if (!reusedHomepage) recordFailure(canonicalHomepageUrl, reason, homePage.statusCode, homePage.retries);
      result.homepageFailReason = reason;
      logger.warn(
        { url: canonicalHomepageUrl, reason, statusCode: homePage.statusCode },
        "Homepage could not be analysed",
      );
      logSiteLanguage();
      result.httpsRedirect = await httpsCheck;
      return finish();
    }

    // Quarantine hreflang variants found on homepage
    quarantineHreflang(extractHreflangVariants(homepageHtml, result.languageVariant?.to ?? canonicalHomepageUrl));

    // Count homepage in __root__ category
    if (!seedMode && result.pages.length > 0) categoryCounts.set("__root__", 1);
  } catch (err) {
    const reason = classifyFetchError(err);
    canonicalHomepageUrl = canon(homepageUrl);
    recordFailure(canonicalHomepageUrl, reason, (err as { statusCode?: number }).statusCode, (err as { retries?: number }).retries);
    result.homepageFailReason = reason;
    logger.warn({ url: canonicalHomepageUrl, reason, retries: (err as { retries?: number }).retries ?? 0, cause: fetchErrorCause(err), err }, "Failed to fetch homepage");
    if (
      reason === "dns" ||
      reason === "refused" ||
      reason === "tls_chain" ||
      reason === "tls_other"
    ) {
      logSiteLanguage();
      result.httpsRedirect = await httpsCheck;
      return finish();
    }
  }

  // ── Sitemap discovery waterfall (steps 1–4) ───────────────────────────────
  // Reapply canonical identities after a homepage/variant redirect.
  for (const url of excludedUrls) visited.add(canon(url));
  const excludedPageUrls = new Set([...excludedUrls].map(canon));
  const seededPageUrls = new Set(seeds.flatMap((page) => [canon(page.url), ...(page.finalUrl ? [canon(page.finalUrl)] : [])]));
  for (const page of seeds) {
    visited.add(canon(page.url));
    if (page.finalUrl) visited.add(canon(page.finalUrl));
    const path = new URL(page.url).pathname;
    acceptedBranches.add(firstPathSegment(path));
    const category = extractCategory(path, startPath);
    categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
    quarantineHreflang(extractHreflangVariants(page.html, page.finalUrl ?? page.url));
  }
  {
    const origin = `${canonicalProtocol}//${canonicalHost}`;
    const sd = await discoverSitemap(origin, result.robotsTxt, homepageHtml, homepageFinalUrl, targetLang, canFetchTechnical);
    result.sitemapXml = sd.sitemapXml;
    result.sitemapResolution = sd.sitemapResolution;
    result.sitemapXmlExists = sd.sitemapXmlExists;
    result.htmlSitemapHtml = sd.htmlSitemapHtml;
    result.htmlSitemapUrl = sd.htmlSitemapUrl;
    result.sitemapType = sd.sitemapType;
    result.sitemapStatus = sd.sitemapStatus;
  }

  // ── Step 2: Collect all initial candidates from homepage links + sitemap ──
  //           (Rule 5 Step 1+2+3+4)

  // Homepage links
  for (const page of seeds) {
    for (const { url } of extractInternalLinks(page.html, page.finalUrl ?? page.url, siteKey, canon, startPath, hreflangUrlSet, recordExcludedPath, matcher, isExcluded)) {
      addToQueue(categoryQueues, queuedUrls, dirtyQueues, makeEntry(url, startPath, matcher), visited, hreflangUrlSet, targetLang, foreignBranchHits, acceptedBranches, recordOtherLanguage);
    }
  }
  if (homepageHtml) {
    const links = extractInternalLinks(
      homepageHtml,
      homepageFinalUrl,
      siteKey,
      canon,
      startPath,
      hreflangUrlSet,
      recordExcludedPath,
      matcher,
      isExcluded,
    );
    for (const { url } of links) {
      addToQueue(categoryQueues, queuedUrls, dirtyQueues, makeEntry(url, startPath, matcher), visited, hreflangUrlSet, targetLang, foreignBranchHits, acceptedBranches, recordOtherLanguage);
    }
  }

  // Sitemap URLs — apply same filtering
  if (result.sitemapXml) {
    const sitemapUrls = parseSitemapUrls(result.sitemapXml, siteKey, canon);
    for (const u of sitemapUrls) {
      try {
        const parsed = new URL(u);
        if (isExcluded(u)) {
          recordExcludedPath(u);
          continue;
        }
        if (!isWithinStartPath(parsed.pathname, startPath)) continue;
        if (matcher.isExcluded(u)) {
          if (matcher.countsInReport(u)) recordExcludedPath(u);
          continue;
        }
        if (scoreUrl(u, matcher) === 0) continue;
        if (hreflangUrlSet.has(u)) continue;
        addToQueue(categoryQueues, queuedUrls, dirtyQueues, makeEntry(u, startPath, matcher), visited, hreflangUrlSet, targetLang, foreignBranchHits, acceptedBranches, recordOtherLanguage);
      } catch {
        // skip
      }
    }
  }

  // ── Main round-robin crawl loop (Rules 1, 2, 3, 5) ───────────────────────
  //
  // Cap (Rule 1): recomputed each iteration so newly discovered categories
  // are included.  25% cap when ≥4 distinct categories, 40% otherwise.
  //
  // Round-robin (Rule 5): prefer the least-crawled eligible category; within
  // a tied count, prefer higher content score then shallower depth.
  //
  // Bulletproof cap: before scoring each category queue, flush any entries
  // that are already visited or hreflang-quarantined from the front.  This
  // guarantees we never "use up" a pick on a URL we would immediately skip,
  // which would silently allow a category to exceed its cap.

  let pagesLeft = maxPages - result.pages.length; // homepage already in result
  const acceptedPageUrls = new Set([canonicalHomepageUrl, ...result.pages.flatMap(
    page => [canon(page.url), canon(page.finalUrl ?? page.url)],
  )]);
  const acceptedByCategory = new Map<string, number>();
  for (const page of result.pages) {
    const category = extractCategory(new URL(page.url).pathname, startPath);
    acceptedByCategory.set(category, (acceptedByCategory.get(category) ?? 0) + 1);
  }
  const redirectDuplicatesByCategory = new Map<string, number>();
  const droppedRedirectCategories = new Set<string>();
  let redirectDuplicateCredits = 0;
  let budgetAttempts = result.reliability.attempted;
  const recordRedirectDuplicate = (url: string, finalUrl: string, category: string) => {
    result.skipped.duplicate++;
    if (result.skipped.urls.length < 10) result.skipped.urls.push(url);
    // Only the bounded allowance is exempt from the normal attempt budget.
    if (redirectDuplicateCredits < REDIRECT_DUPLICATE_ALLOWANCE) {
      redirectDuplicateCredits++;
      budgetAttempts--;
    }
    const count = (redirectDuplicatesByCategory.get(category) ?? 0) + 1;
    redirectDuplicatesByCategory.set(category, count);
    if (count >= 2 && !acceptedByCategory.get(category) && !droppedRedirectCategories.has(category)) {
      droppedRedirectCategories.add(category);
      const queue = categoryQueues.get(category);
      const dropped = queue?.length ?? 0;
      if (queue) queue.length = 0;
      logger.info({ category, redirectDuplicates: count, dropped, example: { url, finalUrl } },
        "category skipped: redirects to known page");
    }
  };

  const readmitLanguagePages = () => {
    for (let index = 0; index < skippedLanguagePages.length; index++) {
      const page = skippedLanguagePages[index];
      const detection = detectPageLanguageDetailed(page.html);
      const urlLanguage = urlLang(new URL(page.url).pathname);
      if (detection.source !== "content" || detection.lang !== targetLang ||
          (urlLanguage && urlLanguage !== targetLang)) continue;
      skippedLanguagePages.splice(index--, 1);
      if (skippedLanguageUrls.delete(page.url)) result.skipped.otherLanguage--;
      result.skipped.urls = result.skipped.urls.filter((url) => url !== page.url);
      if (pagesLeft <= 0) continue;
      const fingerprint = contentFingerprint(page.html);
      const originalUrl = fingerprint ? seenFingerprints.get(fingerprint) : undefined;
      if (originalUrl) {
        result.skipped.duplicate++;
        if (result.skipped.urls.length < 10) result.skipped.urls.push(page.url);
        logger.debug({ url: page.url, originalUrl }, "duplicate page skipped");
        continue;
      }
      if (fingerprint) seenFingerprints.set(fingerprint, page.url);
      result.pages.push(page);
      acceptedPageUrls.add(canon(page.url));
      acceptedPageUrls.add(canon(page.finalUrl ?? page.url));
      readmittedPages++;
      pagesLeft--;
      const pathname = new URL(page.url).pathname;
      acceptedBranches.add(firstPathSegment(pathname));
      const category = extractCategory(pathname, startPath);
      categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
      acceptedByCategory.set(category, (acceptedByCategory.get(category) ?? 0) + 1);
      opts?.onProgress?.(result.pages.length, maxPages);
      quarantineHreflang(extractHreflangVariants(page.html, page.url));
      if (pagesLeft > 0) {
        const links = extractInternalLinks(page.html, page.finalUrl ?? page.url, siteKey, canon, startPath, hreflangUrlSet, recordExcludedPath, matcher, isExcluded);
        for (const { url } of links) {
          addToQueue(categoryQueues, queuedUrls, dirtyQueues, makeEntry(url, startPath, matcher), visited, hreflangUrlSet, targetLang, foreignBranchHits, acceptedBranches, recordOtherLanguage);
        }
      }
    }
  };

  const pageLoopStart = Date.now();
  const pageDeadline = opts?.minPagePhaseMs === undefined
    ? crawlStart + CRAWL_DEADLINE_MS
    : Math.max(crawlStart + CRAWL_DEADLINE_MS, pageLoopStart + opts.minPagePhaseMs);
  const trackPhases = opts?.techPhaseBudgetMs !== undefined || opts?.minPagePhaseMs !== undefined;
  if (trackPhases) result.techPhaseMs = pageLoopStart - crawlStart;
  if (skippedTechnicalUrls.size > 0) {
    logger.info({ skipped: [...skippedTechnicalUrls], techPhaseMs: pageLoopStart - crawlStart }, "technical phase budget exhausted");
  }
  while (pagesLeft > 0 && budgetAttempts < maxPages + EXTRA_FETCH_ALLOWANCE) {
    if (Date.now() >= pageDeadline) {
      result.timedOut = true;
      break;
    }

    // Recompute cap using all known category keys
    const allCats = new Set([...categoryQueues.keys(), ...categoryCounts.keys()]);
    const numCats = Math.max(1, allCats.size);
    const capPct = numCats < 4 ? 0.4 : 0.25;
    const maxPerCat = Math.max(1, Math.ceil(maxPages * capPct));

    let bestCat: string | null = null;
    let bestEntry: QueueEntry | null = null;
    let bestScore = -Infinity;

    for (const queue of dirtyQueues) sortCategoryQueue(queue);
    dirtyQueues.clear();
    for (const [cat, queue] of categoryQueues) {
      if (droppedRedirectCategories.has(cat) ||
          (redirectDuplicateCredits >= REDIRECT_DUPLICATE_ALLOWANCE && redirectDuplicatesByCategory.has(cat))) {
        queue.length = 0;
        continue;
      }
      // Flush stale (visited / quarantined) entries from the front
      while (queue.length > 0 && (visited.has(queue[0].url) || hreflangUrlSet.has(queue[0].url))) {
        queue.shift();
      }
      if (queue.length === 0) continue;

      const crawled = categoryCounts.get(cat) ?? 0;
      if (crawled >= maxPerCat) continue; // hard cap (Rule 1)

      const top = queue[0];
      const saturation = crawled / maxPerCat;
      // Round-robin: heavy penalty for already-crawled categories so the
      // least-crawled category is consistently preferred (Rule 2 + Rule 5).
      const score =
        top.contentScore + top.langPriority * 10 - top.depth * 3 - saturation * 200;

      if (score > bestScore) {
        bestScore = score;
        bestCat = cat;
        bestEntry = top;
      }
    }

    if (!bestCat || !bestEntry) break; // no eligible URLs remain

    // Remove chosen entry from its queue (front is guaranteed non-visited)
    categoryQueues.get(bestCat)!.shift();
    const url = bestEntry.url;
    visited.add(url);

    const pathname = new URL(url).pathname;
    const branch = firstPathSegment(pathname);
    if (targetLang && isForeignBranch(branch, foreignBranchHits, acceptedBranches)) {
      recordOtherLanguage(url);
      continue;
    }

    result.reliability.attempted++;
    budgetAttempts++;
    try {
      const page = await fetchTrackedPage(url, 15000, seedMode || excludedUrls.size > 0
        ? (target) => !isExcluded(target) && !excludedPageUrls.has(canon(target)) && !seededPageUrls.has(canon(target))
        : undefined, pageDeadline);
      const blocked = detectBlockedContent(page.html, page.finalUrl);
      if (page.statusCode < 400 && blocked === null) {
        const crawledPage: CrawledPage = {
          url,
          finalUrl: page.finalUrl,
          html: page.html,
          contentType: page.contentType,
          statusCode: page.statusCode,
          responseTime: page.responseTime,
          ttfb: page.ttfb,
          retries: page.retries,
        };
        result.reliability.succeeded++;
        const finalUrl = canon(page.finalUrl);
        const fingerprint = contentFingerprint(page.html);
        const redirectOriginalUrl = fingerprint ? seenFingerprints.get(fingerprint) : undefined;
        if (acceptedPageUrls.has(finalUrl) || (finalUrl !== canon(url) && redirectOriginalUrl)) {
          recordRedirectDuplicate(url, finalUrl, bestCat);
          continue;
        }
        if (isNonContentPage(page) !== null || (opts?.minTextChars !== undefined && isThinPage(page.html, opts.minTextChars))) {
          result.skipped.nonContent++;
          if (result.skipped.urls.length < 10) result.skipped.urls.push(url);
          continue;
        }
        const detection = detectPageLanguageDetailed(page.html);
        const urlLanguage = urlLang(pathname);
        const lang = targetLang ? urlLanguage ??
          (result.siteLanguage.mismatch && result.siteLanguage.source !== "preferred" && result.siteLanguage.source !== "url"
            && detection.source === "declared" ? null : detection.lang) : null;
        const held = targetLang !== null && lang !== null && lang !== targetLang;
        if (held) {
          recordOtherLanguage(url);
          skippedLanguagePages.push(crawledPage);
          if (!urlLanguage && url !== homepageUrl && url !== canonicalHomepageUrl && branch) {
            foreignBranchHits.set(branch, (foreignBranchHits.get(branch) ?? 0) + 1);
          }
        }
        if (provisionalLanguage && !urlLanguage && detection.source === "content" && detection.lang) {
          contentLanguageVotes.push(detection.lang);
          if (contentLanguageVotes.length === 2) {
            provisionalLanguage = false;
            if (contentLanguageVotes[0] === contentLanguageVotes[1]) {
              const contentLang = contentLanguageVotes[0];
              switchedLanguage = contentLang !== targetLang;
              targetLang = contentLang;
              result.siteLanguage = {
                lang: contentLang, source: "content", declared: result.siteLanguage.declared,
                mismatch: result.siteLanguage.declared !== null && result.siteLanguage.declared !== contentLang,
              };
              if (switchedLanguage) {
                foreignBranchHits.clear();
                readmitLanguagePages();
              }
            }
          }
        }
        if (held) continue;
        const originalUrl = fingerprint ? seenFingerprints.get(fingerprint) : undefined;
        if (originalUrl) {
          result.skipped.duplicate++;
          if (result.skipped.urls.length < 10) result.skipped.urls.push(url);
          logger.debug({ url, originalUrl }, "duplicate page skipped");
          continue;
        }
        if (fingerprint) seenFingerprints.set(fingerprint, url);
        result.pages.push(crawledPage);
        acceptedPageUrls.add(canon(url));
        acceptedPageUrls.add(finalUrl);
        acceptedByCategory.set(bestCat, (acceptedByCategory.get(bestCat) ?? 0) + 1);
        acceptedBranches.add(branch);
        pagesLeft--;
        opts?.onProgress?.(result.pages.length, maxPages);

        // Update category count immediately after successful crawl
        const prevCount = categoryCounts.get(bestCat) ?? 0;
        categoryCounts.set(bestCat, prevCount + 1);

        logger.debug(
          { category: bestCat, count: prevCount + 1, maxPerCat, numCats, url },
          "crawled page",
        );

        // Quarantine hreflang variants from this page
        quarantineHreflang(extractHreflangVariants(page.html, url));

        // Discover new links and add to per-category queues (Rule 5 Step 5)
        if (pagesLeft > 0) {
          const links = extractInternalLinks(page.html, page.finalUrl ?? url, siteKey, canon, startPath, hreflangUrlSet, recordExcludedPath, matcher, isExcluded);
          for (const { url: linkUrl } of links) {
            addToQueue(categoryQueues, queuedUrls, dirtyQueues, makeEntry(linkUrl, startPath, matcher), visited, hreflangUrlSet, targetLang, foreignBranchHits, acceptedBranches, recordOtherLanguage);
          }
        }
      } else {
        recordFailure(url, blocked ?? classifyHttpStatus(page.statusCode), page.statusCode, page.retries);
      }
    } catch (err) {
      const blockedFetch = err as { code?: string; url?: string };
      if (blockedFetch?.code === "PAGE_FETCH_BLOCKED" && blockedFetch.url) {
        if (canon(blockedFetch.url) === url) {
          result.reliability.attempted--;
          budgetAttempts--;
        } else result.reliability.succeeded++; // Successful redirect response; its destination was deliberately not fetched.
        if (isExcluded(blockedFetch.url) || excludedPageUrls.has(canon(blockedFetch.url))) recordExcludedPath(normalizeUrl(blockedFetch.url));
        else {
          recordRedirectDuplicate(url, canon(blockedFetch.url), bestCat);
        }
        continue;
      }
      const reason = classifyFetchError(err);
      recordFailure(url, reason, (err as { statusCode?: number }).statusCode, (err as { retries?: number }).retries);
      logger.warn({ url, reason, retries: (err as { retries?: number }).retries ?? 0, cause: fetchErrorCause(err), err }, "Failed to crawl page");
    }
  }

  if (trackPhases) result.pagePhaseMs = Date.now() - pageLoopStart;
  if (!seedMode && result.pages.length < 2 && skippedLanguagePages.length > 0) {
    const added = Math.min(2 - result.pages.length, skippedLanguagePages.length);
    const fallbackPages = skippedLanguagePages.slice(0, added);
    result.pages.push(...fallbackPages);
    for (const page of fallbackPages) {
      acceptedBranches.add(firstPathSegment(new URL(page.url).pathname));
    }
    opts?.onProgress?.(result.pages.length, maxPages);
    logger.warn({ targetLang, added }, "language filter relaxed");
  }

  // ── A2: Path-based language fallback ─────────────────────────────────────
  // If no hreflang tags were found at all, infer language variants from the
  // path prefixes of the URLs we actually visited during the crawl.
  // Pattern: /<langcode>/ or /<langcode> at end of pathname (e.g. /en, /de-at)

  // Collect all candidate URLs: crawled pages + hreflang-quarantined URLs
  const candidateUrls = [
    ...result.pages.map((p) => p.url),
    ...Array.from(hreflangUrlSet),
  ];

  for (const candidateUrl of candidateUrls) {
    try {
      const pathname = new URL(candidateUrl).pathname;
      const m = pathname.match(LANG_PREFIX_RE);
      if (!m) continue;
      const lang = m[1].toLowerCase();

      // Normalise: use the root of that language path as the variant URL
      const u = new URL(candidateUrl);
      u.pathname = `/${lang}/`;
      u.search = "";
      u.hash = "";
      const variantUrl = u.href;

      // Add as an inferred variant if not already present
      const alreadyExists = result.hreflangVariants.some(
        (h) => h.lang === lang || h.url === variantUrl,
      );
      if (!alreadyExists) {
        result.hreflangVariants.push({ lang, url: variantUrl });
      }
    } catch {
      // skip
    }
  }

  // Sort hreflang results: x-default first, then alphabetically
  result.hreflangVariants.sort(compareHreflangVariants);

  logger.info(
    {
      pages: result.pages.length,
      categories: [...categoryCounts.entries()].map(([k, v]) => `${k}:${v}`).join(", "),
    },
    "Crawl complete",
  );

  if (opts.mainSite && result.timedOut) {
    logger.warn({
      reason: "deadline", pages: result.pages.length, requested: maxPages,
      attempted: result.reliability.attempted, failed: result.reliability.failed,
      techPhaseMs: result.techPhaseMs, pagePhaseMs: result.pagePhaseMs,
    }, "main crawl ended early");
  }
  logSiteLanguage();
  result.httpsRedirect = await httpsCheck;
  return finish();
}
