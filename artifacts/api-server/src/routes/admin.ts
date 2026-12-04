import { Router } from "express";
import type { Request, Response, NextFunction } from "express";
import bcrypt from "bcryptjs";
import rateLimit from "express-rate-limit";
import { load as cheerioLoad } from "cheerio";
        import { getSetting, setSetting, saveAnalysisExportOnce, insertReportDelivery, countReportDeliveries } from "../lib/admin-db.js";
        import { query, withTransaction, databaseConfig } from "../lib/db.js";
import { sendMail, type MailOptions } from "../lib/mailer.js";
import { signToken, verifyToken, validatePasswordPolicy, generateTempPassword } from "../lib/admin-auth.js";
import { ensureSessionSigningSecret } from "../lib/session-secret.js";
import { sendEmail } from "../lib/admin-email.js";
import { logger } from "../lib/logger.js";
import { callLLM } from "../lib/ai-client.js";
import { checkLlmReady, resetLlmPreflightCache } from "../lib/llm-preflight.js";
import { parsePrepId } from "../lib/log-context.js";
import { getPrompt, fillTemplate, clearPromptCache } from "../lib/prompt-manager.js";
import { PROMPT_DEFAULTS_MAP } from "../lib/prompt-defaults.js";
import { SCORE_PROFILES, getScoreParams, setScoreParam, resetScoreParams } from "../lib/score-config.js";
import { randomUUID } from "node:crypto";
import { validate as isUuid } from "uuid";
import { getAnalysis } from "../lib/analysis-engine.js";
import { registerReportDeliveryRoutes } from "./report-deliveries.js";
import { registerCrawlExclusionRoutes } from "./crawl-exclusions.js";
import { registerUsageRoutes } from "./usage.js";
import { USAGE_SETTING_DEFAULTS, validateUsageSettings } from "../lib/usage-events.js";

declare module "express" {
  interface Request {
    adminUser?: { id: number; username: string; role: string };
  }
}

interface DbUser {
  id: number;
  email: string;
  username: string;
  password_hash: string;
  first_name: string;
  last_name: string;
  role: string;
  is_active: number;
  must_change_pw: number;
  created_at: string;
  created_by: number | null;
  last_login: string | null;
}

function safeUser(u: DbUser) {
  return {
    id: u.id,
    email: u.email,
    username: u.username,
    firstName: u.first_name,
    lastName: u.last_name,
    role: u.role,
    isActive: u.is_active === 1,
    mustChangePw: u.must_change_pw === 1,
    createdAt: u.created_at,
    lastLogin: u.last_login,
  };
}

const COOKIE_OPTS = {
  httpOnly: true,
  secure: false,
  sameSite: "lax" as const,
  maxAge: 8 * 60 * 60 * 1000,
  path: "/",
};

async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!await waitForSessionSigning(res)) return;
  const token = req.cookies?.gaio_admin_token;
  if (!token) { res.status(401).json({ error: "Nicht authentifiziert" }); return; }
  const payload = verifyToken(token);
  if (!payload) { res.status(401).json({ error: "Sitzung abgelaufen" }); return; }
  let user: Pick<DbUser, "id" | "username" | "role"> | undefined;
  try {
    const result = await query<Pick<DbUser, "id" | "username" | "role">>(
      "SELECT id, username, role FROM users WHERE id = $1", [payload.userId],
    );
    user = result.rows[0];
  } catch (err) {
    logger.error({ err }, "Failed to verify authenticated user");
    res.status(500).json({ error: "Anmeldung konnte nicht geprüft werden" }); return;
  }
  if (!user) {
    res.clearCookie("gaio_admin_token", { path: "/" });
    res.status(401).json({ error: "Sitzung ungültig" }); return;
  }
  req.adminUser = { id: user.id, username: user.username, role: user.role };
  next();
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (req.adminUser?.role !== "admin") { res.status(403).json({ error: "Keine Berechtigung" }); return; }
  next();
}

function requireFeature(featureId: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const role = req.adminUser?.role;
    if (role === "admin") { next(); return; }
    let allowed: unknown;
    try {
      const permissions = JSON.parse(await getSetting("permissions_json") ?? "{}");
      if (permissions && typeof permissions === "object" && !Array.isArray(permissions)) {
        allowed = permissions[featureId];
      }
    } catch {
      // Missing, malformed or unavailable permission data must never grant access.
    }
    if (role && Array.isArray(allowed) && allowed.includes(role)) { next(); return; }
    res.status(403).json({ error: "Keine Berechtigung" });
  };
}

function requireSettingsFeature(req: Request, res: Response, next: NextFunction): void | Promise<void> {
  const features: Record<string, string> = {
    ai: "ki_tool", mail: "mailserver", delivery: "versand_analyse",
  };
  const group = String(req.params.group);
  if (!Object.hasOwn(features, group)) {
    res.status(400).json({ error: "Ungültige Gruppe" }); return;
  }
  return requireFeature(features[group])(req, res, next);
}

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: "Zu viele Anmeldeversuche. Bitte warten Sie 15 Minuten." },
  standardHeaders: true,
  legacyHeaders: false,
});

const reportMailLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: { error: "Zu viele Report-Anfragen. Bitte warten Sie eine Stunde." },
  standardHeaders: true,
  legacyHeaders: false,
});

