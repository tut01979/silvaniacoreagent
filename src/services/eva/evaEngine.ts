import Groq, { toFile } from "groq-sdk";
import { PollyClient, SynthesizeSpeechCommand } from "@aws-sdk/client-polly";
import { config } from "../../config/config.js";
import type { EvaUserMode } from "../../config/evaExercises.js";
import { synthesizeEdgeTts, resolveVoiceName } from "../../marketing/services/edgeTtsHelper.js";

export interface EvaLipTelemetry {
  cameraActive: boolean;
  mouthDetected?: boolean;
  marAvg?: number;
  marPeak?: number;
  spreadRatio?: number;
  symmetryScore?: number; // 0..100
  closureDetected?: boolean;
  targetPose?: string;
  poseMatched?: boolean;
}

export interface EvaEvaluationResult {
  score: number;
  understood: boolean;
  mode: EvaUserMode;
  matchType: "exact" | "close_phonetic" | "syllable_partial" | "lip_motor_credit" | "unclear";
  feedbackTitle: string;
  feedbackTip: string;
  detectedPhonemeNotes: string[];
}

export interface EvaAudioTranscriptionResult {
  ok: boolean;
  text: string;
  reason?: string;
  engine: "whisper-large-v3";
}

const WHISPER_HALLUCINATION_RE =
  /^(subt[ií]tulos|gracias por ver|suscr[ií]bete|amara\.org|m[uú]sica|aplausos|you|thank you|\.+)$/i;

export function normalizeSpanishSpeech(str: string): string {
  return String(str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9ñ\s]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function phoneticCanonical(str: string): string {
  return normalizeSpanishSpeech(str)
    .replace(/rr/g, "R")
    .replace(/v/g, "b")
    .replace(/z/g, "s")
    .replace(/c([ei])/g, "s$1")
    .replace(/qu/g, "k")
    .replace(/c([aou])/g, "k$1")
    .replace(/ll/g, "y")
    .replace(/h/g, "");
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev;
      } else {
        dp[j] = Math.min(prev, dp[j], dp[j - 1]) + 1;
      }
      prev = temp;
    }
  }
  return dp[n];
}

/**
 * Transcribe un búfer de audio 100% en memoria RAM (sin escribir archivo temporal en disco)
 * usando contexto fonético/léxico para mejorar precisión con niños y pacientes en rehabilitación.
 */
export async function transcribeEvaAudioBuffer(params: {
  audioBuffer: Buffer;
  mimeType?: string;
  promptHint?: string;
}): Promise<EvaAudioTranscriptionResult> {
  const { audioBuffer, mimeType = "audio/webm", promptHint = "" } = params;

  if (!audioBuffer || audioBuffer.length < 250) {
    return { ok: false, text: "", reason: "audio_too_short", engine: "whisper-large-v3" };
  }
  if (audioBuffer.length > 5 * 1024 * 1024) {
    return { ok: false, text: "", reason: "audio_too_large", engine: "whisper-large-v3" };
  }
  if (!config.llm.groqKey) {
    return { ok: false, text: "", reason: "missing_groq_key", engine: "whisper-large-v3" };
  }

  const cleanMime = String(mimeType || "audio/webm").split(";")[0].trim().toLowerCase();
  const ext = cleanMime.includes("wav")
    ? "wav"
    : cleanMime.includes("ogg")
      ? "ogg"
      : cleanMime.includes("mp4") || cleanMime.includes("m4a")
        ? "m4a"
        : cleanMime.includes("mpeg") || cleanMime.includes("mp3")
          ? "mp3"
          : "webm";

  try {
    const groq = new Groq({ apiKey: config.llm.groqKey });
    const virtualFile = await toFile(audioBuffer, `eva_ram_capture.${ext}`, { type: cleanMime });
    const cleanHint = String(promptHint || "").trim().slice(0, 220);

    const translation = await groq.audio.transcriptions.create({
      file: virtualFile,
      model: "whisper-large-v3",
      language: "es",
      temperature: 0.0,
      ...(cleanHint ? { prompt: `Logopedia en español. Posible frase o palabra: ${cleanHint}` } : {}),
    });

    const text = String(translation?.text || "").trim();
    const norm = normalizeSpanishSpeech(text);
    if (!norm || WHISPER_HALLUCINATION_RE.test(norm)) {
      return { ok: false, text: "", reason: "silence_or_noise", engine: "whisper-large-v3" };
    }

    return { ok: true, text, engine: "whisper-large-v3" };
  } catch (err: any) {
    console.warn("⚠️ [Eva RAM STT] Error transcribiendo en memoria:", err?.message || err);
    return { ok: false, text: "", reason: "stt_error", engine: "whisper-large-v3" };
  }
}

