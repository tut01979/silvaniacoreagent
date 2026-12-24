import Database from "better-sqlite3";
import crypto from "crypto";
import { config } from "../config/config.js";
import { firestoreService } from "./firestore.js";
import fs from "fs";
import path from "path";

function formatDbUserAlias(userId: number): string {
  if (!Number.isFinite(userId) || userId <= 0) return "cli_<system>";
  if (isFounderBriefingDefaultAccount(userId)) return "cli_<admin>";
  const h = crypto.createHash("sha256").update(`silvania:user:${userId}`).digest("hex").slice(0, 8);
  return `cli_<${h}>`;
}

export type AnalyticsRangeKey = "today" | "7d" | "30d" | "all";

export interface UnipileAccountRow {
  accountId: string;
  userId: number;
  provider: string;
  label: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export function isFounderBriefingDefaultAccount(userId: number): boolean {
  if (!Number.isInteger(userId) || userId <= 0) return false;
  const primaryAdmin = Number(config.marketing?.adminIds?.[0] || 1572946817);
  return userId === 1572946817 || (primaryAdmin > 0 && userId === primaryAdmin);
}

const dbDir = path.dirname(config.db.path);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const db = new Database(config.db.path);

// Cachear statements preparados para rendimiento SQLite y evitar destrucción GC en Node 24
const stmtCache = new Map<string, Database.Statement>();
const rawPrepare = db.prepare.bind(db);
(db as any).prepare = (sql: string): Database.Statement => {
  let stmt = stmtCache.get(sql);
  if (!stmt) {
    stmt = rawPrepare(sql);
    if (stmtCache.size < 256) {
      stmtCache.set(sql, stmt);
    }
  }
  return stmt;
};


// Sistema de Migración de Esquemas de Base de Datos
let currentVersion = 0;
db.exec(`
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY
  )
`);

try {
  const row = db.prepare("SELECT MAX(version) as version FROM schema_migrations").get() as { version: number | null };
  currentVersion = row?.version || 0;
} catch (err: any) {
  console.error("⚠️ Error leyendo tabla schema_migrations:", err.message);
}

const migrations: { [version: number]: () => void } = {
  1: () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        userId INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS user_accounts (
        userId INTEGER PRIMARY KEY,
        email TEXT NOT NULL
      )
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS user_tokens (
        userId INTEGER PRIMARY KEY,
        token TEXT NOT NULL
      )
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS user_settings (
        userId INTEGER PRIMARY KEY,
        muteVoice INTEGER DEFAULT 0,
        customPrompt TEXT
      )
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS security_incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        userId INTEGER NOT NULL,
        username TEXT,
        reason TEXT NOT NULL,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS user_subscriptions (
        userId INTEGER PRIMARY KEY,
        stripeCustomerId TEXT,
        stripeSubscriptionId TEXT,
        status TEXT NOT NULL,
        trialEndsAt DATETIME,
        createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
  },
  2: () => {
    try {
      db.exec("ALTER TABLE user_settings ADD COLUMN configLastSyncTime TEXT");
      db.exec("ALTER TABLE user_settings ADD COLUMN configLastSyncSize INTEGER");
    } catch (e: any) {
      console.warn("⚠️ Columnas configLastSyncTime/Size ya existían en user_settings:", e.message);
    }
  },
  3: () => {
    try {
      db.exec("ALTER TABLE user_settings ADD COLUMN customPrompt TEXT");
    } catch (e: any) {
      console.warn("⚠️ Columna customPrompt ya existía en user_settings:", e.message);
    }
  },
  4: () => {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS drive_folders (
          userId INTEGER NOT NULL,
          path TEXT NOT NULL,
          folderId TEXT NOT NULL,
          createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (userId, path)
        )
      `);
    } catch (e: any) {
      console.warn("⚠️ Error creando tabla drive_folders:", e.message);
    }
  },
  5: () => {
    try {
      db.exec("ALTER TABLE user_settings ADD COLUMN preferredVoice TEXT DEFAULT 'Alvaro'");
    } catch (e: any) {
      console.warn("⚠️ Columna preferredVoice ya existía en user_settings:", e.message);
    }
  },
  6: () => {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS system_tokens (
          key TEXT PRIMARY KEY,
          token TEXT NOT NULL,
          updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
    } catch (e: any) {
      console.warn("⚠️ Error creando tabla system_tokens:", e.message);
    }
  },
  7: () => {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS analytics_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          eventType TEXT NOT NULL,
          channel TEXT NOT NULL,
          actorId TEXT NOT NULL,
          metadata TEXT,
          createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_analytics_type_created ON analytics_events(eventType, createdAt)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_analytics_created ON analytics_events(createdAt)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_analytics_actor ON analytics_events(actorId)");
    } catch (e: any) {
      console.warn("⚠️ Error creando tabla analytics_events:", e.message);
    }
  },
  8: () => {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS unipile_accounts (
          accountId TEXT PRIMARY KEY,
          userId INTEGER NOT NULL,
          provider TEXT NOT NULL DEFAULT 'WHATSAPP',
          label TEXT,
          status TEXT NOT NULL DEFAULT 'active',
          createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
          updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_unipile_accounts_user ON unipile_accounts(userId)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_unipile_accounts_status ON unipile_accounts(status, provider)");
    } catch (e: any) {
      console.warn("⚠️ Error creando tabla unipile_accounts:", e.message);
    }
  },
  9: () => {
    try {
      db.exec("ALTER TABLE user_subscriptions ADD COLUMN plan TEXT DEFAULT 'trial'");
    } catch (e: any) {
      console.warn("⚠️ Columna plan ya existía en user_subscriptions:", e.message);
    }
  },
  10: () => {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS whatsapp_owner_chats (
          userId INTEGER NOT NULL,
          identifier TEXT NOT NULL,
          label TEXT,
          createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (userId, identifier)
        )
      `);
    } catch (e: any) {
      console.warn("⚠️ Error creando tabla whatsapp_owner_chats:", e.message);
    }
  },
  11: () => {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS linkedin_daily_actions (
          date TEXT PRIMARY KEY,
          accepts INTEGER NOT NULL DEFAULT 0,
          messages INTEGER NOT NULL DEFAULT 0,
          updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      db.exec(`
        CREATE TABLE IF NOT EXISTS linkedin_action_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          date TEXT NOT NULL,
          userId INTEGER NOT NULL,
          targetId TEXT NOT NULL,
          actionType TEXT NOT NULL,
          profileClass TEXT,
          result TEXT NOT NULL,
          detail TEXT,
          createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_linkedin_logs_date ON linkedin_action_logs(date)");
    } catch (e: any) {
      console.warn("⚠️ Error creando tablas linkedin_daily_actions / logs:", e.message);
    }
  },
  12: () => {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS setter_handoff_conversations (
          conversationKey TEXT PRIMARY KEY,
          userId INTEGER NOT NULL,
          channel TEXT NOT NULL,
          leadName TEXT,
          triggerReason TEXT,
          handoffMessageSent INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'handoff_pending',
          createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
          updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_setter_handoff_user ON setter_handoff_conversations(userId, status)");
    } catch (e: any) {
      console.warn("⚠️ Error creando tabla setter_handoff_conversations:", e.message);
    }
  },
  13: () => {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS setter_booked_chats (
          conversationKey TEXT PRIMARY KEY,
          userId INTEGER NOT NULL,
          unipileChatId TEXT,
          channel TEXT NOT NULL,
          leadName TEXT NOT NULL,
          leadEmail TEXT,
          eventId TEXT NOT NULL,
          eventTitle TEXT NOT NULL,
          eventLink TEXT NOT NULL,
          meetLink TEXT,
          fechaCita TEXT NOT NULL,
          horaCita TEXT NOT NULL,
          slotLabel TEXT NOT NULL,
          sheetRecorded INTEGER NOT NULL DEFAULT 0,
          sheetLink TEXT,
          alreadySentToLead INTEGER NOT NULL DEFAULT 0,
          updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_setter_booked_chat ON setter_booked_chats(userId, unipileChatId)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_setter_booked_email ON setter_booked_chats(userId, leadEmail)");
    } catch (e: any) {
      console.warn("⚠️ Error creando tabla setter_booked_chats:", e.message);
    }
  },
  14: () => {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS whatsapp_outreach_daily (
          date TEXT NOT NULL,
          userId INTEGER NOT NULL,
          sentCount INTEGER NOT NULL DEFAULT 0,
          updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (date, userId)
        )
      `);
      db.exec(`
        CREATE TABLE IF NOT EXISTS whatsapp_outreach_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          date TEXT NOT NULL,
          userId INTEGER NOT NULL,
          phoneDigits TEXT NOT NULL,
          leadName TEXT,
          company TEXT,
          website TEXT,
          unipileChatId TEXT,
          messageText TEXT,
          result TEXT NOT NULL,
          detail TEXT,
          createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_wa_outreach_user_phone ON whatsapp_outreach_logs(userId, phoneDigits, createdAt)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_wa_outreach_chat ON whatsapp_outreach_logs(userId, unipileChatId)");
    } catch (e: any) {
      console.warn("⚠️ Error creando tablas whatsapp_outreach_*:", e.message);
    }
  },
  15: () => {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS background_tasks (
          id TEXT PRIMARY KEY,
          userId INTEGER NOT NULL,
          origin TEXT NOT NULL,
          replyChannel TEXT NOT NULL,
          authorizedRecipient TEXT NOT NULL,
          taskType TEXT NOT NULL,
          instruction TEXT NOT NULL,
          contextJson TEXT,
          status TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 5,
          idempotencyKey TEXT NOT NULL,
          dedupeKey TEXT,
          requiresApproval INTEGER NOT NULL DEFAULT 0,
          approvalReason TEXT,
          approvedAt TEXT,
          approvedBy INTEGER,
          leaseOwner TEXT,
          leaseExpiresAt TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          maxAttempts INTEGER NOT NULL DEFAULT 3,
          maxTokens INTEGER NOT NULL DEFAULT 1800,
          maxTurns INTEGER NOT NULL DEFAULT 6,
          timeoutMs INTEGER NOT NULL DEFAULT 45000,
          nextRunAt TEXT NOT NULL,
          lastError TEXT,
          resultText TEXT,
          deliveryError TEXT,
          deliveryAttempts INTEGER NOT NULL DEFAULT 0,
          startedAt TEXT,
          completedAt TEXT,
          deliveredAt TEXT,
          dueAt TEXT,
          createdAt TEXT NOT NULL,
          updatedAt TEXT NOT NULL
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_bg_tasks_due ON background_tasks(status, nextRunAt, priority, createdAt)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_bg_tasks_user ON background_tasks(userId, status, createdAt)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_bg_tasks_dedupe ON background_tasks(userId, dedupeKey, status)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_bg_tasks_idem ON background_tasks(idempotencyKey)");

      db.exec(`
        CREATE TABLE IF NOT EXISTS background_task_prefs (
          userId INTEGER PRIMARY KEY,
          noticesPaused INTEGER NOT NULL DEFAULT 0,
          pausedAt TEXT,
          timezone TEXT NOT NULL DEFAULT 'Europe/Madrid',
          morningEnabled INTEGER NOT NULL DEFAULT 0,
          morningHour INTEGER NOT NULL DEFAULT 8,
          morningMinute INTEGER NOT NULL DEFAULT 0,
          eveningEnabled INTEGER NOT NULL DEFAULT 0,
          eveningHour INTEGER NOT NULL DEFAULT 20,
          eveningMinute INTEGER NOT NULL DEFAULT 0,
          quietStartHour INTEGER NOT NULL DEFAULT 22,
          quietEndHour INTEGER NOT NULL DEFAULT 8,
          eventLeadNoReplyMinutes INTEGER NOT NULL DEFAULT 45,
          eventBudgetFollowupDays INTEGER NOT NULL DEFAULT 2,
          enabledEventsJson TEXT,
          lastNoticeAt TEXT,
          updatedAt TEXT NOT NULL
        )
      `);

      db.exec(`
        CREATE TABLE IF NOT EXISTS background_task_idempotency (
          idempotencyKey TEXT PRIMARY KEY,
          taskId TEXT NOT NULL,
          userId INTEGER NOT NULL,
          kind TEXT NOT NULL,
          outcomeJson TEXT,
          createdAt TEXT NOT NULL
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_bg_idem_user ON background_task_idempotency(userId, taskId)");
    } catch (e: any) {
      console.warn("⚠️ Error creando tablas background_tasks*:", e.message);
    }
  },
  16: () => {
    const addCol = (colDef: string) => {
      try {
        db.exec(`ALTER TABLE background_tasks ADD COLUMN ${colDef}`);
      } catch (e: any) {
        if (!String(e?.message || "").toLowerCase().includes("duplicate column")) {
          console.warn("⚠️ Error añadiendo columna en background_tasks:", e?.message || e);
        }
      }
    };
    addCol("approvalExpiresAt TEXT");
    addCol("cancelRequested INTEGER NOT NULL DEFAULT 0");
    addCol("deliveryStartedAt TEXT");
    addCol("retentionPurgedAt TEXT");
    try {
      db.exec("CREATE INDEX IF NOT EXISTS idx_bg_tasks_retention ON background_tasks(status, completedAt, updatedAt)");
    } catch {}
  },
  17: () => {
    const addPrefCol = (colDef: string) => {
      try {
        db.exec(`ALTER TABLE background_task_prefs ADD COLUMN ${colDef}`);
      } catch (e: any) {
        if (!String(e?.message || "").toLowerCase().includes("duplicate column")) {
          console.warn("⚠️ Error añadiendo columna en background_task_prefs:", e?.message || e);
        }
      }
    };
    addPrefCol("briefingEnabled INTEGER NOT NULL DEFAULT 0");
    addPrefCol("briefingHour INTEGER NOT NULL DEFAULT 6");
    addPrefCol("briefingMinute INTEGER NOT NULL DEFAULT 30");
    addPrefCol("briefingSource TEXT DEFAULT NULL");
    addPrefCol("quietHoursCustom INTEGER NOT NULL DEFAULT 0");

    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS morning_news_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          userId INTEGER NOT NULL,
          canonicalUrl TEXT NOT NULL,
          normalizedTitle TEXT NOT NULL,
          section TEXT NOT NULL,
          source TEXT,
          publishedAt TEXT,
          sentDateYmd TEXT NOT NULL,
          createdAt TEXT NOT NULL
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_mnh_user_url ON morning_news_history(userId, canonicalUrl)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_mnh_user_title ON morning_news_history(userId, normalizedTitle)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_mnh_user_date ON morning_news_history(userId, sentDateYmd)");

      db.exec(`
        CREATE TABLE IF NOT EXISTS morning_reflection_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          userId INTEGER NOT NULL,
          sentDateYmd TEXT NOT NULL,
          themeKey TEXT NOT NULL,
          quoteHash TEXT NOT NULL,
          reflectionExcerpt TEXT,
          createdAt TEXT NOT NULL
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_mrh_user_date ON morning_reflection_history(userId, sentDateYmd)");
    } catch (e: any) {
      console.warn("⚠️ Error creando tablas morning_*_history:", e.message);
    }
  },
  18: () => {
    try {
      db.exec("ALTER TABLE background_task_prefs ADD COLUMN briefingSource TEXT DEFAULT NULL");
    } catch (e: any) {
      if (!String(e?.message || "").toLowerCase().includes("duplicate column")) {
        console.warn("⚠️ Error añadiendo columna briefingSource:", e?.message || e);
      }
    }
    try {
      // Un estado previo desconocido o migrado por defecto jamás otorga autorización automática de briefing.
      db.exec(
        "UPDATE background_task_prefs SET briefingEnabled = 0 WHERE briefingEnabled = 1 AND (briefingSource IS NULL OR briefingSource = '')"
      );
    } catch {}
  },
  19: () => {
    const addCol = (colDef: string) => {
      try {
        db.exec(`ALTER TABLE background_tasks ADD COLUMN ${colDef}`);
      } catch (e: any) {
        if (!String(e?.message || "").toLowerCase().includes("duplicate column")) {
          console.warn("⚠️ Error añadiendo columna en background_tasks (v19):", e?.message || e);
        }
      }
    };
    addCol("scheduledAt TEXT DEFAULT NULL");
    addCol("deliveryFormat TEXT NOT NULL DEFAULT 'text'");
    try {
      db.exec("CREATE INDEX IF NOT EXISTS idx_bg_tasks_scheduled ON background_tasks(userId, scheduledAt, status)");
    } catch {}
  }
};

const targetVersion = Math.max(...Object.keys(migrations).map(Number));
for (let v = currentVersion + 1; v <= targetVersion; v++) {
  console.log(`📦 [DB] Aplicando migración de esquema versión ${v}...`);
  try {
    db.transaction(() => {
      migrations[v]();
      db.prepare("INSERT INTO schema_migrations (version) VALUES (?)").run(v);
    })();
    console.log(`✅ [DB] Migración de esquema versión ${v} completada.`);
  } catch (err: any) {
    console.error(`❌ [DB] Error aplicando migración versión ${v}:`, err.message);
    throw err;
  }
}

export const dbService = {
  setUserEmail: async (userId: number, email: string) => {
    const stmt = db.prepare("INSERT INTO user_accounts (userId, email) VALUES (?, ?) ON CONFLICT(userId) DO UPDATE SET email = excluded.email");
    stmt.run(userId, email);

    if (config.db.useFirebase) {
      await firestoreService.setUserEmail(userId, email);
    }
  },

  getUserEmail: async (userId: number): Promise<string | null> => {
    if (config.db.useFirebase) {
      const email = await firestoreService.getUserEmail(userId);
      if (email) return email;
    }

    const stmt = db.prepare("SELECT email FROM user_accounts WHERE userId = ?");
    const row = stmt.get(userId) as { email: string } | undefined;
    return row ? row.email : null;
  },

  hasProvisionedClientAccount: (userId: number): boolean => {
    if (!Number.isFinite(userId) || userId <= 0) return false;
    try {
      return Boolean(
        db.prepare("SELECT 1 FROM user_accounts WHERE userId = ? LIMIT 1").get(userId) ||
        db.prepare("SELECT 1 FROM user_subscriptions WHERE userId = ? LIMIT 1").get(userId) ||
        db.prepare("SELECT 1 FROM user_tokens WHERE userId = ? LIMIT 1").get(userId) ||
        db.prepare("SELECT 1 FROM unipile_accounts WHERE userId = ? LIMIT 1").get(userId)
      );
    } catch {
      return false;
    }
  },

  getAllUsers: async (): Promise<{ userId: number; email: string }[]> => {
    if (config.db.useFirebase) {
      try {
        const users = await firestoreService.getAllUsers();
        if (users.length > 0) return users;
      } catch (error) {
        console.error("Error obteniendo usuarios de Firestore:", error);
      }
    }
    const stmt = db.prepare("SELECT userId, email FROM user_accounts");
    return stmt.all() as { userId: number; email: string }[];
  },

  addMessage: async (userId: number, role: string, content: string) => {
    // Compactar solo mensajes individuales verdaderamente gigantes (>24k chars, p.ej. logs pegados)
    // para no saturar SQLite, Drive ni la ventana de tokens en turnos posteriores.
    let storedContent = typeof content === "string" ? content : String(content ?? "");
    const MAX_STORED_MESSAGE_CHARS = 24000;
    if (storedContent.length > MAX_STORED_MESSAGE_CHARS) {
      const head = storedContent.slice(0, 14500).trimEnd();
      const tail = storedContent.slice(-9000).trimStart();
      const omitted = Math.max(0, storedContent.length - 14500 - 9000);
      storedContent =
        `${head}\n\n... [mensaje gigante compactado al guardar: ${omitted} caracteres centrales omitidos] ...\n\n${tail}`;
    }

    // Siempre guardamos en local como respaldo
    const stmt = db.prepare("INSERT INTO messages (userId, role, content) VALUES (?, ?, ?)");
    stmt.run(userId, role, storedContent);

    if (config.db.useFirebase) {
      await firestoreService.addMessage(userId, role, storedContent);
    }
  },

  getHistory: async (userId: number, limit: number = 20) => {
    if (config.db.useFirebase) {
      const history = await firestoreService.getHistory(userId, limit);
      if (history.length > 0) return history;
    }

    // Fallback a local si Firebase está desactivado o no hay datos
    const stmt = db.prepare("SELECT role, content FROM messages WHERE userId = ? ORDER BY timestamp DESC, id DESC LIMIT ?");
    const rows = stmt.all(userId, limit) as { role: string, content: string }[];
    return rows.reverse().map(row => ({
      role: row.role as "user" | "assistant" | "system",
      content: row.content
    }));
  },

  getLastAssistantMessage: async (userId: number): Promise<string | null> => {
    if (!userId) return null;
    try {
      const row: any = db
        .prepare("SELECT content FROM messages WHERE userId = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1")
        .get(userId);
      if (row?.content && String(row.content).trim().length > 0) {
        return String(row.content);
      }
    } catch {}
    try {
      const hist = await dbService.getHistory(userId, 12);
      for (let i = hist.length - 1; i >= 0; i--) {
        if (hist[i]?.role === "assistant" && String(hist[i]?.content || "").trim().length > 0) {
          return String(hist[i].content);
        }
      }
    } catch {}
    return null;
  },

  hasLocalHistory: (userId: number): boolean => {
    try {
      const stmt = db.prepare("SELECT 1 FROM messages WHERE userId = ? LIMIT 1");
      return stmt.get(userId) !== undefined;
    } catch {
      return false;
    }
  },

  searchMessagesByTopic: async (userId: number, keywords: string[]) => {
    if (!keywords || keywords.length === 0) return [];
    try {
      const conditions = keywords.map(() => "content LIKE ?").join(" OR ");
      const params = keywords.map(k => `%${k}%`);
      const stmt = db.prepare(`SELECT timestamp, role, content FROM messages WHERE userId = ? AND (${conditions}) ORDER BY id ASC`);
      return stmt.all(userId, ...params) as { timestamp: string; role: string; content: string }[];
    } catch (err: any) {
      console.error("Error buscando mensajes por tema en DB:", err.message);
      return [];
    }
  },

  getTodayMessages: async (userId: number): Promise<{ role: string; content: string; timestamp: string }[]> => {
    const stmt = db.prepare(`
      SELECT role, content, datetime(timestamp, 'localtime') as localTimestamp 
      FROM messages 
      WHERE userId = ? AND date(timestamp, 'localtime') = date('now', 'localtime')
      ORDER BY id ASC
    `);
    const rows = stmt.all(userId) as { role: string; content: string; localTimestamp: string }[];
    return rows.map(r => ({
      role: r.role,
      content: r.content,
      timestamp: r.localTimestamp
    }));
  },

  isAwaitingSearchResponse: async (userId: number): Promise<boolean> => {
    try {
      const stmt = db.prepare("SELECT role, content FROM messages WHERE userId = ? ORDER BY timestamp DESC, id DESC LIMIT 2");
      const rows = stmt.all(userId) as { role: string; content: string }[];
      if (rows.length > 0) {
        const assistantMsg = rows.find(r => r.role === "assistant");
        if (assistantMsg) {
          const content = assistantMsg.content.toLowerCase();
          return /voy a buscar|un momento|dejame buscar|déjame buscar|buscando|espera|procesando|analizando/i.test(content);
        }
      }
      return false;
    } catch {
      return false;
    }
  },

  clearHistory: async (userId: number) => {
    const stmt = db.prepare("DELETE FROM messages WHERE userId = ?");
    stmt.run(userId);

    if (config.db.useFirebase) {
      await firestoreService.clearHistory(userId);
    }
  },

  saveUserToken: async (userId: number, token: any) => {
    const stmt = db.prepare("INSERT INTO user_tokens (userId, token) VALUES (?, ?) ON CONFLICT(userId) DO UPDATE SET token = excluded.token");
    stmt.run(userId, JSON.stringify(token));

    if (config.db.useFirebase) {
      await firestoreService.saveUserToken(userId, token);
    }
  },

  getUserToken: async (userId: number): Promise<any | null> => {
    if (config.db.useFirebase) {
      const token = await firestoreService.getUserToken(userId);
      if (token) return token;
    }

    try {
      const stmt = db.prepare("SELECT token FROM user_tokens WHERE userId = ?");
      const row = stmt.get(userId) as { token: string } | undefined;
      if (row) {
        let parsed: any;
        try {
          parsed = JSON.parse(row.token);
        } catch (parseErr: any) {
          console.error(`❌ [DB] Token OAuth corrupto en user_tokens actor=${formatDbUserAlias(userId)}: ${parseErr?.message || parseErr}`);
          return null;
        }
        if (config.db.useFirebase && parsed?.refresh_token) {
          // Auto-curación si Firestore perdió el documento pero SQLite del volumen aún lo conserva
          firestoreService.saveUserToken(userId, parsed).catch(() => {});
        }
        return parsed;
      }
      return null;
    } catch (dbErr: any) {
      console.error(`❌ [DB] Error leyendo user_tokens actor=${formatDbUserAlias(userId)}: ${dbErr?.message || dbErr}`);
      return null;
    }
  },

  deleteUserToken: async (userId: number): Promise<void> => {
    const stmt = db.prepare("DELETE FROM user_tokens WHERE userId = ?");
    stmt.run(userId);

    if (config.db.useFirebase) {
      await firestoreService.deleteUserToken(userId);
    }
  },

  saveSystemToken: async (key: string, token: any): Promise<void> => {
    const stmt = db.prepare(
      "INSERT INTO system_tokens (key, token, updatedAt) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET token = excluded.token, updatedAt = CURRENT_TIMESTAMP"
    );
    stmt.run(key, JSON.stringify(token));

    if (config.db.useFirebase) {
      await firestoreService.saveSystemToken(key, token);
    }
  },

  getSystemToken: async (key: string): Promise<any | null> => {
    if (config.db.useFirebase) {
      const token = await firestoreService.getSystemToken(key);
      if (token) return token;
    }

    try {
      const stmt = db.prepare("SELECT token FROM system_tokens WHERE key = ?");
      const row = stmt.get(key) as { token: string } | undefined;
      if (!row) return null;
      return JSON.parse(row.token);
    } catch (err: any) {
      console.error(`❌ [DB] Token de sistema corrupto o ilegible para key=${key}: ${err?.message || err}`);
      return null;
    }
  },

  saveDriveFolder: async (userId: number, pathStr: string, folderId: string): Promise<void> => {
    try {
      const stmt = db.prepare("INSERT INTO drive_folders (userId, path, folderId) VALUES (?, ?, ?) ON CONFLICT(userId, path) DO UPDATE SET folderId = excluded.folderId");
      stmt.run(userId, pathStr, folderId);
    } catch (e: any) {
      console.warn("⚠️ Error guardando carpeta de Drive en DB:", e.message);
    }
  },

  getDriveFolder: async (userId: number, pathStr: string): Promise<string | null> => {
    try {
      const stmt = db.prepare("SELECT folderId FROM drive_folders WHERE userId = ? AND path = ?");
      const row = stmt.get(userId, pathStr) as { folderId: string } | undefined;
      return row ? row.folderId : null;
    } catch {
      return null;
    }
  },

  clearDriveFolders: async (userId: number): Promise<void> => {
    try {
      const stmt = db.prepare("DELETE FROM drive_folders WHERE userId = ?");
      stmt.run(userId);
    } catch {}
  },

  deleteDriveFolder: async (userId: number, pathStr: string): Promise<void> => {
    try {
      const stmt = db.prepare("DELETE FROM drive_folders WHERE userId = ? AND path = ?");
      stmt.run(userId, pathStr);
    } catch (e: any) {
      console.warn("⚠️ Error eliminando carpeta de Drive en DB:", e.message);
    }
  },

  deleteDriveFolderById: async (userId: number, folderId: string): Promise<void> => {
    try {
      const stmt = db.prepare("DELETE FROM drive_folders WHERE userId = ? AND folderId = ?");
      stmt.run(userId, folderId);
    } catch (e: any) {
      console.warn("⚠️ Error eliminando carpeta de Drive por ID en DB:", e.message);
    }
  },

  deleteDriveFoldersStartingWith: async (userId: number, prefix: string): Promise<void> => {
    try {
      const stmt = db.prepare("DELETE FROM drive_folders WHERE userId = ? AND (path = ? OR path LIKE ?)");
      stmt.run(userId, prefix, `${prefix}/%`);
    } catch (e: any) {
      console.warn("⚠️ Error eliminando carpetas por prefijo en DB:", e.message);
    }
  },

  listDriveFoldersByPrefix: async (
    userId: number,
    prefix: string
  ): Promise<Array<{ path: string; folderId: string }>> => {
    try {
      const stmt = db.prepare("SELECT path, folderId FROM drive_folders WHERE userId = ? AND path LIKE ?");
      return (stmt.all(userId, `${prefix}%`) as Array<{ path: string; folderId: string }>) || [];
    } catch {
      return [];
    }
  },

  getMuteVoice: async (userId: number): Promise<boolean> => {
    try {
      const stmt = db.prepare("SELECT muteVoice FROM user_settings WHERE userId = ?");
      const row = stmt.get(userId) as { muteVoice: number } | undefined;
      return row ? row.muteVoice === 1 : false;
    } catch {
      return false;
    }
  },

  setMuteVoice: async (userId: number, mute: boolean) => {
    try {
      const stmt = db.prepare("INSERT INTO user_settings (userId, muteVoice) VALUES (?, ?) ON CONFLICT(userId) DO UPDATE SET muteVoice = excluded.muteVoice");
      stmt.run(userId, mute ? 1 : 0);
    } catch (err: any) {
      console.error("Error guardando settings de voz:", err.message);
    }
  },

  getUserVoice: async (userId: number): Promise<string> => {
    try {
      const stmt = db.prepare("SELECT preferredVoice FROM user_settings WHERE userId = ?");
      const row = stmt.get(userId) as { preferredVoice?: string } | undefined;
      return row?.preferredVoice || "Alvaro";
    } catch {
      return "Alvaro";
    }
  },

  setUserVoice: async (userId: number, voice: string): Promise<void> => {
    try {
      const stmt = db.prepare(
        "INSERT INTO user_settings (userId, preferredVoice) VALUES (?, ?) ON CONFLICT(userId) DO UPDATE SET preferredVoice = excluded.preferredVoice"
      );
      stmt.run(userId, voice);
    } catch (err: any) {
      console.error("Error guardando preferredVoice en BD:", err.message);
    }
  },

  getCustomPrompt: async (userId: number): Promise<string | null> => {
    try {
      const stmt = db.prepare("SELECT customPrompt FROM user_settings WHERE userId = ?");
      const row = stmt.get(userId) as { customPrompt: string | null } | undefined;
      return row ? row.customPrompt : null;
    } catch {
      return null;
    }
  },

  setCustomPrompt: async (userId: number, prompt: string) => {
    try {
      const stmt = db.prepare("INSERT INTO user_settings (userId, customPrompt) VALUES (?, ?) ON CONFLICT(userId) DO UPDATE SET customPrompt = excluded.customPrompt");
      stmt.run(userId, prompt);
    } catch (err: any) {
      console.error("Error guardando customPrompt en BD:", err.message);
    }
  },

  logSecurityIncident: async (userId: number, username: string | null, reason: string) => {
    try {
      const stmt = db.prepare("INSERT INTO security_incidents (userId, username, reason) VALUES (?, ?, ?)");
      stmt.run(userId, username, reason);
      console.log("🔒 Incidente de seguridad registrado en la base de datos.");
    } catch (err: any) {
      console.error("Error guardando incidente de seguridad en BD:", err.message);
    }
  },

  getSecurityStats: async (): Promise<{
    total: number;
    today: number;
    week: number;
    byType: { [key: string]: number };
  }> => {
    try {
      const totalRow = db.prepare("SELECT COUNT(*) as count FROM security_incidents").get() as { count: number };
      const todayRow = db.prepare("SELECT COUNT(*) as count FROM security_incidents WHERE timestamp >= datetime('now', 'start of day')").get() as { count: number };
      const weekRow = db.prepare("SELECT COUNT(*) as count FROM security_incidents WHERE timestamp >= datetime('now', '-7 days')").get() as { count: number };
      
      const allIncidents = db.prepare("SELECT reason FROM security_incidents").all() as { reason: string }[];
      
      const byType: { [key: string]: number } = {
        "Inyección de Comandos": 0,
        "Archivo Bloqueado": 0,
        "Rate Limit Excedido": 0,
        "Violación de CSP": 0,
        "Otro": 0
      };

      for (const row of allIncidents) {
        const r = row.reason;
        if (r.includes("CSP")) {
          byType["Violación de CSP"]++;
        } else if (r.includes("Rate Limit")) {
          byType["Rate Limit Excedido"]++;
        } else if (r.includes("ejecutable") || r.includes("extensión") || r.includes("Archivo ejecutable")) {
          byType["Archivo Bloqueado"]++;
        } else if (r.includes("Inyección") || r.includes("comando") || r.includes("destructivas") || r.includes("consola")) {
          byType["Inyección de Comandos"]++;
        } else {
          byType["Otro"]++;
        }
      }

      return {
        total: totalRow?.count || 0,
        today: todayRow?.count || 0,
        week: weekRow?.count || 0,
        byType
      };
    } catch (err: any) {
      console.error("Error obteniendo estadísticas de seguridad:", err.message);
      return { total: 0, today: 0, week: 0, byType: {} };
    }
  },

  getRecentIncidents: async (filter?: string, limit: number = 10): Promise<any[]> => {
    try {
      let query = "SELECT id, userId, username, reason, datetime(timestamp, 'localtime') as timestamp FROM security_incidents";
      const params: any[] = [];
      
      if (filter === "hoy") {
        query += " WHERE timestamp >= datetime('now', 'start of day')";
      } else if (filter === "semana") {
        query += " WHERE timestamp >= datetime('now', '-7 days')";
      }
      
      query += " ORDER BY id DESC LIMIT ?";
      params.push(limit);
      
      return db.prepare(query).all(...params);
    } catch (err: any) {
      console.error("Error obteniendo incidentes filtrados:", err.message);
      return [];
    }
  },

  // Exportar todos para CSV
  getAllIncidentsForExport: async (): Promise<any[]> => {
    try {
      return db.prepare("SELECT id, userId, username, reason, datetime(timestamp, 'localtime') as timestamp FROM security_incidents ORDER BY id DESC").all();
    } catch (err: any) {
      console.error("Error obteniendo todos los incidentes:", err.message);
      return [];
    }
  },

  getSubscription: async (userId: number): Promise<{
    userId: number;
    stripeCustomerId: string | null;
    stripeSubscriptionId: string | null;
    status: string;
    trialEndsAt: string;
    plan?: string | null;
  } | null> => {
    if (config.db.useFirebase) {
      const fbSub = await firestoreService.getUserSubscription(userId);
      if (fbSub) {
        return {
          userId,
          stripeCustomerId: fbSub.stripeCustomerId || null,
          stripeSubscriptionId: fbSub.stripeSubscriptionId || null,
          status: fbSub.status,
          trialEndsAt: fbSub.trialEndsAt || "",
          plan: fbSub.plan || null,
        };
      }
    }
    try {
      const stmt = db.prepare("SELECT * FROM user_subscriptions WHERE userId = ?");
      const row = stmt.get(userId) as any;
      return row || null;
    } catch {
      return null;
    }
  },

  createOrUpdateSubscription: async (
    userId: number,
    status: string,
    stripeCustomerId: string | null,
    stripeSubscriptionId: string | null,
    trialEndsAt: string | null,
    plan?: string | null
  ) => {
    const stmt = db.prepare(`
      INSERT INTO user_subscriptions (userId, status, stripeCustomerId, stripeSubscriptionId, trialEndsAt, plan)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(userId) DO UPDATE SET
        status = excluded.status,
        stripeCustomerId = COALESCE(excluded.stripeCustomerId, user_subscriptions.stripeCustomerId),
        stripeSubscriptionId = COALESCE(excluded.stripeSubscriptionId, user_subscriptions.stripeSubscriptionId),
        trialEndsAt = COALESCE(excluded.trialEndsAt, user_subscriptions.trialEndsAt),
        plan = COALESCE(excluded.plan, user_subscriptions.plan)
    `);
    stmt.run(userId, status, stripeCustomerId, stripeSubscriptionId, trialEndsAt, plan ?? null);

    let persistedRow: {
      stripeCustomerId?: string | null;
      stripeSubscriptionId?: string | null;
      trialEndsAt?: string | null;
      plan?: string | null;
    } | undefined;
    try {
      persistedRow = db
        .prepare("SELECT stripeCustomerId, stripeSubscriptionId, trialEndsAt, plan FROM user_subscriptions WHERE userId = ?")
        .get(userId) as any;
    } catch {}

    if (config.db.useFirebase) {
      await firestoreService.saveUserSubscription(userId, {
        status,
        stripeCustomerId: persistedRow?.stripeCustomerId ?? stripeCustomerId,
        stripeSubscriptionId: persistedRow?.stripeSubscriptionId ?? stripeSubscriptionId,
        trialEndsAt: persistedRow?.trialEndsAt ?? trialEndsAt,
        plan: persistedRow?.plan ?? plan ?? null,
      });
    }
  },

  checkUserBillingStatus: async (userId: number): Promise<{ isBlocked: boolean; status: string; trialEndsAt: string; plan?: string | null }> => {
    // Bypass incondicional del administrador Jesús
    if (userId === 1572946817) {
      return { isBlocked: false, status: "active", trialEndsAt: new Date(Date.now() + 365*24*60*60*1000).toISOString(), plan: "admin" };
    }
    const sub = await dbService.getSubscription(userId);
    const now = new Date();
    
    if (!sub) {
      // Compatibilidad retroactiva: si ya vinculó Google previamente (/auth), inicia o mantiene su prueba de 7 días.
      // Si aún NO ha vinculado Google, entra en Modo Free Conversacional (sin herramientas ni OCR) hasta que haga /auth.
      const existingTok = await dbService.getUserToken(userId).catch(() => null);
      if (existingTok && existingTok.refresh_token) {
        const trialEnds = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
        const trialEndsStr = trialEnds.toISOString();
        await dbService.createOrUpdateSubscription(userId, "trialing", null, null, trialEndsStr, "trial");
        return { isBlocked: false, status: "trialing", trialEndsAt: trialEndsStr, plan: "trial" };
      }
      return { isBlocked: false, status: "free", trialEndsAt: "", plan: "free" };
    }
    
    if (sub.status === "active") {
      return { isBlocked: false, status: "active", trialEndsAt: sub.trialEndsAt, plan: sub.plan || "coreagent" };
    }
    
    if (sub.status === "trialing") {
      const trialEnds = new Date(sub.trialEndsAt);
      if (now.getTime() < trialEnds.getTime()) {
        return { isBlocked: false, status: "trialing", trialEndsAt: sub.trialEndsAt, plan: sub.plan || "trial" };
      } else {
        // La prueba ha expirado: el usuario baja al Modo Gratuito Conversacional salvo que active suscripción
        return { isBlocked: true, status: "trialing", trialEndsAt: sub.trialEndsAt, plan: sub.plan || "trial" };
      }
    }
    
    // Cualquier otro estado (past_due, canceled)
    return { isBlocked: true, status: sub.status, trialEndsAt: sub.trialEndsAt, plan: sub.plan || null };
  },

  activateTrialOnAuth: async (userId: number): Promise<{ started: boolean; trialEndsAt: string }> => {
    if (!userId || userId === 1572946817) return { started: false, trialEndsAt: "" };
    const existing = await dbService.getSubscription(userId);
    if (existing) {
      return { started: false, trialEndsAt: existing.trialEndsAt || "" };
    }
    const trialEndsStr = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    await dbService.createOrUpdateSubscription(userId, "trialing", null, null, trialEndsStr, "trial");
    return { started: true, trialEndsAt: trialEndsStr };
  },

  getUserIdByStripeCustomerId: async (stripeCustomerId: string): Promise<number | null> => {
    try {
      const stmt = db.prepare("SELECT userId FROM user_subscriptions WHERE stripeCustomerId = ?");
      const row = stmt.get(stripeCustomerId) as { userId: number } | undefined;
      return row ? row.userId : null;
    } catch {
      return null;
    }
  },

  getUserIdByStripeSubscriptionId: async (stripeSubscriptionId: string): Promise<number | null> => {
    try {
      const stmt = db.prepare("SELECT userId FROM user_subscriptions WHERE stripeSubscriptionId = ?");
      const row = stmt.get(stripeSubscriptionId) as { userId: number } | undefined;
      return row ? row.userId : null;
    } catch {
      return null;
    }
  },

  listSubscriptions: (limit: number = 30): Array<{
    userId: number;
    status: string;
    plan: string | null;
    trialEndsAt: string;
    stripeCustomerId: string | null;
  }> => {
    try {
      const stmt = db.prepare(
        "SELECT userId, status, plan, trialEndsAt, stripeCustomerId FROM user_subscriptions ORDER BY rowid DESC LIMIT ?"
      );
      return stmt.all(limit) as any[];
    } catch {
      return [];
    }
  },

  migrateToCloud: async () => {
    console.log("🚛 Iniciando migración a la nube...");
    const allMessages = db.prepare("SELECT userId, role, content FROM messages").all() as any[];
    
    for (const msg of allMessages) {
      await firestoreService.addMessage(msg.userId, msg.role, msg.content);
    }
    console.log(`✅ Migración completada: ${allMessages.length} mensajes subidos.`);
  },

  getConfigSyncInfo: async (userId: number): Promise<{ lastSyncTime: string | null, lastSyncSize: number | null }> => {
    try {
      const stmt = db.prepare("SELECT configLastSyncTime, configLastSyncSize FROM user_settings WHERE userId = ?");
      const row = stmt.get(userId) as any;
      return {
        lastSyncTime: row?.configLastSyncTime || null,
        lastSyncSize: row?.configLastSyncSize !== undefined && row?.configLastSyncSize !== null ? Number(row.configLastSyncSize) : null
      };
    } catch {
      return { lastSyncTime: null, lastSyncSize: null };
    }
  },

  setConfigSyncInfo: async (userId: number, lastSyncTime: string, lastSyncSize: number): Promise<void> => {
    try {
      const stmt = db.prepare(`
        INSERT INTO user_settings (userId, configLastSyncTime, configLastSyncSize)
        VALUES (?, ?, ?)
        ON CONFLICT(userId) DO UPDATE SET
          configLastSyncTime = excluded.configLastSyncTime,
          configLastSyncSize = excluded.configLastSyncSize
      `);
      stmt.run(userId, lastSyncTime, lastSyncSize);
    } catch (err: any) {
      console.error(`❌ Error en setConfigSyncInfo actor=${formatDbUserAlias(userId)}:`, err.message);
    }
  },

  recordAnalyticsEvent: (
    eventType: string,
    channel: string,
    actorId: string,
    metadata?: string | null
  ): void => {
    try {
      const stmt = db.prepare(
        "INSERT INTO analytics_events (eventType, channel, actorId, metadata) VALUES (?, ?, ?, ?)"
      );
      stmt.run(eventType, channel, actorId, metadata || null);
    } catch (err: any) {
      console.warn("⚠️ [Analytics] No se pudo guardar evento:", err.message);
    }
  },

  getAnalyticsDashboardData: (range: "today" | "7d" | "30d" | "all" = "7d") => {
    const buildFilter = (col: string): string => {
      if (range === "today") return `date(${col}, 'localtime') = date('now', 'localtime')`;
      if (range === "7d") return `date(${col}, 'localtime') >= date('now', 'localtime', '-6 days')`;
      if (range === "30d") return `date(${col}, 'localtime') >= date('now', 'localtime', '-29 days')`;
      return "1=1";
    };

    const aFilter = buildFilter("createdAt");
    const mFilter = buildFilter("timestamp");
    const sFilter = buildFilter("timestamp");

    // 1. Agregación por eventType (total + actores únicos)
    const grouped = db.prepare(`
      SELECT eventType, COUNT(*) as total, COUNT(DISTINCT actorId) as uniqueActors
      FROM analytics_events
      WHERE ${aFilter}
      GROUP BY eventType
    `).all() as { eventType: string; total: number; uniqueActors: number }[];

    const byEvent: Record<string, { total: number; uniqueActors: number }> = {};
    for (const row of grouped) {
      byEvent[row.eventType] = {
        total: Number(row.total) || 0,
        uniqueActors: Number(row.uniqueActors) || 0
      };
    }

    const evTotal = (k: string) => byEvent[k]?.total || 0;
    const evUniq = (k: string) => byEvent[k]?.uniqueActors || 0;

    // 2. Nuevos usuarios en /start (isNewUser:true)
    const newStartRow = db.prepare(`
      SELECT COUNT(DISTINCT actorId) as cnt
      FROM analytics_events
      WHERE eventType = 'tg_start' AND ${aFilter} AND metadata LIKE '%"isNewUser":true%'
    `).get() as { cnt: number } | undefined;

    // 3. Usuarios activos de Telegram (histórico messages + eventos analítica deduplicados)
    const tgActiveRow = db.prepare(`
      SELECT COUNT(*) as cnt FROM (
        SELECT CAST(userId AS TEXT) as uid FROM messages WHERE userId > 0 AND ${mFilter}
        UNION
        SELECT CASE WHEN actorId LIKE 'tg:%' THEN SUBSTR(actorId, 4) ELSE actorId END as uid
        FROM analytics_events
        WHERE channel = 'telegram' AND ${aFilter}
      )
    `).get() as { cnt: number } | undefined;

    const tgMsgHistRow = db.prepare(`
      SELECT COUNT(*) as totalMsgs, COUNT(DISTINCT userId) as msgUsers
      FROM messages
      WHERE userId > 0 AND role = 'user' AND ${mFilter}
    `).get() as { totalMsgs: number; msgUsers: number } | undefined;

    // 4. Snapshot real actual del negocio y cuentas acumuladas
    const accountsRow = db.prepare("SELECT COUNT(*) as cnt FROM user_accounts").get() as { cnt: number } | undefined;
    const tokensRow = db.prepare("SELECT COUNT(*) as cnt FROM user_tokens").get() as { cnt: number } | undefined;
    const totalUsersEverRow = db.prepare("SELECT COUNT(DISTINCT userId) as cnt FROM messages WHERE userId > 0").get() as { cnt: number } | undefined;
    const totalMsgsEverRow = db.prepare("SELECT COUNT(*) as cnt FROM messages WHERE role = 'user'").get() as { cnt: number } | undefined;
    const secInRangeRow = db.prepare(`SELECT COUNT(*) as cnt FROM security_incidents WHERE ${sFilter}`).get() as { cnt: number } | undefined;
    const secTotalRow = db.prepare("SELECT COUNT(*) as cnt FROM security_incidents").get() as { cnt: number } | undefined;

    const subRows = db.prepare("SELECT status, COUNT(*) as cnt FROM user_subscriptions GROUP BY status").all() as {
      status: string;
      cnt: number;
    }[];
    const subscriptions = { active: 0, trialing: 0, canceled: 0, other: 0, total: 0 };
    for (const s of subRows) {
      const n = Number(s.cnt) || 0;
      subscriptions.total += n;
      if (s.status === "active") subscriptions.active += n;
      else if (s.status === "trialing") subscriptions.trialing += n;
      else if (s.status === "canceled") subscriptions.canceled += n;
      else subscriptions.other += n;
    }

    // 5. Series temporales (por hora si range === 'today', por día en el resto)
    const bucketExprA = range === "today" ? "strftime('%H:00', createdAt, 'localtime')" : "date(createdAt, 'localtime')";
    const bucketExprM = range === "today" ? "strftime('%H:00', timestamp, 'localtime')" : "date(timestamp, 'localtime')";

    const seriesAnalytics = db.prepare(`
      SELECT ${bucketExprA} as bucket, eventType, COUNT(*) as total, COUNT(DISTINCT actorId) as uniqueActors
      FROM analytics_events
      WHERE ${aFilter}
      GROUP BY bucket, eventType
      ORDER BY bucket ASC
    `).all() as { bucket: string; eventType: string; total: number; uniqueActors: number }[];

    const seriesMessages = db.prepare(`
      SELECT ${bucketExprM} as bucket, COUNT(*) as msgs, COUNT(DISTINCT userId) as users
      FROM messages
      WHERE userId > 0 AND role = 'user' AND ${mFilter}
      GROUP BY bucket
      ORDER BY bucket ASC
    `).all() as { bucket: string; msgs: number; users: number }[];

    const bucketMap = new Map<string, {
      bucket: string;
      webViews: number;
      webWidgetOpens: number;
      webChatUsers: number;
      webChatMessages: number;
      webBookings: number;
      tgStarts: number;
      tgActiveUsers: number;
      tgMessages: number;
      tgAuthRequested: number;
      tgAuthCompleted: number;
    }>();

    const ensureBucket = (bucket: string) => {
      let item = bucketMap.get(bucket);
      if (!item) {
        item = {
          bucket,
          webViews: 0,
          webWidgetOpens: 0,
          webChatUsers: 0,
          webChatMessages: 0,
          webBookings: 0,
          tgStarts: 0,
          tgActiveUsers: 0,
          tgMessages: 0,
          tgAuthRequested: 0,
          tgAuthCompleted: 0
        };
        bucketMap.set(bucket, item);
      }
      return item;
    };

    const pad2 = (n: number) => String(n).padStart(2, "0");
    if (range === "today") {
      const currentHour = new Date().getHours();
      for (let h = 0; h <= currentHour; h++) {
        ensureBucket(`${pad2(h)}:00`);
      }
    } else if (range === "7d" || range === "30d") {
      const days = range === "7d" ? 7 : 30;
      const now = new Date();
      for (let i = days - 1; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
        const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
        ensureBucket(key);
      }
    }

    for (const r of seriesAnalytics) {
      if (!r.bucket) continue;
      const b = ensureBucket(r.bucket);
      if (r.eventType === "web_landing_view") b.webViews += Number(r.total) || 0;
      else if (r.eventType === "web_widget_open") b.webWidgetOpens += Number(r.uniqueActors) || 0;
      else if (r.eventType === "web_chat_message") {
        b.webChatMessages += Number(r.total) || 0;
        b.webChatUsers += Number(r.uniqueActors) || 0;
      } else if (r.eventType === "web_booking_completed") b.webBookings += Number(r.total) || 0;
      else if (r.eventType === "tg_start") b.tgStarts += Number(r.uniqueActors) || 0;
      else if (r.eventType === "tg_message") b.tgMessages += Number(r.total) || 0;
      else if (r.eventType === "tg_auth_requested") b.tgAuthRequested += Number(r.total) || 0;
      else if (r.eventType === "tg_auth_completed") b.tgAuthCompleted += Number(r.total) || 0;
    }

    for (const m of seriesMessages) {
      if (!m.bucket) continue;
      const b = ensureBucket(m.bucket);
      b.tgActiveUsers = Math.max(b.tgActiveUsers, Number(m.users) || 0);
      b.tgMessages = Math.max(b.tgMessages, Number(m.msgs) || 0);
    }

    const dailySeries = Array.from(bucketMap.values()).sort((a, b) => a.bucket.localeCompare(b.bucket));

    // 6. Eventos recientes
    const recentEvents = db.prepare(`
      SELECT id, eventType, channel, actorId, metadata, datetime(createdAt, 'localtime') as createdAt
      FROM analytics_events
      ORDER BY id DESC
      LIMIT 40
    `).all() as {
      id: number;
      eventType: string;
      channel: string;
      actorId: string;
      metadata: string | null;
      createdAt: string;
    }[];

    return {
      range,
      generatedAt: new Date().toISOString(),
      summary: {
        webLandingViews: evTotal("web_landing_view"),
        webUniqueVisitors: evUniq("web_landing_view"),
        webWidgetOpens: evUniq("web_widget_open"),
        webChatUsers: evUniq("web_chat_message"),
        webChatMessages: evTotal("web_chat_message"),
        webBookings: evTotal("web_booking_completed"),

        tgStartsTotal: evTotal("tg_start"),
        tgStartUsers: evUniq("tg_start"),
        tgStartNewUsers: Number(newStartRow?.cnt) || 0,
        tgActiveUsers: Number(tgActiveRow?.cnt) || 0,
        tgMessagesTotal: Math.max(evTotal("tg_message"), Number(tgMsgHistRow?.totalMsgs) || 0),

        tgAuthRequested: evTotal("tg_auth_requested"),
        tgAuthRequestedUsers: evUniq("tg_auth_requested"),
        tgAuthCompleted: evTotal("tg_auth_completed"),
        tgAuthCompletedUsers: evUniq("tg_auth_completed"),
        tgAuthFailed: evTotal("tg_auth_failed"),
        ytAuthCompleted: evTotal("yt_auth_completed"),

        checkoutStarted: evTotal("checkout_started"),
        checkoutCompleted: evTotal("checkout_completed"),
        subscriptionCanceled: evTotal("subscription_canceled"),
        tgBillingBlocked: evTotal("tg_billing_blocked"),

        moduleMarketing: evTotal("module_marketing"),
        ytVideosPublished: evTotal("yt_video_published"),
        moduleEva: evTotal("module_eva"),
        moduleSetter: evTotal("module_setter"),
        unipileLeadsInbound: evTotal("unipile_lead_inbound"),
        unipileBookings: evTotal("unipile_booking_completed"),
        securityIncidentsInRange: Number(secInRangeRow?.cnt) || 0
      },
      snapshot: {
        linkedGoogleEmails: Number(accountsRow?.cnt) || 0,
        activeGoogleTokens: Number(tokensRow?.cnt) || 0,
        totalUsersWithMessages: Number(totalUsersEverRow?.cnt) || 0,
        totalUserMessagesAllTime: Number(totalMsgsEverRow?.cnt) || 0,
        totalSecurityIncidents: Number(secTotalRow?.cnt) || 0,
        subscriptions
      },
      dailySeries,
      recentEvents
    };
  },

  getAnalyticsEventsForExport: (range: "today" | "7d" | "30d" | "all" = "30d") => {
    let filter = "1=1";
    if (range === "today") filter = "date(createdAt, 'localtime') = date('now', 'localtime')";
    else if (range === "7d") filter = "date(createdAt, 'localtime') >= date('now', 'localtime', '-6 days')";
    else if (range === "30d") filter = "date(createdAt, 'localtime') >= date('now', 'localtime', '-29 days')";
    return db.prepare(`
      SELECT id, eventType, channel, actorId, metadata, datetime(createdAt, 'localtime') as createdAt
      FROM analytics_events
      WHERE ${filter}
      ORDER BY id DESC
      LIMIT 5000
    `).all() as {
      id: number;
      eventType: string;
      channel: string;
      actorId: string;
      metadata: string | null;
      createdAt: string;
    }[];
  },

  upsertUnipileAccount: (
    accountId: string,
    userId: number,
    provider: string = "WHATSAPP",
    label?: string | null,
    status: string = "active"
  ): void => {
    const stmt = db.prepare(`
      INSERT INTO unipile_accounts (accountId, userId, provider, label, status, updatedAt)
      VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(accountId) DO UPDATE SET
        userId = excluded.userId,
        provider = excluded.provider,
        label = COALESCE(excluded.label, unipile_accounts.label),
        status = excluded.status,
        updatedAt = CURRENT_TIMESTAMP
    `);
    stmt.run(accountId, userId, String(provider || "WHATSAPP").toUpperCase(), label || null, status);
  },

  getUserIdByUnipileAccount: (accountId: string): number | null => {
    if (!accountId) return null;
    try {
      const row = db
        .prepare("SELECT userId FROM unipile_accounts WHERE accountId = ? AND status = 'active'")
        .get(accountId) as { userId: number } | undefined;
      return row ? Number(row.userId) : null;
    } catch {
      return null;
    }
  },

  getUserUnipileAccounts: (userId: number): UnipileAccountRow[] => {
    try {
      return db
        .prepare(
          "SELECT accountId, userId, provider, label, status, datetime(createdAt, 'localtime') as createdAt, datetime(updatedAt, 'localtime') as updatedAt FROM unipile_accounts WHERE userId = ? ORDER BY updatedAt DESC"
        )
        .all(userId) as UnipileAccountRow[];
    } catch {
      return [];
    }
  },

  getAllUnipileAccounts: (): UnipileAccountRow[] => {
    try {
      return db
        .prepare(
          "SELECT accountId, userId, provider, label, status, datetime(createdAt, 'localtime') as createdAt, datetime(updatedAt, 'localtime') as updatedAt FROM unipile_accounts ORDER BY updatedAt DESC"
        )
        .all() as UnipileAccountRow[];
    } catch {
      return [];
    }
  },

  countActiveUnipileAccounts: (): number => {
    try {
      const row = db
        .prepare("SELECT COUNT(*) as cnt FROM unipile_accounts WHERE status = 'active'")
        .get() as { cnt: number } | undefined;
      return Number(row?.cnt) || 0;
    } catch {
      return 0;
    }
  },

  unlinkUnipileAccount: (accountId: string, userId?: number): boolean => {
    try {
      const res = userId !== undefined
        ? db.prepare("DELETE FROM unipile_accounts WHERE accountId = ? AND userId = ?").run(accountId, userId)
        : db.prepare("DELETE FROM unipile_accounts WHERE accountId = ?").run(accountId);
      return res.changes > 0;
    } catch {
      return false;
    }
  },

  addWhatsAppOwnerIdentifier: (userId: number, rawIdentifier: string, label?: string): string => {
    const clean = String(rawIdentifier || "").trim();
    if (!clean) return "";
    const digitsOnly = clean.replace(/@.+$/, "").replace(/\D/g, "");
    const normalized = !clean.includes("chat") && /^\+?[\d\s()-]{8,18}(?:@s\.whatsapp\.net)?$/i.test(clean) && digitsOnly.length >= 8
      ? digitsOnly
      : clean;
    db.prepare(`
      INSERT INTO whatsapp_owner_chats (userId, identifier, label)
      VALUES (?, ?, ?)
      ON CONFLICT(userId, identifier) DO UPDATE SET label = COALESCE(excluded.label, whatsapp_owner_chats.label)
    `).run(userId, normalized, label || null);
    return normalized;
  },

  removeWhatsAppOwnerIdentifier: (userId: number, rawIdentifier: string): boolean => {
    const clean = String(rawIdentifier || "").trim();
    const digitsOnly = clean.replace(/@.+$/, "").replace(/\D/g, "");
    try {
      const r1 = db.prepare("DELETE FROM whatsapp_owner_chats WHERE userId = ? AND identifier = ?").run(userId, clean);
      const r2 = digitsOnly.length >= 8
        ? db.prepare("DELETE FROM whatsapp_owner_chats WHERE userId = ? AND identifier = ?").run(userId, digitsOnly)
        : { changes: 0 };
      return r1.changes + r2.changes > 0;
    } catch {
      return false;
    }
  },

  listWhatsAppOwnerIdentifiers: (userId: number): Array<{ identifier: string; label: string | null }> => {
    try {
      return db
        .prepare("SELECT identifier, label FROM whatsapp_owner_chats WHERE userId = ? ORDER BY createdAt DESC")
        .all(userId) as Array<{ identifier: string; label: string | null }>;
    } catch {
      return [];
    }
  },

  isAuthorizedWhatsAppOwner: (
    userId: number,
    chatId?: string,
    senderProviderId?: string,
    extraCandidates: string[] = [],
    opts: { includeEnvPhones?: boolean } = {}
  ): boolean => {
    if (!userId) return false;
    const cleanChat = String(chatId || "").trim();
    const cleanChatDigits = /^\+?[\d\s()-]{8,18}(?:@s\.whatsapp\.net)?$/i.test(cleanChat)
      ? cleanChat.replace(/@.+$/, "").replace(/\D/g, "")
      : "";
    const candidates = [senderProviderId, ...extraCandidates]
      .map((c) => String(c || "").trim())
      .filter(Boolean);
    const candidateDigits = candidates
      .map((c) => c.replace(/@.+$/, "").replace(/\D/g, ""))
      .filter((d) => d.length >= 8);
    if (cleanChatDigits.length >= 8 && !candidateDigits.includes(cleanChatDigits)) {
      candidateDigits.push(cleanChatDigits);
    }

    // WHATSAPP_OWNER_PHONES global de .env solo aplica cuando se pide explícitamente (admins),
    // garantizando aislamiento multi-tenant estricto entre cuentas de clientes.
    const envPhones = opts.includeEnvPhones
      ? String(process.env.WHATSAPP_OWNER_PHONES || "")
          .split(/[,\s;]+/)
          .map((p) => p.replace(/\D/g, ""))
          .filter((p) => p.length >= 8)
      : [];

    const saved = dbService.listWhatsAppOwnerIdentifiers(userId).map((r) => r.identifier);
    const allAllowed = [...saved, ...envPhones];

    for (const item of allAllowed) {
      if (!item) continue;
      if (cleanChat && item === cleanChat) return true;
      if (candidates.includes(item)) return true;
      const itemDigits = item.replace(/@.+$/, "").replace(/\D/g, "");
      if (itemDigits.length >= 8) {
        for (const cand of candidateDigits) {
          if (itemDigits === cand || itemDigits.endsWith(cand.slice(-9)) || cand.endsWith(itemDigits.slice(-9))) {
            return true;
          }
        }
      }
    }
    return false;
  },

  setSetterMode: (userId: number, mode: "hitl" | "auto"): void => {
    try {
      db.prepare(
        "INSERT INTO drive_folders (userId, path, folderId) VALUES (?, 'setter:MODE', ?) ON CONFLICT(userId, path) DO UPDATE SET folderId = excluded.folderId"
      ).run(userId, mode);
    } catch (e: any) {
      console.warn("⚠️ Error guardando setterMode en DB:", e.message);
    }
  },

  getSetterMode: (userId: number): "hitl" | "auto" => {
    try {
      const row = db
        .prepare("SELECT folderId FROM drive_folders WHERE userId = ? AND path = 'setter:MODE'")
        .get(userId) as { folderId: string } | undefined;
      return row?.folderId === "auto" ? "auto" : "hitl";
    } catch {
      return "hitl";
    }
  },

  getLinkedInDailyCounts: (dateStr: string): { date: string; accepts: number; messages: number } => {
    try {
      const row = db
        .prepare("SELECT date, accepts, messages FROM linkedin_daily_actions WHERE date = ?")
        .get(dateStr) as { date: string; accepts: number; messages: number } | undefined;
      return row || { date: dateStr, accepts: 0, messages: 0 };
    } catch {
      return { date: dateStr, accepts: 0, messages: 0 };
    }
  },

  incrementLinkedInDailyAction: (
    dateStr: string,
    kind: "accept" | "message",
    delta: number = 1
  ): { date: string; accepts: number; messages: number } => {
    const incAccept = kind === "accept" ? Math.max(0, delta) : 0;
    const incMessage = kind === "message" ? Math.max(0, delta) : 0;
    db.prepare(`
      INSERT INTO linkedin_daily_actions (date, accepts, messages, updatedAt)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(date) DO UPDATE SET
        accepts = accepts + excluded.accepts,
        messages = messages + excluded.messages,
        updatedAt = CURRENT_TIMESTAMP
    `).run(dateStr, incAccept, incMessage);
    return dbService.getLinkedInDailyCounts(dateStr);
  },

  logLinkedInAction: (entry: {
    date: string;
    userId: number;
    targetId: string;
    actionType: string;
    profileClass?: string;
    result: string;
    detail?: string;
  }): void => {
    try {
      db.prepare(`
        INSERT INTO linkedin_action_logs (date, userId, targetId, actionType, profileClass, result, detail)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        entry.date,
        entry.userId,
        entry.targetId,
        entry.actionType,
        entry.profileClass || null,
        entry.result,
        entry.detail || null
      );
    } catch (e: any) {
      console.warn("⚠️ Error guardando log LinkedIn en SQLite:", e.message);
    }
  },

  listLinkedInActionLogs: (dateStr?: string, limit: number = 50): Array<{
    id: number;
    date: string;
    userId: number;
    targetId: string;
    actionType: string;
    profileClass: string | null;
    result: string;
    detail: string | null;
    createdAt: string;
  }> => {
    try {
      if (dateStr) {
        return db
          .prepare("SELECT * FROM linkedin_action_logs WHERE date = ? ORDER BY id DESC LIMIT ?")
          .all(dateStr, limit) as any;
      }
      return db
        .prepare("SELECT * FROM linkedin_action_logs ORDER BY id DESC LIMIT ?")
        .all(limit) as any;
    } catch {
      return [];
    }
  },

  resetLinkedInDailyCountsForDate: (dateStr: string): void => {
    try {
      db.prepare("DELETE FROM linkedin_daily_actions WHERE date = ?").run(dateStr);
      db.prepare("DELETE FROM linkedin_action_logs WHERE date = ?").run(dateStr);
    } catch {}
  },

  getWhatsAppOutreachDailyCount: (userId: number, dateStr: string): number => {
    try {
      const row = db
        .prepare("SELECT sentCount FROM whatsapp_outreach_daily WHERE date = ? AND userId = ?")
        .get(dateStr, userId) as { sentCount: number } | undefined;
      return Number(row?.sentCount) || 0;
    } catch {
      return 0;
    }
  },

  incrementWhatsAppOutreachDailyCount: (userId: number, dateStr: string, delta: number = 1): number => {
    const inc = Math.max(0, delta);
    db.prepare(`
      INSERT INTO whatsapp_outreach_daily (date, userId, sentCount, updatedAt)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(date, userId) DO UPDATE SET
        sentCount = sentCount + excluded.sentCount,
        updatedAt = CURRENT_TIMESTAMP
    `).run(dateStr, userId, inc);
    return dbService.getWhatsAppOutreachDailyCount(userId, dateStr);
  },

  hasRecentWhatsAppOutreachToPhone: (userId: number, phoneDigits: string, cooldownDays: number = 14): boolean => {
    try {
      const row = db
        .prepare(`
          SELECT id FROM whatsapp_outreach_logs
          WHERE userId = ? AND phoneDigits = ? AND result = 'sent'
            AND datetime(createdAt) >= datetime('now', ?)
          LIMIT 1
        `)
        .get(userId, phoneDigits, `-${Math.max(1, cooldownDays)} days`) as { id: number } | undefined;
      return Boolean(row?.id);
    } catch {
      return false;
    }
  },

  logWhatsAppOutreach: (entry: {
    date: string;
    userId: number;
    phoneDigits: string;
    leadName?: string;
    company?: string;
    website?: string;
    unipileChatId?: string;
    messageText?: string;
    result: string;
    detail?: string;
  }): void => {
    try {
      db.prepare(`
        INSERT INTO whatsapp_outreach_logs (date, userId, phoneDigits, leadName, company, website, unipileChatId, messageText, result, detail)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        entry.date,
        entry.userId,
        entry.phoneDigits,
        entry.leadName || null,
        entry.company || null,
        entry.website || null,
        entry.unipileChatId || null,
        entry.messageText || null,
        entry.result,
        entry.detail || null
      );
    } catch (e: any) {
      console.warn("⚠️ Error guardando log WhatsApp outreach en SQLite:", e.message);
    }
  },

  getLatestWhatsAppOutreachByChatId: (userId: number, unipileChatId: string): {
    phoneDigits: string;
    leadName: string | null;
    company: string | null;
    website: string | null;
    messageText: string | null;
  } | null => {
    try {
      const row = db
        .prepare(`
          SELECT phoneDigits, leadName, company, website, messageText
          FROM whatsapp_outreach_logs
          WHERE userId = ? AND unipileChatId = ? AND result = 'sent'
          ORDER BY id DESC LIMIT 1
        `)
        .get(userId, unipileChatId) as any;
      return row || null;
    } catch {
      return null;
    }
  },

  getSetterHandoffState: (conversationKey: string): {
    conversationKey: string;
    userId: number;
    channel: string;
    leadName: string | null;
    triggerReason: string | null;
    handoffMessageSent: number;
    status: string;
    updatedAt: string;
  } | null => {
    if (!conversationKey) return null;
    try {
      const row = db
        .prepare("SELECT * FROM setter_handoff_conversations WHERE conversationKey = ?")
        .get(conversationKey) as any;
      return row || null;
    } catch {
      return null;
    }
  },

  setSetterHandoffPending: (params: {
    conversationKey: string;
    userId: number;
    channel: string;
    leadName?: string;
    triggerReason?: string;
    handoffMessageSent?: boolean;
    status?: "handoff_pending" | "declined_closed";
  }): void => {
    if (!params.conversationKey) return;
    const sentFlag = params.handoffMessageSent ? 1 : 0;
    const targetStatus = params.status || "handoff_pending";
    db.prepare(`
      INSERT INTO setter_handoff_conversations (
        conversationKey, userId, channel, leadName, triggerReason, handoffMessageSent, status, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(conversationKey) DO UPDATE SET
        leadName = COALESCE(excluded.leadName, setter_handoff_conversations.leadName),
        triggerReason = COALESCE(excluded.triggerReason, setter_handoff_conversations.triggerReason),
        handoffMessageSent = CASE
          WHEN excluded.handoffMessageSent = 1 THEN 1
          ELSE setter_handoff_conversations.handoffMessageSent
        END,
        status = excluded.status,
        updatedAt = CURRENT_TIMESTAMP
    `).run(
      params.conversationKey,
      params.userId,
      String(params.channel || "WHATSAPP").toUpperCase(),
      params.leadName || null,
      params.triggerReason || null,
      sentFlag,
      targetStatus
    );
  },

  clearSetterHandoff: (conversationKey: string): void => {
    if (!conversationKey) return;
    try {
      db.prepare("DELETE FROM setter_handoff_conversations WHERE conversationKey = ?").run(conversationKey);
    } catch {}
  },

  upsertSetterBooking: (params: {
    conversationKey: string;
    userId: number;
    unipileChatId?: string;
    channel: string;
    leadName: string;
    leadEmail?: string;
    eventId: string;
    eventTitle: string;
    eventLink: string;
    meetLink?: string;
    fechaCita: string;
    horaCita: string;
    slotLabel: string;
    sheetRecorded?: boolean;
    sheetLink?: string;
    alreadySentToLead?: boolean;
  }): void => {
    if (!params.conversationKey || !params.eventId) return;
    try {
      db.prepare(`
        INSERT INTO setter_booked_chats (
          conversationKey, userId, unipileChatId, channel, leadName, leadEmail,
          eventId, eventTitle, eventLink, meetLink, fechaCita, horaCita, slotLabel,
          sheetRecorded, sheetLink, alreadySentToLead, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(conversationKey) DO UPDATE SET
          unipileChatId = COALESCE(excluded.unipileChatId, setter_booked_chats.unipileChatId),
          leadName = excluded.leadName,
          leadEmail = COALESCE(excluded.leadEmail, setter_booked_chats.leadEmail),
          eventId = excluded.eventId,
          eventTitle = excluded.eventTitle,
          eventLink = excluded.eventLink,
          meetLink = COALESCE(excluded.meetLink, setter_booked_chats.meetLink),
          fechaCita = excluded.fechaCita,
          horaCita = excluded.horaCita,
          slotLabel = excluded.slotLabel,
          sheetRecorded = MAX(setter_booked_chats.sheetRecorded, excluded.sheetRecorded),
          sheetLink = COALESCE(excluded.sheetLink, setter_booked_chats.sheetLink),
          alreadySentToLead = MAX(setter_booked_chats.alreadySentToLead, excluded.alreadySentToLead),
          updatedAt = CURRENT_TIMESTAMP
      `).run(
        params.conversationKey,
        params.userId,
        params.unipileChatId || null,
        String(params.channel || "LINKEDIN").toUpperCase(),
        params.leadName,
        params.leadEmail ? params.leadEmail.trim().toLowerCase() : null,
        params.eventId,
        params.eventTitle,
        params.eventLink,
        params.meetLink || null,
        params.fechaCita,
        params.horaCita,
        params.slotLabel,
        params.sheetRecorded ? 1 : 0,
        params.sheetLink || null,
        params.alreadySentToLead ? 1 : 0
      );
    } catch (e: any) {
      console.warn("⚠️ Error guardando reserva Setter en SQLite:", e?.message || e);
    }
  },

  getSetterBookingByIdentity: (params: {
    userId: number;
    conversationKey?: string;
    unipileChatId?: string;
    leadEmail?: string;
    leadName?: string;
    todayYmd?: string;
  }): {
    conversationKey: string;
    userId: number;
    unipileChatId: string | null;
    channel: string;
    leadName: string;
    leadEmail: string | null;
    eventId: string;
    eventTitle: string;
    eventLink: string;
    meetLink: string | null;
    fechaCita: string;
    horaCita: string;
    slotLabel: string;
    sheetRecorded: boolean;
    sheetLink: string | null;
    alreadySentToLead: boolean;
  } | null => {
    const mapRow = (row: any) => {
      if (!row) return null;
      if (params.todayYmd && row.fechaCita && String(row.fechaCita) < params.todayYmd) {
        return null;
      }
      return {
        conversationKey: String(row.conversationKey),
        userId: Number(row.userId),
        unipileChatId: row.unipileChatId ? String(row.unipileChatId) : null,
        channel: String(row.channel || "LINKEDIN"),
        leadName: String(row.leadName || ""),
        leadEmail: row.leadEmail ? String(row.leadEmail) : null,
        eventId: String(row.eventId),
        eventTitle: String(row.eventTitle || "Reunión Silvania"),
        eventLink: String(row.eventLink || ""),
        meetLink: row.meetLink ? String(row.meetLink) : null,
        fechaCita: String(row.fechaCita || ""),
        horaCita: String(row.horaCita || ""),
        slotLabel: String(row.slotLabel || `${row.fechaCita} ${row.horaCita}`),
        sheetRecorded: Boolean(row.sheetRecorded),
        sheetLink: row.sheetLink ? String(row.sheetLink) : null,
        alreadySentToLead: Boolean(row.alreadySentToLead),
      };
    };

    try {
      if (params.conversationKey) {
        const byKey = mapRow(
          db.prepare("SELECT * FROM setter_booked_chats WHERE conversationKey = ? ORDER BY updatedAt DESC LIMIT 1").get(params.conversationKey)
        );
        if (byKey) return byKey;
      }
      if (params.unipileChatId && !params.unipileChatId.startsWith("sim_")) {
        const byChat = mapRow(
          db.prepare("SELECT * FROM setter_booked_chats WHERE userId = ? AND unipileChatId = ? ORDER BY updatedAt DESC LIMIT 1").get(
            params.userId,
            params.unipileChatId
          )
        );
        if (byChat) return byChat;
      }
      const cleanEmail = String(params.leadEmail || "").trim().toLowerCase();
      if (cleanEmail && cleanEmail.includes("@")) {
        const byEmail = mapRow(
          db.prepare("SELECT * FROM setter_booked_chats WHERE userId = ? AND LOWER(leadEmail) = ? ORDER BY updatedAt DESC LIMIT 1").get(
            params.userId,
            cleanEmail
          )
        );
        if (byEmail) return byEmail;
      }
      const cleanName = String(params.leadName || "").trim().toLowerCase();
      if (cleanName && cleanName.length >= 4 && cleanName !== "contacto" && cleanName !== "prospecto web") {
        const byName = mapRow(
          db.prepare("SELECT * FROM setter_booked_chats WHERE userId = ? AND LOWER(leadName) = ? ORDER BY updatedAt DESC LIMIT 1").get(
            params.userId,
            cleanName
          )
        );
        if (byName) return byName;
      }
      return null;
    } catch {
      return null;
    }
  },

  deleteSetterBooking: (conversationKey: string): void => {
    if (!conversationKey) return;
    try {
      db.prepare("DELETE FROM setter_booked_chats WHERE conversationKey = ?").run(conversationKey);
    } catch {}
  },

  // ─── TAREAS PROACTIVAS EN SEGUNDO PLANO, CRONS Y EVENTOS ───
  createBackgroundTaskRecord: (row: {
    id: string;
    userId: number;
    origin: string;
    replyChannel: "telegram" | "whatsapp" | "widget";
    authorizedRecipient: string;
    taskType: string;
    instruction: string;
    contextJson?: string | null;
    status: "pending" | "running" | "waiting_approval" | "completed" | "failed" | "cancelled" | "delivered";
    priority: number;
    idempotencyKey: string;
    dedupeKey?: string | null;
    requiresApproval: boolean;
    approvalReason?: string | null;
    approvalExpiresAt?: string | null;
    maxAttempts: number;
    maxTokens: number;
    maxTurns: number;
    timeoutMs: number;
    nextRunAt: string;
    scheduledAt?: string | null;
    deliveryFormat?: "text" | "audio";
    dueAt?: string | null;
    createdAt: string;
  }) => {
    const safeFormat = row.deliveryFormat === "audio" ? "audio" : "text";
    db.prepare(`
      INSERT INTO background_tasks (
        id, userId, origin, replyChannel, authorizedRecipient, taskType, instruction, contextJson,
        status, priority, idempotencyKey, dedupeKey, requiresApproval, approvalReason, approvalExpiresAt,
        attempts, maxAttempts, maxTokens, maxTurns, timeoutMs, nextRunAt, scheduledAt, deliveryFormat, dueAt, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id,
      row.userId,
      row.origin,
      row.replyChannel,
      row.authorizedRecipient,
      row.taskType,
      row.instruction,
      row.contextJson || null,
      row.status,
      row.priority,
      row.idempotencyKey,
      row.dedupeKey || null,
      row.requiresApproval ? 1 : 0,
      row.approvalReason || null,
      row.approvalExpiresAt || null,
      row.maxAttempts,
      row.maxTokens,
      row.maxTurns,
      row.timeoutMs,
      row.nextRunAt,
      row.scheduledAt || null,
      safeFormat,
      row.dueAt || null,
      row.createdAt,
      row.createdAt
    );
    return dbService.getBackgroundTaskById(row.id, row.userId);
  },

  getBackgroundTaskById: (taskId: string, scopedUserId?: number): any | null => {
    if (!taskId) return null;
    try {
      const row =
        typeof scopedUserId === "number"
          ? db.prepare("SELECT * FROM background_tasks WHERE id = ? AND userId = ? LIMIT 1").get(taskId, scopedUserId)
          : db.prepare("SELECT * FROM background_tasks WHERE id = ? LIMIT 1").get(taskId);
      return row ? mapBackgroundTaskRow(row) : null;
    } catch {
      return null;
    }
  },

  findBackgroundTaskByIdempotencyKey: (userId: number, idempotencyKey: string): any | null => {
    if (!userId || !idempotencyKey) return null;
    try {
      const row = db
        .prepare("SELECT * FROM background_tasks WHERE userId = ? AND idempotencyKey = ? ORDER BY createdAt DESC LIMIT 1")
        .get(userId, idempotencyKey);
      return row ? mapBackgroundTaskRow(row) : null;
    } catch {
      return null;
    }
  },

  findDuplicateBackgroundTask: (userId: number, dedupeKey: string, sinceIso: string): any | null => {
    if (!userId || !dedupeKey) return null;
    try {
      const row = db
        .prepare(
          `SELECT * FROM background_tasks
           WHERE userId = ? AND dedupeKey = ? AND status IN ('pending', 'running', 'waiting_approval', 'completed', 'delivered')
           AND createdAt >= ?
           ORDER BY createdAt DESC LIMIT 1`
        )
        .get(userId, dedupeKey, sinceIso);
      return row ? mapBackgroundTaskRow(row) : null;
    } catch {
      return null;
    }
  },

  listBackgroundTasksForUser: (
    userId: number,
    opts?: { statuses?: string[]; limit?: number }
  ): any[] => {
    try {
      const limit = Math.min(Math.max(Number(opts?.limit || 20), 1), 100);
      const statuses = Array.isArray(opts?.statuses) && opts!.statuses.length > 0 ? opts!.statuses : null;
      const rows = statuses
        ? db
            .prepare(
              `SELECT * FROM background_tasks WHERE userId = ? AND status IN (${statuses.map(() => "?").join(",")}) ORDER BY createdAt DESC, rowid DESC LIMIT ?`
            )
            .all(userId, ...statuses, limit)
        : db
            .prepare("SELECT * FROM background_tasks WHERE userId = ? ORDER BY createdAt DESC, rowid DESC LIMIT ?")
            .all(userId, limit);
      return rows.map(mapBackgroundTaskRow);
    } catch {
      return [];
    }
  },

  countActiveBackgroundTasksForUser: (userId: number): number => {
    try {
      const row: any = db
        .prepare("SELECT COUNT(*) as c FROM background_tasks WHERE userId = ? AND status IN ('pending', 'running', 'waiting_approval')")
        .get(userId);
      return Number(row?.c || 0);
    } catch {
      return 0;
    }
  },

  countBackgroundTasksForUserSince: (userId: number, sinceIso: string): number => {
    try {
      const row: any = db
        .prepare("SELECT COUNT(*) as c FROM background_tasks WHERE userId = ? AND createdAt >= ?")
        .get(userId, sinceIso);
      return Number(row?.c || 0);
    } catch {
      return 0;
    }
  },

  claimDueBackgroundTasks: (params: {
    workerId: string;
    nowIso: string;
    leaseMs: number;
    limit: number;
    maxGlobalRunning: number;
    maxPerUserRunning: number;
  }): any[] => {
    const claimTx = db.transaction(() => {
      const globalRunningRow: any = db
        .prepare(
          "SELECT COUNT(*) as c FROM background_tasks WHERE status = 'running' AND (leaseExpiresAt IS NULL OR leaseExpiresAt >= ?)"
        )
        .get(params.nowIso);
      const globalRunning = Number(globalRunningRow?.c || 0);
      const remainingGlobal = Math.max(0, params.maxGlobalRunning - globalRunning);
      if (remainingGlobal === 0 || params.limit <= 0) return [];

      const candidates = db
        .prepare(
          `SELECT * FROM background_tasks
           WHERE status = 'pending' AND nextRunAt <= ?
           ORDER BY priority ASC, createdAt ASC
           LIMIT ?`
        )
        .all(params.nowIso, Math.max(params.limit * 4, 20)) as any[];

      const claimed: any[] = [];
      const runningPerUserCache = new Map<number, number>();
      const leaseExpiresAt = new Date(Date.parse(params.nowIso) + params.leaseMs).toISOString();

      for (const cand of candidates) {
        if (claimed.length >= Math.min(params.limit, remainingGlobal)) break;
        const uId = Number(cand.userId);
        let uRunning = runningPerUserCache.get(uId);
        if (uRunning === undefined) {
          const r: any = db
            .prepare(
              "SELECT COUNT(*) as c FROM background_tasks WHERE userId = ? AND status = 'running' AND (leaseExpiresAt IS NULL OR leaseExpiresAt >= ?)"
            )
            .get(uId, params.nowIso);
          uRunning = Number(r?.c || 0);
          runningPerUserCache.set(uId, uRunning);
        }
        if (uRunning >= params.maxPerUserRunning) continue;

        const upd = db
          .prepare(
            `UPDATE background_tasks
             SET status = 'running',
                 leaseOwner = ?,
                 leaseExpiresAt = ?,
                 attempts = attempts + 1,
                 startedAt = COALESCE(startedAt, ?),
                 updatedAt = ?
             WHERE id = ? AND status = 'pending'`
          )
          .run(params.workerId, leaseExpiresAt, params.nowIso, params.nowIso, cand.id);

        if (upd.changes > 0) {
          runningPerUserCache.set(uId, uRunning + 1);
          const fresh = dbService.getBackgroundTaskById(cand.id, uId);
          if (fresh) claimed.push(fresh);
        }
      }
      return claimed;
    });
    return claimTx();
  },

  findExpiredRunningBackgroundTasks: (nowIso: string): any[] => {
    try {
      const rows = db
        .prepare("SELECT * FROM background_tasks WHERE status = 'running' AND leaseExpiresAt IS NOT NULL AND leaseExpiresAt < ?")
        .all(nowIso);
      return rows.map(mapBackgroundTaskRow);
    } catch {
      return [];
    }
  },

  updateBackgroundTaskState: (
    taskId: string,
    userId: number,
    patch: {
      status?: "pending" | "running" | "waiting_approval" | "completed" | "failed" | "cancelled" | "delivered";
      approvalReason?: string | null;
      requiresApproval?: boolean;
      approvalExpiresAt?: string | null;
      cancelRequested?: boolean;
      approvedAt?: string | null;
      approvedBy?: number | null;
      leaseOwner?: string | null;
      leaseExpiresAt?: string | null;
      nextRunAt?: string;
      lastError?: string | null;
      resultText?: string | null;
      deliveryError?: string | null;
      deliveryStartedAt?: string | null;
      incrementDeliveryAttempts?: boolean;
      completedAt?: string | null;
      deliveredAt?: string | null;
      retentionPurgedAt?: string | null;
      expectedCurrentStatuses?: string[];
      updatedAt: string;
    }
  ): boolean => {
    const sets: string[] = ["updatedAt = ?"];
    const args: any[] = [patch.updatedAt];

    if (patch.status !== undefined) {
      sets.push("status = ?");
      args.push(patch.status);
    }
    if (patch.approvalReason !== undefined) {
      sets.push("approvalReason = ?");
      args.push(patch.approvalReason);
    }
    if (patch.requiresApproval !== undefined) {
      sets.push("requiresApproval = ?");
      args.push(patch.requiresApproval ? 1 : 0);
    }
    if (patch.approvalExpiresAt !== undefined) {
      sets.push("approvalExpiresAt = ?");
      args.push(patch.approvalExpiresAt);
    }
    if (patch.cancelRequested !== undefined) {
      sets.push("cancelRequested = ?");
      args.push(patch.cancelRequested ? 1 : 0);
    }
    if (patch.approvedAt !== undefined) {
      sets.push("approvedAt = ?");
      args.push(patch.approvedAt);
    }
    if (patch.approvedBy !== undefined) {
      sets.push("approvedBy = ?");
      args.push(patch.approvedBy);
    }
    if (patch.leaseOwner !== undefined) {
      sets.push("leaseOwner = ?");
      args.push(patch.leaseOwner);
    }
    if (patch.leaseExpiresAt !== undefined) {
      sets.push("leaseExpiresAt = ?");
      args.push(patch.leaseExpiresAt);
    }
    if (patch.nextRunAt !== undefined) {
      sets.push("nextRunAt = ?");
      args.push(patch.nextRunAt);
    }
    if (patch.lastError !== undefined) {
      sets.push("lastError = ?");
      args.push(patch.lastError);
    }
    if (patch.resultText !== undefined) {
      sets.push("resultText = ?");
      args.push(patch.resultText);
    }
    if (patch.deliveryError !== undefined) {
      sets.push("deliveryError = ?");
      args.push(patch.deliveryError);
    }
    if (patch.deliveryStartedAt !== undefined) {
      sets.push("deliveryStartedAt = ?");
      args.push(patch.deliveryStartedAt);
    }
    if (patch.incrementDeliveryAttempts) {
      sets.push("deliveryAttempts = deliveryAttempts + 1");
    }
    if (patch.completedAt !== undefined) {
      sets.push("completedAt = ?");
      args.push(patch.completedAt);
    }
    if (patch.deliveredAt !== undefined) {
      sets.push("deliveredAt = ?");
      args.push(patch.deliveredAt);
    }
    if (patch.retentionPurgedAt !== undefined) {
      sets.push("retentionPurgedAt = ?");
      args.push(patch.retentionPurgedAt);
    }

    let where = "id = ? AND userId = ?";
    args.push(taskId, userId);
    if (patch.expectedCurrentStatuses && patch.expectedCurrentStatuses.length > 0) {
      where += ` AND status IN (${patch.expectedCurrentStatuses.map(() => "?").join(",")})`;
      args.push(...patch.expectedCurrentStatuses);
    }

    const res = db.prepare(`UPDATE background_tasks SET ${sets.join(", ")} WHERE ${where}`).run(...args);
    return res.changes > 0;
  },

  isBackgroundTaskCancelled: (taskId: string, userId: number): boolean => {
    if (!taskId || !userId) return false;
    try {
      const row: any = db
        .prepare("SELECT status, cancelRequested FROM background_tasks WHERE id = ? AND userId = ? LIMIT 1")
        .get(taskId, userId);
      if (!row) return false;
      return row.status === "cancelled" || Boolean(row.cancelRequested);
    } catch {
      return false;
    }
  },

  requestCancelBackgroundTask: (
    taskId: string,
    userId: number,
    nowIso: string
  ): { cancelled: boolean; previousStatus?: string } => {
    try {
      const row: any = db
        .prepare("SELECT status FROM background_tasks WHERE id = ? AND userId = ? LIMIT 1")
        .get(taskId, userId);
      if (!row) return { cancelled: false };
      if (!["pending", "running", "waiting_approval"].includes(String(row.status))) {
        return { cancelled: false, previousStatus: String(row.status) };
      }
      const res = db
        .prepare(
          `UPDATE background_tasks
           SET status = 'cancelled',
               cancelRequested = 1,
               leaseOwner = NULL,
               leaseExpiresAt = NULL,
               updatedAt = ?
           WHERE id = ? AND userId = ? AND status IN ('pending', 'running', 'waiting_approval')`
        )
        .run(nowIso, taskId, userId);
      return { cancelled: res.changes > 0, previousStatus: String(row.status) };
    } catch {
      return { cancelled: false };
    }
  },

  expireWaitingApprovals: (nowIso: string): any[] => {
    const tx = db.transaction(() => {
      const candidates = db
        .prepare(
          "SELECT * FROM background_tasks WHERE status = 'waiting_approval' AND approvalExpiresAt IS NOT NULL AND approvalExpiresAt <= ?"
        )
        .all(nowIso) as any[];
      if (candidates.length === 0) return [];
      const expired: any[] = [];
      for (const c of candidates) {
        const reason = c.approvalReason
          ? `${String(c.approvalReason)} (Caducada por falta de aprobación en plazo)`
          : "Caducada por falta de aprobación en plazo";
        const upd = db
          .prepare(
            `UPDATE background_tasks
             SET status = 'cancelled',
                 approvalReason = ?,
                 updatedAt = ?
             WHERE id = ? AND userId = ? AND status = 'waiting_approval'`
          )
          .run(reason.slice(0, 320), nowIso, c.id, c.userId);
        if (upd.changes > 0) {
          const fresh = dbService.getBackgroundTaskById(String(c.id), Number(c.userId));
          if (fresh) expired.push(fresh);
        }
      }
      return expired;
    });
    return tx();
  },

  purgeExpiredBackgroundTasks: (params: {
    redactBeforeIso: string;
    deleteBeforeIso: string;
    nowIso: string;
  }): { redacted: number; deleted: number; idemDeleted: number } => {
    const tx = db.transaction(() => {
      // 1. Borrar primero filas terminadas vencidas (usa fecha real de cierre/entrega para que una purga previa no reinicie el reloj)
      const deletedRes = db
        .prepare(
          `DELETE FROM background_tasks
           WHERE status IN ('delivered', 'cancelled', 'failed')
             AND COALESCE(deliveredAt, completedAt, updatedAt, createdAt) < ?`
        )
        .run(params.deleteBeforeIso);

      // 2. Redactar PII de filas terminadas dentro de ventana intermedia sin alterar su marca original de cierre
      const redactedRes = db
        .prepare(
          `UPDATE background_tasks
           SET instruction = '[purgado por retención]',
               contextJson = NULL,
               resultText = CASE WHEN resultText IS NOT NULL THEN '[purgado por retención]' ELSE NULL END,
               lastError = CASE WHEN lastError IS NOT NULL THEN '[purgado por retención]' ELSE NULL END,
               retentionPurgedAt = ?
           WHERE status IN ('delivered', 'cancelled', 'failed')
             AND COALESCE(deliveredAt, completedAt, updatedAt, createdAt) < ?
             AND retentionPurgedAt IS NULL`
        )
        .run(params.nowIso, params.redactBeforeIso);

      const idemRes = db
        .prepare("DELETE FROM background_task_idempotency WHERE createdAt < ?")
        .run(params.deleteBeforeIso);

      return {
        redacted: Number(redactedRes.changes || 0),
        deleted: Number(deletedRes.changes || 0),
        idemDeleted: Number(idemRes.changes || 0),
      };
    });
    return tx();
  },

  purgeTerminalBackgroundTasksForUser: (userId: number): number => {
    if (!userId) return 0;
    const tx = db.transaction(() => {
      const rows = db
        .prepare(
          "SELECT id FROM background_tasks WHERE userId = ? AND status IN ('delivered', 'cancelled', 'failed', 'completed')"
        )
        .all(userId) as Array<{ id: string }>;
      for (const r of rows) {
        db.prepare("DELETE FROM background_task_idempotency WHERE taskId = ? AND userId = ?").run(r.id, userId);
      }
      const del = db
        .prepare(
          "DELETE FROM background_tasks WHERE userId = ? AND status IN ('delivered', 'cancelled', 'failed', 'completed')"
        )
        .run(userId);
      return Number(del.changes || 0);
    });
    return tx();
  },

  listUndeliveredCompletedBackgroundTasks: (userId?: number, limit: number = 20): any[] => {
    try {
      const rows =
        typeof userId === "number"
          ? db
              .prepare(
                `SELECT * FROM background_tasks
                 WHERE userId = ? AND status = 'completed'
                   AND retentionPurgedAt IS NULL
                   AND COALESCE(deliveryError, '') NOT IN ('ambiguous_after_restart_skipped_resend', 'ambiguous_after_restart_limit')
                 ORDER BY completedAt ASC, createdAt ASC LIMIT ?`
              )
              .all(userId, limit)
          : db
              .prepare(
                `SELECT * FROM background_tasks
                 WHERE status = 'completed'
                   AND retentionPurgedAt IS NULL
                   AND COALESCE(deliveryError, '') NOT IN ('ambiguous_after_restart_skipped_resend', 'ambiguous_after_restart_limit')
                 ORDER BY completedAt ASC, createdAt ASC LIMIT ?`
              )
              .all(limit);
      return rows.map(mapBackgroundTaskRow);
    } catch {
      return [];
    }
  },

  listOverduePendingBackgroundTasks: (nowIso: string): any[] => {
    try {
      const rows = db
        .prepare(
          "SELECT * FROM background_tasks WHERE dueAt IS NOT NULL AND dueAt < ? AND status IN ('pending', 'running', 'waiting_approval') ORDER BY dueAt ASC"
        )
        .all(nowIso);
      return rows.map(mapBackgroundTaskRow);
    } catch {
      return [];
    }
  },

  getBackgroundTaskIdempotency: (key: string): { key: string; taskId: string; userId: number; kind: string; outcomeJson: string | null } | null => {
    if (!key) return null;
    try {
      const row: any = db
        .prepare("SELECT * FROM background_task_idempotency WHERE idempotencyKey = ? LIMIT 1")
        .get(key);
      if (!row) return null;
      return {
        key: String(row.idempotencyKey),
        taskId: String(row.taskId),
        userId: Number(row.userId),
        kind: String(row.kind),
        outcomeJson: row.outcomeJson ? String(row.outcomeJson) : null,
      };
    } catch {
      return null;
    }
  },

  recordBackgroundTaskIdempotency: (
    key: string,
    taskId: string,
    userId: number,
    kind: string,
    outcomeJson: string | null,
    createdAt: string = new Date().toISOString()
  ): boolean => {
    if (!key) return false;
    try {
      const res = db
        .prepare(
          `INSERT INTO background_task_idempotency (idempotencyKey, taskId, userId, kind, outcomeJson, createdAt)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(idempotencyKey) DO NOTHING`
        )
        .run(key, taskId, userId, kind, outcomeJson, createdAt);
      return res.changes > 0;
    } catch {
      return false;
    }
  },

  getBackgroundTaskPrefs: (userId: number): {
    userId: number;
    noticesPaused: boolean;
    pausedAt: string | null;
    timezone: string;
    briefingEnabled: boolean;
    briefingHour: number;
    briefingMinute: number;
    briefingSource: string | null;
    morningEnabled: boolean;
    morningHour: number;
    morningMinute: number;
    eveningEnabled: boolean;
    eveningHour: number;
    eveningMinute: number;
    quietStartHour: number;
    quietEndHour: number;
    quietHoursCustom: boolean;
    eventLeadNoReplyMinutes: number;
    eventBudgetFollowupDays: number;
    enabledEvents: Record<string, boolean>;
    lastNoticeAt: string | null;
    updatedAt: string;
  } => {
    const isFounder = isFounderBriefingDefaultAccount(userId);
    const defaults = {
      userId,
      noticesPaused: false,
      pausedAt: null as string | null,
      timezone: "Europe/Madrid",
      // Opt-in estricto: solo la cuenta fundadora hereda el briefing diario activo por defecto;
      // cualquier cuenta nueva o preexistente sin consentimiento expreso arranca desactivada (false).
      briefingEnabled: isFounder,
      briefingHour: 6,
      briefingMinute: 30,
      briefingSource: (isFounder ? "founder_default" : null) as string | null,
      // Resúmenes operativos adicionales desactivados por defecto para no duplicar el briefing de las 06:30;
      // el dueño puede activar cualquiera de los dos hablando o desde sus preferencias.
      morningEnabled: false,
      morningHour: 8,
      morningMinute: 0,
      eveningEnabled: false,
      eveningHour: 20,
      eveningMinute: 0,
      quietStartHour: 22,
      quietEndHour: 8,
      quietHoursCustom: false,
      eventLeadNoReplyMinutes: 45,
      eventBudgetFollowupDays: 2,
      enabledEvents: {
        lead_unreplied: true,
        booking_event: true,
        budget_followup: true,
        document_received: true,
        task_overdue: true,
        channel_error: true,
      } as Record<string, boolean>,
      lastNoticeAt: null as string | null,
      updatedAt: new Date().toISOString(),
    };
    if (!userId) return defaults;
    try {
      const row: any = db.prepare("SELECT * FROM background_task_prefs WHERE userId = ? LIMIT 1").get(userId);
      if (!row) return defaults;
      let enabledEvents = { ...defaults.enabledEvents };
      if (row.enabledEventsJson) {
        try {
          const parsed = JSON.parse(row.enabledEventsJson);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            enabledEvents = { ...enabledEvents, ...parsed };
          }
        } catch {}
      }
      const rowSource = row.briefingSource ? String(row.briefingSource).trim() : null;
      const effectiveBriefingEnabled =
        rowSource === "user_disabled"
          ? false
          : isFounder
          ? true
          : rowSource === "user_enabled" && Boolean(row.briefingEnabled);
      const effectiveBriefingSource =
        rowSource || (isFounder ? "founder_default" : null);

      return {
        userId: Number(row.userId),
        noticesPaused: Boolean(row.noticesPaused),
        pausedAt: row.pausedAt ? String(row.pausedAt) : null,
        timezone: String(row.timezone || "Europe/Madrid"),
        briefingEnabled: effectiveBriefingEnabled,
        briefingHour: Number.isFinite(Number(row.briefingHour)) ? Number(row.briefingHour) : 6,
        briefingMinute: Number.isFinite(Number(row.briefingMinute)) ? Number(row.briefingMinute) : 30,
        briefingSource: effectiveBriefingSource,
        morningEnabled: Boolean(row.morningEnabled),
        morningHour: Number.isFinite(Number(row.morningHour)) ? Number(row.morningHour) : 8,
        morningMinute: Number.isFinite(Number(row.morningMinute)) ? Number(row.morningMinute) : 0,
        eveningEnabled: Boolean(row.eveningEnabled),
        eveningHour: Number.isFinite(Number(row.eveningHour)) ? Number(row.eveningHour) : 20,
        eveningMinute: Number.isFinite(Number(row.eveningMinute)) ? Number(row.eveningMinute) : 0,
        quietStartHour: Number.isFinite(Number(row.quietStartHour)) ? Number(row.quietStartHour) : 22,
        quietEndHour: Number.isFinite(Number(row.quietEndHour)) ? Number(row.quietEndHour) : 8,
        quietHoursCustom: Boolean(row.quietHoursCustom),
        eventLeadNoReplyMinutes: Number.isFinite(Number(row.eventLeadNoReplyMinutes)) ? Number(row.eventLeadNoReplyMinutes) : 45,
        eventBudgetFollowupDays: Number.isFinite(Number(row.eventBudgetFollowupDays)) ? Number(row.eventBudgetFollowupDays) : 2,
        enabledEvents,
        lastNoticeAt: row.lastNoticeAt ? String(row.lastNoticeAt) : null,
        updatedAt: String(row.updatedAt || defaults.updatedAt),
      };
    } catch {
      return defaults;
    }
  },

  upsertBackgroundTaskPrefs: (
    userId: number,
    patch: Partial<{
      noticesPaused: boolean;
      pausedAt: string | null;
      timezone: string;
      briefingEnabled: boolean;
      briefingHour: number;
      briefingMinute: number;
      briefingSource: string | null;
      morningEnabled: boolean;
      morningHour: number;
      morningMinute: number;
      eveningEnabled: boolean;
      eveningHour: number;
      eveningMinute: number;
      quietStartHour: number;
      quietEndHour: number;
      quietHoursCustom: boolean;
      eventLeadNoReplyMinutes: number;
      eventBudgetFollowupDays: number;
      enabledEvents: Record<string, boolean>;
      lastNoticeAt: string | null;
    }>
  ) => {
    const cur = dbService.getBackgroundTaskPrefs(userId);
    const nextSource =
      patch.briefingSource !== undefined
        ? patch.briefingSource
        : patch.briefingEnabled !== undefined
        ? patch.briefingEnabled
          ? "user_enabled"
          : "user_disabled"
        : cur.briefingSource;
    const merged = {
      ...cur,
      ...patch,
      briefingSource: nextSource,
      enabledEvents: patch.enabledEvents ? { ...cur.enabledEvents, ...patch.enabledEvents } : cur.enabledEvents,
      updatedAt: new Date().toISOString(),
    };
    db.prepare(`
      INSERT INTO background_task_prefs (
        userId, noticesPaused, pausedAt, timezone,
        briefingEnabled, briefingHour, briefingMinute, briefingSource,
        morningEnabled, morningHour, morningMinute,
        eveningEnabled, eveningHour, eveningMinute,
        quietStartHour, quietEndHour, quietHoursCustom,
        eventLeadNoReplyMinutes, eventBudgetFollowupDays,
        enabledEventsJson, lastNoticeAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(userId) DO UPDATE SET
        noticesPaused = excluded.noticesPaused,
        pausedAt = excluded.pausedAt,
        timezone = excluded.timezone,
        briefingEnabled = excluded.briefingEnabled,
        briefingHour = excluded.briefingHour,
        briefingMinute = excluded.briefingMinute,
        briefingSource = excluded.briefingSource,
        morningEnabled = excluded.morningEnabled,
        morningHour = excluded.morningHour,
        morningMinute = excluded.morningMinute,
        eveningEnabled = excluded.eveningEnabled,
        eveningHour = excluded.eveningHour,
        eveningMinute = excluded.eveningMinute,
        quietStartHour = excluded.quietStartHour,
        quietEndHour = excluded.quietEndHour,
        quietHoursCustom = excluded.quietHoursCustom,
        eventLeadNoReplyMinutes = excluded.eventLeadNoReplyMinutes,
        eventBudgetFollowupDays = excluded.eventBudgetFollowupDays,
        enabledEventsJson = excluded.enabledEventsJson,
        lastNoticeAt = excluded.lastNoticeAt,
        updatedAt = excluded.updatedAt
    `).run(
      userId,
      merged.noticesPaused ? 1 : 0,
      merged.pausedAt,
      merged.timezone,
      merged.briefingEnabled ? 1 : 0,
      merged.briefingHour,
      merged.briefingMinute,
      merged.briefingSource,
      merged.morningEnabled ? 1 : 0,
      merged.morningHour,
      merged.morningMinute,
      merged.eveningEnabled ? 1 : 0,
      merged.eveningHour,
      merged.eveningMinute,
      merged.quietStartHour,
      merged.quietEndHour,
      merged.quietHoursCustom ? 1 : 0,
      merged.eventLeadNoReplyMinutes,
      merged.eventBudgetFollowupDays,
      JSON.stringify(merged.enabledEvents),
      merged.lastNoticeAt,
      merged.updatedAt
    );
    return dbService.getBackgroundTaskPrefs(userId);
  },

  listRecentMorningNewsHistory: (
    userId: number,
    sinceIso: string
  ): Array<{ canonicalUrl: string; normalizedTitle: string; section: string; sentDateYmd: string }> => {
    if (!userId) return [];
    try {
      return db
        .prepare(
          "SELECT canonicalUrl, normalizedTitle, section, sentDateYmd FROM morning_news_history WHERE userId = ? AND createdAt >= ? ORDER BY id DESC LIMIT 200"
        )
        .all(userId, sinceIso) as any[];
    } catch {
      return [];
    }
  },

  recordMorningNewsHistory: (
    userId: number,
    items: Array<{
      canonicalUrl: string;
      normalizedTitle: string;
      section: string;
      source?: string;
      publishedAt?: string;
      sentDateYmd: string;
      createdAt: string;
    }>
  ): void => {
    if (!userId || !Array.isArray(items) || items.length === 0) return;
    const tx = db.transaction(() => {
      const ins = db.prepare(
        `INSERT INTO morning_news_history (userId, canonicalUrl, normalizedTitle, section, source, publishedAt, sentDateYmd, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const it of items) {
        ins.run(
          userId,
          it.canonicalUrl,
          it.normalizedTitle,
          it.section,
          it.source || null,
          it.publishedAt || null,
          it.sentDateYmd,
          it.createdAt
        );
      }
      // Retención automática: mantener últimas 120 entradas por cuenta
      db.prepare(
        `DELETE FROM morning_news_history
         WHERE userId = ? AND id NOT IN (
           SELECT id FROM morning_news_history WHERE userId = ? ORDER BY id DESC LIMIT 120
         )`
      ).run(userId, userId);
    });
    tx();
  },

  listRecentMorningReflections: (
    userId: number,
    limit: number = 14
  ): Array<{ sentDateYmd: string; themeKey: string; quoteHash: string; reflectionExcerpt: string | null }> => {
    if (!userId) return [];
    try {
      return db
        .prepare(
          "SELECT sentDateYmd, themeKey, quoteHash, reflectionExcerpt FROM morning_reflection_history WHERE userId = ? ORDER BY id DESC LIMIT ?"
        )
        .all(userId, Math.min(Math.max(1, limit), 60)) as any[];
    } catch {
      return [];
    }
  },

  recordMorningReflection: (
    userId: number,
    entry: { sentDateYmd: string; themeKey: string; quoteHash: string; reflectionExcerpt?: string; createdAt: string }
  ): void => {
    if (!userId) return;
    try {
      db.prepare(
        `INSERT INTO morning_reflection_history (userId, sentDateYmd, themeKey, quoteHash, reflectionExcerpt, createdAt)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        userId,
        entry.sentDateYmd,
        entry.themeKey,
        entry.quoteHash,
        entry.reflectionExcerpt || null,
        entry.createdAt
      );
      db.prepare(
        `DELETE FROM morning_reflection_history
         WHERE userId = ? AND id NOT IN (
           SELECT id FROM morning_reflection_history WHERE userId = ? ORDER BY id DESC LIMIT 60
         )`
      ).run(userId, userId);
    } catch {}
  },

  getAllKnownProactiveUserIds: (): number[] => {
    try {
      const ids = new Set<number>();
      for (const table of ["user_accounts", "user_tokens", "background_task_prefs"]) {
        try {
          const rows = db.prepare(`SELECT DISTINCT userId FROM ${table}`).all() as any[];
          for (const r of rows) {
            const n = Number(r?.userId);
            if (Number.isFinite(n) && n > 0) ids.add(n);
          }
        } catch {}
      }
      return Array.from(ids);
    } catch {
      return [];
    }
  },

  close: (): void => {
    stmtCache.clear();
    try {
      db.close();
    } catch {}
  }
};

function mapBackgroundTaskRow(row: any) {
  return {
    id: String(row.id),
    userId: Number(row.userId),
    origin: String(row.origin || ""),
    replyChannel: String(row.replyChannel || "telegram") as "telegram" | "whatsapp" | "widget",
    authorizedRecipient: String(row.authorizedRecipient || ""),
    taskType: String(row.taskType || "general"),
    instruction: String(row.instruction || ""),
    contextJson: row.contextJson ? String(row.contextJson) : null,
    status: String(row.status || "pending") as
      | "pending"
      | "running"
      | "waiting_approval"
      | "completed"
      | "failed"
      | "cancelled"
      | "delivered",
    priority: Number(row.priority ?? 5),
    idempotencyKey: String(row.idempotencyKey || ""),
    dedupeKey: row.dedupeKey ? String(row.dedupeKey) : null,
    requiresApproval: Boolean(row.requiresApproval),
    approvalReason: row.approvalReason ? String(row.approvalReason) : null,
    approvalExpiresAt: row.approvalExpiresAt ? String(row.approvalExpiresAt) : null,
    cancelRequested: Boolean(row.cancelRequested),
    approvedAt: row.approvedAt ? String(row.approvedAt) : null,
    approvedBy: row.approvedBy !== null && row.approvedBy !== undefined ? Number(row.approvedBy) : null,
    leaseOwner: row.leaseOwner ? String(row.leaseOwner) : null,
    leaseExpiresAt: row.leaseExpiresAt ? String(row.leaseExpiresAt) : null,
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.maxAttempts ?? 3),
    maxTokens: Number(row.maxTokens ?? 1800),
    maxTurns: Number(row.maxTurns ?? 6),
    timeoutMs: Number(row.timeoutMs ?? 45000),
    nextRunAt: String(row.nextRunAt || ""),
    scheduledAt: row.scheduledAt ? String(row.scheduledAt) : null,
    deliveryFormat: (row.deliveryFormat === "audio" ? "audio" : "text") as "text" | "audio",
    lastError: row.lastError ? String(row.lastError) : null,
    resultText: row.resultText ? String(row.resultText) : null,
    deliveryError: row.deliveryError ? String(row.deliveryError) : null,
    deliveryStartedAt: row.deliveryStartedAt ? String(row.deliveryStartedAt) : null,
    deliveryAttempts: Number(row.deliveryAttempts ?? 0),
    startedAt: row.startedAt ? String(row.startedAt) : null,
    completedAt: row.completedAt ? String(row.completedAt) : null,
    deliveredAt: row.deliveredAt ? String(row.deliveredAt) : null,
    retentionPurgedAt: row.retentionPurgedAt ? String(row.retentionPurgedAt) : null,
    dueAt: row.dueAt ? String(row.dueAt) : null,
    createdAt: String(row.createdAt || ""),
    updatedAt: String(row.updatedAt || ""),
  };
}
