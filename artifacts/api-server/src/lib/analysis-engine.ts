import { crawlSite, fetchExplicitPages, fetchSiteTechFiles, determineSiteLanguage, normalizeUrl, type SiteTechFiles, type SiteLanguage, type CrawlReliability, type CrawlResult, type CrawledPage } from "./crawler";
import { analyzeTechnicalSeo } from "./analyzers/technical-seo";
import { describeCrawlFailure, type CrawlErrorCode, type BlockedRobotsHint } from "./crawl-failure";
import { analyzeSchemaOrg, type SchemaScoreParams } from "./analyzers/schema-org";
import { analyzeHeadings, type HeadingScoreParams } from "./analyzers/headings";
import { analyzeContentRelevance, usableContentRelevance } from "./analyzers/content-relevance";
import { analyzeFaq, type FaqScoreParams } from "./analyzers/faq";
import { analyzeLlmDiscoverability } from "./analyzers/llm-discoverability";
import { analyzeCompetitors } from "./analyzers/competitors";
import { getCrawlExclusionRules, CRAWL_EXCLUSION_LOAD_ERROR } from "./crawl-exclusion-store.js";
import { generateRecommendations } from "./analyzers/recommendations";
import { logger } from "./logger";
import {
  createAnalysisLog,
  updateAnalysisLogComplete,
  updateAnalysisLogFailed,
} from "./admin-db.js";
import { getScoreParams } from "./score-config.js";
import { runWithLogContext } from "./log-context.js";
import { logEgressIp } from "./egress-ip.js";

const MAIN_TECH_PHASE_BUDGET_MS = 30_000;
const MAIN_MIN_PAGE_PHASE_MS = 45_000;

export interface AnalysisInputs {
  companyName: string | null;
  buyerPersonas: string | null;
  competitors: string[];
  requestedPages: string[] | null;
  pageSelection: "manual" | "auto" | "mixed";
  excludedPages: string[] | null;
  autoAddedPages: string[];
}

export interface AnalysisState {
  id: string;
  prepId?: string;
  llmProvider?: string | null;
  llmModel?: string | null;
  logId: number | null;
  status: "pending" | "running" | "completed" | "failed";
  url: string | null;
  mode: "url" | "html";
  inputs: AnalysisInputs | null;
  overallScore: number | null;
  currentModule: string | null;
  progress: number;
  technicalSeo: unknown | null;
  schemaOrg: unknown | null;
  headingStructure: unknown | null;
  contentRelevance: unknown | null;
  faqQuality: unknown | null;
  llmDiscoverability: unknown | null;
  competitorComparison: unknown | null;
  competitorInput: CompetitorInput;
  recommendations: unknown[];
  errors: string[];
  errorCode?: CrawlErrorCode;
  blockedRobotsHint?: BlockedRobotsHint;
  crawledPages: string[];
  hreflangVariants: Array<{ lang: string; url: string }>;
  crawlReliability: CrawlReliability;
  crawlSkipped: { otherLanguage: number; excludedPath: number; duplicate: number; nonContent: number; urls: string[] } | null;
  siteLanguage: SiteLanguage | null;
  languageVariant: CrawlResult["languageVariant"];
  homepageRedirect: { from: string; to: string } | null;
}

export interface CompetitorInput {
  provided: number;
  analysed: number;
  duplicatesRemoved: number;
  ownDomainRemoved: number;
  droppedByLimit: string[];
}

interface AnalysisEntry {
  state: AnalysisState;
  startedAt: string;
}

const analysisStore = new Map<string, AnalysisEntry>();
// Module 7 is bounded to five competitors with 45s crawls and 30s findings;
// 15 minutes leaves headroom for the 90s main crawl and the other modules.
const ANALYSIS_MAX_MS = 15 * 60 * 1000;
const ANALYSIS_TIMEOUT_ERROR = "Analyse abgebrochen: Zeitlimit überschritten (15 Min.)";
const watchdogExpiredAnalyses = new Set<string>();

