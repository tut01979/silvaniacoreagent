import assert from "assert";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

const tmpDb = path.join(os.tmpdir(), `silvania_sched_voice_logs_${Date.now()}.db`);
process.env.DB_PATH = process.env.DB_PATH || tmpDb;
process.env.USE_FIREBASE = "false";
process.env.SILVANIA_HTTP_TEST_MODE = "true";
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "99887766:FakeTestTokenScheduledTasks_ABC";
process.env.UNIPILE_STATE_SECRET = process.env.UNIPILE_STATE_SECRET || "test_sched_unipile_state";
process.env.OAUTH_STATE_SECRET = process.env.OAUTH_STATE_SECRET || "test_sched_oauth_state";
process.env.UNIPILE_WEBHOOK_SECRET = process.env.UNIPILE_WEBHOOK_SECRET || "test_sched_webhook_secret";
process.env.PUBLIC_URL = "";
process.env.OPENROUTER_API_KEY = "";
process.env.GROQ_API_KEY = "";
process.env.ELEVENLABS_API_KEY = "";

function cleanupFiles(targetDb: string, userIds: number[]) {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      const f = `${targetDb}${suffix}`;
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch {}
  }
  for (const uid of userIds) {
    try {
      const dir = path.join(process.cwd(), "data", `user_${uid}`);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

async function httpRequest(
  port: number,
  method: "GET" | "POST",
  urlPath: string,
  body?: any
): Promise<{ status: number; json: any }> {
  return await new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method,
        headers: payload
          ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
          : undefined,
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let parsed: any = null;
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = { raw };
          }
          resolve({ status: res.statusCode || 0, json: parsed });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  const ownerId = 1572946817; // admin/owner
  const clientA = 910201;
  const clientB = 910202;
  const freeUser = 910203;
  const allUsers = [ownerId, clientA, clientB, freeUser];

  const { dbService } = await import("../src/database/db.js");
  const {
    app,
    parseReadAloudPreviousMessageIntent,
    sendTelegramVoiceChunks,
    clearTtsRateLimitForUser,
    handleTelegramReadAloudTurn,
  } = await import("../src/index.js");
  const bg = await import("../src/services/backgroundTasks.js");
  const sec = await import("../src/services/security.js");

  let clockMs = Date.parse("2026-12-24T12:00:00.000Z"); // 13:00 Europe/Madrid (UTC+1)
  const sentText: Array<{ userId: number; text: string }> = [];
  const sentVoice: Array<{ userId: number; text: string; caption?: string }> = [];
  const sentWa: Array<{ userId: number; chatId: string; text: string; deliveryFormat?: string }> = [];
  let failVoiceNext = false;

  const makeDeps = (workerId: string = "wrk_test_sched"): any => ({
    now: () => new Date(clockMs),
    workerId,
    noticeCooldownMs: 0,
    telegramSender: async (userId: number, text: string) => {
      sentText.push({ userId, text });
      return { ok: true };
    },
    telegramVoiceSender: async (userId: number, text: string, opts?: { caption?: string }) => {
      if (failVoiceNext) {
        return { ok: false, error: "Edge-TTS / Google-TTS temporalmente no disponibles" };
      }
      sentVoice.push({ userId, text, caption: opts?.caption });
      return { ok: true };
    },
    whatsappSender: async (
      userId: number,
      chatId: string,
      text: string,
      _accountId?: string,
      opts?: { deliveryFormat?: "text" | "audio" }
    ) => {
      sentWa.push({ userId, chatId, text, deliveryFormat: opts?.deliveryFormat });
      return { ok: true, voiceSent: opts?.deliveryFormat === "audio" };
    },
    executor: async (task: any) => ({
      ok: true,
      resultText: `Resultado ejecutado para: ${task.instruction}`,
    }),
  });

  try {
    await dbService.createOrUpdateSubscription(clientA, "active", "cus_sa", "sub_sa", null, "pro_setter");
    await dbService.createOrUpdateSubscription(clientB, "active", "cus_sb", "sub_sb", null, "coreagent");
    // freeUser sin suscripción ni vinculación Google -> modo Free

    // ─── PRUEBA 1: Reloj simulado + "en dos minutos envíame una nota de audio" ───
    const sched1 = await bg.handleOwnerBackgroundControlMessage(
      {
        userId: ownerId,
        text: "en dos minutos envíame una nota de audio explicando la visión que tienes de silvania",
        channel: "telegram",
      },
      makeDeps()
    );
    assert.strictEqual(sched1.handled, true);
    assert.strictEqual(sched1.action, "schedule_task");
    assert.ok(sched1.replyText?.includes("nota de audio"), "Debe confirmar formato nota de audio");
    assert.ok(sched1.replyText?.includes("13:02"), "Debe confirmar hora exacta 13:02 Europe/Madrid");
    assert.ok(sched1.replyText?.toLowerCase().includes("no hace falta que respondas"), "Debe aclarar que no hace falta responder ok");

    const tasks1 = dbService.listBackgroundTasksForUser(ownerId, { limit: 5 });
    assert.strictEqual(tasks1.length, 1);
    assert.strictEqual(tasks1[0].deliveryFormat, "audio");
    assert.strictEqual(tasks1[0].scheduledAt, "2026-12-24T12:02:00.000Z");

    // Avance de +60s (todavía no vence) -> no ejecuta ni entrega nada
    clockMs += 60_000;
    const beforeTick = await bg.runWorkerTick(makeDeps());
    assert.strictEqual(beforeTick.claimed, 0);
    assert.strictEqual(sentVoice.length, 0);
    assert.strictEqual(sentText.length, 0);

    // Avance de otros +65s (ya vencido) -> ejecuta y entrega nota de audio sin mensaje previo del dueño
    clockMs += 65_000;
    const dueTick = await bg.runWorkerTick(makeDeps());
    assert.strictEqual(dueTick.claimed, 1);
    assert.strictEqual(dueTick.delivered, 1);
    assert.strictEqual(sentVoice.length, 1, "Debe entregar exactamente una nota de audio");
    assert.strictEqual(sentText.length, 0, "En entrega de audio no debe duplicar mensaje de texto");
    assert.strictEqual(dbService.getBackgroundTaskById(tasks1[0].id, ownerId)?.status, "delivered");
    console.log("✅ Prueba 1: Reloj simulado 'en dos minutos envíame una nota de audio' ejecutada sin 'ok'");

    // ─── PRUEBA 2: /tarea singular (caso real 24 dic) + lenguaje natural + WhatsApp dueño ───
    sentVoice.length = 0;
    sentText.length = 0;
    clockMs = Date.parse("2026-12-24T12:10:00.000Z"); // 13:10 Madrid

    const slashTarea = await bg.handleOwnerBackgroundControlMessage(
      {
        userId: clientA,
        text: "/tarea esto es una prueba enviame en dos minutos una nota de audio explicando la vision que tienes de silvania",
        channel: "telegram",
      },
      makeDeps()
    );
    assert.strictEqual(slashTarea.handled, true);
    assert.strictEqual(slashTarea.action, "schedule_task");
    assert.ok(slashTarea.replyText?.includes("13:12"));
    assert.ok(slashTarea.replyText?.includes("nota de audio"));

    const bareTarea = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientA, text: "/tarea", channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(bareTarea.handled, true);
    assert.ok(bareTarea.replyText?.includes("Uso:"), "/tarea vacío debe orientar en lugar de ir al LLM");

    const timeOnlyTarea = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientA, text: "/tarea en dos minutos", channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(timeOnlyTarea.handled, true);
    assert.ok(timeOnlyTarea.replyText?.includes("falta qué quieres que haga"));

    const within10Min = await bg.handleOwnerBackgroundControlMessage(
      {
        userId: clientA,
        text: "dentro de 10 minutos recuérdame revisar presupuestos pendientes",
        channel: "telegram",
      },
      makeDeps()
    );
    assert.strictEqual(within10Min.handled, true);
    assert.ok(within10Min.replyText?.includes("13:20"));
    assert.ok(within10Min.replyText?.includes("texto"));

    dbService.addWhatsAppOwnerIdentifier(clientA, "34600111222@s.whatsapp.net", "Dueño QA");
    const waSched = await bg.handleOwnerBackgroundControlMessage(
      {
        userId: clientA,
        text: "en dos minutos envíame una nota de audio con el estado del día",
        channel: "whatsapp",
        chatId: "34600111222@s.whatsapp.net",
      },
      makeDeps()
    );
    assert.strictEqual(waSched.handled, true);
    clockMs += 130_000;
    await bg.runWorkerTick(makeDeps());
    assert.ok(
      sentWa.some((m) => m.deliveryFormat === "audio" && m.chatId === "34600111222@s.whatsapp.net"),
      "WhatsApp dueño debe recibir la tarea programada con deliveryFormat=audio"
    );
    // Avanzar para entregar también 'within10Min' (13:20 Madrid) antes de los tests posteriores
    clockMs = Date.parse("2026-12-24T12:20:05.000Z");
    await bg.runWorkerTick(makeDeps());
    assert.ok(sentText.some((m) => m.text.includes("presupuestos pendientes")), "Debe entregar la tarea en texto a los 10 minutos");
    console.log("✅ Prueba 2: /tarea singular, lenguaje natural sin comando y WhatsApp dueño");

    // ─── PRUEBA 3: "mañana a las 9", "hoy a las 17:00", "el lunes a las 8", zona horaria y hora pasada ───
    // 2026-12-24 18:30 Europe/Madrid (jueves)
    clockMs = Date.parse("2026-12-24T17:30:00.000Z");

    const pastToday = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientB, text: "hoy a las 17:00 envíame un resumen", channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(pastToday.handled, true);
    assert.ok(/ya pasaron|ya pas[oó]/i.test(pastToday.replyText || ""), "Hora pasada de hoy debe rechazarse con causa clara");

    const yesterdayPast = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientB, text: "ayer a las 10:00 envíame el cierre", channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(yesterdayPast.handled, true);
    assert.ok(/ya pas[oó]/i.test(yesterdayPast.replyText || ""));

    clockMs += 1000;
    const tomorrowMorning = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientB, text: "mañana a las 9 prepárame el resumen de citas", channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(tomorrowMorning.handled, true);
    assert.ok(tomorrowMorning.replyText?.includes("25/12/2026, 09:00") || tomorrowMorning.replyText?.includes("25/12/2026 09:00"));
    const tmTask = dbService.listBackgroundTasksForUser(clientB, { limit: 1 })[0];
    assert.strictEqual(tmTask.nextRunAt, "2026-12-25T08:00:00.000Z", "09:00 Europe/Madrid en invierno es 08:00 UTC");

    clockMs += 1000;
    const mondayMorning = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientB, text: "el lunes a las 8 revisa la agenda de la semana", channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(mondayMorning.handled, true);
    const monTask = dbService.listBackgroundTasksForUser(clientB, { limit: 1 })[0];
    assert.strictEqual(monTask.nextRunAt, "2026-12-28T07:00:00.000Z", "Próximo lunes 28/12 a las 08:00 Madrid es 07:00 UTC");

    clockMs += 1000;
    const canaryTaskRes = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientB, text: "mañana a las 9 hora de canarias envíame los correos", channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(canaryTaskRes.handled, true);
    const canaryTask = dbService.listBackgroundTasksForUser(clientB, { limit: 1 })[0];
    assert.strictEqual(canaryTask.nextRunAt, "2026-12-25T09:00:00.000Z", "09:00 Atlantic/Canary en invierno es 09:00 UTC");

    // Verificar horario de verano DST (Europe/Madrid UTC+2)
    const dstParsed = bg.parseScheduledOwnerTaskRequest(
      "mañana a las 9 revisa leads",
      "Europe/Madrid",
      new Date("2026-06-15T10:00:00.000Z")
    );
    assert.strictEqual(dstParsed.runAtIso, "2026-06-16T07:00:00.000Z");

    // Limpiar pendientes futuras de clientB para no interferir con otros ticks
    for (const t of dbService.listBackgroundTasksForUser(clientB, { statuses: ["pending"], limit: 20 })) {
      dbService.requestCancelBackgroundTask(t.id, clientB, new Date(clockMs).toISOString());
    }
    console.log("✅ Prueba 3: 'mañana a las 9', 'hoy a las 17:00', 'el lunes a las 8', DST y hora pasada");

    // ─── PRUEBA 4: Reinicio antes de vencer -> se mantiene en DB y ejecuta una sola vez sin duplicar ───
    clockMs = Date.parse("2026-12-24T19:00:00.000Z");
    sentText.length = 0;
    const preRestart = await bg.handleOwnerBackgroundControlMessage(
      { userId: ownerId, text: "en 5 minutos revísame el informe semanal", channel: "telegram" },
      makeDeps("wrk_before_restart")
    );
    assert.strictEqual(preRestart.handled, true);
    const savedBefore = dbService.listBackgroundTasksForUser(ownerId, { statuses: ["pending"], limit: 5 })[0];
    assert.ok(savedBefore && savedBefore.scheduledAt === "2026-12-24T19:05:00.000Z");

    // Simular reinicio de servidor avanzando el reloj antes (+2 min) y después (+5 min con nuevo workerId)
    clockMs += 120_000;
    const afterBootEarly = await bg.runWorkerTick(makeDeps("wrk_after_restart_1"));
    assert.strictEqual(afterBootEarly.claimed, 0);

    clockMs += 200_000;
    const afterBootDue = await bg.runWorkerTick(makeDeps("wrk_after_restart_1"));
    assert.strictEqual(afterBootDue.claimed, 1);
    assert.strictEqual(afterBootDue.delivered, 1);

    const dupBootTick = await bg.runWorkerTick(makeDeps("wrk_after_restart_2"));
    assert.strictEqual(dupBootTick.claimed, 0);
    assert.strictEqual(sentText.length, 1, "Tras reinicio la tarea vencida se entrega una única vez");
    console.log("✅ Prueba 4: Persistencia tras reinicio antes de vencer y entrega única");

    // ─── PRUEBA 5: "léeme esto" y "dame la respuesta hablada" sobre mensaje anterior + limpieza temporal ───
    assert.strictEqual(parseReadAloudPreviousMessageIntent("léeme esto").matched, true);
    assert.strictEqual(parseReadAloudPreviousMessageIntent("dame la respuesta hablada").matched, true);
    assert.strictEqual(
      parseReadAloudPreviousMessageIntent("en dos minutos envíame nota de audio con el resumen").matched,
      false
    );

    const prevAssistantContent =
      "Silvania CoreAgent organiza tu negocio conversando en la carpeta silvania de Google Drive.";
    await dbService.addMessage(clientA, "assistant", prevAssistantContent);
    await dbService.setMuteVoice(clientA, true); // Probar incluso estando muteado

    const tmpMp3 = path.join(os.tmpdir(), `silvania_test_tts_${Date.now()}.mp3`);
    const synthesizedTexts: string[] = [];
    const readSentVoices: string[] = [];
    const readSentTexts: string[] = [];

    const read1 = await handleTelegramReadAloudTurn(clientA, "léeme esto", {
      sendVoiceChunks: async (uid, txt, opts) => {
        fs.writeFileSync(tmpMp3, Buffer.from("ID3_FAKE_MP3"));
        return await sendTelegramVoiceChunks(uid, txt, {
          ...opts,
          synthesize: async (speech) => {
            synthesizedTexts.push(speech);
            return [tmpMp3];
          },
          sendVoice: async (_uid, audioPath) => {
            assert.ok(fs.existsSync(audioPath), "Archivo temporal debe existir justo al enviar");
            readSentVoices.push(audioPath);
          },
        });
      },
      sendTextReply: async (_uid, txt) => {
        readSentTexts.push(txt);
      },
    });
    assert.strictEqual(read1.handled, true);
    assert.strictEqual(read1.audioSent, true);
    assert.strictEqual(read1.usedFallbackText, false);
    assert.strictEqual(readSentVoices.length, 1);
    assert.strictEqual(readSentTexts.length, 0, "'léeme esto' no debe repetir el texto entero por escrito");
    assert.strictEqual(fs.existsSync(tmpMp3), false, "El archivo MP3 temporal debe borrarse tras el envío");
    assert.strictEqual(await dbService.getMuteVoice(clientA), false, "Debe reactivar voz si estaba silenciada");
    assert.ok(synthesizedTexts[0].includes("Silvania CoreAgent organiza tu negocio"));

    // Repetir con "dame la respuesta hablada" sobre una respuesta tipo tabla/prospección: tampoco se bloquea en silencio
    const tableAssistantContent =
      "| Cliente | Estado |\n| --- | --- |\n| Clínica Sol | Pendiente de presupuesto orientativo ([Ficha](https://example.com/1), [Web](https://example.com/2), [Maps](https://example.com/3)) |";
    await dbService.addMessage(clientA, "assistant", tableAssistantContent);
    const read2 = await handleTelegramReadAloudTurn(clientA, "dame la respuesta hablada", {
      sendVoiceChunks: async (uid, txt, opts) => {
        const tmpTableMp3 = path.join(os.tmpdir(), `silvania_test_tbl_${Date.now()}.mp3`);
        fs.writeFileSync(tmpTableMp3, Buffer.from("ID3_FAKE_MP3"));
        return await sendTelegramVoiceChunks(uid, txt, {
          ...opts,
          synthesize: async (speech) => {
            synthesizedTexts.push(speech);
            return [tmpTableMp3];
          },
          sendVoice: async (_uid, audioPath) => {
            readSentVoices.push(audioPath);
          },
        });
      },
      sendTextReply: async (_uid, txt) => {
        readSentTexts.push(txt);
      },
    });
    assert.strictEqual(read2.audioSent, true);
    assert.strictEqual(readSentVoices.length, 2);
    assert.strictEqual(readSentTexts.length, 0);
    console.log("✅ Prueba 5: 'léeme esto' y 'dame la respuesta hablada' envían solo audio y limpian temporales");

    // ─── PRUEBA 6: Fallo de TTS -> entrega texto y avisa del fallo de audio (sin mentir) ───
    const tmpErrMp3 = path.join(os.tmpdir(), `silvania_test_err_${Date.now()}.mp3`);
    const failTexts: string[] = [];
    const readFail = await handleTelegramReadAloudTurn(clientA, "léeme esto", {
      sendVoiceChunks: async (uid, txt, opts) => {
        return await sendTelegramVoiceChunks(uid, txt, {
          ...opts,
          synthesize: async () => {
            fs.writeFileSync(tmpErrMp3, Buffer.from("BAD"));
            return [tmpErrMp3];
          },
          sendVoice: async () => {
            throw new Error("Telegram voice upload failed 502");
          },
        });
      },
      sendTextReply: async (_uid, txt) => {
        failTexts.push(txt);
      },
    });
    assert.strictEqual(readFail.audioSent, false);
    assert.strictEqual(readFail.usedFallbackText, true);
    assert.strictEqual(fs.existsSync(tmpErrMp3), false, "Incluso si falla sendVoice, debe limpiar temporal");
    assert.strictEqual(failTexts.length, 1);
    assert.ok(failTexts[0].includes("No pude generar ni enviar la nota de audio"));
    assert.ok(!/aqu[ií] tienes la lectura en audio/i.test(failTexts[0]));

    // Caso B: fallo TTS en tarea diferida programada con deliveryFormat='audio'
    sentText.length = 0;
    sentVoice.length = 0;
    failVoiceNext = true;
    await bg.handleOwnerBackgroundControlMessage(
      { userId: ownerId, text: "en 2 minutos dime un resumen hablado de leads", channel: "telegram" },
      makeDeps()
    );
    clockMs += 130_000;
    await bg.runWorkerTick(makeDeps());
    failVoiceNext = false;
    assert.strictEqual(sentVoice.length, 0);
    assert.strictEqual(sentText.length, 1);
    assert.ok(sentText[0].text.includes("No pude generar ni enviar la nota de audio"));
    console.log("✅ Prueba 6: Fallo TTS entrega texto honesto sin fingir audio y limpia archivos temporales");

    // ─── PRUEBA 7: El prompt del agente no niega falsamente tareas diferidas en Telegram ───
    const agentSrc = fs.readFileSync(path.resolve(process.cwd(), "src/agent/agent.ts"), "utf8");
    assert.ok(agentSrc.includes("TAREAS PROGRAMADAS Y DIFERIDAS (COLA PERSISTENTE)"));
    assert.ok(agentSrc.includes("ESTRICTAMENTE PROHIBIDO afirmar que \"en Telegram las tareas diferidas no se ejecutan"));
    console.log("✅ Prueba 7: System prompt instruye proactividad real sin negativas falsas en Telegram");

    // ─── PRUEBA 8: Logs saneados sin PII, IDs crudos, correos ni texto completo ───
    const capturedLogs: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const origErr = console.error;
    console.log = (...a: any[]) => capturedLogs.push(a.map(String).join(" "));
    console.warn = (...a: any[]) => capturedLogs.push(a.map(String).join(" "));
    console.error = (...a: any[]) => capturedLogs.push(a.map(String).join(" "));

    const secretDriveId = "1XyZAbCdEfGhIjKlMnOpQrStUvWxYz98765432";
    const secretEmail = "cliente.privado.vip@empresa-oculta.invalid";
    const secretPhone = "+34611223399";
    const fullPrivateInstruction = `revisa carpeta ${secretDriveId} para ${secretEmail} telefono ${secretPhone}`;
    try {
      await bg.handleOwnerBackgroundControlMessage(
        {
          userId: clientA,
          text: `en dos minutos ${fullPrivateInstruction}`,
          channel: "telegram",
        },
        makeDeps()
      );
      clockMs += 130_000;
      await bg.runWorkerTick(makeDeps());

      const safeErr = sec.formatSafeErrorForLog(
        new Error(
          `Axios fail https://api.telegram.org/bot99887766:FakeTestTokenScheduledTasks_ABC/getMe email=${secretEmail} tel=${secretPhone} drive=${secretDriveId}`
        )
      );
      console.warn(`Simulated error: ${safeErr}`);
      console.log(`Opaque ref: ${sec.formatSafeOpaqueRef(secretDriveId, "drv")} msg=${sec.sanitizeMessageMetaForLog(fullPrivateInstruction)}`);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origErr;
    }

    const joinedLogs = capturedLogs.join("\n");
    assert.strictEqual(joinedLogs.includes(String(clientA)), false, "Log nunca debe contener userId numérico");
    assert.strictEqual(joinedLogs.includes(String(ownerId)), false, "Log nunca debe contener ownerId numérico");
    assert.strictEqual(joinedLogs.includes(secretEmail), false, "Log nunca debe contener email real");
    assert.strictEqual(joinedLogs.includes(secretPhone), false, "Log nunca debe contener teléfono real");
    assert.strictEqual(joinedLogs.includes(secretDriveId), false, "Log nunca debe contener fileId/folderId de Drive");
    assert.strictEqual(joinedLogs.includes(fullPrivateInstruction), false, "Log nunca debe contener mensaje completo privado");
    assert.strictEqual(joinedLogs.includes("FakeTestTokenScheduledTasks_ABC"), false, "Log nunca debe contener token");
    assert.ok(joinedLogs.includes("[BG Task] created"), "Debe conservar logs diagnósticos de creación");
    assert.ok(joinedLogs.includes("[BG Task] executing"), "Debe conservar logs diagnósticos de ejecución");
    assert.ok(joinedLogs.includes("[BG Task] delivered"), "Debe conservar logs diagnósticos de entrega");
    assert.ok(/cli_<[a-f0-9]{8}|admin>/.test(joinedLogs), "Debe usar alias seguros cli_<...>");
    console.log("✅ Prueba 8: Logs operativos limpios de PII, IDs y texto completo");

    // ─── PRUEBA 9: Seguridad y permisos (Free bloqueado, demos bloqueadas, waiting_approval, aislamiento) ───
    const beforeFreeCount = dbService.listBackgroundTasksForUser(freeUser, { limit: 20 }).length;
    const freeRes = await bg.handleOwnerBackgroundControlMessage(
      {
        userId: freeUser,
        text: "/tarea en dos minutos envíame una nota de audio",
        channel: "telegram",
      },
      makeDeps()
    );
    assert.strictEqual(freeRes.handled, true);
    assert.ok(freeRes.replyText?.includes("/auth") || freeRes.replyText?.includes("/plan"));
    assert.strictEqual(dbService.listBackgroundTasksForUser(freeUser, { limit: 20 }).length, beforeFreeCount);

    // Acción delicada programada -> waiting_approval aunque pase la hora
    const approvalSched = await bg.handleOwnerBackgroundControlMessage(
      {
        userId: clientA,
        text: "/tarea en 2 minutos envía un correo a cliente@ejemplo.com con la tarifa",
        channel: "telegram",
      },
      makeDeps()
    );
    assert.strictEqual(approvalSched.handled, true);
    assert.ok(approvalSched.replyText?.includes("aprobación"));
    const appTask = dbService.listBackgroundTasksForUser(clientA, { statuses: ["waiting_approval"], limit: 5 })[0];
    assert.ok(appTask);

    clockMs += 180_000;
    const tickWhileWaiting = await bg.runWorkerTick(makeDeps());
    assert.strictEqual(
      dbService.getBackgroundTaskById(appTask.id, clientA)?.status,
      "waiting_approval",
      "Una acción externa programada no se ejecuta hasta ser aprobada"
    );
    assert.strictEqual(tickWhileWaiting.claimed, 0);

    // Aislamiento entre tenants: clientB no puede cancelar tarea de clientA
    const crossCancel = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientB, text: `cancela ${appTask.id}`, channel: "telegram" },
      makeDeps()
    );
    assert.ok(crossCancel.replyText?.includes("No tienes"));
    assert.strictEqual(dbService.getBackgroundTaskById(appTask.id, clientA)?.status, "waiting_approval");

    // Demos públicas simuladas no crean tareas reales aunque pidan algo en 2 minutos
    const server = app.listen(0);
    await new Promise<void>((res) => server.once("listening", res));
    const port = (server.address() as any).port;
    try {
      const ownerTasksBefore = dbService.listBackgroundTasksForUser(ownerId, { limit: 50 }).length;
      const demoRes = await httpRequest(port, "POST", "/api/widget/chat", {
        agentId: "demo-reformas",
        message: "En dos minutos envíame una nota de audio con el presupuesto.",
        sessionId: "sess_demo_sched_01",
      });
      assert.strictEqual(demoRes.status, 200);
      assert.strictEqual(demoRes.json.simulated, true);
      assert.strictEqual(dbService.listBackgroundTasksForUser(ownerId, { limit: 50 }).length, ownerTasksBefore);
    } finally {
      server.close();
    }
    console.log("✅ Prueba 9: Permisos, demos simuladas sin tareas, waiting_approval y aislamiento");

    // ─── PRUEBA 10: No regresión de briefing 06:30 ni resúmenes 08:00/20:00 desactivados ───
    const untouchedUserId = 910299;
    const freshPrefs = dbService.getBackgroundTaskPrefs(untouchedUserId);
    assert.strictEqual(freshPrefs.briefingEnabled, false, "Cuentas nuevas jamás reciben briefing 06:30 por defecto");
    assert.strictEqual(freshPrefs.morningEnabled, false, "Resumen 08:00 sigue desactivado por defecto");
    assert.strictEqual(freshPrefs.eveningEnabled, false, "Cierre 20:00 sigue desactivado por defecto");
    assert.strictEqual(dbService.getBackgroundTaskPrefs(clientA).morningEnabled, false);
    assert.strictEqual(dbService.getBackgroundTaskPrefs(clientA).eveningEnabled, false);
    console.log("✅ Prueba 10: Briefing 06:30 intacto y resúmenes 08:00/20:00 siguen desactivados por defecto");

    // ─── PRUEBA 11: Prueba integral exacta del 24 dic ("/tarea esto es una prueba enviame en dos minutos...") ───
    clockMs = Date.parse("2026-12-24T13:00:00.000Z"); // 14:00 Europe/Madrid
    clearTtsRateLimitForUser();
    const exactCmd =
      "/tarea esto es una prueba enviame en dos minutos una nota de audio explicando la vision que tienes de silvania";
    const deliveredAudioPayloads: Array<{ userId: number; text: string }> = [];
    const unexpectedTextPayloads: Array<{ userId: number; text: string }> = [];
    let exactSynthesizedCount = 0;

    const makeExactDeps = (wId: string): any => ({
      now: () => new Date(clockMs),
      workerId: wId,
      noticeCooldownMs: 0,
      telegramSender: async (uId: number, text: string) => {
        unexpectedTextPayloads.push({ userId: uId, text });
        return { ok: true };
      },
      telegramVoiceSender: async (uId: number, text: string, opts?: { caption?: string; shouldCancel?: () => boolean }) => {
        const tmpVoicePath = path.join(os.tmpdir(), `silvania_exact_${Date.now()}.mp3`);
        const res = await sendTelegramVoiceChunks(uId, text, {
          caption: opts?.caption,
          shouldCancel: opts?.shouldCancel,
          now: () => new Date(clockMs),
          synthesize: async (speech) => {
            exactSynthesizedCount++;
            fs.writeFileSync(tmpVoicePath, Buffer.from("ID3_EXACT_AUDIO_SIM"));
            deliveredAudioPayloads.push({ userId: uId, text: speech });
            return [tmpVoicePath];
          },
          sendVoice: async (_u, fp) => {
            assert.ok(fs.existsSync(fp), "Temporal de audio debe existir justo al enviar");
          },
        });
        assert.strictEqual(fs.existsSync(tmpVoicePath), false, "Temporal de audio debe borrarse tras el envío");
        return { ok: res.ok, error: res.error };
      },
      executor: async (task: any) => {
        assert.strictEqual(task.userId, ownerId);
        return {
          ok: true,
          resultText: "Silvania es un agente que el dueño entrena hablando y guarda su configuración en la carpeta silvania de Google Drive.",
        };
      },
    });

    const ackExact = await bg.handleOwnerBackgroundControlMessage(
      { userId: ownerId, text: exactCmd, channel: "telegram" },
      makeExactDeps("wrk_exact_1")
    );
    assert.strictEqual(ackExact.handled, true);
    assert.strictEqual(ackExact.action, "schedule_task");
    assert.ok(ackExact.replyText?.includes("14:02"), "Debe confirmar hora exacta 14:02 Europe/Madrid");
    assert.ok(ackExact.replyText?.includes("Se ejecutará al llegar esa hora"), "Debe aclarar que empieza al vencer");
    assert.ok(ackExact.replyText?.includes("no hace falta que respondas «ok»"));

    // Verificar persistencia real ANTES de cualquier siguiente mensaje
    const persistedExact = dbService.listBackgroundTasksForUser(ownerId, { statuses: ["pending"], limit: 5 })[0];
    assert.ok(persistedExact, "La tarea debe quedar persistida en SQLite antes del acuse");
    assert.strictEqual(persistedExact.scheduledAt, "2026-12-24T13:02:00.000Z");
    assert.strictEqual(persistedExact.deliveryFormat, "audio");
    assert.strictEqual(persistedExact.authorizedRecipient, String(ownerId));

    // A +60s y +119s NO ejecuta ni entrega nada
    clockMs += 119_000;
    const preDueExact = await bg.runWorkerTick(makeExactDeps("wrk_exact_1"));
    assert.strictEqual(preDueExact.claimed, 0);
    assert.strictEqual(exactSynthesizedCount, 0);
    assert.strictEqual(deliveredAudioPayloads.length, 0);

    // Al vencer (+120s, 0 mensajes adicionales del dueño): ejecuta y envía audio real simulado una sola vez
    clockMs += 2_000;
    const dueExact = await bg.runWorkerTick(makeExactDeps("wrk_exact_1"));
    assert.strictEqual(dueExact.claimed, 1);
    assert.strictEqual(dueExact.delivered, 1);
    assert.strictEqual(exactSynthesizedCount, 1);
    assert.strictEqual(deliveredAudioPayloads.length, 1);
    assert.strictEqual(deliveredAudioPayloads[0].userId, ownerId);
    assert.strictEqual(unexpectedTextPayloads.length, 0);
    const finalExact = dbService.getBackgroundTaskById(persistedExact.id, ownerId);
    assert.strictEqual(finalExact?.status, "delivered");
    assert.ok(Boolean(finalExact?.deliveredAt));

    // Segundo tick tras entregar: 0 reintentos duplicados
    const repeatExact = await bg.runWorkerTick(makeExactDeps("wrk_exact_2"));
    assert.strictEqual(repeatExact.claimed, 0);
    assert.strictEqual(exactSynthesizedCount, 1);
    console.log("✅ Prueba 11: Verificación integral del /tarea exacto (persistencia, no prematura, audio y estado final)");

    // ─── PRUEBA 12: Tarea cancelada antes o durante entrega no genera audio ni mensajes ───
    let cancelledTtsCalls = 0;
    let cancelledTextCalls = 0;
    const cancelTaskAck = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientB, text: "/tarea en 2 minutos envíame una nota de audio con el cierre", channel: "telegram" },
      makeExactDeps("wrk_cancel")
    );
    assert.strictEqual(cancelTaskAck.handled, true);
    const toCancel = dbService.listBackgroundTasksForUser(clientB, { statuses: ["pending"], limit: 5 })[0];
    assert.ok(toCancel && toCancel.deliveryFormat === "audio");

    await bg.handleOwnerBackgroundControlMessage(
      { userId: clientB, text: `cancela ${toCancel.id}`, channel: "telegram" },
      makeExactDeps("wrk_cancel")
    );
    clockMs += 130_000;
    await bg.runWorkerTick({
      now: () => new Date(clockMs),
      workerId: "wrk_cancel",
      telegramSender: async () => {
        cancelledTextCalls++;
        return { ok: true };
      },
      telegramVoiceSender: async () => {
        cancelledTtsCalls++;
        return { ok: true };
      },
    });
    // Comprobar además aborto durante vuelo si shouldCancel devuelve true
    const inFlightCancelRes = await sendTelegramVoiceChunks(clientB, "Texto de prueba cancelado", {
      shouldCancel: () => true,
      now: () => new Date(clockMs),
      synthesize: async () => {
        cancelledTtsCalls++;
        return [];
      },
    });
    assert.strictEqual(inFlightCancelRes.ok, false);
    assert.strictEqual(inFlightCancelRes.error, "task_cancelled");
    assert.strictEqual(cancelledTtsCalls, 0);
    assert.strictEqual(cancelledTextCalls, 0);
    console.log("✅ Prueba 12: Tareas canceladas jamás sintetizan audio ni envían mensajes");

    // ─── PRUEBA 13: Límites TTS (duración/texto, tamaño de archivo, frecuencia por cuenta) + error logs claros ───
    clearTtsRateLimitForUser(clientB);
    const hugeSpeech = "Silvania optimiza tu negocio cada día. ".repeat(150); // > 5000 chars
    let summarizedLen = 0;
    const tmpBoundedMp3 = path.join(os.tmpdir(), `silvania_bound_${Date.now()}.mp3`);
    const boundedRes = await sendTelegramVoiceChunks(clientB, hugeSpeech, {
      now: () => new Date(clockMs),
      synthesize: async (txt) => {
        summarizedLen = txt.length;
        fs.writeFileSync(tmpBoundedMp3, Buffer.from("ID3_BOUNDED"));
        return [tmpBoundedMp3];
      },
      sendVoice: async () => {},
    });
    assert.strictEqual(boundedRes.ok, true);
    assert.ok(summarizedLen <= 3400, "Textos enormes para TTS se resumen dentro del límite de duración");
    assert.strictEqual(fs.existsSync(tmpBoundedMp3), false);

    // Límite de frecuencia por cuenta (6/min -> el 7º se rechaza limpiamente sin afectar a otro tenant)
    for (let i = 0; i < 5; i++) {
      const tmpLoopMp3 = path.join(os.tmpdir(), `silvania_rate_${i}_${Date.now()}.mp3`);
      const okRate = await sendTelegramVoiceChunks(clientB, `Audio corto número ${i}`, {
        now: () => new Date(clockMs),
        synthesize: async () => {
          fs.writeFileSync(tmpLoopMp3, Buffer.from("ID3_RATE"));
          return [tmpLoopMp3];
        },
        sendVoice: async () => {},
      });
      assert.strictEqual(okRate.ok, true);
    }
    const blockedRate = await sendTelegramVoiceChunks(clientB, "Audio 7 excedido", {
      now: () => new Date(clockMs),
      synthesize: async () => {
        throw new Error("NO_DEBE_LLAMAR_TTS_SI_SUPERA_RATE_LIMIT");
      },
    });
    assert.strictEqual(blockedRate.ok, false);
    assert.ok(blockedRate.error?.includes("Límite de frecuencia"));

    // Confirmar que redactPiiForLog conserva códigos de error legítimos y nombres técnicos
    const keptErr = sec.redactPiiForLog(
      "ERR_HTTP_502 unmapped_account_disconnect RemoveEnvironmentCleanupHook file=1XyZAbCdEfGhIjKlMnOpQrStUvWxYz98765432 user@dom.invalid"
    );
    assert.ok(keptErr.includes("ERR_HTTP_502"));
    assert.ok(keptErr.includes("unmapped_account_disconnect"));
    assert.ok(keptErr.includes("RemoveEnvironmentCleanupHook"));
    assert.ok(keptErr.includes("[DRIVE_ID]"));
    assert.ok(keptErr.includes("[EMAIL]"));
    console.log("✅ Prueba 13: Límites TTS (duración/frecuencia/limpieza) y conservación de errores técnicos reales");

    console.log("\n🎉 TODAS LAS PRUEBAS DE TAREAS PROGRAMADAS, VOZ Y LOGS SANEADOS PASARON CORRECTAMENTE.");
  } finally {
    try {
      dbService.close();
    } catch {}
    cleanupFiles(tmpDb, allUsers);
  }
}

main().catch((err) => {
  console.error("❌ Error en pruebas de tareas programadas / voz / logs:", err);
  process.exit(1);
});
