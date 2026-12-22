import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";

const tmpDb = path.join(os.tmpdir(), `silvania_fase0a_${Date.now()}.db`);
process.env.DB_PATH = process.env.DB_PATH || tmpDb;
process.env.USE_FIREBASE = "false";
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "fase0a_test_bot_token_1234567890";
process.env.UNIPILE_STATE_SECRET = process.env.UNIPILE_STATE_SECRET || "fase0a_unipile_state_secret_abcdef";

async function main() {
  const { dbService } = await import("../src/database/db.js");
  const unipile = await import("../src/services/unipileService.js");
  const pilotWidgets = await import("../src/config/pilotWidgets.js");
  const calendarSlots = await import("../src/tools/calendarSlots.js");
  const { userWorkspaceProfile } = await import("../src/services/userWorkspaceProfile.js");

  const tempClientIds = [777001, 777002, 777003, 777004];
  const cleanupTempDirs = () => {
    for (const cid of tempClientIds) {
      const dir = path.join(process.cwd(), "data", `user_${cid}`);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  try {
    console.log("🔐 [0A-1] Probando política fail-closed de webhook Unipile + Unipile-Auth + QR HMAC...");
    // 1A: Sin UNIPILE_WEBHOOK_SECRET configurado -> fail-closed obligatorio (401 + sin runAgent)
    const policyNoSecret = unipile.evaluateUnipileWebhookPolicy({
      headers: {},
      envSecret: "",
    });
    assert.strictEqual(policyNoSecret.secretConfigured, false);
    assert.strictEqual(policyNoSecret.allowPrivilegedOwner, false, "Sin secreto jamás debe permitir modo dueño / runAgent");
    assert.strictEqual(policyNoSecret.rejectWith401, true, "Sin secreto debe aplicar fail-closed (401) en mensajería y desconexión");
    assert.strictEqual("allowAdminQueryOverride" in policyNoSecret, false, "Override por ?userId= eliminado del todo");

    const configuredSecret = "super_secret_unipile_auth_987654";
    // Rechazar secreto aunque se pase como header ausente o incorrecto
    assert.strictEqual(
      unipile.isValidUnipileWebhookSecret({}, configuredSecret, { failClosedWhenMissingSecret: true }),
      false
    );

    // Con UNIPILE_WEBHOOK_SECRET configurado -> POST sin cabecera o cabecera errónea = 401
    const policyMissingHeader = unipile.evaluateUnipileWebhookPolicy({
      headers: {},
      envSecret: configuredSecret,
    });
    assert.strictEqual(policyMissingHeader.rejectWith401, true, "POST sin cabecera -> 401");
    assert.strictEqual(policyMissingHeader.allowPrivilegedOwner, false);

    const policyWrongHeader = unipile.evaluateUnipileWebhookPolicy({
      headers: { "unipile-auth": "wrong_secret_123" },
      envSecret: configuredSecret,
    });
    assert.strictEqual(policyWrongHeader.rejectWith401, true, "POST con cabecera Unipile-Auth errónea -> 401");
    assert.strictEqual(policyWrongHeader.allowPrivilegedOwner, false);

    // Con cabecera Unipile-Auth válida -> permitido (dueño y leads legítimos)
    const policyValidHeader = unipile.evaluateUnipileWebhookPolicy({
      headers: { "unipile-auth": configuredSecret },
      envSecret: configuredSecret,
    });
    assert.strictEqual(policyValidHeader.rejectWith401, false);
    assert.strictEqual(policyValidHeader.allowPrivilegedOwner, true);

    // parseWebhookPayload jamás rellena accountId desde process.env si falta en payload
    const prevEnvAcc = process.env.UNIPILE_ACCOUNT_ID;
    process.env.UNIPILE_ACCOUNT_ID = "acc_env_should_never_leak";
    try {
      const noAccParsed = unipile.unipileService.parseWebhookPayload({
        event: "message_received",
        chat_id: "c_no_acc",
        message: "hola",
        account_type: "WHATSAPP",
      });
      assert.ok(noAccParsed);
      assert.strictEqual(noAccParsed!.accountId, undefined, "Falta de account_id no debe inyectar UNIPILE_ACCOUNT_ID");
    } finally {
      if (prevEnvAcc === undefined) delete process.env.UNIPILE_ACCOUNT_ID;
      else process.env.UNIPILE_ACCOUNT_ID = prevEnvAcc;
    }

    // Callback Hosted Auth QR: HMAC independiente válido vs inválido
    const validBindName = unipile.generateUnipileBindName(900777, "WHATSAPP");
    const validQrEv = unipile.unipileService.parseHostedAuthCallback({
      status: "CREATION_SUCCESS",
      account_id: "acc_qr_valid_1",
      name: validBindName,
      account_type: "WHATSAPP",
    });
    assert.ok(validQrEv && validQrEv.userId === 900777 && validQrEv.accountId === "acc_qr_valid_1");

    const forgedQrEv = unipile.unipileService.parseHostedAuthCallback({
      status: "CREATION_SUCCESS",
      account_id: "acc_qr_forged",
      name: "tg:1572946817:WHATSAPP:000000000000",
    });
    assert.strictEqual(forgedQrEv, null, "Callback QR con HMAC falso debe rechazarse");

    const hijackedMsgAsQr = unipile.unipileService.parseHostedAuthCallback({
      status: "CREATION_SUCCESS",
      account_id: "acc_qr_valid_1",
      name: validBindName,
      chat_id: "34600000000@s.whatsapp.net",
      message: "hola",
    });
    assert.strictEqual(hijackedMsgAsQr, null, "Evento con chat_id/message no puede hacerse pasar por callback QR");

    // Verificación estructural en src/index.ts de fail-closed, eliminación completa de ?userId= y SILVANIA_HTTP_TEST_MODE apagado por defecto
    const indexWebhookSrc = fs.readFileSync(path.join(process.cwd(), "src", "index.ts"), "utf8");
    const whStart = indexWebhookSrc.indexOf('app.post("/api/unipile/webhook"');
    const whEnd = indexWebhookSrc.indexOf("// CORS para Widget Web", whStart);
    assert.ok(whStart > 0 && whEnd > whStart);
    const whHandlerSrc = indexWebhookSrc.slice(whStart, whEnd);
    assert.ok(whHandlerSrc.includes("evaluateUnipileWebhookPolicy"), "Webhook Unipile debe usar evaluateUnipileWebhookPolicy");
    assert.ok(whHandlerSrc.includes("if (!whPolicy.allowPrivilegedOwner)"), "Debe bloquear isOwnerWa/runAgent si secreto falta o no valida");
    assert.ok(!whHandlerSrc.includes("req.query.userId"), "Webhook Unipile no debe leer ni aceptar ?userId=");
    assert.ok(!whHandlerSrc.includes("allowAdminQueryOverride"), "No debe existir override por query en webhook");
    assert.ok(!whHandlerSrc.includes("if (!targetUserId && !parsed.accountId)"), "No debe existir fallback a admin cuando falta account_id");
    assert.ok(whHandlerSrc.includes("existingOwner !== hostedEv.userId"), "Callback QR no debe sobrescribir cuenta de otro usuario");

    assert.ok(
      indexWebhookSrc.includes('const IS_HTTP_TEST_MODE = process.env.SILVANIA_HTTP_TEST_MODE === "true";'),
      "SILVANIA_HTTP_TEST_MODE debe estar apagado salvo valor explícito true"
    );
    assert.ok(
      indexWebhookSrc.includes("if (!IS_HTTP_TEST_MODE)") && indexWebhookSrc.includes("bot.start()"),
      "En producción normal (!IS_HTTP_TEST_MODE) deben ejecutarse arranque de bot y crons"
    );

    // ensureWebhookRegistered: envía cabecera Unipile-Auth y actualiza webhook antiguo sin cabecera
    const origFetch = globalThis.fetch;
    const origDsn = process.env.UNIPILE_DSN;
    const origKey = process.env.UNIPILE_API_KEY;
    const fetchCalls: Array<{ method: string; url: string; body?: any }> = [];
    process.env.UNIPILE_DSN = "https://api.unipile.test";
    process.env.UNIPILE_API_KEY = "test_key_only";
    (globalThis as any).fetch = async (url: string, init?: any) => {
      const method = (init?.method || "GET").toUpperCase();
      const body = init?.body ? JSON.parse(init.body) : undefined;
      fetchCalls.push({ method, url, body });
      if (method === "GET" && url.endsWith("/api/v1/webhooks")) {
        return new Response(
          JSON.stringify({
            items: [
              { id: "wh_old_msg", source: "messaging", request_url: "https://silvania.ai/api/unipile/webhook", headers: [] },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ object: "Webhook", id: "wh_new" }), { status: 201 });
    };
    try {
      const regRes = await unipile.unipileService.ensureWebhookRegistered("https://silvania.ai/api/unipile/webhook", {
        webhookSecret: configuredSecret,
      });
      assert.strictEqual(regRes.ok, true);
      assert.strictEqual(regRes.hasAuthHeaders, true);
      assert.deepStrictEqual(regRes.updated, ["messaging"], "Webhook sin cabecera debe recrearse con Unipile-Auth");
      assert.deepStrictEqual(regRes.created, ["account_status"]);
      const deletedOld = fetchCalls.some((c) => c.method === "DELETE" && c.url.includes("wh_old_msg"));
      assert.strictEqual(deletedOld, true);
      const createdPosts = fetchCalls.filter((c) => c.method === "POST");
      assert.strictEqual(createdPosts.length, 2);
      for (const p of createdPosts) {
        const hasAuthHdr = p.body?.headers?.some((h: any) => h.key === "Unipile-Auth" && h.value === configuredSecret);
        assert.strictEqual(hasAuthHdr, true, "Cada webhook registrado debe incluir Unipile-Auth");
      }
    } finally {
      globalThis.fetch = origFetch;
      if (origDsn === undefined) delete process.env.UNIPILE_DSN; else process.env.UNIPILE_DSN = origDsn;
      if (origKey === undefined) delete process.env.UNIPILE_API_KEY; else process.env.UNIPILE_API_KEY = origKey;
    }

    console.log("🛡️ [0A-2] Probando autorización de widgets y aislamiento entre clientes...");
    assert.strictEqual(pilotWidgets.isExplicitWidgetAgentIdKnown("u_1572946817"), false, "El atajo u_<id> debe quedar desactivado");
    assert.strictEqual(pilotWidgets.isExplicitWidgetAgentIdKnown("u_777001"), false);
    assert.strictEqual(pilotWidgets.isExplicitWidgetAgentIdKnown("cli_1572946817"), true);

    const founderPilot = pilotWidgets.resolvePilotWidgetProfile("cli_1572946817", 1572946817);
    const founderAuthz = await pilotWidgets.authorizeWidgetProfileAccess(founderPilot, "");
    assert.strictEqual(founderAuthz.allowed, false);
    assert.strictEqual(founderAuthz.statusCode, 403);
    assert.strictEqual(founderAuthz.reason, "founder_profile_blocked_public");

    const unprovisionedPilot = pilotWidgets.resolvePilotWidgetProfile("cli_888999000", 1572946817);
    const unprovAuthz = await pilotWidgets.authorizeWidgetProfileAccess(unprovisionedPilot, "");
    assert.strictEqual(unprovAuthz.allowed, false);
    assert.strictEqual(unprovAuthz.reason, "account_not_found");

    await dbService.setUserEmail(777001, "cliente_a@example.test");
    await dbService.createOrUpdateSubscription(777001, "active", "cus_a", "sub_a", null, "pro_setter");
    userWorkspaceProfile.updateProfile(777001, { nombreMarca: "Clínica Alpha", sectorActividad: "Odontología", queOfrece: "Implantes Alpha" }, { syncDrive: false });

    await dbService.setUserEmail(777002, "cliente_b@example.test");
    await dbService.createOrUpdateSubscription(777002, "active", "cus_b", "sub_b", null, "coreagent");
    userWorkspaceProfile.updateProfile(777002, { nombreMarca: "Taller Beta", queOfrece: "Frenos Beta" }, { syncDrive: false });

    await dbService.setUserEmail(777003, "cliente_c@example.test");
    await dbService.createOrUpdateSubscription(777003, "active", "cus_c", "sub_c", null, "suite");
    userWorkspaceProfile.updateProfile(777003, { nombreMarca: "Estética Gamma", sectorActividad: "Estética", queOfrece: "Láser Gamma" }, { syncDrive: false });

    await dbService.setUserEmail(777004, "cliente_d@example.test");
    await dbService.createOrUpdateSubscription(777004, "active", "cus_d", "sub_d", null, "pro_setter");

    const pilotA = pilotWidgets.resolvePilotWidgetProfile("cli_777001", 1572946817);
    const pilotB = pilotWidgets.resolvePilotWidgetProfile("cli_777002", 1572946817);
    const pilotC = pilotWidgets.resolvePilotWidgetProfile("cli_777003", 1572946817);
    const pilotD = pilotWidgets.resolvePilotWidgetProfile("cli_777004", 1572946817);

    const authA_legacy = await pilotWidgets.authorizeWidgetProfileAccess(pilotA, "");
    assert.strictEqual(authA_legacy.allowed, true);
    assert.strictEqual(authA_legacy.mode, "pilot_client");

    const snippetA = pilotWidgets.buildClientWidgetEmbedSnippet({ baseUrl: "https://silvania.ai", userId: 777001, brandName: "Clínica Alpha" });
    const tokMatch = snippetA.match(/data-widget-token="([^"]+)"/);
    assert.ok(tokMatch?.[1], "Snippet nuevo debe incluir data-widget-token anti-manipulación");
    const authA_token = await pilotWidgets.authorizeWidgetProfileAccess(pilotA, tokMatch![1], { requireToken: true });
    assert.strictEqual(authA_token.allowed, true);

    const crossTokenAttempt = await pilotWidgets.authorizeWidgetProfileAccess(pilotC, tokMatch![1]);
    assert.strictEqual(crossTokenAttempt.allowed, false);
    assert.strictEqual(crossTokenAttempt.reason, "invalid_widget_token");

    const authB = await pilotWidgets.authorizeWidgetProfileAccess(pilotB, "");
    assert.strictEqual(authB.allowed, false);
    assert.strictEqual(authB.reason, "plan_inactive");

    const authD = await pilotWidgets.authorizeWidgetProfileAccess(pilotD, "");
    assert.strictEqual(authD.allowed, false);
    assert.strictEqual(authD.reason, "widget_not_enabled");

    await dbService.saveDriveFolder(777001, "widget:ENABLED", "false");
    const authA_disabled = await pilotWidgets.authorizeWidgetProfileAccess(pilotA, "");
    assert.strictEqual(authA_disabled.allowed, false);
    assert.strictEqual(authA_disabled.reason, "widget_disabled");

    const dummySlots = { primaryStart: "2026-12-23T10:30:00+01:00", primaryLabel: "miércoles 10:30", secondaryStart: "2026-12-24T16:30:00+01:00", secondaryLabel: "jueves 16:30" };
    const promptA = pilotA.buildSystemPrompt(dummySlots, "web");
    const promptC = pilotC.buildSystemPrompt(dummySlots, "web");
    assert.ok(promptA.includes("Clínica Alpha") && promptA.includes("Implantes Alpha"));
    assert.ok(!promptA.includes("Estética Gamma") && !promptA.includes("Láser Gamma"));
    assert.ok(promptC.includes("Estética Gamma") && !promptC.includes("Clínica Alpha"));

    console.log("📅 [0A-3] Probando eliminación de conflictingSummary en prompt público de Calendar...");
    const nowRef = new Date("2026-12-22T09:00:00+01:00");
    const busyState = await calendarSlots.resolveWidgetBookingState(777001, {
      userMessage: "Quiero cita mañana a las 10:30",
      now: nowRef,
      eventsOverride: [
        {
          summary: "Reunión confidencial Inspección Hacienda Dr. López",
          start: { dateTime: "2026-12-23T10:30:00+01:00" },
          end: { dateTime: "2026-12-23T11:30:00+01:00" },
        },
      ],
    });
    assert.strictEqual(busyState.requestedSlotStatus, "exact_busy");
    assert.ok(
      !String(busyState.unavailableReason || "").includes("Hacienda") &&
      !String(busyState.unavailableReason || "").includes("López") &&
      !String(busyState.unavailableReason || "").includes("confidencial"),
      "unavailableReason jamás debe filtrar títulos de eventos privados del dueño"
    );

    console.log("🎭 [0A-4] Probando aislamiento y simulación en las 4 demos públicas (/demo/*)...");
    for (const demoId of ["demo-reformas", "demo-taller", "demo-clinica-dental", "demo-estetica"]) {
      const dp = pilotWidgets.resolvePilotWidgetProfile(demoId, 1572946817);
      assert.strictEqual(dp.isPublicDemo, true, `${demoId} debe marcarse isPublicDemo=true`);
      const dpAuth = await pilotWidgets.authorizeWidgetProfileAccess(dp, "");
      assert.strictEqual(dpAuth.allowed, true);
      assert.strictEqual(dpAuth.mode, "public_demo");

      const simSlots = await calendarSlots.calendarFindFreeSlots(0, {
        count: 4,
        durationMinutes: 30,
        daysAhead: 10,
        allowSameDay: false,
        preferDifferentDays: true,
        now: nowRef,
        eventsOverride: [],
      });
      assert.strictEqual(simSlots.slots.length, 4, `${demoId} debe generar 4 huecos simulados coherentes`);
      const conf = dp.buildBookingConfirmation("Carlos Prueba", "carlos@test.invalid", simSlots.slots[0].label);
      assert.ok(conf.includes("[Simulación Demo]"), `${demoId} debe etiquetar confirmación como simulación`);
    }

    const indexSrc = fs.readFileSync(path.join(process.cwd(), "src", "index.ts"), "utf8");
    const bookIdx = indexSrc.indexOf('app.post("/api/widget/book"');
    const bookBlockEnd = indexSrc.indexOf('app.get("/success"', bookIdx);
    assert.ok(bookIdx > 0 && bookBlockEnd > bookIdx);
    const bookHandlerSrc = indexSrc.slice(bookIdx, bookBlockEnd);
    const publicJsonReturn = bookHandlerSrc.slice(bookHandlerSrc.lastIndexOf("return res.json("));
    assert.ok(!publicJsonReturn.includes("sheetLink"), "Respuesta pública /api/widget/book no debe incluir sheetLink");
    assert.ok(!publicJsonReturn.includes("eventLink"), "Respuesta pública /api/widget/book no debe incluir eventLink");
    assert.ok(!publicJsonReturn.includes("calendarResult"), "Respuesta pública /api/widget/book no debe incluir calendarResult");
    assert.ok(bookHandlerSrc.includes("if (pilot.isPublicDemo)"), "Contención inmediata debe cortar antes de Calendar/Sheets/Telegram reales");

    console.log("✅ TODOS LOS TESTS DE FASE 0A PASARON SIN FALLOS!");
  } finally {
    cleanupTempDirs();
    dbService.close();
    try { fs.unlinkSync(tmpDb); } catch {}
  }
}

main().catch((err) => {
  console.error("❌ FASE 0A TEST FAILED:", err);
  process.exit(1);
});
