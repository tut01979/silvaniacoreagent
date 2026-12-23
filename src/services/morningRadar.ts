import crypto from "crypto";
import axios from "axios";
import { resolveAndCleanNewsUrl } from "./newsUrlResolver.js";
import { llmService } from "./llm.js";
import { dbService } from "../database/db.js";
import { formatSafeErrorForLog, sanitizeControlChars } from "./security.js";

export interface RawNewsCandidate {
  title: string;
  normalizedTitle: string;
  url: string;
  canonicalUrl: string;
  source: string;
  sourceHost: string;
  publishedAtIso: string;
  publishedAtMs: number;
  freshnessBucket: "fresh_24h" | "yesterday_48h";
  sectionHint: "economy" | "world" | "ai";
  isPreferredSource: boolean;
}

export interface RadarItem {
  title: string;
  blurb: string;
  url: string;
  canonicalUrl: string;
  normalizedTitle: string;
  source: string;
  publishedAtIso: string;
  publishedLabel: string;
  freshnessBucket: "fresh_24h" | "yesterday_48h";
  section: "economy" | "world" | "ai";
}

export interface RadarSection {
  id: "economy" | "world" | "ai";
  category: string;
  items: RadarItem[];
  unavailableNote?: string;
}

export interface MorningRadarResult {
  markdown: string;
  sections: RadarSection[];
  selectedItems: RadarItem[];
  hasAnyVerifiedNews: boolean;
  failedSourcesCount: number;
}

export interface MorningRadarDeps {
  now?: () => Date;
  fetchUrl?: (url: string, timeoutMs?: number) => Promise<string>;
  resolveUrl?: (googleNewsUrl: string) => Promise<string>;
  generateBlurb?: (title: string, source: string, locale: string) => Promise<string>;
  skipHistory?: boolean;
  skipCache?: boolean;
  maxAgeHours?: number;
}

interface CandidatePoolCacheEntry {
  timestamp: number;
  dateYmd: string;
  poolBySection: Record<"economy" | "world" | "ai", RawNewsCandidate[]>;
  failedSourcesCount: number;
}

const candidatePoolCache = new Map<string, CandidatePoolCacheEntry>();
const CACHE_TTL_MS = 30 * 60 * 1000; // Máximo 30 min (nunca cachés de 8h ni entre días)
const MAX_NEWS_AGE_HOURS = 48;
const PREFERRED_FRESH_HOURS = 24;
const NEWS_HISTORY_DEDUPE_DAYS = 14;

const EVERGREEN_OR_SPAM_TITLE_REGEX =
  /\b(?:los\s+\d+\s+mejores\s+libros|mejores\s+libros|libro\s+digital\s+gratuito|top\s+\d+\s+(?:libros|pel[ií]culas|series|regalos)|gu[ií]a\s+de\s+compra|c[oó]mo\s+ver\s+(?:el\s+partido|la\s+serie)|hor[oó]scopo|loter[ií]a|primitiva|euromillones|bonoloto|cup[oó]n\s+descuento|chollos?|ofertas?\s+amazon|efem[eé]rides|tal\s+d[ií]a\s+como\s+hoy)\b/i;

function normalizeLocale(rawLocale?: string): string {
  if (!rawLocale) return "es";
  const lower = rawLocale.toLowerCase().trim();
  if (lower.startsWith("en")) return "en";
  if (lower.startsWith("pt")) return "pt";
  if (lower.startsWith("fr")) return "fr";
  if (lower.startsWith("de")) return "de";
  if (lower.startsWith("it")) return "it";
  return "es";
}

