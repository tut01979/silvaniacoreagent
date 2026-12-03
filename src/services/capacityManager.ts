import crypto from "crypto";

/**
 * Fase 1 MVP: Gestor ligero y reutilizable de capacidad para documentos e imágenes.
 *
 * Fase 2 (fuera de alcance en este MVP — solo documentado para evolución futura):
 * - Biblioteca de plantillas corporativas por `userId` en Drive (`silvania/plantillas/`) con metadata simple.
 */
export const CAPACITY_LIMITS = {
  MAX_IMAGES_PER_TURN: 3,
  MAX_IMAGE_BYTES: 5 * 1024 * 1024, // 5 MB por imagen
  MAX_DOCUMENT_BYTES: 10 * 1024 * 1024, // 10 MB por documento
  LIGHT_PDF_MAX_PAGES: 15,
  MEDIUM_PDF_MAX_PAGES: 40,
  MAX_EXTRACTED_CHARS: 80_000,
  MIN_EXTRACTABLE_PDF_CHARS: 15,
  IMAGE_BURST_WINDOW_MS: 12_000,
  MEDIA_GROUP_WINDOW_MS: 60_000,
  VISION_CACHE_TTL_MS: 30 * 60 * 1000,
  VISION_CACHE_MAX_ENTRIES: 150,
} as const;

export type WorkloadClass = "light" | "medium" | "heavy" | "extreme";
export type WorkloadAction = "process" | "warn_and_process" | "offer_alternatives" | "block";

export interface WorkloadInput {
  kind: "image" | "pdf" | "document";
  fileName?: string;
  fileSizeBytes?: number;
  imageCount?: number;
  pageCount?: number;
  extractableChars?: number;
  userText?: string;
}

export interface WorkloadAssessment {
  workload: WorkloadClass;
  action: WorkloadAction;
  allowVisionOrLlm: boolean;
  reason: string;
  userMessage?: string;
}