// UUIDs are resolved in this process, so serialize deliveries for their server-owned log.
const reportDeliveryLocks = new Map<number, Promise<void>>();
async function lockReportDelivery(logId: number): Promise<() => void> {
  const previous = reportDeliveryLocks.get(logId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  reportDeliveryLocks.set(logId, current);
  await previous;
  return () => {
    release();
    if (reportDeliveryLocks.get(logId) === current) reportDeliveryLocks.delete(logId);
  };
}

const adminRouter = Router();
registerReportDeliveryRoutes(adminRouter, requireAuth, requireFeature("versandprotokoll"));
registerCrawlExclusionRoutes(adminRouter, requireAuth, requireFeature("crawl_ausschluesse"));
registerUsageRoutes(adminRouter, requireAuth, requireFeature("kosten"));

interface SystemEventRow {
  id: string;
  created_at: string | Date;
  level: number;
  msg: string;
  analysis_id: string | null;
  prep_id: string | null;
  analysis_domain: string | null;
  context: Record<string, unknown> | null;
}

const SYSTEM_EVENTS_EXPORT_MAX = 5000;
const SYSTEM_EVENTS_SELECT = `SELECT system_events.id::text AS id, system_events.created_at, level, msg, analysis_id, prep_id, context,
       analysis.analysis_domain
  FROM system_events
  LEFT JOIN LATERAL (
    SELECT al.domain AS analysis_domain
    FROM analysis_log al
    WHERE al.analysis_uuid = system_events.analysis_id
    LIMIT 1
  ) analysis ON TRUE`;

function systemEventFilters(req: Request) {
  const prepId = parsePrepId(req.query.prepId);
  if (req.query.prepId !== undefined && !prepId) {
    return { error: "Ungültige prepId" } as const;
  }
  const from = typeof req.query.from === "string" && req.query.from ? req.query.from : null;
  const to = typeof req.query.to === "string" && req.query.to ? req.query.to : null;
  const toIsPlainDate = to !== null && /^\d{4}-\d{2}-\d{2}$/.test(to);
  const analysisId = typeof req.query.analysisId === "string" && req.query.analysisId
    ? req.query.analysisId
    : null;
  const rawQ = typeof req.query.q === "string" && req.query.q ? req.query.q : null;
  const escapedQ = rawQ
    ?.replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_");
  const q = escapedQ ? `%${escapedQ}%` : null;
  const requestedMinLevel = parseInt(String(req.query.minLevel ?? "40"), 10);
  const minLevel = [30, 40, 50].includes(requestedMinLevel) ? requestedMinLevel : 40;

  if (from !== null && Number.isNaN(Date.parse(from))) {
    return { error: "Ungültiges from-Datum" } as const;
  }
  if (to !== null && Number.isNaN(Date.parse(to))) {
    return { error: "Ungültiges to-Datum" } as const;
  }

  return {
    from, to, minLevel, analysisId, prepId: prepId ?? null, rawQ,
    params: [from, to, minLevel, analysisId, q, toIsPlainDate, prepId ?? null],
    where: `WHERE ($1::timestamptz IS NULL OR created_at >= $1)
      AND (
        $2::text IS NULL
        OR ($6::boolean AND created_at < $2::date + INTERVAL '1 day')
        OR (NOT $6::boolean AND created_at <= $2::timestamptz)
      )
      AND level >= $3
      AND ($4::text IS NULL OR (
        analysis_id = $4 OR (analysis_id IS NULL AND prep_id IS NOT NULL AND prep_id =
          (SELECT prep_id FROM analysis_log WHERE analysis_uuid = $4 LIMIT 1))
      ))
      AND ($7::text IS NULL OR prep_id = $7)
      AND ($5::text IS NULL OR msg ILIKE $5 ESCAPE '\\' OR context::text ILIKE $5 ESCAPE '\\')`,
  };
}

function normalizeAnalysisDomain(domain: string | null): string | null {
  if (!domain) return null;
  try {
    const value = domain.startsWith("//")
      ? `https:${domain}`
      : /^[a-z][a-z\d+.-]*:\/\//i.test(domain)
        ? domain
        : `https://${domain}`;
    return new URL(value).hostname || null;
  } catch {
    return null;
  }
}

const berlinDateTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Berlin",
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function formatBerlinTime(value: Date | string): string {
  return berlinDateTime.format(new Date(value));
}

interface CustomProviderRecord {
  id: string;
  name: string;
  api_key: string;
  base_url: string;
  model: string;
  enabled: boolean;
}

/** Split a BCC setting string (comma- or newline-separated) into clean addresses. */
function parseBccList(raw: string): string[] {
  return raw.split(/[,\n]/).map((s) => s.trim()).filter((s) => s.length > 0);
}

// ── Public endpoints (no auth required) ──────────────────────────────────────

// GET /api/admin/public/delivery-mode
adminRouter.get("/public/delivery-mode", async (_req: Request, res: Response) => {
  const raw = await getSetting("delivery_mode") ?? "download";
  res.json({ mode: raw === "mail-only" ? "mail-only" : "download" });
});

// GET /api/admin/public/theme
adminRouter.get("/public/theme", async (_req: Request, res: Response) => {
  res.json({
    primary:        await getSetting("theme_primary")         ?? "#2563eb",
    sidebarBg:      await getSetting("theme_sidebar_bg")      ?? "#1e2235",
    sidebarText:    await getSetting("theme_sidebar_text")    ?? "#94a3b8",
    accent:         await getSetting("theme_accent")          ?? "#f59e0b",
    colorblindMode: (await getSetting("theme_colorblind_mode")) === "true",
  });
});

// GET /api/public/branding
adminRouter.get("/public/branding", async (_req: Request, res: Response) => {
  const raw  = await getSetting("branding_logo_base64")  ?? "";
  const mime = await getSetting("branding_logo_mimetype") ?? "image/png";
  res.json({
    logoSrc:      raw ? `data:${mime};base64,${raw}` : "",
    logoBase64:   raw,
    logoMimetype: mime,
    footerText: await getSetting("branding_footer_text") ?? "IndustryStock.com",
    footerUrl:  await getSetting("branding_footer_url")  ?? "https://www.industrystock.com",
  });
});

// GET /api/public/contact
adminRouter.get("/public/contact", async (_req: Request, res: Response) => {
  const raw  = await getSetting("contact_photo_base64")  ?? "";
  const mime = await getSetting("contact_photo_mimetype") ?? "image/jpeg";
  res.json({
    name:       await getSetting("contact_name")        ?? "Silvio Haase",
    title:      await getSetting("contact_title")       ?? "CMO & Head of Business Development",
    company:    await getSetting("contact_company")     ?? "Deutscher Medien Verlag GmbH / IndustryStock.com",
    email:      await getSetting("contact_email")       ?? "Silvio.Haase@IndustryStock.com",
    photoSrc:   raw ? `data:${mime};base64,${raw}` : "",
    ctaText:    await getSetting("contact_cta_text")    ?? "",
    ctaSubtext: await getSetting("contact_cta_subtext") ?? "",
  });
});

// POST /api/admin/public/send-report
adminRouter.post("/public/send-report", reportMailLimiter, async (req: Request, res: Response) => {
  const {
    analysisId, recipientEmail, reportType, htmlContent, pdfBase64, filename,
    consentMarketing, consentText,
  } = (req.body ?? {}) as Record<string, unknown>;

  if (typeof analysisId !== "string" || !isUuid(analysisId)) {
    res.status(400).json({ error: "Ungültige analysisId" }); return;
  }
  const state = getAnalysis(analysisId);
  if (!state || state.logId === null) {
    res.status(404).json({ error: "Analyse nicht gefunden" }); return;
  }
  if (state.status !== "completed") {
    res.status(409).json({ error: "Analyse noch nicht abgeschlossen" }); return;
  }
  const email = typeof recipientEmail === "string" ? recipientEmail.trim() : "";
  if (!email || email.length > 254 || /[\r\n]/.test(String(recipientEmail)) || /[\s,;]/.test(email) ||
      !/^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(email)) {
    res.status(400).json({ error: "Bitte geben Sie eine einzelne gültige E-Mail-Adresse an." }); return;
  }
  if (reportType !== "html" && reportType !== "pdf") {
    res.status(400).json({ error: "reportType muss 'html' oder 'pdf' sein" }); return;
  }
  let pdfBuffer: Buffer | undefined;
  if (reportType === "pdf") {
    if (typeof pdfBase64 !== "string" || !pdfBase64) {
      res.status(400).json({ error: "pdfBase64 fehlt für Typ 'pdf'" }); return;
    }
    pdfBuffer = Buffer.from(pdfBase64, "base64");
    if (pdfBuffer.length > 7 * 1024 * 1024) {
      res.status(413).json({ error: "Der PDF-Report darf höchstens 7 MB groß sein." }); return;
    }
    if (!pdfBuffer.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
      res.status(400).json({ error: "Ungültiger PDF-Report." }); return;
    }
  }
  if (reportType === "html" && (typeof htmlContent !== "string" || !htmlContent)) {
    res.status(400).json({ error: "htmlContent fehlt für Typ 'html'" }); return;
  }
  if (htmlContent !== undefined) {
    if (typeof htmlContent !== "string") {
      res.status(400).json({ error: "htmlContent muss eine Zeichenfolge sein." }); return;
    }
    if (Buffer.byteLength(htmlContent, "utf8") > 3 * 1024 * 1024) {
      res.status(413).json({ error: "Der HTML-Report darf höchstens 3 MB groß sein." }); return;
    }
  }
  if (consentText !== undefined && (typeof consentText !== "string" || consentText.length > 1000)) {
    res.status(400).json({ error: "Der Einwilligungstext darf höchstens 1000 Zeichen enthalten." }); return;
  }

  const release = await lockReportDelivery(state.logId);
  try {
    if (await countReportDeliveries(state.logId) >= 5) {
      res.status(429).json({ error: "Für diese Analyse wurden bereits fünf Reports angefordert." }); return;
    }

    const domainStr  = state.url ?? "";
    const companyName = state.inputs?.companyName ?? null;
    const gaioScore = state.overallScore;
    const consent = consentMarketing === true;
    const today      = new Date().toLocaleDateString("de-DE");
    const safeBase   = domainStr.replace(/[^a-zA-Z0-9.-]/g, "_").slice(0, 50);
    const safeFilename = typeof filename === "string" && filename
      ? filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 150) : undefined;
    const attachments: MailOptions["attachments"] = [];

    if (pdfBuffer) {
      const pdfFile    = safeFilename ?? `GAIO-Report-${safeBase}.pdf`;
      attachments.push({ filename: pdfFile, content: pdfBuffer, contentType: "application/pdf" });
    }

    if (htmlContent && typeof htmlContent === "string") {
      const htmlFile = (safeFilename && safeFilename.endsWith(".html"))
        ? safeFilename
        : `GAIO-Report-${safeBase}.html`;
      attachments.push({ filename: htmlFile, content: htmlContent, contentType: "text/html" });
    }

    let result: Awaited<ReturnType<typeof sendMail>>;
    try {
      result = await sendMail({
        to:      email,
        subject: `GAIO Analyse-Report – ${domainStr}`,
        html:    `<p>Anbei finden Sie den angeforderten GAIO Analyse-Report für <strong>${escapeHtml(domainStr)}</strong> vom ${today}.</p>`,
        text:    `Anbei finden Sie den angeforderten GAIO Analyse-Report für ${domainStr} vom ${today}.`,
        attachments,
      });
    } catch (err) {
      result = { success: false, error: err instanceof Error ? err.message : String(err) };
    }
    const status = result.success ? (result.fallback ? "not_configured" : "sent") : "failed";
    const statusText = {
      sent: "zugestellt",
      failed: "fehlgeschlagen",
      not_configured: "kein Mailserver konfiguriert",
    }[status];

    // A separate internal notification is sent even when customer delivery failed.
    try {
      const bccList = parseBccList(await getSetting("delivery_bcc") ?? "");
      if (bccList.length > 0) {
        const timestamp = new Date().toLocaleString("de-DE", { timeZone: "Europe/Berlin" });
        const details = [
          ["Empfänger", email], ["Unternehmen", companyName ?? ""], ["Domain", domainStr],
          ["GAIO-Score", String(gaioScore ?? "")], ["Datum/Uhrzeit (Europe/Berlin)", timestamp],
          ["Report-Typ", reportType], ["Einwilligung", consent ? "Ja" : "Nein"],
          ["Kundenmail-Status", statusText],
        ];
        const notification = await sendMail({
          to: bccList.join(", "),
          subject: `Neuer Report-Abruf: ${domainStr}`,
          html: details.map(([label, value]) => `<p><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</p>`).join(""),
          text: details.map(([label, value]) => `${label}: ${value}`).join("\n"),
          attachments,
        });
        if (!notification.success) logger.warn({ error: notification.error }, "send-report: internal notification failed");
      }
    } catch (err) {
      logger.warn({ err }, "send-report: internal notification failed");
    }

    let deliveryId: number;
    try {
      deliveryId = await insertReportDelivery({
        analysisLogId: state.logId, analysisUuid: analysisId, recipientEmail: email, reportType,
        domain: state.url, companyName, gaioScore, consentMarketing: consent,
        consentText: consent && typeof consentText === "string" ? consentText : null,
        status, errorMessage: status === "failed" ? (result.error ?? "E-Mail konnte nicht gesendet werden.") : null,
      });
    } catch (err) {
      logger.error({ err }, "send-report: failed to record delivery");
      res.status(500).json({ error: "Fehler beim Speichern des Report-Abrufs." }); return;
    }
    if (status === "failed") {
      res.status(502).json({ error: "E-Mail konnte nicht gesendet werden." }); return;
    }
    res.json({ success: true, deliveryId });
  } finally {
    release();
  }
});

// ── Auth ─────────────────────────────────────────────────────────────────────

async function waitForSessionSigning(res: Response): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ensureSessionSigningSecret(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("Session signing initialization timed out")), 10_000);
      }),
    ]);
    return true;
  } catch {
    res.status(503).json({ error: "auth.session_unavailable", errorLabel: "auth.session_unavailable" });
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

async function requireSessionSigning(_req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!await waitForSessionSigning(res)) return;
  next();
}