function getZonedDateYmd(date: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone || "Europe/Madrid",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function formatNewsDateLabel(
  publishedAtMs: number,
  nowMs: number,
  bucket: "fresh_24h" | "yesterday_48h",
  locale: string,
  timezone: string
): string {
  const pubDate = new Date(publishedAtMs);
  let datePart = "";
  let timePart = "";
  try {
    datePart = new Intl.DateTimeFormat(locale === "en" ? "en-GB" : "es-ES", {
      timeZone: timezone || "Europe/Madrid",
      day: "2-digit",
      month: "short",
    }).format(pubDate);
    timePart = new Intl.DateTimeFormat(locale === "en" ? "en-GB" : "es-ES", {
      timeZone: timezone || "Europe/Madrid",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(pubDate);
  } catch {
    datePart = pubDate.toISOString().slice(5, 10);
    timePart = pubDate.toISOString().slice(11, 16);
  }

  const nowYmd = getZonedDateYmd(new Date(nowMs), timezone);
  const pubYmd = getZonedDateYmd(pubDate, timezone);
  if (bucket === "yesterday_48h" || pubYmd < nowYmd) {
    return locale === "en" ? `yesterday ${datePart}, ${timePart}` : `ayer ${datePart}, ${timePart}`;
  }
  return `${datePart}, ${timePart}`;
}

export function normalizeNewsTitle(rawTitle: string): string {
  return String(rawTitle || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function canonicalizeNewsUrl(rawUrl: string): string {
  try {
    const u = new URL(String(rawUrl || "").trim());
    u.hash = "";
    const dropParams = [
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "utm_id",
      "oc",
      "fbclid",
      "gclid",
      "msclkid",
      "ref",
      "source",
    ];
    for (const p of dropParams) {
      u.searchParams.delete(p);
    }
    u.hostname = u.hostname.replace(/^www\./i, "").toLowerCase();
    let out = u.toString();
    if (out.endsWith("/") && u.pathname.length > 1) {
      out = out.slice(0, -1);
    }
    return out;
  } catch {
    return String(rawUrl || "").trim();
  }
}

function areTitlesSimilar(normA: string, normB: string): boolean {
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (normA.length >= 24 && normB.length >= 24 && (normA.includes(normB) || normB.includes(normA))) {
    return true;
  }
  const tokensA = new Set(normA.split(" ").filter((w) => w.length >= 4));
  const tokensB = new Set(normB.split(" ").filter((w) => w.length >= 4));
  if (tokensA.size < 3 || tokensB.size < 3) return false;
  let inter = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) inter++;
  }
  const union = tokensA.size + tokensB.size - inter;
  return union > 0 && inter / union >= 0.65;
}

function cleanXmlText(raw: string): string {
  if (!raw) return "";
  let text = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  text = text.replace(/<[^>]+>/g, " ").trim();
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatReadableHeadline(rawTitle: string, sourceName: string): string {
  let clean = cleanXmlText(rawTitle);
  if (sourceName) {
    const suffix = ` - ${sourceName}`;
    if (clean.endsWith(suffix)) {
      clean = clean.slice(0, clean.length - suffix.length).trim();
    }
  }
  // Evitar truncados agresivos a mitad de frase: permitimos titulares completos hasta 190 caracteres.
  if (clean.length <= 190) return clean;
  const cut = clean.slice(0, 188);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 80 ? cut.slice(0, lastSpace) : cut).trim() + "…";
}

function parseRssEntryDateMs(itemXml: string): number | null {
  const match =
    itemXml.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i) ||
    itemXml.match(/<published[^>]*>([\s\S]*?)<\/published>/i) ||
    itemXml.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i) ||
    itemXml.match(/<dc:date[^>]*>([\s\S]*?)<\/dc:date>/i);
  if (!match?.[1]) return null;
  const raw = cleanXmlText(match[1]);
  if (!raw) return null;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return null;
  return parsed;
}

interface SourceFeedSpec {
  id: "economy" | "world" | "ai";
  category: string;
  targetCount: number;
  urls: string[];
  preferredOutlets: string[];
}

function buildSectionFeeds(locale: string): SourceFeedSpec[] {
  if (locale === "en") {
    return [
      {
        id: "economy",
        category: "Economy & Europe",
        targetCount: 2,
        urls: [
          "https://news.google.com/rss/search?q=" +
            encodeURIComponent("(economy OR inflation OR markets OR Europe business) when:2d") +
            "&hl=en-US&gl=US&ceid=US:en",
          "https://feeds.bbci.co.uk/news/business/rss.xml",
        ],
        preferredOutlets: ["reuters", "bloomberg", "financial times", "ft.com", "bbc", "wsj", "cnbc", "apnews", "ap news"],
      },
      {
        id: "world",
        category: "World & Europe",
        targetCount: 1,
        urls: [
          "https://news.google.com/rss/search?q=" +
            encodeURIComponent("(world news OR Europe OR geopolitics) when:2d -books") +
            "&hl=en-US&gl=US&ceid=US:en",
          "https://feeds.bbci.co.uk/news/world/rss.xml",
        ],
        preferredOutlets: ["reuters", "bbc", "ap news", "apnews", "the guardian", "npr", "dw"],
      },
      {
        id: "ai",
        category: "Artificial Intelligence",
        targetCount: 2,
        urls: [
          "https://news.google.com/rss/search?q=" +
            encodeURIComponent('("artificial intelligence" OR OpenAI OR Anthropic OR Gemini OR NVIDIA) when:2d') +
            "&hl=en-US&gl=US&ceid=US:en",
          "https://techcrunch.com/category/artificial-intelligence/feed/",
        ],
        preferredOutlets: ["techcrunch", "the verge", "mit technology review", "wired", "ars technica", "venturebeat", "reuters"],
      },
    ];
  }

  return [
    {
      id: "economy",
      category: "España, Europa y Economía",
      targetCount: 2,
      urls: [
        "https://news.google.com/rss/search?q=" +
          encodeURIComponent("(España OR Europa OR economía OR empresas OR mercados) when:2d") +
          "&hl=es&gl=ES&ceid=ES:es",
        "https://www.eleconomista.es/rss/rss-economia.php",
      ],
      preferredOutlets: [
        "el país",
        "elpais",
        "el economista",
        "eleconomista",
        "cinco días",
        "cincodias",
        "expansión",
        "expansion",
        "europa press",
        "efe",
        "el confidencial",
        "reuters",
        "bloomberg",
      ],
    },
    {
      id: "world",
      category: "Situación mundial",
      targetCount: 1,
      urls: [
        "https://news.google.com/rss/search?q=" +
          encodeURIComponent("(internacional OR geopolítica OR Europa OR cumbre OR acuerdo) when:2d -libros -guía") +
          "&hl=es&gl=ES&ceid=ES:es",
        "https://feeds.bbci.co.uk/mundo/rss.xml",
      ],
      preferredOutlets: ["bbc", "reuters", "efe", "europa press", "el país", "elpais", "rtve", "el mundo", "elmundo", "dw", "euronews"],
    },
    {
      id: "ai",
      category: "Inteligencia Artificial",
      targetCount: 2,
      urls: [
        "https://news.google.com/rss/search?q=" +
          encodeURIComponent('("inteligencia artificial" OR "IA" OR OpenAI OR Gemini OR Anthropic OR NVIDIA) when:2d') +
          "&hl=es&gl=ES&ceid=ES:es",
        "https://techcrunch.com/category/artificial-intelligence/feed/",
      ],
      preferredOutlets: ["xataka", "techcrunch", "the verge", "wired", "mit technology review", "el país", "elpais", "el confidencial", "hipertextual"],
    },
  ];
}

function isPreferredOutletMatch(sourceName: string, hostname: string, preferredOutlets: string[]): boolean {
  const s = sourceName.toLowerCase();
  const h = hostname.toLowerCase();
  return preferredOutlets.some((pref) => s.includes(pref) || h.includes(pref.replace(/\s+/g, "")));
}

function defaultFetchRssXml(url: string, timeoutMs: number = 7000): Promise<string> {
  return axios
    .get(url, {
      timeout: timeoutMs,
      headers: {
        "User-Agent": "SilvaniaCoreAgent-MorningRadar/2.0 (+https://silvania.ai)",
        Accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
      },
    })
    .then((r) => String(r.data || ""));
}

/**
 * Extrae ítems RSS/Atom descartando rigurosamente noticias sin fecha o fuera de ventana (48h).
 */
async function collectCandidatesFromFeed(
  feedUrl: string,
  sectionHint: "economy" | "world" | "ai",
  preferredOutlets: string[],
  locale: string,
  nowMs: number,
  maxAgeHours: number,
  deps?: MorningRadarDeps
): Promise<{ ok: boolean; items: RawNewsCandidate[] }> {
  const fetchFn = deps?.fetchUrl || defaultFetchRssXml;
  const resolveFn = deps?.resolveUrl || resolveAndCleanNewsUrl;

  let xml = "";
  try {
    xml = await fetchFn(feedUrl, 7000);
  } catch (err: any) {
    console.warn(`[MorningRadar] Falló RSS (${feedUrl.slice(0, 60)}): ${formatSafeErrorForLog(err)}`);
    return { ok: false, items: [] };
  }

  const rawEntries = xml.match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) || [];
  if (rawEntries.length === 0) return { ok: true, items: [] };

  let defaultHost = "rss";
  try {
    defaultHost = new URL(feedUrl).hostname.replace(/^www\./i, "");
  } catch {}

  const candidates: RawNewsCandidate[] = [];

  for (let i = 0; i < Math.min(rawEntries.length, 18); i++) {
    const entryXml = rawEntries[i];
    const pubMs = parseRssEntryDateMs(entryXml);
    // Regla estricta de frescura: descartar cualquier artículo sin fecha verificable
    if (pubMs === null) continue;

    // Rechazar fechas futuras absurdas (>2h) o artículos fuera de ventana (>48h por defecto)
    const ageHours = (nowMs - pubMs) / 3_600_000;
    if (ageHours < -2 || ageHours > maxAgeHours) continue;

    const rawTitle = (entryXml.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "";
    const atomHref = (entryXml.match(/<link[^>]*href=["']([^"']+)["']/i) || [])[1] || "";
    const rssLink = (entryXml.match(/<link[^>]*>([\s\S]*?)<\/link>/i) || [])[1] || "";
    const rawLink = cleanXmlText(atomHref || rssLink);
    const rawSource = (entryXml.match(/<source[^>]*>([\s\S]*?)<\/source>/i) || [])[1] || "";

    if (!rawTitle || !rawLink) continue;

    const cleanSource = cleanXmlText(rawSource) || (defaultHost.includes("bbc") ? "BBC" : defaultHost.includes("techcrunch") ? "TechCrunch" : defaultHost.includes("eleconomista") ? "elEconomista" : locale === "en" ? "News" : "Prensa");
    const displayTitle = formatReadableHeadline(rawTitle, cleanSource);
    const normalizedTitle = normalizeNewsTitle(displayTitle);

    if (!displayTitle || normalizedTitle.length < 12) continue;
    if (EVERGREEN_OR_SPAM_TITLE_REGEX.test(displayTitle)) continue;

    let resolvedUrl = rawLink;
    if (rawLink.includes("news.google.com/")) {
      try {
        resolvedUrl = await resolveFn(rawLink);
      } catch {
        continue;
      }
      if (!resolvedUrl || resolvedUrl.includes("news.google.com/rss/articles")) {
        continue;
      }
    }

    if (!resolvedUrl.startsWith("http://") && !resolvedUrl.startsWith("https://")) continue;

    const canonicalUrl = canonicalizeNewsUrl(resolvedUrl);
    let sourceHost = defaultHost;
    try {
      sourceHost = new URL(canonicalUrl).hostname.replace(/^www\./i, "").toLowerCase();
    } catch {}

    const freshnessBucket: "fresh_24h" | "yesterday_48h" =
      ageHours <= PREFERRED_FRESH_HOURS ? "fresh_24h" : "yesterday_48h";

    candidates.push({
      title: sanitizeControlChars(displayTitle, 200),
      normalizedTitle,
      url: resolvedUrl,
      canonicalUrl,
      source: sanitizeControlChars(cleanSource, 50),
      sourceHost,
      publishedAtIso: new Date(pubMs).toISOString(),
      publishedAtMs: pubMs,
      freshnessBucket,
      sectionHint,
      isPreferredSource: isPreferredOutletMatch(cleanSource, sourceHost, preferredOutlets),
    });
  }

  return { ok: true, items: candidates };
}

async function defaultGenerateBlurbForNews(title: string, source: string, locale: string): Promise<string> {
  if (!process.env.OPENROUTER_API_KEY && !process.env.GROQ_API_KEY) {
    return locale === "en"
      ? `Published by ${source}. Relevant context for today's planning.`
      : `Publicado por ${source}; relevante para el contexto económico y operativo de hoy.`;
  }
  try {
    const languageName = locale === "en" ? "inglés" : locale === "pt" ? "portugués" : "español";
    const prompt = `Resume en exactamente UNA frase clara (máx. 140 caracteres, sin viñetas) por qué importa o qué impacto tiene esta noticia para quien dirige un negocio. Sin exageraciones ni relleno. Idioma: ${languageName}.

Titular: "${title}"
Fuente: ${source}`;

    const res = await llmService.chatSimple([
      { role: "system", content: "Eres un analista ejecutivo directo que resume noticias verificadas sin inventar datos." },
      { role: "user", content: prompt },
    ]);

    let blurb = cleanXmlText(String(res?.content || ""))
      .replace(/^["'\s]+|["'\s]+$/g, "")
      .replace(/^(Impacto|Contexto|Resumen|Por qu[eé]\s+importa):\s*/i, "");
    if (!blurb) return "";
    if (blurb.length > 155) {
      const cut = blurb.slice(0, 152);
      const ls = cut.lastIndexOf(" ");
      blurb = (ls > 60 ? cut.slice(0, ls) : cut).trim() + "…";
    }
    return blurb;
  } catch {
    return "";
  }
}

export const morningRadarService = {
  /**
   * Obtiene el radar detallado con validación estricta de fecha (24–48 h),
   * deduplicación entre secciones e historial por cuenta en SQLite, y diversidad de fuentes.
   */
  async getMorningRadarDetailed(opts?: {
    userId?: number;
    locale?: string;
    timezone?: string;
    deps?: MorningRadarDeps;
  }): Promise<MorningRadarResult> {
    const now = opts?.deps?.now ? opts.deps.now() : new Date();
    const nowMs = now.getTime();
    const locale = normalizeLocale(opts?.locale);
    const timezone = opts?.timezone || "Europe/Madrid";
    const todayYmd = getZonedDateYmd(now, timezone);
    const maxAgeHours = opts?.deps?.maxAgeHours ?? MAX_NEWS_AGE_HOURS;
    const sectionSpecs = buildSectionFeeds(locale);

    const cacheKey = `${locale}:${todayYmd}`;
    let poolBySection: Record<"economy" | "world" | "ai", RawNewsCandidate[]> | null = null;
    let failedSourcesCount = 0;

    const canUseSharedCache = !opts?.deps?.skipCache && !opts?.deps?.fetchUrl;
    if (canUseSharedCache) {
      const cached = candidatePoolCache.get(cacheKey);
      if (cached && cached.dateYmd === todayYmd && nowMs - cached.timestamp < CACHE_TTL_MS) {
        poolBySection = cached.poolBySection;
        failedSourcesCount = cached.failedSourcesCount;
      }
    }

    if (!poolBySection) {
      const emptyPool: Record<"economy" | "world" | "ai", RawNewsCandidate[]> = {
        economy: [],
        world: [],
        ai: [],
      };
      const feedResults = await Promise.all(
        sectionSpecs.flatMap((spec) =>
          spec.urls.map(async (u) => ({
            sectionId: spec.id,
            res: await collectCandidatesFromFeed(
              u,
              spec.id,
              spec.preferredOutlets,
              locale,
              nowMs,
              maxAgeHours,
              opts?.deps
            ),
          }))
        )
      );

      for (const entry of feedResults) {
        if (!entry.res.ok) {
          failedSourcesCount++;
          continue;
        }
        emptyPool[entry.sectionId].push(...entry.res.items);
      }

      // Ordenar siempre por frescura real primero (24h > 48h, bloque reciente + fuente preferida)
      for (const secId of ["economy", "world", "ai"] as const) {
        emptyPool[secId].sort((a, b) => {
          if (a.freshnessBucket !== b.freshnessBucket) {
            return a.freshnessBucket === "fresh_24h" ? -1 : 1;
          }
          // Desempate por frescura en tramos de 4h combinada con medio fiable
          const bucketA = Math.floor((nowMs - a.publishedAtMs) / (4 * 3_600_000));
          const bucketB = Math.floor((nowMs - b.publishedAtMs) / (4 * 3_600_000));
          if (bucketA !== bucketB) return bucketA - bucketB;
          if (a.isPreferredSource !== b.isPreferredSource) return a.isPreferredSource ? -1 : 1;
          return b.publishedAtMs - a.publishedAtMs;
        });
      }

      poolBySection = emptyPool;
      if (canUseSharedCache) {
        candidatePoolCache.set(cacheKey, {
          timestamp: nowMs,
          dateYmd: todayYmd,
          poolBySection,
          failedSourcesCount,
        });
      }
    }

    // Cargar historial reciente exclusivo del tenant actual (aislamiento multi-tenant)
    const userHistory =
      opts?.userId && !opts?.deps?.skipHistory
        ? dbService.listRecentMorningNewsHistory(
            opts.userId,
            new Date(nowMs - NEWS_HISTORY_DEDUPE_DAYS * 86_400_000).toISOString()
          )
        : [];

    const seenUrls = new Set<string>(userHistory.map((h) => h.canonicalUrl));
    const seenNormalizedTitles: string[] = userHistory.map((h) => h.normalizedTitle);

    const isAlreadySeen = (cand: RawNewsCandidate): boolean => {
      if (seenUrls.has(cand.canonicalUrl)) return true;
      return seenNormalizedTitles.some((t) => areTitlesSimilar(cand.normalizedTitle, t));
    };

    const blurbFn = opts?.deps?.generateBlurb || defaultGenerateBlurbForNews;
    const sections: RadarSection[] = [];
    const selectedItems: RadarItem[] = [];

    for (const spec of sectionSpecs) {
      const candidates = (poolBySection[spec.id] || []).filter((c) => {
        const ageHrs = (nowMs - c.publishedAtMs) / 3_600_000;
        return ageHrs >= -2 && ageHrs <= maxAgeHours;
      });

      const chosenForSection: RawNewsCandidate[] = [];
      const usedHostsInSection = new Set<string>();

      // Primera pasada buscando diversidad de dominio/medio
      for (const cand of candidates) {
        if (chosenForSection.length >= spec.targetCount) break;
        if (isAlreadySeen(cand)) continue;
        if (usedHostsInSection.has(cand.sourceHost) && candidates.some((alt) => !isAlreadySeen(alt) && !usedHostsInSection.has(alt.sourceHost))) {
          continue;
        }
        usedHostsInSection.add(cand.sourceHost);
        seenUrls.add(cand.canonicalUrl);
        seenNormalizedTitles.push(cand.normalizedTitle);
        chosenForSection.push(cand);
      }

      // Segunda pasada si faltaron fuentes de otro dominio dentro de la ventana
      if (chosenForSection.length < spec.targetCount) {
        for (const cand of candidates) {
          if (chosenForSection.length >= spec.targetCount) break;
          if (isAlreadySeen(cand)) continue;
          seenUrls.add(cand.canonicalUrl);
          seenNormalizedTitles.push(cand.normalizedTitle);
          chosenForSection.push(cand);
        }
      }

      const itemsWithBlurbs: RadarItem[] = [];
      for (const cand of chosenForSection) {
        const blurb = await blurbFn(cand.title, cand.source, locale);
        const item: RadarItem = {
          title: cand.title,
          blurb: blurb || "",
          url: cand.url,
          canonicalUrl: cand.canonicalUrl,
          normalizedTitle: cand.normalizedTitle,
          source: cand.source,
          publishedAtIso: cand.publishedAtIso,
          publishedLabel: formatNewsDateLabel(cand.publishedAtMs, nowMs, cand.freshnessBucket, locale, timezone),
          freshnessBucket: cand.freshnessBucket,
          section: spec.id,
        };
        itemsWithBlurbs.push(item);
        selectedItems.push(item);
      }

      sections.push({
        id: spec.id,
        category: spec.category,
        items: itemsWithBlurbs,
        ...(itemsWithBlurbs.length === 0
          ? {
              unavailableNote:
                locale === "en"
                  ? "No verified fresh news in the last 24–48 h for this section today."
                  : "No se han encontrado noticias frescas verificadas (24–48 h) para esta sección hoy.",
            }
          : {}),
      });
    }

    const hasAnyVerifiedNews = selectedItems.length > 0;
    const radarTitle = locale === "en" ? "Daily Radar" : "Radar del día";
    const lines: string[] = [`📰 **${radarTitle}**`];

    if (!hasAnyVerifiedNews) {
      lines.push(
        locale === "en"
          ? "\n_No verified recent news (24–48 h) could be confirmed from feeds right now. Keeping only verified agenda and reflection._"
          : "\n_No se pudieron confirmar noticias recientes verificadas (últimas 24–48 h) en las fuentes en este momento; continuamos sin rellenar con noticias antiguas._"
      );
    } else {
      for (const sec of sections) {
        lines.push(`\n**${sec.category}**`);
        if (sec.items.length === 0) {
          lines.push(`_${sec.unavailableNote}_`);
          continue;
        }
        for (const item of sec.items) {
          const summarySuffix = item.blurb ? ` — ${item.blurb}` : "";
          lines.push(`• ${item.title} _(${item.publishedLabel})_${summarySuffix} [${item.source}](${item.url})`);
        }
      }
    }

    return {
      markdown: lines.join("\n").trim(),
      sections,
      selectedItems,
      hasAnyVerifiedNews,
      failedSourcesCount,
    };
  },

  /**
   * Wrapper compatible con llamadores existentes.
   */
  async getMorningRadarMarkdown(userLocale?: string): Promise<string | null> {
    try {
      const res = await this.getMorningRadarDetailed({ locale: userLocale });
      return res.markdown || null;
    } catch (err: any) {
      console.error("❌ [MorningRadar] Error imprevisto generando el radar matutino:", formatSafeErrorForLog(err));
      return null;
    }
  },

  clearCache() {
    candidatePoolCache.clear();
  },
};

export function hashQuoteText(quote: string): string {
  return crypto.createHash("sha256").update(String(quote || "").trim()).digest("hex").slice(0, 16);
}
