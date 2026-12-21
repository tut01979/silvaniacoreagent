import fs from "fs";
import path from "path";
import { runGog } from "./gogWrapper.js";
import { configManager } from "../services/configManager.js";
import { isBuiltinSkill, getBuiltinSkill, getBuiltinSkillsPromptSection } from "../services/builtinSkills.js";

const REPO_DIR = path.resolve("skills_repository");
const BUILTIN_DIR = path.resolve("skills", "_builtin");

export function getUserSkillsDir(userId: number): string {
  const dir = path.resolve("skills", userId.toString());
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export async function searchSkills(query: string, userId: number, limit: number = 20) {
  const allSkills: any[] = [];
  const queryLower = (query || "").toLowerCase().trim();

  // 1. Buscar en catálogo built-in y en el repositorio de habilidades (la biblioteca)
  const sourceDirs = [
    { dir: BUILTIN_DIR, source: "builtin" },
    { dir: REPO_DIR, source: "repository" }
  ];

  for (const { dir, source } of sourceDirs) {
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir);
    for (const file of files) {
      const fullPath = path.join(dir, file);
      let stats: fs.Stats;
      try { stats = fs.statSync(fullPath); } catch { continue; }

      if (stats.isDirectory()) {
        const skillMdPath = path.join(fullPath, "SKILL.md");
        if (fs.existsSync(skillMdPath)) {
          const content = fs.readFileSync(skillMdPath, "utf-8");
          const nameMatch = content.match(/name:\s*(.+)/);
          const descMatch = content.match(/description:\s*(.+)/);
          
          const skillName = nameMatch ? nameMatch[1].trim() : file;
          const skillDesc = descMatch ? descMatch[1].trim() : "Sin descripción";
          
          const matches = !queryLower
            || skillName.toLowerCase().includes(queryLower)
            || skillDesc.toLowerCase().includes(queryLower)
            || file.toLowerCase().includes(queryLower)
            || content.toLowerCase().includes(queryLower);

          if (matches && !allSkills.some(s => s.id.toLowerCase() === skillName.toLowerCase())) {
            allSkills.push({
              id: skillName,
              folder: file,
              title: skillName,
              description: skillDesc,
              source,
              type: "folder"
            });
          }
        }
      } else if (file.endsWith(".zip")) {
        const skillId = file.replace(".zip", "");
        const matches = !queryLower || skillId.toLowerCase().includes(queryLower);
        if (matches && !allSkills.some(s => s.id.toLowerCase() === skillId.toLowerCase())) {
          allSkills.push({
            id: skillId,
            folder: file,
            title: skillId,
            description: "Habilidad empaquetada (ZIP). Usa install_skill para extraerla e instalarla.",
            source,
            type: "zip"
          });
        }
      }
    }
  }

  // 2. Obtener lista de habilidades ya instaladas para el usuario actual
  const activeSkills = new Set<string>();
  const userSkillsDir = getUserSkillsDir(userId);
  if (fs.existsSync(userSkillsDir)) {
    const folders = fs.readdirSync(userSkillsDir);
    for (const folder of folders) {
      const skillMdPath = path.join(userSkillsDir, folder, "SKILL.md");
      if (fs.existsSync(skillMdPath)) {
        try {
          const content = fs.readFileSync(skillMdPath, "utf-8");
          const nameMatch = content.match(/name:\s*(.+)/);
          if (nameMatch) {
            activeSkills.add(nameMatch[1].trim().toLowerCase());
          }
        } catch {}
      }
    }
  }

  const result = allSkills.slice(0, limit);
  
  if (result.length === 0) {
    return `No se encontraron habilidades en el repositorio${queryLower ? ` para la búsqueda: "${query}"` : ""}.`;
  }

  let output = `🧬 **BIBLIOTECA DE HABILIDADES DISPONIBLES** (${result.length} encontradas)\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`;
  for (const s of result) {
    const isInstalled = activeSkills.has(s.id.toLowerCase());
    output += `🔹 **${s.title}** ${isInstalled ? "✅ *(Instalada y Activa)*" : "📥 *(Disponible en Repositorio)*"}\n`;
    output += `> ${s.description}\n`;
    output += `> 🆔 ID: \`${s.id}\`\n\n`;
  }
  output += `\n💡 Usa \`install_skill\` seguido del ID de la habilidad para activarla en tu conversación actual.`;
  return output;
}