adminRouter.post("/login", loginLimiter, requireSessionSigning, async (req: Request, res: Response) => {
  const { username, password } = req.body ?? {};
  if (!username || !password) { res.status(400).json({ error: "Benutzername und Passwort erforderlich" }); return; }

  const userResult = await query<DbUser>("SELECT * FROM users WHERE username = $1", [username]);
  const user = userResult.rows[0];
  if (!user) { res.status(401).json({ error: "Ungültige Anmeldedaten" }); return; }

  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) { res.status(401).json({ error: "Ungültige Anmeldedaten" }); return; }

  await query("UPDATE users SET last_login = NOW() WHERE id = $1", [user.id]);

  if (user.must_change_pw === 1) {
    res.json({ mustChangePw: true, user: safeUser(user) });
    return;
  }

  if (user.is_active === 0) {
    await query("UPDATE users SET is_active = 1 WHERE id = $1", [user.id]);
  }

  const token = signToken({ userId: user.id, username: user.username, role: user.role });
  res.cookie("gaio_admin_token", token, COOKIE_OPTS);
  const freshResult = await query<DbUser>("SELECT * FROM users WHERE id = $1", [user.id]);
  res.json({ user: safeUser(freshResult.rows[0]) });
});

adminRouter.post("/logout", (_req: Request, res: Response) => {
  res.clearCookie("gaio_admin_token", { path: "/" });
  res.json({ ok: true });
});

adminRouter.get("/me", requireAuth, async (req: Request, res: Response) => {
  const result = await query<DbUser>("SELECT * FROM users WHERE id = $1", [req.adminUser!.id]);
  const user = result.rows[0];
  if (!user) { res.status(404).json({ error: "Benutzer nicht gefunden" }); return; }
  res.json({ user: safeUser(user) });
});

// ── First-login password change ───────────────────────────────────────────────

adminRouter.post("/set-initial-password", requireSessionSigning, async (req: Request, res: Response) => {
  const { username, tempPassword, newPassword, confirmPassword } = req.body ?? {};
  if (!username || !tempPassword || !newPassword || !confirmPassword) {
    res.status(400).json({ error: "Alle Felder sind erforderlich" }); return;
  }
  if (newPassword !== confirmPassword) {
    res.status(400).json({ error: "Passwörter stimmen nicht überein" }); return;
  }

  const userResult = await query<DbUser>("SELECT * FROM users WHERE username = $1", [username]);
  const user = userResult.rows[0];
  if (!user || user.must_change_pw !== 1) {
    res.status(400).json({ error: "Ungültige Anfrage" }); return;
  }

  const valid = await bcrypt.compare(tempPassword, user.password_hash);
  if (!valid) { res.status(401).json({ error: "Temporäres Passwort ist falsch" }); return; }

  const policy = validatePasswordPolicy(newPassword);
  if (!policy.valid) { res.status(400).json({ error: "Passwortrichtlinie nicht erfüllt", details: policy.errors }); return; }

  const hash = await bcrypt.hash(newPassword, 12);
  await query(
    "UPDATE users SET password_hash = $1, must_change_pw = 0, is_active = 1, last_login = NOW() WHERE id = $2",
    [hash, user.id],
  );

  const token = signToken({ userId: user.id, username: user.username, role: user.role });
  res.cookie("gaio_admin_token", token, COOKIE_OPTS);
  const freshResult = await query<DbUser>("SELECT * FROM users WHERE id = $1", [user.id]);
  res.json({ user: safeUser(freshResult.rows[0]) });
});

// ── User management (admin only) ──────────────────────────────────────────────

adminRouter.get("/users", requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  const users = (await query<DbUser>("SELECT * FROM users ORDER BY created_at DESC")).rows;
  res.json({ users: users.map(safeUser) });
});

adminRouter.post("/users", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  const { firstName, lastName, email } = req.body ?? {};
  if (!firstName || !lastName || !email) {
    res.status(400).json({ error: "Vor- und Nachname sowie E-Mail sind erforderlich" }); return;
  }

  const base = (firstName[0] + lastName).replace(/[^a-zA-Z0-9]/g, "");
  let username = base;
  let n = 1;
  while ((await query("SELECT id FROM users WHERE username = $1", [username])).rows[0]) {
    username = base + n++;
  }

  const tempPassword = generateTempPassword();
  const hash = await bcrypt.hash(tempPassword, 12);
  await query(
    `INSERT INTO users (email, username, password_hash, first_name, last_name, role, is_active, must_change_pw, created_by)
     VALUES ($1, $2, $3, $4, $5, 'user', 0, 1, $6)`,
    [email, username, hash, firstName, lastName, req.adminUser!.id],
  );

  const newUserResult = await query<DbUser>("SELECT * FROM users WHERE username = $1", [username]);
  const newUser = newUserResult.rows[0];
  logger.info({ actor: req.adminUser!.username, action: "user_created", target: username }, "Admin created user");

  await sendEmail({
    to: email,
    subject: "Ihr Zugang zum GAIO Analyzer",
    text: `Guten Tag ${firstName} ${lastName},\n\nIhr Zugang zum GAIO Analyzer wurde eingerichtet.\n\nBenutzername: ${username}\nTemporäres Passwort: ${tempPassword}\n\nBitte melden Sie sich an und ändern Sie Ihr Passwort beim ersten Login.\n\nDas temporäre Passwort ist 48 Stunden gültig.`,
  });

  res.status(201).json({ user: safeUser(newUser) });
});

adminRouter.patch("/users/:id/role", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  const targetId = parseInt(String(req.params.id), 10);
  const { role } = req.body ?? {};

  if (!["admin", "user_extended", "user"].includes(role)) {
    res.status(400).json({ error: "Ungültige Rolle" }); return;
  }

  const targetResult = await query<DbUser>("SELECT * FROM users WHERE id = $1", [targetId]);
  const target = targetResult.rows[0];
  if (!target) { res.status(404).json({ error: "Benutzer nicht gefunden" }); return; }

  if (role === "admin" && target.is_active === 0) {
    res.status(400).json({ error: "Rolle 'admin' kann nur aktiven Benutzern zugewiesen werden" }); return;
  }

  if (targetId === req.adminUser!.id && role !== "admin") {
    const countResult = await query<{ c: string }>(
      "SELECT COUNT(*)::int as c FROM users WHERE role = 'admin'",
    );
    const adminCount = parseInt(String(countResult.rows[0].c), 10);
    if (adminCount <= 1) {
      res.status(400).json({ error: "Sie sind der einzige Admin und können sich nicht selbst degradieren" }); return;
    }
  }

  await query("UPDATE users SET role = $1 WHERE id = $2", [role, targetId]);
  logger.info({ actor: req.adminUser!.username, action: "role_changed", target: target.username, newRole: role }, "Admin changed role");

  const updatedResult = await query<DbUser>("SELECT * FROM users WHERE id = $1", [targetId]);
  res.json({ user: safeUser(updatedResult.rows[0]) });
});

adminRouter.delete("/users/:id", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  const targetId = parseInt(String(req.params.id), 10);
  if (targetId === req.adminUser!.id) {
    res.status(400).json({ error: "Sie können sich nicht selbst löschen" }); return;
  }

  const targetResult = await query<DbUser>("SELECT * FROM users WHERE id = $1", [targetId]);
  const target = targetResult.rows[0];
  if (!target) { res.status(404).json({ error: "Benutzer nicht gefunden" }); return; }

  await query("DELETE FROM verification_codes WHERE user_id = $1", [targetId]);
  await query("DELETE FROM users WHERE id = $1", [targetId]);
  logger.info({ actor: req.adminUser!.username, action: "user_deleted", target: target.username }, "Admin deleted user");

  res.json({ ok: true });
});

// ── Profile ───────────────────────────────────────────────────────────────────

adminRouter.get("/profile", requireAuth, async (req: Request, res: Response) => {
  const result = await query<DbUser>("SELECT * FROM users WHERE id = $1", [req.adminUser!.id]);
  const user = result.rows[0];
  if (!user) { res.status(404).json({ error: "Benutzer nicht gefunden" }); return; }
  res.json({ user: safeUser(user) });
});

adminRouter.patch("/profile", requireSessionSigning, requireAuth, async (req: Request, res: Response) => {
  const { firstName, lastName, newUsername, newEmail, currentPassword, newPassword } = req.body ?? {};
  const userId = req.adminUser!.id;

  let userResult = await query<DbUser>("SELECT * FROM users WHERE id = $1", [userId]);
  let user = userResult.rows[0];

  if (firstName || lastName) {
    const fn = firstName?.trim() || user.first_name;
    const ln = lastName?.trim() || user.last_name;
    await query("UPDATE users SET first_name = $1, last_name = $2 WHERE id = $3", [fn, ln, userId]);
    await sendEmail({ to: user.email, subject: "Ihre Daten wurden geändert – GAIO Analyzer", text: `Ihr Name wurde aktualisiert auf: ${fn} ${ln}` });
    userResult = await query<DbUser>("SELECT * FROM users WHERE id = $1", [userId]);
    user = userResult.rows[0];
  }

  if (newUsername) {
    if (!currentPassword) { res.status(400).json({ error: "Aktuelles Passwort für Benutzernamensänderung erforderlich" }); return; }
    const valid = await bcrypt.compare(currentPassword, user.password_hash);
    if (!valid) { res.status(401).json({ error: "Aktuelles Passwort ist falsch" }); return; }
    if ((await query("SELECT id FROM users WHERE username = $1 AND id != $2", [newUsername, userId])).rows[0]) {
      res.status(400).json({ error: "Benutzername bereits vergeben" }); return;
    }
    await query("UPDATE users SET username = $1 WHERE id = $2", [newUsername, userId]);
    const freshResult = await query<DbUser>("SELECT * FROM users WHERE id = $1", [userId]);
    const freshUser = freshResult.rows[0];
    const token = signToken({ userId, username: newUsername, role: freshUser.role });
    res.cookie("gaio_admin_token", token, COOKIE_OPTS);
    user = freshUser;
  }

  if (newPassword) {
    if (!currentPassword) { res.status(400).json({ error: "Aktuelles Passwort erforderlich" }); return; }
    const freshResult = await query<DbUser>("SELECT * FROM users WHERE id = $1", [userId]);
    const freshUser = freshResult.rows[0];
    const valid = await bcrypt.compare(currentPassword, freshUser.password_hash);
    if (!valid) { res.status(401).json({ error: "Aktuelles Passwort ist falsch" }); return; }
    const policy = validatePasswordPolicy(newPassword);
    if (!policy.valid) { res.status(400).json({ error: "Passwortrichtlinie nicht erfüllt", details: policy.errors }); return; }
    const hash = await bcrypt.hash(newPassword, 12);
    await query("UPDATE users SET password_hash = $1 WHERE id = $2", [hash, userId]);
    await sendEmail({ to: user.email, subject: "Ihr Passwort wurde geändert – GAIO Analyzer", text: "Ihr Passwort wurde erfolgreich geändert. Falls Sie diese Änderung nicht beantragt haben, kontaktieren Sie uns sofort." });
    userResult = await query<DbUser>("SELECT * FROM users WHERE id = $1", [userId]);
    user = userResult.rows[0];
  }

  if (newEmail) {
    if ((await query("SELECT id FROM users WHERE email = $1 AND id != $2", [newEmail, userId])).rows[0]) {
      res.status(400).json({ error: "E-Mail bereits vergeben" }); return;
    }
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    await query(
      "INSERT INTO verification_codes (user_id, code, purpose, new_value, expires_at) VALUES ($1, $2, 'email_change', $3, $4)",
      [userId, code, newEmail, expiresAt],
    );
    await sendEmail({
      to: user.email,
      subject: "Ihr Bestätigungscode – GAIO Analyzer",
      text: `Ihr Bestätigungscode lautet:\n\n${code}\n\nDieser Code ist 15 Minuten gültig.\nFalls Sie diese Änderung nicht beantragt haben, ignorieren Sie diese E-Mail.`,
    });
    res.json({ requiresVerification: true, code }); return;
  }

  const updatedResult = await query<DbUser>("SELECT * FROM users WHERE id = $1", [userId]);
  res.json({ user: safeUser(updatedResult.rows[0]) });
});

