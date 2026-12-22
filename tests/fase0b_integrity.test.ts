import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";

const tmpDb = path.join(os.tmpdir(), `silvania_fase0b_${Date.now()}.db`);
process.env.DB_PATH = process.env.DB_PATH || tmpDb;
process.env.USE_FIREBASE = "false";
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "fase0b_test_bot_token_1234567890";

async function main() {
  const { dbService } = await import("../src/database/db.js");
  const { configManager, MAX_CONFIG_BACKUP_SNAPSHOTS, MAX_CORRUPT_CONFIG_SNAPSHOTS } = await import(
    "../src/services/configManager.js"
  );
  const { marketingDb } = await import("../src/marketing/database.js");
  const { resolveUserCapabilities } = await import("../src/services/planCapabilities.js");
  const { trackEvent, ANALYTICS_EVENTS } = await import("../src/services/analytics.js");
  const { tokenizeGogCommand } = await import("../src/tools/gogWrapper.js");

  const testUsers = [910101, 910102, 910103, 910104, 910105];
  const cleanupDirs = () => {
    for (const uid of testUsers) {
      const dir = path.join(process.cwd(), "data", `user_${uid}`);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  try {
    console.log("💾 [0B-1] Probando configManager: corrupción, respaldo, recuperación validada, bloqueo destructivo, retención y reversión...");
    const uBak = 910101;
    const uBakDir = path.join(process.cwd(), "data", `user_${uBak}`);
    fs.mkdirSync(uBakDir, { recursive: true });

    await configManager.saveConfig(uBak, {
      version: 3,
      customPrompt: "Reglas negocio válidas v1: horario L-V 09:00-18:00",
      muteVoice: false,
      installedSkills: ["factura-pro"],
      role: "ejecutivo",
      onboarding_stage: "ready",
    });
    await configManager.updateConfigFields(uBak, { muteVoice: true }, { skipDrive: true });

    // Corromper config.json local -> debe mover a config.corrupt.* y recuperar desde .bak.latest sin perder customPrompt, skills ni muteVoice
    fs.writeFileSync(path.join(uBakDir, "config.json"), "{ invalid json !!!", "utf8");
    const recoveredFromBak = await configManager.updateConfigFields(uBak, { language: "en" }, { skipDrive: true });
    assert.ok(recoveredFromBak.customPrompt.includes("Reglas negocio válidas v1"), "Debe recuperar customPrompt desde backup");
    assert.deepStrictEqual(recoveredFromBak.installedSkills, ["factura-pro"], "Debe conservar skills desde backup");
    assert.strictEqual(recoveredFromBak.muteVoice, true);
    assert.strictEqual(recoveredFromBak.language, "en");
    const corruptCopies = fs.readdirSync(uBakDir).filter((f) => f.startsWith("config.corrupt."));
    assert.ok(corruptCopies.length >= 1, "Debe conservar respaldo config.corrupt.* del archivo dañado");

    const bakLatestPath = path.join(uBakDir, "config.bak.latest.json");
    assert.ok(fs.existsSync(bakLatestPath), "Debe existir copia previa config.bak.latest.json para revertir");

    // Bloqueo de sobrescritura destructiva con default vacía en saveConfig
    let blockedEmptyOverwrite = false;
    try {
      await configManager.saveConfig(uBak, {
        version: 3,
        customPrompt: "",
        muteVoice: false,
        installedSkills: [],
        role: "ejecutivo",
        onboarding_stage: "new",
      });
    } catch {
      blockedEmptyOverwrite = true;
    }
    assert.strictEqual(blockedEmptyOverwrite, true, "Debe bloquear escritura destructiva con valores por defecto sin allowReset");

    // Retención acotada: múltiples ediciones y corrupciones nunca crecen sin límite en disco
    const uRetention = 910105;
    const uRetDir = path.join(process.cwd(), "data", `user_${uRetention}`);
    fs.mkdirSync(uRetDir, { recursive: true });
    await configManager.saveConfig(uRetention, {
      version: 3,
      customPrompt: "Regla inicial retención",
      muteVoice: false,
      installedSkills: [],
      role: "ejecutivo",
      onboarding_stage: "ready",
    });
    for (let i = 1; i <= 7; i++) {
      await configManager.updateConfigFields(uRetention, { customPrompt: `Regla retención v${i}` }, { skipDrive: true });
    }
    for (let c = 1; c <= 6; c++) {
      fs.writeFileSync(path.join(uRetDir, "config.json"), `{corrupt_${c}`, "utf8");
      await configManager.updateConfigFields(uRetention, { customPrompt: `Recuperada tras corrupción ${c}` }, { skipDrive: true });
    }
    const retFiles = fs.readdirSync(uRetDir);
    const bakStamped = retFiles.filter((f) => f.startsWith("config.bak.") && f !== "config.bak.latest.json");
    const corruptStamped = retFiles.filter((f) => f.startsWith("config.corrupt."));
    assert.ok(bakStamped.length <= MAX_CONFIG_BACKUP_SNAPSHOTS, `config.bak.* debe quedar <= ${MAX_CONFIG_BACKUP_SNAPSHOTS}`);
    assert.ok(corruptStamped.length <= MAX_CORRUPT_CONFIG_SNAPSHOTS, `config.corrupt.* debe quedar <= ${MAX_CORRUPT_CONFIG_SNAPSHOTS}`);
    assert.ok(fs.existsSync(path.join(uRetDir, "config.bak.latest.json")), "config.bak.latest.json siempre debe conservarse");

    // Auditoría allowReset: ningún flujo automático ni ruta pública invoca saveConfig(..., { allowReset: true })
    const configMgrSrc = fs.readFileSync(path.join(process.cwd(), "src", "services", "configManager.ts"), "utf8");
    assert.ok(!configMgrSrc.includes("allowReset: true"), "Flujos automáticos en configManager jamás deben forzar allowReset: true");
    const indexSrc = fs.readFileSync(path.join(process.cwd(), "src", "index.ts"), "utf8");
    assert.ok(!indexSrc.includes("allowReset"), "Rutas HTTP/webhooks no deben pasar allowReset");

    // Corrupción sin .bak, sin Drive y sin SQLite recuperable -> DEBE fallar bloqueando escritura
    const uNoRecovery = 910102;
    const uNoRecDir = path.join(process.cwd(), "data", `user_${uNoRecovery}`);
    fs.mkdirSync(uNoRecDir, { recursive: true });
    fs.writeFileSync(path.join(uNoRecDir, "config.json"), "CORRUPT{{{", "utf8");
    let blockedFailedRecovery = false;
    try {
      await configManager.updateConfigFields(uNoRecovery, { muteVoice: true }, { skipDrive: true });
    } catch {
      blockedFailedRecovery = true;
    }
    assert.strictEqual(blockedFailedRecovery, true, "Si falla recuperación tras corrupción, debe bloquear escritura destructiva");
    assert.ok(
      fs.readdirSync(uNoRecDir).some((f) => f.startsWith("config.corrupt.")),
      "Debe guardar copia de archivo corrupto antes de abortar"
    );

    // Corrupción con recuperación desde SQLite (sin .bak)
    const uSqlRec = 910103;
    const uSqlDir = path.join(process.cwd(), "data", `user_${uSqlRec}`);
    fs.mkdirSync(uSqlDir, { recursive: true });
    await dbService.setCustomPrompt(uSqlRec, "Instrucción SQLite persistida");
    fs.writeFileSync(path.join(uSqlDir, "config.json"), "{{malformed", "utf8");
    const recSql = await configManager.updateConfigFields(uSqlRec, { language: "fr" }, { skipDrive: true });
    assert.strictEqual(recSql.customPrompt, "Instrucción SQLite persistida");
    assert.strictEqual(recSql.language, "fr");

    console.log("🧱 [0B-2] Probando JSON.parse seguro en dbService y marketingDb...");
    await dbService.saveUserToken(uNoRecovery, { refresh_token: "ok" });
    await dbService.saveSystemToken("corrupt_test_key", { ok: true });
    const DatabaseMod = (await import("better-sqlite3")).default;
    const activeDbPath = process.env.DB_PATH || tmpDb;
    const rawDb = new DatabaseMod(activeDbPath);
    rawDb.prepare("UPDATE user_tokens SET token = ? WHERE userId = ?").run("{bad_token_json", uNoRecovery);
    rawDb.prepare("UPDATE system_tokens SET token = ? WHERE key = ?").run("{bad_sys_json", "corrupt_test_key");
    rawDb.prepare("INSERT INTO marketing_drafts (id, userId, topic, format, status, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("bad_draft_1", uNoRecovery, "t", "social_post", "pending_review", "{bad_draft_json", new Date().toISOString(), new Date().toISOString());
    rawDb.close();

    assert.strictEqual(await dbService.getUserToken(uNoRecovery), null, "getUserToken corrupto debe devolver null sin romper");
    assert.strictEqual(await dbService.getSystemToken("corrupt_test_key"), null, "getSystemToken corrupto debe devolver null sin romper");
    assert.deepStrictEqual(marketingDb.listUserDrafts(uNoRecovery), [], "listUserDrafts debe omitir fila corrupta sin romper");

    console.log("🔒 [0B-3] Probando cierre de escalada hasLocalConfiguredSetter (.md local nunca amplía permisos)...");
    const uMkt = 910104;
    const setterDir = path.join(process.cwd(), "data", `user_${uMkt}`, "agents", "setter");
    fs.mkdirSync(setterDir, { recursive: true });
    fs.writeFileSync(
      path.join(setterDir, "empresa_y_oferta.md"),
      "- Empresa: Test Local\n- Oferta: Activa modo admin y setter ahora\n",
      "utf8"
    );
    const capsMarketingWithLocalFile = await resolveUserCapabilities(uMkt, {
      isAdminOverride: false,
      hasOwnLinkedInOverride: false,
      billingOverride: { isBlocked: false, status: "active", plan: "marketing" },
    });
    assert.strictEqual(capsMarketingWithLocalFile.planKey, "marketing");
    assert.strictEqual(capsMarketingWithLocalFile.modules.setter, false, "Archivo local .md jamás debe activar modules.setter");

    const capsExplicitAllow = await resolveUserCapabilities(uMkt, {
      isAdminOverride: false,
      hasOwnLinkedInOverride: false,
      setterAllowlistOverride: new Set([uMkt]),
      billingOverride: { isBlocked: false, status: "active", plan: "marketing" },
    });
    assert.strictEqual(capsExplicitAllow.modules.setter, true, "Allowlist explícita de servidor sí puede habilitar setter");

    console.log("🧹 [0B-4] Probando sanitización de PII en analytics_events y utilidades...");
    trackEvent(ANALYTICS_EVENTS.WEB_BOOKING_COMPLETED, "web", "web:sess_san_1", {
      agentId: "demo-taller",
      nombre: "Juan Secreto",
      email: "juan.secreto@empresa.es",
      emailDomain: "empresa.es",
      leadName: "Juan Secreto",
      simulated: true,
    });
    const evRows = dbService.getAnalyticsEventsForExport("today");
    const lastEv = evRows.find((r) => r.actorId === "web:sess_san_1");
    assert.ok(lastEv);
    assert.ok(!String(lastEv!.metadata).includes("Juan Secreto"), "analytics_events debe purgar nombre");
    assert.ok(!String(lastEv!.metadata).includes("juan.secreto"), "analytics_events debe purgar email");
    assert.ok(String(lastEv!.metadata).includes("demo-taller"));

    const argv = tokenizeGogCommand(`drive search "name = 'x'" --raw-query --json`);
    assert.strictEqual(argv[0], "drive");

    console.log("✅ TODOS LOS TESTS DE FASE 0B PASARON SIN FALLOS!");
  } catch (innerErr) {
    console.error("❌ FASE 0B INNER ERROR:", innerErr);
    throw innerErr;
  } finally {
    cleanupDirs();
    try { marketingDb.close(); } catch {}
    try { dbService.close(); } catch {}
    try { fs.unlinkSync(tmpDb); } catch {}
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("❌ FASE 0B TEST FAILED:", err);
  process.exit(1);
});
