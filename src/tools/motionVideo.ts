import { exec } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import { dbService } from "../database/db.js";
import { slideRenderer } from "../marketing/services/slideRenderer.js";
import { getFfmpegBinary, SceneMediaInput, videoAssembler } from "../marketing/services/videoAssembler.js";
import { resolveVoiceName, saveEdgeTts } from "../marketing/services/edgeTtsHelper.js";
import {
  ensureExt,
  ensureTempDir,
  PresentationSlideInput,
  queuePendingTelegramDocument,
  sanitizeSafeSlug,
  SlideMetric,
  uploadBufferToDrive,
} from "./documents.js";

const execAsync = promisify(exec);

export const MOTION_LIMITS = {
  MAX_SCENES: 6,
  MIN_SCENES: 2,
  MIN_DURATION_SEC: 10,
  MAX_DURATION_SEC: 30,
  DEFAULT_DURATION_SEC: 20,
  MAX_NARRATION_CHARS: 520,
  FPS: 24,
  LOCK_STALE_MS: 180_000,
} as const;

export interface MotionSummarySceneInput {
  title: string;
  subtitle?: string;
  on_screen_text?: string;
  bullets?: string[];
  metrics?: SlideMetric[];
  narration?: string;
}

export interface CreateMotionSummaryVideoParams {
  title: string;
  subtitle?: string;
  aspect_ratio?: "16:9" | "9:16";
  theme?: "dark_executive" | "clean_light";
  scenes: MotionSummarySceneInput[];
  narration_script?: string;
  include_voiceover?: boolean;
  include_music?: boolean;
  target_duration_seconds?: number;
  filename?: string;
  parent_id?: string;
  send_telegram?: boolean;
  userId?: number;
}

interface ActiveMotionRender {
  userId: number;
  title: string;
  startedAt: number;
}

let activeMotionRender: ActiveMotionRender | null = null;
let fontsRegistered = false;

function ensureMotionFonts(): void {
  if (fontsRegistered) return;
  try {
    const boldPath = path.resolve(process.cwd(), "src/marketing/assets/fonts/Silvania-Bold.ttf");
    const regPath = path.resolve(process.cwd(), "src/marketing/assets/fonts/Silvania-Regular.ttf");
    if (fs.existsSync(boldPath)) GlobalFonts.registerFromPath(boldPath, "SilvaniaBold");
    if (fs.existsSync(regPath)) GlobalFonts.registerFromPath(regPath, "SilvaniaRegular");
    fontsRegistered = true;
  } catch {}
}

export function isMotionRenderActive(): boolean {
  if (!activeMotionRender) return false;
  if (Date.now() - activeMotionRender.startedAt > MOTION_LIMITS.LOCK_STALE_MS) {
    activeMotionRender = null;
    return false;
  }
  return true;
}