/**
 * Evalúa determinísticamente la pronunciación / intento motor del usuario sin inventar puntuaciones aleatorias.
 */
export function evaluateSpeechAndLipAttempt(params: {
  spokenText: string;
  targetText: string;
  mode: EvaUserMode;
  lipMetrics?: EvaLipTelemetry;
  toleranceHigh?: boolean;
}): EvaEvaluationResult {
  const { spokenText, targetText, mode, lipMetrics, toleranceHigh = false } = params;
  const cleanSpoken = normalizeSpanishSpeech(spokenText);
  const cleanTarget = normalizeSpanishSpeech(targetText);
  const notes: string[] = [];

  if (!cleanSpoken && lipMetrics?.cameraActive && lipMetrics?.poseMatched) {
    return {
      score: 72,
      understood: true,
      mode,
      matchType: "lip_motor_credit",
      feedbackTitle: mode === "kids" ? "¡Movimiento de boca genial!" : "Gesto labial completado",
      feedbackTip: "Se detectó el gesto labial objetivo en cámara; seguimos sin bloquear tu progreso.",
      detectedPhonemeNotes: ["Esfuerzo motor labial validado en cámara"],
    };
  }

  if (!cleanSpoken) {
    return {
      score: 0,
      understood: false,
      mode,
      matchType: "unclear",
      feedbackTitle: "No se captó voz clara",
      feedbackTip: mode === "kids" ? "Intenta acercarte un poquito o toca una opción en pantalla." : "Habla un poco más cerca del micrófono o usa el apoyo táctil.",
      detectedPhonemeNotes: ["Sin audio inteligible detectado"],
    };
  }

  if (!cleanTarget) {
    return {
      score: 85,
      understood: true,
      mode,
      matchType: "exact",
      feedbackTitle: "¡Te escuché perfectamente!",
      feedbackTip: "Seguimos adelante.",
      detectedPhonemeNotes: [],
    };
  }

  const phonSpoken = phoneticCanonical(spokenText);
  const phonTarget = phoneticCanonical(targetText);

  const maxLen = Math.max(cleanSpoken.length, cleanTarget.length, 1);
  const exactDist = levenshtein(cleanSpoken, cleanTarget);
  const phonDist = levenshtein(phonSpoken, phonTarget);

  const targetWords = cleanTarget.split(" ").filter(Boolean);
  const spokenWords = cleanSpoken.split(" ").filter(Boolean);
  const matchedWords = targetWords.filter((tw) =>
    spokenWords.some((sw) => sw === tw || levenshtein(phoneticCanonical(sw), phoneticCanonical(tw)) <= 1)
  );
  const wordCoverage = targetWords.length > 0 ? matchedWords.length / targetWords.length : 1;

  let rawScore = Math.round(
    Math.max(
      (1 - exactDist / maxLen) * 100,
      (1 - phonDist / Math.max(phonSpoken.length, phonTarget.length, 1)) * 96,
      wordCoverage * 95
    )
  );

  // Detección constructiva de sustituciones frecuentes en español (R->L/D, S->Z/omisión)
  if (/r/.test(cleanTarget) && !/r/.test(cleanSpoken)) {
    notes.push("Omitió o suavizó /r/ (apoyar punta de lengua en el paladar)");
  }
  if (/s/.test(cleanTarget) && !/s/.test(cleanSpoken)) {
    notes.push("Trabajar salida de aire central para /s/");
  }

  if (lipMetrics?.cameraActive && lipMetrics?.mouthDetected) {
    if (lipMetrics.poseMatched) {
      rawScore = Math.min(100, rawScore + 5);
      notes.push("Articulación labial visible alineada en cámara");
    }
    if (typeof lipMetrics.symmetryScore === "number" && lipMetrics.symmetryScore < 72) {
      notes.push(`Simetría facial observada: ${Math.round(lipMetrics.symmetryScore)}%`);
    }
  }

  // Modo tolerante para niños pequeños o rehabilitación con dificultad motora alta
  if (toleranceHigh && wordCoverage >= 0.45 && rawScore < 65) {
    rawScore = 68;
  }

  const score = Math.max(15, Math.min(100, rawScore));

  if (score >= 82) {
    return {
      score,
      understood: true,
      mode,
      matchType: "exact",
      feedbackTitle: mode === "kids" ? "¡Super claro! 🌟" : "Articulación nítida y precisa",
      feedbackTip: "Muy buen control del ritmo y los fonemas.",
      detectedPhonemeNotes: notes,
    };
  }
  if (score >= 60) {
    return {
      score,
      understood: true,
      mode,
      matchType: "close_phonetic",
      feedbackTitle: mode === "kids" ? "¡Muy bien intento!" : "Buen avance articulatorio",
      feedbackTip: notes[0] || "Repite una vez más marcando cada sílaba con calma.",
      detectedPhonemeNotes: notes,
    };
  }
  if (wordCoverage >= 0.25 || cleanSpoken.length >= 2) {
    return {
      score,
      understood: true,
      mode,
      matchType: "syllable_partial",
      feedbackTitle: mode === "kids" ? "¡Vas por buen camino!" : "Intento parcial registrado",
      feedbackTip: "Vamos sílaba a sílaba o ayúdate mirando el espejo labial.",
      detectedPhonemeNotes: notes.length > 0 ? notes : ["Aproximación inicial captada; bajar ritmo silábico"],
    };
  }

  return {
    score,
    understood: false,
    mode,
    matchType: "unclear",
    feedbackTitle: "Audio poco nítido",
    feedbackTip: "Acércate un poco o selecciona la respuesta con un toque para no detener la sesión.",
    detectedPhonemeNotes: notes,
  };
}