export async function getSkill(id: string, userId: number) {
  const userSkillsDir = getUserSkillsDir(userId);
  const searchDirs = [BUILTIN_DIR, REPO_DIR, userSkillsDir];
  for (const dir of searchDirs) {
    if (!fs.existsSync(dir)) continue;

    const folders = fs.readdirSync(dir);
    for (const folder of folders) {
      const folderPath = path.join(dir, folder);
      let stats;
      try { stats = fs.statSync(folderPath); } catch { continue; }
      if (!stats.isDirectory()) continue;

      const skillMdPath = path.join(folderPath, "SKILL.md");
      if (!fs.existsSync(skillMdPath)) continue;
      
      const content = fs.readFileSync(skillMdPath, "utf-8");
      const nameMatch = content.match(/name:\s*(.+)/);
      const skillName = nameMatch ? nameMatch[1].trim() : "";
      
      const normalizedId = id.toLowerCase().replace(/[^a-zA-Z0-9]/g, "-");
      const normalizedFolder = folder.toLowerCase().replace(/[^a-zA-Z0-9]/g, "-");
      const normalizedSkillName = skillName.toLowerCase().replace(/[^a-zA-Z0-9]/g, "-");

      if (
        skillName.toLowerCase() === id.toLowerCase() ||
        folder.toLowerCase() === id.toLowerCase() ||
        normalizedSkillName === normalizedId ||
        normalizedFolder === normalizedId
      ) {
        const skillFiles = fs.readdirSync(folderPath)
          .filter(f => {
            try { return fs.statSync(path.join(folderPath, f)).isFile(); } catch { return false; }
          })
          .map(f => ({
            name: f,
            content: fs.readFileSync(path.join(folderPath, f), "utf-8")
          }));
        
        return { id: skillName || folder, folder, files: skillFiles, type: "folder", dir };
      }
    }

    // Buscar como ZIP
    const zipPath = path.join(dir, `${id}.zip`);
    if (fs.existsSync(zipPath)) {
      return { id, path: zipPath, type: "zip", dir };
    }
  }

  return null;
}

export async function installSkill(id: string, userId: number) {
  const skill = await getSkill(id, userId);
  if (!skill) {
    return `❌ No se encontró la habilidad con ID: \`${id}\` en la biblioteca ni en local.\n\nUsa \`search_skills\` para ver las disponibles.`;
  }

  const userSkillsDir = getUserSkillsDir(userId);
  // Si ya está activa en userSkillsDir
  if (skill.dir === userSkillsDir) {
    return `✅ La habilidad **'${id}'** ya está instalada y activa en las habilidades locales.`;
  }

  const targetFolderName = skill.folder || id.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();
  const targetDir = path.join(userSkillsDir, targetFolderName);

  // Si es tipo ZIP (descompresión pura en JS multiplataforma Linux/Windows sin invocar PowerShell ni shell)
  if (skill.type === "zip" && skill.path) {
    try {
      const resolvedTargetDir = path.resolve(targetDir);
      if (!fs.existsSync(resolvedTargetDir)) fs.mkdirSync(resolvedTargetDir, { recursive: true });
      const JSZipMod: any = await import("jszip");
      const JSZip = JSZipMod.default || JSZipMod;
      const zipBuffer = fs.readFileSync(skill.path);
      const zip = await JSZip.loadAsync(zipBuffer);

      for (const entryName of Object.keys(zip.files)) {
        const entry = zip.files[entryName];
        const safeRel = entryName.replace(/^[/\\]+/, "");
        if (!safeRel) continue;
        const destPath = path.resolve(resolvedTargetDir, safeRel);
        // Guardia Zip-Slip: impedir escritura fuera de targetDir
        if (destPath !== resolvedTargetDir && !destPath.startsWith(resolvedTargetDir + path.sep)) {
          throw new Error(`Entrada ZIP insegura bloqueada: ${entryName}`);
        }
        if (entry.dir) {
          if (!fs.existsSync(destPath)) fs.mkdirSync(destPath, { recursive: true });
        } else {
          const parent = path.dirname(destPath);
          if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
          const fileBuf = await entry.async("nodebuffer");
          fs.writeFileSync(destPath, fileBuf);
        }
      }
      
      // Subir a Drive para persistencia
      const driveOk = await uploadSkillToDrive(userId, targetFolderName, targetDir);
      
      return `✅ **Habilidad '${id}' instalada y activada correctamente** (${driveOk ? "ZIP extraído y guardado en Drive" : "ZIP extraído y activa en almacenamiento local"}).\n\n🧬 Ya está disponible en la conversación actual.`;
    } catch (err: any) {
      return `❌ Error extrayendo habilidad ZIP: ${err.message}`;
    }
  }

  // Tipo folder - copiar archivos del repositorio a la carpeta de activas del usuario
  try {
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

    for (const file of (skill as any).files || []) {
      fs.writeFileSync(path.join(targetDir, file.name), file.content);
    }

    // Subir a Drive para persistencia
    const driveOk = await uploadSkillToDrive(userId, targetFolderName, targetDir);

    return `✅ **Habilidad '${id}' instalada y activada correctamente** (${driveOk ? "guardada en Drive" : "activa en almacenamiento local"}).\n\n🧬 Ya está disponible en la conversación actual.`;
  } catch (err: any) {
    return `❌ Error al copiar los archivos de la habilidad: ${err.message}`;
  }
}

