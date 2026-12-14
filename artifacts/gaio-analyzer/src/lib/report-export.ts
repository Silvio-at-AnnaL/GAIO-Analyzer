import { crawlFailureMessage, crawlFailureNextSteps, renderCrawlFailureHtml, readableAnalysisError } from "./crawl-errors";
import { faqNoSchemaHint, faqUndetectedHint } from "./faq-hint";
import { getHeadingSummary } from "./heading-summary";
import { crawlReliabilityNotices } from "./crawl-reliability";
import { buildReportInputParams, readAnalysisInputs } from "./report-input-params";
import { isLimitedCompetitor } from "./competitor-comparability";
import type { TechnicalScoreBreakdown } from "@workspace/api-client-react";
import { defaultTechnicalT, technicalDetail, technicalPoints, technicalTooltip, type TechnicalT } from "./technical-breakdown";

// ─── Types ────────────────────────────────────────────────────────────────────

type LlmQ = {
  question: string;
  rating: number;
  gap: string;
  sourceUrl?: string | null;
};

type LlmPart = {
  label: string;
  weight: number;
  avgRating: number;
  score: number;
  questions: LlmQ[];
};

type CompetitorEntry = {
  name: string;
  url: string;
  redirectedTo?: string;
  technicalScore: number;
  schemaScore: number;
  contentScore: number | null;
  headingScore: number;
  faqScore: number;
  compositeScore: number;
  crawledPagesCount: number;
  crawledPages?: Array<{ url: string; title: string | null }>;
  findings?: { betterThanYou: string; yourAdvantage: string; recommendation: string } | null;
  error?: string;
  errorReason?: "unreachable" | "bot_protection" | "parked_domain" | "js_rendered";
};

// ─── Language flag map (hreflang badges) ──────────────────────────────────────

const LANG_FLAGS: Record<string, [string, string]> = {
  "de":        ["🇩🇪", "DE"],
  "en":        ["🇬🇧", "EN"],
  "fr":        ["🇫🇷", "FR"],
  "es":        ["🇪🇸", "ES"],
  "it":        ["🇮🇹", "IT"],
  "pl":        ["🇵🇱", "PL"],
  "zh":        ["🇨🇳", "ZH"],
  "pt":        ["🇵🇹", "PT"],
  "nl":        ["🇳🇱", "NL"],
  "ja":        ["🇯🇵", "JA"],
  "ko":        ["🇰🇷", "KO"],
  "ru":        ["🇷🇺", "RU"],
  "x-default": ["🌐", "Default"],
};

function langBadge(lang: string): string {
  const [flag, label] = LANG_FLAGS[lang] ?? ["🌐", lang.toUpperCase()];
  return `${flag} ${label}`;
}

// ─── Input parameters for Analyseparameter section ───────────────────────────

export type InputParams = {
  pageSelection?: "manual" | "auto" | "mixed" | null;
  requestedPages?: string[] | null;
  excludedPages?: string[] | null;
  autoAddedPages?: string[];
  domainUrl: string;
  companyName?: string | null;
  targetAudience?: string | null;
  differentiators?: string | null;
  brandKeywords?: string | null;
  competitors?: string[];
  analysisDate: string;
  crawledPagesCount: number;
};

export interface ContactData {
  name:       string;
  title:      string;
  company:    string;
  email:      string;
  photoSrc:   string;
  ctaText:    string;
  ctaSubtext: string;
}

// ─── Light theme palette (hardcoded hex — no CSS vars, works standalone) ─────

const C = {
  bg:          "#f4f5f7",
  card:        "#ffffff",
  text:        "#1a1d23",
  textSec:     "#4a4d57",
  textMuted:   "#787b86",
  border:      "#dde0e8",
  accent:      "#3b82f6",
  codeBg:      "#eef0f4",
} as const;

const MODULE_UNAVAILABLE_TEXT = {
  value: "nicht verfügbar",
  note: "Dieses Modul konnte bei dieser Analyse technisch nicht ausgeführt werden. Der GAIO-Score wurde ohne dieses Modul berechnet.",
} as const;

const COMPETITOR_EXCLUDED_TEXT = {
  footnote: "¹ Nicht im Vergleichswert berücksichtigt, weil das Modul bei Ihrer Website nicht verfügbar war.",
} as const;

const REDIRECT_INFO_TEXT = {
  own: (from: string, to: string) => `Info: Die Startseite leitet auf eine andere Domain weiter: ${from} → ${to}.`,
  competitor: (to: string) => `Info: leitet weiter auf ${to}`,
  languageVariant: "Die eingegebene Adresse zeigt die Sprachversion „{fromLang}“. Analysiert wurde die deutsche Sprachversion: {to}",
} as const;

export function formatRedirectUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return String(value ?? "").split(/[?#]/)[0];
  }
}

function renderOwnRedirectInfoHtml(report: Record<string, unknown>): string {
  const redirect = report.homepageRedirect as { from: string; to: string } | null | undefined;
  if (!redirect) return "";
  return `<p style="font-size:12px;color:${C.textMuted};margin:6px 0 12px;">${esc(REDIRECT_INFO_TEXT.own(formatRedirectUrl(redirect.from), formatRedirectUrl(redirect.to)))}</p>`;
}

function renderLanguageVariantInfoHtml(report: Record<string, unknown>): string {
  const variant = report.languageVariant as { to: string; fromLang: string | null } | null | undefined;
  if (!variant) return "";
  const fromLang = variant.fromLang === "en" ? "Englisch" : variant.fromLang === "de" ? "Deutsch"
    : variant.fromLang?.toUpperCase() || "unbekannt";
  const link = `<a href="${esc(variant.to)}" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:underline;">${esc(variant.to)}</a>`;
  const text = REDIRECT_INFO_TEXT.languageVariant.replace("{fromLang}", () => fromLang)
    .split("{to}").map(esc).join(link);
  return `<p style="font-size:12px;color:${C.textMuted};margin:6px 0 12px;">${text}</p>`;
}