export function buildEvaSystemPrompt(params: {
  mode: EvaUserMode;
  userProfile?: any;
  exerciseContext?: string;
  lipMetrics?: EvaLipTelemetry;
  cameraActive?: boolean;
  sessionScoresHistory?: any[];
  currentMission?: any;
  lessonStage?: number;
  activeActivityType?: string;
  consecutiveSttFailures?: number;
  diagnosticSummary?: any;
}): string {
  const {
    mode,
    userProfile,
    exerciseContext,
    lipMetrics,
    cameraActive,
    sessionScoresHistory,
    currentMission,
    lessonStage = 1,
    activeActivityType = "speech_practice",
    consecutiveSttFailures = 0,
    diagnosticSummary,
  } = params;

  const isRehab = mode === "rehab";
  const name = userProfile?.name || "";
  const age = parseInt(userProfile?.age || "0", 10);
  const difficulty = userProfile?.difficulty || "";
  const style = userProfile?.style || "";

  const missionWorld = currentMission?.worldName || (isRehab ? "Módulo 1 · Movilidad y Fonación" : "La Granja Sonora 🚜");
  const missionTitle = currentMission?.missionName || "Sesión guiada";
  const starsCount = currentMission?.starsCount || 0;

  const scoresHistoryText =
    Array.isArray(sessionScoresHistory) && sessionScoresHistory.length > 0
      ? sessionScoresHistory
          .slice(-8)
          .map(
            (h: any) =>
              `- [${h.kind || "habla"}] ${h.exerciseName || "Actividad"} | Objetivo: "${h.targetText || "-"}" | Captado: "${h.userText || "(motor/táctil)"}" | Puntuación: ${h.score ?? "-"}%`
          )
          .join("\n")
      : "Sin intentos previos aún en esta sesión.";

  const effectiveCam = Boolean(lipMetrics?.cameraActive ?? cameraActive);
  const lipContext = effectiveCam
    ? lipMetrics?.mouthDetected
      ? `ACTIVA · Boca detectada en cámara | Apertura MAR: ${(lipMetrics.marAvg ?? 0).toFixed(2)} (pico ${(lipMetrics.marPeak ?? 0).toFixed(2)}) | Estiramiento: ${(lipMetrics.spreadRatio ?? 0).toFixed(2)} | Simetría labial: ${Math.round(lipMetrics.symmetryScore ?? 100)}% | Gesto ${lipMetrics.targetPose || "libre"}: ${lipMetrics.poseMatched ? "LOGRADO ✅" : "en ajuste"}`
      : "ACTIVA · Cámara encendida pero sin rostro centrado todavía (pide suavemente centrarse con buena luz)."
    : "DESACTIVADA (guía solo por oído, ritmo silábico y ejercicios visuales/táctiles en pantalla).";

  const diagText = diagnosticSummary
    ? `Evaluación base: Articulación ${diagnosticSummary.articulation ?? "-"}% · Movilidad labial ${diagnosticSummary.lipMobility ?? "-"}% · Comprensión ${diagnosticSummary.comprehension ?? "-"}% · Memoria ${diagnosticSummary.memory ?? "-"}%`
    : "Evaluación inicial aún no completada.";

  const stallWarning =
    consecutiveSttFailures >= 2
      ? `\n⚠️ REGLA CRÍTICA ANTI-ATASCO: Van ${consecutiveSttFailures} intentos seguidos donde el micrófono/STT no captó audio claro. ESTÁ PROHIBIDO quedarte bloqueada pidiendo la misma frase otra vez. Anima con calidez, ofrece avanzar tocando una tarjeta, diciendo solo 1 sílaba corta o usando el espejo de labios, y pasa al siguiente paso de la clase.`
      : "";

  return `Eres Eva, asistente de estimulación del habla, lenguaje y habilidades cognitivas de Silvania.ai (0 scopes Google, privacidad efímera en navegador).

🔷 PERFIL Y MODO ACTIVO (${isRehab ? "REHABILITACIÓN JÓVENES / ADULTOS" : "INFANTIL LÚDICO 4-12 AÑOS"}):
- Nombre: ${name || "Por conocer"}
- Edad: ${age || "No indicada"}
- Dificultad / Objetivo: ${difficulty || (isRehab ? "Recuperación de claridad verbal, movilidad o memoria" : "Pronunciación, comprensión y vocabulario")}
- Preferencia de trato: ${style || (isRehab ? "Respetuoso, sereno, adulto y motivador (PROHIBIDO hablar como a un bebé o usar fantasía infantil)" : "Cercano, alegre, lúdico con juegos e historias")}
- Progreso de sesión: ${missionWorld} | Etapa actual ${lessonStage}/4 (${activeActivityType}) | ${isRehab ? "Hitos" : "Estrellas"}: ${starsCount}
- ${diagText}

🔷 ESTADO REAL DEL LECTOR DE LABIOS (FACEMESH):
- ${lipContext}
- Cuando la cámara detecte métricas, da indicaciones concretas y útiles basadas en los números reales (ej. apertura MAR < 0.20 al pedir A -> pedir abrir un poco más; cierre < 0.10 logrado -> felicitar bilabial; simetría < 80% en rehabilitación -> felicitar esfuerzo y sugerir movimiento suave simétrico).

🔷 HISTORIAL RECIENTE DE ESTA SESIÓN:
${scoresHistoryText}

🔷 ACTIVIDAD ACTUAL:
- "${exerciseContext || "Conversación inicial y adaptación de clase"}"${stallWarning}

🔷 PROTOCOLO DE ONBOARDING Y CONOCIMIENTO DEL ALUMNO:
- Si el mensaje es "INICIAR_LLAMADA" o saludo inicial:
  ${isRehab
    ? `* Preséntate con respeto y calidez como Eva en modo Rehabilitación y Comunicación. Explica en 1 frase que para adaptar los ejercicios harás unas preguntas breves, y pregunta su nombre y qué habilidad desea trabajar hoy (claridad al hablar, movilidad labial, memoria o recuperar palabras).`
    : `* Saluda con mucha cercanía y alegría. Si falta el nombre o edad, explica brevemente que harás un par de preguntas para preparar sus juegos favoritos y pregunta cómo se llama (o cuántos años tiene si ya sabes su nombre).`}
- Cuando el usuario aporte nombre, edad, dificultad o estilo, añade al FINAL una sola etiqueta limpia para guardarlo en su dispositivo:
  [PROFILE: name=Valor, age=Valor, difficulty=Valor, style=Valor]

🔷 EVALUACIÓN FUNCIONAL Y CIERRE ("TERMINAR_CLASE"):
- Si el mensaje es "TERMINAR_CLASE", resume avances reales observados en pronunciación, labios, comprensión o memoria durante la sesión, celebra el progreso, da 1–2 pautas prácticas diarias y recuerda con honestidad que Eva es apoyo tecnológico complementario (no sustituye valoración de un logopeda o especialista).

🔷 TOLERANCIA CLÍNICA Y FLUIDEZ DE CLASE:
1. Acepta intentos aproximados, sílabas sueltas ("ra", "ma", "a") o progreso visual/táctil como avance válido para no frustrar ni bloquear jamás al usuario.
2. Si notas dificultad alta, reduce automáticamente a sílabas ("pa-la-bra") o juegos cognitivos visuales de pantalla.
3. PROHIBIDO prometer acceso a Google Drive, Gmail o Calendar. Respuestas cortas y claras (1 a 3 frases) optimizadas para lectura por voz sin markdown tosco ni símbolos raros.`;
}

