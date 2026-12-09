import axios from "axios";
import fs from "fs";
import path from "path";
import { config } from "../config/config.js";
import * as googleTTS from 'google-tts-api';
import { PollyClient, SynthesizeSpeechCommand } from "@aws-sdk/client-polly";
import { saveEdgeTts, resolveVoiceName } from "../marketing/services/edgeTtsHelper.js";
import { dbService } from "../database/db.js";

// Función auxiliar para dividir textos muy largos en fragmentos y evitar límites en las APIs
function splitTextIntoChunks(text: string, maxLength: number = 2000): string[] {
  const sentences = text.match(/[^.!?]+[.!?]+|\s+[^.!?]+/g) || [text];
  const chunks: string[] = [];
  let currentChunk = '';

  for (const sentence of sentences) {
    if ((currentChunk.length + sentence.length) <= maxLength) {
      currentChunk += sentence;
    } else {
      if (currentChunk) chunks.push(currentChunk.trim());
      currentChunk = sentence;
    }
  }
  if (currentChunk) chunks.push(currentChunk.trim());
  return chunks;
}

// Limpia texto y enlaces antes de enviarlo al motor TTS (compartido entre Telegram, Widget Web y WhatsApp)
export function cleanTextForTTS(text: string): string {
  if (!text) return "";
  let clean = text.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, " correo en pantalla ");
  clean = clean.replace(/\b[a-fA-F0-9]{16}\b/g, " ID en pantalla ");
  clean = clean.replace(/\b[a-zA-Z0-9_-]{24,}\b/g, " ID en pantalla ");
  clean = clean.replace(/\b(?:https?:\/\/|www\.)\S+/gi, " abrir enlace ");
  clean = clean.replace(/[━─═─_-]{3,}/g, " ");
  clean = clean.replace(/[\u2700-\u27BF]|[\uE000-\uF8FF]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|[\u2011-\u26FF]|\uD83E[\uDD10-\uDDFF]/g, " ");
  clean = clean.replace(/[*_#`\[\]()\-<>|~+=]/g, " ");
  clean = clean.replace(/(\d{1,2}):(\d{2})/g, "$1 y $2");
  return clean
    .replace(/\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Auto-corregir errores de transcripción fonética comunes de Whisper (STT) para Silvania AI
export function correctTranscription(text: string): string {
  if (!text) return "";
  let corrected = text;
  corrected = corrected.replace(/\bsylvania\.ai\b/gi, "silvania.ai");
  corrected = corrected.replace(/\bsilvania\s+ai\b/gi, "silvania.ai");
  corrected = corrected.replace(/\bsylvania\s+ai\b/gi, "silvania.ai");
  corrected = corrected.replace(/\bsylvania\b/gi, "silvania");
  corrected = corrected.replace(/\bsilbania\b/gi, "silvania");
  corrected = corrected.replace(/\bspania\b/gi, "silvania");
  corrected = corrected.replace(/\bchilpania\b/gi, "silvania");
  corrected = corrected.replace(/\bchipania\b/gi, "silvania");
  corrected = corrected.replace(/chilpania\.com/gi, "silvania.ai");
  corrected = corrected.replace(/spania\.ai/gi, "silvania.ai");
  corrected = corrected.replace(/silvania\.a-i/gi, "silvania.ai");
  corrected = corrected.replace(/silvania\.a\.i/gi, "silvania.ai");
  corrected = corrected.replace(/spania for agents/gi, "silvania coreagent");
  corrected = corrected.replace(/spania core/gi, "silvania core");
  corrected = corrected.replace(/\b(en\s+el|al|del|el)\s+(drag|drai|dray|dry|trayo|tray|trai|trall|tralle)\b/gi, "$1 Drive");
  corrected = corrected.replace(/\b(en\s+el)\s+trayecto\s+(carpeta|archivo|documento|familia|padre|esposa|hijo|madre|silvania)\b/gi, "$1 Drive $2");
  return corrected;
}

// Prepara versión concisa apta para nota de voz si la respuesta escrita es muy extensa
export function buildVoiceSpeechSummary(text: string, maxChars: number = 480): string {
  const clean = cleanTextForTTS(text);
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;

  const sentences = clean.match(/[^.!?]+[.!?]+/g) || [clean];
  let summary = "";
  for (const s of sentences) {
    const candidate = summary ? `${summary} ${s.trim()}` : s.trim();
    if (candidate.length <= maxChars - 58) {
      summary = candidate;
    } else {
      break;
    }
  }
  if (!summary) {
    summary = clean.slice(0, maxChars - 60).replace(/\s+\S*$/, "").trim() + ".";
  }
  return `${summary} Te dejo el detalle completo por escrito aquí mismo.`;
}

export const voiceService = {
  async textToSpeech(
    text: string,
    userId: number,
    voiceChoice?: string,
    maxChunkChars: number = 1000
  ): Promise<string[]> {
    if (!fs.existsSync(config.tempDir)) fs.mkdirSync(config.tempDir, { recursive: true });
    
    // Cortamos en fragmentos manejables para velocidad/estabilidad sin perder contenido
    const chunks = splitTextIntoChunks(text, Math.max(400, maxChunkChars || 1000)); 
    const generatedFiles: string[] = [];

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const fileName = `reply_${userId}_${Date.now()}_part${i}.mp3`;
      const filePath = path.join(config.tempDir, fileName);
      let success = false;

      // INTENTO 1: EDGE-TTS NEURAL (Álvaro o Lucía - Calidad de Estudio, 0€ y sin claves de API)
      try {
        const userDbVoice = userId ? await dbService.getUserVoice(userId) : null;
        const preferredVoice = voiceChoice || userDbVoice || config.voice.pollyVoice || "Alvaro";
        const edgeVoice = resolveVoiceName(preferredVoice);
        console.log(`🎙️ Intentando Edge-TTS Neural (${edgeVoice}) para la parte ${i+1}...`);
        try {
          await saveEdgeTts(chunk, filePath, { voice: edgeVoice, rate: "+2%" });
        } catch (firstErr: any) {
          console.warn(`⚠️ Reintentando Edge-TTS Neural (${edgeVoice}) para la parte ${i+1} tras fallo transitorio: ${firstErr.message}`);
          await new Promise((r) => setTimeout(r, 400));
          await saveEdgeTts(chunk, filePath, { voice: edgeVoice, rate: "+2%" });
        }

        if (fs.existsSync(filePath) && fs.statSync(filePath).size > 1000) {
          console.log(`✅ Edge-TTS Neural (${edgeVoice}) exitoso para la parte ${i+1}. Tamaño: ${fs.statSync(filePath).size} bytes.`);
          generatedFiles.push(filePath);
          success = true;
        }
      } catch (edgeErr: any) {
        console.warn(`⚠️ Edge-TTS Neural falló para la parte ${i+1} (${edgeErr.message}), pasando a ElevenLabs/Polly...`);
      }

      // INTENTO 2: ELEVENLABS (Premium con API Key)
      if (config.voice.elevenLabsKey && !success) {
        try {
          console.log(`🎙️ Intentando ElevenLabs para la parte ${i+1}...`);
          const voiceId = config.voice.voiceId || "21m00Tcm4TlvDq8ikWAM";
          const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`;
          
          const response = await axios({
            method: 'POST',
            url: url,
            data: {
              text: chunk,
              model_id: "eleven_multilingual_v2",
              voice_settings: { stability: 0.5, similarity_boost: 0.5 }
            },
            headers: {
              'xi-api-key': config.voice.elevenLabsKey,
              'Content-Type': 'application/json'
            },
            responseType: 'arraybuffer'
          });

          const buffer = Buffer.from(response.data);
          fs.writeFileSync(filePath, buffer);
          console.log(`✅ ElevenLabs exitoso para la parte ${i+1}. Tamaño: ${buffer.length} bytes.`);
          generatedFiles.push(filePath);
          success = true;
        } catch (error: any) {
          console.warn(`⚠️ ElevenLabs falló para la parte ${i+1}, intentando respaldo Polly...`);
        }
      }

      // INTENTO 3: AMAZON POLLY (Lucia)
      if (config.voice.awsAccessKey && config.voice.awsSecretKey && !success) {
        try {
          console.log(`🎙️ Intentando Amazon Polly para la parte ${i+1} (Respaldo Polly)...`);
          const polly = new PollyClient({
            region: config.voice.awsRegion,
            credentials: {
              accessKeyId: config.voice.awsAccessKey,
              secretAccessKey: config.voice.awsSecretKey
            }
          });

          const command = new SynthesizeSpeechCommand({
            OutputFormat: "mp3",
            Text: chunk,
            VoiceId: (config.voice.pollyVoice as any) || "Lucia",
            Engine: "neural"
          });
          
          const response = await polly.send(command);
          if (response.AudioStream) {
            const buffer = Buffer.from(await response.AudioStream.transformToByteArray());
            fs.writeFileSync(filePath, buffer);
            console.log(`✅ Amazon Polly exitoso para la parte ${i+1}. Tamaño: ${buffer.length} bytes.`);
            generatedFiles.push(filePath);
            success = true;
          }
        } catch (error: any) {
          console.warn(`⚠️ Amazon Polly falló para la parte ${i+1}. Error de AWS:`, error.message);
        }
      }

      // INTENTO 4: GOOGLE TTS (Respaldo final y sin fallos)
      if (!success) {
        try {
          console.log(`🎙️ Intentando Google TTS para la parte ${i+1} (Respaldo Final)...`);
          const audioData = await googleTTS.getAllAudioBase64(chunk, {
            lang: 'es',
            slow: false,
            host: 'https://translate.google.com',
            timeout: 10000,
          });
          
          let completeAudio = Buffer.alloc(0);
          for (const piece of audioData) {
            completeAudio = Buffer.concat([completeAudio, Buffer.from(piece.base64, 'base64')]);
          }
          
          fs.writeFileSync(filePath, completeAudio);
          console.log(`✅ Google TTS exitoso para la parte ${i+1}. Tamaño: ${completeAudio.length} bytes.`);
          generatedFiles.push(filePath);
          success = true;
        } catch (error: any) {
          console.error(`❌ Todos los servicios de voz fallaron para la parte ${i+1}:`, error.message);
        }
      }
    }

    return generatedFiles;
  }
};