export async function createSkill(name: string, description: string, content: string | undefined, userId: number): Promise<string> {
  const folderName = name.trim().replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();
  const userSkillsDir = getUserSkillsDir(userId);
  
  try {
    let skillMd = "";
    if (!content) {
      skillMd = `## Descripción\n${description}\n\n## Cuándo usarla\nÚsala cuando el usuario solicite tareas relacionadas con ${name.toLowerCase()}.\n\n## Instrucciones paso a paso para el agente\n1. Analizar la solicitud del usuario detalladamente.\n2. Recopilar la información necesaria utilizando las herramientas de búsqueda web, Gmail o Drive si aplica.\n3. Aplicar las directrices de la habilidad para procesar la información.\n4. Estructurar el resultado final siguiendo el propósito: "${description}".\n\n## Entregables que debe generar\nDocumentos, informes o respuestas estructuradas guardados en Drive o entregados al usuario de forma clara.`;
    } else {
      const hasStructure = content.includes("## Descripción") && content.includes("## Cuándo usarla");
      if (!hasStructure) {
        skillMd = `## Descripción\n${description}\n\n## Cuándo usarla\nÚsala cuando el usuario solicite tareas relacionadas con ${name.toLowerCase()}.\n\n## Instrucciones paso a paso para el agente\n${content}\n\n## Entregables que debe generar\nReportes, archivos o confirmaciones de las acciones tomadas en base a las instrucciones.`;
      } else {
        skillMd = content;
      }
    }

    const fullSkillContent = `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${skillMd}`;

    // Crear en habilidades activas locales del usuario
    const activeTargetDir = path.join(userSkillsDir, folderName);
    if (!fs.existsSync(activeTargetDir)) fs.mkdirSync(activeTargetDir, { recursive: true });
    fs.writeFileSync(path.join(activeTargetDir, "SKILL.md"), fullSkillContent);
    
    // Crear subcarpeta de plantillas opcional si lo sugiere la descripción
    const needsTemplates = /plantilla|plantillas|template|templates|factura|invoice/i.test(name + " " + description);
    if (needsTemplates) {
      const templatesDir = path.join(activeTargetDir, "plantillas");
      if (!fs.existsSync(templatesDir)) {
        fs.mkdirSync(templatesDir, { recursive: true });
      }
      fs.writeFileSync(path.join(templatesDir, "README.txt"), "Carpeta para plantillas de la habilidad.");
    }

    // Subir a Drive para persistencia
    const driveOk = await uploadSkillToDrive(userId, folderName, activeTargetDir);
    
    return `✅ **Nueva habilidad '${name}' creada e instalada${driveOk ? " en tu Drive" : " en almacenamiento local"}**.\n\n🧬 Disponible desde ahora en la conversación actual.`;
  } catch (err: any) {
    return `❌ Error creando la habilidad: ${err.message}`;
  }
}