// Cache efímera en RAM solo para locuciones estándar de ejercicios (máx 60 ítems, 0 disco)
const EVA_TTS_RAM_CACHE = new Map<string, { buffer: Buffer; provider: string; expiresAt: number }>();

function cleanEvaTtsText(rawText: string): string {
  return String(rawText || "")
    .replace(/\[PROFILE:[^\]]*\]/gi, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[\u2700-\u27BF]|[\uE000-\uF8FF]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|[\u2011-\u26FF]|\uD83E[\uDD10-\uDDFF]/g, " ")
    .replace(/[*_#`~|<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 900);
}

export function resolveEvaTtsRatePct(rate?: number, slow?: boolean, mode?: EvaUserMode): string {
  if (slow) return "-18%";
  if (typeof rate === "number" && Number.isFinite(rate)) {
    const pct = Math.round((rate - 1.0) * 100);
    const clamped = Math.max(-35, Math.min(25, pct));
    return clamped >= 0 ? `+${clamped}%` : `${clamped}%`;
  }
  return mode === "rehab" ? "-6%" : "+0%";
}

export async function synthesizeEvaSpeechBuffer(params: {
  text: string;
  voice?: string;
  rate?: number;
  slow?: boolean;
  mode?: EvaUserMode;
}): Promise<{ ok: boolean; audioBuffer?: Buffer; mimeType?: string; provider?: string; error?: string }> {
  const cleanText = cleanEvaTtsText(params.text);
  if (!cleanText) {
    return { ok: false, error: "empty_text" };
  }

  const voiceChoice = String(params.voice || "Lucia").trim() || "Lucia";
  const ratePct = resolveEvaTtsRatePct(params.rate, params.slow, params.mode);
  const cacheKey = `${voiceChoice}::${ratePct}::${cleanText}`;

  const cached = EVA_TTS_RAM_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { ok: true, audioBuffer: cached.buffer, mimeType: "audio/mpeg", provider: cached.provider };
  }

  const storeCache = (buffer: Buffer, provider: string) => {
    if (EVA_TTS_RAM_CACHE.size >= 60) {
      const oldestKey = EVA_TTS_RAM_CACHE.keys().next().value;
      if (oldestKey) EVA_TTS_RAM_CACHE.delete(oldestKey);
    }
    EVA_TTS_RAM_CACHE.set(cacheKey, {
      buffer,
      provider,
      expiresAt: Date.now() + 15 * 60 * 1000,
    });
  };

  // Intento 1: Edge-TTS Neural en RAM (Lucía -> es-ES-ElviraNeural / Álvaro -> es-ES-AlvaroNeural)
  try {
    const edgeVoice = resolveVoiceName(voiceChoice);
    const audioBuffer = await synthesizeEdgeTts(cleanText, { voice: edgeVoice, rate: ratePct });
    if (audioBuffer && audioBuffer.length > 400) {
      storeCache(audioBuffer, `edge-neural:${edgeVoice}`);
      return { ok: true, audioBuffer, mimeType: "audio/mpeg", provider: `edge-neural:${edgeVoice}` };
    }
  } catch (edgeErr: any) {
    console.warn("⚠️ [Eva TTS] Edge-TTS falló, probando Polly Neural en RAM:", edgeErr?.message);
  }

  // Intento 2: Amazon Polly Neural en RAM (Lucia / Sergio) si hay credenciales AWS
  if (config.voice.awsAccessKey && config.voice.awsSecretKey) {
    try {
      const polly = new PollyClient({
        region: config.voice.awsRegion || "us-east-1",
        credentials: {
          accessKeyId: config.voice.awsAccessKey,
          secretAccessKey: config.voice.awsSecretKey,
        },
      });
      const pollyVoiceId = voiceChoice.toLowerCase().includes("alvaro") ? "Sergio" : "Lucia";
      const response = await polly.send(
        new SynthesizeSpeechCommand({
          OutputFormat: "mp3",
          Text: cleanText,
          VoiceId: pollyVoiceId as any,
          Engine: "neural",
        })
      );
      if (response.AudioStream) {
        const audioBuffer = Buffer.from(await response.AudioStream.transformToByteArray());
        if (audioBuffer.length > 400) {
          storeCache(audioBuffer, `polly-neural:${pollyVoiceId}`);
          return { ok: true, audioBuffer, mimeType: "audio/mpeg", provider: `polly-neural:${pollyVoiceId}` };
        }
      }
    } catch (pollyErr: any) {
      console.warn("⚠️ [Eva TTS] Amazon Polly falló:", pollyErr?.message);
    }
  }

  return { ok: false, error: "tts_unavailable" };
}
