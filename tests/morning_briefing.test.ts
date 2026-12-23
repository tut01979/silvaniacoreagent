import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";

const tmpDb = path.join(os.tmpdir(), `silvania_morning_briefing_${Date.now()}.db`);
process.env.DB_PATH = process.env.DB_PATH || tmpDb;
process.env.USE_FIREBASE = "false";
process.env.SILVANIA_HTTP_TEST_MODE = "true";
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "test_morning_bot_token_123456";
process.env.UNIPILE_STATE_SECRET = process.env.UNIPILE_STATE_SECRET || "test_morning_unipile_state";
process.env.OAUTH_STATE_SECRET = process.env.OAUTH_STATE_SECRET || "test_morning_oauth_state";
process.env.OPENROUTER_API_KEY = "";
process.env.GROQ_API_KEY = "";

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

function makeRssXml(items: Array<{ title: string; link: string; pubDate?: string; source?: string }>): string {
  const blocks = items
    .map((it) => {
      const pubTag = it.pubDate ? `<pubDate>${it.pubDate}</pubDate>` : "";
      const srcTag = it.source ? `<source url="https://example.invalid">${it.source}</source>` : "";
      return `<item><title>${it.title}</title><link>${it.link}</link>${pubTag}${srcTag}</item>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>${blocks}</channel></rss>`;
}

async function main() {
  const founderBeta = 990001;
  const clientProdA = 990002;
  const clientProdB = 990003;
  const clientNewActive = 990010;
  const clientNewTrial = 990011;
  const clientExpressOptIn = 990012;
  const clientSuspended = 990013;
  const clientLegacyUnknown = 990014;

  const savedEnv = {
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    GOOGLE_CLIENT_ID_BETA: process.env.GOOGLE_CLIENT_ID_BETA,
    GOOGLE_CLIENT_SECRET_BETA: process.env.GOOGLE_CLIENT_SECRET_BETA,
    BETA_USER_IDS: process.env.BETA_USER_IDS,
    TELEGRAM_ALLOWED_USER_IDS: process.env.TELEGRAM_ALLOWED_USER_IDS,
    MARKETING_ADMIN_IDS: process.env.MARKETING_ADMIN_IDS,
  };

  process.env.GOOGLE_CLIENT_ID = "prod-client-id-qa.apps.googleusercontent.com";
  process.env.GOOGLE_CLIENT_SECRET = "prod-client-secret-qa";
  process.env.GOOGLE_CLIENT_ID_BETA = "beta-client-id-qa.apps.googleusercontent.com";
  process.env.GOOGLE_CLIENT_SECRET_BETA = "beta-client-secret-qa";
  process.env.BETA_USER_IDS = String(founderBeta);
  process.env.TELEGRAM_ALLOWED_USER_IDS = String(founderBeta);
  process.env.MARKETING_ADMIN_IDS = String(founderBeta);

  const { dbService } = await import("../src/database/db.js");
  const { morningRadarService } = await import("../src/services/morningRadar.js");
  const { buildOwnerMorningBriefing, buildMinimizedAdminAuthSummary } = await import("../src/services/morningBriefing.js");
  const { resolveExplicitOAuthProfile, getGoogleCredentials } = await import("../src/services/authHelper.js");
  const { resolveGoogleAuthStatus } = await import("../src/tools/googleAuth.js");
  const { inspectMorningCalendarState } = await import("../src/tools/calendar.js");
  const { configManager } = await import("../src/services/configManager.js");
  const bg = await import("../src/services/backgroundTasks.js");

  try {
    await dbService.setUserEmail(founderBeta, "founder.beta.qa@example.invalid");
    await dbService.createOrUpdateSubscription(founderBeta, "active", "cus_fb", "sub_fb", null, "suite");
    await dbService.setUserEmail(clientProdA, "privado.clienteA.qa@example.invalid");
    await dbService.createOrUpdateSubscription(clientProdA, "active", "cus_pa", "sub_pa", null, "coreagent");
    await dbService.setUserEmail(clientProdB, "privado.clienteB.qa@example.invalid");
    await dbService.createOrUpdateSubscription(clientProdB, "active", "cus_pb", "sub_pb", null, "coreagent");

    // Fecha actual simulada: miércoles 23 dic 2026, 06:30 Europe/Madrid (05:30Z)
    let clockMs = Date.parse("2026-12-23T05:30:00.000Z");
    const getNow = () => new Date(clockMs);

    const buildMockFetcher = (variant: "first" | "same" | "old_only" | "down") => {
      return async (feedUrl: string): Promise<string> => {
        if (variant === "down") {
          throw new Error("ETIMEDOUT upstream news");
        }
        const hrsAgo = (h: number) => new Date(clockMs - h * 3_600_000).toUTCString();

        if (variant === "old_only") {
          return makeRssXml([
            {
              title: "Del mundo del 11S al mundo de 2026: claves de un atentado que marcó el siglo XXI - RTVE.es",
              link: "https://www.rtve.es/noticias/11s-ejemplo",
              pubDate: new Date("2026-09-11T07:00:00.000Z").toUTCString(),
              source: "RTVE",
            },
            {
              title: "Artículo sin fecha verificable",
              link: "https://example.invalid/undated-article",
            },
            {
              title: "Noticia antigua de hace cinco días sobre tipos de interés",
              link: "https://elpais.com/economia/hace-5-dias",
              pubDate: hrsAgo(120),
              source: "El País",
            },
          ]);
        }

        const isAiFeed = feedUrl.includes("inteligencia") || feedUrl.includes("artificial-intelligence") || feedUrl.includes("techcrunch");
        const isWorldFeed = feedUrl.includes("internacional") || feedUrl.includes("bbci");

        if (isAiFeed) {
          return makeRssXml([
            {
              title: "Europa aprueba marco práctico de cumplimiento IA para pymes en 2027 - Xataka",
              link: "https://www.xataka.com/ia-pymes-2027?utm_source=rss",
              pubDate: hrsAgo(3),
              source: "Xataka",
            },
            {
              title: "Nuevos modelos multimodales reducen costes de inferencia empresarial un 40% - TechCrunch",
              link: "https://techcrunch.com/ai-inference-drop-2026",
              pubDate: hrsAgo(7),
              source: "TechCrunch",
            },
            {
              title: "Lanzan API abierta para automatizar soporte en comercios locales - Hipertextual",
              link: "https://hipertextual.com/api-soporte-local-2026",
              pubDate: hrsAgo(9),
              source: "Hipertextual",
            },
            {
              title: "Empresas medianas duplican adopción de asistentes conversacionales - MIT Technology Review",
              link: "https://www.technologyreview.com/asistentes-2026",
              pubDate: hrsAgo(12),
              source: "MIT Technology Review",
            },
          ]);
        }

        if (isWorldFeed) {
          return makeRssXml([
            {
              title: "Los 10 mejores libros de historia para entender el mundo - Geopol21",
              link: "https://geopol21.com/10-mejores-libros",
              pubDate: hrsAgo(4),
              source: "Geopol21",
            },
            {
              title: "Del mundo del 11S al mundo de 2026: especial aniversario - El Mundo",
              link: "https://www.elmundo.es/internacional/11s-especial",
              pubDate: new Date("2026-09-11T08:00:00.000Z").toUTCString(),
              source: "El Mundo",
            },
            {
              title: "Bruselas cierra acuerdo comercial con socios del Mediterráneo para impulsar logística - Reuters",
              link: "https://www.reuters.com/world/europe/acuerdo-mediterraneo-2026",
              pubDate: hrsAgo(30), // <=48h -> ayer
              source: "Reuters",
            },
            {
              title: "Cumbre europea fija nuevo corredor energético compartido para 2027 - BBC News Mundo",
              link: "https://www.bbc.com/mundo/corredor-energetico-2026",
              pubDate: hrsAgo(32), // <=48h -> ayer
              source: "BBC",
            },
          ]);
        }

        // Economía / España / Europa
        return makeRssXml([
          {
            // Duplicada con la sección IA para verificar no duplicar entre secciones
            title: "Europa aprueba marco práctico de cumplimiento IA para pymes en 2027 - El País",
            link: "https://www.xataka.com/ia-pymes-2027",
            pubDate: hrsAgo(3),
            source: "El País",
          },
          {
            title: "El crédito a pymes en España acelera en el último trimestre por menor coste financiero y mayor demanda de digitalización operativa - Cinco Días",
            link: "https://cincodias.elpais.com/credito-pymes-q4?fbclid=abc123",
            pubDate: hrsAgo(5),
            source: "Cinco Días",
          },
          {
            title: "La inversión tecnológica en comercio de proximidad crece un 18% interanual - Expansión",
            link: "https://www.expansion.com/inversion-comercio-2026",
            pubDate: hrsAgo(6),
            source: "Expansión",
          },
          {
            title: "El BCE mantiene liquidez estable para financiar automatización industrial en la eurozona - El Economista",
            link: "https://www.eleconomista.es/bce-liquidez-2026",
            pubDate: hrsAgo(8),
            source: "El Economista",
          },
          {
            title: "Exportaciones de servicios digitales españoles marcan máximo en diciembre - Europa Press",
            link: "https://www.europapress.es/servicios-digitales-dic",
            pubDate: hrsAgo(11),
            source: "Europa Press",
          },
        ]);
      };
    };

    const makeRadarDeps = (variant: "first" | "same" | "old_only" | "down") => ({
      now: getNow,
      skipCache: true,
      fetchUrl: buildMockFetcher(variant),
      resolveUrl: async (u: string) => u,
    });

    // ─── PRUEBA 1: Noticias frescas verificadas (sin 11-S ni evergreen), fechas, secciones separadas, no truncado agresivo ───
    morningRadarService.clearCache();
    await dbService.saveUserToken(founderBeta, {
      email: "founder.beta.qa@example.invalid",
      authTier: "beta",
      client: "beta",
      refresh_token: "rt_founder_beta_qa",
    });

    const fastLocale = async () => "es";

    const b1 = await buildOwnerMorningBriefing(founderBeta, {
      now: getNow,
      loadUserLocale: fastLocale,
      radarDeps: makeRadarDeps("first"),
      calendarDeps: {
        listDayEvents: async () => [
          {
            id: "ev_founder_1",
            summary: "Revisión semanal de producto Silvania",
            start: { dateTime: "2026-12-23T09:00:00+01:00" },
            end: { dateTime: "2026-12-23T09:45:00+01:00" },
            hangoutLink: "https://meet.google.com/qa-test-meet",
          },
        ],
      },
    });

    assert.ok(!/11S|11-S/i.test(b1.text), "No debe aparecer el artículo antiguo del 11-S");
    assert.ok(!/mejores libros/i.test(b1.text), "No debe aparecer contenido evergreen tipo '10 mejores libros'");
    assert.ok(!/Vincula de nuevo con \/auth/i.test(b1.text), "Fundador beta vinculado nunca debe recibir petición de /auth");
    assert.ok(b1.text.includes("09:00–09:45") && b1.text.includes("Revisión semanal de producto Silvania"));
    assert.ok(b1.text.includes("**España, Europa y Economía**") && b1.text.includes("**Situación mundial**") && b1.text.includes("**Inteligencia Artificial**"));
    assert.ok(b1.text.includes("mayor demanda de digitalización operativa"), "Titular largo no debe quedar truncado a 90 chars");
    assert.ok(b1.text.includes("(ayer "), "Noticia entre 24h y 48h debe ir etiquetada como de ayer");
    assert.ok(b1.text.includes("https://"), "Cada noticia debe incluir enlace verificable");

    // Verificar cero duplicación entre sección General e IA
    const xatakaCount = (b1.text.match(/ia-pymes-2027/g) || []).length;
    assert.strictEqual(xatakaCount, 1, "No se debe duplicar la misma noticia entre Economía/Mundo e IA");

    // Verificar que un fetcher simulado (incluso sin skipCache:true) nunca contamina la caché compartida
    morningRadarService.clearCache();
    const injectedRadar = await morningRadarService.getMorningRadarDetailed({
      userId: founderBeta,
      locale: "es",
      timezone: "Europe/Madrid",
      deps: {
        now: getNow,
        skipHistory: true,
        resolveUrl: async (u) => u,
        fetchUrl: async () =>
          makeRssXml([
            {
              title: "Titular simulado exclusivo de test QA 999 - QA",
              link: "https://example.invalid/simulated-only-999",
              pubDate: new Date(clockMs - 3_600_000).toUTCString(),
              source: "QA",
            },
          ]),
      },
    });
    assert.ok(injectedRadar.markdown.includes("Titular simulado exclusivo de test QA 999"));
    const probeAfterSim = await morningRadarService.getMorningRadarDetailed({
      userId: founderBeta,
      locale: "es",
      timezone: "Europe/Madrid",
      deps: {
        now: getNow,
        skipHistory: true,
        resolveUrl: async (u) => u,
        // Simula consulta posterior sin ese mock (devuelve vacío); NO debe arrastrar caché contaminada
        fetchUrl: async () => makeRssXml([]),
      },
    });
    assert.ok(!probeAfterSim.markdown.includes("Titular simulado exclusivo de test QA 999"), "Datos simulados nunca deben quedar en caché compartida");
    console.log("✅ Prueba 1: Noticias frescas verificadas, sin 11-S/evergreen, secciones separadas, enlaces, agenda Madrid y aislamiento de caché");

    // ─── PRUEBA 2: Dos ejecuciones seguidas con mismas fuentes (dedupe cross-día) + aislamiento tenant ───
    clockMs += 24 * 3_600_000; // Día siguiente (24 dic 06:30)
    morningRadarService.clearCache();
    const firstUrls = b1.radar.selectedItems.map((it) => it.canonicalUrl);
    assert.ok(firstUrls.length >= 4);

    const b2 = await buildOwnerMorningBriefing(founderBeta, {
      now: getNow,
      loadUserLocale: fastLocale,
      radarDeps: makeRadarDeps("same"),
      calendarDeps: { listDayEvents: async () => [] },
    });
    const secondUrls = b2.radar.selectedItems.map((it) => it.canonicalUrl);
    const overlap = secondUrls.filter((u) => firstUrls.includes(u));
    assert.strictEqual(overlap.length, 0, "Segunda ejecución con mismas fuentes NO debe repetir titulares/URLs enviados");
    assert.ok(secondUrls.length >= 3, "Debe rotar a las noticias frescas restantes no vistas");

    // Cuenta distinta (clientProdA) con su propia historia vacía SÍ puede recibir los titulares principales
    await dbService.saveUserToken(clientProdA, {
      email: "privado.clienteA.qa@example.invalid",
      authTier: "prod",
      client: "prod",
      refresh_token: "rt_client_a_qa",
    });
    const radarForClientA = await morningRadarService.getMorningRadarDetailed({
      userId: clientProdA,
      locale: "es",
      timezone: "Europe/Madrid",
      deps: makeRadarDeps("first"),
    });
    assert.ok(
      radarForClientA.selectedItems.some((it) => firstUrls.includes(it.canonicalUrl)),
      "Historial de noticias de una cuenta no contamina a otro tenant"
    );
    console.log("✅ Prueba 2: Dedupe multi-día por URL/titular + aislamiento multi-tenant de historial");

    // ─── PRUEBA 3: Fuentes caídas o solo noticias viejas/sin fecha (honestidad sin inventar) ───
    morningRadarService.clearCache();
    const bDown = await buildOwnerMorningBriefing(founderBeta, {
      now: getNow,
      loadUserLocale: fastLocale,
      radarDeps: makeRadarDeps("down"),
      calendarDeps: { listDayEvents: async () => [] },
    });
    assert.strictEqual(bDown.radar.hasAnyVerifiedNews, false);
    assert.ok(/No se pudieron confirmar noticias recientes verificadas/i.test(bDown.text), "Debe avisar con honestidad si caen las fuentes");
    assert.ok(bDown.text.includes("Google Calendar está conectado"), "Agenda sigue entregándose");
    assert.ok(bDown.text.includes("✨"), "Reflexión sigue entregándose");

    morningRadarService.clearCache();
    const bOldOnly = await buildOwnerMorningBriefing(founderBeta, {
      now: getNow,
      loadUserLocale: fastLocale,
      radarDeps: makeRadarDeps("old_only"),
      calendarDeps: { listDayEvents: async () => [] },
    });
    assert.strictEqual(bOldOnly.radar.selectedItems.length, 0, "Noticias sin fecha o >48h deben descartarse");
    assert.strictEqual(bOldOnly.radar.hasAnyVerifiedNews, false);
    assert.ok(!/11S|undated-article|hace-5-dias/i.test(bOldOnly.text));
    console.log("✅ Prueba 3: Fuentes caídas y noticias sin fecha/antiguas descartadas sin inventar");

    // ─── PRUEBA 4: Separación OAuth prod/beta y los 5 estados reales de agenda ───
    const profBeta = resolveExplicitOAuthProfile(founderBeta);
    const profProd = resolveExplicitOAuthProfile(clientProdA);
    assert.strictEqual(profBeta.tier, "beta");
    assert.strictEqual(profProd.tier, "prod");
    // Un archivo config.json local jamás escala a beta
    await configManager.updateConfigFields(
      clientProdA,
      { role: "ejecutivo", installedSkills: ["admin_override"], proactive: { morningEnabled: false } },
      { skipDrive: true }
    );
    assert.strictEqual(getGoogleCredentials(clientProdA)?.tier, "prod", "Configuración local nunca escala de prod a beta");
    const prodScopes = profProd.credentials?.scopes || "";
    assert.ok(!prodScopes.includes("https://www.googleapis.com/auth/drive "), "Prod mantiene scopes mínimos");

    // Estado 1: linked_empty (cuenta vinculada beta sin eventos -> NO pide /auth!)
    const focusEnq = await bg.enqueueBackgroundTask(
      {
        userId: founderBeta,
        origin: "owner_chat",
        replyChannel: "telegram",
        authorizedRecipient: String(founderBeta),
        taskType: "review",
        instruction: "Revisar respuestas de clientes piloto",
        priority: 3,
        idempotencyKey: "task_focus_founder_1",
      },
      { now: getNow }
    );
    assert.ok(focusEnq.ok && focusEnq.task);
    const bEmpty = await buildOwnerMorningBriefing(founderBeta, {
      now: getNow,
      loadUserLocale: fastLocale,
      radarDeps: makeRadarDeps("down"),
      calendarDeps: { listDayEvents: async () => [] },
    });
    assert.strictEqual(bEmpty.calendar.state, "linked_empty");
    assert.ok(!bEmpty.text.includes("/auth"), "Cuenta vinculada sin eventos no debe pedir /auth");
    assert.ok(bEmpty.text.includes("Revisar respuestas de clientes piloto"), "Debe sugerir foco de tarea pendiente real");
    dbService.requestCancelBackgroundTask(focusEnq.task.id, founderBeta, getNow().toISOString());

    // Estado 2: not_linked (clientProdB sin token -> pide /auth y NO dice 'no hay eventos')
    const bNotLinked = await buildOwnerMorningBriefing(clientProdB, {
      now: getNow,
      loadUserLocale: fastLocale,
      radarDeps: makeRadarDeps("down"),
    });
    assert.strictEqual(bNotLinked.calendar.state, "not_linked");
    assert.ok(bNotLinked.text.includes("/auth") && !/no tienes eventos programados/i.test(bNotLinked.text));

    // Estado 3: calendar_error temporal -> NO purga token válido ni afirma agenda vacía
    const bTransientErr = await buildOwnerMorningBriefing(clientProdA, {
      now: getNow,
      loadUserLocale: fastLocale,
      radarDeps: makeRadarDeps("down"),
      calendarDeps: {
        listDayEvents: async () => {
          throw new Error("503 Service Unavailable reading calendar");
        },
      },
    });
    assert.strictEqual(bTransientErr.calendar.state, "calendar_error");
    assert.ok(!bTransientErr.text.includes("/auth") && !/no tienes eventos/i.test(bTransientErr.text));
    assert.ok(Boolean((await dbService.getUserToken(clientProdA))?.refresh_token), "Error temporal NO debe purgar token válido");

    // Estado 4: token_expired_or_revoked (incluye tier_mismatch si meten token beta en usuario prod)
    let purgedCount = 0;
    const bRevoked = await buildOwnerMorningBriefing(clientProdA, {
      now: getNow,
      loadUserLocale: fastLocale,
      radarDeps: makeRadarDeps("down"),
      calendarDeps: {
        listDayEvents: async () => {
          throw new Error("invalid_grant: Token has been expired or revoked.");
        },
      },
      purgeRevokedToken: async (uid) => {
        purgedCount++;
        await dbService.deleteUserToken(uid);
      },
    });
    assert.strictEqual(bRevoked.calendar.state, "token_expired_or_revoked");
    assert.strictEqual(purgedCount, 1);

    await dbService.saveUserToken(clientProdA, {
      email: "privado.clienteA.qa@example.invalid",
      authTier: "beta",
      client: "beta",
      refresh_token: "rt_wrong_tier",
    });
    const mismatchRes = await resolveGoogleAuthStatus(clientProdA);
    assert.strictEqual(mismatchRes.status, "tier_mismatch", "Token beta no puede usarse en perfil prod");
    const calMismatch = await inspectMorningCalendarState(clientProdA, "Europe/Madrid", getNow());
    assert.strictEqual(calMismatch.state, "token_expired_or_revoked");
    assert.strictEqual(calMismatch.tokenRevokedByGoogle, false, "Desajuste prod/beta no debe purgar token como revocado por Google");
    await buildOwnerMorningBriefing(clientProdA, {
      now: getNow,
      loadUserLocale: fastLocale,
      radarDeps: makeRadarDeps("down"),
    });
    assert.ok(
      Boolean((await dbService.getUserToken(clientProdA))?.refresh_token),
      "Un tier_mismatch por entorno o lista beta nunca destruye el token almacenado"
    );
    console.log("✅ Prueba 4: Dual OAuth prod/beta + 5 estados reales de agenda sin falsos /auth ni purgas erróneas");

    // ─── PRUEBA 5: Separación resumen técnico admin minimizado sin emails ni IDs de terceros ───
    const adminAuthMsg = await buildMinimizedAdminAuthSummary(async (uid) => {
      if (uid === founderBeta) {
        return { state: "linked_empty", oauthTier: "beta", oauthSource: "beta_allowlist", dateYmd: "2026-12-24", timezone: "Europe/Madrid", events: [] };
      }
      if (uid === clientProdA) {
        return { state: "token_expired_or_revoked", oauthTier: "prod", oauthSource: "prod_env", dateYmd: "2026-12-24", timezone: "Europe/Madrid", events: [] };
      }
      return { state: "not_linked", oauthTier: "prod", oauthSource: "prod_env", dateYmd: "2026-12-24", timezone: "Europe/Madrid", events: [] };
    });
    assert.ok(adminAuthMsg && adminAuthMsg.includes("1 cuenta(s) aún sin Google vinculado") && adminAuthMsg.includes("1 sesión(es) Google expirada"));
    assert.ok(!adminAuthMsg.includes("@"), "Resumen admin no debe exponer emails personales");
    assert.ok(!adminAuthMsg.includes(String(clientProdA)) && !adminAuthMsg.includes(String(clientProdB)), "Resumen admin no debe filtrar IDs de terceros");
    assert.ok(!b1.text.includes("privado.clienteA"), "Briefing personal no se mezcla con cuentas de terceros");
    console.log("✅ Prueba 5: Resumen administrativo separado y minimizado sin PII");

    // ─── PRUEBA 6: Reflexión positiva sin repetir días recientes + aislamiento entre cuentas ───
    const seenThemes: string[] = [];
    const seenQuotes: string[] = [];
    for (let day = 0; day < 5; day++) {
      clockMs += 24 * 3_600_000;
      const bDay = await buildOwnerMorningBriefing(founderBeta, {
        now: getNow,
        loadUserLocale: fastLocale,
        radarDeps: makeRadarDeps("down"),
        calendarDeps: { listDayEvents: async () => [] },
      });
      seenThemes.push(bDay.reflectionTheme);
      seenQuotes.push(bDay.quoteHash);
    }
    assert.strictEqual(new Set(seenThemes).size, 5, "La reflexión debe rotar enfoques sin repetir en 5 días seguidos");
    assert.strictEqual(new Set(seenQuotes).size, 5, "La frase motivadora no debe repetirse entre días recientes");
    console.log("✅ Prueba 6: Reflexión positiva variada y no repetida en días consecutivos");

    // ─── PRUEBA 7: Integración con cola Fase A, reinicio/crash sin duplicar, preferencias habladas y quiet hours ───
    const sentTg: Array<{ userId: number; text: string }> = [];
    clockMs = Date.parse("2026-12-30T05:30:00.000Z"); // 06:30 Europe/Madrid

    dbService.upsertBackgroundTaskPrefs(founderBeta, {
      noticesPaused: false,
      briefingEnabled: true,
      briefingHour: 6,
      briefingMinute: 30,
      quietStartHour: 22,
      quietEndHour: 8,
      quietHoursCustom: false,
    });
    dbService.upsertBackgroundTaskPrefs(clientProdB, {
      noticesPaused: false,
      briefingEnabled: true,
      briefingHour: 7,
      briefingMinute: 15,
    });

    const cronDeps = (): import("../src/services/backgroundTasks.js").BackgroundTaskDeps => ({
      now: getNow,
      targetUserIds: [founderBeta, clientProdB],
      noticeCooldownMs: 0,
      telegramSender: async (uid, text) => {
        sentTg.push({ userId: uid, text });
        return { ok: true };
      },
      adminSummaryCollector: async () => null,
      briefingDeps: {
        now: getNow,
        loadUserLocale: fastLocale,
        radarDeps: makeRadarDeps("down"),
        calendarDeps: { listDayEvents: async () => [] },
      },
    });

    // Dos ticks de cron en el mismo 06:30 -> solo 1 briefing para founderBeta (clientProdB está a las 07:15)
    const c1 = await bg.runCronSchedulerTick(cronDeps());
    const c2 = await bg.runCronSchedulerTick(cronDeps());
    assert.ok(c1.scheduled >= 1);
    const briefTasksFounder = dbService.listBackgroundTasksForUser(founderBeta, { limit: 10 }).filter((t) => t.taskType === "cron_briefing_0630");
    const briefTasksB = dbService.listBackgroundTasksForUser(clientProdB, { limit: 10 }).filter((t) => t.taskType === "cron_briefing_0630");
    assert.strictEqual(briefTasksFounder.length, 1, "Debe programar exactamente 1 cron_briefing_0630 para fundador");
    assert.strictEqual(briefTasksB.length, 0, "clientProdB (07:15) no se programa aún a las 06:30");
    assert.strictEqual(c2.scheduled, 0, "Idempotencia por cuenta+fecha evita duplicar briefing");

    // Verificar que quietHoursCustom=false (22..08 por defecto) NO bloquea las 06:30
    await bg.runWorkerTick(cronDeps());
    const tgFounder = sentTg.filter((m) => m.userId === founderBeta);
    assert.strictEqual(tgFounder.length, 1, "Debe entregar exactamente 1 briefing a las 06:30 aunque exista silencio por defecto 22..08");
    assert.ok(tgFounder[0].text.includes("¡Buenos días!"));

    // Simular caída del proceso justo después de preparar el briefing pero a mitad de envío de red (deliveryAttempts=1 sin deliveredAt)
    const crashBrief = await bg.enqueueBackgroundTask(
      {
        userId: clientProdB,
        origin: "cron",
        replyChannel: "telegram",
        authorizedRecipient: String(clientProdB),
        taskType: "cron_briefing_0630",
        instruction: "Briefing matinal simulado crash",
        priority: 3,
        idempotencyKey: "cron:990003:briefing:2026-12-29_crash",
        bypassQuotaForCron: true,
      },
      cronDeps()
    );
    assert.ok(crashBrief.ok && crashBrief.task);
    dbService.updateBackgroundTaskState(crashBrief.task.id, clientProdB, {
      status: "completed",
      resultText: "Briefing ya enviado antes del corte",
      completedAt: getNow().toISOString(),
      deliveryStartedAt: getNow().toISOString(),
      incrementDeliveryAttempts: true,
      updatedAt: getNow().toISOString(),
    });
    const sentBeforeRestart = sentTg.filter((m) => m.userId === clientProdB).length;
    await bg.runWorkerTick(cronDeps());
    await bg.runWorkerTick(cronDeps());
    assert.strictEqual(
      sentTg.filter((m) => m.userId === clientProdB).length,
      sentBeforeRestart,
      "Tras reinicio ambiguo en envío, cron_briefing_0630 NO se reenvía duplicado ni genera bucles"
    );
    assert.strictEqual(
      dbService.getBackgroundTaskById(crashBrief.task.id, clientProdB)?.deliveryError,
      "ambiguous_after_restart_skipped_resend"
    );
    assert.strictEqual(
      dbService.listUndeliveredCompletedBackgroundTasks(clientProdB, 10).length,
      0,
      "Estado ambiguo tras reinicio queda auditable sin reencolarse en cada tick"
    );

    // Múltiples cambios de horario en el MISMO día (2026-12-30) tras haberse enviado ya a las 06:30 -> CERO duplicados hoy
    clockMs = Date.parse("2026-12-30T06:15:00.000Z"); // 07:15 Madrid
    const prefChange1 = await bg.handleOwnerBackgroundControlMessage(
      { userId: founderBeta, text: "cambia el briefing de la mañana a las 07:15", channel: "telegram" },
      cronDeps()
    );
    assert.strictEqual(prefChange1.handled, true);
    await bg.runCronSchedulerTick(cronDeps());
    await bg.runWorkerTick(cronDeps());
    assert.strictEqual(
      sentTg.filter((m) => m.userId === founderBeta).length,
      1,
      "Cambiar la hora después de haberse enviado hoy NO genera un segundo briefing el mismo día"
    );

    const prefTime = await bg.handleOwnerBackgroundControlMessage(
      { userId: founderBeta, text: "cambia el briefing de la mañana a las 07:45", channel: "telegram" },
      cronDeps()
    );
    assert.strictEqual(prefTime.handled, true);
    assert.strictEqual(dbService.getBackgroundTaskPrefs(founderBeta).briefingHour, 7);
    assert.strictEqual(dbService.getBackgroundTaskPrefs(founderBeta).briefingMinute, 45);
    clockMs = Date.parse("2026-12-30T06:45:00.000Z"); // 07:45 Madrid
    await bg.runCronSchedulerTick(cronDeps());
    await bg.runWorkerTick(cronDeps());
    assert.strictEqual(
      sentTg.filter((m) => m.userId === founderBeta).length,
      1,
      "Segundo cambio el mismo día tampoco duplica el briefing de hoy"
    );

    // Caso obligatorio: "No quiero recibir mensajes antes de las nueve" en cuenta aislada clientProdA
    clockMs = Date.parse("2026-12-31T05:00:00.000Z"); // 06:00 Madrid día siguiente
    dbService.upsertBackgroundTaskPrefs(clientProdA, {
      noticesPaused: false,
      briefingEnabled: true,
      briefingHour: 6,
      briefingMinute: 30,
      quietStartHour: 22,
      quietEndHour: 8,
      quietHoursCustom: false,
    });
    const prefBeforeNine = await bg.handleOwnerBackgroundControlMessage(
      { userId: clientProdA, text: "No quiero recibir mensajes antes de las nueve", channel: "telegram" },
      cronDeps()
    );
    assert.strictEqual(prefBeforeNine.handled, true);
    assert.strictEqual(dbService.getBackgroundTaskPrefs(clientProdA).quietHoursCustom, true);
    assert.strictEqual(dbService.getBackgroundTaskPrefs(clientProdA).quietEndHour, 9);

    const cronDepsAll = (): import("../src/services/backgroundTasks.js").BackgroundTaskDeps => ({
      ...cronDeps(),
      targetUserIds: [founderBeta, clientProdA, clientProdB],
    });

    // A las 06:30 del 31 dic: founderBeta (cambiado a 07:45) NO dispara a las 06:30; clientProdA queda diferido por silencio <09:00
    clockMs = Date.parse("2026-12-31T05:30:00.000Z"); // 06:30 Madrid
    const sentABefore = sentTg.filter((m) => m.userId === clientProdA).length;
    await bg.runCronSchedulerTick(cronDepsAll());
    await bg.runWorkerTick(cronDepsAll());
    assert.strictEqual(sentTg.filter((m) => m.userId === clientProdA).length, sentABefore, "Antes de las 09:00 no entrega mensaje");
    assert.strictEqual(sentTg.filter((m) => m.userId === founderBeta).length, 1, "founderBeta movido a 07:45 ya no dispara a las 06:30");

    // A las 07:45 del 31 dic: founderBeta recibe SU briefing del nuevo horario; clientProdA sigue retenido
    clockMs = Date.parse("2026-12-31T06:45:00.000Z"); // 07:45 Madrid
    await bg.runCronSchedulerTick(cronDepsAll());
    await bg.runWorkerTick(cronDepsAll());
    assert.strictEqual(sentTg.filter((m) => m.userId === founderBeta).length, 2, "founderBeta recibe briefing único a su nueva hora 07:45");
    assert.strictEqual(sentTg.filter((m) => m.userId === clientProdA).length, sentABefore, "A las 07:45 aún no llegan mensajes a clientProdA");

    // A las 09:05 del 31 dic: al superar las 09:00 entrega una sola vez el briefing retenido de clientProdA
    clockMs = Date.parse("2026-12-31T08:05:00.000Z"); // 09:05 Madrid
    await bg.runWorkerTick(cronDepsAll());
    assert.strictEqual(sentTg.filter((m) => m.userId === clientProdA).length, sentABefore + 1, "Al pasar las 09:00 entrega briefing retenido una sola vez");

    // Verificar desactivación, reactivación, pausa/reanudación de avisos y Fase B apagada por defecto
    const prefOff = await bg.handleOwnerBackgroundControlMessage(
      { userId: founderBeta, text: "desactiva el briefing", channel: "telegram" },
      cronDepsAll()
    );
    assert.strictEqual(prefOff.handled, true);
    assert.strictEqual(dbService.getBackgroundTaskPrefs(founderBeta).briefingEnabled, false);

    const prefOn = await bg.handleOwnerBackgroundControlMessage(
      { userId: founderBeta, text: "activa el briefing", channel: "telegram" },
      cronDepsAll()
    );
    assert.strictEqual(prefOn.handled, true);
    assert.strictEqual(dbService.getBackgroundTaskPrefs(founderBeta).briefingEnabled, true);

    const prefPause = await bg.handleOwnerBackgroundControlMessage(
      { userId: founderBeta, text: "pausa avisos", channel: "telegram" },
      cronDepsAll()
    );
    assert.strictEqual(prefPause.handled, true);
    assert.strictEqual(dbService.getBackgroundTaskPrefs(founderBeta).noticesPaused, true);

    clockMs = Date.parse("2027-01-01T06:45:00.000Z"); // 07:45 Madrid con avisos pausados
    await bg.runCronSchedulerTick(cronDepsAll());
    await bg.runWorkerTick(cronDepsAll());
    assert.strictEqual(sentTg.filter((m) => m.userId === founderBeta).length, 2, "Con avisos pausados no envía briefing");

    const prefResume = await bg.handleOwnerBackgroundControlMessage(
      { userId: founderBeta, text: "reanuda avisos", channel: "telegram" },
      cronDepsAll()
    );
    assert.strictEqual(prefResume.handled, true);
    assert.strictEqual(dbService.getBackgroundTaskPrefs(founderBeta).noticesPaused, false);

    // Verificar que resúmenes operativos Fase B continúan apagados por defecto
    const finalPrefsA = dbService.getBackgroundTaskPrefs(clientProdA);
    assert.strictEqual(finalPrefsA.morningEnabled, false);
    assert.strictEqual(finalPrefsA.eveningEnabled, false);
    console.log("✅ Prueba 7: Cola Fase A idempotente, cero duplicados por cambio de hora/reinicio, silencio antes de las 9 y pausa/reactivación");

    // ─── PRUEBA 8 (CONDICIÓN BLOQUEANTE PARTE 1): Control estricto de destinatarios y migración segura ───
    const Database = (await import("better-sqlite3")).default;

    // 8.1 Cuenta fundadora sin fila explícita (o con estado previo sin briefingSource) conserva 06:30
    const founderFresh = 1572946817;
    assert.strictEqual(dbService.getBackgroundTaskPrefs(founderFresh).briefingEnabled, true);
    const founderElig = await bg.evaluateMorningBriefingEligibility(founderFresh);
    assert.strictEqual(founderElig.eligible, true, "La cuenta fundadora debe conservar su programación matinal");

    // 8.2 Cuentas nuevas (con plan active o trial /auth, pero SIN solicitar briefing) NO reciben briefing automático
    await dbService.setUserEmail(clientNewActive, "nuevo.activo.qa@example.invalid");
    await dbService.createOrUpdateSubscription(clientNewActive, "active", "cus_na", "sub_na", null, "coreagent");
    await dbService.setUserEmail(clientNewTrial, "nuevo.trial.qa@example.invalid");
    await dbService.createOrUpdateSubscription(
      clientNewTrial,
      "trialing",
      null,
      null,
      new Date(Date.now() + 7 * 86_400_000).toISOString(),
      "trial"
    );

    assert.strictEqual(dbService.getBackgroundTaskPrefs(clientNewActive).briefingEnabled, false);
    assert.strictEqual(dbService.getBackgroundTaskPrefs(clientNewTrial).briefingEnabled, false);
    const newActiveElig = await bg.evaluateMorningBriefingEligibility(clientNewActive);
    const newTrialElig = await bg.evaluateMorningBriefingEligibility(clientNewTrial);
    assert.strictEqual(newActiveElig.eligible, false);
    assert.strictEqual(newActiveElig.reason, "opt_in_required");
    assert.strictEqual(newTrialElig.eligible, false);
    assert.strictEqual(newTrialElig.reason, "opt_in_required");

    // 8.3 Cliente que SÍ lo solicitó expresamente ("activa el briefing") mantiene su configuración activa
    await dbService.setUserEmail(clientExpressOptIn, "cliente.optin.qa@example.invalid");
    await dbService.createOrUpdateSubscription(clientExpressOptIn, "active", "cus_eo", "sub_eo", null, "coreagent");
    await bg.handleOwnerBackgroundControlMessage(
      { userId: clientExpressOptIn, text: "activa el briefing", channel: "telegram" },
      cronDepsAll()
    );
    assert.strictEqual(dbService.getBackgroundTaskPrefs(clientExpressOptIn).briefingEnabled, true);
    assert.strictEqual(dbService.getBackgroundTaskPrefs(clientExpressOptIn).briefingSource, "user_enabled");
    assert.strictEqual((await bg.evaluateMorningBriefingEligibility(clientExpressOptIn)).eligible, true);

    // 8.4 Demos públicas y visitantes web nunca reciben briefings ni crean tareas reales
    const demoEligZero = await bg.evaluateMorningBriefingEligibility(0);
    const demoEligNeg = await bg.evaluateMorningBriefingEligibility(-42);
    assert.strictEqual(demoEligZero.eligible, false);
    assert.strictEqual(demoEligNeg.eligible, false);
    const demoEnq = await bg.enqueueBackgroundTask(
      {
        userId: clientExpressOptIn,
        origin: "public_demo",
        replyChannel: "telegram",
        taskType: "cron_briefing_0630",
        instruction: "Intento de briefing desde demo pública",
        bypassQuotaForCron: true,
      },
      cronDepsAll()
    );
    assert.strictEqual(demoEnq.ok, false, "Las demos públicas nunca crean tareas reales");

    // 8.5 Cuentas suspendidas o sin destinatario autorizado NO reciben mensajes (incluso con opt-in previo)
    await dbService.setUserEmail(clientSuspended, "cliente.suspendido.qa@example.invalid");
    await dbService.createOrUpdateSubscription(clientSuspended, "active", "cus_susp", "sub_susp", null, "coreagent");
    await bg.handleOwnerBackgroundControlMessage(
      { userId: clientSuspended, text: "activa el briefing", channel: "telegram" },
      cronDepsAll()
    );
    // Suspender cuenta posteriormente
    await dbService.createOrUpdateSubscription(clientSuspended, "suspended", "cus_susp", "sub_susp", null, "coreagent");
    const suspElig = await bg.evaluateMorningBriefingEligibility(clientSuspended);
    assert.strictEqual(suspElig.eligible, false);
    assert.strictEqual(suspElig.reason, "account_suspended_or_inactive");

    // Cuenta con destinatario no autorizado explícito rechazado
    const unauthElig = await bg.evaluateMorningBriefingEligibility(clientExpressOptIn, {
      ...cronDepsAll(),
      isAuthorizedTelegramRecipient: () => false,
    });
    assert.strictEqual(unauthElig.eligible, false);
    assert.strictEqual(unauthElig.reason, "no_authorized_recipient");

    // 8.6 Migración de preferencias existentes: estado desconocido (NULL / DEFAULT 1 accidental) NUNCA se convierte en permiso
    dbService.upsertBackgroundTaskPrefs(clientLegacyUnknown, { morningEnabled: false, eveningEnabled: false });
    await dbService.setUserEmail(clientLegacyUnknown, "legacy.desconocido.qa@example.invalid");
    await dbService.createOrUpdateSubscription(clientLegacyUnknown, "active", "cus_leg", "sub_leg", null, "coreagent");
    assert.strictEqual(dbService.getBackgroundTaskPrefs(clientLegacyUnknown).briefingEnabled, false);
    assert.strictEqual(dbService.getBackgroundTaskPrefs(clientLegacyUnknown).briefingSource, null);

    // Simular DB heredada con row briefingEnabled=1 y briefingSource=NULL (como habría dejado una migración por defecto insegura)
    const migTmpDbPath = path.join(os.tmpdir(), `silvania_mig18_${Date.now()}.db`);
    try {
      const testRawDb = new Database(migTmpDbPath);
      testRawDb.exec(`
        CREATE TABLE background_task_prefs (userId INTEGER PRIMARY KEY, briefingEnabled INTEGER NOT NULL DEFAULT 1);
        INSERT INTO background_task_prefs (userId, briefingEnabled) VALUES (${clientLegacyUnknown}, 1);
        INSERT INTO background_task_prefs (userId, briefingEnabled) VALUES (${clientExpressOptIn}, 1);
      `);
      testRawDb.exec("ALTER TABLE background_task_prefs ADD COLUMN briefingSource TEXT DEFAULT NULL");
      testRawDb.prepare("UPDATE background_task_prefs SET briefingSource = 'user_enabled' WHERE userId = ?").run(clientExpressOptIn);
      // Aplicar regla exacta de Migración 18
      testRawDb.exec("UPDATE background_task_prefs SET briefingEnabled = 0 WHERE briefingEnabled = 1 AND (briefingSource IS NULL OR briefingSource = '')");
      const rUnknown: any = testRawDb.prepare("SELECT briefingEnabled FROM background_task_prefs WHERE userId = ?").get(clientLegacyUnknown);
      const rExpress: any = testRawDb.prepare("SELECT briefingEnabled FROM background_task_prefs WHERE userId = ?").get(clientExpressOptIn);
      assert.strictEqual(Number(rUnknown.briefingEnabled), 0, "Estado desconocido en migración pasa a 0 (sin permiso automático)");
      assert.strictEqual(Number(rExpress.briefingEnabled), 1, "Cliente con opt-in expreso conserva 1 tras migración");
      testRawDb.close();
    } finally {
      cleanupFiles(migTmpDbPath, []);
    }

    // Ejecución conjunta del scheduler a las 06:30 para verificar alcance real de destinatarios en bloque
    sentTg.length = 0;
    clockMs = Date.parse("2027-01-05T05:30:00.000Z"); // 06:30 Madrid
    const sentBeforeBulk = sentTg.length;
    await bg.runCronSchedulerTick({
      ...cronDepsAll(),
      targetUserIds: [founderFresh, clientNewActive, clientNewTrial, clientExpressOptIn, clientSuspended, clientLegacyUnknown],
    });
    await bg.runWorkerTick({
      ...cronDepsAll(),
      targetUserIds: [founderFresh, clientNewActive, clientNewTrial, clientExpressOptIn, clientSuspended, clientLegacyUnknown],
    });
    const sentAfterBulk = sentTg.slice(sentBeforeBulk).map((m) => m.userId);
    assert.ok(sentAfterBulk.includes(founderFresh), "Fundador recibe su briefing habitual");
    assert.ok(sentAfterBulk.includes(clientExpressOptIn), "Cliente opt-in expreso recibe su briefing");
    assert.ok(!sentAfterBulk.includes(clientNewActive), "Nueva cuenta activa NO opt-in no recibe briefing");
    assert.ok(!sentAfterBulk.includes(clientNewTrial), "Nueva cuenta trial NO opt-in no recibe briefing");
    assert.ok(!sentAfterBulk.includes(clientSuspended), "Cuenta suspendida NO recibe briefing");
    assert.ok(!sentAfterBulk.includes(clientLegacyUnknown), "Cuenta previa con estado desconocido NO recibe briefing");
    console.log("✅ Prueba 8 (Condición bloqueante): Alcance exacto por cuenta fundadora, opt-in expreso, nuevas sin activar, demos, suspendidas y migración segura");

    console.log("\n🎉 TODAS LAS PRUEBAS DE BRIEFING 06:30, NOTICIAS Y OAUTH DUAL PASARON.");
  } finally {
    process.env.GOOGLE_CLIENT_ID = savedEnv.GOOGLE_CLIENT_ID;
    process.env.GOOGLE_CLIENT_SECRET = savedEnv.GOOGLE_CLIENT_SECRET;
    process.env.GOOGLE_CLIENT_ID_BETA = savedEnv.GOOGLE_CLIENT_ID_BETA;
    process.env.GOOGLE_CLIENT_SECRET_BETA = savedEnv.GOOGLE_CLIENT_SECRET_BETA;
    process.env.BETA_USER_IDS = savedEnv.BETA_USER_IDS;
    process.env.TELEGRAM_ALLOWED_USER_IDS = savedEnv.TELEGRAM_ALLOWED_USER_IDS;
    process.env.MARKETING_ADMIN_IDS = savedEnv.MARKETING_ADMIN_IDS;
    dbService.close();
    cleanupFiles(tmpDb, [
      founderBeta,
      clientProdA,
      clientProdB,
      clientNewActive,
      clientNewTrial,
      clientExpressOptIn,
      clientSuspended,
      clientLegacyUnknown,
    ]);
  }
}

main().catch((err) => {
  console.error("❌ Error en morning_briefing.test:", err);
  process.exit(1);
});