adminRouter.post("/verify-code", requireAuth, async (req: Request, res: Response) => {
  const { code, purpose } = req.body ?? {};
  const userId = req.adminUser!.id;

  const recordResult = await query<{ id: number; new_value: string | null }>(`
    SELECT id, new_value FROM verification_codes
    WHERE user_id = $1 AND code = $2 AND purpose = $3 AND used = 0 AND expires_at > CURRENT_TIMESTAMP
    ORDER BY created_at DESC LIMIT 1
  `, [userId, code, purpose]);
  const record = recordResult.rows[0];

  if (!record) { res.status(400).json({ error: "Ungültiger oder abgelaufener Code" }); return; }

  await query("UPDATE verification_codes SET used = 1 WHERE id = $1", [record.id]);

  if (purpose === "email_change" && record.new_value) {
    await query("UPDATE users SET email = $1 WHERE id = $2", [record.new_value, userId]);
  }

  const updatedResult = await query<DbUser>("SELECT * FROM users WHERE id = $1", [userId]);
  res.json({ user: safeUser(updatedResult.rows[0]) });
});

// ── Analysis log ──────────────────────────────────────────────────────────────

interface AnalysisLogRow {
  id: number;
  analysis_uuid: string | null;
  prep_id: string | null;
  llm_provider: string | null;
  llm_model: string | null;
  usage_json: unknown;
  domain: string;
  company_name: string | null;
  triggered_by: string | null;
  gaio_score: number | null;
  scores_json: string | null;
  pages_crawled: number | null;
  status: string;
  error_message: string | null;
  started_at: string;
  completed_at: string | null;
  html_export_id: number | null;
}

function escapeHtml(value: string): string {
  const entities: Record<string, string> = {
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  };
  return value.replace(/[&<>"']/g, char => entities[char]);
}

// POST /api/admin/analysis-log/auto-export — anonymous, bound to a finished server analysis
adminRouter.post("/analysis-log/auto-export", async (req: Request, res: Response) => {
  const { analysisId, htmlContent } = req.body ?? {};

  if (typeof analysisId !== "string" || !isUuid(analysisId)) {
    res.status(400).json({ error: "Ungültige analysisId" }); return;
  }
  if (typeof htmlContent !== "string") {
    res.status(400).json({ error: "htmlContent fehlt" }); return;
  }

  const state = getAnalysis(analysisId);
  if (!state || state.logId === null) {
    res.status(404).json({ error: "Analyse nicht gefunden" }); return;
  }
  if (state.status !== "completed" && state.status !== "failed") {
    res.status(409).json({ error: "Analyse noch nicht abgeschlossen" }); return;
  }

  const targetLogId = state.logId;
  const domainStr = String(state.url ?? "");
  try {
    const exportId = await saveAnalysisExportOnce(targetLogId, htmlContent);
    if (exportId === null) {
      res.json({ skipped: true, logId: targetLogId }); return;
    }
    res.json({ exportId, logId: targetLogId });
  } catch (err) {
    logger.error({ err }, "Failed to save auto-export");
    res.status(500).json({ error: "Fehler beim Speichern" }); return;
  }

  // Only a fresh export reaches this BCC path.
  {
    const bccList = parseBccList(await getSetting("delivery_bcc") ?? "");
    if (bccList.length > 0) {
      const today    = new Date().toLocaleDateString("de-DE");
      const safeBase = domainStr.replace(/[^a-zA-Z0-9.-]/g, "_").slice(0, 50);
      sendMail({
        to:      bccList.join(", "),
        subject: `[BCC] GAIO Analyse-Report – ${domainStr} (${today})`,
        html:    `<p>Automatische Kopie: GAIO Analyse-Report für <strong>${escapeHtml(domainStr)}</strong> vom ${today}.</p>`,
        text:    `Automatische Kopie: GAIO Analyse-Report für ${domainStr} vom ${today}.`,
        attachments: [{ filename: `GAIO-Report-${safeBase}.html`, content: htmlContent, contentType: "text/html" }],
      }).catch((err: unknown) => logger.warn({ err }, "auto-export BCC send failed"));
    }
  }
});

// GET /api/admin/analysis-log — admin only, paginated
adminRouter.get("/analysis-log", requireAuth, requireFeature("analyseprotokoll"), async (req: Request, res: Response) => {
  const page   = Math.max(1, parseInt(String(req.query.page  ?? "1"),  10) || 1);
  const limit  = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? "25"), 10) || 25));
  const offset = (page - 1) * limit;
  const statusParam = typeof req.query.status === "string" && req.query.status ? req.query.status : null;
  const searchParam = typeof req.query.search === "string" && req.query.search ? `%${req.query.search}%` : null;

  const totalResult = await query<{ c: string }>(`
    SELECT COUNT(*)::int as c FROM analysis_log al
    WHERE ($1::text IS NULL OR al.status = $1)
      AND ($2::text IS NULL OR al.domain LIKE $2 OR al.company_name LIKE $2)
  `, [statusParam, searchParam]);
  const total = parseInt(String(totalResult.rows[0].c), 10);

  const rows = (await query<AnalysisLogRow & { has_html_export: number }>(`
    SELECT al.id, al.analysis_uuid, al.prep_id, al.llm_provider, al.llm_model, al.usage_json, al.domain, al.company_name, al.gaio_score, al.scores_json,
           al.pages_crawled, al.status, al.triggered_by, al.error_message,
           al.html_export_id,
           TO_CHAR(al.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
           TO_CHAR(al.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS completed_at,
           CASE WHEN ae.id IS NOT NULL THEN 1 ELSE 0 END as has_html_export
     FROM analysis_log al
     LEFT JOIN analysis_exports ae ON ae.id = al.html_export_id
     WHERE ($1::text IS NULL OR al.status = $1)
       AND ($2::text IS NULL OR al.domain LIKE $2 OR al.company_name LIKE $2)
     ORDER BY al.started_at DESC
     LIMIT $3 OFFSET $4
  `, [statusParam, searchParam, limit, offset])).rows;

  const storageResult = await query<{ total_kb: string }>(
    "SELECT COALESCE(SUM(LENGTH(html_content)) / 1024, 0)::int as total_kb FROM analysis_exports",
  );
  const storageTotalKb = parseInt(String(storageResult.rows[0].total_kb ?? "0"), 10);

  const items = rows.map(r => ({
    id: r.id,
    analysisUuid: r.analysis_uuid,
    prepId: r.prep_id,
    llmProvider: r.llm_provider,
    llmModel: r.llm_model,
    usage: r.usage_json ?? null,
    domain: r.domain,
    companyName: r.company_name,
    triggeredBy: r.triggered_by,
    gaioScore: r.gaio_score,
    scoresJson: r.scores_json,
    pagesCrawled: r.pages_crawled,
    status: r.status,
    errorMessage: r.error_message,
    startedAt: r.started_at,
    completedAt: r.completed_at,
    hasHtmlExport: r.has_html_export === 1,
  }));

  res.json({ items, total, page, pages: Math.ceil(total / limit), storageTotalKb });
});

// GET /api/admin/system-events — admin only, cursor-paginated
adminRouter.get("/system-events", requireAuth, requireFeature("systemprotokoll"), async (req: Request, res: Response) => {
  try {
    const filters = systemEventFilters(req);
    if ("error" in filters) {
      res.status(400).json({ error: filters.error }); return;
    }
    const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit ?? "100"), 10) || 100));
    const beforeIdRaw = typeof req.query.beforeId === "string" ? req.query.beforeId : "";
    const beforeId = /^\d+$/.test(beforeIdRaw) ? beforeIdRaw : null;

    const rows = (await query<SystemEventRow>(
      `${SYSTEM_EVENTS_SELECT}
        ${filters.where}
         AND ($8::bigint IS NULL OR system_events.id < $8)
       ORDER BY system_events.id DESC
        LIMIT $9`,
       [...filters.params, beforeId, limit + 1],
    )).rows;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const events = pageRows.map((row) => ({
      id: row.id,
      createdAt: row.created_at,
      level: row.level,
      msg: row.msg,
      analysisId: row.analysis_id,
      prepId: row.prep_id,
      analysisDomain: normalizeAnalysisDomain(row.analysis_domain),
      context: row.context,
    }));
    res.json({
      events,
      nextBeforeId: hasMore ? pageRows.at(-1)?.id ?? null : null,
    });
  } catch (err) {
    logger.warn({ err }, "system-events query failed");
    res.status(500).json({ error: "Systemprotokoll konnte nicht geladen werden" });
  }
});