export async function loadSkill(skillName: string, userId: number): Promise<string | null> {
  const folderName = skillName.trim().replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();

  // 1. Si es una habilidad built-in, cargarla inmediatamente desde memoria/disco local sin depender de Drive
  if (isBuiltinSkill(folderName)) {
    const builtin = getBuiltinSkill(folderName);
    if (builtin) {
      return builtin.content;
    }
  }

  const userSkillsDir = getUserSkillsDir(userId);
  const localSkillMdPath = path.join(userSkillsDir, folderName, "SKILL.md");

  // 2. Intentar cargar desde caché local
  if (fs.existsSync(localSkillMdPath)) {
    try {
      return fs.readFileSync(localSkillMdPath, "utf8");
    } catch {}
  }

  // 3. Si no está local, intentar descargarlo desde Drive de forma dinámica (lazy)
  try {
    const skillDriveFolderId = await configManager.getOrCreateFolderPath(userId, ["silvania", "skills", folderName]);
    
    const searchRes = await runGog(
      `drive search "name = 'SKILL.md' and '${skillDriveFolderId}' in parents and trashed = false" --raw-query --json`,
      userId
    );
    const parsed = JSON.parse(searchRes);
    const driveFiles = parsed.files || [];
    
    if (driveFiles.length > 0) {
      const fileId = driveFiles[0].id;
      const targetDir = path.dirname(localSkillMdPath);
      if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
      
      await runGog(`drive download ${fileId} --out="${localSkillMdPath}"`, userId);
      if (fs.existsSync(localSkillMdPath)) {
        return fs.readFileSync(localSkillMdPath, "utf8");
      }
    }
  } catch (err: any) {
    console.error(`⚠️ [Skills] Error cargando skill '${skillName}' de Drive:`, err.message);
  }

  return null;
}

export async function loadSkills(userId: number): Promise<string[]> {
  const skills: string[] = [];
  const userSkillsDir = getUserSkillsDir(userId);
  if (fs.existsSync(userSkillsDir)) {
    const folders = fs.readdirSync(userSkillsDir);
    for (const folder of folders) {
      const skillPath = path.join(userSkillsDir, folder, "SKILL.md");
      if (fs.existsSync(skillPath)) {
        try {
          const content = fs.readFileSync(skillPath, "utf-8");
          skills.push(content);
        } catch { /* skip corrupted */ }
      }
    }
  }
  return skills;
}

