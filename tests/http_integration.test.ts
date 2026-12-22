import assert from "assert";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

const tmpDb = path.join(os.tmpdir(), `silvania_http_int_${Date.now()}.db`);
process.env.DB_PATH = process.env.DB_PATH || tmpDb;
process.env.USE_FIREBASE = "false";
process.env.SILVANIA_HTTP_TEST_MODE = "true";
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "http_test_bot_token_1234567890";
process.env.UNIPILE_STATE_SECRET = process.env.UNIPILE_STATE_SECRET || "http_test_unipile_state_secret";
process.env.OAUTH_STATE_SECRET = process.env.OAUTH_STATE_SECRET || "http_test_oauth_state_secret";
const WEBHOOK_SECRET = "http_test_unipile_webhook_secret_xyz";
process.env.UNIPILE_WEBHOOK_SECRET = WEBHOOK_SECRET;
process.env.PUBLIC_URL = "";
process.env.OPENROUTER_API_KEY = "";
process.env.GROQ_API_KEY = "";
process.env.ELEVENLABS_API_KEY = "";

async function main() {
  const { app } = await import("../src/index.js");
  const { dbService } = await import("../src/database/db.js");
  const unipile = await import("../src/services/unipileService.js");
  const pilotWidgets = await import("../src/config/pilotWidgets.js");
  const { userWorkspaceProfile } = await import("../src/services/userWorkspaceProfile.js");
  const { voiceService } = await import("../src/services/voice.js");
  const origTts = voiceService.textToSpeech;
  voiceService.textToSpeech = async () => [];

  const tempClientIds = [880101, 880102, 880103];
  const cleanupDirs = () => {
    for (const cid of tempClientIds) {
      const dir = path.join(process.cwd(), "data", `user_${cid}`);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  await dbService.setUserEmail(880101, "clientea@test.invalid");
  await dbService.createOrUpdateSubscription(880101, "active", "cus_a1", "sub_a1", null, "pro_setter");
  userWorkspaceProfile.updateProfile(
    880101,
    { nombreMarca: "Dental Alpha", sectorActividad: "Odontología", queOfrece: "Revisiones Alpha" },
    { syncDrive: false }
  );

  await dbService.setUserEmail(880102, "clienteb@test.invalid");
  await dbService.createOrUpdateSubscription(880102, "active", "cus_b1", "sub_b1", null, "coreagent");
  userWorkspaceProfile.updateProfile(
    880102,
    { nombreMarca: "Taller Beta", queOfrece: "Frenos Beta" },
    { syncDrive: false }
  );

  await dbService.setUserEmail(880103, "clientec@test.invalid");
  await dbService.createOrUpdateSubscription(880103, "active", "cus_c1", "sub_c1", null, "suite");
  userWorkspaceProfile.updateProfile(
    880103,
    { nombreMarca: "Estética Gamma", queOfrece: "Tratamiento Gamma" },
    { syncDrive: false }
  );
  await dbService.saveDriveFolder(880103, "widget:ENABLED", "false");

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    console.log("🌐 [HTTP-1] Probando /api/unipile/webhook fail-closed, cabeceras, bloqueo ?secret=/?userId= y QR HMAC...");
    const rNoHdr = await fetch(`${baseUrl}/api/unipile/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "message_received", account_id: "acc_x", chat_id: "c1", message: "hola", account_type: "WHATSAPP" }),
    });
    assert.strictEqual(rNoHdr.status, 401, "POST forjado sin cabecera debe devolver 401");

    const rQuerySec = await fetch(`${baseUrl}/api/unipile/webhook?secret=${encodeURIComponent(WEBHOOK_SECRET)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "message_received", account_id: "acc_x", chat_id: "c1", message: "hola", account_type: "WHATSAPP" }),
    });
    assert.strictEqual(rQuerySec.status, 401, "Secreto en URL ?secret= debe rechazarse con 401");

    const rBadHdr = await fetch(`${baseUrl}/api/unipile/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Unipile-Auth": "wrong_secret" },
      body: JSON.stringify({ event: "message_received", account_id: "acc_x", chat_id: "c1", message: "hola", account_type: "WHATSAPP" }),
    });
    assert.strictEqual(rBadHdr.status, 401);

    delete process.env.UNIPILE_WEBHOOK_SECRET;
    const rEmptyEnv = await fetch(`${baseUrl}/api/unipile/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Unipile-Auth": WEBHOOK_SECRET },
      body: JSON.stringify({ event: "message_received", account_id: "acc_x", chat_id: "c1", message: "hola", account_type: "WHATSAPP" }),
    });
    assert.strictEqual(rEmptyEnv.status, 401, "Sin UNIPILE_WEBHOOK_SECRET debe fallar cerrado (401)");
    process.env.UNIPILE_WEBHOOK_SECRET = WEBHOOK_SECRET;

    // 1.5 Sin account_id + intento ?userId=<admin> incluso con cabecera válida -> unmapped_account
    const rMissingAcc = await fetch(`${baseUrl}/api/unipile/webhook?userId=1572946817`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Unipile-Auth": WEBHOOK_SECRET },
      body: JSON.stringify({ event: "message_received", chat_id: "c_lead_1", message: "hola", account_type: "WHATSAPP" }),
    });
    assert.strictEqual(rMissingAcc.status, 200);
    const bodyMissingAcc: any = await rMissingAcc.json();
    assert.strictEqual(bodyMissingAcc.ignored, true);
    assert.strictEqual(bodyMissingAcc.reason, "unmapped_account");

    // 1.5b account_id no mapeado + intento ?userId=<admin> con cabecera válida -> también unmapped_account (override eliminado)
    const rUnmappedAdminOverride = await fetch(`${baseUrl}/api/unipile/webhook?userId=1572946817`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Unipile-Auth": WEBHOOK_SECRET },
      body: JSON.stringify({ event: "message_received", account_id: "acc_unmapped_999", chat_id: "c_lead_2", message: "hola", account_type: "WHATSAPP" }),
    });
    assert.strictEqual(rUnmappedAdminOverride.status, 200);
    const bodyUnmappedAdmin: any = await rUnmappedAdminOverride.json();
    assert.strictEqual(bodyUnmappedAdmin.ignored, true);
    assert.strictEqual(bodyUnmappedAdmin.reason, "unmapped_account");
    assert.strictEqual(dbService.getUserIdByUnipileAccount("acc_unmapped_999"), null, "No debe auto-mapear cuenta por ?userId=");

    // 1.6 Callback QR Hosted Auth válido (sin Unipile-Auth, autenticado por HMAC) -> vinculado; manipulado -> 401; hijack -> 403
    const qrBind = unipile.generateUnipileBindName(880101, "WHATSAPP");
    const rQrValid = await fetch(`${baseUrl}/api/unipile/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "CREATION_SUCCESS", account_id: "acc_http_qr_1", name: qrBind, account_type: "WHATSAPP" }),
    });
    assert.strictEqual(rQrValid.status, 200);
    const qrBody: any = await rQrValid.json();
    assert.strictEqual(qrBody.event, "account_linked");
    assert.strictEqual(dbService.getUserIdByUnipileAccount("acc_http_qr_1"), 880101);

    // 1.6b ?userId=<admin> sobre cuenta YA mapeada a Cliente A (880101) -> no cambia identidad ni escala a admin
    const rMappedIdentityCheck = await fetch(`${baseUrl}/api/unipile/webhook?userId=1572946817`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Unipile-Auth": WEBHOOK_SECRET },
      body: JSON.stringify({
        event: "message_received",
        account_id: "acc_http_qr_1",
        chat_id: "c_lead_identity_test",
        sender: { attendee_name: "Lead Prueba" },
        message: "Quiero info de precios",
        account_type: "WHATSAPP",
      }),
    });
    assert.strictEqual(rMappedIdentityCheck.status, 200);
    const bodyMappedOverride: any = await rMappedIdentityCheck.json();
    assert.strictEqual(bodyMappedOverride.userId, 880101, "Respuesta debe confirmar userId mapeado (Cliente A)");
    assert.strictEqual(dbService.getUserIdByUnipileAccount("acc_http_qr_1"), 880101);
    const evAfterOverride = dbService.getAnalyticsEventsForExport("today").filter((e) => e.eventType === "unipile_lead_inbound");
    assert.ok(evAfterOverride.some((e) => e.actorId === "tg:880101"), "Evento debe asociarse al dueño real mapeado (Cliente A)");
    assert.ok(!evAfterOverride.some((e) => String(e.actorId).includes("1572946817")), "El parámetro ?userId=<admin> jamás debe cambiar la identidad");

    const rQrBad = await fetch(`${baseUrl}/api/unipile/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "CREATION_SUCCESS", account_id: "acc_http_qr_bad", name: "tg:880101:WHATSAPP:deadbeef0000" }),
    });
    assert.strictEqual(rQrBad.status, 401);

    const qrBindOther = unipile.generateUnipileBindName(880103, "WHATSAPP");
    const rQrHijack = await fetch(`${baseUrl}/api/unipile/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "CREATION_SUCCESS", account_id: "acc_http_qr_1", name: qrBindOther, account_type: "WHATSAPP" }),
    });
    assert.strictEqual(rQrHijack.status, 403, "No debe permitir reasignar accountId activo a otro usuario");

    // 1.7 Desconexión forjada sin cabecera -> 401 (no cambia estado)
    const rDiscForged = await fetch(`${baseUrl}/api/unipile/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account_id: "acc_http_qr_1", status: "CREDENTIALS", account_type: "WHATSAPP" }),
    });
    assert.strictEqual(rDiscForged.status, 401);
    assert.strictEqual(dbService.getUserIdByUnipileAccount("acc_http_qr_1"), 880101, "Cuenta sigue activa tras POST forjado");

    console.log("🌐 [HTTP-2] Probando autorización y aislamiento de widgets por HTTP real...");
    const rU = await fetch(`${baseUrl}/api/widget/slots?agentId=u_1572946817`);
    assert.strictEqual(rU.status, 404);

    assert.strictEqual((await fetch(`${baseUrl}/api/widget/slots?agentId=cli_1572946817`)).status, 403);
    assert.strictEqual(
      (await fetch(`${baseUrl}/api/widget/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: "cli_1572946817", message: "hola" }),
      })).status,
      403
    );
    assert.strictEqual(
      (await fetch(`${baseUrl}/api/widget/book`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: "cli_1572946817", name: "Ana", email: "ana@test.invalid", slotStart: "2026-12-23T10:30:00+01:00" }),
      })).status,
      403
    );

    const rClientA = await fetch(`${baseUrl}/api/widget/slots?agentId=cli_880101&count=2`);
    assert.strictEqual(rClientA.status, 200);
    const bodyClientA: any = await rClientA.json();
    assert.strictEqual(bodyClientA.agentId, "cli_880101");

    const rClientAChat = await fetch(`${baseUrl}/api/widget/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "cli_880101", message: "Hola", sessionId: "sess_client_a_1" }),
    });
    assert.strictEqual(rClientAChat.status, 200);
    const bodyChatA: any = await rClientAChat.json();
    assert.ok(String(bodyChatA.replyText).includes("Dental Alpha"), "Debe usar perfil de Cliente A");
    assert.ok(!String(bodyChatA.replyText).includes("Gamma") && !String(bodyChatA.replyText).includes("Beta"));

    assert.strictEqual((await fetch(`${baseUrl}/api/widget/slots?agentId=cli_880102`)).status, 403);
    assert.strictEqual((await fetch(`${baseUrl}/api/widget/slots?agentId=cli_880103`)).status, 403);

    const snippetA = pilotWidgets.buildClientWidgetEmbedSnippet({ baseUrl, userId: 880101, brandName: "Dental Alpha" });
    const tokenA = snippetA.match(/data-widget-token="([^"]+)"/)?.[1] || "";
    assert.ok(tokenA);
    assert.strictEqual((await fetch(`${baseUrl}/api/widget/slots?agentId=cli_880103&widgetToken=${encodeURIComponent(tokenA)}`)).status, 403);

    console.log("🎭 [HTTP-3] Probando 4 demos públicas en slots/chat/book, manipulación de parámetros y aislamiento de sesión...");
    for (const demoId of ["demo-reformas", "demo-taller", "demo-clinica-dental", "demo-estetica"]) {
      const rSlots = await fetch(`${baseUrl}/api/widget/slots?agentId=${demoId}&simulated=false&mode=real&verifiedWithCalendar=true`);
      assert.strictEqual(rSlots.status, 200);
      const dSlots: any = await rSlots.json();
      assert.strictEqual(dSlots.simulated, true, `${demoId} /slots debe responder simulated=true`);
      assert.strictEqual(dSlots.verifiedWithCalendar, false, `${demoId} no debe consultar Calendar real`);
      assert.ok(Array.isArray(dSlots.slots) && dSlots.slots.length === 4);

      const rChat = await fetch(`${baseUrl}/api/widget/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId: demoId,
          message: "Hola quiero presupuesto",
          sessionId: `sess_${demoId}_alpha`,
          simulated: false,
          isPublicDemo: false,
          isPilotClient: false,
          mode: "real",
          calendarOwnerUserId: 1572946817,
        }),
      });
      assert.strictEqual(rChat.status, 200);
      const dChat: any = await rChat.json();
      assert.strictEqual(dChat.simulated, true, `${demoId} /chat debe imponer simulated=true en servidor`);

      const rBook = await fetch(`${baseUrl}/api/widget/book`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId: demoId,
          name: "Visitante Demo",
          email: "visitante@demo.invalid",
          slotStart: dSlots.slots[0].start,
          slotLabel: dSlots.slots[0].label,
          sessionId: `sess_${demoId}_alpha`,
          simulated: false,
          mode: "real",
        }),
      });
      assert.strictEqual(rBook.status, 200);
      const dBook: any = await rBook.json();
      assert.strictEqual(dBook.simulated, true, `${demoId} /book debe forzar simulated=true`);
      assert.ok(String(dBook.replyText).includes("[Simulación Demo]"));
      assert.strictEqual("sheetLink" in dBook, false);
      assert.strictEqual("eventLink" in dBook, false);
      assert.strictEqual("meetLink" in dBook, false);
      assert.strictEqual("calendarResult" in dBook, false);
    }

    const exported = dbService.getAnalyticsEventsForExport("today");
    const bookEvents = exported.filter((e) => e.eventType === "web_booking_completed");
    assert.strictEqual(bookEvents.length, 4);
    for (const ev of bookEvents) {
      assert.ok(!String(ev.metadata || "").includes("Visitante Demo"), "analytics_events no debe guardar nombre de lead");
      assert.ok(!String(ev.metadata || "").includes("visitante@demo.invalid"), "analytics_events no debe guardar email de lead");
    }

    const rSessA = await fetch(`${baseUrl}/api/widget/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "demo-reformas", message: "Mi código secreto es XYZ-991", sessionId: "sess_iso_alpha" }),
    });
    assert.strictEqual(rSessA.status, 200);
    const rSessB = await fetch(`${baseUrl}/api/widget/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "demo-reformas", message: "Hola", sessionId: "sess_iso_beta" }),
    });
    assert.strictEqual(rSessB.status, 200);
    const dSessB: any = await rSessB.json();
    assert.ok(!String(dSessB.replyText).includes("XYZ-991"), "Sesión B no debe recibir estado de sesión A");

    const rXss = await fetch(`${baseUrl}/api/widget/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "demo-taller", message: "<script>alert(1)</script>" }),
    });
    assert.strictEqual(rXss.status, 400);

    const rOpen = await fetch(`${baseUrl}/api/widget/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "demo-estetica", sessionId: "sess_iso_beta" }),
    });
    assert.strictEqual(rOpen.status, 200);

    const rSttBad = await fetch(`${baseUrl}/api/widget/stt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ audioBase64: "" }),
    });
    assert.strictEqual(rSttBad.status, 400);

    const rArrTamper = await fetch(`${baseUrl}/api/widget/slots?agentId=demo-reformas&agentId=cli_880101`);
    assert.strictEqual(rArrTamper.status, 404);

    for (const demoPath of ["/demo/reformas", "/demo/taller", "/demo/clinica-dental", "/demo/estetica"]) {
      const rPage = await fetch(`${baseUrl}${demoPath}`);
      assert.strictEqual(rPage.status, 200, `${demoPath} debe responder 200`);
    }

    console.log("✅ TODAS LAS PRUEBAS HTTP INTEGRALES LOCALES PASARON AL 100%!");
  } finally {
    voiceService.textToSpeech = origTts;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanupDirs();
    dbService.close();
    try { fs.unlinkSync(tmpDb); } catch {}
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("❌ HTTP INTEGRATION TEST FAILED:", err);
  process.exit(1);
});