// GET /api/admin/system-events/export — admin only, oldest first
adminRouter.get("/system-events/export", requireAuth, requireFeature("systemprotokoll"), async (req: Request, res: Response) => {
  try {
    const filters = systemEventFilters(req);
    if ("error" in filters) {
      res.status(400).json({ error: filters.error }); return;
    }

    const rows = (await query<SystemEventRow>(
      `${SYSTEM_EVENTS_SELECT}
        ${filters.where}
        ORDER BY system_events.id DESC
        LIMIT $8`,
      [...filters.params, SYSTEM_EVENTS_EXPORT_MAX + 1],
    )).rows;
    const truncated = rows.length > SYSTEM_EVENTS_EXPORT_MAX;
    const newest = truncated ? rows.slice(0, SYSTEM_EVENTS_EXPORT_MAX) : rows;
    const exportedAt = formatBerlinTime(new Date());
    const safeId = filters.analysisId?.slice(0, 8).toLowerCase().replace(/[^a-z0-9-]/g, "");
    const filename = `systemprotokoll_${safeId ? `${safeId}_` : ""}${exportedAt.slice(0, 16).replace(" ", "_").replace(":", "-")}.json`;
    const events = newest.reverse().map((row) => ({
      id: row.id,
      time: formatBerlinTime(row.created_at),
      timeUtc: new Date(row.created_at).toISOString(),
      level: row.level,
      levelName: ({ 30: "info", 40: "warn", 50: "error", 60: "fatal" } as Record<number, string>)[row.level] ?? String(row.level),
      message: row.msg,
      analysisId: row.analysis_id,
      prepId: row.prep_id,
      domain: normalizeAnalysisDomain(row.analysis_domain),
      details: row.context,
    }));

    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(JSON.stringify({
      exportedAt,
      timeZone: "Europe/Berlin",
      filter: {
        from: filters.from,
        to: filters.to,
        minLevel: filters.minLevel,
        analysisId: filters.analysisId,
        prepId: filters.prepId,
        q: filters.rawQ,
      },
      order: "oldest first",
      maxEntries: SYSTEM_EVENTS_EXPORT_MAX,
      count: events.length,
      truncated,
      events,
    }, null, 2));
  } catch (err) {
    logger.warn({ err }, "system-events export failed");
    res.status(500).json({ error: "Systemprotokoll konnte nicht exportiert werden" });
  }
});

// GET /api/admin/analysis-log/:id/export — admin only
adminRouter.get("/analysis-log/:id/export", requireAuth, requireFeature("analyseprotokoll"), async (req: Request, res: Response) => {
  const logId = parseInt(String(req.params.id), 10);
  if (isNaN(logId)) { res.status(400).json({ error: "Ungültige ID" }); return; }

  const result = await query<{ html_content: string; domain: string; started_at: string }>(
    "SELECT ae.html_content, al.domain, al.started_at FROM analysis_exports ae JOIN analysis_log al ON al.id = ae.analysis_id WHERE al.id = $1",
    [logId],
  );
  const row = result.rows[0];

  if (!row) { res.status(404).json({ error: "Kein HTML-Export vorhanden" }); return; }

  const date = String(row.started_at).slice(0, 10).replace(/-/g, "");
  const safeDomain = row.domain.replace(/[^a-zA-Z0-9.-]/g, "_").slice(0, 50);
  const filename = `GAIO-${safeDomain}-${date}.html`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(row.html_content);
});

// DELETE /api/admin/analysis-log/:id — admin only
adminRouter.delete("/analysis-log/:id", requireAuth, requireFeature("analyseprotokoll"), async (req: Request, res: Response) => {
  const logId = parseInt(String(req.params.id), 10);
  if (isNaN(logId)) { res.status(400).json({ error: "Ungültige ID" }); return; }

  const entry = (await query<{ id: number }>("SELECT id FROM analysis_log WHERE id = $1", [logId])).rows[0];
  if (!entry) { res.status(404).json({ error: "Eintrag nicht gefunden" }); return; }

  try {
    await withTransaction(async client => {
      await client.query("DELETE FROM analysis_exports WHERE analysis_id = $1", [logId]);
      await client.query("DELETE FROM analysis_log WHERE id = $1", [logId]);
    });
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "Failed to delete analysis log entry");
    res.status(500).json({ error: "Fehler beim Löschen" });
  }
});