export async function loadSkillsSummary(userId: number): Promise<string> {
  const userSkillsDir = getUserSkillsDir(userId);
  
  // Si la carpeta local no existe o no tiene subcarpetas, intentar sincronizar desde Drive proactivamente
  let localSkillsCount = 0;
  if (fs.existsSync(userSkillsDir)) {
    const folders = fs.readdirSync(userSkillsDir);
    localSkillsCount = folders.filter(f => {
      try { return fs.statSync(path.join(userSkillsDir, f)).isDirectory(); } catch { return false; }
    }).length;
  }

  if (localSkillsCount === 0) {
    console.log(`ℹ️ [Skills] No se encontraron habilidades locales para usuario ${userId}. Buscando en Drive...`);
    try {
      const { skillLoader } = await import("../services/skillLoader.js");
      await skillLoader.syncSkillsFromDrive(userId);
    } catch (err: any) {
      console.error("⚠️ [Skills] Error sincronizando de Drive al cargar resumen:", err.message);
    }
  }

  // Recopilar exclusivamente habilidades extra del usuario (omitir built-in para evitar duplicación)
  let extraSkillsSummary = "";
  if (fs.existsSync(userSkillsDir)) {
    const folders = fs.readdirSync(userSkillsDir);
    for (const folder of folders) {
      if (isBuiltinSkill(folder)) continue; // Omitir built-in aquí

      const folderPath = path.join(userSkillsDir, folder);
      let stats;
      try { stats = fs.statSync(folderPath); } catch { continue; }
      
      if (!stats.isDirectory()) continue;

      const skillPath = path.join(folderPath, "SKILL.md");
      if (fs.existsSync(skillPath)) {
        try {
          const content = fs.readFileSync(skillPath, "utf-8");
          const nameMatch = content.match(/name:\s*([^\n\r]+)/i);
          const descMatch = content.match(/description:\s*([^\n\r]+)/i);
          
          const name = nameMatch ? nameMatch[1].trim().replace(/['"]/g, "") : folder;
          let desc = descMatch ? descMatch[1].trim().replace(/['"]/g, "") : "Habilidad personalizada del usuario.";
          
          if (desc.length > 150) desc = desc.substring(0, 147) + "...";
          
          extraSkillsSummary += `- **${name}** (ID: \`${folder}\`): ${desc}\n`;
        } catch (err: any) {
          console.error(`⚠️ Error cargando resumen de skill extra en ${folder} para usuario ${userId}:`, err.message);
        }
      }
    }
  }

  // Devolver siempre la sección de capacidades built-in fijas inyectadas localmente,
  // más las skills extra de usuario si existen en Drive.
  return getBuiltinSkillsPromptSection(extraSkillsSummary);
}

/**
 * Helper para subir/actualizar los archivos de una skill a Google Drive del usuario.
 */
export async function uploadSkillToDrive(userId: number, folderName: string, localFolder: string): Promise<boolean> {
  try {
    const skillsFolderId = await configManager.getOrCreateFolderPath(userId, ["silvania", "skills"]);
    const skillDriveFolderId = await configManager.getOrCreateFolderPath(userId, ["silvania", "skills", folderName]);

    // Subir todos los archivos locales del folder de la skill
    const files = fs.readdirSync(localFolder);
    for (const file of files) {
      const localFilePath = path.join(localFolder, file);
      const stats = fs.statSync(localFilePath);

      if (stats.isFile()) {
        const searchRes = await runGog(
          `drive search "name = '${file}' and '${skillDriveFolderId}' in parents and trashed = false" --raw-query --json`,
          userId
        );
        const parsed = JSON.parse(searchRes);
        const driveFiles = parsed.files || (Array.isArray(parsed) ? parsed : []);
        
        if (driveFiles.length > 0) {
          await runGog(`drive upload "${localFilePath}" --replace=${driveFiles[0].id}`, userId);
        } else {
          await runGog(`drive upload "${localFilePath}" --parent=${skillDriveFolderId} --name="${file}"`, userId);
        }
      } else if (stats.isDirectory() && file === "plantillas") {
        // Sincronizar subcarpeta plantillas
        const templatesDriveId = await configManager.getOrCreateFolderPath(userId, ["silvania", "skills", folderName, "plantillas"]);
        const templateFiles = fs.readdirSync(localFilePath);
        for (const tf of templateFiles) {
          const tfLocalPath = path.join(localFilePath, tf);
          if (fs.statSync(tfLocalPath).isFile()) {
            const searchTf = await runGog(
              `drive search "name = '${tf}' and '${templatesDriveId}' in parents and trashed = false" --raw-query --json`,
              userId
            );
            const parsedTf = JSON.parse(searchTf);
            const driveTfFiles = parsedTf.files || [];
            
            if (driveTfFiles.length > 0) {
              await runGog(`drive upload "${tfLocalPath}" --replace=${driveTfFiles[0].id}`, userId);
            } else {
              await runGog(`drive upload "${tfLocalPath}" --parent=${templatesDriveId} --name="${tf}"`, userId);
            }
          }
        }
      }
    }
    
    // Registrar también la skill en config.json
    const config = await configManager.loadConfig(userId);
    if (!config.installedSkills.includes(folderName)) {
      config.installedSkills.push(folderName);
      await configManager.saveConfig(userId, config);
    }
    const { skillLoader } = await import("../services/skillLoader.js");
    skillLoader.invalidateCache(userId);
    return true;
  } catch (err: any) {
    console.error(`❌ [Skills Drive] Error al sincronizar skill '${folderName}' a Google Drive:`, err.message);
    return false;
  }
}
