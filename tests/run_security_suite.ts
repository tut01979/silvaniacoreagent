import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const SUITES = [
  "tests/fase0a_security.test.ts",
  "tests/http_integration.test.ts",
  "tests/fase0b_integrity.test.ts",
  "tests/secret_log_sanitization.test.ts",
  "tests/background_tasks.test.ts",
  "tests/morning_briefing.test.ts",
  "tests/scheduled_tasks_voice_logs.test.ts",
];

function cleanupDbFiles(dbPath: string) {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      const target = `${dbPath}${suffix}`;
      if (fs.existsSync(target)) fs.unlinkSync(target);
    } catch {}
  }
}

for (const suite of SUITES) {
  const fullPath = path.resolve(process.cwd(), suite);
  if (!fs.existsSync(fullPath)) {
    console.error(`❌ Falta suite requerida: ${suite}`);
    process.exit(1);
  }
  const tmpDb = path.join(os.tmpdir(), `silvania_${path.basename(suite, ".ts")}_${Date.now()}.db`);
  cleanupDbFiles(tmpDb);
  console.log(`\n=== RUN ${suite} ===`);
  try {
    execFileSync(process.execPath, ["--import", "tsx", suite], {
      stdio: "inherit",
      env: {
        ...process.env,
        DB_PATH: tmpDb,
        USE_FIREBASE: "false",
      },
    });
  } finally {
    cleanupDbFiles(tmpDb);
  }
}

console.log("\n✅ ALL VERSIONED SECURITY & INTEGRITY SUITES PASSED!");
