import assert from "assert";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

const tmpDb = path.join(os.tmpdir(), `silvania_bg_tasks_${Date.now()}.db`);
process.env.DB_PATH = process.env.DB_PATH || tmpDb;
process.env.USE_FIREBASE = "false";
process.env.SILVANIA_HTTP_TEST_MODE = "true";
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "test_bg_bot_token_1234567890";
process.env.UNIPILE_STATE_SECRET = process.env.UNIPILE_STATE_SECRET || "test_bg_unipile_state";
process.env.OAUTH_STATE_SECRET = process.env.OAUTH_STATE_SECRET || "test_bg_oauth_state";
process.env.UNIPILE_WEBHOOK_SECRET = process.env.UNIPILE_WEBHOOK_SECRET || "test_bg_webhook_secret";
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
  const clientA = 890101;
  const clientB = 890102;
  const adminId = 1572946817;

  const { dbService } = await import("../src/database/db.js");
  const { app } = await import("../src/index.js");
  const bg = await import("../src/services/backgroundTasks.js");
  const { executeToolWithSheetEditGuard, runAgent } = await import("../src/agent/agent.js");
  const { userContextStore } = await import("../src/services/context.js");
  const { configManager } = await import("../src/services/configManager.js");
  const { userWorkspaceProfile } = await import("../src/services/userWorkspaceProfile.js");
  const { resolveUserCapabilities } = await import("../src/services/planCapabilities.js");
  const { llmService } = await import("../src/services/llm.js");
  const { tools } = await import("../src/tools/index.js");
  const { voiceService } = await import("../src/services/voice.js");
  voiceService.textToSpeech = async () => [];

  try {
    await dbService.setUserEmail(clientA, "cliente_a@example.invalid");
    await dbService.setUserEmail(clientB, "cliente_b@example.invalid");
    await dbService.createOrUpdateSubscription(clientA, "active", "cus_bga", "sub_bga", null, "pro_setter");
    await dbService.createOrUpdateSubscription(clientB, "active", "cus_bgb", "sub_bgb", null, "coreagent");
    await userWorkspaceProfile.updateProfile(
      clientA,
      { nombreMarca: "Negocio Alpha", sectorActividad: "Servicios", queOfrece: "Consultoría Alpha" },
      { skipDrive: true }
    );

    // ─── PRUEBA 1: Promesa -> tarea en DB ANTES del acuse -> no espera "ok" -> "ok" solo confirma lectura ───
    let clockMs = Date.parse("2026-12-23T10:00:00.000Z");
    const sentTg: Array<{ userId: number; text: string; opts?: any }> = [];
    const sentWa: Array<{ userId: number; chatId: string; text: string }> = [];

    const makeDeps = (overrides?: Partial<import("../src/services/backgroundTasks.js").BackgroundTaskDeps>) => ({
      now: () => new Date(clockMs),
      noticeCooldownMs: 0,
      backoffBaseMs: 5_000,
      leaseMs: 10_000,
      telegramSender: async (userId: number, text: string, opts?: any) => {
        sentTg.push({ userId, text, opts });
        return { ok: true };
      },
      whatsappSender: async (userId: number, chatId: string, text: string) => {
        sentWa.push({ userId, chatId, text });
        return { ok: true };
      },
      ...overrides,
    });

    const interception = await bg.interceptDeferredPromiseAndQueue(
      {
        userId: clientA,
        userMessage: "Revisa los últimos presupuestos abiertos y dime qué falta",
        draftReply: "Espera un momento, voy a revisarlo ahora mismo y te aviso cuando termine.",
        channel: "telegram",
      },
      makeDeps()
    );
    assert.strictEqual(interception.intercepted, true, "Debe interceptar respuesta con promesa diferida");
    assert.ok(interception.task?.id, "Debe crear la tarea persistente ANTES de devolver el acuse");
    assert.ok(
      !/dime ok|responde ok|confirmas para empezar/i.test(interception.replyText),
      "El acuse no debe pedir 'ok' para arrancar"
    );
    const savedBeforeWorker = dbService.getBackgroundTaskById(interception.task!.id, clientA);
    assert.strictEqual(savedBeforeWorker?.status, "pending");

    // Dueño responde "ok" solo como acuse de lectura -> NO cancela ni duplica la tarea
    const okAck = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientA, text: "ok", channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(okAck.handled, true);
    assert.strictEqual(okAck.action, "ack_only");
    assert.strictEqual(dbService.getBackgroundTaskById(interception.task!.id, clientA)?.status, "pending");

    // Sin que nadie confirme nada, el worker la ejecuta y la entrega
    let execCount1 = 0;
    const tick1 = await bg.runWorkerTick(
      makeDeps({
        executor: async () => {
          execCount1++;
          return { ok: true, resultText: "Tienes 2 presupuestos listos para seguimiento." };
        },
      })
    );
    assert.strictEqual(execCount1, 1);
    assert.strictEqual(tick1.delivered, 1);
    assert.strictEqual(sentTg.length, 1);
    assert.strictEqual(sentTg[0].userId, clientA);
    assert.ok(sentTg[0].text.includes("2 presupuestos listos"));
    assert.strictEqual(dbService.getBackgroundTaskById(interception.task!.id, clientA)?.status, "delivered");

    // Un segundo "ok" tras la entrega sigue siendo solo confirmación de lectura
    const postDeliveryOk = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientA, text: "ok gracias", channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(postDeliveryOk.action, "ack_only");
    assert.strictEqual(sentTg.length, 1, "No debe re-disparar la tarea tras 'ok'");
    console.log("✅ Prueba 1: Promesa -> tarea antes del acuse -> ejecución autónoma + anti-ok");

    // ─── PRUEBA 2: Reinicio del proceso con tarea pendiente / completada sin duplicar entrega + lease exclusivo ───
    sentTg.length = 0;
    const crashEnqueue = await bg.enqueueBackgroundTask(
      {
        userId: clientA,
        origin: "telegram",
        replyChannel: "telegram",
        taskType: "check",
        instruction: "Comprobar estado de agenda tras caída",
        dedupeKey: null,
      },
      makeDeps()
    );
    const crashedTask = crashEnqueue.task!;
    // Simular que worker-A la reclamó hace 30s (lease vencido por reinicio) y murió antes de terminar
    dbService.updateBackgroundTaskState(crashedTask.id, clientA, {
      status: "running",
      leaseOwner: "worker_crashed",
      leaseExpiresAt: new Date(clockMs - 5_000).toISOString(),
      updatedAt: new Date(clockMs - 20_000).toISOString(),
    });
    // Primer tick tras reinicio reclama el lease vencido y programa reintento
    const recoverTick = await bg.runWorkerTick(makeDeps());
    assert.strictEqual(recoverTick.reclaimed, 1);
    assert.strictEqual(recoverTick.retried, 1);
    clockMs += 10_000;

    // Verificación de exclusión mutua entre dos workers compitiendo por el claim
    const w1 = dbService.claimDueBackgroundTasks({
      workerId: "proc_1",
      nowIso: new Date(clockMs).toISOString(),
      leaseMs: 10_000,
      limit: 5,
      maxGlobalRunning: 3,
      maxPerUserRunning: 2,
    });
    const w2 = dbService.claimDueBackgroundTasks({
      workerId: "proc_2",
      nowIso: new Date(clockMs).toISOString(),
      leaseMs: 10_000,
      limit: 5,
      maxGlobalRunning: 3,
      maxPerUserRunning: 2,
    });
    assert.strictEqual(w1.length, 1);
    assert.strictEqual(w2.length, 0, "Dos workers nunca deben reclamar la misma tarea");

    // Simular que la ejecución terminó en DB ('completed') pero se cayó justo antes de entregar ('deliveredAt=null')
    dbService.updateBackgroundTaskState(crashedTask.id, clientA, {
      status: "completed",
      resultText: "Agenda recuperada sin pérdida tras reinicio.",
      leaseOwner: null,
      leaseExpiresAt: null,
      completedAt: new Date(clockMs).toISOString(),
      updatedAt: new Date(clockMs).toISOString(),
    });
    let sideEffectsDuringRecovery = 0;
    await bg.runWorkerTick(
      makeDeps({
        executor: async () => {
          sideEffectsDuringRecovery++;
          return { ok: true, resultText: "No debería re-ejecutarse" };
        },
      })
    );
    await bg.runWorkerTick(makeDeps());
    assert.strictEqual(sideEffectsDuringRecovery, 0, "No re-ejecuta si ya estaba completed esperando entrega");
    assert.strictEqual(sentTg.length, 1, "Debe entregar exactamente una vez tras reinicio");
    assert.strictEqual(dbService.getBackgroundTaskById(crashedTask.id, clientA)?.status, "delivered");
    console.log("✅ Prueba 2: Recuperación tras reinicio + exclusión mutua de lease sin duplicar");

    // ─── PRUEBA 3: Fallo temporal + backoff exponencial + idempotencia en reintento ───
    sentTg.length = 0;
    const retryEnqueue = await bg.enqueueBackgroundTask(
      {
        userId: clientA,
        origin: "telegram",
        replyChannel: "telegram",
        taskType: "research",
        instruction: "Consultar web con microcorte temporal",
        dedupeKey: null,
      },
      makeDeps()
    );
    const retryTask = retryEnqueue.task!;
    let attemptsSeen = 0;
    let idempotentWriteCount = 0;
    const flakyExec = async () => {
      attemptsSeen++;
      if (attemptsSeen === 1) {
        return { ok: false, retryable: true, error: "503 Service Temporarily Unavailable" };
      }
      idempotentWriteCount++;
      return { ok: true, resultText: "Informe completado tras reintento." };
    };

    const failTick1 = await bg.runWorkerTick(makeDeps({ executor: flakyExec }));
    assert.strictEqual(failTick1.retried, 1);
    assert.strictEqual(sentTg.length, 0, "No avisa fallo definitivo en el primer fallo reintentable");
    const afterFirstFail = dbService.getBackgroundTaskById(retryTask.id, clientA)!;
    assert.strictEqual(afterFirstFail.status, "pending");
    assert.strictEqual(afterFirstFail.attempts, 1);
    assert.ok(Date.parse(afterFirstFail.nextRunAt) > clockMs, "Debe esperar backoff exponencial");

    // Antes del backoff no se ejecuta
    const earlyTick = await bg.runWorkerTick(makeDeps({ executor: flakyExec }));
    assert.strictEqual(earlyTick.claimed, 0);

    // Al vencer backoff, completa y entrega una sola vez
    clockMs += 10_000;
    const okTick2 = await bg.runWorkerTick(makeDeps({ executor: flakyExec }));
    assert.strictEqual(okTick2.delivered, 1);
    assert.strictEqual(idempotentWriteCount, 1);
    assert.strictEqual(sentTg.length, 1);
    console.log("✅ Prueba 3: Fallo temporal + backoff exponencial + cero duplicados");

    // ─── PRUEBA 4: Fallo definitivo -> alerta al dueño saneada sin secretos ni PII ───
    sentTg.length = 0;
    const fatalEnqueue = await bg.enqueueBackgroundTask(
      {
        userId: clientA,
        origin: "telegram",
        replyChannel: "telegram",
        taskType: "check",
        instruction: "Tarea con error persistente de proveedor",
        maxAttempts: 2,
        dedupeKey: null,
      },
      makeDeps()
    );
    const fatalTask = fatalEnqueue.task!;
    const leakError =
      "Axios 401 on https://api.telegram.org/bot12345:SECRETTOKEN/send Bearer SUPERSECRET_ABC client=vip@secret.invalid tel=+34611223344";

    await bg.runWorkerTick(makeDeps({ executor: async () => ({ ok: false, retryable: true, error: leakError }) }));
    clockMs += 15_000;
    const fatalTick2 = await bg.runWorkerTick(makeDeps({ executor: async () => ({ ok: false, retryable: true, error: leakError }) }));
    assert.strictEqual(fatalTick2.failed, 1);
    const fatalRow = dbService.getBackgroundTaskById(fatalTask.id, clientA)!;
    assert.strictEqual(fatalRow.status, "failed");
    assert.ok(!String(fatalRow.lastError).includes("SECRETTOKEN"));
    assert.ok(!String(fatalRow.lastError).includes("SUPERSECRET_ABC"));
    assert.ok(!String(fatalRow.lastError).includes("vip@secret.invalid"));
    assert.ok(!String(fatalRow.lastError).includes("611223344"));
    assert.strictEqual(sentTg.length, 1);
    assert.ok(sentTg[0].text.includes("Siguiente paso"));
    assert.ok(!sentTg[0].text.includes("SECRETTOKEN") && !sentTg[0].text.includes("vip@secret.invalid"));
    console.log("✅ Prueba 4: Fallo definitivo saneado sin secretos ni PII innecesaria");

    // ─── PRUEBA 5: Pausa/reanudación de avisos, cancelación y preferencias habladas ───
    sentTg.length = 0;
    const pauseRes = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientA, text: "pausa avisos", channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(pauseRes.action, "pause_notices");
    assert.strictEqual(dbService.getBackgroundTaskPrefs(clientA).noticesPaused, true);

    const pausedTaskRes = await bg.enqueueBackgroundTask(
      {
        userId: clientA,
        origin: "telegram",
        replyChannel: "telegram",
        taskType: "check",
        instruction: "Resumen silencioso mientras avisos están pausados",
        dedupeKey: null,
      },
      makeDeps()
    );
    await bg.runWorkerTick(makeDeps({ executor: async () => ({ ok: true, resultText: "Resultado retenido hasta reanudar." }) }));
    assert.strictEqual(sentTg.length, 0, "Con avisos pausados no debe enviar push");
    assert.strictEqual(dbService.getBackgroundTaskById(pausedTaskRes.task!.id, clientA)?.status, "completed");

    const resumeRes = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientA, text: "reanuda avisos", channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(resumeRes.action, "resume_notices");
    assert.strictEqual(sentTg.length, 1, "Al reanudar debe entregar resultados acumulados");
    assert.strictEqual(dbService.getBackgroundTaskById(pausedTaskRes.task!.id, clientA)?.status, "delivered");

    const toCancel = (
      await bg.enqueueBackgroundTask(
        { userId: clientA, origin: "telegram", replyChannel: "telegram", instruction: "Tarea cancelable", dedupeKey: null },
        makeDeps()
      )
    ).task!;
    const cancelRes = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientA, text: `cancela la tarea ${toCancel.id}`, channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(cancelRes.action, "cancel_task");
    assert.strictEqual(dbService.getBackgroundTaskById(toCancel.id, clientA)?.status, "cancelled");

    // Enseñar preferencias hablando -> SQLite + config.json local de silvania/
    await bg.handleOwnerBackgroundControlMessage(
      { userId: clientA, text: "pon el resumen de mañana a las 9:15", channel: "telegram" },
      makeDeps()
    );
    await bg.handleOwnerBackgroundControlMessage(
      { userId: clientA, text: "horas de silencio de 23 a 7", channel: "telegram" },
      makeDeps()
    );
    const prefsA = dbService.getBackgroundTaskPrefs(clientA);
    assert.strictEqual(prefsA.morningHour, 9);
    assert.strictEqual(prefsA.morningMinute, 15);
    assert.strictEqual(prefsA.quietStartHour, 23);
    assert.strictEqual(prefsA.quietEndHour, 7);
    const cfgA = await configManager.loadConfig(clientA);
    assert.strictEqual(cfgA.proactive?.morningHour, 9);
    assert.strictEqual(cfgA.proactive?.quietStartHour, 23);
    console.log("✅ Prueba 5: Pausa/reanudación, cancelación y preferencias habladas");

    // ─── PRUEBA 6: Aislamiento multi-tenant y canales (incluyendo widget HTTP) ───
    const secretA = (
      await bg.enqueueBackgroundTask(
        { userId: clientA, origin: "telegram", replyChannel: "telegram", instruction: "Dato confidencial clienteA", dedupeKey: null },
        makeDeps()
      )
    ).task!;
    assert.strictEqual(dbService.getBackgroundTaskById(secretA.id, clientB), null, "ClienteB no puede leer tarea de clienteA");
    assert.strictEqual(dbService.getBackgroundTaskById(secretA.id, adminId), null, "Otro tenant no puede consultarla por scope userId");
    const cancelByB = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientB, text: `cancela ${secretA.id}`, channel: "telegram" },
      makeDeps()
    );
    assert.notStrictEqual(
      dbService.getBackgroundTaskById(secretA.id, clientA)?.status,
      "cancelled",
      "ClienteB no puede cancelar tarea de clienteA"
    );
    assert.ok(cancelByB.handled);

    // Un chat WhatsApp de un desconocido/lead NUNCA recibe tarea privada del dueño
    const resolvedUnknownWa = bg.resolveAuthorizedReplyTarget({
      userId: clientA,
      origin: "whatsapp_owner",
      replyChannel: "whatsapp",
      requestedRecipient: "34999000111@s.whatsapp.net",
    });
    assert.strictEqual(resolvedUnknownWa.channel, "telegram", "WhatsApp no autorizado debe degradar solo al Telegram del dueño");
    assert.strictEqual(resolvedUnknownWa.authorizedRecipient, String(clientA));

    // Widget de sesión solo ve widget_session propio, nunca dueño ni demos ni otra sesión
    const widgetBlockedOwner = bg.resolveAuthorizedReplyTarget({
      userId: clientA,
      origin: "telegram",
      replyChannel: "widget",
      requestedRecipient: `cli_${clientA}:sess_valid_001`,
    });
    assert.strictEqual(widgetBlockedOwner.allowed, false, "Tarea del dueño nunca se entrega en widget");
    await bg.handleOwnerBackgroundControlMessage({ userId: clientA, text: `cancela ${secretA.id}`, channel: "telegram" }, makeDeps());
    console.log("✅ Prueba 6: Aislamiento multi-tenant y blindaje de destinatario");

    // ─── PRUEBA 7: Permisos por niveles + waiting_approval + no escalada por Drive ───
    sentTg.length = 0;
    const mailReq = await bg.enqueueBackgroundTask(
      {
        userId: clientA,
        origin: "telegram",
        replyChannel: "telegram",
        instruction: "Envía un correo a proveedor@externo.invalid con la tarifa",
        dedupeKey: null,
      },
      makeDeps()
    );
    assert.strictEqual(mailReq.task?.status, "waiting_approval", "Envío de correo debe quedar waiting_approval");
    // Worker NO ejecuta tareas en waiting_approval
    const waitTick = await bg.runWorkerTick(makeDeps({ executor: async () => { throw new Error("NO_DEBE_EJECUTAR"); } }));
    assert.strictEqual(waitTick.claimed, 0);

    // Si una tarea automática intenta llamar gmail_send en tiempo de ejecución sin aprobación, debe quedar bloqueada
    const runtimeBlocked = await userContextStore.run(
      { userId: clientA, channel: "telegram", backgroundTaskId: "tsk_trap", backgroundMode: true },
      async () => await executeToolWithSheetEditGuard("gmail_send", { to: "x@y.com", subject: "s", body: "b" }, clientA, "test")
    );
    assert.ok(String(runtimeBlocked).startsWith(bg.APPROVAL_SENTINEL_PREFIX), "Tool guard debe frenar gmail_send automático en background");

    // Guard de flujo completo cuando executor dispara BackgroundApprovalRequiredError
    const trapTask = (
      await bg.enqueueBackgroundTask(
        { userId: clientA, origin: "telegram", replyChannel: "telegram", instruction: "Revisa contrato y si hace falta actúa", dedupeKey: null },
        makeDeps()
      )
    ).task!;
    const trapTick = await bg.runWorkerTick(
      makeDeps({
        executor: async () => ({
          ok: false,
          requiresApproval: true,
          approvalReason: "El paso siguiente requiere enviar un correo externo",
        }),
      })
    );
    assert.strictEqual(trapTick.waitingApproval, 1);
    assert.strictEqual(dbService.getBackgroundTaskById(trapTask.id, clientA)?.status, "waiting_approval");
    assert.strictEqual(sentTg.length, 1);
    assert.ok(sentTg[0].opts?.inlineKeyboard?.length > 0, "Debe mandar botón inline de aprobar/cancelar en Telegram");

    // Aprobar explícitamente -> pasa a pending con approvedBy y entonces sí corre
    const appRes = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientA, text: `aprueba ${trapTask.id}`, channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(appRes.action, "approve_task");
    const approvedRow = dbService.getBackgroundTaskById(trapTask.id, clientA)!;
    assert.strictEqual(approvedRow.status, "pending");
    assert.strictEqual(approvedRow.approvedBy, clientA);
    const afterApprovalTick = await bg.runWorkerTick(
      makeDeps({ executor: async () => ({ ok: true, resultText: "Ejecutada tras aprobación." }) })
    );
    assert.strictEqual(afterApprovalTick.delivered, 1);
    assert.strictEqual(dbService.getBackgroundTaskById(trapTask.id, clientA)?.status, "delivered");

    // No escalación por Drive config: escribir installedSkills o proactive no eleva plan B ni herramientas
    await configManager.updateConfigFields(
      clientB,
      { installedSkills: ["admin_override", "marketing_unlimited"], proactive: { morningEnabled: true } },
      { skipDrive: true }
    );
    const capsB = await resolveUserCapabilities(clientB);
    assert.strictEqual(capsB.modules.marketing, false, "Config de Drive jamás amplía plan");
    assert.strictEqual(capsB.modules.setter, false, "Config de Drive jamás amplía Setter");
    // Cancelar pendiente waiting_approval de mailReq para dejar cola limpia antes de crons
    await bg.handleOwnerBackgroundControlMessage({ userId: clientA, text: `cancela ${mailReq.task!.id}`, channel: "telegram" }, makeDeps());
    console.log("✅ Prueba 7: Permisos por niveles, waiting_approval y no escalación Drive");

    // ─── PRUEBA 8 y 9: Cron idempotente (sin duplicar en reinicios) + Regla de silencio ───
    sentTg.length = 0;
    // ClienteA: 09:15 Madrid (UTC+1 en diciembre -> 08:15Z)
    dbService.upsertBackgroundTaskPrefs(clientA, {
      timezone: "Europe/Madrid",
      morningEnabled: true,
      morningHour: 9,
      morningMinute: 15,
      eveningEnabled: false,
      noticesPaused: false,
      quietStartHour: 22,
      quietEndHour: 7,
    });
    // ClienteB: 09:15 Madrid también, pero sin novedades relevantes
    dbService.upsertBackgroundTaskPrefs(clientB, {
      timezone: "Europe/Madrid",
      morningEnabled: true,
      morningHour: 9,
      morningMinute: 15,
      eveningEnabled: false,
      noticesPaused: false,
      quietStartHour: 22,
      quietEndHour: 7,
    });

    clockMs = Date.parse("2026-12-23T08:16:00.000Z"); // 09:16 Europe/Madrid
    // Disparamos el scheduler 3 veces seguidas simulando reinicios/instancias concurrentes
    const cron1 = await bg.runCronSchedulerTick(makeDeps());
    const cron2 = await bg.runCronSchedulerTick(makeDeps());
    const cron3 = await bg.runCronSchedulerTick(makeDeps());
    assert.ok(cron1.scheduled >= 2);
    assert.strictEqual(cron2.scheduled, 0, "Cron duplicado no debe crear segunda tarea para el mismo día/hora");
    assert.strictEqual(cron3.scheduled, 0);

    await bg.runWorkerTick(
      makeDeps({
        cronDataCollector: async (uId) => {
          if (uId === clientA) {
            return {
              appointments: ["11:00 Llamada Clínica Norte"],
              unrepliedLeads: ["Ana Gómez (WhatsApp)"],
              pendingBudgets: ["Reforma Cocina #42"],
              followUpsDue: [],
              importantAlerts: [],
              openTasks: [],
            };
          }
          // ClienteB y otros usuarios sin novedades -> silencio absoluto
          return {
            appointments: [],
            unrepliedLeads: [],
            pendingBudgets: [],
            followUpsDue: [],
            importantAlerts: [],
            openTasks: [],
          };
        },
      })
    );
    const tgForA = sentTg.filter((m) => m.userId === clientA);
    const tgForB = sentTg.filter((m) => m.userId === clientB);
    assert.strictEqual(tgForA.length, 1, "ClienteA debe recibir exactamente UN resumen matinal");
    assert.ok(tgForA[0].text.includes("Resumen de mañana"));
    assert.strictEqual(tgForB.length, 0, "Regla de silencio: clienteB sin novedades recibe CERO mensajes");
    console.log("✅ Pruebas 8 y 9: Cron idempotente (1 aviso) + regla de silencio");

    // ─── PRUEBA 10: Demos públicas simuladas (0 tareas reales) + Widget task isolation HTTP ───
    const server = app.listen(0);
    await new Promise<void>((res) => server.once("listening", res));
    const port = (server.address() as any).port;
    try {
      const beforeTaskCount = dbService.listBackgroundTasksForUser(adminId, { limit: 100 }).length;
      const demoAgents = ["demo-reformas", "demo-taller", "demo-clinica-dental", "demo-estetica"];
      for (const agentId of demoAgents) {
        const slotsRes = await httpRequest(port, "GET", `/api/widget/slots?agentId=${agentId}`);
        assert.strictEqual(slotsRes.status, 200);
        assert.strictEqual(slotsRes.json.simulated, true);

        const chatRes = await httpRequest(port, "POST", "/api/widget/chat", {
          agentId,
          message: "Hola, ¿qué precio aproximado tendría? Haz una revisión luego si hace falta.",
          sessionId: `sess_${agentId}_01`,
        });
        assert.strictEqual(chatRes.status, 200);
        assert.strictEqual(chatRes.json.simulated, true);

        const bookRes = await httpRequest(port, "POST", "/api/widget/book", {
          agentId,
          name: "QA Visitante",
          email: "qa@example.invalid",
          slotStart: slotsRes.json.slots?.[0]?.start || new Date(clockMs + 86_400_000).toISOString(),
          slotLabel: slotsRes.json.slots?.[0]?.label || "Mañana 10:30",
          sessionId: `sess_${agentId}_01`,
        });
        assert.strictEqual(bookRes.status, 200);
        assert.strictEqual(bookRes.json.simulated, true);

        const demoTaskProbe = await httpRequest(
          port,
          "GET",
          `/api/widget/tasks/status?agentId=${agentId}&sessionId=sess_${agentId}_01`
        );
        assert.strictEqual(demoTaskProbe.status, 403, `Widget tasks debe bloquearse en ${agentId}`);
      }
      const afterTaskCount = dbService.listBackgroundTasksForUser(adminId, { limit: 100 }).length;
      assert.strictEqual(afterTaskCount, beforeTaskCount, "Las 4 demos públicas no deben crear ninguna tarea real");

      // Cliente real cli_<clientA>: aislar sesión A vs sesión B y bloquear tareas privadas del dueño
      const wsTask = (
        await bg.enqueueBackgroundTask(
          {
            userId: clientA,
            origin: "widget_session",
            replyChannel: "widget",
            authorizedRecipient: `cli_${clientA}:sess_widget_alpha`,
            taskType: "check",
            instruction: "Comprobar estado de cita web",
            dedupeKey: null,
          },
          makeDeps()
        )
      ).task!;
      const sessARes = await httpRequest(
        port,
        "GET",
        `/api/widget/tasks/status?agentId=cli_${clientA}&sessionId=sess_widget_alpha`
      );
      assert.strictEqual(sessARes.status, 200);
      assert.strictEqual(sessARes.json.tasks.length, 1);
      assert.strictEqual(sessARes.json.tasks[0].id, wsTask.id);

      const sessBRes = await httpRequest(
        port,
        "GET",
        `/api/widget/tasks/status?agentId=cli_${clientA}&sessionId=sess_widget_beta`
      );
      assert.strictEqual(sessBRes.status, 200);
      assert.strictEqual(sessBRes.json.tasks.length, 0, "Otra sesión de visitante no ve ni tareas de sesión A ni del dueño");
    } finally {
      server.close();
    }
    console.log("✅ Prueba 10: Demos públicas simuladas (0 tareas reales) + aislamiento HTTP de widget");

    // ─── PRUEBA 11: Fase C eventos reales + ventana WhatsApp 24h + límites anti-abuso ───
    sentTg.length = 0;
    const oldWaEv = await bg.dispatchProactiveBusinessEvent(
      {
        userId: clientA,
        eventType: "lead_unreplied",
        entityId: "lead_old_wa",
        title: "Lead WhatsApp sin respuesta >24h",
        details: "Lead Carlos lleva 30h sin respuesta",
        proposeExternalCustomerReply: {
          channel: "whatsapp",
          customerName: "Carlos",
          draftText: "Hola Carlos, ¿pudiste ver el presupuesto?",
          lastInboundAtIso: new Date(clockMs - 30 * 3600_000).toISOString(),
          hasExplicitConsent: true,
        },
      },
      makeDeps()
    );
    assert.strictEqual(oldWaEv.queued, true);
    assert.strictEqual(
      oldWaEv.task?.status,
      "waiting_approval",
      "WhatsApp >24h sin plantilla aprobada debe quedarse en borrador waiting_approval, nunca enviar automático"
    );

    const errEv1 = await bg.dispatchProactiveBusinessEvent(
      {
        userId: clientA,
        eventType: "channel_error",
        entityId: "acc_wa_99",
        title: "Canal desconectado",
        details: "Sesión caída",
      },
      makeDeps()
    );
    const errEv2 = await bg.dispatchProactiveBusinessEvent(
      {
        userId: clientA,
        eventType: "channel_error",
        entityId: "acc_wa_99",
        title: "Canal desconectado",
        details: "Sesión caída",
      },
      makeDeps()
    );
    assert.strictEqual(errEv1.queued, true);
    assert.strictEqual(errEv2.deduplicated, true, "Evento de canal repetido en el mismo día debe deduplicarse");

    // Cuota anti-abuso por usuario
    const cappedDeps = makeDeps({ maxActivePerUser: 2, maxCreatedPerHourPerUser: 100 });
    const quotaFail = await bg.enqueueBackgroundTask(
      { userId: clientA, origin: "telegram", replyChannel: "telegram", instruction: "Exceso cuota", dedupeKey: null },
      cappedDeps
    );
    assert.strictEqual(quotaFail.ok, false);
    assert.strictEqual(quotaFail.quotaExceeded, true);
    console.log("✅ Prueba 11: Eventos Fase C + seguridad ventana WhatsApp 24h + anti-abuso");

    // ─── PRUEBA 12: Valores por defecto Fase B (no duplicar briefing 06:30) + activación por voz/texto ───
    const clientC = 890103;
    try {
      await dbService.setUserEmail(clientC, "cliente_c@example.invalid");
      await dbService.createOrUpdateSubscription(clientC, "active", "cus_bgc", "sub_bgc", null, "coreagent");
      const defPrefs = dbService.getBackgroundTaskPrefs(clientC);
      assert.strictEqual(defPrefs.morningEnabled, false, "Por defecto morningEnabled debe venir apagado para no duplicar el briefing 06:30");
      assert.strictEqual(defPrefs.eveningEnabled, false, "Por defecto eveningEnabled debe venir apagado hasta que el dueño lo active");
      clockMs = Date.parse("2026-12-23T07:05:00.000Z"); // 08:05 Madrid
      const noDupCron = await bg.runCronSchedulerTick(makeDeps());
      assert.strictEqual(
        dbService.listBackgroundTasksForUser(clientC).length,
        0,
        "Cuenta con defaults apagados no genera resumen operativo matinal duplicado"
      );
      assert.ok(noDupCron.scheduled >= 0);

      // Activación explícita conversando
      await bg.handleOwnerBackgroundControlMessage({ userId: clientC, text: "activa el cierre de tarde", channel: "telegram" }, makeDeps());
      assert.strictEqual(dbService.getBackgroundTaskPrefs(clientC).eveningEnabled, true);
    } finally {
      try {
        const dirC = path.join(process.cwd(), "data", `user_${clientC}`);
        if (fs.existsSync(dirC)) fs.rmSync(dirC, { recursive: true, force: true });
      } catch {}
    }
    console.log("✅ Prueba 12: Defaults Fase B sin duplicar 06:30 y activación conversacional");

    // ─── PRUEBA 13: Ejecutor REAL defaultExecuteTask (LLM y tools sustituidos sin claves reales) ───
    sentTg.length = 0;
    clockMs = Math.max(clockMs, Date.now() + 5_000);
    // Limpiar tareas activas previas de clientA para aislar la ejecución real
    for (const stale of dbService.listBackgroundTasksForUser(clientA, { statuses: ["pending", "waiting_approval"], limit: 20 })) {
      await bg.handleOwnerBackgroundControlMessage({ userId: clientA, text: `cancela ${stale.id}`, channel: "telegram" }, makeDeps());
    }

    const origLlmChat = llmService.chat.bind(llmService);
    const origLlmChatNoTools = llmService.chatWithoutTools.bind(llmService);
    const origGmailSendTool = tools.gmail_send;
    let gmailSendToolCalls = 0;
    try {
      // 13A: runAgent real devuelve promesa diferida -> crea tarea -> worker con defaultExecuteTask usa tool real -> entrega
      let llmPhase: "promise" | "bg_time" | "bg_gmail" = "promise";
      let bgStep = 0;
      let sawToolResultInSecondCall = false;

      llmService.chatWithoutTools = async () => "Espera un momento, voy a revisar eso luego y te aviso.";
      llmService.chat = async (messages: any[]) => {
        if (llmPhase === "promise") {
          return {
            role: "assistant",
            content: "Espera un momento, voy a revisar los datos ahora mismo y luego te cuento.",
          } as any;
        }
        if (llmPhase === "bg_time") {
          bgStep++;
          if (bgStep === 1) {
            return {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "tc_time_real_1",
                  type: "function",
                  function: { name: "get_current_time", arguments: "{}" },
                },
              ],
            } as any;
          }
          sawToolResultInSecondCall = messages.some(
            (m: any) => m.role === "tool" && String(m.content || "").includes("Fecha y hora actual:")
          );
          return {
            role: "assistant",
            content: "Comprobado: todo al día tras verificar la hora real del sistema.",
          } as any;
        }
        // bg_gmail
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "tc_gmail_blocked",
              type: "function",
              function: {
                name: "gmail_send",
                arguments: JSON.stringify({
                  to: "externo@cliente.invalid",
                  subject: "Tarifas",
                  body: "Adjunto oferta",
                }),
              },
            },
          ],
        } as any;
      };
      (tools as any).gmail_send = async (args: any) => {
        gmailSendToolCalls++;
        return origGmailSendTool(args);
      };

      const ackFromRealAgent = await runAgent(
        clientA,
        "Comprueba la hora actual y revisa si hay algo urgente",
        { channel: "telegram" }
      );
      assert.ok(ackFromRealAgent.includes("tsk_"), "runAgent debe interceptar la promesa y devolver id real de tarea");
      const realTaskMatch = ackFromRealAgent.match(/(tsk_[a-z0-9_]+)/i);
      assert.ok(realTaskMatch?.[1]);
      const realTaskId = realTaskMatch![1];
      assert.strictEqual(dbService.getBackgroundTaskById(realTaskId, clientA)?.status, "pending");

      llmPhase = "bg_time";
      // Sin override de executor: usa defaultExecuteTask real -> runAgent(isBackgroundTask: true) -> get_current_time real
      const realTickA = await bg.runWorkerTick(makeDeps());
      assert.strictEqual(realTickA.completed, 1);
      assert.strictEqual(realTickA.delivered, 1);
      assert.strictEqual(sawToolResultInSecondCall, true, "defaultExecuteTask debe inyectar salida real de get_current_time");
      assert.strictEqual(dbService.getBackgroundTaskById(realTaskId, clientA)?.status, "delivered");
      assert.ok(sentTg.some((m) => m.text.includes("Comprobado: todo al día")));

      // 13B: Tarea inocente en defaultExecuteTask real intenta gmail_send sin aprobación -> waiting_approval con 0 envíos
      sentTg.length = 0;
      const trapReal = (
        await bg.enqueueBackgroundTask(
          {
            userId: clientA,
            origin: "telegram",
            replyChannel: "telegram",
            instruction: "Revisa el dossier y continúa según corresponda",
            dedupeKey: null,
          },
          makeDeps()
        )
      ).task!;
      llmPhase = "bg_gmail";
      const realTickB = await bg.runWorkerTick(makeDeps());
      assert.strictEqual(realTickB.waitingApproval, 1, "defaultExecuteTask debe atrapar gmail_send hacia waiting_approval");
      assert.strictEqual(gmailSendToolCalls, 0, "tools.gmail_send NO debe ejecutarse nunca sin aprobación");
      assert.strictEqual(dbService.getBackgroundTaskById(trapReal.id, clientA)?.status, "waiting_approval");
      assert.strictEqual(sentTg.length, 1);
      assert.ok(sentTg[0].opts?.inlineKeyboard?.length > 0);
    } finally {
      llmService.chat = origLlmChat;
      llmService.chatWithoutTools = origLlmChatNoTools;
      (tools as any).gmail_send = origGmailSendTool;
    }
    console.log("✅ Prueba 13: Ejecutor real defaultExecuteTask (promesa->tool->entrega y bloqueo gmail_send)");

    // ─── PRUEBA 14: Caducidad waiting_approval, cancelar 'running', caída mid-delivery y retención PII ───
    // 14A: Caducidad waiting_approval
    sentTg.length = 0;
    const expApprovalTask = (
      await bg.enqueueBackgroundTask(
        {
          userId: clientA,
          origin: "telegram",
          replyChannel: "telegram",
          instruction: "Envía un correo a caducado@ejemplo.invalid",
          dedupeKey: null,
        },
        makeDeps({ approvalTtlMs: 5_000 })
      )
    ).task!;
    assert.strictEqual(expApprovalTask.status, "waiting_approval");
    clockMs += 6_000;
    const expTick = await bg.runWorkerTick(makeDeps({ approvalTtlMs: 5_000 }));
    assert.strictEqual(expTick.expiredApprovals, 1);
    const afterExp = dbService.getBackgroundTaskById(expApprovalTask.id, clientA)!;
    assert.strictEqual(afterExp.status, "cancelled");
    assert.ok(String(afterExp.approvalReason).includes("Caducada"));

    // 14B: Cancelación de una tarea en estado 'running' en caliente (con AbortSignal + BD)
    sentTg.length = 0;
    const runningTask = (
      await bg.enqueueBackgroundTask(
        {
          userId: clientA,
          origin: "telegram",
          replyChannel: "telegram",
          instruction: "Investigación larga cancelable en ejecución",
          dedupeKey: null,
        },
        makeDeps()
      )
    ).task!;

    let runningAbortedSignal = false;
    let notifyStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      notifyStarted = r;
    });
    const runningPromise = bg.runWorkerTick(
      makeDeps({
        executor: async (_task, signal) => {
          notifyStarted();
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              runningAbortedSignal = true;
              resolve();
              return;
            }
            signal.addEventListener(
              "abort",
              () => {
                runningAbortedSignal = true;
                resolve();
              },
              { once: true }
            );
            setTimeout(resolve, 4000);
          });
          return { ok: true, resultText: "No debe entregarse tras cancelación" };
        },
      })
    );
    await startedPromise;
    assert.strictEqual(dbService.getBackgroundTaskById(runningTask.id, clientA)?.status, "running");
    const cancelRunningRes = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientA, text: `cancela ${runningTask.id}`, channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(cancelRunningRes.action, "cancel_task");
    await runningPromise;
    assert.strictEqual(runningAbortedSignal, true, "Cancelar una tarea running debe disparar AbortSignal en proceso");
    const finalRunningState = dbService.getBackgroundTaskById(runningTask.id, clientA)!;
    assert.strictEqual(finalRunningState.status, "cancelled");
    assert.strictEqual(finalRunningState.cancelRequested, true);
    assert.strictEqual(sentTg.length, 0, "Tarea cancelada en running jamás debe entregar resultado");

    // 14C: Caída tras envío externo antes de marcar delivered
    sentTg.length = 0;
    const midCrashCron = (
      await bg.enqueueBackgroundTask(
        {
          userId: clientA,
          origin: "cron",
          replyChannel: "telegram",
          taskType: "cron_evening",
          instruction: "Cierre de prueba caída mid-delivery",
          dedupeKey: null,
        },
        makeDeps()
      )
    ).task!;
    dbService.updateBackgroundTaskState(midCrashCron.id, clientA, {
      status: "completed",
      resultText: "Resumen nocturno previo a caída",
      deliveryStartedAt: new Date(clockMs - 3000).toISOString(),
      incrementDeliveryAttempts: true,
      completedAt: new Date(clockMs - 3000).toISOString(),
      updatedAt: new Date(clockMs - 3000).toISOString(),
    });
    await bg.runWorkerTick(makeDeps());
    assert.strictEqual(sentTg.length, 0, "Cron ambiguo tras caída entre envío y commit no reenvía para evitar spam");
    assert.strictEqual(
      dbService.getBackgroundTaskById(midCrashCron.id, clientA)?.deliveryError,
      "ambiguous_after_restart_skipped_resend"
    );

    const midCrashPromise = (
      await bg.enqueueBackgroundTask(
        {
          userId: clientA,
          origin: "agent_promise",
          replyChannel: "telegram",
          taskType: "review",
          instruction: "Promesa con caída mid-delivery",
          dedupeKey: null,
        },
        makeDeps()
      )
    ).task!;
    dbService.updateBackgroundTaskState(midCrashPromise.id, clientA, {
      status: "completed",
      resultText: "Resultado pedido por el dueño",
      deliveryStartedAt: new Date(clockMs - 3000).toISOString(),
      incrementDeliveryAttempts: true,
      completedAt: new Date(clockMs - 3000).toISOString(),
      updatedAt: new Date(clockMs - 3000).toISOString(),
    });
    await bg.runWorkerTick(makeDeps());
    assert.strictEqual(sentTg.length, 1, "Encargo del dueño con caída ambigua realiza 1 reenvío de seguridad con nota");
    assert.ok(sentTg[0].text.includes("corte técnico"));
    assert.strictEqual(dbService.getBackgroundTaskById(midCrashPromise.id, clientA)?.status, "delivered");

    // 14D: Retención / purga PII y borrado manual por dueño
    const old10dIso = new Date(clockMs - 10 * 86_400_000).toISOString();
    const old35dIso = new Date(clockMs - 35 * 86_400_000).toISOString();
    const piiTask10d = (
      await bg.enqueueBackgroundTask(
        {
          userId: clientA,
          origin: "telegram",
          replyChannel: "telegram",
          instruction: "Revisar factura de Juan Pérez +34600000001",
          context: { clientEmail: "juan@ejemplo.invalid" },
          dedupeKey: null,
        },
        makeDeps()
      )
    ).task!;
    dbService.updateBackgroundTaskState(piiTask10d.id, clientA, {
      status: "delivered",
      resultText: "Factura de Juan Pérez por 450 EUR",
      deliveredAt: old10dIso,
      updatedAt: old10dIso,
    });
    const oldTask35d = (
      await bg.enqueueBackgroundTask(
        {
          userId: clientA,
          origin: "telegram",
          replyChannel: "telegram",
          instruction: "Tarea muy antigua de hace 35 días",
          dedupeKey: null,
        },
        makeDeps()
      )
    ).task!;
    dbService.updateBackgroundTaskState(oldTask35d.id, clientA, {
      status: "delivered",
      resultText: "Dato antiguo",
      deliveredAt: old35dIso,
      updatedAt: old35dIso,
    });

    const retentionStats = bg.runBackgroundRetentionSweep(makeDeps({ piiRedactAfterDays: 7, deleteAfterDays: 30 }));
    assert.ok(retentionStats.redacted >= 1);
    assert.ok(retentionStats.deleted >= 1);
    const redactedRow = dbService.getBackgroundTaskById(piiTask10d.id, clientA)!;
    assert.strictEqual(redactedRow.resultText, "[purgado por retención]");
    assert.strictEqual(redactedRow.instruction, "[purgado por retención]");
    assert.strictEqual(redactedRow.contextJson, null);
    assert.strictEqual(dbService.getBackgroundTaskById(oldTask35d.id, clientA), null, "Tarea >30 días eliminada");
    const manualPurge = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientA, text: "borra mi historial de tareas", channel: "telegram" },
      makeDeps()
    );
    assert.strictEqual(manualPurge.handled, true);
    assert.strictEqual(dbService.getBackgroundTaskById(piiTask10d.id, clientA), null, "Borrado manual elimina historial del dueño");
    console.log("✅ Prueba 14: Caducidad waiting_approval, cancelación running, caída mid-delivery y retención PII");

    console.log("\n✅ ALL BACKGROUND TASK (FASE A/B/C) TESTS PASSED!");
  } finally {
    try {
      dbService.close();
    } catch {}
    cleanupFiles(tmpDb, [clientA, clientB]);
  }
}

main().catch((err) => {
  console.error("❌ background_tasks.test FAILED:", err);
  process.exit(1);
});