function drawRoundedRect(ctx: any, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function wrapCanvasText(ctx: any, text: string, maxW: number): string[] {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let curr = "";
  for (const word of words) {
    const candidate = curr ? `${curr} ${word}` : word;
    if (ctx.measureText(candidate).width > maxW && curr) {
      lines.push(curr);
      curr = word;
    } else {
      curr = candidate;
    }
  }
  if (curr) lines.push(curr);
  return lines;
}

/**
 * Renderiza una placa ejecutiva KPI/Bullets compatible tanto con 16:9 (1280x720)
 * como con 9:16 vertical móvil (720x1280) usando las fuentes Silvania y @napi-rs/canvas.
 */
async function renderExecutiveMotionCard(opts: {
  scene: MotionSummarySceneInput;
  sceneIndex: number;
  totalScenes: number;
  deckTitle: string;
  width: number;
  height: number;
  theme: "dark_executive" | "clean_light";
  outputPath: string;
}): Promise<string> {
  ensureMotionFonts();
  const { width, height, scene, sceneIndex, totalScenes, outputPath } = opts;
  const isLight = opts.theme === "clean_light";
  const isVertical = height > width;

  const palette = isLight
    ? {
        bg1: "#F8FAFC",
        bg2: "#E2E8F0",
        card: "rgba(255, 255, 255, 0.94)",
        innerCard: "#F1F5F9",
        accent: "#0284C7",
        accentSoft: "rgba(2, 132, 199, 0.14)",
        border: "rgba(15, 23, 42, 0.12)",
        title: "#0F172A",
        text: "#1E293B",
        muted: "#475569",
      }
    : {
        bg1: "#060C18",
        bg2: "#0F1B33",
        card: "rgba(13, 21, 38, 0.88)",
        innerCard: "rgba(30, 41, 59, 0.72)",
        accent: "#38BDF8",
        accentSoft: "rgba(56, 189, 248, 0.16)",
        border: "rgba(148, 163, 184, 0.20)",
        title: "#F8FAFC",
        text: "#E2E8F0",
        muted: "#94A3B8",
      };

  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");

  const bgGrad = ctx.createLinearGradient(0, 0, width, height);
  bgGrad.addColorStop(0, palette.bg1);
  bgGrad.addColorStop(1, palette.bg2);
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  const glow = ctx.createRadialGradient(width * 0.25, height * 0.22, 30, width * 0.25, height * 0.22, width * 0.7);
  glow.addColorStop(0, isLight ? "rgba(2,132,199,0.12)" : "rgba(56,189,248,0.18)");
  glow.addColorStop(1, "transparent");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);

  const padOuter = isVertical ? 44 : 64;
  const cardX = padOuter;
  const cardY = isVertical ? 64 : 48;
  const cardW = width - padOuter * 2;
  const cardH = height - cardY * 2;

  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.35)";
  ctx.shadowBlur = 28;
  ctx.fillStyle = palette.card;
  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 24);
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1.5;
  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 24);
  ctx.stroke();

  // Franja superior de acento
  ctx.fillStyle = palette.accent;
  drawRoundedRect(ctx, cardX + 36, cardY + 26, isVertical ? 90 : 120, 6, 3);
  ctx.fill();

  // Pill de escena
  const pillText = `BLOQUE ${String(sceneIndex).padStart(2, "0")} / ${String(totalScenes).padStart(2, "0")}  ·  SILVANIA COREAGENT`;
  ctx.font = `bold ${isVertical ? 14 : 15}px SilvaniaBold, sans-serif`;
  const pillW = Math.min(cardW - 72, ctx.measureText(pillText).width + 32);
  const pillX = cardX + 36;
  const pillY = cardY + 48;
  ctx.fillStyle = palette.accentSoft;
  drawRoundedRect(ctx, pillX, pillY, pillW, 34, 17);
  ctx.fill();
  ctx.fillStyle = palette.accent;
  ctx.textBaseline = "middle";
  ctx.fillText(pillText, pillX + 16, pillY + 17);

  let cursorY = pillY + 56;
  const contentW = cardW - 72;

  // Título principal
  const headline = (scene.on_screen_text || scene.title || opts.deckTitle).trim();
  ctx.font = `bold ${isVertical ? 36 : 38}px SilvaniaBold, sans-serif`;
  ctx.fillStyle = palette.title;
  ctx.textBaseline = "top";
  const headlineLines = wrapCanvasText(ctx, headline, contentW).slice(0, 3);
  for (const line of headlineLines) {
    ctx.fillText(line, cardX + 36, cursorY);
    cursorY += isVertical ? 44 : 46;
  }

  // Subtítulo breve
  if (scene.subtitle && scene.subtitle.trim().toLowerCase() !== headline.toLowerCase()) {
    cursorY += 6;
    ctx.font = `${isVertical ? 20 : 19}px SilvaniaRegular, sans-serif`;
    ctx.fillStyle = palette.muted;
    const subLines = wrapCanvasText(ctx, scene.subtitle.trim(), contentW).slice(0, 2);
    for (const sl of subLines) {
      ctx.fillText(sl, cardX + 36, cursorY);
      cursorY += isVertical ? 28 : 26;
    }
  }

  cursorY += 20;

  // KPIs destacados
  const metrics = Array.isArray(scene.metrics) ? scene.metrics.slice(0, 4) : [];
  if (metrics.length > 0) {
    const cols = isVertical ? Math.min(2, metrics.length) : metrics.length;
    const rows = Math.ceil(metrics.length / cols);
    const gap = 18;
    const tileW = (contentW - gap * (cols - 1)) / cols;
    const tileH = isVertical ? 148 : 138;

    metrics.forEach((m, idx) => {
      const r = Math.floor(idx / cols);
      const c = idx % cols;
      const tx = cardX + 36 + c * (tileW + gap);
      const ty = cursorY + r * (tileH + gap);

      ctx.fillStyle = palette.innerCard;
      drawRoundedRect(ctx, tx, ty, tileW, tileH, 16);
      ctx.fill();
      ctx.strokeStyle = palette.border;
      ctx.lineWidth = 1;
      drawRoundedRect(ctx, tx, ty, tileW, tileH, 16);
      ctx.stroke();

      const val = String(m.value || "-");
      const kpiPx = val.length > 12 ? 22 : val.length > 8 ? 27 : 34;
      ctx.font = `bold ${kpiPx}px SilvaniaBold, sans-serif`;
      ctx.fillStyle = palette.accent;
      ctx.textBaseline = "top";
      ctx.fillText(val, tx + 20, ty + 22);

      ctx.font = `${isVertical ? 16 : 15}px SilvaniaRegular, sans-serif`;
      ctx.fillStyle = palette.text;
      const lblLines = wrapCanvasText(ctx, String(m.label || ""), tileW - 40).slice(0, 2);
      lblLines.forEach((ll, li) => {
        ctx.fillText(ll, tx + 20, ty + 74 + li * 22);
      });
    });

    cursorY += rows * (tileH + gap) + 10;
  }

  // Bullets ejecutivos
  const bullets = Array.isArray(scene.bullets) ? scene.bullets.slice(0, 5) : [];
  if (bullets.length > 0 && cursorY < cardY + cardH - 110) {
    const availH = cardY + cardH - 70 - cursorY;
    const boxH = Math.min(availH, Math.max(130, bullets.length * (isVertical ? 76 : 56) + 34));
    ctx.fillStyle = palette.innerCard;
    drawRoundedRect(ctx, cardX + 36, cursorY, contentW, boxH, 16);
    ctx.fill();
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 1;
    drawRoundedRect(ctx, cardX + 36, cursorY, contentW, boxH, 16);
    ctx.stroke();

    let by = cursorY + 24;
    ctx.font = `${isVertical ? 21 : 19}px SilvaniaRegular, sans-serif`;
    for (const b of bullets) {
      if (by > cursorY + boxH - 34) break;
      ctx.fillStyle = palette.accent;
      ctx.fillText("▸", cardX + 58, by);
      ctx.fillStyle = palette.text;
      const bLines = wrapCanvasText(ctx, String(b), contentW - 74).slice(0, 2);
      for (const bl of bLines) {
        if (by > cursorY + boxH - 26) break;
        ctx.fillText(bl, cardX + 86, by);
        by += isVertical ? 28 : 26;
      }
      by += 10;
    }
  }

  // Pie corporativo
  const footerY = cardY + cardH - 34;
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(cardX + 36, footerY - 20);
  ctx.lineTo(cardX + cardW - 36, footerY - 20);
  ctx.stroke();

  ctx.font = `bold ${isVertical ? 15 : 16}px SilvaniaBold, sans-serif`;
  ctx.fillStyle = palette.title;
  ctx.textBaseline = "middle";
  ctx.fillText(opts.deckTitle.slice(0, 48), cardX + 36, footerY);

  ctx.fillStyle = palette.accent;
  const site = "silvania.ai";
  const siteW = ctx.measureText(site).width;
  ctx.fillText(site, cardX + cardW - 36 - siteW, footerY);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, canvas.toBuffer("image/jpeg", 92));
  return outputPath;
}

