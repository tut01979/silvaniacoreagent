import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";

const tmpDb = path.join(os.tmpdir(), `silvania_log_san_${Date.now()}.db`);
process.env.DB_PATH = process.env.DB_PATH || tmpDb;
process.env.USE_FIREBASE = "false";
process.env.SILVANIA_HTTP_TEST_MODE = "true";
const TEST_BOT_TOKEN = "9988776655:AAFakeSecretTokenForLogSanitizationTest_XYZ";
process.env.TELEGRAM_BOT_TOKEN = TEST_BOT_TOKEN;
process.env.PUBLIC_URL = "";

function listTsFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFilesRecursive(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

async function main() {
  const { sanitizeSecretUrlForLogs, formatSafeErrorForLog } = await import("../src/services/security.js");
  const { registerTelegramWebhook } = await import("../src/index.js");

  console.log("🔐 [LOG-SAN-1] Probando registerTelegramWebhook: cero fuga de token ni patrón /bot<token>...");
  const logs: string[] = [];
  const captureLogger: Pick<Console, "log" | "error"> = {
    log: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
    error: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
  };

  let setWebhookUrlCalled = "";
  const okBot = {
    api: {
      setWebhook: async (url: string) => {
        setWebhookUrlCalled = url;
      },
    },
  };
  const okRes = await registerTelegramWebhook(okBot, "https://silvania.ai", TEST_BOT_TOKEN, captureLogger);
  assert.strictEqual(okRes, true);
  assert.strictEqual(setWebhookUrlCalled, `https://silvania.ai/bot${TEST_BOT_TOKEN}`);
  assert.strictEqual(logs[0], "📡 Webhook de Telegram configurado correctamente.");

  const errBot = {
    api: {
      setWebhook: async () => {
        throw new Error(
          `Request failed for https://silvania.ai/bot${TEST_BOT_TOKEN}?secret=top_secret_abc&token=tok_123`
        );
      },
    },
  };
  const errRes = await registerTelegramWebhook(errBot, "https://silvania.ai", TEST_BOT_TOKEN, captureLogger);
  assert.strictEqual(errRes, false);

  const combinedLogs = logs.join("\n");
  assert.strictEqual(combinedLogs.includes(TEST_BOT_TOKEN), false, "El log jamás debe incluir el token real");
  assert.strictEqual(/\/bot\d{5,}/i.test(combinedLogs), false, "El log jamás debe incluir /bot<token>");
  assert.strictEqual(combinedLogs.includes("top_secret_abc"), false, "El log jamás debe incluir query secret=");
  assert.strictEqual(combinedLogs.includes("tok_123"), false, "El log jamás debe incluir query token=");

  console.log("🔐 [LOG-SAN-2] Probando sanitizeSecretUrlForLogs y formatSafeErrorForLog...");
  const redactedFileUrl = sanitizeSecretUrlForLogs(
    `GET https://api.telegram.org/file/bot${TEST_BOT_TOKEN}/voice/file_1.oga?access_token=abc999`
  );
  assert.strictEqual(redactedFileUrl.includes(TEST_BOT_TOKEN), false);
  assert.ok(redactedFileUrl.includes("/file/bot[REDACTED]/voice/file_1.oga"));
  assert.ok(redactedFileUrl.includes("access_token=[REDACTED]"));

  const fakeAxiosErr = {
    message: `connect ETIMEDOUT https://api.telegram.org/file/bot${TEST_BOT_TOKEN}/docs/f.pdf?code=secret_code`,
    config: { url: `https://api.telegram.org/file/bot${TEST_BOT_TOKEN}/docs/f.pdf`, headers: { Authorization: "Bearer xyz" } },
  };
  const safeErrStr = formatSafeErrorForLog(fakeAxiosErr);
  assert.strictEqual(safeErrStr.includes(TEST_BOT_TOKEN), false);
  assert.strictEqual(safeErrStr.includes("secret_code"), false);
  assert.strictEqual(safeErrStr.includes("Bearer xyz"), false);

  console.log("🔐 [LOG-SAN-3] Escaneo estático en src/**/*.ts contra logs con /bot<token> o URLs secretas...");
  const srcRoot = path.join(process.cwd(), "src");
  const tsFiles = listTsFilesRecursive(srcRoot);
  for (const filePath of tsFiles) {
    const content = fs.readFileSync(filePath, "utf8");
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!/\bconsole\.(?:log|warn|error|info|debug)\b/.test(line)) continue;
      if (/\/bot\$\{|config\.telegram\.token|\bfileUrl\b/.test(line)) {
        assert.fail(`Posible fuga de URL/token en log: ${path.relative(process.cwd(), filePath)}:${i + 1}: ${line.trim()}`);
      }
    }
  }

  console.log("✅ Pruebas de sanitización de logs de webhook/URLs superadas.");
}

main()
  .then(() => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        const target = `${tmpDb}${suffix}`;
        if (fs.existsSync(target)) fs.unlinkSync(target);
      } catch {}
    }
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