// POST /api/admin/angebot/generate — admin only
adminRouter.post("/angebot/generate", requireAuth, requireFeature("angebots_creator"), async (req: Request, res: Response) => {
  interface UploadRec { finding: string; fix: string; }
  interface UploadBody {
    fromUpload: true;
    domain: string;
    companyName?: string;
    exportDate?: string;
    gaioScore: number;
    scores: Record<string, number | null>;
    recommendations: {
      kritisch:    UploadRec[];
      hoherHebel:  UploadRec[];
      nachgeordnet: UploadRec[];
    };
  }
  interface ProtocolBody { analysisId?: unknown; fromUpload?: false; }
  const body = req.body as UploadBody | ProtocolBody;

  let domain: string;
  let companyName: string | null;
  let exportDate: string | null;
  let gaioScore: number | null;
  let scores: Record<string, number | null>;
  let kritisch:    { finding: string; fix: string }[];
  let hoherHebel:  { finding: string; fix: string }[];
  let nachgeordnet:{ finding: string; fix: string }[];

  if (body.fromUpload === true) {
    const ub = body as UploadBody;
    if (!ub.domain || ub.gaioScore === undefined || !ub.scores) {
      res.status(400).json({ error: "Unvollständige Upload-Daten" }); return;
    }
    domain      = ub.domain;
    companyName = ub.companyName ?? null;
    exportDate  = ub.exportDate ?? null;
    gaioScore   = ub.gaioScore;
    scores      = ub.scores;
    kritisch    = ub.recommendations?.kritisch    ?? [];
    hoherHebel  = ub.recommendations?.hoherHebel  ?? [];
    nachgeordnet = ub.recommendations?.nachgeordnet ?? [];
  } else {
    const pb = body as ProtocolBody;
    const id = typeof pb.analysisId === "number" ? pb.analysisId : parseInt(String(pb.analysisId ?? ""), 10);
    if (!id || isNaN(id)) { res.status(400).json({ error: "analysisId fehlt" }); return; }

    type LogRow = {
      id: number; domain: string; company_name: string | null; gaio_score: number | null;
      completed_at: string | null; scores_json: string | null; html_export_id: number | null;
    };
    const logResult = await query<LogRow>(
      "SELECT id, domain, company_name, gaio_score, completed_at, scores_json, html_export_id FROM analysis_log WHERE id = $1",
      [id],
    );
    const log = logResult.rows[0];
    if (!log) { res.status(404).json({ error: "Analyse nicht gefunden" }); return; }

    let htmlContent = "";
    if (log.html_export_id) {
      const expResult = await query<{ html_content: string }>(
        "SELECT html_content FROM analysis_exports WHERE id = $1",
        [log.html_export_id],
      );
      if (expResult.rows[0]) htmlContent = expResult.rows[0].html_content;
    }

    domain      = log.domain;
    companyName = log.company_name;
    exportDate  = log.completed_at;
    gaioScore   = log.gaio_score;
    scores      = {};
    try { scores = JSON.parse(log.scores_json ?? "{}") as Record<string, number | null>; } catch { /* ignore */ }

    kritisch    = [];
    hoherHebel  = [];
    nachgeordnet = [];

    if (htmlContent) {
      const $ = cheerioLoad(htmlContent);
      $(".rec").each((_i, el) => {
        const style   = $(el).attr("style") ?? "";
        const finding = $(el).find(".finding").first().text().trim();
        const fix     = $(el).find(".fix").first().text().trim();
        if (!finding && !fix) return;
        if      (style.includes("#ef4444")) kritisch.push({ finding, fix });
        else if (style.includes("#f59e0b")) hoherHebel.push({ finding, fix });
        else                                nachgeordnet.push({ finding, fix });
      });
    }
  }

  const sc = (k: string) => { const v = scores[k]; return (v !== undefined && v !== null) ? String(Math.round(v)) : "–"; };
  const fmtNamed = (arr: { finding: string; fix: string }[], prefix: string) =>
    arr.length
      ? arr.map((r, i) => `${prefix}${i + 1}: ${r.finding} → ${r.fix}`).join("\n")
      : "– keine –";

  const angebotTemplate = await getPrompt("angebot-creator");
  const prompt = fillTemplate(angebotTemplate, {
    COMPANY_NAME: companyName ?? domain,
    DOMAIN: domain,
    EXPORT_DATE: exportDate ? String(exportDate).slice(0, 10) : "–",
    GAIO_SCORE: gaioScore !== null ? String(gaioScore) : "–",
    TECH_SEO: sc("technicalSeo"),
    SCHEMA_ORG: sc("schemaOrg"),
    HEADINGS: sc("headingStructure"),
    CONTENT: sc("contentRelevance"),
    FAQ_SCORE: sc("faqQuality"),
    LLM: sc("llmDiscoverability"),
    MASSNAHMEN_KRITISCH: fmtNamed(kritisch, "K"),
    MASSNAHMEN_HOHER_HEBEL: fmtNamed(hoherHebel, "H"),
    MASSNAHMEN_NACHGEORDNET: fmtNamed(nachgeordnet, "N"),
  });

  try {
    const rawHtml = await callLLM(prompt, 6000, 0, { module: "offer-creator" });
    let html = rawHtml.trim();
    html = html.replace(/^```html\s*/i, "").replace(/^```\s*/i, "").replace(/\s*```\s*$/, "");
    html = html.replace(/<hr\s*\/?>/gi, "<hr><br>");
    html = html.replace(/☐/g, "[ ]");
    html = html.replace(/&#9744;/g, "[ ]");
    html = html.replace(/\u2610/g, "[ ]");
    html = html.trim();
    res.json({ html, companyName: companyName ?? domain, domain });
  } catch (err) {
    logger.error({ err }, "Angebot generation failed");
    res.status(500).json({ error: "KI-Generierung fehlgeschlagen" });
  }
});

// ── Settings helpers ──────────────────────────────────────────────────────────

const SETTINGS_GROUPS: Record<string, string[]> = {
  ai:       ["ai_provider","ai_model_claude","ai_api_key_claude","ai_model_openai","ai_api_key_openai","ai_api_key_perplexity","ai_model_perplexity","ai_api_key_gemini","ai_model_gemini","ai_custom_providers","ai_key_valid_until","competitor_source","search_provider","search_api_key","ai_prices","search_plan","search_included_credits","search_monthly_price_usd","search_credit_price_usd"],
  mail:     ["mail_host","mail_port","mail_secure","mail_user","mail_password","mail_from_name","mail_from_address"],
  delivery: ["delivery_mode","delivery_bcc","delivery_require_email"],
};

const SECRET_KEYS = new Set(["ai_api_key_claude","ai_api_key_openai","ai_api_key_perplexity","ai_api_key_gemini","search_api_key","mail_password"]);

function maskSecret(value: string): string {
  if (!value) return "";
  return "••••••••" + value.slice(-4);
}

function isPlaceholder(value: string): boolean {
  return value.includes("••••••••");
}

function buildDataUrl(raw: string, mime: string): string {
  return raw ? `data:${mime};base64,${raw}` : "";
}

function stripDataUrl(value: string): { raw: string; mime: string } {
  if (value.startsWith("data:")) {
    const m = /^data:([^;]+);base64,(.+)$/s.exec(value);
    if (m) return { raw: m[2], mime: m[1] };
    return { raw: "", mime: "" };
  }
  return { raw: value, mime: "" };
}

const MAX_B64_CHARS = Math.ceil(500 * 1024 * (4 / 3));

// GET /api/admin/settings/theme
adminRouter.get("/settings/theme", requireAuth, requireFeature("erscheinungsbild"), async (_req: Request, res: Response) => {
  res.json({
    theme_primary:         await getSetting("theme_primary")         ?? "#2563eb",
    theme_sidebar_bg:      await getSetting("theme_sidebar_bg")      ?? "#1e2235",
    theme_sidebar_text:    await getSetting("theme_sidebar_text")    ?? "#94a3b8",
    theme_accent:          await getSetting("theme_accent")          ?? "#f59e0b",
    theme_colorblind_mode: await getSetting("theme_colorblind_mode") ?? "false",
  });
});

// GET /api/admin/settings/branding
adminRouter.get("/settings/branding", requireAuth, requireFeature("erscheinungsbild"), async (_req: Request, res: Response) => {
  res.json({
    branding_logo_base64:   buildDataUrl(await getSetting("branding_logo_base64") ?? "", await getSetting("branding_logo_mimetype") ?? "image/png"),
    branding_logo_mimetype: await getSetting("branding_logo_mimetype") ?? "image/png",
    branding_footer_text:   await getSetting("branding_footer_text")   ?? "IndustryStock.com",
    branding_footer_url:    await getSetting("branding_footer_url")    ?? "https://www.industrystock.com",
  });
});

// PATCH /api/admin/settings/branding
adminRouter.patch("/settings/branding", requireAuth, requireFeature("erscheinungsbild"), async (req: Request, res: Response) => {
  const body = req.body as Record<string, string>;
  if ("branding_logo_base64" in body) {
    const { raw, mime } = stripDataUrl(String(body.branding_logo_base64 ?? ""));
    if (raw && raw.length > MAX_B64_CHARS) {
      res.status(413).json({ error: "Logo zu groß. Maximal 500 KB erlaubt." }); return;
    }
    await setSetting("branding_logo_base64", raw);
    if (mime) await setSetting("branding_logo_mimetype", mime);
  }
  if ("branding_logo_mimetype" in body && body.branding_logo_mimetype) {
    await setSetting("branding_logo_mimetype", String(body.branding_logo_mimetype));
  }
  if ("branding_footer_text" in body) await setSetting("branding_footer_text", String(body.branding_footer_text ?? ""));
  if ("branding_footer_url" in body)  await setSetting("branding_footer_url",  String(body.branding_footer_url  ?? ""));
  const THEME_KEYS = ["theme_primary", "theme_sidebar_bg", "theme_sidebar_text", "theme_accent", "theme_colorblind_mode"] as const;
  for (const k of THEME_KEYS) {
    if (k in body) await setSetting(k, String((body as Record<string, string>)[k] ?? ""));
  }
  res.json({ success: true });
});

// GET /api/admin/settings/contact
adminRouter.get("/settings/contact", requireAuth, requireFeature("kontakt_daten"), async (_req: Request, res: Response) => {
  res.json({
    contact_name:           await getSetting("contact_name")           ?? "Silvio Haase",
    contact_title:          await getSetting("contact_title")          ?? "CMO & Head of Business Development",
    contact_company:        await getSetting("contact_company")        ?? "Deutscher Medien Verlag GmbH / IndustryStock.com",
    contact_email:          await getSetting("contact_email")          ?? "Silvio.Haase@IndustryStock.com",
    contact_photo_base64:   buildDataUrl(await getSetting("contact_photo_base64") ?? "", await getSetting("contact_photo_mimetype") ?? "image/jpeg"),
    contact_photo_mimetype: await getSetting("contact_photo_mimetype") ?? "image/jpeg",
    contact_cta_text:       await getSetting("contact_cta_text")       ?? "",
    contact_cta_subtext:    await getSetting("contact_cta_subtext")    ?? "",
  });
});

// PATCH /api/admin/settings/contact
adminRouter.patch("/settings/contact", requireAuth, requireFeature("kontakt_daten"), async (req: Request, res: Response) => {
  const body = req.body as Record<string, string>;
  const textFields = ["contact_name","contact_title","contact_company","contact_email","contact_cta_text","contact_cta_subtext"] as const;
  for (const f of textFields) {
    if (f in body) await setSetting(f, String(body[f] ?? ""));
  }
  if ("contact_photo_base64" in body) {
    const { raw, mime } = stripDataUrl(String(body.contact_photo_base64 ?? ""));
    if (raw && raw.length > MAX_B64_CHARS) {
      res.status(413).json({ error: "Foto zu groß. Maximal 500 KB erlaubt." }); return;
    }
    await setSetting("contact_photo_base64", raw);
    if (mime) await setSetting("contact_photo_mimetype", mime);
  }
  if ("contact_photo_mimetype" in body && body.contact_photo_mimetype) {
    await setSetting("contact_photo_mimetype", String(body.contact_photo_mimetype));
  }
  res.json({ success: true });
});

// GET /api/admin/settings/permissions
adminRouter.get("/settings/permissions", requireAuth, async (_req: Request, res: Response) => {
  const raw = await getSetting("permissions_json") ?? "{}";
  try { res.json(JSON.parse(raw)); } catch { res.json({}); }
});

// PATCH /api/admin/settings/permissions
adminRouter.patch("/settings/permissions", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const permissions = { ...req.body, nutzerverwaltung: ["admin"], rechtemanagement: ["admin"] };
    await setSetting("permissions_json", JSON.stringify(permissions));
    res.json({ success: true });
  } catch {
    res.status(400).json({ error: "Ungültige Berechtigungen" });
  }
});

// GET /api/admin/settings/ai-status
adminRouter.get("/settings/ai-status", requireAuth, requireFeature("ki_tool"), async (_req: Request, res: Response) => {
  const provider = await getSetting("ai_provider") ?? "claude";
  const hasApiKey = {
    claude:     (await getSetting("ai_api_key_claude")     ?? "") !== "",
    openai:     (await getSetting("ai_api_key_openai")     ?? "") !== "",
    perplexity: (await getSetting("ai_api_key_perplexity") ?? "") !== "",
    gemini:     (await getSetting("ai_api_key_gemini")     ?? "") !== "",
  };
  const keyLast4: Record<string, string | null> = {};
  for (const builtin of ["claude", "openai", "perplexity", "gemini"]) {
    const key = await getSetting(`ai_api_key_${builtin}`) ?? "";
    keyLast4[builtin] = key.length >= 12 ? key.slice(-4) : null;
  }
  const keyOrganizationId = await getSetting("ai_key_org_id") || null;
  const lastRow = (await query<{ completed_at: string }>(
    "SELECT completed_at FROM analysis_log WHERE status='completed' ORDER BY completed_at DESC LIMIT 1",
  )).rows[0];
  const keyValidUntil = await getSetting("ai_key_valid_until") || null;
  const todayUtc = new Date().toISOString().slice(0, 10);
  const keyDaysLeft = keyValidUntil
    ? Math.round((Date.parse(`${keyValidUntil}T00:00:00Z`) - Date.parse(`${todayUtc}T00:00:00Z`)) / 86_400_000)
    : null;
  res.json({ provider, hasApiKey, lastCompletedAt: lastRow?.completed_at ?? null, keyValidUntil, keyDaysLeft,
    keyLast4, keyOrganizationId });
});

// POST /api/admin/settings/ai-test
adminRouter.post("/settings/ai-test", requireAuth, requireFeature("ki_tool"), async (_req: Request, res: Response) => {
  res.json(await checkLlmReady({ force: true }));
});

// POST /api/admin/settings/test-mail
adminRouter.post("/settings/test-mail", requireAuth, requireFeature("mailserver"), async (req: Request, res: Response) => {
  const userResult = await query<{ email: string }>("SELECT email FROM users WHERE id = $1", [req.adminUser!.id]);
  const to = userResult.rows[0]?.email ?? await getSetting("mail_from_address") ?? "";
  if (!to) { res.status(400).json({ success: false, error: "Keine E-Mail-Adresse gefunden" }); return; }

  const result = await sendMail({
    to,
    subject: "GAIO Analyzer — Mailserver-Test",
    text:    "Der Mailserver ist korrekt konfiguriert.",
  });
  res.json(result);
});

// ── Database settings ─────────────────────────────────────────────────────────

async function testDbConnection(): Promise<{ ok: boolean; ms: number }> {
  const start = Date.now();
  try {
    await query("SELECT 1");
    return { ok: true, ms: Date.now() - start };
  } catch {
    // Database errors may contain credentials or connection strings. Do not expose them.
    return { ok: false, ms: Date.now() - start };
  }
}

// GET /api/admin/settings/database
adminRouter.get("/settings/database", requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const parsed = new URL(databaseConfig.url);
    const result = await testDbConnection();
    res.json({
      source: databaseConfig.source,
      host: parsed.hostname,
      port: Number(parsed.port || 5432),
      database: decodeURIComponent(parsed.pathname.replace(/^\//, "")),
      user: decodeURIComponent(parsed.username),
      sslmode: parsed.searchParams.get("sslmode"),
      connected: result.ok,
      latencyMs: result.ms,
    });
  } catch {
    res.status(503).json({ error: "mail.db_status_error", errorLabel: "mail.db_status_error" });
  }
});

// POST /api/admin/settings/database/test
adminRouter.post("/settings/database/test", requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  const result = await testDbConnection();
  res.json(result);
});

// GET /api/admin/settings/:group
adminRouter.get("/settings/:group", requireAuth, requireSettingsFeature, async (req: Request, res: Response) => {
  const group = String(req.params.group);
  const keys = SETTINGS_GROUPS[group];
  if (!keys) { res.status(400).json({ error: "Ungültige Gruppe" }); return; }

  const result: Record<string, string> = {};
  for (const key of keys) {
    const raw = await getSetting(key) ?? USAGE_SETTING_DEFAULTS[key] ?? (key === "competitor_source" ? "ai" : key === "search_provider" ? "tavily" : "");
    if (key === "ai_custom_providers") {
      try {
        const providers = JSON.parse(raw || "[]") as CustomProviderRecord[];
        result[key] = JSON.stringify(providers.map(p => ({ ...p, api_key: maskSecret(p.api_key) })));
      } catch { result[key] = "[]"; }
    } else {
      result[key] = SECRET_KEYS.has(key) ? maskSecret(raw) : raw;
    }
  }
  res.json(result);
});

// PATCH /api/admin/settings/:group
adminRouter.patch("/settings/:group", requireAuth, requireSettingsFeature, async (req: Request, res: Response) => {
  const group = String(req.params.group);
  const keys = SETTINGS_GROUPS[group];
  if (!keys) { res.status(400).json({ error: "Ungültige Gruppe" }); return; }

  const body = req.body as Record<string, string>;
  if (group === "ai") {
    const error = validateUsageSettings(body);
    if (error) { res.status(400).json({ error }); return; }
  }
  if (group === "ai" && "ai_key_valid_until" in body) {
    const date = body.ai_key_valid_until;
    if (typeof date !== "string" || (date !== "" &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`)) ||
        new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date))) {
      res.status(400).json({ error: "Ungültiges Ablaufdatum" }); return;
    }
  }
  const activeProvider = group === "ai" ? (await getSetting("ai_provider") ?? "claude") : "";
  let activeKeyChanged = false;
  let providerChanged = false;
  for (const [key, value] of Object.entries(body)) {
    if (!keys.includes(key)) continue;
    if (key === "competitor_source" && value !== "ai" && value !== "search") {
      res.status(400).json({ error: "Ungültige Wettbewerber-Quelle" }); return;
    }
    if (key === "search_provider" && value !== "tavily") {
      res.status(400).json({ error: "Ungültiger Suchanbieter" }); return;
    }
    if (key === "ai_custom_providers") {
      try {
        const incoming = JSON.parse(String(value)) as CustomProviderRecord[];
        const stored = JSON.parse(await getSetting("ai_custom_providers") || "[]") as CustomProviderRecord[];
        const merged = incoming.map(p => {
          if (isPlaceholder(p.api_key)) {
            const existing = stored.find(s => s.id === p.id);
            return { ...p, api_key: existing?.api_key ?? "" };
          }
          return p;
        });
        await setSetting(key, JSON.stringify(merged));
        if (stored.some(p => p.id === activeProvider) || merged.some(p => p.id === activeProvider)) {
          activeKeyChanged ||= stored.find(p => p.id === activeProvider)?.api_key
            !== merged.find(p => p.id === activeProvider)?.api_key;
        }
      } catch { /* ignore invalid JSON */ }
    } else if (SECRET_KEYS.has(key) && (value === "" || isPlaceholder(String(value)))) {
      continue;
    } else {
      if (key === "ai_provider") providerChanged = String(value) !== activeProvider;
      if (key === `ai_api_key_${activeProvider}`) {
        activeKeyChanged ||= String(value) !== (await getSetting(key) ?? "");
      }
      await setSetting(key, key === "ai_prices" && typeof value === "object" ? JSON.stringify(value) : String(value));
    }
  }
  if (group === "ai") {
    if (providerChanged || activeKeyChanged) {
      await setSetting("ai_key_valid_until", "");
      await setSetting("ai_key_org_id", "");
    }
    resetLlmPreflightCache();
  }
  res.json({ success: true });
});