const analysisWatchdog = setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of analysisStore.entries()) {
    if (
      entry.state.status !== "running" ||
      now - Date.parse(entry.startedAt) <= ANALYSIS_MAX_MS
    ) {
      continue;
    }

    watchdogExpiredAnalyses.add(id);
    const state: AnalysisState = {
      ...entry.state,
      status: "failed",
      currentModule: null,
      errors: entry.state.errors.includes(ANALYSIS_TIMEOUT_ERROR)
        ? entry.state.errors
        : [...entry.state.errors, ANALYSIS_TIMEOUT_ERROR],
    };
    analysisStore.set(id, { ...entry, state });
    if (state.logId !== null) {
      void updateAnalysisLogFailed(state.logId, ANALYSIS_TIMEOUT_ERROR).catch(err =>
        logger.error({ err }, "usage watchdog snapshot failed"));
    }
    logger.warn({ id }, "Analysis stopped by global watchdog");
  }
}, 30_000);
analysisWatchdog.unref?.();

export function getAnalysis(id: string): AnalysisState | undefined {
  return analysisStore.get(id)?.state;
}

interface QuestionnaireInput {
  companyPitch?: string | null;
  companyName?: string | null;
  brandName?: string | null;
  brandVariants?: string | null;
  subBrands?: string | null;
  slogans?: string | null;
  buyerPersonas?: string | null;
  geographicFocus?: string | null;
  contentLanguages?: string | null;
  competitors?: string | null;
  differentiators?: string | null;
  influencers?: string | null;
  microsites?: string | null;
  directories?: string | null;
  reviewPlatforms?: string | null;
  seoTools?: string | null;
  dataSources?: string | null;
  restrictions?: string | null;
  strategicPriority?: string | null;
  kpis?: string | null;
  weightingPreferences?: string | null;
  plannedCampaigns?: string | null;
}

export function buildAnalysisInputs(
  questionnaire?: QuestionnaireInput | null,
  explicitUrls?: string[] | null,
  fillOptions?: { fillToMax?: boolean; excludedUrls?: string[] | null },
): AnalysisInputs {
  const companyName = questionnaire?.companyName?.trim() || null;
  const buyerPersonas = questionnaire?.buyerPersonas?.trim() || null;
  const competitors = questionnaire?.competitors
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean) ?? [];
  const requestedPages = explicitUrls?.length ? [...explicitUrls] : null;

  return {
    companyName,
    buyerPersonas,
    competitors,
    requestedPages,
    pageSelection: requestedPages ? fillOptions?.fillToMax ? "mixed" : "manual" : "auto",
    excludedPages: requestedPages && fillOptions?.fillToMax ? fillOptions.excludedUrls?.slice(0, 200) ?? null : null,
    autoAddedPages: [],
  };
}

function buildQuestionnaireContext(q?: QuestionnaireInput | null): string {
  if (!q) return "";
  const parts: string[] = [];
  if (q.companyPitch) parts.push(`Company: ${q.companyPitch}`);
  if (q.companyName) parts.push(`Name: ${q.companyName}`);
  if (q.brandName) parts.push(`Brand: ${q.brandName}`);
  if (q.buyerPersonas) parts.push(`Personas: ${q.buyerPersonas}`);
  if (q.geographicFocus) parts.push(`Geography: ${q.geographicFocus}`);
  if (q.differentiators) parts.push(`Differentiators: ${q.differentiators}`);
  return parts.join("\n");
}

function extractCompetitorUrls(q?: QuestionnaireInput | null): string[] {
  if (!q?.competitors) return [];
  const urls: string[] = [];
  const lines = q.competitors.split(/[\n,;]+/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.includes(".") || trimmed.startsWith("http")) {
      const urlMatch = trimmed.match(/https?:\/\/[^\s]+/);
      if (urlMatch) {
        urls.push(urlMatch[0]);
      } else if (trimmed.includes(".")) {
        urls.push(`https://${trimmed}`);
      }
    }
  }
  return urls;
}

