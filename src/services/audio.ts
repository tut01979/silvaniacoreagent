import axios from "axios";
import fs from "fs";
import path from "path";
import { config } from "../config/config.js";
import { llmService } from "./llm.js";
import { formatSafeErrorForLog } from "./security.js";

async function downloadFileStreamToDisk(fileUrl: string, filePath: string): Promise<void> {
  const response = await axios({
    url: fileUrl,
    method: "GET",
    responseType: "stream",
    timeout: 20000,
    family: 4,
  });

  await new Promise<void>((resolve, reject) => {
    const writer = fs.createWriteStream(filePath);
    let settled = false;
    const fail = (err: any) => {
      if (settled) return;
      settled = true;
      try {
        writer.destroy();
      } catch {}
      reject(err);
    };
    writer.on("finish", () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    writer.on("error", (err) => {
      console.error("Error escribiendo archivo de audio:", formatSafeErrorForLog(err));
      fail(err);
    });
    response.data.on("error", (err: any) => {
      console.error("Error descargando audio de Telegram:", formatSafeErrorForLog(err));
      fail(err);
    });
    response.data.pipe(writer);
  });
}

export const audioService = {
  async downloadAndTranscribe(fileUrl: string, fileName: string) {
    const tempDir = path.resolve(config.tempDir);
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

    const filePath = path.join(tempDir, fileName);
    let lastErr: any;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await downloadFileStreamToDisk(fileUrl, filePath);
        lastErr = null;
        break;
      } catch (err: any) {
        lastErr = err;
        const transient =
          err?.code === "ETIMEDOUT" ||
          err?.code === "ECONNRESET" ||
          err?.code === "EAI_AGAIN" ||
          /ETIMEDOUT|timeout/i.test(String(err?.message || ""));
        if (!transient || attempt === 2) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 800));
      }
    }
    if (lastErr) throw lastErr;

    if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
      throw new Error("El archivo de audio está vacío o no se descargó correctamente.");
    }
    return await llmService.transcribe(filePath);
  },
};