export function classifyWorkload(input: WorkloadInput): WorkloadAssessment {
  const size = Number(input.fileSizeBytes || 0);
  const imageCount = Number(input.imageCount || (input.kind === "image" ? 1 : 0));
  const pages = input.pageCount !== undefined ? Number(input.pageCount) : undefined;
  const chars = input.extractableChars !== undefined ? Number(input.extractableChars) : undefined;
  const name = input.fileName || (input.kind === "image" ? "la imagen" : "el archivo");
  const intent = String(input.userText || "").toLowerCase();
  const wantsLiteralDump = /\b(literal|completo|entero|p[aá]gina por p[aá]gina|todas las p[aá]ginas|transcribe todo)\b/i.test(intent);

  // 1. Bloqueos duros (extreme)
  if (input.kind === "image" && size > CAPACITY_LIMITS.MAX_IMAGE_BYTES) {
    const mb = (size / (1024 * 1024)).toFixed(1);
    return {
      workload: "extreme",
      action: "block",
      allowVisionOrLlm: false,
      reason: "image_size_exceeded",
      userMessage:
        `La imagen "${name}" pesa ${mb} MB y supera el límite ágil de 5 MB. ` +
        `Envíala comprimida o en formato PDF ligero para procesarla sin ralentizar el análisis.`,
    };
  }

  if (input.kind !== "image" && size > CAPACITY_LIMITS.MAX_DOCUMENT_BYTES) {
    const mb = (size / (1024 * 1024)).toFixed(1);
    return {
      workload: "extreme",
      action: "block",
      allowVisionOrLlm: false,
      reason: "document_size_exceeded",
      userMessage:
        `El archivo "${name}" pesa ${mb} MB y supera el límite actual de 10 MB. ` +
        `Envía una versión más ligera, dividida por partes o dime qué páginas/secciones concretas necesitas.`,
    };
  }

  if (imageCount > 10) {
    return {
      workload: "extreme",
      action: "block",
      allowVisionOrLlm: false,
      reason: "too_many_images",
      userMessage:
        `Has enviado ${imageCount} imágenes seguidas. Para evitar un análisis lento y poco preciso, puedo revisar hasta ` +
        `${CAPACITY_LIMITS.MAX_IMAGES_PER_TURN} fotos por turno (o el PDF digital si lo tienes).`,
    };
  }

  if (
    input.kind === "pdf" &&
    chars !== undefined &&
    chars < CAPACITY_LIMITS.MIN_EXTRACTABLE_PDF_CHARS &&
    (pages === undefined || pages >= 3)
  ) {
    const pagesLabel = pages ? ` (${pages} páginas)` : "";
    return {
      workload: "extreme",
      action: "block",
      allowVisionOrLlm: false,
      reason: "scanned_multipage_pdf",
      userMessage:
        `El PDF "${name}"${pagesLabel} parece escaneado sin texto digital seleccionable. ` +
        `No ejecuto OCR automático masivo sobre documentos largos para mantener precisión y velocidad: ` +
        `¿tienes el PDF digital con texto o me indicas 1–2 páginas concretas (por ejemplo el fallo o la tabla clave)?`,
    };
  }

  // 2. Cargas pesadas (heavy): ofrecer alternativas / limitar lote
  if (imageCount > CAPACITY_LIMITS.MAX_IMAGES_PER_TURN) {
    return {
      workload: "heavy",
      action: "offer_alternatives",
      allowVisionOrLlm: false,
      reason: "image_turn_limit",
      userMessage:
        `He recibido ${imageCount} imágenes en este turno. Para darte precisión y rapidez, proceso hasta ` +
        `${CAPACITY_LIMITS.MAX_IMAGES_PER_TURN} fotos por bloque (o un PDF con texto si lo tienes). Mándame las siguientes de 3 en 3 si lo necesitas.`,
    };
  }

  if (input.kind === "pdf" && chars !== undefined && chars < CAPACITY_LIMITS.MIN_EXTRACTABLE_PDF_CHARS) {
    return {
      workload: "heavy",
      action: "offer_alternatives",
      allowVisionOrLlm: false,
      reason: "scanned_short_pdf",
      userMessage:
        `El PDF "${name}" no contiene capa de texto digital extraíble (es imagen escaneada). ` +
        `Si puedes conseguir el PDF digital o enviar 1–2 fotos claras de la zona clave, lo reviso al instante.`,
    };
  }

  if (input.kind === "pdf" && pages !== undefined && pages > CAPACITY_LIMITS.MEDIUM_PDF_MAX_PAGES) {
    return {
      workload: "heavy",
      action: "offer_alternatives",
      allowVisionOrLlm: true,
      reason: "long_pdf",
      userMessage:
        `PDF largo detectado (${pages} páginas). Puedo darte un resumen ejecutivo o extraer fechas e importes clave; ` +
        `si buscas algo específico, dime las páginas o secciones que te importan para evitar un análisis pesado.`,
    };
  }

  if (input.kind === "pdf" && wantsLiteralDump && (pages ?? 0) > CAPACITY_LIMITS.LIGHT_PDF_MAX_PAGES) {
    return {
      workload: "heavy",
      action: "offer_alternatives",
      allowVisionOrLlm: true,
      reason: "literal_long_request",
      userMessage:
        `Este documento tiene ${pages} páginas; transcribirlo entero al chat sería muy pesado y poco legible. ` +
        `Te preparo un resumen estructurado por secciones o extraigo la parte concreta que necesites.`,
    };
  }

  // 3. Cargas medias (medium): aviso breve + procesar
  if (imageCount >= 2 && imageCount <= CAPACITY_LIMITS.MAX_IMAGES_PER_TURN) {
    return {
      workload: "medium",
      action: "warn_and_process",
      allowVisionOrLlm: true,
      reason: "multi_image_batch",
      userMessage: `Procesando lote de ${imageCount} imágenes (máximo recomendado por turno: ${CAPACITY_LIMITS.MAX_IMAGES_PER_TURN}).`,
    };
  }

  if (input.kind === "pdf" && pages !== undefined && pages > CAPACITY_LIMITS.LIGHT_PDF_MAX_PAGES) {
    return {
      workload: "medium",
      action: "warn_and_process",
      allowVisionOrLlm: true,
      reason: "medium_pdf",
      userMessage: `PDF de ${pages} páginas detectado: trabajaré con resumen y extracción estructurada sin volcar todo el texto al chat.`,
    };
  }

  // 4. Ligero (light)
  return {
    workload: "light",
    action: "process",
    allowVisionOrLlm: true,
    reason: "within_light_limits",
  };
}

interface BurstState {
  count: number;
  warned: boolean;
  updatedAt: number;
}

const telegramImageBursts = new Map<string, BurstState>();

function pruneImageBursts(now: number): void {
  if (telegramImageBursts.size < 200) return;
  for (const [k, v] of telegramImageBursts.entries()) {
    if (now - v.updatedAt > CAPACITY_LIMITS.MEDIA_GROUP_WINDOW_MS) {
      telegramImageBursts.delete(k);
    }
  }
}