// POST /api/admin/analysis/:id/send-email
adminRouter.post("/analysis/:id/send-email", requireAuth, requireFeature("analyseprotokoll"), async (req: Request, res: Response) => {
  const logId = parseInt(String(req.params.id), 10);
  if (isNaN(logId)) { res.status(400).json({ error: "Ungültige ID" }); return; }

  const { recipientEmail } = req.body as { recipientEmail?: string };
  if (!recipientEmail) { res.status(400).json({ error: "recipientEmail fehlt" }); return; }

  const exportResult = await query<{ html_content: string }>(
    "SELECT html_content FROM analysis_exports WHERE analysis_id = $1 ORDER BY id DESC LIMIT 1",
    [logId],
  );
  if (!exportResult.rows[0]) { res.status(404).json({ error: "Kein HTML-Export vorhanden" }); return; }

  const logResult = await query<{ domain: string }>("SELECT domain FROM analysis_log WHERE id = $1", [logId]);
  const domain = logResult.rows[0]?.domain ?? "analyse";
  const bccList = parseBccList(await getSetting("delivery_bcc") ?? "");

  const result = await sendMail({
    to:      recipientEmail,
    subject: `GAIO Analyzer Bericht — ${domain}`,
    html:    `<p>Im Anhang finden Sie den GAIO Analyzer Bericht für <strong>${domain}</strong>.</p>`,
    text:    `GAIO Analyzer Bericht für ${domain}`,
    bcc:     bccList.length > 0 ? bccList.join(", ") : undefined,
    attachments: [{
      filename:    `GAIO-${domain.replace(/[^a-z0-9.-]/gi, "_")}.html`,
      content:     exportResult.rows[0].html_content,
      contentType: "text/html",
    }],
  });
  res.json(result);
});

// ── Shares (admin) ────────────────────────────────────────────────────────────

interface SharedAnalysisRow {
  id: number;
  token: string;
  analysis_id: number | null;
  created_by: number | null;
  created_at: string;
  expires_at: string;
  is_active: number;
  title: string | null;
  view_count: number;
}

function buildShareUrl(base: string, token: string): string {
  return base ? `${base}/share/${token}` : `/share/${token}`;
}

// POST /api/admin/shares — create a share link
adminRouter.post("/shares", requireAuth, requireFeature("geteilte_analysen"), async (req: Request, res: Response) => {
  const { analysisId, expiryDays, title } = req.body ?? {};
  if (!analysisId || typeof analysisId !== "number") {
    res.status(400).json({ error: "analysisId fehlt" }); return;
  }
  const days = Math.max(1, Math.min(365, Number(expiryDays) || 30));
  const token = randomUUID();
  const expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
  const userId = req.adminUser?.id ?? null;

  await query(
    "INSERT INTO shared_analyses (token, analysis_id, created_by, expires_at, title) VALUES ($1, $2, $3, $4, $5)",
    [token, analysisId, userId, expiresAt, title ?? null],
  );

  const base = await getSetting("sharing_base_url") ?? "";
  const shareUrl = buildShareUrl(base.trim(), token);
  res.json({ token, shareUrl, expiresAt });
});

// GET /api/admin/shares — list all shares
adminRouter.get("/shares", requireAuth, requireFeature("geteilte_analysen"), async (_req: Request, res: Response) => {
  const rows = (await query<SharedAnalysisRow & { domain: string | null; company_name: string | null }>(`
    SELECT sa.id, sa.token, sa.analysis_id, sa.created_by, sa.created_at,
           sa.expires_at, sa.is_active, sa.title, sa.view_count,
           al.domain, al.company_name
    FROM shared_analyses sa
    LEFT JOIN analysis_log al ON al.id = sa.analysis_id
    ORDER BY sa.created_at DESC
  `)).rows;

  const base = (await getSetting("sharing_base_url") ?? "").trim();
  const items = rows.map((r) => ({
    id: r.id,
    token: r.token,
    analysisId: r.analysis_id,
    domain: r.domain ?? null,
    companyName: r.company_name ?? null,
    title: r.title,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    isActive: r.is_active === 1,
    viewCount: r.view_count,
    shareUrl: buildShareUrl(base, r.token),
  }));
  res.json({ items });
});