function clampNarrationScript(raw: string): string {
  const clean = String(raw || "")
    .replace(/[*_`#>\[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= MOTION_LIMITS.MAX_NARRATION_CHARS) return clean;
  const slice = clean.slice(0, MOTION_LIMITS.MAX_NARRATION_CHARS);
  const lastPunct = Math.max(slice.lastIndexOf("."), slice.lastIndexOf("!"));
  if (lastPunct > MOTION_LIMITS.MAX_NARRATION_CHARS * 0.65) {
    return slice.slice(0, lastPunct + 1).trim();
  }
  return `${slice.replace(/\s+\S*$/, "").trim()}.`;
}

async function createAudioBedForMotion(opts: {
  narrationText: string;
  targetDurationSec: number;
  includeVoiceover: boolean;
  includeMusic: boolean;
  audioOutPath: string;
  userId: number;
}): Promise<{ audioPath: string; voiceUsed: boolean; musicTrackPath?: string }> {
  const ffmpegBin = getFfmpegBinary();
  const musicCandidate = path.resolve(
    process.cwd(),
    "src/marketing/assets/music/productividad_corporativa/flujo_ejecutivo_01.mp3"
  );
  const hasCorpMusic = opts.includeMusic && fs.existsSync(musicCandidate);

  if (opts.includeVoiceover && opts.narrationText.length >= 12) {
    try {
      const dbVoice = opts.userId ? await dbService.getUserVoice(opts.userId).catch(() => null) : null;
      const resolvedVoice = resolveVoiceName(dbVoice || "Alvaro");
      await saveEdgeTts(opts.narrationText, opts.audioOutPath, { voice: resolvedVoice, rate: "+3%" });
      if (fs.existsSync(opts.audioOutPath) && fs.statSync(opts.audioOutPath).size > 512) {
        return {
          audioPath: opts.audioOutPath,
          voiceUsed: true,
          musicTrackPath: hasCorpMusic ? musicCandidate : undefined,
        };
      }
    } catch (ttsErr: any) {
      console.warn("⚠️ [MotionVideo] Edge-TTS no disponible, usando pista de audio alternativa:", ttsErr?.message || ttsErr);
    }
  }

  // Fallback limpio (sin voz TTS): música corporativa recortada a duración objetivo o silencio MP3
  const dur = Math.max(MOTION_LIMITS.MIN_DURATION_SEC, Math.min(MOTION_LIMITS.MAX_DURATION_SEC, opts.targetDurationSec));
  if (hasCorpMusic) {
    const trimCmd = `"${ffmpegBin}" -y -stream_loop -1 -i "${musicCandidate}" -t ${dur} -af "volume=0.22,afade=t=in:st=0:d=0.8,afade=t=out:st=${Math.max(1, dur - 1.2).toFixed(2)}:d=1.2" -c:a libmp3lame -q:a 6 "${opts.audioOutPath}"`;
    await execAsync(trimCmd, { timeout: 30_000 });
    return { audioPath: opts.audioOutPath, voiceUsed: false };
  }

  const silenceCmd = `"${ffmpegBin}" -y -f lavfi -i anullsrc=r=44100:cl=stereo -t ${dur} -c:a libmp3lame -q:a 9 "${opts.audioOutPath}"`;
  await execAsync(silenceCmd, { timeout: 30_000 });
  return { audioPath: opts.audioOutPath, voiceUsed: false };
}

/**
 * Genera un vídeo resumen ejecutivo corto con Motion Graphics 2D ligeros (`@napi-rs/canvas` + `FFmpeg` Ken Burns/xfade)
 * usando cola única global (1 render a la vez) y límites estrictos anti-disparo de cómputo.
 */
export async function createMotionSummaryVideoTool(
  params: CreateMotionSummaryVideoParams
): Promise<string> {
  const userId = params.userId || 0;
  const title = String(params.title || "").trim() || "Resumen Ejecutivo Silvania";

  if (isMotionRenderActive()) {
    return (
      `⏳ **Cola única ocupada:** ahora mismo se está renderizando "${activeMotionRender?.title}". ` +
      `Para proteger CPU y RAM en el servidor, solo ejecutamos 1 render FFmpeg a la vez. Inténtalo de nuevo en unos 20–30 segundos.`
    );
  }

  const tempDir = ensureTempDir();
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const aspectRatio: "16:9" | "9:16" = params.aspect_ratio === "9:16" ? "9:16" : "16:9";
  const width = aspectRatio === "9:16" ? 720 : 1280;
  const height = aspectRatio === "9:16" ? 1280 : 720;
  const theme = params.theme === "clean_light" ? "clean_light" : "dark_executive";
  const sendToTelegram = params.send_telegram !== false;
  const targetDur = Math.max(
    MOTION_LIMITS.MIN_DURATION_SEC,
    Math.min(MOTION_LIMITS.MAX_DURATION_SEC, Number(params.target_duration_seconds || MOTION_LIMITS.DEFAULT_DURATION_SEC))
  );

  // Acotar escenas entre 2 y 6 (si llega 1 sola escena, añadir portada ejecutiva automáticamente)
  const rawScenes = Array.isArray(params.scenes) ? params.scenes.filter((s) => s && (s.title || s.on_screen_text || s.metrics?.length || s.bullets?.length)) : [];
  const normalizedScenes: MotionSummarySceneInput[] =
    rawScenes.length === 0
      ? [
          { title, subtitle: params.subtitle || "Resumen Ejecutivo", narration: title },
          { title: "Siguiente paso", bullets: ["Revisar propuesta en Drive", "Confirmar próximos hitos"], narration: "Accede al resumen completo para revisar los siguientes pasos." },
        ]
      : rawScenes.length === 1
        ? [
            { title, subtitle: params.subtitle || "Presentación Ejecutiva", narration: params.subtitle ? `${title}. ${params.subtitle}.` : title },
            rawScenes[0],
          ]
        : rawScenes.slice(0, MOTION_LIMITS.MAX_SCENES);

  const combinedNarration = clampNarrationScript(
    params.narration_script ||
      normalizedScenes
        .map((s) => s.narration || [s.title, ...(s.bullets || []).slice(0, 2)].filter(Boolean).join(". "))
        .join(". ")
  );

  const intermediatePaths: string[] = [];
  let assembledVideoPath = "";

  activeMotionRender = { userId, title, startedAt: Date.now() };
  try {
    const sceneInputs: SceneMediaInput[] = [];
    for (let i = 0; i < normalizedScenes.length; i++) {
      const s = normalizedScenes[i];
      const imgPath = path.join(tempDir, `motion_scene_${stamp}_${i + 1}.jpg`);
      intermediatePaths.push(imgPath);

      const useStructuredCard =
        aspectRatio === "9:16" ||
        theme === "clean_light" ||
        (s.metrics && s.metrics.length > 0) ||
        (s.bullets && s.bullets.length > 0);

      if (useStructuredCard) {
        await renderExecutiveMotionCard({
          scene: s,
          sceneIndex: i + 1,
          totalScenes: normalizedScenes.length,
          deckTitle: title,
          width,
          height,
          theme,
          outputPath: imgPath,
        });
      } else {
        await slideRenderer.renderSceneSlide({
          sceneIndex: i + 1,
          totalScenes: normalizedScenes.length,
          title: s.title || title,
          subtitle: s.subtitle || params.subtitle,
          onScreenText: s.on_screen_text || s.title,
          product: "coreagent",
          width,
          height,
          outputPath: imgPath,
        });
      }

      sceneInputs.push({
        sceneNumber: i + 1,
        narrationText: s.narration || s.title || "Resumen ejecutivo",
        imagePath: imgPath,
      });
    }

    const rawAudioPath = path.join(tempDir, `motion_audio_${stamp}.mp3`);
    intermediatePaths.push(rawAudioPath);
    const audioBed = await createAudioBedForMotion({
      narrationText: combinedNarration,
      targetDurationSec: targetDur,
      includeVoiceover: params.include_voiceover !== false,
      includeMusic: params.include_music !== false,
      audioOutPath: rawAudioPath,
      userId,
    });

    const slug = sanitizeSafeSlug(params.filename || title, "resumen_motion");
    const outFileName = ensureExt(slug, ".mp4");
    const assembled = await videoAssembler.assembleVideo(sceneInputs, audioBed.audioPath, `${stamp}_${outFileName}`, {
      width,
      height,
      fps: MOTION_LIMITS.FPS,
      visualStyle: theme === "clean_light" ? "modern_clean" : "high_contrast_tech",
      transitionStyle: "auto",
      enableZoomPan: true,
      musicTrackPath: audioBed.musicTrackPath,
      musicVolume: 0.1,
      timeoutMs: 120_000,
    });
    assembledVideoPath = assembled.videoPath;

    const sizeMb = (assembled.fileSizeBytes / (1024 * 1024)).toFixed(2);
    const hasGoogle = userId ? Boolean(await dbService.getUserToken(userId).catch(() => null)) : false;
    let driveLine = "";

    if (hasGoogle) {
      const mp4Buffer = fs.readFileSync(assembledVideoPath);
      const up = await uploadBufferToDrive({
        userId,
        name: outFileName,
        targetMimeType: "video/mp4",
        sourceMimeType: "video/mp4",
        buffer: mp4Buffer,
        parentId: params.parent_id || "silvania/presentaciones",
      }).catch(() => null);
      if (up && up.ok) {
        driveLine = `\n☁️ **Copia en Google Drive:** [${up.name}](${up.link}) (ID: \`${up.fileId}\`)`;
      }
    }

    if (sendToTelegram && userId) {
      queuePendingTelegramDocument(
        userId,
        assembledVideoPath,
        outFileName,
        `🎬 ${title} (${normalizedScenes.length} escenas · ${aspectRatio} · ${assembled.durationSeconds.toFixed(0)}s)`,
        "video"
      );
      assembledVideoPath = ""; // transferida propiedad temporal a la cola Telegram (se limpia tras enviar o por TTL)
    }

    return (
      `✅ **Vídeo Motion Resumen generado (${normalizedScenes.length} escenas · ${aspectRatio} · ${assembled.durationSeconds.toFixed(1)}s · ${sizeMb} MB)**\n\n` +
      `🎬 **${outFileName}** (${width}x${height} @ ${MOTION_LIMITS.FPS}fps · ${audioBed.voiceUsed ? "con locución neural" : "pista musical/silencio"})\n` +
      `${sendToTelegram && userId ? "📎 Adjuntado como vídeo MP4 en el chat." : "Renderizado local completado."}${driveLine}`
    );
  } finally {
    activeMotionRender = null;
    for (const tmp of intermediatePaths) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    }
    if (assembledVideoPath) {
      try { if (fs.existsSync(assembledVideoPath)) fs.unlinkSync(assembledVideoPath); } catch {}
    }
  }
}

export type { PresentationSlideInput };
