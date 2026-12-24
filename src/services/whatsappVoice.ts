import fs from "fs";
import path from "path";
import { config } from "../config/config.js";
import { llmService } from "./llm.js";
import { correctTranscription, voiceService } from "./voice.js";
import { unipileService, type UnipileAudioAttachment, type UnipileSendResult } from "./unipileService.js";
import { formatSafeErrorForLog, formatSafeOpaqueRef } from "./security.js";

export interface WhatsAppInboundTranscriptionResult {
  ok: boolean;
  text: string;
  reason?: "too_long" | "download_failed" | "stt_error";
  userErrorMessage?: string;
}

export interface WhatsAppVoiceSendOutcome {
  ok: boolean;
  textSent: boolean;
  simulatedText?: boolean;
  textError?: string;
  voiceAttempted: boolean;
  voiceSent: boolean;
  simulatedVoice?: boolean;
  voiceError?: string;
}

export interface WhatsAppVoiceDeps {
  downloadAttachment?: (opts: {
    chatId: string;
    messageId?: string;
    attachmentId?: string;
    accountId?: string;
    directUrl?: string;
  }) => Promise<{ ok: boolean; buffer?: Buffer; mimeType?: string; error?: string }>;
  transcribe?: (filePath: string) => Promise<string>;
  textToSpeech?: (
    text: string,
    userId: number,
    voiceChoice?: string,
    maxChunkChars?: number
  ) => Promise<string[]>;
  sendText?: (chatId: string, text: string, accountId?: string) => Promise<UnipileSendResult>;
  sendVoiceNote?: (
    chatId: string,
    audioInput: Buffer | string,
    opts?: { accountId?: string; mimeType?: string; filename?: string }
  ) => Promise<UnipileSendResult>;
}

/**
 * Por defecto WhatsApp solo envía nota de voz cuando el usuario entra con nota de voz (o la pide).
 * Si se configura WHATSAPP_VOICE_REPLIES=always|siempre, enviará audio también en mensajes de texto.
 */
export function isWhatsAppVoiceRepliesEnabled(): boolean {
  const raw = String(process.env.WHATSAPP_VOICE_REPLIES ?? "").trim().toLowerCase();
  return ["always", "all", "siempre", "force"].includes(raw);
}

/** Convierte Markdown básico de Telegram/LLM a formato limpio de WhatsApp. */
export function formatWhatsAppReplyText(text: string): string {
  if (!text) return "";
  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1: $2")
    .replace(/\*\*([^*]+)\*\*/g, "*$1*")
    .replace(/__([^_]+)__/g, "*$1*")
    .replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
    .trim();
}