/**
 * Controla ráfagas y álbumes (`media_group_id`) en Telegram para que enviar 10–20 fotos
 * de golpe no dispare 20 llamadas de visión paralelas ni inunde el chat con 20 respuestas.
 */
export function registerTelegramImageTurn(
  userId: number,
  mediaGroupId?: string,
  fileSizeBytes?: number
): {
  count: number;
  allowed: boolean;
  shouldNotify: boolean;
  assessment: WorkloadAssessment;
} {
  const now = Date.now();
  pruneImageBursts(now);

  const key = mediaGroupId ? `mg:${userId}:${mediaGroupId}` : `burst:${userId}`;
  const windowMs = mediaGroupId ? CAPACITY_LIMITS.MEDIA_GROUP_WINDOW_MS : CAPACITY_LIMITS.IMAGE_BURST_WINDOW_MS;
  const prev = telegramImageBursts.get(key);

  const sizeAssessment = fileSizeBytes
    ? classifyWorkload({ kind: "image", imageCount: 1, fileSizeBytes })
    : null;
  if (sizeAssessment && !sizeAssessment.allowVisionOrLlm) {
    return {
      count: prev?.count || 0,
      allowed: false,
      shouldNotify: true,
      assessment: sizeAssessment,
    };
  }

  let state: BurstState;
  if (!prev || now - prev.updatedAt > windowMs) {
    state = { count: 1, warned: false, updatedAt: now };
  } else {
    state = { count: prev.count + 1, warned: prev.warned, updatedAt: now };
  }

  const assessment = classifyWorkload({
    kind: "image",
    imageCount: state.count,
    fileSizeBytes,
  });

  const allowed = assessment.allowVisionOrLlm;
  let shouldNotify = false;
  if (!allowed && !state.warned) {
    state.warned = true;
    shouldNotify = true;
  }

  telegramImageBursts.set(key, state);
  return { count: state.count, allowed, shouldNotify, assessment };
}

/** Limpia estado de ráfagas (útil para tests unitarios). */
export function _resetTelegramImageBurstsForTest(): void {
  telegramImageBursts.clear();
}

export interface PdfQuickInspectResult {
  text: string;
  trimmedChars: number;
  pageCount?: number;
}

/** Extrae texto y conteo de páginas de un Buffer PDF localmente (0 tokens LLM). */
export async function inspectPdfBufferQuick(buf: Buffer): Promise<PdfQuickInspectResult> {
  const pdfParseMod: any = await import("pdf-parse");
  const PDFParseClass = pdfParseMod.PDFParse || pdfParseMod.default?.PDFParse;

  if (typeof PDFParseClass === "function") {
    const parser = new PDFParseClass({ data: buf });
    try {
      const txtRes = await parser.getText();
      const text = String(txtRes?.text || "");
      const pageCount =
        typeof txtRes?.total === "number"
          ? txtRes.total
          : Array.isArray(txtRes?.pages)
            ? txtRes.pages.length
            : undefined;
      return {
        text,
        trimmedChars: text.replace(/\s+/g, " ").trim().length,
        pageCount,
      };
    } finally {
      if (parser.destroy) await parser.destroy().catch(() => {});
    }
  }

  if (typeof pdfParseMod.default === "function") {
    const txtRes = await pdfParseMod.default(buf);
    const text = String(txtRes?.text || "");
    const pageCount = typeof txtRes?.numpages === "number" ? txtRes.numpages : undefined;
    return {
      text,
      trimmedChars: text.replace(/\s+/g, " ").trim().length,
      pageCount,
    };
  }

  throw new Error("No se encontró un motor compatible para leer el PDF.");
}

interface VisionCacheEntry {
  content: string;
  createdAt: number;
}

const visionDescriptionCache = new Map<string, VisionCacheEntry>();

export function computeBufferSha256(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function getCachedVisionDescription(cacheKey: string): string | null {
  const entry = visionDescriptionCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > CAPACITY_LIMITS.VISION_CACHE_TTL_MS) {
    visionDescriptionCache.delete(cacheKey);
    return null;
  }
  return entry.content;
}

export function setCachedVisionDescription(cacheKey: string, content: string): void {
  if (!cacheKey || !content) return;
  const now = Date.now();
  if (visionDescriptionCache.size >= CAPACITY_LIMITS.VISION_CACHE_MAX_ENTRIES) {
    const oldestKey = visionDescriptionCache.keys().next().value;
    if (oldestKey) visionDescriptionCache.delete(oldestKey);
  }
  visionDescriptionCache.set(cacheKey, { content, createdAt: now });
}