function renderUnavailableModuleSection(title: string): string {
  return `<h3>${title}</h3><p style="font-size:12px;color:${C.textMuted};margin:6px 0 12px;">${MODULE_UNAVAILABLE_TEXT.note}</p>`;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function esc(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function scoreColor(s: number): string {
  if (s >= 91) return "#16a34a";
  if (s >= 76) return "#65a30d";
  if (s >= 61) return "#ca8a04";
  if (s >= 41) return "#d97706";
  return "#dc2626";
}

function tierLabel(tier: string): string {
  switch (tier) {
    case "critical":      return "KRITISCH";
    case "high_leverage": return "HOHER HEBEL";
    case "secondary":     return "SEKUNDÄR";
    default:              return tier.toUpperCase();
  }
}

function tierColor(tier: string): string {
  switch (tier) {
    case "critical":      return "#ef4444";
    case "high_leverage": return "#f59e0b";
    case "secondary":     return "#eab308";
    default:              return "#9ca3af";
  }
}

function stars(n: number): string {
  return "★".repeat(Math.max(0, Math.min(5, n))) + "☆".repeat(Math.max(0, 5 - n));
}

const SCORE_INFO_LINK = `<a href="#faq-score-interpretation" style="margin-left:4px;color:#9ca3af;font-size:11px;font-weight:400;text-decoration:none;" title="Score-Interpretation ansehen">ⓘ</a>`;
const moduleInfoLink = (id: string): string =>
  `<a href="#${id}" style="margin-left:4px;color:#9ca3af;font-size:11px;font-weight:400;text-decoration:none;" title="Modul-Details ansehen">ⓘ</a>`;

function responseTimeBadge(ms: number): string {
  if (ms < 400) return `<span style="color:#16a34a;font-size:11px"> ● Gut</span>`;
  if (ms <= 800) return `<span style="color:#d97706;font-size:11px"> ● Akzeptabel</span>`;
  return `<span style="color:#dc2626;font-size:11px"> ● Kritisch</span>`;
}
function ttfbBadge(ms: number): string {
  if (ms < 200) return `<span style="color:#16a34a;font-size:11px"> ● Gut</span>`;
  if (ms <= 500) return `<span style="color:#d97706;font-size:11px"> ● Akzeptabel</span>`;
  return `<span style="color:#dc2626;font-size:11px"> ● Kritisch</span>`;
}

function divider(label: string): string {
  return `<div class="section-divider"><span>${esc(label)}</span></div>`;
}

// ─── Technische Dateien sub-section ──────────────────────────────────────────

function renderTechnischeDateienHtml(technicalSeo: Record<string, unknown>): string {
  type LlmCrawlerStatus = { name: string; status: "allowed" | "disallowed" | "not_mentioned" };
  type RobotsAnalysis = { userAgents: string[]; llmCrawlers: LlmCrawlerStatus[]; siteBlockedAgents: string[]; crawlDelays: Array<{ agent: string; delay: number }>; sitemapUrls: string[]; summary: string };
  type SitemapAnalysis = { type?: string; totalUrls: number; isSitemapIndex: boolean; oldestLastmod: string | null; newestLastmod: string | null; priorityDistribution: Record<string, number>; hasImageSitemap: boolean; hasVideoSitemap: boolean; crawledPageCoverage: number | null; nestedIndex?: boolean; nestedExample?: string[] | null; sitemapFilesRead?: number | null; sitemapFilesComplete?: boolean | null; htmlSitemapUrl?: string | null; htmlSections?: string[]; summary: string };
  type LlmsSection = { name: string; links: Array<{ title: string; url: string; description: string }> };
  type LlmsAnalysis = { present: boolean; title: string | null; description: string | null; sections: LlmsSection[]; linkedPageCount: number; hasDescription: boolean; summary: string };

  const robotsTxtFound    = technicalSeo.robotsTxt as boolean;
  const robotsAnalysis    = technicalSeo.robotsTxtAnalysis as RobotsAnalysis | null;
  const robotsTxtContent  = technicalSeo.robotsTxtContent as string | null;
  const sitemapType       = ((technicalSeo.sitemapType as string | undefined) ?? ((technicalSeo.sitemapXml as boolean) ? "xml" : "none"));
  const sitemapFound      = sitemapType !== "none";
  const sitemapAnalysis   = technicalSeo.sitemapXmlAnalysis as SitemapAnalysis | null;
  const sitemapContent    = technicalSeo.sitemapXmlContent as string | null;
  const llmsTxtFound      = technicalSeo.llmsTxt as boolean;
  const llmsAnalysis      = technicalSeo.llmsTxtAnalysis as LlmsAnalysis | null;
  const llmsTxtContent    = technicalSeo.llmsTxtContent as string | null;

  const sitemapTypeBadge  = sitemapType === "xml" ? "XML" : sitemapType === "xml_index" ? "XML-Index" : sitemapType === "html" ? "HTML-Sitemap" : "nicht gefunden";
  const CS = {
    indexNested: "XML-Index (verschachtelt)",
    filesRead: "Teil-Sitemaps gelesen",
    incomplete: "unvollständig",
    nestedHint: "Verschachtelter Aufbau: Laut Google darf ein Sitemap-Index nur Sitemap-Dateien auflisten, keine weiteren Sitemap-Indizes. Abhilfe siehe Empfehlungen.",
    nestedExample: "Beispiel:",
  } as const;

  const subHead = (label: string, found: boolean, badge?: string) =>
    `<h4 style="font-size:13px;font-weight:600;margin:18px 0 8px;padding-bottom:4px;border-bottom:1px solid ${C.border};">${esc(label)} — <span style="color:${found ? "#22c55e" : "#ef4444"}">${badge ? esc(badge) : (found ? "gefunden" : "nicht gefunden")}</span></h4>`;

  const rawBlock = (content: string, label = "Rohdaten anzeigen (erste 500 Zeichen)") =>
    `<details style="margin-top:8px;"><summary style="cursor:pointer;font-size:12px;color:${C.textMuted};user-select:none;">${esc(label)}</summary>
    <pre style="background:${C.bg};font-family:monospace;font-size:11px;padding:10px;border-radius:6px;overflow-x:auto;max-height:120px;overflow-y:auto;margin-top:4px;white-space:pre-wrap;">${esc(content)}</pre></details>`;

  let html = `<h3 style="margin-top:24px;">Technische Dateien</h3>`;

  // ── robots.txt ──────────────────────────────────────────────────────────────
  html += subHead("robots.txt", robotsTxtFound);
  if (robotsTxtFound && robotsAnalysis) {
    const statusColor = (s: string) => s === "allowed" ? "#22c55e" : s === "disallowed" ? "#ef4444" : "#9ca3af";
    const statusLabel = (s: string) => s === "allowed" ? "Erlaubt" : s === "disallowed" ? "Blockiert" : "Nicht erwähnt";
    html += `<table class="data-table">
      <thead><tr><th>Crawler-Name</th><th>Status</th></tr></thead>
      <tbody>
        ${robotsAnalysis.llmCrawlers.map((c) => `<tr><td style="font-family:monospace;font-size:12px;">${esc(c.name)}</td><td style="color:${statusColor(c.status)};font-weight:600;">${statusLabel(c.status)}</td></tr>`).join("")}
      </tbody>
    </table>`;
    if (robotsAnalysis.siteBlockedAgents.length > 0) {
      html += `<div style="background:#fef2f2;border-left:4px solid #ef4444;border-radius:6px;padding:10px 14px;margin:8px 0;font-size:12px;color:#991b1b;">
        <strong>Kritisch:</strong> Vollständige Sperrung für: ${robotsAnalysis.siteBlockedAgents.map(esc).join(", ")}
      </div>`;
    }
    html += `<p style="font-size:12px;color:${C.textSec};margin:6px 0;">${esc(robotsAnalysis.summary)}</p>`;
    if (robotsTxtContent) html += rawBlock(robotsTxtContent);
  } else if (!robotsTxtFound) {
    html += `<p style="font-size:12px;color:${C.textMuted};margin:4px 0 0;">robots.txt nicht gefunden.</p>`;
  }

  // ── Sitemap ─────────────────────────────────────────────────────────────────
  html += subHead("Sitemap", sitemapFound, sitemapTypeBadge);
  if (sitemapFound && sitemapAnalysis) {
    const isXml  = sitemapType === "xml" || sitemapType === "xml_index";
    const isHtml = sitemapType === "html";
    html += `<div class="detail-grid">
      <div class="detail-item"><div class="label">Typ</div><div class="val">${esc(sitemapAnalysis.nestedIndex === true ? CS.indexNested : sitemapTypeBadge)}</div></div>
      <div class="detail-item"><div class="label">${isHtml ? "Verlinkungen gesamt" : "URLs gesamt"}</div><div class="val">${sitemapAnalysis.totalUrls}</div></div>
      <div class="detail-item"><div class="label">Crawl-Abdeckung</div><div class="val">${sitemapAnalysis.crawledPageCoverage === null ? "—" : `${sitemapAnalysis.crawledPageCoverage}%`}</div></div>${isXml && typeof sitemapAnalysis.sitemapFilesRead === "number" ? `
      <div class="detail-item"><div class="label">${CS.filesRead}</div><div class="val">${sitemapAnalysis.sitemapFilesRead}${sitemapAnalysis.sitemapFilesComplete === false ? ` (${CS.incomplete})` : ""}</div></div>` : ""}
      ${isXml ? `<div class="detail-item"><div class="label">Älteste Lastmod</div><div class="val">${sitemapAnalysis.oldestLastmod ? esc(sitemapAnalysis.oldestLastmod.slice(0, 10)) : "—"}</div></div>` : ""}
      ${isXml ? `<div class="detail-item"><div class="label">Neueste Lastmod</div><div class="val">${sitemapAnalysis.newestLastmod ? esc(sitemapAnalysis.newestLastmod.slice(0, 10)) : "—"}</div></div>` : ""}
      ${isXml ? `<div class="detail-item"><div class="label">Spezial-Typen</div><div class="val">${[sitemapAnalysis.hasImageSitemap && "Image", sitemapAnalysis.hasVideoSitemap && "Video"].filter(Boolean).join(", ") || "—"}</div></div>` : ""}
      ${isHtml && sitemapAnalysis.htmlSitemapUrl ? `<div class="detail-item" style="grid-column:span 2;"><div class="label">Gefunden unter</div><div class="val" style="font-family:monospace;font-size:11px;word-break:break-all;">${esc(sitemapAnalysis.htmlSitemapUrl)}</div></div>` : ""}
    </div>`;
    if (isHtml && sitemapAnalysis.htmlSections && sitemapAnalysis.htmlSections.length > 0) {
      html += `<p style="font-size:12px;color:${C.textSec};margin:6px 0 4px;"><strong>Sektion-Überschriften:</strong> ${sitemapAnalysis.htmlSections.map(esc).join(", ")}</p>`;
    }
    html += `<p style="font-size:12px;color:${C.textSec};margin:6px 0;">${esc(sitemapAnalysis.summary)}</p>`;
    if (sitemapAnalysis.nestedIndex === true) {
      html += `<div style="background:#fef3c7;border-left:4px solid #f59e0b;border-radius:6px;padding:10px 14px;margin:8px 0;font-size:12px;color:#92400e;">
        ${CS.nestedHint}
        ${sitemapAnalysis.nestedExample?.length ? `<div style="margin-top:4px;font-family:monospace;word-break:break-all;">${CS.nestedExample} ${sitemapAnalysis.nestedExample.map(esc).join(" → ")}</div>` : ""}
      </div>`;
    }
    if (isHtml) {
      html += `<div style="background:#fef3c7;border-left:4px solid #f59e0b;border-radius:6px;padding:10px 14px;margin:8px 0;font-size:12px;color:#92400e;">
        HTML-Sitemaps sind nicht maschinenlesbar — Suchmaschinen und LLM-Crawler können sie nicht automatisch verarbeiten. Erstellen Sie zusätzlich eine <code>/sitemap.xml</code>.
      </div>`;
    }
    if (sitemapContent) html += rawBlock(sitemapContent, isHtml ? "HTML-Vorschau (erste 500 Zeichen)" : "Rohdaten anzeigen (erste 500 Zeichen)");
  } else if (!sitemapFound) {
    html += `<p style="font-size:12px;color:${C.textMuted};margin:4px 0 0;">Keine Sitemap gefunden (weder <code>/sitemap.xml</code> noch HTML-Sitemap).</p>`;
  }

  // ── llms.txt ────────────────────────────────────────────────────────────────
  html += subHead("llms.txt", llmsTxtFound);
  if (llmsTxtFound && llmsAnalysis) {
    const LT = {
      sectionsHeading: "Sektionen",
      noLinks: "Keine Links in dieser Sektion",
    };
    html += `<div class="detail-grid">
      <div class="detail-item"><div class="label">Titel</div><div class="val">${llmsAnalysis.title ? esc(llmsAnalysis.title) : "—"}</div></div>
      <div class="detail-item"><div class="label">Beschreibung</div><div class="val">${llmsAnalysis.hasDescription ? "✓ Ja" : "✗ Nein"}</div></div>
      <div class="detail-item"><div class="label">Sektionen</div><div class="val">${llmsAnalysis.sections.length}</div></div>
      <div class="detail-item"><div class="label">Verlinkte Seiten</div><div class="val">${llmsAnalysis.linkedPageCount}</div></div>
    </div>`;
    if (llmsAnalysis.sections.length > 0) {
      html += `<p style="font-size:12px;color:${C.textSec};margin:8px 0 6px;"><strong>${LT.sectionsHeading}</strong></p>
      ${llmsAnalysis.sections.map((section) => `
        <div style="border:1px solid ${C.border};border-radius:6px;padding:8px 10px;margin:0 0 8px;">
          <p style="font-size:12px;font-weight:600;color:${C.text};margin:0 0 4px;">${esc(section.name)}</p>
          ${section.links.length > 0
            ? `<ul style="font-size:12px;color:${C.textSec};margin:0;padding-left:18px;">
                ${section.links.map((link) => `<li style="margin:0 0 4px;">
                  <strong>${esc(link.title)}</strong>${link.description ? ` — ${esc(link.description)}` : ""}
                  <span style="display:block;font-family:monospace;font-size:10px;color:${C.textMuted};word-break:break-all;">${esc(link.url)}</span>
                </li>`).join("")}
              </ul>`
            : `<p style="font-size:12px;color:${C.textMuted};margin:0;">${LT.noLinks}</p>`}
        </div>`).join("")}`;
    }
    html += `<p style="font-size:12px;color:${C.textSec};margin:6px 0;">${esc(llmsAnalysis.summary)}</p>`;
    if (llmsTxtContent) html += rawBlock(llmsTxtContent);
  } else {
    html += `<div style="background:#fef3c7;border-left:4px solid #f59e0b;border-radius:6px;padding:12px 16px;margin:8px 0;font-size:12px;color:#92400e;">
      <strong>Verpasste Chance:</strong> llms.txt ist ein aufkommender Standard, mit dem Website-Betreiber strukturierte Informationen speziell für LLM-Crawler bereitstellen — ähnlich wie robots.txt, aber mit inhaltlichem Fokus für KI-Systeme wie ChatGPT, Claude und Perplexity.
    </div>
    <p style="font-size:12px;color:${C.textMuted};margin:4px 0 0;">${esc((llmsAnalysis as LlmsAnalysis | null)?.summary ?? "llms.txt nicht gefunden — eine verpasste Chance zur gezielten LLM-Optimierung.")}</p>`;
  }

  return html;
}

const CRAWL_SKIPPED_TEXT = {
  title: "Nicht bewertete Seiten",
  lang: "Seite(n) in einer anderen Sprache",
  path: "technische Seite(n) (z. B. Impressum, Konto, Formulare, Seitenfragmente)",
  duplicate: "Seite(n) mit identischem Inhalt (dieselbe Seite unter mehreren Adressen)",
  nonContent: "Seite(n) ohne verwertbaren Inhalt (z. B. Bildanzeige, Datei, kaum Text)",
  note: "Diese Seiten fließen nicht in die Bewertung ein, damit nur vergleichbare Inhalte in derselben Sprache gemessen werden.",
  examples: "Beispiele:",
  more: "… und {n} weitere",
} as const;

function renderCrawlReliabilityHtml(
  reliability: Record<string, unknown> | null | undefined,
  skipped?: Record<string, unknown> | null,
  evaluated = 0,
  siteLanguage?: Record<string, unknown> | null,
  t: TechnicalT = defaultTechnicalT,
): string {
  const T = {
    heading: "Crawl-Zuverlässigkeit",
    intro: "Auf welcher Datengrundlage diese Analyse durchgeführt wurde.",
    attempted: "Seiten versucht",
    succeeded: "Erfolgreich abgerufen",
    evaluated: "Davon bewertet",
    sortedOut: "{n} abgerufene Seite(n) nach dem Abruf aussortiert (andere Sprache, identischer Inhalt oder keine Inhaltsseite, z. B. Bild oder Datei).",
    langMismatch: "Die Sprachangabe der Website (lang=\"{declared}\") passt nicht zum erkannten Inhalt ({content}). Die Analyse richtet sich nach dem Inhalt.",
    langNameDe: "Deutsch",
    langNameEn: "Englisch",
    failed: "Fehlgeschlagen",
    failuresTitle: "Fehlgeschlagene Seiten",
    colUrl: "URL",
    colReason: "Grund",
    colStatus: "Status",
    reason_tls_chain: "TLS-Zertifikatskette unvollständig",
    reason_tls_other: "TLS-Zertifikatsfehler",
    reason_dns: "DNS nicht auflösbar",
    reason_refused: "Verbindung abgelehnt",
    reason_timeout: "Zeitüberschreitung",
    reason_http_error: "HTTP-Fehler",
    reason_bot_protection: "Bot-Schutz blockiert den Zugriff",
    reason_parked_domain: "Park- bzw. Verkaufsseite",
    reason_unknown: "Unbekannt",
    reason_connection_reset: "Verbindung unterbrochen",
    reason_redirect_loop: "Weiterleitungsschleife",
    allOk: "Alle abgerufenen Seiten waren erfolgreich.",
    first25Only: "Es werden nur die ersten 25 fehlgeschlagenen Seiten angezeigt.",
  } as const;

  const attempted = Number(reliability?.attempted ?? 0);
  if (!reliability || attempted === 0) return "";

  const succeeded = Number(reliability.succeeded ?? 0);
  const sortedOut = Math.max(0, succeeded - evaluated);
  const contentName = siteLanguage?.lang === "de" ? T.langNameDe
    : siteLanguage?.lang === "en" ? T.langNameEn : null;
  const failed = Number(reliability.failed ?? 0);
  const failures = Array.isArray(reliability.failures)
    ? reliability.failures as Array<Record<string, unknown>>
    : [];
  const reasonLabels: Record<string, string> = {
    tls_chain: T.reason_tls_chain,
    tls_other: T.reason_tls_other,
    dns: T.reason_dns,
    refused: T.reason_refused,
    timeout: T.reason_timeout,
    http_error: T.reason_http_error,
    empty_response: t("results.crawl_reason_empty_response"),
    bot_protection: T.reason_bot_protection,
    parked_domain: T.reason_parked_domain,
    unknown: T.reason_unknown,
    connection_reset: T.reason_connection_reset,
    redirect_loop: T.reason_redirect_loop,
  };

  let html = `
    <div style="font-size:13px;font-weight:600;color:${C.textSec};margin:4px 0 2px;">${T.heading}</div>
    <p style="font-size:12px;color:${C.textMuted};margin-bottom:12px;">${T.intro}</p>
    <div class="detail-grid">
      <div class="detail-item"><div class="label">${T.attempted}</div><div class="val">${attempted}</div></div>
      <div class="detail-item"><div class="label">${T.succeeded}</div><div class="val"${succeeded > 0 ? ' style="color:#22c55e;"' : ""}>${succeeded > 0 ? "✓ " : ""}${succeeded}</div></div>
      <div class="detail-item"><div class="label">${T.evaluated}</div><div class="val">${evaluated}</div></div>
      <div class="detail-item"><div class="label">${T.failed}</div><div class="val"${failed > 0 ? ' style="color:#ef4444;"' : ""}>${failed > 0 ? "✗ " : ""}${failed}</div></div>
    </div>`;

  if (sortedOut > 0) {
    html += `<p style="font-size:12px;color:${C.textMuted};margin-bottom:12px;">${T.sortedOut.replace("{n}", String(sortedOut))}</p>`;
  }
  if (siteLanguage?.mismatch === true && contentName) {
    html += `<p style="font-size:12px;color:${C.textMuted};margin-bottom:12px;">${T.langMismatch
      .replace("{declared}", () => esc(String(siteLanguage.declared ?? "")))
      .replace("{content}", contentName)}</p>`;
  }

  const skippedLang = Number(skipped?.otherLanguage ?? 0);
  const skippedPath = Number(skipped?.excludedPath ?? 0);
  const skippedDuplicate = Number(skipped?.duplicate ?? 0);
  const skippedNonContent = Number(skipped?.nonContent ?? 0);
  if (skipped && skippedLang + skippedPath + skippedDuplicate + skippedNonContent > 0) {
    const urls = Array.isArray(skipped.urls)
      ? skipped.urls.filter((url): url is string => typeof url === "string")
      : [];
    html += `<div style="border-top:1px solid ${C.border};padding-top:10px;margin:10px 0 12px;font-size:12px;color:${C.textMuted};">
      <div style="font-weight:600;">${CRAWL_SKIPPED_TEXT.title}</div>
      ${skippedLang > 0 ? `<p>${skippedLang} ${CRAWL_SKIPPED_TEXT.lang}</p>` : ""}
      ${skippedPath > 0 ? `<p>${skippedPath} ${CRAWL_SKIPPED_TEXT.path}</p>` : ""}
      ${skippedDuplicate > 0 ? `<p>${skippedDuplicate} ${CRAWL_SKIPPED_TEXT.duplicate}</p>` : ""}
      ${skippedNonContent > 0 ? `<p>${skippedNonContent} ${CRAWL_SKIPPED_TEXT.nonContent}</p>` : ""}
      <p>${CRAWL_SKIPPED_TEXT.note}</p>
      ${urls.length > 0 ? `<details><summary>${CRAWL_SKIPPED_TEXT.examples}</summary>
        <ul style="padding-left:18px;">${urls.slice(0, 5).map((url) => `<li style="word-break:break-all;">${esc(url)}</li>`).join("")}</ul>
        ${urls.length > 5 ? `<p>${CRAWL_SKIPPED_TEXT.more.replace("{n}", String(urls.length - 5))}</p>` : ""}
      </details>` : ""}
    </div>`;
  }

  const noticeText = crawlReliabilityNotices(reliability, evaluated, t);
  html += noticeText.map(text => `<p style="font-size:12px;color:#b45309;">${esc(text)}</p>`).join("");
  if (failed === 0) {
    if (reliability.timedOut !== true && Number(reliability.transientErrors ?? 0) === 0) html += `<p style="font-size:12px;color:#16a34a;margin:6px 0 16px;">✓ ${T.allOk}</p>`;
    return html;
  }

  html += `
    <div style="font-size:12px;font-weight:600;color:${C.textSec};margin:12px 0 6px;">${T.failuresTitle}</div>
    <table class="data-table">
      <thead><tr><th>${T.colUrl}</th><th>${T.colReason}</th><th>${T.colStatus}</th></tr></thead>
      <tbody>
        ${failures.map((failure) => {
          const reason = String(failure.reason ?? "unknown");
          const reasonLabel = reasonLabels[reason] ?? T.reason_unknown;
          const status = failure.statusCode === undefined ? "—" : String(failure.statusCode);
          return `<tr>
            <td style="font-family:monospace;font-size:11px;word-break:break-all;">${esc(String(failure.url ?? ""))}</td>
            <td>${esc(reasonLabel)}</td>
            <td>${esc(status)}</td>
          </tr>`;
        }).join("")}
      </tbody>
    </table>`;

  if (failures.length >= 25) {
    html += `<p style="font-size:11px;color:${C.textMuted};margin:4px 0 16px;">${T.first25Only}</p>`;
  }

  return html;
}

// ─── Section renderers ────────────────────────────────────────────────────────

function renderBreakdownRow(label: string, valueText: string, ratio: number): string {
  const width = Math.max(0, Math.min(100, ratio * 100));
  return `<div style="margin-bottom:8px;">
          <div style="display:flex;justify-content:space-between;gap:12px;font-size:12px;">
            <span style="color:${C.textMuted};">${label}</span>
            <span style="font-family:monospace;font-weight:600;">${valueText}</span>
          </div>
          <div style="height:6px;overflow:hidden;border-radius:6px;background:${C.codeBg};margin-top:4px;">
            <div style="height:100%;width:${width}%;background:${C.accent};"></div>
          </div>
        </div>`;
}

export function renderTechnicalBreakdownHtml(breakdown: TechnicalScoreBreakdown | undefined, t: TechnicalT = defaultTechnicalT): string {
  if (!breakdown) return "";
  return `<section aria-label="${esc(t("technical.breakdown_title"))}">
    <h4>${esc(t("technical.breakdown_title"))}</h4>
    <div style="overflow-x:auto"><table class="data-table"><thead><tr>
    ${["component", "weight", "points", "detail"].map(k => `<th scope="col">${esc(t(`technical.${k}`))}</th>`).join("")}
    </tr></thead><tbody>${breakdown.components.map(c => `<tr>
      <th scope="row">${esc(t(`technical.${c.key}`))}</th><td>${technicalPoints(c.weight)}</td>
      <td>${c.points === null ? esc(t("technical.not_evaluable")) : technicalPoints(c.points)}</td>
      <td>${esc(technicalDetail(c, t))}</td></tr>`).join("")}</tbody></table></div>
    <p style="font-size:12px;color:${C.textSec};margin:6px 0;">${esc(t("technical.evaluated_weight", { weight: breakdown.evaluatedWeight }))}</p>
    </section>`;
}

function renderDetailsSection(report: Record<string, unknown>, t: TechnicalT): string {
  const autoAddedPages = readAnalysisInputs(report.inputs)?.autoAddedPages ?? [];
  const DT = {
    heading: "Analyse-Details",
    technicalSeoHeading: "Technische SEO-Basis",
  } as const;
  const technicalSeo   = report.technicalSeo   as Record<string, unknown> | null;
  const schemaOrg      = report.schemaOrg      as Record<string, unknown> | null;
  const headings       = report.headingStructure as Record<string, unknown> | null;
  const content        = report.contentRelevance as Record<string, unknown> | null;
  const faq            = report.faqQuality      as Record<string, unknown> | null;
  const hreflang       = (report.hreflangVariants as Array<{ lang: string; url: string }> | undefined) ?? [];
  const crawledPages   = ((report.crawledPages as string[]) ?? []).filter((p) => p !== "uploaded-page");
  const crawledCount   = (report.crawledPages as string[])?.length ?? 0;

  let html = divider("Details");
  html += `<h2>${DT.heading}</h2>`;
  html += renderOwnRedirectInfoHtml(report);
  html += renderLanguageVariantInfoHtml(report);
  html += renderCrawlReliabilityHtml(
    report.crawlReliability as Record<string, unknown> | null | undefined,
    report.crawlSkipped as Record<string, unknown> | null | undefined,
    crawledPages.length,
    report.siteLanguage as Record<string, unknown> | null | undefined,
    t,
  );

  if (crawledPages.length > 0) {
    html += `
    <div style="font-size:13px;font-weight:600;color:${C.textSec};margin:4px 0 2px;">Gecrawlte Seiten (${crawledPages.length})</div>
    <ul style="margin:4px 0;padding-left:16px;font-size:12px;color:${C.textSec};">
      ${crawledPages.map((p) => `<li><a href="${esc(p)}" target="_blank" rel="noopener" style="color:${C.accent};">${esc(p)}</a>${autoAddedPages.includes(p) ? ` <span style="color:${C.textMuted};">${PAGE_SELECTION_TEXT.autoAdded}</span>` : ""}</li>`).join("")}
    </ul>`;
  }

  if (technicalSeo) {
    const breakdown = technicalSeo.breakdown as TechnicalScoreBreakdown | undefined;
    const metaTitlePct   = Math.round(((technicalSeo.metaTitles as Record<string, number>)?.present / Math.max(1, crawledCount)) * 100);
    const metaDescPct    = Math.round(((technicalSeo.metaDescriptions as Record<string, number>)?.present / Math.max(1, crawledCount)) * 100);
    const altPct         = (technicalSeo.imageAltCoverage as number) ?? 0;
    const httpsPct       = (technicalSeo.httpsEnforced as boolean) ? 100 : 0;
    const viewportPct    = (technicalSeo.mobileViewport as boolean) ? 100 : 0;

    const rtMs   = (technicalSeo.responseTime as number) ?? 0;
    const ttfbMs = (technicalSeo.ttfb as number) ?? 0;
    html += `
    <h3>${DT.technicalSeoHeading}</h3>
    <table class="data-table">
      <thead><tr><th>Metrik</th><th>Wert</th></tr></thead>
      <tbody>
        <tr><td><span title="${esc(technicalTooltip("title", breakdown, t))}">${esc(t("technical.title"))} <span style="color:#9ca3af;font-size:10px;cursor:help">ⓘ</span></span></td><td>${metaTitlePct}%</td></tr>
        <tr><td><span title="${esc(technicalTooltip("description", breakdown, t))}">${esc(t("technical.description"))} <span style="color:#9ca3af;font-size:10px;cursor:help">ⓘ</span></span></td><td>${metaDescPct}%</td></tr>
        <tr><td><span title="Bildbeschreibungen für Suchmaschinen und Screenreader. Sollte für alle inhaltlichen Bilder gesetzt sein.">Alt-Texte <span style="color:#9ca3af;font-size:10px;cursor:help">ⓘ</span></span></td><td>${altPct}%</td></tr>
        <tr><td><span title="Verschlüsselte Verbindung. Pflichtanforderung für SEO und Nutzervertrauen.">HTTPS <span style="color:#9ca3af;font-size:10px;cursor:help">ⓘ</span></span></td><td>${httpsPct === 100 ? "✓ Ja" : "✗ Nein"}</td></tr>
        <tr><td><span title="Mobile-Optimierung. Steuert die Darstellung auf Smartphones und Tablets.">Viewport <span style="color:#9ca3af;font-size:10px;cursor:help">ⓘ</span></span></td><td>${viewportPct === 100 ? "✓ Ja" : "✗ Nein"}</td></tr>
      </tbody>
    </table>
    <div class="detail-grid">
      <div class="detail-item"><div class="label">Score ${SCORE_INFO_LINK}</div><div class="val" style="color:${scoreColor((technicalSeo.score as number) ?? 0)}">${technicalSeo.score}/100</div></div>
      <div class="detail-item"><div class="label"><span title="Gesamtzeit vom Request bis zur vollständigen Serverantwort. Gut: unter 400 ms. Akzeptabel: 400–800 ms. Kritisch: über 800 ms.">Antwortzeit <span style="color:#9ca3af;font-size:10px;cursor:help">ⓘ</span></span></div><div class="val">${rtMs} ms${responseTimeBadge(rtMs)}</div></div>
      <div class="detail-item"><div class="label"><span title="Time to First Byte — Zeit bis das erste Datenbyte eintrifft. Gut: unter 200 ms. Akzeptabel: 200–500 ms. Kritisch: über 500 ms.">TTFB <span style="color:#9ca3af;font-size:10px;cursor:help">ⓘ</span></span></div><div class="val">${ttfbMs} ms${ttfbBadge(ttfbMs)}</div></div>
      <div class="detail-item"><div class="label">robots.txt</div><div class="val">${(technicalSeo.robotsTxt as boolean) ? "✓ Ja" : "✗ Nein"}</div></div>
      <div class="detail-item"><div class="label">Sitemap</div><div class="val">${(() => { const t = technicalSeo.sitemapType as string | undefined; if (t === "xml") return "XML ✓"; if (t === "xml_index") return "XML-Index ✓"; if (t === "html") return "HTML ✓"; return (technicalSeo.sitemapXml as boolean) ? "✓ Ja" : "✗ Nein"; })()}</div></div>
      <div class="detail-item"><div class="label">llms.txt</div><div class="val">${(technicalSeo.llmsTxt as boolean) ? "✓ Ja" : "✗ Nein"}</div></div>
      <div class="detail-item"><div class="label"><span title="Canonical Tags verhindern Duplicate-Content-Probleme, indem sie Suchmaschinen die bevorzugte URL einer Seite mitteilen.">Canonical Tags <span style="color:#9ca3af;font-size:10px;cursor:help">ⓘ</span></span></div><div class="val">${(technicalSeo.canonicalTags as Record<string, unknown>)?.count ?? 0}</div></div>
    </div>`;

    html += renderTechnicalBreakdownHtml(breakdown, t);
    html += renderTechnischeDateienHtml(technicalSeo);
  } else {
    html += renderUnavailableModuleSection(DT.technicalSeoHeading);
  }

  const uniqueLangs = [...new Set(hreflang.map((v) => v.lang))].sort();
  html += `<h3>Erkannte Sprachvarianten (${uniqueLangs.length})</h3>`;
  if (hreflang.length > 0) {
    html += `
    <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;">
      ${uniqueLangs.map((lang) => `<span style="background:${C.bg};border:1px solid ${C.border};border-radius:6px;padding:4px 10px;font-size:13px;">${langBadge(lang)}</span>`).join("")}
    </div>
    <p style="font-size:12px;color:${C.textMuted};margin-top:6px;">${hreflang.length} Sprachvarianten-URLs gespeichert für spätere Mehrsprachenanalyse</p>`;
  } else {
    html += `<p style="font-size:12px;color:${C.textMuted};margin-top:6px;">Keine Sprachvarianten dieser Website gefunden.</p>`;
  }

  if (schemaOrg) {
    const ST = {
      breakdownTitle: "Aufschlüsselung des Scores",
      breadth: "Typen-Breite",
      substance: "Substanz der Objekte",
      correctness: "Korrektheit",
      correctnessNote: "Aktiv fehlerhafte Angaben gefunden — Score gedämpft.",
      typesTitle: "Substanz je Typ",
      colType: "Typ",
      colWeight: "Gewicht",
      colCount: "Objekte",
      colSubstance: "Substanz",
    };
    const types = (schemaOrg.detectedTypes as string[] | undefined) ?? [];
    const missingTypes = Array.isArray(schemaOrg.missingHighValue)
      ? schemaOrg.missingHighValue.filter((type): type is string => typeof type === "string")
      : [];
    html += `
    <h3>Schema.org / Strukturierte Daten</h3>
    <div class="detail-grid">
      <div class="detail-item"><div class="label">Score ${SCORE_INFO_LINK}</div><div class="val" style="color:${scoreColor((schemaOrg.score as number) ?? 0)}">${schemaOrg.score}/100</div></div>
      <div class="detail-item"><div class="label">Typen erkannt</div><div class="val">${types.length}</div></div>
    </div>
    ${types.length > 0 ? `<p style="font-size:12px;color:${C.textSec};margin:6px 0;">Erkannte Typen: ${types.map(esc).join(", ")}</p>` : ""}
    ${missingTypes.length > 0 ? `<p style="font-size:12px;color:${C.textMuted};margin:4px 0;">Fehlende wichtige Typen: ${missingTypes.map((t) => `<span style="background:#fef2f2;color:#dc2626;border:1px solid #fca5a5;border-radius:6px;padding:2px 8px;font-size:12px;display:inline-block;margin:2px;">${esc(t)}</span>`).join("")}</p>` : ""}`;

    const breadth = schemaOrg.breadthScore;
    const substance = schemaOrg.substanceScore;
    const correctness = schemaOrg.correctnessFactor;
    if (typeof breadth === "number" && Number.isFinite(breadth)) {
      const complete = typeof substance === "number" && Number.isFinite(substance)
        && typeof correctness === "number" && Number.isFinite(correctness);
      html += `
      <h3>${ST.breakdownTitle}</h3>
      ${complete ? `<div style="margin:10px 0;">
        ${renderBreakdownRow(ST.breadth, `${breadth.toFixed(1)} / 40`, breadth / 40)}
        ${renderBreakdownRow(ST.substance, `${substance.toFixed(1)} / 60`, substance / 60)}
        ${renderBreakdownRow(ST.correctness, `×${correctness.toFixed(2)}`, correctness)}
      </div>` : `<div class="detail-grid">
        <div class="detail-item"><div class="label">${ST.breadth}</div><div class="val">${breadth.toFixed(1)} / 40</div></div>
        ${typeof substance === "number" && Number.isFinite(substance) ? `<div class="detail-item"><div class="label">${ST.substance}</div><div class="val">${substance.toFixed(1)} / 60</div></div>` : ""}
        ${typeof correctness === "number" && Number.isFinite(correctness) ? `<div class="detail-item"><div class="label">${ST.correctness}</div><div class="val">×${correctness.toFixed(2)}</div></div>` : ""}
      </div>`}
      ${typeof correctness === "number" && correctness < 1 ? `<p style="font-size:11px;color:${C.textMuted};margin:4px 0 12px;">${ST.correctnessNote}</p>` : ""}`;
    }

    const typeBreakdown = (schemaOrg.typeBreakdown as Array<{
      type: string;
      weight: number;
      objectCount: number;
      avgSubstance: number;
    }> | undefined) ?? [];
    if (typeBreakdown.length > 0) {
      html += `
      <h3>${ST.typesTitle}</h3>
      <table class="data-table">
        <thead><tr><th>${ST.colType}</th><th>${ST.colWeight}</th><th>${ST.colCount}</th><th>${ST.colSubstance}</th></tr></thead>
        <tbody>
          ${[...typeBreakdown]
            .sort((a, b) => b.weight - a.weight || b.avgSubstance - a.avgSubstance)
            .map((entry) => `<tr>
              <td style="font-family:monospace;">${esc(entry.type)}</td>
              <td>${entry.weight}</td>
              <td>${entry.objectCount}</td>
              <td>${Math.round(entry.avgSubstance * 100)}%</td>
            </tr>`)
            .join("")}
        </tbody>
      </table>`;
    }
  } else {
    html += renderUnavailableModuleSection("Schema.org / Strukturierte Daten");
  }

  if (headings) {
    const HT = {
      title: "Heading-Struktur",
      score: "Score",
      totalPages: "Analysierte Seiten",
      scoredPages: "Davon bewertet",
      legalNote: (n: number) => `${n} Rechtsseite(n) (Impressum, Datenschutz, AGB …) werden angezeigt, aber nicht bewertet.`,
      singleH1: "Seiten mit genau einer H1",
      noH1: "Seiten ohne H1",
      multipleH1: "Seiten mit mehreren H1",
      hierarchy: "Seiten mit Hierarchiefehler",
      problemLabel: "Seiten mit Auffälligkeiten",
      reasonNoH1: "keine H1",
      reasonMultipleH1: (n: number) => `${n} H1-Überschriften`,
      reasonHierarchy: "H3 vor erster H2",
      reasonH1NotFirst: "H1 ist nicht die erste Inhaltsüberschrift",
      reasonLevelSkip: "Überschriften-Ebene übersprungen",
      reasonDuplicateH1: "H1 identisch mit anderer Seite",
      breakdownLabel: "Aufschlüsselung des Scores",
      componentLabels: {
        h1: "H1 (genau eine pro Seite)",
        hierarchy: "Hierarchie (H1 zuerst, keine Sprünge)",
        structure: "Gliederung (H2-Abschnitte)",
        quality: "Qualität (beschreibende Überschriften)",
      },
      breakdownNote: "Kopf-, Menü- und Fußbereiche werden bei Hierarchie, Gliederung und Qualität nicht berücksichtigt.",
      more: (n: number) => `… und ${n} weitere`,
      allOk: "Keine Auffälligkeiten auf den bewerteten Seiten.",
    } as const;
    const summary = getHeadingSummary(headings);
    html += `
    <h3>${HT.title}</h3>
    <div class="detail-grid">
      <div class="detail-item"><div class="label">${HT.score} ${SCORE_INFO_LINK}</div><div class="val" style="color:${scoreColor((headings.score as number) ?? 0)}">${headings.score}/100</div></div>
      ${summary ? `
      <div class="detail-item"><div class="label">${HT.totalPages}</div><div class="val">${summary.totalPages}</div></div>
      <div class="detail-item"><div class="label">${HT.scoredPages}</div><div class="val">${summary.scoredPages}</div></div>
      <div class="detail-item"><div class="label">${HT.singleH1}</div><div class="val">${summary.pagesWithSingleH1}</div></div>
      <div class="detail-item"><div class="label">${HT.noH1}</div><div class="val">${summary.pagesWithoutH1}</div></div>
      <div class="detail-item"><div class="label">${HT.multipleH1}</div><div class="val">${summary.pagesWithMultipleH1}</div></div>
      <div class="detail-item"><div class="label">${HT.hierarchy}</div><div class="val">${summary.pagesWithHierarchyIssues}</div></div>
      ` : ""}
    </div>
    ${summary && summary.legalPages > 0 ? `<p style="font-size:12px;color:${C.textMuted};margin:6px 0;">${HT.legalNote(summary.legalPages)}</p>` : ""}
    ${summary?.breakdown ? `
      <h3>${HT.breakdownLabel}</h3>
      <div style="margin:10px 0;">
        ${summary.breakdown.map((row) => renderBreakdownRow(
          HT.componentLabels[row.key],
          `${row.points.toFixed(1)} / ${row.maxPoints.toFixed(1)}`,
          row.maxPoints > 0 ? row.points / row.maxPoints : 0,
        )).join("")}
      </div>
      <p style="font-size:11px;color:${C.textMuted};margin:4px 0 12px;">${HT.breakdownNote}</p>
    ` : ""}
    ${summary ? (
      summary.problemPages.length > 0
        ? `<p style="font-size:12px;font-weight:600;color:${C.textSec};margin:6px 0 2px;">${HT.problemLabel}</p>
          <ul style="font-size:12px;color:${C.textSec};margin:6px 0;padding-left:16px;">${summary.problemPages.slice(0, 10).map((page) => {
            const reasons = page.reasons.map((reason) => {
              if (reason === "no_h1") return HT.reasonNoH1;
              if (reason === "multi_h1") return HT.reasonMultipleH1(page.h1Count);
              if (reason === "h1_not_first") return HT.reasonH1NotFirst;
              if (reason === "level_skip") return HT.reasonLevelSkip;
              if (reason === "duplicate_h1") return HT.reasonDuplicateH1;
              return HT.reasonHierarchy;
            });
            return `<li><span style="word-break:break-all;">${esc(page.url)}</span>: ${reasons.join(", ")}</li>`;
          }).join("")}</ul>
          ${summary.problemPages.length > 10 ? `<p style="font-size:12px;color:${C.textMuted};margin:4px 0;">${HT.more(summary.problemPages.length - 10)}</p>` : ""}`
        : `<p style="font-size:12px;color:${C.textMuted};margin:6px 0;">${HT.allOk}</p>`
    ) : ""}`;
  } else {
    html += renderUnavailableModuleSection("Heading-Struktur");
  }

  if (content) {
    const dims = (content.dimensions as Array<{ name: string; score: number; findings: string[] }> | undefined) ?? [];
    html += `
    <h3>Inhaltliche Relevanz</h3>
    <div class="detail-grid">
      <div class="detail-item"><div class="label">Score ${SCORE_INFO_LINK}</div><div class="val" style="color:${scoreColor((content.score as number) ?? 0)}">${content.score}/100</div></div>
    </div>
    ${dims.map((dim) => `
    <div style="margin-top:10px;">
      <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:4px;">
        <span style="font-size:13px;font-weight:600;color:${C.text};">${esc(dim.name)}</span>
        <span style="font-family:monospace;font-size:13px;font-weight:700;color:${scoreColor(dim.score * 10)};">${dim.score}/10</span>
      </div>
      ${dim.findings.length > 0 ? `<ul style="font-size:12px;color:${C.textSec};margin:4px 0;padding-left:16px;">${dim.findings.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : ""}
    </div>`).join("")}`;
  } else {
    html += renderUnavailableModuleSection("Inhaltliche Relevanz");
  }

  if (faq) {
    const FT = {
      schema: "FAQ-Schema (FAQPage)",
      htmlFaq: "HTML-FAQ erkannt",
      entries: "FAQ-Einträge",
      qualityAssessment: "KI-Qualitätseinschätzung",
      schemaQuestions: "Fragen im FAQ-Schema",
      visiblePairs: "Sichtbare Frage-Antwort-Paare",
      breakdown: "Aufschlüsselung des Scores",
      compSchema: "FAQ-Schema",
      compVisible: "Sichtbare FAQ",
      compScope: "Umfang",
      compQuality: "Qualität (KI-Bewertung)",
      qualityUnavailable: "nicht bewertbar",
      qualityScore: "KI-Bewertung",
    } as const;
    const qualityAssessment = typeof faq.qualityAssessment === "string"
      ? faq.qualityAssessment.trim()
      : "";
    const breakdown = faq.breakdown as Record<string, { points: number; max: number }> | null | undefined;
    const undetectedHint = faqUndetectedHint(faq, t);
    const noSchemaHint = faqNoSchemaHint(faq, t);
    html += `
    <h3>FAQ-Qualität</h3>
    <div class="detail-grid">
      <div class="detail-item"><div class="label">Score ${SCORE_INFO_LINK}</div><div class="val" style="color:${scoreColor((faq.score as number) ?? 0)}">${faq.score}/100</div></div>
      <div class="detail-item"><div class="label">${FT.schema}</div><div class="val">${(faq.hasFaqSchema as boolean) ? "✓ Ja" : "✗ Nein"}</div></div>
      <div class="detail-item"><div class="label">${FT.htmlFaq}</div><div class="val">${(faq.hasHtmlFaq as boolean) ? "✓ Ja" : "✗ Nein"}</div></div>
      <div class="detail-item"><div class="label">${FT.entries}</div><div class="val">${(faq.faqItemsFound as number) ?? 0}</div></div>
      ${typeof faq.schemaQuestionCount === "number" ? `<div class="detail-item"><div class="label">${FT.schemaQuestions}</div><div class="val">${faq.schemaQuestionCount}</div></div>` : ""}
      ${typeof faq.visiblePairCount === "number" ? `<div class="detail-item"><div class="label">${FT.visiblePairs}</div><div class="val">${faq.visiblePairCount}</div></div>` : ""}
      ${typeof faq.qualityScore === "number" || faq.qualityScore === null
        ? `<div class="detail-item"><div class="label">${FT.qualityScore}</div><div class="val">${typeof faq.qualityScore === "number" ? `${faq.qualityScore}/100` : FT.qualityUnavailable}</div></div>`
        : ""}
    </div>
    ${undetectedHint ? `<div style="background:#fef3c7;border-left:4px solid #f59e0b;border-radius:6px;padding:10px 14px;margin:8px 0;font-size:12px;color:#92400e;">${esc(undetectedHint)}</div>` : ""}
    ${noSchemaHint ? `<p style="font-size:13px;color:${C.textSec};margin:10px 0;">${esc(noSchemaHint)}</p>` : ""}
    ${breakdown && typeof breakdown === "object" ? `
    <div style="border-top:1px solid ${C.border};padding-top:10px;margin:10px 0;">
      <div style="font-size:12px;color:${C.textMuted};margin-bottom:8px;">${FT.breakdown}</div>
      ${([
        ["schema", FT.compSchema],
        ["visible", FT.compVisible],
        ["scope", FT.compScope],
        ["quality", FT.compQuality],
      ] as const).map(([key, label]) => {
        const row = breakdown[key];
        if (!row || typeof row.points !== "number" || typeof row.max !== "number") return "";
        return renderBreakdownRow(
          label,
          `${row.points.toFixed(1)} / ${row.max.toFixed(1)}`,
          row.max > 0 ? row.points / row.max : 0,
        );
      }).join("")}
    </div>` : ""}
    ${qualityAssessment ? `<p style="font-size:12px;color:${C.textMuted};margin:6px 0;white-space:pre-line;"><strong>${FT.qualityAssessment}:</strong> ${esc(qualityAssessment)}</p>` : ""}`;
  } else {
    html += renderUnavailableModuleSection("FAQ-Qualität");
  }

  return html;
}

const LLM_EXPORT_TEXTS = {
  partALabel: "Kategorie-Fragen (Teil A · 70%)",
  partBLabel: "Marken-Fragen (Teil B · 30%)",
  partAExplainer: "Käufer kennt das Unternehmen noch nicht — prüft, ob Ihre Seiten die Informationen liefern, die eine KI braucht, um Sie bei Kategorie- und Problemfragen als Anbieter zu nennen.",
  partBExplainer: "Käufer kennt das Unternehmen bereits — prüft, wie konkret Ihre Seiten Fragen zu Ihrem Unternehmen beantworten.",
  faqName: "LLM-Auffindbarkeit",
  faqCheck: "Generierte Käuferfragen (ohne und mit Firmennamen); für jede Frage bewertet eine KI anhand der passenden Textabschnitte Ihrer Seiten, wie gut sie beantwortbar ist (1–5 Sterne; 1 Stern = 0, 5 Sterne = 100 Punkte)",
  faqWhy: "Zeigt, zu welchen Käuferfragen Ihre Website einer KI keine verwertbaren Informationen liefert",
} as const;

function renderLlmSection(report: Record<string, unknown>): string {
  const llm = report.llmDiscoverability as Record<string, unknown> | null;
  if (!llm) return `${divider("LLM-Auffindbarkeit")}<h2>LLM-Auffindbarkeit</h2><p style="font-size:12px;color:${C.textMuted};margin:6px 0 12px;">${MODULE_UNAVAILABLE_TEXT.note}</p>`;

  const partA     = llm.partA as LlmPart | undefined;
  const partB     = llm.partB as LlmPart | undefined;
  const qs        = (llm.questions || []) as LlmQ[];
  const avgRating = (llm.avgRating as number | undefined) ?? 0;
  const llmScore  = (llm.score as number | undefined) ?? 0;

  let html = divider("LLM-Auffindbarkeit");
  html += `<h2>LLM-Auffindbarkeit</h2>
  <div class="score-grid">
    ${partA ? `<div class="score-card"><div class="label">${LLM_EXPORT_TEXTS.partALabel} ${SCORE_INFO_LINK}</div><div class="val" style="color:${scoreColor(partA.score)}">${partA.score}</div><div class="meta">Ø ${partA.avgRating.toFixed(2)} / 5</div></div>` : ""}
    ${partB ? `<div class="score-card"><div class="label">${LLM_EXPORT_TEXTS.partBLabel} ${SCORE_INFO_LINK}</div><div class="val" style="color:${scoreColor(partB.score)}">${partB.score}</div><div class="meta">Ø ${partB.avgRating.toFixed(2)} / 5</div></div>` : ""}
    <div class="score-card"><div class="label">Gesamt (gewichtet) ${SCORE_INFO_LINK}</div><div class="val" style="color:${scoreColor(llmScore)}">${llmScore}</div><div class="meta">Ø ${avgRating.toFixed(2)} / 5</div></div>
  </div>`;

  const renderPartQuestions = (
    part: LlmPart,
    explainer: "partAExplainer" | "partBExplainer",
  ): string => `
  <h3>${esc(part.label)}</h3>
  <p style="font-size:12px;color:${C.textMuted};margin:6px 0 12px;">${LLM_EXPORT_TEXTS[explainer]}</p>
  <p style="font-size:11px;color:${C.textMuted};margin-bottom:8px;">Gewichtung: ${Math.round(part.weight * 100)}% · Ø ${part.avgRating.toFixed(2)} / 5 · Score ${part.score}/100</p>
  ${part.questions.map((q) => `
  <div class="question">
    <div class="q-head"><div class="q">${esc(q.question)}</div><div class="stars">${stars(q.rating)}</div></div>
    ${q.gap ? `<div class="gap">${esc(q.gap)}</div>` : ""}
    ${q.sourceUrl ? `<a class="src" href="${esc(q.sourceUrl)}" target="_blank" rel="noreferrer">${esc(q.sourceUrl)}</a>` : `<span class="src-missing">Keine passende Quellseite gefunden</span>`}
  </div>`).join("")}`;

  if (partA || partB) {
    if (partA) html += renderPartQuestions(partA, "partAExplainer");
    if (partB) html += renderPartQuestions(partB, "partBExplainer");
  } else if (qs.length > 0) {
    html += qs.map((q) => `
    <div class="question">
      <div class="q-head"><div class="q">${esc(q.question)}</div><div class="stars">${stars(q.rating)}</div></div>
      ${q.gap ? `<div class="gap">${esc(q.gap)}</div>` : ""}
      ${q.sourceUrl ? `<a class="src" href="${esc(q.sourceUrl)}" target="_blank" rel="noreferrer">${esc(q.sourceUrl)}</a>` : `<span class="src-missing">Keine passende Quellseite gefunden</span>`}
    </div>`).join("");
  }

  return html;
}

function renderCompetitorSection(report: Record<string, unknown>): string {
  const cc = report.competitorComparison as {
    competitors: CompetitorEntry[];
    mainComparisonScore?: number;
    excludedModules?: string[];
  } | null;
  if (!cc || cc.competitors.length === 0) return "";
  const excludedModules = cc.excludedModules ?? [];
  const limitedCompetitors = cc.competitors.filter(isLimitedCompetitor);

  const CI = {
    summary: (provided: number, analysed: number) =>
      `${provided} Wettbewerber angegeben, ${analysed} analysiert.`,
    duplicates: (n: number) => `${n} doppelte Domain(s) zusammengeführt.`,
    own: (n: number) =>
      `${n} Eintrag/Einträge entsprachen der analysierten Domain und wurden übersprungen.`,
    limit: (urls: string) =>
      `Wegen der Obergrenze von 5 Wettbewerbern nicht analysiert: ${urls}`,
  } as const;
  const CE = {
    blocked: "Bot-Schutz",
    blockedDesc: "Diese Website blockiert automatisierte Zugriffe (z. B. Cloudflare). Ein Vergleich ist nicht möglich.",
    parked: "Geparkte Domain",
    parkedDesc: "Unter dieser Domain ist nur eine Park- bzw. Verkaufsseite erreichbar – kein aktiver Wettbewerber.",
    unreachable: "Nicht erreichbar",
    unreachableDesc: "Diese Domain konnte nicht gecrawlt werden (Timeout, Zugriffsblockierung oder ungültige URL).",
    js: "Nicht auswertbar",
    jsDesc: "Diese Website lädt ihre Inhalte erst per JavaScript nach. Eine automatisierte Bewertung wäre nicht aussagekräftig.",
    valueNote: "Vergleichswert: gleiche Gewichtung wie der GAIO-Score, jedoch ohne LLM-Prüfung, die für Wettbewerber nicht durchgeführt wird. Ihr GAIO-Gesamtscore kann daher abweichen.",
    limitedBadge: "Eingeschränkt vergleichbar",
    limitedNote: "Nur {count} Seite(n) analysiert – die Werte beruhen auf einer kleinen Stichprobe und sind nur eingeschränkt vergleichbar.",
    limitedOverview: "Eingeschränkt vergleichbar (weniger als 3 analysierte Seiten): {names}",
  } as const;
  const limitedBadgeHtml = `<span style="font-size:10px;background:#fef3c7;color:#92400e;border:1px solid #f59e0b;border-radius:3px;padding:1px 5px;">${esc(CE.limitedBadge)}</span>`;
  const competitorErrorText = (competitor: CompetitorEntry) =>
    competitor.errorReason === "bot_protection"
      ? { badge: CE.blocked, description: CE.blockedDesc }
      : competitor.errorReason === "parked_domain"
        ? { badge: CE.parked, description: CE.parkedDesc }
        : competitor.errorReason === "js_rendered"
          ? { badge: CE.js, description: CE.jsDesc }
          : { badge: CE.unreachable, description: CE.unreachableDesc };
  const competitorInput = report.competitorInput as Record<string, unknown> | null | undefined;
  const provided = typeof competitorInput?.provided === "number" ? competitorInput.provided : null;
  const analysed = typeof competitorInput?.analysed === "number" ? competitorInput.analysed : 0;
  const duplicatesRemoved = typeof competitorInput?.duplicatesRemoved === "number"
    ? competitorInput.duplicatesRemoved
    : 0;
  const ownDomainRemoved = typeof competitorInput?.ownDomainRemoved === "number"
    ? competitorInput.ownDomainRemoved
    : 0;
  const droppedByLimit = Array.isArray(competitorInput?.droppedByLimit)
    ? competitorInput.droppedByLimit.filter((item): item is string => typeof item === "string")
    : [];
  const competitorInputNotes = provided !== null && provided > 0
    ? [
        CI.summary(provided, analysed),
        ...(duplicatesRemoved > 0 ? [CI.duplicates(duplicatesRemoved)] : []),
        ...(ownDomainRemoved > 0 ? [CI.own(ownDomainRemoved)] : []),
        ...(droppedByLimit.length > 0 ? [CI.limit(droppedByLimit.join(", "))] : []),
      ]
    : [];

  const hasMainComparisonScore = typeof cc.mainComparisonScore === "number";
  const myScore        = hasMainComparisonScore
    ? cc.mainComparisonScore as number
    : (report.overallScore as number) ?? 0;
  const myTechnical    = ((report.technicalSeo      as Record<string, unknown>)?.score as number) ?? null;
  const mySchema       = ((report.schemaOrg         as Record<string, unknown>)?.score as number) ?? null;
  const myContent      = ((report.contentRelevance  as Record<string, unknown>)?.score as number) ?? null;
  const myHeadings     = ((report.headingStructure  as Record<string, unknown>)?.score as number) ?? null;
  const myFaq          = ((report.faqQuality        as Record<string, unknown>)?.score as number) ?? null;
  const ownScoreCell = (score: number | null) =>
    `<strong style="color:${score === null ? C.textMuted : scoreColor(score)}">${score === null ? "—" : score}</strong>`;
  let hasExcludedMark = false;
  const competitorScoreCell = (score: number | null, key: string, error?: string) => {
    if (error || score === null) return "<td>—</td>";
    if (excludedModules.includes(key)) {
      hasExcludedMark = true;
      return `<td style="color:${C.textMuted}">${score}<sup>¹</sup></td>`;
    }
    return `<td style="color:${scoreColor(score)}">${score}</td>`;
  };
  const myDomain = report.url
    ? (() => { try { return new URL(report.url as string).hostname; } catch { return "Ihre Seite"; } })()
    : "Ihre Seite";

  let html = divider("Wettbewerb");
  html += `<h2>Wettbewerbsvergleich</h2>`;
  html += competitorInputNotes
    .map((note) => `<p style="font-size:12px;color:${C.textMuted};margin:3px 0;">${esc(note)}</p>`)
    .join("");

  type SortedRow = { compositeScore: number; html: string };
  const sortedRows: SortedRow[] = [
    {
      compositeScore: myScore,
      html: `<tr style="background:${C.bg};">
        <td><strong>${esc(myDomain)}</strong> <span style="font-size:10px;color:${C.textMuted}">(Ihre Seite)</span></td>
        <td><strong style="color:${scoreColor(myScore)}">${myScore}</strong></td>
        <td>${ownScoreCell(myTechnical)}</td>
        <td>${ownScoreCell(mySchema)}</td>
        <td>${ownScoreCell(myContent)}</td>
        <td>${ownScoreCell(myHeadings)}</td>
        <td>${ownScoreCell(myFaq)}</td>
      </tr>`,
    },
    ...cc.competitors.map((c) => ({
      compositeScore: c.compositeScore,
      html: `<tr>
        <td>${esc(c.name)}${c.error ? ` <span style="font-size:10px;background:#fef2f2;color:#ef4444;border:1px solid #fca5a5;border-radius:3px;padding:1px 5px;">${esc(competitorErrorText(c).badge)}</span>` : isLimitedCompetitor(c) ? ` ${limitedBadgeHtml}` : ""}</td>
        <td${c.error ? "" : ` style="color:${scoreColor(c.compositeScore)}"`}><strong>${c.error ? "—" : c.compositeScore}</strong></td>
        ${competitorScoreCell(c.technicalScore, "technical", c.error)}
        ${competitorScoreCell(c.schemaScore, "schema", c.error)}
        ${competitorScoreCell(c.contentScore, "content", c.error)}
        ${competitorScoreCell(c.headingScore, "headings", c.error)}
        ${competitorScoreCell(c.faqScore, "faq", c.error)}
      </tr>`,
    })),
  ].sort((a, b) => b.compositeScore - a.compositeScore);

  html += `
  <table class="comp-table">
    <thead><tr>
      <th>Domain</th><th>Vergleichswert</th><th>Techn.</th><th>Schema</th><th>Inhalt</th><th>Headings</th><th>FAQ</th>
    </tr></thead>
    <tbody>
      ${sortedRows.map((r) => r.html).join("")}
    </tbody>
  </table>
  ${hasMainComparisonScore ? `<p style="font-size:12px;color:${C.textMuted};margin:6px 0 0;">${esc(CE.valueNote)}</p>` : ""}${hasExcludedMark ? `<p style="font-size:12px;color:${C.textMuted};margin:6px 0 0;">${COMPETITOR_EXCLUDED_TEXT.footnote}</p>` : ""}
  ${limitedCompetitors.length > 0 ? `<p style="font-size:12px;color:${C.textMuted};margin:6px 0 0;">${esc(CE.limitedOverview.replace("{names}", limitedCompetitors.map((c) => c.name).join(", ")))}</p>` : ""}`;

  html += cc.competitors.map((c) => `
  <div class="comp-card">
    <div class="comp-header">
      <strong style="font-size:15px;">${esc(c.name)}${isLimitedCompetitor(c) ? ` ${limitedBadgeHtml}` : ""}</strong>
      <a href="${esc(c.url)}" target="_blank" rel="noreferrer" style="font-size:12px;color:${C.accent};word-break:break-all;">${esc(c.url)}</a>
    </div>
    ${isLimitedCompetitor(c) ? `<p style="font-size:12px;color:${C.textMuted};margin:6px 0;">${esc(CE.limitedNote.replace("{count}", String(c.crawledPagesCount)))}</p>` : ""}
    ${c.redirectedTo ? `<p style="font-size:12px;color:${C.textMuted};margin:6px 0;">${esc(REDIRECT_INFO_TEXT.competitor(formatRedirectUrl(c.redirectedTo)))}</p>` : ""}${c.error
      ? `<p style="font-size:12px;color:${C.textMuted};margin-top:6px;">${esc(competitorErrorText(c).description)}</p>`
      : `
    ${c.findings ? `
    <div class="findings">
      <div class="finding-item"><span class="finding-label">Stärke des Wettbewerbers:</span> ${esc(c.findings.betterThanYou)}</div>
      <div class="finding-item"><span class="finding-label">Ihr Vorteil:</span> ${esc(c.findings.yourAdvantage)}</div>
      <div class="finding-item"><span class="finding-label">Empfehlung:</span> ${esc(c.findings.recommendation)}</div>
    </div>` : ""}
    ${c.crawledPages && c.crawledPages.length > 0 ? `
    <div style="margin-top:10px;">
      <p style="font-size:11px;font-weight:600;color:${C.textMuted};margin-bottom:4px;text-transform:uppercase;letter-spacing:0.05em;">Analysierte Seiten</p>
      <ul style="padding-left:16px;margin:0;font-size:12px;">
        ${c.crawledPages.map((p) => `<li><a href="${esc(p.url)}" target="_blank" style="color:${C.accent};">${esc(p.title || p.url)}</a></li>`).join("")}
      </ul>
    </div>` : ""}`}
  </div>`).join("");

  return html;
}

function renderRecommendationsSection(report: Record<string, unknown>): string {
  const recs = (report.recommendations || []) as Array<{
    tier: string; finding: string; whyItMatters: string; fixInstruction: string;
  }>;
  if (recs.length === 0) return "";

  const bySeverity = [
    { key: "critical",      label: "Kritisch" },
    { key: "high_leverage", label: "Hoher Hebel" },
    { key: "secondary",     label: "Nachgeordnet" },
  ];

  let html = divider("Empfehlungen");
  html += `<h2>Empfehlungen</h2>`;

  for (const { key, label } of bySeverity) {
    const group = recs.filter((r) => r.tier === key);
    if (group.length === 0) continue;
    html += `<h3 style="color:${tierColor(key)}">${esc(label)} (${group.length})</h3>`;
    html += group.map((r) => `
  <div class="rec" style="border-color:${tierColor(r.tier)}">
    <div class="tier" style="color:${tierColor(r.tier)}">${tierLabel(r.tier)}</div>
    <div class="finding">${esc(r.finding)}</div>
    <div class="why">${esc(r.whyItMatters)}</div>
    <div class="fix">${esc(r.fixInstruction)}</div>
  </div>`).join("");
  }

  return html;
}

// ─── FAQ / So funktioniert's ─────────────────────────────────────────────────
// Static content — written directly, not fetched dynamically.

/** Inner HTML for the HTML one-pager (uses shared stylesheet classes). */
function renderFaqSection(): string {
  return `
${divider("FAQ / So funktioniert's")}
<h2>FAQ / So funktioniert's</h2>

<h3>Was analysiert dieses Tool?</h3>
<p style="font-size:13px;color:#4a4d57;margin-bottom:16px;line-height:1.7;">
  Der GAIO Analyzer untersucht B2B-Websites auf ihre Auffindbarkeit durch KI-Sprachmodelle (LLMs wie
  ChatGPT, Gemini, Claude) sowie auf klassische SEO-Grundlagen. Das Ergebnis ist ein praxisorientierter
  Bericht mit priorisierten Handlungsempfehlungen.
</p>

<h3>Die Analyse-Module im Überblick</h3>
<table class="data-table">
  <thead><tr><th>Modul</th><th>Was wird geprüft</th><th>Warum es wichtig ist</th></tr></thead>
  <tbody>
    <tr id="faq-modul-techn-seo"><td>Technische SEO-Basis</td><td>HTTP-Antwortzeit, HTTPS, robots.txt, llms.txt, Sitemap (.xml oder /sitemap<sup>*</sup>), Canonical-Tags, hreflang, Meta-Titel und -Beschreibungen, Alt-Texte, Mobile-Viewport</td><td>Grundvoraussetzung für Indexierung durch Suchmaschinen und LLM-Crawler</td></tr>
    <tr id="faq-modul-schema"><td>Strukturierte Daten (Schema.org)</td><td>JSON-LD, Microdata, RDFa — erkannte Typen: Organization, Product, FAQPage, BreadcrumbList u.a.; Vollständigkeit der Pflichtfelder</td><td>Maschinenlesbare Fakten erhöhen die Wahrscheinlichkeit, dass LLMs korrekte und vollständige Antworten generieren</td></tr>
    <tr id="faq-modul-headings"><td>Heading-Struktur</td><td>H1 pro Seite, Hierarchie ohne übersprungene Ebenen, Gliederung in H2-Abschnitte, beschreibende Überschriften</td><td>Strukturierte Inhalte werden von LLMs bevorzugt als Quellen verarbeitet</td></tr>
    <tr id="faq-modul-inhalt"><td>Inhaltliche Relevanz (KI-gestützt)</td><td>Anwendungsszenarien, technische Tiefe, Beantwortung von Käufer-Fragetypen, identifizierte Inhaltslücken</td><td>LLMs zitieren Seiten häufiger, wenn diese echte Nutzerfragen vollständig beantworten</td></tr>
    <tr id="faq-modul-faq"><td>FAQ-Qualität</td><td>Erkannte FAQ-Strukturen, Anzahl der Einträge, Qualität der Frageformulierungen und Antworttiefe</td><td>FAQPage-Schema ist einer der stärksten Einzelhebel für LLM-Sichtbarkeit</td></tr>
    <tr id="faq-modul-llm"><td>${LLM_EXPORT_TEXTS.faqName}</td><td>${LLM_EXPORT_TEXTS.faqCheck}</td><td>${LLM_EXPORT_TEXTS.faqWhy}</td></tr>
  </tbody>
</table>
<div style="background:#f8f9fa;border-left:3px solid #dde0e8;border-radius:6px;padding:14px 16px;margin-top:8px;">
<p style="font-size:12px;font-weight:600;color:#787b86;margin:0 0 8px;"><sup>*</sup> sitemap.xml vs. /sitemap — was wird geprüft und warum beides relevant ist</p>
<p style="font-size:12px;color:#4a4d57;margin:0 0 10px;line-height:1.6;">Der GAIO Analyzer sucht zuerst nach einer maschinenlesbaren sitemap.xml (inkl. sitemap_index.xml sowie in robots.txt deklarierten Sitemap-Pfaden). Falls keine XML-Sitemap gefunden wird, sucht er nach einer HTML-Sitemap unter gängigen Pfaden wie /sitemap, /sitemap.html oder /seitenübersicht.</p>
<table style="width:100%;border-collapse:collapse;font-size:12px;border:1px solid #dde0e8;margin:0 0 10px;">
<thead><tr>
<th style="padding:5px 8px;text-align:left;border-bottom:1px solid #dde0e8;background:#f4f5f7;color:#787b86;font-weight:600;white-space:nowrap;">Kriterium</th>
<th style="padding:5px 8px;text-align:left;border-bottom:1px solid #dde0e8;background:#f4f5f7;color:#787b86;font-weight:600;">sitemap.xml</th>
<th style="padding:5px 8px;text-align:left;border-bottom:1px solid #dde0e8;background:#f4f5f7;color:#787b86;font-weight:600;">/sitemap (HTML)</th>
</tr></thead>
<tbody>
<tr><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;font-weight:500;vertical-align:top;white-space:nowrap;">Zweck</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">Maschinenlesbare Übergabe an Crawler; enthält lastmod, priority, changefreq</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">HTML-Seite mit internen Links zu allen wichtigen Seiten; für Menschen und Crawler lesbar</td></tr>
<tr style="background:#f4f5f7;"><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;font-weight:500;vertical-align:top;white-space:nowrap;">Google / Search Console</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">✅ Direkt einreichbar; Indexierungsstatus in Search Console sichtbar</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">❌ Nicht einreichbar; kann aber selbst indexiert werden</td></tr>
<tr><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;font-weight:500;vertical-align:top;white-space:nowrap;">Interne Verlinkung</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">❌ Wird nicht als Linkquelle gewertet</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">✅ Interne Links zählen als Linkgraph und stärken PageRank-Verteilung</td></tr>
<tr style="background:#f4f5f7;"><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;font-weight:500;vertical-align:top;white-space:nowrap;">LLM-Training-Crawler</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">⚠️ Wird von manchen Crawlern (z.B. Common Crawl) gelesen, aber nicht als Content aufgenommen</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">✅ HTML-Links werden direkt als Crawl-Einstiegspunkte verwertet — für Link-Following-Crawler direkter verwertbar</td></tr>
<tr><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;font-weight:500;vertical-align:top;white-space:nowrap;">LLM-Live-Retrieval (RAG)</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">✅ Bessere XML-Indexierung = mehr Seiten im Suchindex = mehr Zitierchancen</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">✅ Kann selbst gecrawlt und als Linking-Hub genutzt werden</td></tr>
<tr style="background:#f4f5f7;"><td style="padding:5px 8px;font-weight:500;vertical-align:top;white-space:nowrap;">Skalierung</td><td style="padding:5px 8px;color:#4a4d57;vertical-align:top;">✅ Bis 50.000 URLs; erweiterbar via Sitemap-Index; Spezialformate für Bilder, Videos, News</td><td style="padding:5px 8px;color:#4a4d57;vertical-align:top;">⚠️ Bei großen Sites schwer wartbar; kein Ersatz für sitemap.xml</td></tr>
</tbody>
</table>
<p style="font-size:12px;color:#787b86;font-style:italic;margin:0;line-height:1.6;">Empfehlung: sitemap.xml und HTML-Sitemap schließen sich nicht aus — sie erfüllen unterschiedliche Funktionen. sitemap.xml ist für die Google-Indexierung unverzichtbar. Eine gepflegte HTML-Sitemap (/sitemap) hat zusätzlichen Wert als internes Verlinkungshub und als Crawl-Einstiegspunkt für LLM-Trainingscrawler — aber nur als Ergänzung, nicht als Ersatz.</p>
</div>

<h3 id="faq-score-gewichtung">Score-Gewichtung (Gesamt-GAIO-Score)</h3>
<table class="data-table">
  <thead><tr><th>Modul</th><th>Gewichtung</th><th>Begründung</th></tr></thead>
  <tbody>
    <tr><td>Strukturierte Daten</td><td><strong>20%</strong></td><td>Direkt maschinenlesbar, höchste LLM-Verwertung</td></tr>
    <tr><td>Inhaltliche Relevanz</td><td><strong>20%</strong></td><td>Substanz ist Grundlage jeder LLM-Zitation</td></tr>
    <tr><td>LLM-Sichtbarkeit</td><td><strong>20%</strong></td><td>Direktes Maß der KI-Auffindbarkeit</td></tr>
    <tr><td>Technische SEO-Basis</td><td><strong>15%</strong></td><td>Enabler für alle anderen Module</td></tr>
    <tr><td>FAQ-Qualität</td><td><strong>15%</strong></td><td>Hoher Impact bei geringem Aufwand</td></tr>
    <tr><td>Heading-Struktur</td><td><strong>10%</strong></td><td>Wichtig, aber nicht allein entscheidend</td></tr>
  </tbody>
</table>

<h3>Score-Interpretation</h3>
<table class="data-table" id="faq-score-interpretation">
  <thead><tr><th>Score</th><th>Bewertung</th><th>Bedeutung</th></tr></thead>
  <tbody>
    <tr><td><strong style="color:#dc2626">0–40</strong></td><td>Kritisch</td><td>Grundlegende Defizite — LLMs können diese Website kaum als verlässliche Quelle nutzen</td></tr>
    <tr><td><strong style="color:#d97706">41–60</strong></td><td>Ausbaufähig</td><td>Technische Basis teilweise vorhanden, aber inhaltliche Lücken limitieren die LLM-Sichtbarkeit erheblich</td></tr>
    <tr><td><strong style="color:#ca8a04">61–75</strong></td><td>Solide</td><td>Gute Ausgangsbasis — gezielte Maßnahmen können die Sichtbarkeit spürbar steigern</td></tr>
    <tr><td><strong style="color:#65a30d">76–90</strong></td><td>Stark</td><td>Überdurchschnittlich gut aufgestellt — Feinoptimierung empfohlen</td></tr>
    <tr><td><strong style="color:#16a34a">91–100</strong></td><td>Exzellent</td><td>Best-in-class LLM-Readiness</td></tr>
  </tbody>
</table>

<h3>Empfehlungs-Priorisierung</h3>
<div class="rec" style="border-color:#ef4444;margin-bottom:8px;">
  <div class="tier" style="color:#ef4444">KRITISCH</div>
  <div class="finding">Fundamentale Fehler, die sofort behoben werden müssen.</div>
  <div class="why">Beispiele: kein HTTPS, keine strukturierten Daten, H1 auf der Mehrheit der Seiten fehlend.</div>
</div>
<div class="rec" style="border-color:#f59e0b;margin-bottom:8px;">
  <div class="tier" style="color:#f59e0b">HOHER HEBEL</div>
  <div class="finding">Maßnahmen mit dem größten Wirkungspotenzial.</div>
  <div class="why">Beispiele: fehlende FAQPage-Schema, dünne Produktbeschreibungen ohne Anwendungsszenarien, fehlende Organization-Schema.</div>
</div>
<div class="rec" style="border-color:#eab308;margin-bottom:16px;">
  <div class="tier" style="color:#eab308">NACHGEORDNET</div>
  <div class="finding">Optimierungen für nach der Erstbereinigung.</div>
  <div class="why">Beispiele: Meta-Description-Länge, Alt-Text-Lücken, Heading-Hierarchiefehler.</div>
</div>

<h3>Hinweise zur Genauigkeit</h3>
<p style="font-size:13px;color:#4a4d57;line-height:1.7;">
  Scores basieren auf einer automatisierten Analyse und stellen Annäherungswerte dar.
  Wettbewerber-Scores beruhen auf einer Stichprobe von maximal 5 Seiten pro Wettbewerber (Startseite + bis zu 4 Unterseiten).
  Die LLM-Sichtbarkeits-Simulation verwendet Claude (Anthropic) und spiegelt keine garantierten
  Rankingfaktoren wider. Alle Empfehlungen sollten mit einem Experten validiert werden.
</p>`;
}

// ─── Analyseparameter ─────────────────────────────────────────────────────────
const PAGE_SELECTION_TEXT = {
  heading: "Seitenauswahl",
  manual: "manuell",
  auto: "automatisch",
  mixed: (selected: number, added: number) => `gemischt: ${selected} ausgewählt, ${added} automatisch ergänzt`,
  autoAdded: "(automatisch ergänzt)",
} as const;

function selectionDescription(params: InputParams): string | null {
  if (params.pageSelection === "mixed") return PAGE_SELECTION_TEXT.mixed(params.requestedPages?.length ?? 0, params.autoAddedPages?.length ?? 0);
  if (params.pageSelection === "manual" || params.pageSelection === "auto") return PAGE_SELECTION_TEXT[params.pageSelection];
  return null;
}

/** Inner HTML for the Analyseparameter section in the HTML one-pager. */
function renderAnalyseparameterSection(params: InputParams): string {
  const labelStyle = "font-weight:600;color:#787b86;font-size:12px;text-transform:uppercase;letter-spacing:0.05em;width:180px;vertical-align:top;padding:9px 16px 9px 0;border-bottom:1px solid #dde0e8;white-space:nowrap;";
  const valueStyle = "color:#1a1d23;font-size:14px;vertical-align:top;padding:9px 0;border-bottom:1px solid #dde0e8;";

  type Row = [string, string];
  const rows: Row[] = [];

  rows.push(["Analysierte Domain", `<a href="${esc(params.domainUrl)}" style="color:#3b82f6;text-decoration:none;" target="_blank">${esc(params.domainUrl)}</a>`]);
  if (params.companyName?.trim()) rows.push(["Unternehmensname", esc(params.companyName)]);
  if (params.targetAudience?.trim()) rows.push(["Zielgruppen / Käuferpersonas", esc(params.targetAudience).replace(/\n/g, "<br>")]);
  if (params.differentiators?.trim()) rows.push(["Differenzierungsmerkmale", esc(params.differentiators).replace(/\n/g, "<br>")]);
  if (params.brandKeywords?.trim()) rows.push(["Brand-Keywords", esc(params.brandKeywords).replace(/,/g, ", ")]);

  const competitorList = (params.competitors ?? []).map((c) => c.trim()).filter(Boolean);
  if (competitorList.length > 0) {
    const links = competitorList.map((c) => `<a href="${esc(c)}" style="color:#3b82f6;text-decoration:none;display:block;" target="_blank">${esc(c)}</a>`).join("");
    rows.push(["Wettbewerber-Domains", links]);
  }

  rows.push(["Analysedatum", esc(params.analysisDate)]);
  rows.push(["Gecrawlte Seiten", String(params.crawledPagesCount)]);
  const selection = selectionDescription(params);
  if (selection !== null) rows.push([PAGE_SELECTION_TEXT.heading, esc(selection)]);

  const tableRows = rows.map(([label, value], i) => {
    const isLast = i === rows.length - 1;
    const ls = isLast ? labelStyle.replace("border-bottom:1px solid #dde0e8;", "") : labelStyle;
    const vs = isLast ? valueStyle.replace("border-bottom:1px solid #dde0e8;", "") : valueStyle;
    return `  <tr><td style="${ls}">${label}</td><td style="${vs}">${value}</td></tr>`;
  }).join("\n");

  return `
${divider("Analyseparameter")}
<h2>Analyseparameter dieser Auswertung</h2>
<div style="background:#ffffff;border:1px solid #dde0e8;border-radius:8px;padding:20px 24px;max-width:720px;">
  <table style="width:100%;border-collapse:collapse;">
    <tbody>
${tableRows}
    </tbody>
  </table>
</div>`;
}

/**
 * Full self-contained HTML document for Analyseparameter PDF capture via iframe.
 */
export function buildAnalyseparameterDocumentHtml(params: InputParams): string {
  type Row = [string, string];
  const rows: Row[] = [];

  rows.push(["Analysierte Domain", params.domainUrl]);
  if (params.companyName?.trim()) rows.push(["Unternehmensname", params.companyName]);
  if (params.targetAudience?.trim()) rows.push(["Zielgruppen / Käuferpersonas", params.targetAudience]);
  if (params.differentiators?.trim()) rows.push(["Differenzierungsmerkmale", params.differentiators]);
  if (params.brandKeywords?.trim()) rows.push(["Brand-Keywords", params.brandKeywords]);

  const competitorList = (params.competitors ?? []).map((c) => c.trim()).filter(Boolean);
  if (competitorList.length > 0) rows.push(["Wettbewerber-Domains", competitorList.join("\n")]);

  rows.push(["Analysedatum", params.analysisDate]);
  rows.push(["Gecrawlte Seiten", String(params.crawledPagesCount)]);
  const selection = selectionDescription(params);
  if (selection !== null) rows.push([PAGE_SELECTION_TEXT.heading, selection]);

  const tableRows = rows.map(([label, value]) => {
    const htmlValue = value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>");
    return `      <tr>
        <td class="lbl">${label.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</td>
        <td class="val">${htmlValue}</td>
      </tr>`;
  }).join("\n");

  return `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    background: #ffffff;
    color: #1a1d23;
    font-size: 14px;
    line-height: 1.6;
    padding: 32px;
    width: 1200px;
  }
  h1 { font-size: 20px; font-weight: 700; margin-bottom: 24px; padding-bottom: 10px; border-bottom: 2px solid #dde0e8; }
  .card { border: 1px solid #dde0e8; border-radius: 8px; padding: 24px; max-width: 700px; }
  table { width: 100%; border-collapse: collapse; }
  .lbl {
    font-weight: 600; color: #787b86; font-size: 12px; text-transform: uppercase;
    letter-spacing: 0.05em; width: 200px; vertical-align: top;
    padding: 9px 16px 9px 0; border-bottom: 1px solid #dde0e8; white-space: nowrap;
  }
  .val {
    color: #1a1d23; font-size: 14px; vertical-align: top;
    padding: 9px 0; border-bottom: 1px solid #dde0e8;
  }
  tr:last-child .lbl, tr:last-child .val { border-bottom: none; }
  .note { margin-top: 28px; padding-top: 16px; border-top: 1px solid #dde0e8; font-size: 11px; color: #787b86; text-align: left; }
</style>
</head>
<body>
  <h1>Analyseparameter dieser Auswertung</h1>
  <div class="card">
    <table>
      <tbody>
${tableRows}
      </tbody>
    </table>
  </div>
  <div class="note">IndustryStock.com/GAIO-Analyzer · Exportiert am ${new Date().toLocaleDateString("de-DE")}</div>
</body>
</html>`;
}

/**
 * Full self-contained HTML document for FAQ PDF capture via iframe.
 * Uses a stylesheet inside <head> so tables and headings render reliably.
 */
export function buildFaqDocumentHtml(): string {
  return `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    background: #ffffff;
    color: #1a1d23;
    font-size: 14px;
    line-height: 1.6;
    padding: 32px;
    width: 1200px;
  }
  h1 { font-size: 20px; font-weight: 700; margin-bottom: 24px; padding-bottom: 10px; border-bottom: 2px solid #dde0e8; }
  h2 { font-size: 15px; font-weight: 700; margin: 28px 0 12px; border-bottom: 2px solid #dde0e8; padding-bottom: 6px; }
  p  { margin-bottom: 14px; color: #4a4d57; line-height: 1.7; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 13px; border: 1px solid #dde0e8; }
  th { background: #f4f5f7; padding: 8px 12px; text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: #787b86; font-weight: 700; border-bottom: 1px solid #dde0e8; }
  td { padding: 8px 12px; border-bottom: 1px solid #dde0e8; vertical-align: top; color: #1a1d23; }
  tr:last-child td { border-bottom: none; }
  tr:nth-child(even) td { background: #f9fafb; }
  .block { border-left: 4px solid #dde0e8; padding: 10px 14px; margin-bottom: 10px; background: #f4f5f7; border-radius: 0 6px 6px 0; }
  .block.red    { border-color: #ef4444; }
  .block.orange { border-color: #f59e0b; }
  .block.yellow { border-color: #eab308; }
  .block .tier  { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; margin-bottom: 4px; }
  .block .title { font-size: 14px; font-weight: 600; color: #1a1d23; margin-bottom: 4px; }
  .block .desc  { font-size: 12px; color: #4a4d57; }
  .red    .tier { color: #ef4444; }
  .orange .tier { color: #f59e0b; }
  .yellow .tier { color: #eab308; }
  .note { margin-top: 28px; padding-top: 16px; border-top: 1px solid #dde0e8; font-size: 11px; color: #787b86; text-align: left; }
</style>
</head>
<body>
  <h1>FAQ / So funktioniert's</h1>

  <h2>Was analysiert dieses Tool?</h2>
  <p>Der GAIO Analyzer untersucht B2B-Websites auf ihre Auffindbarkeit durch KI-Sprachmodelle (LLMs wie ChatGPT, Gemini, Claude) sowie auf klassische SEO-Grundlagen. Das Ergebnis ist ein praxisorientierter Bericht mit priorisierten Handlungsempfehlungen.</p>

  <h2>Die Analyse-Module im Überblick</h2>
  <table>
    <thead><tr><th>Modul</th><th>Was wird geprüft</th><th>Warum es wichtig ist</th></tr></thead>
    <tbody>
      <tr><td>Technische SEO-Basis</td><td>HTTP-Antwortzeit, HTTPS, robots.txt, llms.txt, Sitemap (.xml oder /sitemap<sup>*</sup>), Canonical-Tags, hreflang, Meta-Titel und -Beschreibungen, Alt-Texte, Mobile-Viewport</td><td>Grundvoraussetzung für Indexierung durch Suchmaschinen und LLM-Crawler</td></tr>
      <tr><td>Strukturierte Daten (Schema.org)</td><td>JSON-LD, Microdata, RDFa — erkannte Typen: Organization, Product, FAQPage, BreadcrumbList u.a.; Vollständigkeit der Pflichtfelder</td><td>Maschinenlesbare Fakten erhöhen die Wahrscheinlichkeit, dass LLMs korrekte und vollständige Antworten generieren</td></tr>
      <tr><td>Heading-Struktur</td><td>H1 pro Seite, Hierarchie ohne übersprungene Ebenen, Gliederung in H2-Abschnitte, beschreibende Überschriften</td><td>Strukturierte Inhalte werden von LLMs bevorzugt als Quellen verarbeitet</td></tr>
      <tr><td>Inhaltliche Relevanz (KI-gestützt)</td><td>Anwendungsszenarien, technische Tiefe, Beantwortung von Käufer-Fragetypen, identifizierte Inhaltslücken</td><td>LLMs zitieren Seiten häufiger, wenn diese echte Nutzerfragen vollständig beantworten</td></tr>
      <tr><td>FAQ-Qualität</td><td>Erkannte FAQ-Strukturen, Anzahl der Einträge, Qualität der Frageformulierungen und Antworttiefe</td><td>FAQPage-Schema ist einer der stärksten Einzelhebel für LLM-Sichtbarkeit</td></tr>
      <tr><td>${LLM_EXPORT_TEXTS.faqName}</td><td>${LLM_EXPORT_TEXTS.faqCheck}</td><td>${LLM_EXPORT_TEXTS.faqWhy}</td></tr>
    </tbody>
  </table>
  <div style="background:#f8f9fa;border-left:3px solid #dde0e8;border-radius:6px;padding:14px 16px;margin-top:8px;">
  <p style="font-size:12px;font-weight:600;color:#787b86;margin:0 0 8px;"><sup>*</sup> sitemap.xml vs. /sitemap — was wird geprüft und warum beides relevant ist</p>
  <p style="font-size:12px;color:#4a4d57;margin:0 0 10px;line-height:1.6;">Der GAIO Analyzer sucht zuerst nach einer maschinenlesbaren sitemap.xml (inkl. sitemap_index.xml sowie in robots.txt deklarierten Sitemap-Pfaden). Falls keine XML-Sitemap gefunden wird, sucht er nach einer HTML-Sitemap unter gängigen Pfaden wie /sitemap, /sitemap.html oder /seitenübersicht.</p>
  <table style="width:100%;border-collapse:collapse;font-size:12px;border:1px solid #dde0e8;margin:0 0 10px;">
  <thead><tr><th style="padding:5px 8px;text-align:left;border-bottom:1px solid #dde0e8;background:#f4f5f7;color:#787b86;font-weight:600;white-space:nowrap;">Kriterium</th><th style="padding:5px 8px;text-align:left;border-bottom:1px solid #dde0e8;background:#f4f5f7;color:#787b86;font-weight:600;">sitemap.xml</th><th style="padding:5px 8px;text-align:left;border-bottom:1px solid #dde0e8;background:#f4f5f7;color:#787b86;font-weight:600;">/sitemap (HTML)</th></tr></thead>
  <tbody>
  <tr><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;font-weight:500;vertical-align:top;white-space:nowrap;">Zweck</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">Maschinenlesbare Übergabe an Crawler; enthält lastmod, priority, changefreq</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">HTML-Seite mit internen Links; für Menschen und Crawler lesbar</td></tr>
  <tr style="background:#f4f5f7;"><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;font-weight:500;vertical-align:top;white-space:nowrap;">Google / Search Console</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">✅ Direkt einreichbar; Indexierungsstatus sichtbar</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">❌ Nicht einreichbar; kann aber selbst indexiert werden</td></tr>
  <tr><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;font-weight:500;vertical-align:top;white-space:nowrap;">Interne Verlinkung</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">❌ Wird nicht als Linkquelle gewertet</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">✅ Interne Links stärken PageRank-Verteilung</td></tr>
  <tr style="background:#f4f5f7;"><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;font-weight:500;vertical-align:top;white-space:nowrap;">LLM-Training-Crawler</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">⚠️ Wird von manchen Crawlern gelesen, aber nicht als Content aufgenommen</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">✅ HTML-Links als Crawl-Einstiegspunkte — direkter verwertbar</td></tr>
  <tr><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;font-weight:500;vertical-align:top;white-space:nowrap;">LLM-Live-Retrieval (RAG)</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">✅ Mehr Seiten im Index = mehr Zitierchancen</td><td style="padding:5px 8px;border-bottom:1px solid #dde0e8;color:#4a4d57;vertical-align:top;">✅ Kann selbst gecrawlt und als Linking-Hub genutzt werden</td></tr>
  <tr style="background:#f4f5f7;"><td style="padding:5px 8px;font-weight:500;vertical-align:top;white-space:nowrap;">Skalierung</td><td style="padding:5px 8px;color:#4a4d57;vertical-align:top;">✅ Bis 50.000 URLs; Sitemap-Index; Spezialformate</td><td style="padding:5px 8px;color:#4a4d57;vertical-align:top;">⚠️ Bei großen Sites schwer wartbar; kein Ersatz für sitemap.xml</td></tr>
  </tbody>
  </table>
  <p style="font-size:12px;color:#787b86;font-style:italic;margin:0;line-height:1.6;">Empfehlung: sitemap.xml und HTML-Sitemap schließen sich nicht aus — sie erfüllen unterschiedliche Funktionen. sitemap.xml ist für die Google-Indexierung unverzichtbar. Eine gepflegte HTML-Sitemap (/sitemap) hat zusätzlichen Wert als internes Verlinkungshub und als Crawl-Einstiegspunkt für LLM-Trainingscrawler — aber nur als Ergänzung, nicht als Ersatz.</p>
  </div>

  <h2>Score-Gewichtung (Gesamt-GAIO-Score)</h2>
  <table>
    <thead><tr><th>Modul</th><th>Gewichtung</th><th>Begründung</th></tr></thead>
    <tbody>
      <tr><td>Strukturierte Daten</td><td><strong>20 %</strong></td><td>Direkt maschinenlesbar, höchste LLM-Verwertung</td></tr>
      <tr><td>Inhaltliche Relevanz</td><td><strong>20 %</strong></td><td>Substanz ist Grundlage jeder LLM-Zitation</td></tr>
      <tr><td>LLM-Sichtbarkeit</td><td><strong>20 %</strong></td><td>Direktes Maß der KI-Auffindbarkeit</td></tr>
      <tr><td>Technische SEO-Basis</td><td><strong>15 %</strong></td><td>Enabler für alle anderen Module</td></tr>
      <tr><td>FAQ-Qualität</td><td><strong>15 %</strong></td><td>Hoher Impact bei geringem Aufwand</td></tr>
      <tr><td>Heading-Struktur</td><td><strong>10 %</strong></td><td>Wichtig, aber nicht allein entscheidend</td></tr>
    </tbody>
  </table>

  <h2>Score-Interpretation</h2>
  <table>
    <thead><tr><th>Score</th><th>Bewertung</th><th>Bedeutung</th></tr></thead>
    <tbody>
      <tr><td><strong style="color:#ef4444">0–40</strong></td><td>Kritisch</td><td>Grundlegende Defizite — LLMs können diese Website kaum als verlässliche Quelle nutzen</td></tr>
      <tr><td><strong style="color:#f59e0b">41–60</strong></td><td>Ausbaufähig</td><td>Technische Basis teilweise vorhanden, aber inhaltliche Lücken limitieren die LLM-Sichtbarkeit erheblich</td></tr>
      <tr><td><strong style="color:#84cc16">61–75</strong></td><td>Solide</td><td>Gute Ausgangsbasis — gezielte Maßnahmen können die Sichtbarkeit spürbar steigern</td></tr>
      <tr><td><strong style="color:#22c55e">76–90</strong></td><td>Stark</td><td>Überdurchschnittlich gut aufgestellt — Feinoptimierung empfohlen</td></tr>
      <tr><td><strong style="color:#22c55e">91–100</strong></td><td>Exzellent</td><td>Best-in-class LLM-Readiness</td></tr>
    </tbody>
  </table>

  <h2>Empfehlungs-Priorisierung</h2>
  <div class="block red">
    <div class="tier">Kritisch</div>
    <div class="title">Fundamentale Fehler, die sofort behoben werden müssen.</div>
    <div class="desc">Beispiele: kein HTTPS, keine strukturierten Daten, H1 auf der Mehrheit der Seiten fehlend.</div>
  </div>
  <div class="block orange">
    <div class="tier">Hoher Hebel</div>
    <div class="title">Maßnahmen mit dem größten Wirkungspotenzial.</div>
    <div class="desc">Beispiele: fehlende FAQPage-Schema, dünne Produktbeschreibungen ohne Anwendungsszenarien, fehlende Organization-Schema.</div>
  </div>
  <div class="block yellow">
    <div class="tier">Nachgeordnet</div>
    <div class="title">Optimierungen für nach der Erstbereinigung.</div>
    <div class="desc">Beispiele: Meta-Description-Länge, Alt-Text-Lücken, Heading-Hierarchiefehler.</div>
  </div>

  <h2>Hinweise zur Genauigkeit</h2>
  <p>Scores basieren auf einer automatisierten Analyse und stellen Annäherungswerte dar. Wettbewerber-Scores beruhen auf einer Stichprobe von maximal 5 Seiten pro Wettbewerber (Startseite + bis zu 4 Unterseiten). Die LLM-Sichtbarkeits-Simulation verwendet Claude (Anthropic) und spiegelt keine garantierten Rankingfaktoren wider. Alle Empfehlungen sollten mit einem Experten validiert werden.</p>

  <div class="note">IndustryStock.com/GAIO-Analyzer · Exportiert am ${new Date().toLocaleDateString("de-DE")}</div>
</body>
</html>`;
}

/** Self-contained FAQ HTML for DOM injection during PDF capture (inline styles only). */
export function buildFaqPanelHtml(): string {
  const bg    = "#f4f5f7";
  const card  = "#ffffff";
  const text  = "#1a1d23";
  const sec   = "#4a4d57";
  const muted = "#787b86";
  const bdr   = "#dde0e8";
  const code  = "#eef0f4";

  const tblStyle = `width:100%;border-collapse:collapse;font-size:13px;margin:10px 0 20px;border:1px solid ${bdr};border-radius:6px;overflow:hidden;`;
  const thStyle  = `background:${bg};color:${muted};font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;padding:8px 10px;text-align:left;border-bottom:1px solid ${bdr};`;
  const tdStyle  = `padding:8px 10px;border-bottom:1px solid ${bdr};color:${text};vertical-align:top;line-height:1.5;`;
  const tdLast   = `padding:8px 10px;color:${text};vertical-align:top;line-height:1.5;`;
  const h2Style  = `font-size:20px;font-weight:700;color:${text};margin:0 0 20px;padding-bottom:10px;border-bottom:2px solid ${bdr};`;
  const h3Style  = `font-size:14px;font-weight:600;color:${text};margin:24px 0 10px;`;
  const pStyle   = `font-size:13px;color:${sec};line-height:1.7;margin-bottom:16px;`;
  const recBase  = `border-left:3px solid;border-radius:6px;padding:12px 14px;margin:8px 0;background:${card};`;

  const row = (cells: string[], last = false): string =>
    `<tr>${cells.map((c, i) => `<td style="${i === cells.length - 1 && last ? tdLast : tdStyle}">${c}</td>`).join("")}</tr>`;

  return `
<div style="background:${card};padding:32px 40px;font-family:-apple-system,'Inter',BlinkMacSystemFont,'Segoe UI',sans-serif;color:${text};line-height:1.6;max-width:1120px;">
  <h2 style="${h2Style}">FAQ / So funktioniert's</h2>

  <h3 style="${h3Style}">Was analysiert dieses Tool?</h3>
  <p style="${pStyle}">Der GAIO Analyzer untersucht B2B-Websites auf ihre Auffindbarkeit durch KI-Sprachmodelle (LLMs wie ChatGPT, Gemini, Claude) sowie auf klassische SEO-Grundlagen. Das Ergebnis ist ein praxisorientierter Bericht mit priorisierten Handlungsempfehlungen.</p>

  <h3 style="${h3Style}">Die Analyse-Module im Überblick</h3>
  <table style="${tblStyle}">
    <thead><tr><th style="${thStyle}">Modul</th><th style="${thStyle}">Was wird geprüft</th><th style="${thStyle}">Warum es wichtig ist</th></tr></thead>
    <tbody>
      ${row(["Technische SEO-Basis","HTTP-Antwortzeit, HTTPS, robots.txt, llms.txt, Sitemap (.xml oder /sitemap<sup>*</sup>), Canonical-Tags, hreflang, Meta-Titel und -Beschreibungen, Alt-Texte, Mobile-Viewport","Grundvoraussetzung für Indexierung durch Suchmaschinen und LLM-Crawler"])}
      ${row(["Strukturierte Daten (Schema.org)","JSON-LD, Microdata, RDFa — erkannte Typen: Organization, Product, FAQPage, BreadcrumbList u.a.; Vollständigkeit der Pflichtfelder","Maschinenlesbare Fakten erhöhen die Wahrscheinlichkeit, dass LLMs korrekte und vollständige Antworten generieren"])}
      ${row(["Heading-Struktur","H1 pro Seite, Hierarchie ohne übersprungene Ebenen, Gliederung in H2-Abschnitte, beschreibende Überschriften","Strukturierte Inhalte werden von LLMs bevorzugt als Quellen verarbeitet"])}
      ${row(["Inhaltliche Relevanz (KI-gestützt)","Anwendungsszenarien, technische Tiefe, Beantwortung von Käufer-Fragetypen, identifizierte Inhaltslücken","LLMs zitieren Seiten häufiger, wenn diese echte Nutzerfragen vollständig beantworten"])}
      ${row(["FAQ-Qualität","Erkannte FAQ-Strukturen, Anzahl der Einträge, Qualität der Frageformulierungen und Antworttiefe","FAQPage-Schema ist einer der stärksten Einzelhebel für LLM-Sichtbarkeit"])}
      ${row([LLM_EXPORT_TEXTS.faqName, LLM_EXPORT_TEXTS.faqCheck, LLM_EXPORT_TEXTS.faqWhy], true)}
    </tbody>
  </table>
  <div style="background:#f8f9fa;border-left:3px solid ${bdr};border-radius:6px;padding:14px 16px;margin-top:8px;">
    <p style="font-size:12px;font-weight:600;color:${muted};margin:0 0 8px;"><sup>*</sup> sitemap.xml vs. /sitemap — was wird geprüft und warum beides relevant ist</p>
    <p style="font-size:12px;color:${sec};margin:0 0 10px;line-height:1.6;">Der GAIO Analyzer sucht zuerst nach einer maschinenlesbaren sitemap.xml (inkl. sitemap_index.xml sowie in robots.txt deklarierten Sitemap-Pfaden). Falls keine XML-Sitemap gefunden wird, sucht er nach einer HTML-Sitemap unter gängigen Pfaden wie /sitemap, /sitemap.html oder /seitenübersicht.</p>
    <table style="width:100%;border-collapse:collapse;font-size:12px;border:1px solid ${bdr};margin:0 0 10px;">
      <thead><tr>
        <th style="padding:5px 8px;text-align:left;border-bottom:1px solid ${bdr};background:${bg};color:${muted};font-weight:600;white-space:nowrap;">Kriterium</th>
        <th style="padding:5px 8px;text-align:left;border-bottom:1px solid ${bdr};background:${bg};color:${muted};font-weight:600;">sitemap.xml</th>
        <th style="padding:5px 8px;text-align:left;border-bottom:1px solid ${bdr};background:${bg};color:${muted};font-weight:600;">/sitemap (HTML)</th>
      </tr></thead>
      <tbody>
        <tr><td style="${tdStyle}white-space:nowrap;font-weight:500;">Zweck</td><td style="${tdStyle}">Maschinenlesbare Übergabe an Crawler; enthält lastmod, priority, changefreq</td><td style="${tdStyle}">HTML-Seite mit internen Links; für Menschen und Crawler lesbar</td></tr>
        <tr><td style="${tdStyle}white-space:nowrap;font-weight:500;">Google / Search Console</td><td style="${tdStyle}">✅ Direkt einreichbar; Indexierungsstatus in Search Console sichtbar</td><td style="${tdStyle}">❌ Nicht einreichbar; kann aber selbst indexiert werden</td></tr>
        <tr><td style="${tdStyle}white-space:nowrap;font-weight:500;">Interne Verlinkung</td><td style="${tdStyle}">❌ Wird nicht als Linkquelle gewertet</td><td style="${tdStyle}">✅ Interne Links stärken PageRank-Verteilung</td></tr>
        <tr><td style="${tdStyle}white-space:nowrap;font-weight:500;">LLM-Training-Crawler</td><td style="${tdStyle}">⚠️ Wird von manchen Crawlern gelesen, aber nicht als Content aufgenommen</td><td style="${tdStyle}">✅ HTML-Links als Crawl-Einstiegspunkte — direkter verwertbar</td></tr>
        <tr><td style="${tdStyle}white-space:nowrap;font-weight:500;">LLM-Live-Retrieval (RAG)</td><td style="${tdStyle}">✅ Mehr Seiten im Index = mehr Zitierchancen</td><td style="${tdStyle}">✅ Kann selbst gecrawlt und als Linking-Hub genutzt werden</td></tr>
        <tr><td style="${tdLast}white-space:nowrap;font-weight:500;">Skalierung</td><td style="${tdLast}">✅ Bis 50.000 URLs; Sitemap-Index; Spezialformate</td><td style="${tdLast}">⚠️ Bei großen Sites schwer wartbar; kein Ersatz für sitemap.xml</td></tr>
      </tbody>
    </table>
    <p style="font-size:12px;color:${muted};font-style:italic;margin:0;line-height:1.6;">Empfehlung: sitemap.xml und HTML-Sitemap schließen sich nicht aus — sie erfüllen unterschiedliche Funktionen. sitemap.xml ist für die Google-Indexierung unverzichtbar. Eine gepflegte HTML-Sitemap (/sitemap) hat zusätzlichen Wert als internes Verlinkungshub und als Crawl-Einstiegspunkt für LLM-Trainingscrawler — aber nur als Ergänzung, nicht als Ersatz.</p>
  </div>

  <h3 style="${h3Style}">Score-Gewichtung (Gesamt-GAIO-Score)</h3>
  <table style="${tblStyle}">
    <thead><tr><th style="${thStyle}">Modul</th><th style="${thStyle}">Gewichtung</th><th style="${thStyle}">Begründung</th></tr></thead>
    <tbody>
      ${row(["Strukturierte Daten","<strong>20%</strong>","Direkt maschinenlesbar, höchste LLM-Verwertung"])}
      ${row(["Inhaltliche Relevanz","<strong>20%</strong>","Substanz ist Grundlage jeder LLM-Zitation"])}
      ${row(["LLM-Sichtbarkeit","<strong>20%</strong>","Direktes Maß der KI-Auffindbarkeit"])}
      ${row(["Technische SEO-Basis","<strong>15%</strong>","Enabler für alle anderen Module"])}
      ${row(["FAQ-Qualität","<strong>15%</strong>","Hoher Impact bei geringem Aufwand"])}
      ${row(["Heading-Struktur","<strong>10%</strong>","Wichtig, aber nicht allein entscheidend"], true)}
    </tbody>
  </table>

  <h3 style="${h3Style}">Score-Interpretation</h3>
  <table style="${tblStyle}">
    <thead><tr><th style="${thStyle}">Score</th><th style="${thStyle}">Bewertung</th><th style="${thStyle}">Bedeutung</th></tr></thead>
    <tbody>
      ${row(["<strong style='color:#ef4444'>0–40</strong>","Kritisch","Grundlegende Defizite — LLMs können diese Website kaum als verlässliche Quelle nutzen"])}
      ${row(["<strong style='color:#f59e0b'>41–60</strong>","Ausbaufähig","Technische Basis teilweise vorhanden, aber inhaltliche Lücken limitieren die LLM-Sichtbarkeit erheblich"])}
      ${row(["<strong style='color:#84cc16'>61–75</strong>","Solide","Gute Ausgangsbasis — gezielte Maßnahmen können die Sichtbarkeit spürbar steigern"])}
      ${row(["<strong style='color:#22c55e'>76–90</strong>","Stark","Überdurchschnittlich gut aufgestellt — Feinoptimierung empfohlen"])}
      ${row(["<strong style='color:#22c55e'>91–100</strong>","Exzellent","Best-in-class LLM-Readiness"], true)}
    </tbody>
  </table>

  <h3 style="${h3Style}">Empfehlungs-Priorisierung</h3>
  <div style="${recBase}border-color:#ef4444;margin-bottom:8px;">
    <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#ef4444;">KRITISCH</div>
    <div style="font-size:14px;font-weight:600;color:${text};margin:4px 0;">Fundamentale Fehler, die sofort behoben werden müssen.</div>
    <div style="font-size:12px;color:${sec};">Beispiele: kein HTTPS, keine strukturierten Daten, H1 auf der Mehrheit der Seiten fehlend.</div>
  </div>
  <div style="${recBase}border-color:#f59e0b;margin-bottom:8px;">
    <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#f59e0b;">HOHER HEBEL</div>
    <div style="font-size:14px;font-weight:600;color:${text};margin:4px 0;">Maßnahmen mit dem größten Wirkungspotenzial.</div>
    <div style="font-size:12px;color:${sec};">Beispiele: fehlende FAQPage-Schema, dünne Produktbeschreibungen ohne Anwendungsszenarien, fehlende Organization-Schema.</div>
  </div>
  <div style="${recBase}border-color:#eab308;margin-bottom:20px;">
    <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#eab308;">NACHGEORDNET</div>
    <div style="font-size:14px;font-weight:600;color:${text};margin:4px 0;">Optimierungen für nach der Erstbereinigung.</div>
    <div style="font-size:12px;color:${sec};">Beispiele: Meta-Description-Länge, Alt-Text-Lücken, Heading-Hierarchiefehler.</div>
  </div>

  <h3 style="${h3Style}">Hinweise zur Genauigkeit</h3>
  <p style="${pStyle}">Scores basieren auf einer automatisierten Analyse und stellen Annäherungswerte dar. Wettbewerber-Scores beruhen auf einer Stichprobe von maximal 5 Seiten pro Wettbewerber (Startseite + bis zu 4 Unterseiten). Die LLM-Sichtbarkeits-Simulation verwendet Claude (Anthropic) und spiegelt keine garantierten Rankingfaktoren wider. Alle Empfehlungen sollten mit einem Experten validiert werden.</p>

  <div style="margin-top:32px;padding-top:16px;border-top:1px solid ${bdr};font-size:11px;color:${muted};">
    IndustryStock.com/GAIO-Analyzer · Exportiert am ${new Date().toLocaleDateString("de-DE")}
  </div>
</div>`;
}

// ─── Kontakt ──────────────────────────────────────────────────────────────────

/** Inner HTML for the Kontakt section in the HTML one-pager. */
function renderKontaktSection(logoHtml: string, profileSrc: string, contact?: ContactData): string {
  const name      = esc(contact?.name      ?? "Silvio Haase");
  const title     = esc(contact?.title     ?? "CMO & Head of Business Development");
  const company   = esc(contact?.company   ?? "Deutscher Medien Verlag GmbH / IndustryStock.com");
  const email     = esc(contact?.email     ?? "Silvio.Haase@IndustryStock.com");
  const ctaText   = esc(contact?.ctaText   ?? "Sie haben Fragen zum GAIO Analyzer, möchten eine Analyse für Ihr Unternehmen durchführen lassen oder interessieren sich für eine individuelle Beratung zur LLM-Sichtbarkeit Ihrer Website?");
  const ctaSub    = esc(contact?.ctaSubtext ?? "Sprechen Sie uns einfach an — wir antworten schnell und unkompliziert.");

  const profileImg = profileSrc
    ? `<img src="${profileSrc}" alt="${name}" style="width:100px;height:100px;border-radius:50%;object-fit:cover;object-position:top;border:2px solid #dde0e8;flex-shrink:0;" />`
    : `<div style="width:100px;height:100px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:#f4f5f7;border:1px dashed #dde0e8;color:#787b86;font-size:11px;text-align:center;flex-shrink:0;">[Bild:<br>${name}]</div>`;

  return `
${divider("Kontakt")}
<h2>Kontakt</h2>
<div style="background:#ffffff;border:1px solid #dde0e8;border-radius:10px;padding:28px 24px;max-width:600px;">
  ${logoHtml ? `<div style="margin-bottom:20px;">${logoHtml}</div>` : ""}
  <div style="display:flex;gap:20px;align-items:flex-start;margin-bottom:24px;padding-bottom:20px;border-bottom:1px solid #dde0e8;">
    <div style="flex-shrink:0;">${profileImg}</div>
    <div>
      <div style="font-size:16px;font-weight:700;color:#1a1d23;margin-bottom:4px;">${name}</div>
      <div style="font-size:13px;color:#4a4d57;margin-bottom:2px;">${title}</div>
      <div style="font-size:13px;color:#4a4d57;margin-bottom:8px;">${company}</div>
      <a href="mailto:${email}" style="font-size:13px;color:#3b82f6;font-weight:500;text-decoration:none;">&#9993; ${email}</a>
    </div>
  </div>
  <p style="font-size:13px;color:#1a1d23;line-height:1.7;margin-bottom:10px;">${ctaText}</p>
  <p style="font-size:13px;color:#4a4d57;line-height:1.7;margin-bottom:20px;">${ctaSub}</p>
  <a href="mailto:${email}"
     style="display:inline-block;background:#3b82f6;color:#ffffff;padding:10px 20px;border-radius:8px;font-size:13px;font-weight:600;text-decoration:none;">
    &#9993; E-Mail schreiben
  </a>
</div>`;
}

/**
 * Full self-contained HTML document for Kontakt PDF capture via iframe.
 */
export function buildKontaktDocumentHtml(logoSrc: string, profileSrc: string, contact?: ContactData, footerText?: string): string {
  const name    = esc(contact?.name    ?? "Silvio Haase");
  const title   = esc(contact?.title   ?? "CMO & Head of Business Development");
  const company = esc(contact?.company ?? "Deutscher Medien Verlag GmbH / IndustryStock.com");
  const email   = esc(contact?.email   ?? "Silvio.Haase@IndustryStock.com");
  const ctaText = esc(contact?.ctaText ?? "Sie haben Fragen zum GAIO Analyzer, möchten eine Analyse für Ihr Unternehmen durchführen lassen oder interessieren sich für eine individuelle Beratung zur LLM-Sichtbarkeit Ihrer Website?");
  const ctaSub  = esc(contact?.ctaSubtext ?? "Sprechen Sie uns einfach an — wir antworten schnell und unkompliziert.");
  const footer  = esc((footerText ?? "IndustryStock.com") + "/GAIO-Analyzer");

  const logoImg = logoSrc
    ? `<img src="${logoSrc}" alt="${company}" style="max-height:52px;max-width:220px;object-fit:contain;" />`
    : `<div style="height:52px;display:flex;align-items:center;border:1px dashed #dde0e8;border-radius:6px;padding:0 14px;color:#787b86;font-size:12px;">[Bild: Brand-Logo]</div>`;
  const profileImg = profileSrc
    ? `<img src="${profileSrc}" alt="${name}" style="width:110px;height:110px;border-radius:50%;object-fit:cover;object-position:top;border:2px solid #dde0e8;" />`
    : `<div style="width:110px;height:110px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:#f4f5f7;border:1px dashed #dde0e8;color:#787b86;font-size:11px;text-align:center;">[Bild:<br>${name}]</div>`;

  return `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; max-width: 100%; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    background: #ffffff;
    color: #1a1d23;
    font-size: 14px;
    line-height: 1.6;
    padding: 32px;
    width: 1200px;
    overflow: hidden;
  }
  img { max-width: 200px; height: auto; }
  h1 { font-size: 20px; font-weight: 700; margin-bottom: 24px; padding-bottom: 10px; border-bottom: 2px solid #dde0e8; }
  .card { border: 1px solid #dde0e8; border-radius: 10px; padding: 28px; max-width: 700px; }
  .logo { margin-bottom: 20px; }
  .person { display: flex; flex-direction: column; gap: 16px; margin-bottom: 24px; padding-bottom: 20px; border-bottom: 1px solid #dde0e8; }
  .name  { font-size: 18px; font-weight: 700; margin-bottom: 4px; }
  .role  { font-size: 13px; color: #4a4d57; margin-bottom: 2px; }
  .co    { font-size: 13px; color: #4a4d57; margin-bottom: 8px; word-break: break-word; overflow-wrap: break-word; }
  .email { font-size: 13px; color: #3b82f6; font-weight: 500; word-break: break-word; overflow-wrap: break-word; }
  .text  { font-size: 13px; color: #1a1d23; line-height: 1.7; margin-bottom: 10px; word-break: break-word; overflow-wrap: break-word; }
  .sec   { font-size: 13px; color: #4a4d57; line-height: 1.7; margin-bottom: 20px; word-break: break-word; overflow-wrap: break-word; }
  .cta   { display: inline-block; background: #3b82f6; color: #ffffff; padding: 10px 20px; border-radius: 8px; font-size: 13px; font-weight: 600; text-decoration: none; }
  .note  { margin-top: 28px; padding-top: 16px; border-top: 1px solid #dde0e8; font-size: 11px; color: #787b86; text-align: left; }
</style>
</head>
<body>
  <h1>Kontakt</h1>
  <div class="card">
    <div class="logo">${logoImg}</div>
    <div class="person">
      <div>${profileImg}</div>
      <div>
        <div class="name">${name}</div>
        <div class="role">${title}</div>
        <div class="co">${company}</div>
        <div class="email">E-Mail: ${email}</div>
      </div>
    </div>
    <p class="text">${ctaText}</p>
    <p class="sec">${ctaSub}</p>
    <a class="cta" href="mailto:${email}">E-Mail schreiben</a>
  </div>
  <div class="note">${footer} · Exportiert am ${new Date().toLocaleDateString("de-DE")}</div>
</body>
</html>`;
}

// ─── Main export function ─────────────────────────────────────────────────────

type ReportDocumentShell = (
  titleTarget: string,
  documentBody: string,
  analysisDataScript?: string,
) => string;

function buildFailedReportShell(
  report: Record<string, unknown>,
  logoHtml: string,
  opts: { profileSrc?: string; inputParams?: InputParams; contactData?: ContactData; t?: TechnicalT },
  reportDocumentShell: ReportDocumentShell,
  analysisDataScript: string,
): string {
  const url = String(report.url ?? "Unbekannte URL");
  const companyName = opts.inputParams?.companyName?.trim() ?? "";
  const titleTarget = companyName || url;
  const errors = Array.isArray(report.errors) ? report.errors : [];
  const failureReason = readableAnalysisError(errors.at(-1) ?? "Die Website konnte nicht automatisiert analysiert werden.", opts.t ?? defaultTechnicalT);
  const reliability = report.crawlReliability as Record<string, unknown> | null | undefined;
  const limitedReliability = reliability
    ? {
        ...reliability,
        failures: Array.isArray(reliability.failures)
          ? reliability.failures.slice(0, 25)
          : [],
      }
    : null;
  const nextSteps = crawlFailureNextSteps(report, opts.t ?? defaultTechnicalT);

  const failedBodyContent = `  <header style="margin-bottom:28px;">
    ${logoHtml ? `<div style="margin-bottom:20px;">${logoHtml}</div>` : ""}
    <h1>GAIO Analysebericht – ${esc(titleTarget)}</h1>
    <p class="subtitle">${esc(url)} · ${new Date().toLocaleDateString("de-DE")}</p>
  </header>

  <div style="background:#fef2f2;border:1px solid #fecaca;border-left:4px solid #ef4444;border-radius:8px;padding:20px 22px;margin:20px 0 28px;">
    ${crawlFailureMessage(report, opts.t ?? defaultTechnicalT) ? renderCrawlFailureHtml(report, opts.t ?? defaultTechnicalT) : `<h2 style="margin:0 0 12px;padding:0;border:0;color:#b91c1c;">Analyse nicht möglich</h2>
    <p style="font-size:14px;color:${C.text};margin-bottom:10px;">Die Website von <strong>${esc(titleTarget)}</strong> konnte nicht automatisiert analysiert werden.</p>
    <p style="font-size:13px;color:${C.textSec};margin-bottom:14px;"><strong>Grund:</strong> ${esc(failureReason)}</p>
    <p style="font-size:13px;color:${C.textSec};"><strong>Was bedeutet das?</strong> KI-Systeme wie ChatGPT, Perplexity oder Google-KI greifen auf Websites über automatisierte Crawler zu — dieselbe Technik, die hier scheiterte. Eine Website, die für unseren Analyse-Crawler nicht zuverlässig erreichbar ist, ist mit hoher Wahrscheinlichkeit auch für KI-Crawler schlecht oder gar nicht sichtbar. Das ist ein unmittelbares Risiko für die Auffindbarkeit in KI-Antworten.</p>`}
  </div>

  ${renderOwnRedirectInfoHtml(report)}${renderLanguageVariantInfoHtml(report)}${renderCrawlReliabilityHtml(
    limitedReliability,
    report.crawlSkipped as Record<string, unknown> | null | undefined,
    ((report.crawledPages as string[] | undefined) ?? []).filter((url) => url !== "uploaded-page").length,
    report.siteLanguage as Record<string, unknown> | null | undefined,
    opts.t ?? defaultTechnicalT,
  )}

  ${divider(nextSteps.title)}
  <h2>${esc(nextSteps.title)}</h2>
  <ul style="margin:0 0 20px;padding-left:20px;font-size:13px;color:${C.textSec};line-height:1.8;">
    ${nextSteps.steps.map(step => `<li>${esc(step)}</li>`).join("\n    ")}
  </ul>

  ${renderKontaktSection(logoHtml, opts.profileSrc ?? "", opts.contactData)}
`;

  return reportDocumentShell(titleTarget, failedBodyContent, analysisDataScript);
}

export async function generateHtmlReport(
  report: Record<string, unknown>,
  opts: { profileSrc?: string; inputParams?: InputParams; contactData?: ContactData; footerText?: string; t?: TechnicalT } = {}
): Promise<string> {
  const inputParams = buildReportInputParams(report, {
    companyName: opts.inputParams?.companyName ?? "",
    personas: opts.inputParams?.targetAudience ?? "",
    competitors: opts.inputParams?.competitors ?? [],
  }, opts.inputParams?.analysisDate);
  if (opts.inputParams || readAnalysisInputs(report.inputs)) {
    opts = { ...opts, inputParams: { ...opts.inputParams, ...inputParams } };
  }
  const analysisData = {
    domain: String(report.url ?? ""),
    companyName: inputParams.companyName ?? null,
    exportDate: new Date().toISOString(),
    gaioScore: (report.overallScore as number) ?? 0,
    scores: {
      technical: (report.technicalSeo as { score?: number } | null)?.score ?? null,
      schema: (report.schemaOrg as { score?: number } | null)?.score ?? null,
      headings: (report.headingStructure as { score?: number } | null)?.score ?? null,
      content: (report.contentRelevance as { score?: number } | null)?.score ?? null,
      faq: (report.faqQuality as { score?: number } | null)?.score ?? null,
      llm: (report.llmDiscoverability as { score?: number } | null)?.score ?? null,
    },
    blockVersion: 2,
    analysisId: typeof report.id === "string" ? report.id : null,
    prepId: typeof report.prepId === "string" ? report.prepId : null,
    llmProvider: typeof report.llmProvider === "string" ? report.llmProvider : null,
    llmModel: typeof report.llmModel === "string" ? report.llmModel : null,
    mode: typeof report.mode === "string" ? report.mode : null,
    url: typeof report.url === "string" ? report.url : null,
    persona: inputParams.targetAudience ?? null,
    competitors: inputParams.competitors ?? [],
    pages: Array.isArray(report.crawledPages) ? report.crawledPages : [],
    requestedPages: inputParams.requestedPages,
    pageSelection: inputParams.pageSelection,
    excludedPages: inputParams.excludedPages,
    autoAddedPages: inputParams.autoAddedPages,
    inputsSource: inputParams.inputsSource,
    status: typeof report.status === "string" ? report.status : null,
  };
  const analysisDataScript = `<script type="application/json" id="gaio-analysis-data">${JSON.stringify(analysisData).replace(/</g, "\\u003c")}</script>`;
  const baseUrl = (import.meta.env.BASE_URL as string ?? "/").replace(/\/$/, "");
  let logoHtml = "";
  try {
    const res = await fetch(`${baseUrl}/api/admin/public/branding`);
    if (res.ok) {
      const b = await res.json() as { logoBase64?: string; logoMimetype?: string };
      const base64 = (b.logoBase64 ?? "").trim();
      const mime = b.logoMimetype ?? "image/png";
      if (base64) {
        logoHtml = `<img src="data:${mime};base64,${base64}" style="max-height:52px;width:auto;object-fit:contain;" alt="Logo">`;
      }
    }
  } catch { /* ignore */ }

  if (report.status === "failed") {
    return buildFailedReportShell(report, logoHtml, opts, reportDocumentShell, analysisDataScript);
  }

  const overallScore = (report.overallScore as number) ?? 0;
  const url          = String(report.url ?? "HTML-Upload");
  const crawledCount = ((report.crawledPages as string[]) ?? []).length;

  const scoreDefs = [
    { name: "Technisches SEO",      score: ((report.technicalSeo        as Record<string, unknown>)?.score as number) ?? null, faqId: "faq-modul-techn-seo" },
    { name: "Schema.org",           score: ((report.schemaOrg           as Record<string, unknown>)?.score as number) ?? null, faqId: "faq-modul-schema"    },
    { name: "Heading-Struktur",     score: ((report.headingStructure    as Record<string, unknown>)?.score as number) ?? null, faqId: "faq-modul-headings"  },
    { name: "Inhaltliche Relevanz", score: ((report.contentRelevance    as Record<string, unknown>)?.score as number) ?? null, faqId: "faq-modul-inhalt"    },
    { name: "FAQ-Qualität",         score: ((report.faqQuality          as Record<string, unknown>)?.score as number) ?? null, faqId: "faq-modul-faq"       },
    { name: "LLM-Auffindbarkeit",   score: ((report.llmDiscoverability  as Record<string, unknown>)?.score as number) ?? null, faqId: "faq-modul-llm"       },
  ];

  const bodyContent = [
    renderDetailsSection(report, opts.t ?? defaultTechnicalT),
    renderLlmSection(report),
    renderCompetitorSection(report),
    renderRecommendationsSection(report),
    renderFaqSection(),
    opts.inputParams ? renderAnalyseparameterSection(opts.inputParams) : null,
    renderKontaktSection(logoHtml, opts.profileSrc ?? "", opts.contactData),
  ].filter(Boolean).join("\n");

  function reportDocumentShell(
    titleTarget: string,
    documentBody: string,
    analysisDataScript = "",
  ): string {
    return `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>GAIO Analysebericht – ${esc(titleTarget)}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, 'Inter', BlinkMacSystemFont, 'Segoe UI', sans-serif;
    background: ${C.bg};
    color: ${C.text};
    line-height: 1.6;
    padding: 40px 20px;
  }
  .container { max-width: 920px; margin: 0 auto; }

  /* Typography */
  h1 { font-size: 22px; font-weight: 700; color: ${C.text}; margin-bottom: 2px; }
  h2 {
    font-size: 16px; font-weight: 700; color: ${C.text};
    margin: 36px 0 14px;
    padding-bottom: 8px;
    border-bottom: 2px solid ${C.border};
  }
  h3 { font-size: 13px; font-weight: 600; color: ${C.text}; margin: 20px 0 8px; }
  h4 { font-size: 11px; color: ${C.textMuted}; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 8px; }
  .subtitle { color: ${C.textMuted}; font-size: 13px; margin-top: 2px; }

  /* Section divider */
  .section-divider {
    display: flex; align-items: center; gap: 12px;
    margin: 40px 0 0;
  }
  .section-divider::before, .section-divider::after {
    content: ""; flex: 1; height: 2px; background: ${C.border};
  }
  .section-divider span {
    font-size: 11px; font-weight: 700; color: ${C.textMuted};
    text-transform: uppercase; letter-spacing: 0.1em;
    white-space: nowrap;
  }

  /* Overall score */
  .overall {
    background: ${C.card}; border: 1px solid ${C.border}; border-radius: 10px;
    padding: 24px; text-align: center; margin: 20px 0;
  }
  .overall .val { font-size: 52px; font-weight: 800; }
  .overall .lbl { font-size: 13px; color: ${C.textMuted}; margin-top: 4px; }

  /* Score grid */
  .score-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin: 16px 0; }
  .score-card {
    background: ${C.card}; border: 1px solid ${C.border}; border-radius: 8px;
    padding: 14px 12px; text-align: center;
  }
  .score-card .label { font-size: 10px; color: ${C.textMuted}; text-transform: uppercase; letter-spacing: 0.05em; }
  .score-card .val { font-size: 26px; font-weight: 800; margin-top: 2px; }
  .score-card .meta { font-size: 10px; color: ${C.textMuted}; margin-top: 2px; }

  /* Generic data table (replaces bar charts) */
  .data-table {
    width: 100%; border-collapse: collapse; font-size: 13px; margin: 10px 0 16px;
    border: 1px solid ${C.border}; border-radius: 6px; overflow: hidden;
  }
  .data-table th {
    background: ${C.bg}; color: ${C.textMuted}; font-size: 10px; font-weight: 600;
    text-transform: uppercase; letter-spacing: 0.05em;
    padding: 7px 10px; text-align: left; border-bottom: 1px solid ${C.border};
  }
  .data-table td { padding: 7px 10px; border-bottom: 1px solid ${C.border}; color: ${C.text}; }
  .data-table tr:last-child td { border-bottom: none; }
  .data-table tr:nth-child(even) td { background: ${C.bg}; }

  /* Detail grid */
  .detail-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin: 12px 0; }
  .detail-item { background: ${C.card}; border: 1px solid ${C.border}; border-radius: 6px; padding: 10px 12px; }
  .detail-item .label { font-size: 10px; color: ${C.textMuted}; text-transform: uppercase; letter-spacing: 0.04em; }
  .detail-item .val { font-size: 14px; font-weight: 700; color: ${C.text}; margin-top: 2px; }

  /* LLM questions */
  .question {
    background: ${C.card}; border: 1px solid ${C.border}; border-radius: 6px;
    padding: 12px 14px; margin: 6px 0;
  }
  .question .q-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
  .question .q { font-size: 13px; font-weight: 500; flex: 1; color: ${C.text}; }
  .question .stars { color: #f59e0b; font-size: 14px; flex-shrink: 0; }
  .question .gap { font-size: 11px; color: ${C.textMuted}; margin-top: 6px; }
  .question .src { display: inline-block; font-size: 11px; color: ${C.accent}; margin-top: 6px; word-break: break-all; text-decoration: none; }
  .question .src:hover { text-decoration: underline; }
  .question .src-missing { display: inline-block; font-size: 11px; color: ${C.textMuted}; font-style: italic; margin-top: 6px; }

  /* Recommendations */
  .rec {
    background: ${C.card}; border-left: 3px solid; border-radius: 6px;
    padding: 12px 14px; margin: 8px 0;
  }
  .rec .tier { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; }
  .rec .finding { font-size: 14px; font-weight: 600; color: ${C.text}; margin: 4px 0; }
  .rec .why { font-size: 12px; color: ${C.textSec}; }
  .rec .fix {
    font-size: 12px; color: ${C.text}; background: ${C.codeBg};
    padding: 8px 10px; border-radius: 4px; margin-top: 8px;
    white-space: pre-wrap; font-family: monospace;
  }

  /* Competitor table */
  .comp-table {
    width: 100%; border-collapse: collapse; font-size: 13px; margin: 14px 0;
    border: 1px solid ${C.border}; border-radius: 6px; overflow: hidden;
  }
  .comp-table th {
    background: ${C.bg}; color: ${C.textMuted}; font-size: 10px; font-weight: 600;
    text-transform: uppercase; letter-spacing: 0.05em;
    padding: 8px 10px; text-align: left; border-bottom: 1px solid ${C.border};
  }
  .comp-table td { padding: 8px 10px; border-bottom: 1px solid ${C.border}; color: ${C.text}; }
  .comp-table tr:last-child td { border-bottom: none; }

  /* Competitor detail cards */
  .comp-card {
    background: ${C.card}; border: 1px solid ${C.border}; border-radius: 8px;
    padding: 16px; margin: 10px 0;
  }
  .comp-header { display: flex; flex-direction: column; gap: 2px; margin-bottom: 10px; }
  .findings {
    background: ${C.bg}; border: 1px solid ${C.border}; border-radius: 6px;
    padding: 12px; margin-top: 8px; font-size: 13px;
  }
  .finding-item { margin-bottom: 8px; color: ${C.text}; line-height: 1.5; }
  .finding-item:last-child { margin-bottom: 0; }
  .finding-label { font-weight: 600; color: ${C.textSec}; }

  /* Print layout hints */
  h2 { page-break-after: avoid; }
  h3 { page-break-after: avoid; }
</style>
</head>
<body>
<div class="container">
${documentBody}
</div>
${analysisDataScript}
</body>
</html>`;
  }

  const successDocumentBody = `  <h1>GAIO Analysebericht${opts.inputParams?.companyName?.trim() ? ` – ${esc(opts.inputParams.companyName.trim())}` : ""}</h1>
  <p class="subtitle">${esc(url)} · ${crawledCount} Seiten · ${new Date().toLocaleDateString("de-DE")}</p>

  <div class="overall">
    <div class="val" style="color:${scoreColor(overallScore)}">${overallScore}<span style="font-size:24px;font-weight:400;color:${C.textMuted}">/100</span></div>
    <div class="lbl">GAIO Gesamtscore <a href="#faq-score-gewichtung" style="margin-left:4px;color:#9ca3af;font-size:11px;font-weight:400;text-decoration:none;" title="Score-Gewichtung ansehen">ⓘ</a></div>
  </div>

  <h3 style="margin-bottom:8px;">Dimensionen im Überblick</h3>
  <table class="data-table">
    <thead><tr><th>Dimension</th><th>Score</th></tr></thead>
    <tbody>
      ${scoreDefs.map((s) => `<tr><td>${esc(s.name)}${moduleInfoLink(s.faqId)}</td><td style="font-weight:700;color:${s.score === null ? C.textMuted : scoreColor(s.score)}">${s.score === null ? MODULE_UNAVAILABLE_TEXT.value : `${s.score}/100`}</td></tr>`).join("")}
    </tbody>
  </table>

  ${bodyContent}
`;
  const titleTarget = opts.inputParams?.companyName?.trim()
    ? opts.inputParams.companyName.trim()
    : url;

  return reportDocumentShell(titleTarget, successDocumentBody, analysisDataScript);
}