// DELETE /api/admin/shares/:id — deactivate a share
adminRouter.delete("/shares/:id", requireAuth, requireFeature("geteilte_analysen"), async (req: Request, res: Response) => {
  const id = parseInt(String(req.params.id), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Ungültige ID" }); return; }
  await query("UPDATE shared_analyses SET is_active = 0 WHERE id = $1", [id]);
  res.json({ ok: true });
});

// GET /api/admin/shares/:id/access-log
adminRouter.get("/shares/:id/access-log", requireAuth, requireFeature("geteilte_analysen"), async (req: Request, res: Response) => {
  const id = parseInt(String(req.params.id), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Ungültige ID" }); return; }
  const items = (await query<{ id: number; accessed_at: string; ip_hash: string | null; user_agent: string | null }>(`
    SELECT id, accessed_at, ip_hash, user_agent
    FROM share_access_log
    WHERE share_id = $1
    ORDER BY accessed_at DESC
    LIMIT 100
  `, [id])).rows;
  res.json({ items: items.map((r) => ({ id: r.id, accessedAt: r.accessed_at, ipHash: r.ip_hash, userAgent: r.user_agent })) });
});

// ── Score-Profile ──────────────────────────────────────────────────────────────

async function scoreProfileWithCurrent(profile: (typeof SCORE_PROFILES)[number]) {
  const current = await getScoreParams(profile.slug);
  return {
    ...profile,
    params: profile.params.map((param) => ({ ...param, current: current[param.key] })),
  };
}

adminRouter.get("/score-profiles", requireAuth, requireFeature("score_einstellungen"), async (_req, res) => {
  res.json(await Promise.all(SCORE_PROFILES.map(scoreProfileWithCurrent)));
});

adminRouter.patch("/score-profiles/:slug", requireAuth, requireFeature("score_einstellungen"), async (req, res) => {
  const slug = req.params.slug as string;
  const { key, value } = req.body as { key?: string; value?: number };
  const profile = SCORE_PROFILES.find((item) => item.slug === slug);
  if (!profile) { res.status(404).json({ error: "Score-Profil nicht gefunden" }); return; }
  if (typeof key !== "string" || typeof value !== "number" || !Number.isFinite(value)) {
    res.status(400).json({ error: "key und numerischer value sind erforderlich" }); return;
  }
  if (!profile.params.some((param) => param.key === key)) {
    res.status(400).json({ error: "Score-Parameter nicht gefunden" }); return;
  }
  await setScoreParam(slug, key, value);
  res.json(await scoreProfileWithCurrent(profile));
});

adminRouter.post("/score-profiles/:slug/reset", requireAuth, requireFeature("score_einstellungen"), async (req, res) => {
  const slug = req.params.slug as string;
  const profile = SCORE_PROFILES.find((item) => item.slug === slug);
  if (!profile) { res.status(404).json({ error: "Score-Profil nicht gefunden" }); return; }
  await resetScoreParams(slug);
  res.json(await scoreProfileWithCurrent(profile));
});

// ── Prompt-Verwaltung ─────────────────────────────────────────────────────────

adminRouter.get("/prompts", requireAuth, requireFeature("prompt_verwaltung"), async (_req, res) => {
  type DbPromptRow = {
    id: number; slug: string; name: string; description: string;
    module: string; is_modified: number; updated_at: string;
  };
  const rows = (await query<DbPromptRow>(
    "SELECT id, slug, name, description, module, is_modified, updated_at FROM prompts ORDER BY module, name",
  )).rows;
  res.json({
    prompts: rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      name: r.name,
      description: r.description,
      module: r.module,
      isModified: r.is_modified === 1,
      updatedAt: r.updated_at,
    })),
  });
});

adminRouter.get("/prompts/:slug", requireAuth, requireFeature("prompt_verwaltung"), async (req, res) => {
  const slug = req.params.slug as string;
  type DbPromptFull = {
    id: number; slug: string; name: string; description: string;
    module: string; template: string; placeholders: string;
    is_modified: number; updated_at: string;
  };
  const row = (await query<DbPromptFull>(
    "SELECT id, slug, name, description, module, template, placeholders, is_modified, updated_at FROM prompts WHERE slug = $1",
    [slug],
  )).rows[0];
  if (!row) { res.status(404).json({ error: "Prompt nicht gefunden" }); return; }
  const def = PROMPT_DEFAULTS_MAP.get(slug);
  res.json({
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    module: row.module,
    template: row.template,
    placeholders: JSON.parse(row.placeholders || "[]") as unknown[],
    isModified: row.is_modified === 1,
    updatedAt: row.updated_at,
    defaultTemplate: def?.template ?? row.template,
  });
});

adminRouter.patch("/prompts/:slug", requireAuth, requireFeature("prompt_verwaltung"), async (req, res) => {
  const slug = req.params.slug as string;
  const { template } = req.body as { template?: string };
  if (typeof template !== "string" || template.trim().length === 0) {
    res.status(400).json({ error: "template ist erforderlich" }); return;
  }
  const exists = (await query("SELECT id FROM prompts WHERE slug = $1", [slug])).rows[0];
  if (!exists) { res.status(404).json({ error: "Prompt nicht gefunden" }); return; }
  await query(
    "UPDATE prompts SET template = $1, is_modified = 1, updated_at = NOW() WHERE slug = $2",
    [template.trim(), slug],
  );
  clearPromptCache(slug);
  res.json({ ok: true });
});

adminRouter.post("/prompts/:slug/reset", requireAuth, requireFeature("prompt_verwaltung"), async (req, res) => {
  const slug = req.params.slug as string;
  const def = PROMPT_DEFAULTS_MAP.get(slug);
  if (!def) { res.status(404).json({ error: "Kein Standard für diesen Prompt verfügbar" }); return; }
  await query(
    "UPDATE prompts SET template = $1, is_modified = 0, updated_at = NOW() WHERE slug = $2",
    [def.template, slug],
  );
  clearPromptCache(slug);
  type DbPromptFull = {
    id: number; slug: string; name: string; description: string;
    module: string; template: string; placeholders: string;
    is_modified: number; updated_at: string;
  };
  const row = (await query<DbPromptFull>(
    "SELECT id, slug, name, description, module, template, placeholders, is_modified, updated_at FROM prompts WHERE slug = $1",
    [slug],
  )).rows[0];
  res.json({
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    module: row.module,
    template: row.template,
    placeholders: JSON.parse(row.placeholders || "[]") as unknown[],
    isModified: false,
    updatedAt: row.updated_at,
    defaultTemplate: def.template,
  });
});

// ── Labels (multilingual text overrides) ─────────────────────────────────────

const SUPPORTED_LOCALES = ["de", "en"] as const;
type SupportedLocale = typeof SUPPORTED_LOCALES[number];

function isSupportedLocale(v: unknown): v is SupportedLocale {
  return (SUPPORTED_LOCALES as readonly string[]).includes(String(v));
}

// GET /api/admin/locales — public, list of supported locales
adminRouter.get("/locales", (_req, res) => {
  res.json({ locales: SUPPORTED_LOCALES });
});

// GET /api/admin/public/labels?locale=L — public, resolved flat map for locale L
adminRouter.get("/public/labels", async (req, res) => {
  const locale = String(req.query.locale ?? "de");
  if (!isSupportedLocale(locale)) {
    res.status(400).json({ error: "Unsupported locale" }); return;
  }
  let rows: { key: string; value: string }[];
  if (locale === "de") {
    rows = (await query<{ key: string; value: string }>(
      "SELECT key, value FROM labels WHERE locale = 'de' ORDER BY key",
    )).rows;
  } else {
    rows = (await query<{ key: string; value: string }>(
      `SELECT DISTINCT ON (key) key, value
       FROM labels
       WHERE locale = $1 OR locale = 'de'
       ORDER BY key, (CASE WHEN locale = $1 THEN 0 ELSE 1 END)`,
      [locale],
    )).rows;
  }
  const map: Record<string, string> = {};
  for (const r of rows) map[r.key] = r.value;
  res.json(map);
});

// GET /api/admin/labels?locale=L — admin, raw per-locale overrides for editing
adminRouter.get("/labels", requireAuth, requireFeature("textverwaltung"), async (req, res) => {
  const locale = String(req.query.locale ?? "de");
  if (!isSupportedLocale(locale)) {
    res.status(400).json({ error: "Unsupported locale" }); return;
  }
  const rows = (await query<{ key: string; value: string }>(
    "SELECT key, value FROM labels WHERE locale = $1 ORDER BY key",
    [locale],
  )).rows;
  const overrides: Record<string, string> = {};
  for (const r of rows) overrides[r.key] = r.value;
  res.json({ locale, overrides });
});

// PATCH /api/admin/labels/:key — admin, upsert one (key, locale) override
adminRouter.patch("/labels/:key", requireAuth, requireFeature("textverwaltung"), async (req, res) => {
  const key = req.params.key as string;
  const { locale, value } = req.body as { locale?: unknown; value?: unknown };
  if (!isSupportedLocale(locale)) {
    res.status(400).json({ error: "Ungültige oder fehlende locale" }); return;
  }
  if (typeof value !== "string") {
    res.status(400).json({ error: "value ist erforderlich" }); return;
  }
  await query(
    `INSERT INTO labels (key, locale, value, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (key, locale) DO UPDATE SET value = $3, updated_at = NOW()`,
    [key, locale, value],
  );
  res.json({ ok: true });
});

// POST /api/admin/labels/:key/reset — admin, delete (key, locale) override
adminRouter.post("/labels/:key/reset", requireAuth, requireFeature("textverwaltung"), async (req, res) => {
  const key = req.params.key as string;
  const { locale } = req.body as { locale?: unknown };
  if (!isSupportedLocale(locale)) {
    res.status(400).json({ error: "Ungültige oder fehlende locale" }); return;
  }
  await query("DELETE FROM labels WHERE key = $1 AND locale = $2", [key, locale]);
  res.json({ ok: true });
});

export default adminRouter;