function competitorKey(input: string): string {
  try {
    const parsed = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
    return parsed.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function normalizeCompetitorUrls(
  urls: string[],
  analysedUrl: string | null,
): { urls: string[]; competitorInput: CompetitorInput } {
  const ownKey = analysedUrl ? competitorKey(analysedUrl) : "";
  const seenKeys = new Set<string>();
  const uniqueUrls: string[] = [];
  let duplicatesRemoved = 0;
  let ownDomainRemoved = 0;

  for (const url of urls) {
    const key = competitorKey(url);
    if (!key) continue;
    if (ownKey && key === ownKey) {
      ownDomainRemoved++;
      continue;
    }
    if (seenKeys.has(key)) {
      duplicatesRemoved++;
      continue;
    }
    seenKeys.add(key);
    uniqueUrls.push(url);
  }

  const urlsToAnalyse = uniqueUrls.slice(0, 5);
  return {
    urls: urlsToAnalyse,
    competitorInput: {
      provided: urls.length,
      analysed: urlsToAnalyse.length,
      duplicatesRemoved,
      ownDomainRemoved,
      droppedByLimit: uniqueUrls.slice(5),
    },
  };
}

function extractBrandTerms(q?: QuestionnaireInput | null): string[] {
  const terms: string[] = [];
  if (q?.brandName) terms.push(q.brandName);
  if (q?.companyName) terms.push(q.companyName);
  if (q?.brandVariants) {
    terms.push(...q.brandVariants.split(/[,;]+/).map((s) => s.trim()).filter(Boolean));
  }
  return terms;
}

export async function runAnalysis(
  id: string,
  mode: "url" | "html",
  url: string | null,
  html: string | null,
  questionnaire?: QuestionnaireInput | null,
  explicitUrls?: string[] | null,
  userSession?: string | null,
  fillOptions?: { fillToMax?: boolean; excludedUrls?: string[] | null },
  logMetadata: { prepId?: string; llmProvider?: string | null; llmModel?: string | null } = {},
): Promise<void> {
  return runWithLogContext({ analysisId: id, ...(logMetadata.prepId ? { prepId: logMetadata.prepId } : {}) }, async () => {
  const domain = url || "html-upload";
  const companyName = questionnaire?.companyName ?? questionnaire?.brandName ?? null;

  let logId: number | null = null;
  try {
    logId = await createAnalysisLog({ uuid: id, domain, companyName, mode, userSession, ...logMetadata });
  } catch (err) {
    logger.error({ err }, "Failed to create analysis log entry");
  }

  const state: AnalysisState = {
    id,
    prepId: logMetadata.prepId,
    llmProvider: logMetadata.llmProvider ?? null,
    llmModel: logMetadata.llmModel ?? null,
    logId,
    status: "running",
    url,
    mode,
    inputs: buildAnalysisInputs(questionnaire, mode === "html" ? null : explicitUrls, fillOptions),
    overallScore: null,
    currentModule: null,
    progress: 0,
    technicalSeo: null,
    schemaOrg: null,
    headingStructure: null,
    contentRelevance: null,
    faqQuality: null,
    llmDiscoverability: null,
    competitorComparison: null,
    competitorInput: {
      provided: 0,
      analysed: 0,
      duplicatesRemoved: 0,
      ownDomainRemoved: 0,
      droppedByLimit: [],
    },
    recommendations: [],
    errors: [],
    crawledPages: [],
    hreflangVariants: [],
    crawlReliability: { attempted: 0, succeeded: 0, failed: 0, failures: [] },
    crawlSkipped: null,
    siteLanguage: null,
    languageVariant: null,
    homepageRedirect: null,
  };

  const startedAt = new Date().toISOString();
  const save = () => {
    if (watchdogExpiredAnalyses.has(id)) {
      state.status = "failed";
      state.currentModule = null;
      if (!state.errors.includes(ANALYSIS_TIMEOUT_ERROR)) {
        state.errors.push(ANALYSIS_TIMEOUT_ERROR);
      }
    }
    analysisStore.set(id, { state: { ...state }, startedAt });
  };
  save();

  const questionnaireContext = buildQuestionnaireContext(questionnaire);
  const brandTerms = extractBrandTerms(questionnaire);
  const normalizedCompetitors = normalizeCompetitorUrls(extractCompetitorUrls(questionnaire), url);
  const competitorUrls = normalizedCompetitors.urls;
  state.competitorInput = normalizedCompetitors.competitorInput;
  logger.info(state.competitorInput, "competitor input normalized");
  if (mode === "url") logEgressIp();
  save();

  let crawlResult: CrawlResult;
  let pages: CrawledPage[];

  try {
    const exclusionMatcher = await getCrawlExclusionRules().catch(err => {
      logger.warn({ reason: err instanceof Error ? err.message : String(err) }, "crawl exclusion rules load failed");
      throw new Error(CRAWL_EXCLUSION_LOAD_ERROR);
    });
    if (mode === "url" && url) {
      state.currentModule = "Crawling Website";
      state.progress = 5;
      save();

      if (explicitUrls && explicitUrls.length > 0) {
        crawlResult = await fetchExplicitPages(url, explicitUrls, {
          skipTechFiles: fillOptions?.fillToMax === true,
          onProgress: (done, total) => {
            state.progress = 5 + Math.round((done / total) * 15);
            state.currentModule = "Crawling Website";
            save();
          },
        });
        pages = crawlResult.pages;
        if (fillOptions?.fillToMax) {
          const selectedResult = crawlResult;
          const fetchFallbackTechFiles = async (): Promise<Partial<SiteTechFiles>> => {
            try {
              return await fetchSiteTechFiles(url);
            } catch (err) {
              logger.warn({ url, err }, "page fill technical files failed");
              return {
                robotsTxt: null, robotsTxtExists: false, robotsTxtStatus: "error",
                llmsTxt: null, llmsTxtExists: false, llmsTxtStatus: "error",
                sitemapXml: null, sitemapXmlExists: false, sitemapStatus: "error",
                sitemapType: "none", sitemapResolution: null,
                htmlSitemapHtml: null, htmlSitemapUrl: null,
              };
            }
          };
          try {
            const selectionLanguage = determineSiteLanguage(pages).lang;
            const filled = await crawlSite(url, 16, {
              exclusionMatcher,
              deadlineMs: 90_000,
              techPhaseBudgetMs: MAIN_TECH_PHASE_BUDGET_MS,
              minPagePhaseMs: MAIN_MIN_PAGE_PHASE_MS,
              mainSite: true,
              seedPages: pages,
              excludeUrls: state.inputs?.excludedPages ?? [],
              ...(selectionLanguage ? { preferredLang: selectionLanguage } : {}),
              onProgress: (done, total) => {
                state.progress = 5 + Math.round((done / Math.max(1, total)) * 15);
                save();
              },
            });
            const fillFailed = Boolean(filled.homepageFailReason);
            if (fillFailed) logger.warn({ url, reason: filled.homepageFailReason }, "page fill failed");
            pages = fillFailed ? selectedResult.pages : filled.pages;
            crawlResult = {
              ...filled,
              pages,
              reliability: {
                attempted: selectedResult.reliability.attempted + filled.reliability.attempted,
                succeeded: selectedResult.reliability.succeeded + filled.reliability.succeeded,
                failed: selectedResult.reliability.failed + filled.reliability.failed,
                ...((selectedResult.reliability.transientErrors ?? 0) + (filled.reliability.transientErrors ?? 0) > 0 ? {
                  transientErrors: (selectedResult.reliability.transientErrors ?? 0) + (filled.reliability.transientErrors ?? 0),
                  recoveredAfterRetry: (selectedResult.reliability.recoveredAfterRetry ?? 0) + (filled.reliability.recoveredAfterRetry ?? 0),
                } : {}),
                serverErrors: selectedResult.reliability.failures.filter(f => (f.statusCode ?? 0) >= 500 && (f.statusCode ?? 0) < 600).length + (filled.reliability.serverErrors ?? 0),
                failures: [...selectedResult.reliability.failures, ...filled.reliability.failures].slice(0, 25),
              },
              skipped: {
                otherLanguage: selectedResult.skipped.otherLanguage + filled.skipped.otherLanguage,
                excludedPath: selectedResult.skipped.excludedPath + filled.skipped.excludedPath,
                duplicate: selectedResult.skipped.duplicate + filled.skipped.duplicate,
                nonContent: selectedResult.skipped.nonContent + filled.skipped.nonContent,
                urls: [...new Set([...selectedResult.skipped.urls, ...filled.skipped.urls])].slice(0, 10),
              },
              siteLanguage: determineSiteLanguage(pages),
            };
            if (fillFailed) Object.assign(crawlResult, await fetchFallbackTechFiles());
            const selectedUrls = new Set(explicitUrls.map(normalizeUrl));
            if (state.inputs) state.inputs.autoAddedPages = fillFailed ? [] : pages.filter((page) => !selectedUrls.has(normalizeUrl(page.url))).map((page) => page.url);
          } catch (err) {
            logger.warn({ url, err }, "page fill failed");
            crawlResult = selectedResult;
            pages = selectedResult.pages;
            Object.assign(crawlResult, await fetchFallbackTechFiles());
          }
        }
      } else {
        crawlResult = await crawlSite(url, 16, {
          exclusionMatcher,
          deadlineMs: 90_000,
          techPhaseBudgetMs: MAIN_TECH_PHASE_BUDGET_MS,
          minPagePhaseMs: MAIN_MIN_PAGE_PHASE_MS,
          mainSite: true,
          onProgress: (done, total) => {
            state.progress = 5 + Math.round((done / Math.max(1, total)) * 15);
            state.currentModule = "Crawling Website";
            save();
          },
        });
        pages = crawlResult.pages;
      }
      state.crawledPages = pages.map((p) => p.url);
      state.homepageRedirect = crawlResult.homepageRedirect ?? null;
      state.hreflangVariants = crawlResult.hreflangVariants ?? [];
      state.crawlReliability = {
        ...crawlResult.reliability,
        timedOut: crawlResult.timedOut,
        techPhaseMs: crawlResult.techPhaseMs,
        pagePhaseMs: crawlResult.pagePhaseMs,
        maxPages: 16,
      };
      state.siteLanguage = crawlResult.siteLanguage;
      state.languageVariant = crawlResult.languageVariant ?? null;
      state.crawlSkipped = crawlResult.skipped;

      if (pages.length === 0) {
        state.status = "failed";
        const failure = describeCrawlFailure(crawlResult, !!explicitUrls?.length);
        state.errorCode = failure.errorCode;
        state.blockedRobotsHint = failure.blockedRobotsHint;
        const crawlError = failure.message;
        state.errors.push(crawlError);
        if (logId !== null) {
          try {
            await updateAnalysisLogFailed(logId, crawlError);
          } catch (dbErr) {
            logger.error({ dbErr }, "Failed to update analysis_log for failed crawl");
          }
        }
        // HTML report (success AND failure) is generated by the frontend and uploaded via
        // /api/admin/analysis-log/auto-export. The backend only records the failed status here.
        save();
        return;
      }
    } else if (mode === "html" && html) {
      pages = [
        {
          url: "uploaded-page",
          html,
          contentType: null,
          statusCode: 200,
          responseTime: 0,
          ttfb: 0,
        },
      ];
      crawlResult = {
        pages,
        httpsRedirect: "unknown",
        siteLanguage: determineSiteLanguage(pages),
        languageVariant: null,
        skipped: { otherLanguage: 0, excludedPath: 0, duplicate: 0, nonContent: 0, urls: [] },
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
        hreflangVariants: [],
        reliability: { attempted: 1, succeeded: 1, failed: 0, failures: [] },
      };
      state.crawledPages = ["uploaded-page"];
      state.crawlReliability = crawlResult.reliability;
      state.crawlSkipped = crawlResult.skipped;
      state.siteLanguage = crawlResult.siteLanguage;
    } else {
      state.status = "failed";
      state.errors.push("Invalid input: provide URL or HTML");
      save();
      if (logId !== null) await updateAnalysisLogFailed(logId, state.errors[0]);
      return;
    }

    // Module 1: Technical SEO
    try {
      state.currentModule = "Technisches SEO";
      state.progress = 10;
      save();
      await new Promise((r) => setTimeout(r, 1000));
      const technicalParams = await getScoreParams("technical");
      state.technicalSeo = analyzeTechnicalSeo(crawlResult, url || "uploaded-page", technicalParams);
      await new Promise((r) => setTimeout(r, 300));
    } catch (err) {
      logger.error({ err }, "Technical SEO analysis failed");
      state.errors.push("Technical SEO analysis failed");
    }

    // Module 2: Schema.org
    try {
      state.currentModule = "Schema.org / Strukturierte Daten";
      state.progress = 25;
      save();
      await new Promise((r) => setTimeout(r, 600));
      const schemaParams = await getScoreParams("schema-org");
      state.schemaOrg = analyzeSchemaOrg(pages, schemaParams as unknown as SchemaScoreParams);
      await new Promise((r) => setTimeout(r, 200));
    } catch (err) {
      logger.error({ err }, "Schema.org analysis failed");
      state.errors.push("Schema.org analysis failed");
    }

    // Module 3: Heading Structure
    try {
      state.currentModule = "Heading-Struktur";
      state.progress = 35;
      save();
      await new Promise((r) => setTimeout(r, 1000));
      const headingParams = await getScoreParams("headings");
      state.headingStructure = analyzeHeadings(pages, brandTerms, headingParams as unknown as HeadingScoreParams);
      await new Promise((r) => setTimeout(r, 300));
    } catch (err) {
      logger.error({ err }, "Heading analysis failed");
      state.errors.push("Heading analysis failed");
    }

    // Module 4: Content Relevance (LLM)
    try {
      state.currentModule = "Inhaltliche Relevanz (KI-Analyse)";
      state.progress = 45;
      save();
      const result = await analyzeContentRelevance(pages, questionnaireContext);
      state.contentRelevance = usableContentRelevance(result);
      if (state.contentRelevance === null) {
        logger.warn({ reason: "failed flag" }, "content relevance unavailable");
      }
    } catch (err) {
      logger.error({ err }, "Content relevance analysis failed");
      state.errors.push("Content relevance analysis failed");
    }

    // Module 5: FAQ Quality
    try {
      state.currentModule = "FAQ-Qualität";
      state.progress = 60;
      save();
      await new Promise((r) => setTimeout(r, 600));
      const faqParams = await getScoreParams("faq");
      state.faqQuality = await analyzeFaq(pages, faqParams as unknown as FaqScoreParams);
      await new Promise((r) => setTimeout(r, 200));
    } catch (err) {
      logger.error({ err }, "FAQ analysis failed");
      state.errors.push("FAQ analysis failed");
    }

    // Module 6: LLM Discoverability
    try {
      state.currentModule = "LLM-Auffindbarkeit";
      state.progress = 75;
      save();
      state.llmDiscoverability = await analyzeLlmDiscoverability(pages, questionnaireContext, {
        companyName: questionnaire?.companyName ?? questionnaire?.brandName ?? null,
        url,
      });
    } catch (err) {
      logger.error({ err }, "LLM discoverability analysis failed");
      state.errors.push("LLM discoverability analysis failed");
    }

    // Module 7: Competitor Comparison
    if (competitorUrls.length > 0 && mode === "url") {
      try {
        state.currentModule = "Wettbewerbsvergleich";
        state.progress = 85;
        save();
        const mainSiteScores = {
          technicalScore: (state.technicalSeo as { score: number } | null)?.score ?? null,
          schemaScore: (state.schemaOrg as { score: number } | null)?.score ?? null,
          contentScore: (state.contentRelevance as { score: number } | null)?.score ?? null,
          headingScore: (state.headingStructure as { score: number } | null)?.score ?? null,
          faqScore: (state.faqQuality as { score: number } | null)?.score ?? null,
          overallScore: 0,
        };
        state.competitorComparison = await analyzeCompetitors(
          competitorUrls,
          mainSiteScores,
          questionnaireContext,
          state.siteLanguage?.lang ?? null,
          exclusionMatcher,
        );
      } catch (err) {
        logger.error({ err }, "Competitor analysis failed");
        state.errors.push("Competitor analysis failed");
      }
    } else if (mode === "html") {
      state.errors.push("Wettbewerbsvergleich nicht verfuegbar im HTML-Modus");
    }

    // Generate recommendations
    try {
      state.currentModule = "Empfehlungen generieren";
      state.progress = 92;
      save();

      const moduleResults = {
        crawlReliability: state.crawlReliability,
        siteLanguage: state.siteLanguage,
        languageVariants: state.hreflangVariants,
        technicalSeo: state.technicalSeo,
        schemaOrg: state.schemaOrg,
        headingStructure: state.headingStructure,
        contentRelevance: state.contentRelevance,
        faqQuality: state.faqQuality,
        llmDiscoverability: state.llmDiscoverability,
      };

      state.recommendations = await generateRecommendations(moduleResults);
    } catch (err) {
      logger.error({ err }, "Recommendation generation failed");
      state.errors.push("Recommendation generation failed");
    }

    // Calculate overall score
    const scores: { value: number; weight: number }[] = [];
    const ts = state.technicalSeo as { score: number } | null;
    const so = state.schemaOrg as { score: number } | null;
    const hs = state.headingStructure as { score: number } | null;
    const cr = state.contentRelevance as { score: number } | null;
    const fq = state.faqQuality as { score: number } | null;
    const ld = state.llmDiscoverability as { score: number } | null;

    if (ts) scores.push({ value: ts.score, weight: 0.15 });
    if (so) scores.push({ value: so.score, weight: 0.20 });
    if (hs) scores.push({ value: hs.score, weight: 0.10 });
    if (cr) scores.push({ value: cr.score, weight: 0.20 });
    if (fq) scores.push({ value: fq.score, weight: 0.15 });
    if (ld) scores.push({ value: ld.score, weight: 0.20 });

    if (scores.length > 0) {
      const totalWeight = scores.reduce((sum, s) => sum + s.weight, 0);
      state.overallScore = Math.round(
        scores.reduce((sum, s) => sum + s.value * (s.weight / totalWeight), 0),
      );
    }

    state.status = "completed";
    state.progress = 100;
    state.currentModule = null;
    save();

    if (watchdogExpiredAnalyses.has(id)) return;

    if (logId !== null) {
      try {
        const scoresJson = JSON.stringify({
          technicalSeo: (state.technicalSeo as { score: number } | null)?.score ?? null,
          schemaOrg: (state.schemaOrg as { score: number } | null)?.score ?? null,
          headingStructure: (state.headingStructure as { score: number } | null)?.score ?? null,
          contentRelevance: (state.contentRelevance as { score: number } | null)?.score ?? null,
          faqQuality: (state.faqQuality as { score: number } | null)?.score ?? null,
          llmDiscoverability: (state.llmDiscoverability as { score: number } | null)?.score ?? null,
        });
        await updateAnalysisLogComplete(logId, state.overallScore ?? 0, scoresJson, state.crawledPages.length);
      } catch (err) {
        logger.error({ err }, "Failed to update analysis log on complete");
      }
    }

    logger.info({ id, overallScore: state.overallScore }, "Analysis completed");
  } catch (err) {
    logger.error({ err, id }, "Analysis failed");
    state.status = "failed";
    state.errors.push(err instanceof Error && err.message === CRAWL_EXCLUSION_LOAD_ERROR
      ? CRAWL_EXCLUSION_LOAD_ERROR
      : "Analysis failed unexpectedly");
    save();

    if (logId !== null) {
      try {
        await updateAnalysisLogFailed(logId, err instanceof Error ? err.message : String(err));
      } catch (dbErr) {
        logger.error({ dbErr }, "Failed to update analysis log on failure");
      }
    }
  }
  });
}