/** Limpia el texto completo para locución íntegra por WhatsApp (sin recortes ni frases de "en pantalla"). */
export function buildFullWhatsAppSpeechText(text: string): string {
  if (!text) return "";
  let clean = text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1")
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, " el enlace indicado en el mensaje ")
    .replace(/([a-zA-Z0-9._%+-]+)@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g, "$1 arroba $2")
    .replace(/[━─═─_-]{3,}/g, ". ")
    .replace(/[\u2700-\u27BF]|[\uE000-\uF8FF]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|[\u2011-\u26FF]|\uD83E[\uDD10-\uDDFF]/g, " ")
    .replace(/^\s*[-*•]\s+/gm, ", ")
    .replace(/[*_#`~<>|=+[\]]/g, " ")
    .replace(/(\d{1,2}):(\d{2})/g, "$1 y $2")
    .replace(/\n+/g, ". ")
    .replace(/\s*\.\s*\./g, ".")
    .replace(/\s+/g, " ")
    .trim();
  return clean;
}

export function getWhatsAppVoiceMaxSeconds(): number {
  const parsed = Number.parseInt(String(process.env.WHATSAPP_VOICE_MAX_SECONDS || "90").trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 90;
  return Math.min(Math.max(parsed, 15), 300);
}

export function resolveAudioExtension(mimeType?: string, url?: string): string {
  const m = String(mimeType || "").toLowerCase();
  if (m.includes("ogg") || m.includes("opus")) return ".ogg";
  if (m.includes("mpeg") || m.includes("mp3")) return ".mp3";
  if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return ".m4a";
  if (m.includes("wav")) return ".wav";
  if (m.includes("webm")) return ".webm";

  const u = String(url || "").toLowerCase();
  const extMatch = u.match(/\.(ogg|opus|mp3|m4a|mp4|wav|webm)(?:[?#]|$)/);
  if (extMatch) return extMatch[1] === "opus" ? ".ogg" : `.${extMatch[1]}`;
  return ".ogg";
}

function safeUnlink(filePath: string): void {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {}
}

export const whatsappVoiceService = {
  /**
   * Descarga temporalmente la nota de voz de WhatsApp vía Unipile, aplica el límite de duración
   * y la transcribe con Groq Whisper (mismo STT del ecosistema), borrando el audio temporal al instante.
   */
  async transcribeInboundAudio(
    input: {
      chatId: string;
      messageId?: string;
      accountId?: string;
      audioAttachment?: UnipileAudioAttachment;
    },
    deps: WhatsAppVoiceDeps = {}
  ): Promise<WhatsAppInboundTranscriptionResult> {
    const att = input.audioAttachment || {};
    const maxSeconds = getWhatsAppVoiceMaxSeconds();
    const chatRef = formatSafeOpaqueRef(input.chatId, "wa");
    console.log(
      `🎙️ [WA-Voice] event=inbound_voice chat=${chatRef} mime=${att.mimeType || "unknown"} dur=${att.durationSeconds ?? "na"}s`
    );

    if (att.durationSeconds !== undefined && att.durationSeconds > maxSeconds) {
      console.warn(`⚠️ [WA-Voice] event=stt_fail chat=${chatRef} reason=max_duration_exceeded (${att.durationSeconds}s)`);
      return {
        ok: false,
        text: "",
        reason: "too_long",
        userErrorMessage: `He recibido tu nota de voz, pero dura más de ${maxSeconds} segundos. ¿Me envías un resumen breve en texto o un audio más corto?`,
      };
    }

    const downloader = deps.downloadAttachment || ((opts) => unipileService.downloadMessageAttachment(opts));
    const dl = await downloader({
      chatId: input.chatId,
      messageId: input.messageId,
      attachmentId: att.id,
      accountId: input.accountId,
      directUrl: att.url,
    });

    if (!dl.ok || !dl.buffer || dl.buffer.length === 0) {
      console.warn(`⚠️ [WA-Voice] event=stt_fail chat=${chatRef} reason=download_failed (${formatSafeErrorForLog(dl.error || "empty")})`);
      return {
        ok: false,
        text: "",
        reason: "download_failed",
        userErrorMessage: "No he podido escuchar bien el audio, ¿me lo escribes o lo reenvías?",
      };
    }

    // Guardia secundaria si Unipile omitió `duration` pero el archivo excede ~48 KB/s * maxSeconds
    const conservativeMaxBytes = maxSeconds * 48 * 1024;
    if (att.durationSeconds === undefined && dl.buffer.length > conservativeMaxBytes) {
      console.warn(`⚠️ [WA-Voice] event=stt_fail chat=${chatRef} reason=max_size_exceeded (${dl.buffer.length}B)`);
      return {
        ok: false,
        text: "",
        reason: "too_long",
        userErrorMessage: `He recibido tu nota de voz, pero es demasiado larga (máx. ${maxSeconds} s). ¿Me envías un resumen breve en texto o un audio más corto?`,
      };
    }

    if (!fs.existsSync(config.tempDir)) {
      fs.mkdirSync(config.tempDir, { recursive: true });
    }

    const effectiveMime = dl.mimeType || att.mimeType;
    const ext = resolveAudioExtension(effectiveMime, att.url);
    const tempPath = path.join(config.tempDir, `wa_in_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${ext}`);

    try {
      fs.writeFileSync(tempPath, dl.buffer);
      const transcriber = deps.transcribe || ((fp) => llmService.transcribe(fp));
      const rawText = String((await transcriber(tempPath)) || "").trim();
      const normalized = correctTranscription(rawText).trim();

      if (!normalized || /^no pude entender el mensaje de voz\.?$/i.test(normalized)) {
        console.warn(`⚠️ [WA-Voice] event=stt_fail chat=${chatRef} reason=empty_or_unintelligible`);
        return {
          ok: false,
          text: "",
          reason: "stt_error",
          userErrorMessage: "No he podido escuchar bien el audio, ¿me lo escribes o lo reenvías?",
        };
      }

      console.log(`✅ [WA-Voice] event=stt_ok chat=${chatRef} chars=${normalized.length}`);
      return { ok: true, text: normalized };
    } catch (err: any) {
      console.warn(`⚠️ [WA-Voice] event=stt_fail chat=${chatRef} reason=exception (${formatSafeErrorForLog(err)})`);
      return {
        ok: false,
        text: "",
        reason: "stt_error",
        userErrorMessage: "No he podido escuchar bien el audio, ¿me lo escribes o lo reenvías?",
      };
    } finally {
      safeUnlink(tempPath);
    }
  },

  /**
   * Envía siempre la respuesta escrita en WhatsApp y, cuando el usuario envió nota de voz
   * (o se solicita explícitamente), sintetiza y envía el audio COMPLETO del texto.
   */
  async sendReplyWithOptionalVoice(
    opts: {
      chatId: string;
      text: string;
      channel?: string;
      accountId?: string;
      inboundWasAudio?: boolean;
      forceVoice?: boolean;
      skipVoice?: boolean;
      voiceName?: string;
      userId?: number;
    },
    deps: WhatsAppVoiceDeps = {}
  ): Promise<WhatsAppVoiceSendOutcome> {
    const textSender = deps.sendText || ((cId, txt, accId) => unipileService.sendWhatsAppText(cId, txt, accId));
    const textRes = await textSender(opts.chatId, opts.text, opts.accountId);
    if (!textRes.ok) {
      return {
        ok: false,
        textSent: false,
        textError: textRes.error || "No se pudo enviar el texto por Unipile",
        voiceAttempted: false,
        voiceSent: false,
      };
    }

    const upperChannel = String(opts.channel || "WHATSAPP").toUpperCase();
    const shouldVoice =
      upperChannel === "WHATSAPP" &&
      !opts.skipVoice &&
      (Boolean(opts.inboundWasAudio) || Boolean(opts.forceVoice) || isWhatsAppVoiceRepliesEnabled());

    if (!shouldVoice) {
      return {
        ok: true,
        textSent: true,
        simulatedText: textRes.simulated,
        voiceAttempted: false,
        voiceSent: false,
      };
    }

    const speechText = buildFullWhatsAppSpeechText(opts.text);
    if (!speechText) {
      return {
        ok: true,
        textSent: true,
        simulatedText: textRes.simulated,
        voiceAttempted: false,
        voiceSent: false,
      };
    }

    const tts =
      deps.textToSpeech ||
      ((txt, uId, voice, maxChars) => voiceService.textToSpeech(txt, uId, voice, maxChars));
    const voiceSender =
      deps.sendVoiceNote ||
      ((cId, audioIn, sendOpts) => unipileService.sendWhatsAppVoiceNote(cId, audioIn, sendOpts));

    const chatRef = formatSafeOpaqueRef(opts.chatId, "wa");
    let generatedFiles: string[] = [];
    try {
      generatedFiles = await tts(speechText, opts.userId || 0, opts.voiceName || "Lucia", 2400);
      if (!generatedFiles || generatedFiles.length === 0) {
        console.warn(`⚠️ [WA-Voice] event=tts_fail chat=${chatRef} reason=no_audio_files`);
        return {
          ok: true,
          textSent: true,
          simulatedText: textRes.simulated,
          voiceAttempted: true,
          voiceSent: false,
          voiceError: "No se pudo sintetizar la nota de voz",
        };
      }

      const firstSize = fs.existsSync(generatedFiles[0]) ? fs.statSync(generatedFiles[0]).size : 0;
      console.log(`✅ [WA-Voice] event=tts_ok chat=${chatRef} files=${generatedFiles.length} bytes=${firstSize}`);

      let sentCount = 0;
      let anySimulated = false;
      let lastVoiceErr: string | undefined;

      for (let i = 0; i < generatedFiles.length; i++) {
        const audioPath = generatedFiles[i];
        const voiceRes = await voiceSender(opts.chatId, audioPath, {
          accountId: opts.accountId,
          mimeType: audioPath.endsWith(".ogg") ? "audio/ogg" : "audio/mpeg",
          filename: `silvania-voz-${i + 1}${path.extname(audioPath) || ".mp3"}`,
        });
        if (voiceRes.ok) {
          sentCount++;
          if (voiceRes.simulated) anySimulated = true;
        } else {
          lastVoiceErr = voiceRes.error || "Fallo enviando nota de voz en Unipile";
        }
      }

      if (sentCount === 0) {
        console.warn(`⚠️ [WA-Voice] event=outbound_voice_fail chat=${chatRef} error=${formatSafeErrorForLog(lastVoiceErr || "err")}`);
        return {
          ok: true,
          textSent: true,
          simulatedText: textRes.simulated,
          voiceAttempted: true,
          voiceSent: false,
          voiceError: lastVoiceErr,
        };
      }

      console.log(`✅ [WA-Voice] event=outbound_voice_sent chat=${chatRef} simulated=${anySimulated}`);
      return {
        ok: true,
        textSent: true,
        simulatedText: textRes.simulated,
        voiceAttempted: true,
        voiceSent: true,
        simulatedVoice: anySimulated,
      };
    } catch (err: any) {
      console.warn(`⚠️ [WA-Voice] event=tts_fail chat=${chatRef} error=${formatSafeErrorForLog(err)}`);
      return {
        ok: true,
        textSent: true,
        simulatedText: textRes.simulated,
        voiceAttempted: true,
        voiceSent: false,
        voiceError: err?.message || "Error sintetizando voz",
      };
    } finally {
      for (const fp of generatedFiles) {
        safeUnlink(fp);
      }
    }
  },
};
