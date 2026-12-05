/* founder_views/eva-engine.js — Motor Multimodal Eva (0 Scopes Google · Privacidad Efímera Local) */
(() => {
  const STORAGE_KEYS = {
    profile: "eva_v2_profile",
    progress: "eva_v2_progress",
    activeProfileId: "eva_v2_active_profile_id",
  };

  function safeParseJson(raw, fallback) {
    try {
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function createDefaultProfile(overrides = {}) {
    return {
      mode: "kids",
      name: "",
      age: "",
      difficulty: "",
      style: "",
      ttsVoice: "Lucia",
      configuredOnce: false,
      ...overrides,
    };
  }

  function createEmptyProgress(overrides = {}) {
    return {
      totalStars: 0,
      diagnosticSummary: null,
      domainScores: {
        articulation: [],
        lipMobility: [],
        comprehension: [],
        memory: [],
      },
      history: [],
      ...overrides,
    };
  }

  let activeProfileId = localStorage.getItem(STORAGE_KEYS.activeProfileId) || "prof_default";

  let userProfile = createDefaultProfile(
    safeParseJson(localStorage.getItem(STORAGE_KEYS.profile), {
      name: localStorage.getItem("eva_profile_name") || "",
    })
  );

  let progressState = createEmptyProgress(
    safeParseJson(localStorage.getItem(STORAGE_KEYS.progress), {
      totalStars: parseInt(localStorage.getItem("eva_stars_count") || "0", 10) || 0,
    })
  );

  // ========================================================
  // BÓVEDA LOCAL INDEXEDDB + MULTI-PERFIL + CLIPS EN EQUIPO
  // ========================================================
  const EvaVault = (() => {
    const DB_NAME = "eva_local_vault_v1";
    const DB_VERSION = 1;
    let dbPromise = null;
    const memProfiles = new Map();
    const memClips = new Map();

    function open() {
      if (dbPromise) return dbPromise;
      dbPromise = new Promise((resolve) => {
        if (!window.indexedDB) return resolve(null);
        try {
          const req = window.indexedDB.open(DB_NAME, DB_VERSION);
          req.onupgradeneeded = (ev) => {
            const db = ev.target.result;
            if (!db.objectStoreNames.contains("profiles")) {
              db.createObjectStore("profiles", { keyPath: "id" });
            }
            if (!db.objectStoreNames.contains("clips")) {
              const clipStore = db.createObjectStore("clips", { keyPath: "id" });
              clipStore.createIndex("by_profile", "profileId", { unique: false });
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
      return dbPromise;
    }

    async function txRun(storeName, mode, worker) {
      const db = await open();
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(storeName, mode);
          const store = tx.objectStore(storeName);
          const req = worker(store);
          if (req && typeof req === "object" && "onsuccess" in req) {
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => resolve(null);
          } else {
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(null);
          }
        } catch {
          resolve(null);
        }
      });
    }

    async function getAllProfiles() {
      const rows = await txRun("profiles", "readonly", (s) => s.getAll());
      if (Array.isArray(rows)) return rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return Array.from(memProfiles.values());
    }

    async function getProfile(id) {
      const row = await txRun("profiles", "readonly", (s) => s.get(id));
      return row || memProfiles.get(id) || null;
    }

    async function putProfile(rec) {
      memProfiles.set(rec.id, rec);
      await txRun("profiles", "readwrite", (s) => s.put(rec));
      return rec;
    }

    async function deleteProfile(id) {
      memProfiles.delete(id);
      await txRun("profiles", "readwrite", (s) => s.delete(id));
      const clips = await getClipsByProfile(id);
      for (const c of clips) {
        await deleteClip(c.id);
      }
    }

    async function getClipsByProfile(profileId) {
      const db = await open();
      if (!db) {
        return Array.from(memClips.values())
          .filter((c) => c.profileId === profileId)
          .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
      }
      return new Promise((resolve) => {
        try {
          const tx = db.transaction("clips", "readonly");
          const idx = tx.objectStore("clips").index("by_profile");
          const req = idx.getAll(profileId);
          req.onsuccess = () => {
            const list = Array.isArray(req.result) ? req.result : [];
            resolve(list.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0)));
          };
          req.onerror = () => resolve([]);
        } catch {
          resolve([]);
        }
      });
    }

    async function putClip(clipRec) {
      memClips.set(clipRec.id, clipRec);
      await txRun("clips", "readwrite", (s) => s.put(clipRec));
      return clipRec;
    }

    async function deleteClip(clipId) {
      memClips.delete(clipId);
      await txRun("clips", "readwrite", (s) => s.delete(clipId));
    }

    async function requestPersistence() {
      try {
        if (navigator.storage && navigator.storage.persist) {
          return await navigator.storage.persist();
        }
      } catch {}
      return false;
    }

    async function boot() {
      await requestPersistence();
      let list = await getAllProfiles();
      if (list.length === 0) {
        const seedRec = {
          id: activeProfileId || "prof_default",
          ...createDefaultProfile(userProfile),
          progressState: createEmptyProgress(progressState),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        await putProfile(seedRec);
        list = [seedRec];
      }
      const chosen = list.find((p) => p.id === activeProfileId) || list[0];
      if (chosen) {
        activeProfileId = chosen.id;
        localStorage.setItem(STORAGE_KEYS.activeProfileId, activeProfileId);
        userProfile = createDefaultProfile(chosen);
        progressState = createEmptyProgress(chosen.progressState);
      }
      return list;
    }

    return {
      open,
      boot,
      getAllProfiles,
      getProfile,
      putProfile,
      deleteProfile,
      getClipsByProfile,
      putClip,
      deleteClip,
    };
  })();

  function buildActiveProfileRecord() {
    return {
      id: activeProfileId || "prof_default",
      mode: userProfile.mode || "kids",
      name: userProfile.name || "",
      age: userProfile.age || "",
      difficulty: userProfile.difficulty || "",
      style: userProfile.style || "",
      ttsVoice: userProfile.ttsVoice || "Lucia",
      configuredOnce: Boolean(userProfile.configuredOnce),
      progressState: createEmptyProgress(progressState),
      updatedAt: Date.now(),
    };
  }

  let linkedDirHandle = null;
  let folderSyncTimer = null;

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEYS.activeProfileId, activeProfileId);
      localStorage.setItem(STORAGE_KEYS.profile, JSON.stringify(userProfile));
      localStorage.setItem("eva_profile_name", userProfile.name || "");
      localStorage.setItem(STORAGE_KEYS.progress, JSON.stringify(progressState));
      localStorage.setItem("eva_stars_count", String(progressState.totalStars || 0));
    } catch {}
    EvaVault.putProfile(buildActiveProfileRecord()).then(() => {
      renderLocalProfilesBar();
      updateStorageEstimateUI();
      if (linkedDirHandle) {
        clearTimeout(folderSyncTimer);
        folderSyncTimer = setTimeout(() => {
          syncLocalFolderNow(true);
        }, 800);
      }
    });
  }

  let catalog = {
    exercises: [],
    lessons: [],
    tracks: [],
    auditoryPairs: [],
    lipPraxias: [],
    memorySequences: [],
    semanticItems: [],
    evocationItems: [],
  };

  // Estado de clase y sesión en tiempo real
  let currentTrack = null;
  let currentTrackIndex = 1;
  let currentStageIndex = 0; // 0..3
  let completedStageSet = new Set();
  let currentExerciseText = "";
  let currentExerciseName = "";
  let currentActivityType = "speech_practice";
  let showSyllables = false;
  let sessionScoresHistory = [];
  let chatHistory = [];
  let consecutiveSttFailures = 0;
  let standaloneGameState = null;

  // Audio, STT híbrido (WebSpeech + MediaRecorder Whisper RAM) y TTS
  let isCalling = false;
  let recognition = null;
  let isRecognitionRunning = false;
  let speechSupported = false;
  let micStream = null;
  let audioContext = null;
  let analyser = null;
  let visualizerAnimId = null;
  let mediaRecorder = null;
  let recordedChunks = [];
  let isWhisperRecording = false;
  let isSpeakingTTS = false;
  let evaFinishedSpeakingTime = 0;
  let ttsWatchdogTimer = null;
  let ttsVoice = null;
  let evaChatterHistory = [];
  let metronomeTimer = null;

  // Cámara / MediaPipe FaceMesh Lip Mirror
  let isCameraActive = false;
  let camStream = null;
  let faceMeshInstance = null;
  let camFrameLoopId = null;
  let lastFaceTick = 0;
  let smoothSymmetry = 100;
  let latestLipTelemetry = {
    cameraActive: false,
    mouthDetected: false,
    marAvg: 0,
    marPeak: 0,
    spreadRatio: 0,
    symmetryScore: 100,
    closureDetected: false,
    targetPose: "open_a",
    poseMatched: false,
  };
  let praxiaHoldMs = 0;
  let lastPraxiaTs = 0;

  // ========================================================
  // HELPERS DE NORMALIZACIÓN & ANTI-ECO PRECISO
  // ========================================================
  function normalizeSpeech(str) {
    return String(str || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9ñ\s]/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  // Solo filtra eco de comentarios largos de Eva — NUNCA descarta sílabas cortas ni la frase modelo repetida
  function isEchoOfEva(userText) {
    const userClean = normalizeSpeech(userText);
    if (!userClean) return true;
    const msSinceEva = Date.now() - evaFinishedSpeakingTime;

    // Nunca descartar si coincide con el objetivo actual o palabras esperadas del reto
    const targetClean = normalizeSpeech(currentExerciseText);
    if (targetClean && (targetClean.includes(userClean) || userClean.includes(targetClean))) {
      return false;
    }

    // Permitir sílabas o monosílabos ("a", "o", "ra", "ma", "si", "no") cuando Eva no está justo sonando
    if (userClean.length <= 2) {
      return isSpeakingTTS || msSinceEva < 450;
    }

    if (msSinceEva < 450 && !isWhisperRecording) {
      for (const phrase of evaChatterHistory) {
        if (!phrase || phrase.length < 6) continue;
        if (phrase.includes(userClean) && userClean.length >= 6) return true;
        const uWords = userClean.split(" ");
        const eWords = phrase.split(" ");
        if (uWords.length >= 3) {
          const hits = uWords.filter((w) => w.length > 2 && eWords.includes(w));
          if (hits.length >= Math.ceil(uWords.length * 0.75)) return true;
        }
      }
    }
    return false;
  }

  // ========================================================
  // CATÁLOGO OFFLINE DE RESPUESTA INMEDIATA + CARGA SERVIDOR
  // ========================================================
  const OFFLINE_DEFAULT_CATALOG = {
    tracks: [
      {
        mode: "kids",
        trackIndex: 1,
        name: "Bosque de los Soplos y /R/",
        badge: "Mundo 1 · Vocales y /R/",
        subtitle: "Activación labial, oído fino (/r/ vs /l/), práctica suave y evocación.",
        phrase: "El perro corre rápido",
        scaffoldSyllables: "El pe-rro co-rre rá-pi-do",
        stages: [
          { stageNumber: 1, kind: "cognitive_game", gameType: "lip_praxia_mirror", title: "1. Espejo Labial", goal: "Preparar apertura /A/ y sonrisa." },
          { stageNumber: 2, kind: "cognitive_game", gameType: "auditory_pairs", title: "2. Oído Fino", goal: "Diferenciar sonidos cercanos." },
          { stageNumber: 3, kind: "speech_practice", title: "3. Habla Guiada", targetText: "El perro corre rápido", scaffoldSyllables: "El pe-rro co-rre rá-pi-do", tips: "Silabea despacio sin tensión." },
          { stageNumber: 4, kind: "cognitive_game", gameType: "lexical_evocation", title: "4. Evocación Lúdica", goal: "Completar la palabra clave." },
        ],
      },
      {
        mode: "kids",
        trackIndex: 2,
        name: "Laguna de la /S/ Suave",
        badge: "Mundo 2 · Fluidez y /S/",
        subtitle: "Control de aire dental, memoria secuencial y frases fluidas.",
        phrase: "El sol sale siempre",
        scaffoldSyllables: "El sol sa-le siem-pre",
        stages: [
          { stageNumber: 1, kind: "cognitive_game", gameType: "lip_praxia_mirror", title: "1. Praxia de Sonrisa", goal: "Colocar comisuras para la /S/." },
          { stageNumber: 2, kind: "cognitive_game", gameType: "verbal_memory", title: "2. Eco de Memoria", goal: "Recordar secuencia breve." },
          { stageNumber: 3, kind: "speech_practice", title: "3. Frase Suave", targetText: "El sol sale siempre", scaffoldSyllables: "El sol sa-le siem-pre", tips: "Sopla suavemente entre los dientes." },
          { stageNumber: 4, kind: "cognitive_game", gameType: "semantic_comprehension", title: "4. Reto Lógico", goal: "Responder con calma." },
        ],
      },
      {
        mode: "kids",
        trackIndex: 3,
        name: "Cumbre de Atención Verbal",
        badge: "Mundo 3 · Memoria y Comprensión",
        subtitle: "Secuencias de 3-4 elementos y asociación semántica visual.",
        phrase: "Mi casa tiene luz",
        scaffoldSyllables: "Mi ca-sa tie-ne luz",
        stages: [
          { stageNumber: 1, kind: "cognitive_game", gameType: "auditory_pairs", title: "1. Discriminación", goal: "Escuchar con calma." },
          { stageNumber: 2, kind: "cognitive_game", gameType: "verbal_memory", title: "2. Memoria Ordenada", goal: "Mantener el orden exacto." },
          { stageNumber: 3, kind: "speech_practice", title: "3. Voz Firme", targetText: "Mi casa tiene luz", scaffoldSyllables: "Mi ca-sa tie-ne luz", tips: "Pronuncia cada sílaba clara." },
          { stageNumber: 4, kind: "cognitive_game", gameType: "semantic_comprehension", title: "4. Categorías", goal: "Asociar significado." },
        ],
      },
      {
        mode: "kids",
        trackIndex: 4,
        name: "Laboratorio de Lectoescritura",
        badge: "Mundo 4 · Acceso Léxico",
        subtitle: "Nombrado rápido, ritmo silábico y seguridad comunicativa.",
        phrase: "La mariposa vuela alto",
        scaffoldSyllables: "La ma-ri-po-sa vue-la al-to",
        stages: [
          { stageNumber: 1, kind: "cognitive_game", gameType: "lip_praxia_mirror", title: "1. Movilidad Facial", goal: "Calentar musculatura." },
          { stageNumber: 2, kind: "cognitive_game", gameType: "lexical_evocation", title: "2. Acceso Léxico", goal: "Encontrar la palabra." },
          { stageNumber: 3, kind: "speech_practice", title: "3. Lectura Rítmica", targetText: "La mariposa vuela alto", scaffoldSyllables: "La ma-ri-po-sa vue-la al-to", tips: "Usa el metrónomo si ayuda." },
          { stageNumber: 4, kind: "cognitive_game", gameType: "verbal_memory", title: "4. Cierre Cognitivo", goal: "Consolidar recuerdo." },
        ],
      },
      {
        mode: "rehab",
        trackIndex: 1,
        name: "Módulo 1 · Activación Orofacial",
        badge: "Módulo 1 · Control Motor",
        subtitle: "Simetría facial bilateral, apertura controlada y articulación de apoyo.",
        phrase: "Quiero agua fresca",
        scaffoldSyllables: "Quie-ro a-gua fres-ca",
        stages: [
          { stageNumber: 1, kind: "cognitive_game", gameType: "lip_praxia_mirror", title: "1. Espejo Simétrico", goal: "Control suave sin forzar." },
          { stageNumber: 2, kind: "cognitive_game", gameType: "auditory_pairs", title: "2. Contraste /P/-/B/", goal: "Diferenciar oclusivas." },
          { stageNumber: 3, kind: "speech_practice", title: "3. Frase Cotidiana", targetText: "Quiero agua fresca", scaffoldSyllables: "Quie-ro a-gua fres-ca", tips: "Respira antes y marca sílabas." },
          { stageNumber: 4, kind: "cognitive_game", gameType: "lexical_evocation", title: "4. Nombrado Útil", goal: "Evocar vocablo funcional." },
        ],
      },
      {
        mode: "rehab",
        trackIndex: 2,
        name: "Módulo 2 · Pacing y Fluidez",
        badge: "Módulo 2 · Disartria y Ritmo",
        subtitle: "Segmentación silábica pausada y claridad consonántica progresiva.",
        phrase: "Hoy me siento mejor",
        scaffoldSyllables: "Hoy me sien-to me-jor",
        stages: [
          { stageNumber: 1, kind: "cognitive_game", gameType: "lip_praxia_mirror", title: "1. Cierre Bilabial", goal: "Contacto suave de labios." },
          { stageNumber: 2, kind: "cognitive_game", gameType: "verbal_memory", title: "2. Memoria Funcional", goal: "Retener 3 conceptos." },
          { stageNumber: 3, kind: "speech_practice", title: "3. Habla Rítmica", targetText: "Hoy me siento mejor", scaffoldSyllables: "Hoy me sien-to me-jor", tips: "Apóyate en un toque por sílaba." },
          { stageNumber: 4, kind: "cognitive_game", gameType: "semantic_comprehension", title: "4. Situación Diaria", goal: "Elegir acción útil." },
        ],
      },
      {
        mode: "rehab",
        trackIndex: 3,
        name: "Módulo 3 · Afasia y Evocación",
        badge: "Módulo 3 · Acceso Léxico",
        subtitle: "Recuperación de palabras frecuentes mediante pistas semánticas y fonológicas.",
        phrase: "Necesito descansar un momento",
        scaffoldSyllables: "Ne-ce-si-to des-can-sar un mo-men-to",
        stages: [
          { stageNumber: 1, kind: "cognitive_game", gameType: "lexical_evocation", title: "1. Evocación Guiada", goal: "Asociar uso y palabra." },
          { stageNumber: 2, kind: "cognitive_game", gameType: "semantic_comprehension", title: "2. Orden Funcional", goal: "Comprender relación lógica." },
          { stageNumber: 3, kind: "speech_practice", title: "3. Expresión Segura", targetText: "Necesito descansar un momento", scaffoldSyllables: "Ne-ce-si-to des-can-sar un mo-men-to", tips: "Tómate el tiempo necesario." },
          { stageNumber: 4, kind: "cognitive_game", gameType: "auditory_pairs", title: "4. Atención Auditiva", goal: "Afianzar discriminación." },
        ],
      },
      {
        mode: "rehab",
        trackIndex: 4,
        name: "Módulo 4 · Memoria de Trabajo",
        badge: "Módulo 4 · Cognición Global",
        subtitle: "Integración de memoria inmediata, comprensión verbal y autoevaluación.",
        phrase: "Mañana saldré a caminar",
        scaffoldSyllables: "Ma-ña-na sal-dré a ca-mi-nar",
        stages: [
          { stageNumber: 1, kind: "cognitive_game", gameType: "verbal_memory", title: "1. Secuencia Breve", goal: "Sostener orden verbal." },
          { stageNumber: 2, kind: "cognitive_game", gameType: "lip_praxia_mirror", title: "2. Relajación Facial", goal: "Movilidad cómoda." },
          { stageNumber: 3, kind: "speech_practice", title: "3. Propósito Activo", targetText: "Mañana saldré a caminar", scaffoldSyllables: "Ma-ña-na sal-dré a ca-mi-nar", tips: "Vocaliza con calma." },
          { stageNumber: 4, kind: "cognitive_game", gameType: "lexical_evocation", title: "4. Refuerzo Final", goal: "Consolidar léxico." },
        ],
      },
    ],
    auditoryPairs: [
      { mode: "kids", contrastLabel: "/r/ vs /rr/", targetWord: "caro", distractorWord: "carro", emojiA: "💎", emojiB: "🚗", promptHint: "Una suena suave y la otra vibra fuerte" },
      { mode: "kids", contrastLabel: "/p/ vs /b/", targetWord: "pata", distractorWord: "bata", emojiA: "🦆", emojiB: "🧥", promptHint: "Fíjate si explota suave con los labios" },
      { mode: "rehab", contrastLabel: "/p/ vs /b/", targetWord: "peso", distractorWord: "beso", emojiA: "⚖️", emojiB: "💋", promptHint: "Diferencia sonora o sorda inicial" },
      { mode: "rehab", contrastLabel: "/t/ vs /d/", targetWord: "tía", distractorWord: "día", emojiA: "👩", emojiB: "☀️", promptHint: "Ataque lingual inicial" },
    ],
    lipPraxias: [
      { mode: "kids", title: "León Bostezando (/A/)", label: "Apertura amplia", soundCue: "AAAA", targetPose: "open_a", instruction: "Abre grande la boca como un león diciendo AAAA durante 2 segundos." },
      { mode: "kids", title: "Besito Redondo (/U/)", label: "Proyección labial", soundCue: "UUUU", targetPose: "round_ou", instruction: "Lleva los labios hacia delante en círculo diciendo UUUU." },
      { mode: "rehab", title: "Apertura Mandibular Suave", label: "Apertura MAR", soundCue: "AAA", targetPose: "open_a", instruction: "Abre la boca despacio sin dolor manteniendo la barbilla centrada." },
      { mode: "rehab", title: "Sonrisa Simétrica (/I/)", label: "Estiramiento bilateral", soundCue: "III", targetPose: "smile_ie", instruction: "Lleva suavemente ambas comisuras hacia atrás en sonrisa." },
    ],
    memorySequences: [
      { mode: "kids", promptTitle: "Camino del Bosque", sequence: ["sol", "árbol", "luna"], distractors: ["nube", "flor"] },
      { mode: "rehab", promptTitle: "Objetos Cotidianos", sequence: ["llave", "vaso", "reloj"], distractors: ["mesa", "libro"] },
    ],
    semanticItems: [
      { mode: "kids", questionText: "Toca primero el animal que nada y después lo que ilumina el cielo de día:", options: [{ id: "pez", label: "🐟 Pez" }, { id: "sol", label: "☀️ Sol" }, { id: "zapato", label: "👟 Zapato" }], expectedOrderIds: ["pez", "sol"], explanation: "El pez nada en el agua y el sol ilumina el día." },
      { mode: "rehab", questionText: "Selecciona primero qué usas para beber agua y luego con qué escribes:", options: [{ id: "vaso", label: "🥛 Vaso" }, { id: "boli", label: "🖊️ Bolígrafo" }, { id: "zapato", label: "👞 Zapato" }], expectedOrderIds: ["vaso", "boli"], explanation: "El vaso sirve para beber y el bolígrafo para escribir." },
    ],
    evocationItems: [
      { mode: "kids", categoryHint: "Cocina", sentenceWithBlank: "Para tomar sopa caliente uso una ___", pacedSyllables: "cu-cha-ra", acceptedAnswers: ["cuchara"], distractors: ["almohada", "pelota"] },
      { mode: "rehab", categoryHint: "Rutina diaria", sentenceWithBlank: "Antes de salir de casa cierro la puerta con la ___", pacedSyllables: "lla-ve", acceptedAnswers: ["llave", "llaves"], distractors: ["toalla", "naranja"] },
    ],
  };

  async function loadEvaCatalog() {
    catalog = { ...OFFLINE_DEFAULT_CATALOG, ...catalog };
    if (!navigator.onLine) return;
    try {
      const res = await fetch("/api/eva-exercises");
      if (res.ok) {
        const remote = await res.json();
        catalog = {
          exercises: remote.exercises?.length ? remote.exercises : [],
          lessons: remote.lessons?.length ? remote.lessons : [],
          tracks: remote.tracks?.length ? remote.tracks : OFFLINE_DEFAULT_CATALOG.tracks,
          auditoryPairs: remote.auditoryPairs?.length ? remote.auditoryPairs : OFFLINE_DEFAULT_CATALOG.auditoryPairs,
          lipPraxias: remote.lipPraxias?.length ? remote.lipPraxias : OFFLINE_DEFAULT_CATALOG.lipPraxias,
          memorySequences: remote.memorySequences?.length ? remote.memorySequences : OFFLINE_DEFAULT_CATALOG.memorySequences,
          semanticItems: remote.semanticItems?.length ? remote.semanticItems : OFFLINE_DEFAULT_CATALOG.semanticItems,
          evocationItems: remote.evocationItems?.length ? remote.evocationItems : OFFLINE_DEFAULT_CATALOG.evocationItems,
        };
      }
    } catch (err) {
      console.warn("Cargando catálogo offline integrado:", err);
    }
  }

  function applyUserModeTheme(mode) {
    const cleanMode = mode === "rehab" ? "rehab" : "kids";
    userProfile.mode = cleanMode;
    document.body.classList.toggle("mode-rehab", cleanMode === "rehab");

    const cardKids = document.getElementById("card-mode-kids");
    const cardRehab = document.getElementById("card-mode-rehab");
    if (cardKids) cardKids.classList.toggle("selected-kids", cleanMode === "kids");
    if (cardRehab) cardRehab.classList.toggle("selected-rehab", cleanMode === "rehab");

    const pill = document.getElementById("nav-mode-pill");
    const brand = document.getElementById("nav-brand-label");
    const mapTabLabel = document.getElementById("tab-map-label");
    const mapTitle = document.getElementById("map-screen-title");
    const mapSub = document.getElementById("map-screen-subtitle");

    if (cleanMode === "rehab") {
      if (pill) pill.innerText = "Rehabilitación";
      if (brand) brand.innerText = "Eva Rehabilitación";
      if (mapTabLabel) mapTabLabel.innerText = "Módulos";
      if (mapTitle) mapTitle.innerText = "Programa de Rehabilitación del Habla y Cognición";
      if (mapSub) mapSub.innerText = "Cuatro módulos estructurados de activación facial, control silábico, evocación léxica y memoria funcional.";
    } else {
      if (pill) pill.innerText = "Infantil 4-12";
      if (brand) brand.innerText = "Eva Infantil";
      if (mapTabLabel) mapTabLabel.innerText = "Mundos";
      if (mapTitle) mapTitle.innerText = "Mundos de la Voz, Lenguaje y Cognición";
      if (mapSub) mapSub.innerText = "Elige un mundo para jugar, entrenar tu voz, mover los labios y superar retos mentales.";
    }

    renderTracksList();
    updatePlayerDisplay();
  }

  async function renderLocalProfilesBar() {
    const bar = document.getElementById("local-profiles-bar");
    if (!bar) return;
    const profiles = await EvaVault.getAllProfiles();
    bar.innerHTML =
      profiles
        .map((p) => {
          const isActive = p.id === activeProfileId;
          const label = p.name ? escapeHtml(p.name) : "Perfil sin nombre";
          const tag = p.mode === "rehab" ? "Rehab" : "4-12";
          return `<div class="profile-chip-pill ${isActive ? "active" : ""}">
            <button type="button" class="profile-chip-main" onclick="switchLocalProfile('${escapeHtml(p.id)}')">
              <i class="fa-solid ${p.mode === "rehab" ? "fa-heart-pulse" : "fa-child-reaching"}"></i>
              <span>${label}</span>
              <small>${tag} · ⭐${p.progressState?.totalStars || 0}</small>
            </button>
            ${
              profiles.length > 1
                ? `<button type="button" class="profile-chip-del" onclick="deleteLocalProfile('${escapeHtml(p.id)}')" title="Eliminar perfil local">×</button>`
                : ""
            }
          </div>`;
        })
        .join("") +
      `<button type="button" class="profile-chip-add" onclick="createNewLocalProfile()">
        <i class="fa-solid fa-user-plus"></i> Nuevo Perfil Local
      </button>`;
  }

  window.switchLocalProfile = async function (profileId) {
    const target = await EvaVault.getProfile(profileId);
    if (!target) return;
    activeProfileId = target.id;
    userProfile = createDefaultProfile(target);
    progressState = createEmptyProgress(target.progressState);
    localStorage.setItem(STORAGE_KEYS.activeProfileId, activeProfileId);
    saveState();

    const nameIn = document.getElementById("setup-name");
    const ageIn = document.getElementById("setup-age");
    const focusEl = document.getElementById("setup-focus");
    if (nameIn) nameIn.value = userProfile.name || "";
    if (ageIn) ageIn.value = userProfile.age || "";
    if (focusEl && userProfile.difficulty) focusEl.value = userProfile.difficulty;

    applyUserModeTheme(userProfile.mode);
    renderLocalProfilesBar();
    updatePlayerDisplay();
  };

  window.createNewLocalProfile = async function () {
    const newId = "prof_" + Date.now().toString(36);
    activeProfileId = newId;
    userProfile = createDefaultProfile({ mode: userProfile.mode || "kids", configuredOnce: false });
    progressState = createEmptyProgress();
    await EvaVault.putProfile({
      ...buildActiveProfileRecord(),
      createdAt: Date.now(),
    });
    const nameIn = document.getElementById("setup-name");
    const ageIn = document.getElementById("setup-age");
    if (nameIn) nameIn.value = "";
    if (ageIn) ageIn.value = "";
    saveState();
    applyUserModeTheme(userProfile.mode);
    window.showScreen("selector");
    nameIn?.focus();
  };

  window.deleteLocalProfile = async function (profileId) {
    const list = await EvaVault.getAllProfiles();
    if (list.length <= 1) return;
    if (!window.confirm("¿Eliminar este perfil y sus clips locales de este dispositivo?")) return;
    await EvaVault.deleteProfile(profileId);
    const remaining = await EvaVault.getAllProfiles();
    if (remaining[0]) {
      await window.switchLocalProfile(remaining[0].id);
    }
  };

  window.selectUserMode = function (mode) {
    applyUserModeTheme(mode);
    saveState();
  };

  window.confirmProfileAndStart = function (targetScreen) {
    const nameEl = document.getElementById("setup-name");
    const ageEl = document.getElementById("setup-age");
    const focusEl = document.getElementById("setup-focus");
    if (nameEl) userProfile.name = nameEl.value.trim();
    if (ageEl) userProfile.age = ageEl.value.trim();
    if (focusEl && focusEl.value) userProfile.difficulty = focusEl.value;
    userProfile.configuredOnce = true;
    saveState();
    applyUserModeTheme(userProfile.mode);

    if (targetScreen === "diagnostic") {
      window.startDiagnosticFlow();
    } else {
      window.showScreen("map");
      const hi = userProfile.name ? `¡Hola, ${userProfile.name}! ` : "¡Hola! ";
      const msg =
        userProfile.mode === "rehab"
          ? `${hi}Hemos preparado tus módulos de rehabilitación. Pulsa en el que desees o realiza primero tu evaluación breve.`
          : `${hi}¡Tu aventura está lista! Elige un mundo o entra en Juegos Cognitivos cuando quieras.`;
      const cMsg = document.getElementById("eva-companion-msg");
      if (cMsg) cMsg.innerText = msg;
      speak(msg);
    }
  };

  function updatePlayerDisplay() {
    const nameEl = document.getElementById("player-display-name");
    if (nameEl) nameEl.innerText = userProfile.name || "Configurar Perfil";
    const starsEl = document.getElementById("total-stars-count");
    if (starsEl) starsEl.innerText = String(progressState.totalStars || 0);
    updateTtsVoiceButtonUI();
  }

  function renderTracksList() {
    const container = document.getElementById("tracks-list-container");
    if (!container) return;
    const modeTracks = (catalog.tracks || []).filter((t) => t.mode === userProfile.mode);
    if (modeTracks.length === 0) {
      container.innerHTML = `<div class="world-card"><div>Cargando módulos...</div></div>`;
      return;
    }
    container.innerHTML = modeTracks
      .map(
        (t) => `
      <div class="world-card" onclick="startTrack(${t.trackIndex})">
        <div class="world-info">
          <h3>${t.badge}</h3>
          <p>${t.subtitle}</p>
        </div>
        <button class="btn-primary-eva" style="padding:0.5rem 0.9rem; font-size:0.8rem;">
          <i class="fa-solid fa-play"></i> Abrir
        </button>
      </div>`
      )
      .join("");
  }

  window.showScreen = function (screenId) {
    document.querySelectorAll(".game-screen").forEach((s) => s.classList.remove("active"));
    const target = document.getElementById(`screen-${screenId}`);
    if (target) target.classList.add("active");

    document.querySelectorAll(".nav-tab-btn").forEach((b) => b.classList.remove("active"));
    const tabMap = { map: "tab-map", diagnostic: "tab-diagnostic", games: "tab-games", progress: "tab-progress" };
    if (tabMap[screenId]) {
      document.getElementById(tabMap[screenId])?.classList.add("active");
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  // ========================================================
  // MOTOR DE CLASE COMPLETA (4 ETAPAS ADAPTATIVAS SIN ATASCOS)
  // ========================================================
  window.startTrack = function (trackIndex) {
    const modeTracks = (catalog.tracks || []).filter((t) => t.mode === userProfile.mode);
    const chosen = modeTracks.find((t) => t.trackIndex === trackIndex) || modeTracks[0];
    if (!chosen) return;
    standaloneGameState = null;
    currentTrack = chosen;
    currentTrackIndex = chosen.trackIndex;
    currentStageIndex = 0;
    completedStageSet = new Set();
    consecutiveSttFailures = 0;
    sessionScoresHistory = [];
    chatHistory = [];

    window.showScreen("exercise");
    renderCurrentClassStage();
  };

  function renderStageStepper() {
    const stepper = document.getElementById("stage-stepper");
    if (!stepper) return;
    if (!currentTrack || standaloneGameState) {
      stepper.style.display = "none";
      return;
    }
    stepper.style.display = "grid";
    stepper.innerHTML = currentTrack.stages
      .map((st, idx) => {
        const cls = idx === currentStageIndex ? "active" : completedStageSet.has(idx) ? "done" : "";
        return `<button class="stage-pill ${cls}" onclick="jumpToStage(${idx})">${completedStageSet.has(idx) ? "✅ " : ""}${st.title}</button>`;
      })
      .join("");
  }

  window.jumpToStage = function (idx) {
    if (!currentTrack || idx < 0 || idx >= currentTrack.stages.length) return;
    currentStageIndex = idx;
    consecutiveSttFailures = 0;
    renderCurrentClassStage();
  };

  window.prevClassStage = function () {
    if (standaloneGameState) {
      window.showScreen("games");
      return;
    }
    if (currentStageIndex > 0) {
      currentStageIndex--;
      renderCurrentClassStage();
    } else {
      window.showScreen("map");
    }
  };

  window.nextClassStage = function () {
    if (standaloneGameState) {
      window.launchStandaloneGame(standaloneGameState.gameType);
      return;
    }
    if (!currentTrack) return;
    completedStageSet.add(currentStageIndex);
    if (currentStageIndex < currentTrack.stages.length - 1) {
      currentStageIndex++;
      consecutiveSttFailures = 0;
      renderCurrentClassStage();
    } else {
      window.finishFullClassSession();
    }
  };

  function renderCurrentClassStage() {
    renderStageStepper();
    const stage = currentTrack.stages[currentStageIndex];
    if (!stage) return;

    currentActivityType = stage.gameType || stage.kind;
    const badgeEl = document.getElementById("arena-world-badge");
    if (badgeEl) badgeEl.innerText = `${currentTrack.name} · Etapa ${stage.stageNumber}/4`;
    const nextBtn = document.getElementById("btn-next-stage");
    if (nextBtn) {
      nextBtn.innerHTML =
        currentStageIndex < currentTrack.stages.length - 1
          ? `Siguiente Etapa <i class="fa-solid fa-chevron-right"></i>`
          : `Finalizar Clase <i class="fa-solid fa-flag-checkered"></i>`;
    }

    const scoreBox = document.getElementById("score-container");
    if (scoreBox) scoreBox.style.display = "none";

    if (stage.kind === "speech_practice") {
      renderSpeechStage({
        badge: stage.title,
        targetText: stage.targetText || currentTrack.phrase,
        syllables: stage.scaffoldSyllables || currentTrack.scaffoldSyllables,
        tips: stage.tips || "",
      });
    } else if (stage.gameType) {
      renderCognitiveGameInsideStage(stage.gameType, stage.title, stage.goal);
    }
  }

  function renderSpeechStage({ badge, targetText, syllables, tips }) {
    currentExerciseName = badge;
    currentExerciseText = targetText;
    currentActivityType = "speech_practice";
    document.getElementById("activity-kind-badge").innerHTML = `<i class="fa-solid fa-microphone-lines"></i> ${badge}`;
    document.getElementById("target-phrase-display").innerText = `"${targetText}"`;

    const sylEl = document.getElementById("syllable-helper-box");
    if (sylEl) {
      sylEl.innerText = `Silabeo guía: ${syllables}`;
      sylEl.style.display = showSyllables ? "inline-block" : "none";
    }

    const area = document.getElementById("interactive-activity-area");
    if (area) {
      area.innerHTML = `
        <p style="font-size:0.84rem; color:var(--text-muted); margin-bottom:0.6rem;">${tips || "Pronuncia con calma apoyándote en el silabeo o espejo labial si lo necesitas."}</p>
        <div style="display:flex; gap:0.5rem; flex-wrap:wrap;">
          <button class="mini-chip-btn" onclick="speakTargetPhraseOnly()"><i class="fa-solid fa-ear-listen"></i> Modelo Eva</button>
          <button class="mini-chip-btn" onclick="markMotorOrManualProgress('articulation', 78, 'Práctica completada con apoyo guiado')"><i class="fa-solid fa-forward-step"></i> Marcar Practicado y Avanzar</button>
        </div>`;
    }
    speak(`${badge}. Repite con calma: ${targetText}`);
  }

  window.speakTargetPhraseOnly = () => speak(currentExerciseText);
  window.speakTargetSlowly = () => {
    const syl = currentTrack?.stages?.[currentStageIndex]?.scaffoldSyllables || currentExerciseText;
    speak(syl, 0.78);
  };
  window.toggleSyllableScaffold = () => {
    showSyllables = !showSyllables;
    document.getElementById("btn-toggle-syllables")?.classList.toggle("active", showSyllables);
    const sylEl = document.getElementById("syllable-helper-box");
    if (sylEl) sylEl.style.display = showSyllables ? "inline-block" : "none";
  };

  window.toggleSyllableMetronome = () => {
    const btn = document.getElementById("btn-metronome");
    if (metronomeTimer) {
      clearInterval(metronomeTimer);
      metronomeTimer = null;
      btn?.classList.remove("active");
      return;
    }
    btn?.classList.add("active");
    metronomeTimer = setInterval(() => {
      playBeepTone(520, 0.06, 0.09);
      btn?.animate([{ opacity: 1 }, { opacity: 0.45 }, { opacity: 1 }], { duration: 240 });
    }, 700);
  };

  // ========================================================
  // SUITE DE 5 JUEGOS COGNITIVOS Y LOGOPÉDICOS INTERACTIVOS
  // ========================================================
  window.launchStandaloneGame = function (gameType) {
    standaloneGameState = { gameType };
    window.showScreen("exercise");
    renderStageStepper();
    const badgeEl = document.getElementById("arena-world-badge");
    if (badgeEl) badgeEl.innerText = `Juego Cognitivo · ${userProfile.mode === "rehab" ? "Rehabilitación" : "Infantil"}`;
    const nextBtn = document.getElementById("btn-next-stage");
    if (nextBtn) nextBtn.innerHTML = `Otro Reto <i class="fa-solid fa-rotate"></i>`;
    renderCognitiveGameInsideStage(gameType, "Entrenamiento Cognitivo-Lingüístico", "Responde tocando o hablando.");
  };

  function pickByMode(arr) {
    const list = (arr || []).filter((x) => x.mode === userProfile.mode);
    const pool = list.length > 0 ? list : arr || [];
    return pool[Math.floor(Math.random() * pool.length)];
  }

  function renderCognitiveGameInsideStage(gameType, titleText, goalText) {
    currentActivityType = gameType;
    const sylEl = document.getElementById("syllable-helper-box");
    if (sylEl) sylEl.style.display = "none";
    const area = document.getElementById("interactive-activity-area");
    if (!area) return;

    // 1. Pares mínimos auditivos
    if (gameType === "auditory_pairs") {
      const item = pickByMode(catalog.auditoryPairs);
      if (!item) return;
      const playTarget = Math.random() < 0.5 ? item.targetWord : item.distractorWord;
      currentExerciseName = `Oído Fino (${item.contrastLabel})`;
      currentExerciseText = playTarget;
      document.getElementById("activity-kind-badge").innerHTML = `<i class="fa-solid fa-ear-listen"></i> ${titleText}`;
      document.getElementById("target-phrase-display").innerText = `Escucha y elige cuál palabra dije (${item.contrastLabel})`;
      const opts = [
        { word: item.targetWord, icon: item.emojiA },
        { word: item.distractorWord, icon: item.emojiB },
      ].sort(() => Math.random() - 0.5);
      area.innerHTML = `
        <p style="font-size:0.82rem; color:var(--text-muted); margin-bottom:0.5rem;">Pista: ${item.promptHint}. Toca la palabra correcta o dila en voz alta.</p>
        <button class="mini-chip-btn" onclick="speak('${playTarget}', 0.85)"><i class="fa-solid fa-volume-high"></i> Escuchar palabra otra vez</button>
        <div class="game-options-grid">
          ${opts
            .map(
              (o) => `<button class="game-choice-btn" onclick="handleAuditoryChoice(this, '${o.word}', '${playTarget}')">
                <span style="font-size:1.8rem;">${o.icon}</span><span>${o.word.toUpperCase()}</span></button>`
            )
            .join("")}
        </div>`;
      speak(`Escucha con atención: ${playTarget}`, 0.85);
      return;
    }

    // 2. Espejo de Labios y Praxias
    if (gameType === "lip_praxia_mirror") {
      const item = pickByMode(catalog.lipPraxias);
      if (!item) return;
      currentExerciseName = item.title;
      currentExerciseText = item.soundCue;
      latestLipTelemetry.targetPose = item.targetPose;
      latestLipTelemetry.poseMatched = false;
      praxiaHoldMs = 0;

      document.getElementById("activity-kind-badge").innerHTML = `<i class="fa-solid fa-face-smile"></i> ${item.title}`;
      document.getElementById("target-phrase-display").innerText = item.instruction;
      area.innerHTML = `
        <div style="background:rgba(56,189,248,0.1); border:1px solid rgba(56,189,248,0.28); border-radius:12px; padding:0.7rem 0.9rem; margin-bottom:0.7rem;">
          <div style="display:flex; justify-content:space-between; font-size:0.8rem; margin-bottom:0.35rem;">
            <span>Progreso del gesto (${item.label})</span><strong id="praxia-hold-pct">0%</strong>
          </div>
          <div class="meter-track"><div class="meter-fill" id="praxia-hold-bar"></div></div>
        </div>
        <div style="display:flex; gap:0.5rem; flex-wrap:wrap;">
          ${!isCameraActive ? `<button class="mini-chip-btn active" onclick="toggleCamera()"><i class="fa-solid fa-video"></i> Activar Cámara para Espejo Labial</button>` : ""}
          <button class="mini-chip-btn" onclick="markMotorOrManualProgress('lipMobility', 82, 'Praxia completada con conciencia motora')"><i class="fa-solid fa-check"></i> Completar Gesto (${item.soundCue})</button>
        </div>`;
      speak(item.instruction);
      return;
    }

    // 3. Memoria Verbal Secuencial
    if (gameType === "verbal_memory") {
      const item = pickByMode(catalog.memorySequences);
      if (!item) return;
      currentExerciseName = `Memoria (${item.promptTitle})`;
      currentExerciseText = item.sequence.join(" ");
      const mixed = [...item.sequence, ...item.distractors].sort(() => Math.random() - 0.5);
      let pickedSeq = [];

      document.getElementById("activity-kind-badge").innerHTML = `<i class="fa-solid fa-layer-group"></i> ${item.promptTitle}`;
      document.getElementById("target-phrase-display").innerText = "Memoriza el orden de las palabras y recuérdalas:";
      area.innerHTML = `
        <div id="memory-flash-banner" style="font-size:1.15rem; font-weight:800; color:#7dd3fc; margin-bottom:0.6rem;">Observa: ${item.sequence.join(" → ")}</div>
        <button class="mini-chip-btn" onclick="replayMemoryCue()"><i class="fa-solid fa-volume-high"></i> Escuchar secuencia</button>
        <div class="game-options-grid" id="memory-options-grid">
          ${mixed
            .map(
              (w) => `<button class="game-choice-btn" data-memword="${w}" onclick="handleMemoryTap(this, '${w}')">${w.toUpperCase()}</button>`
            )
            .join("")}
        </div>`;

      window.__evaActiveMemTarget = item.sequence;
      window.__evaActiveMemPicked = pickedSeq;
      window.replayMemoryCue = () => speak(`Recuerda en orden: ${item.sequence.join(", ")}`, 0.85);
      setTimeout(() => {
        const b = document.getElementById("memory-flash-banner");
        if (b && currentActivityType === "verbal_memory") b.innerText = "¡Ahora tócalas o dilas en el mismo orden!";
      }, 4200);
      window.replayMemoryCue();
      return;
    }

    // 4. Comprensión Semántica y Órdenes de Pasos
    if (gameType === "semantic_comprehension") {
      const item = pickByMode(catalog.semanticItems);
      if (!item) return;
      currentExerciseName = "Comprensión y Semántica";
      currentExerciseText = item.expectedOrderIds.join(" ");
      window.__evaSemanticItem = item;
      window.__evaSemanticPicked = [];

      document.getElementById("activity-kind-badge").innerHTML = `<i class="fa-solid fa-shapes"></i> ${titleText}`;
      document.getElementById("target-phrase-display").innerText = item.question;
      area.innerHTML = `
        <p style="font-size:0.82rem; color:var(--text-muted);">${goalText}</p>
        <div class="game-options-grid">
          ${item.options
            .map(
              (o) => `<button class="game-choice-btn" onclick="handleSemanticTap(this, '${o.id}')">
                <span style="font-size:1.75rem;">${o.icon}</span><span>${o.label}</span></button>`
            )
            .join("")}
        </div>`;
      speak(item.question);
      return;
    }

    // 5. Evocación Léxica / Completar Frases
    if (gameType === "lexical_evocation") {
      const item = pickByMode(catalog.evocationItems);
      if (!item) return;
      currentExerciseName = "Evocación Léxica";
      currentExerciseText = item.acceptedAnswers[0];
      const opts = [...item.choices].sort(() => Math.random() - 0.5);

      document.getElementById("activity-kind-badge").innerHTML = `<i class="fa-solid fa-lightbulb"></i> ${titleText} (${item.categoryHint})`;
      document.getElementById("target-phrase-display").innerText = item.sentenceWithBlank;
      area.innerHTML = `
        <p style="font-size:0.82rem; color:var(--text-muted);">Di la palabra en voz alta o selecciónala abajo (silabeo: <strong>${item.pacedSyllables}</strong>).</p>
        <div class="game-options-grid">
          ${opts
            .map(
              (w) => `<button class="game-choice-btn" onclick="handleEvocationTap(this, '${w}', '${item.acceptedAnswers.join("|")}')">${w.toUpperCase()}</button>`
            )
            .join("")}
        </div>`;
      speak(item.sentenceWithBlank);
    }
  }

  window.handleAuditoryChoice = function (btnEl, picked, expected) {
    const ok = normalizeSpeech(picked) === normalizeSpeech(expected);
    btnEl.classList.add(ok ? "correct" : "wrong");
    const sc = ok ? 95 : 55;
    recordDomainMetric("comprehension", sc, `Oído Fino (${picked}/${expected})`);
    showScoreFeedback(sc, ok ? "¡Oído perfecto! 👂" : `La palabra era "${expected}". Seguimos entrenando.`, ok ? "Distinción auditiva acertada." : "Pulsa Escuchar otra vez o pasa a la siguiente.");
    speak(ok ? `¡Muy bien! Era ${expected}.` : `Casi, esa era ${picked} y yo dije ${expected}. Vamos al siguiente.`);
    if (ok) markCurrentStageCompleteOrAdvance();
  };

  window.handleMemoryTap = function (btnEl, word) {
    const targetSeq = window.__evaActiveMemTarget || [];
    const pickedSeq = window.__evaActiveMemPicked || [];
    pickedSeq.push(word);
    btnEl.classList.add("selected-seq");
    const idx = pickedSeq.length - 1;
    if (normalizeSpeech(word) !== normalizeSpeech(targetSeq[idx])) {
      btnEl.classList.add("wrong");
      recordDomainMetric("memory", 55, `Memoria (${pickedSeq.join(",")})`);
      showScoreFeedback(55, "Orden distinto, ¡buen esfuerzo!", `El orden era: ${targetSeq.join(" → ")}`);
      window.__evaActiveMemPicked = [];
      speak(`Casi, era ${targetSeq.join(", ")}. Intentemos de nuevo o avancemos.`);
      return;
    }
    if (pickedSeq.length === targetSeq.length) {
      recordDomainMetric("memory", 96, `Memoria ${targetSeq.length} ítems`);
      showScoreFeedback(96, "¡Memoria excelente! 🧠", `Recordaste ${targetSeq.length} elementos en orden.`);
      speak("¡Fantástico! Recordaste toda la secuencia en el orden exacto.");
      markCurrentStageCompleteOrAdvance();
    }
  };

  window.handleSemanticTap = function (btnEl, optionId) {
    const item = window.__evaSemanticItem;
    const picked = window.__evaSemanticPicked || [];
    if (!item) return;
    picked.push(optionId);
    const stepIdx = picked.length - 1;
    const expectedId = item.expectedOrderIds[stepIdx];
    if (optionId !== expectedId) {
      btnEl.classList.add("wrong");
      window.__evaSemanticPicked = [];
      recordDomainMetric("comprehension", 55, "Comprensión semántica");
      showScoreFeedback(55, "Observemos otra vez", item.explanation);
      speak("Prueba fijarte de nuevo en la pregunta.");
      return;
    }
    btnEl.classList.add("correct");
    if (picked.length === item.expectedOrderIds.length) {
      recordDomainMetric("comprehension", 95, "Comprensión completada");
      showScoreFeedback(95, "¡Comprensión lograda! ✅", item.explanation);
      speak(`¡Excelente! ${item.explanation}`);
      markCurrentStageCompleteOrAdvance();
    }
  };

  window.handleEvocationTap = function (btnEl, word, acceptedPipe) {
    const accepted = String(acceptedPipe || "").split("|").map(normalizeSpeech);
    const ok = accepted.includes(normalizeSpeech(word));
    btnEl.classList.add(ok ? "correct" : "wrong");
    const sc = ok ? 92 : 50;
    recordDomainMetric("comprehension", sc, `Evocación: ${word}`);
    showScoreFeedback(sc, ok ? `¡Exacto: ${word}!` : "Sigue buscando la pista", ok ? "Acceso léxico fluido." : "Lee despacio el contexto de la frase.");
    speak(ok ? `¡Muy bien! ${word}.` : `Esa no encaja del todo; inténtalo otra vez.`);
    if (ok) markCurrentStageCompleteOrAdvance();
  };

  window.markMotorOrManualProgress = function (domain, score, label) {
    recordDomainMetric(domain, score, label);
    showScoreFeedback(score, "¡Progreso registrado!", label);
    markCurrentStageCompleteOrAdvance();
  };

  function markCurrentStageCompleteOrAdvance() {
    progressState.totalStars += 1;
    saveState();
    updatePlayerDisplay();
    if (currentTrack && !standaloneGameState) {
      completedStageSet.add(currentStageIndex);
      renderStageStepper();
    }
  }

  function recordDomainMetric(domain, score, detailText) {
    if (!progressState.domainScores[domain]) progressState.domainScores[domain] = [];
    progressState.domainScores[domain].push(score);
    if (progressState.domainScores[domain].length > 25) progressState.domainScores[domain].shift();
    progressState.history.unshift({
      date: new Date().toISOString(),
      mode: userProfile.mode,
      domain,
      exercise: currentExerciseName || detailText,
      score,
    });
    if (progressState.history.length > 40) progressState.history.pop();
    sessionScoresHistory.push({
      kind: currentActivityType,
      exerciseName: currentExerciseName,
      targetText: currentExerciseText,
      userText: detailText,
      score,
    });
    saveState();
  }

  // ========================================================
  // INPUT DE USUARIO + EVALUACIÓN SIN BLOQUEOS + WHISPER RAM
  // ========================================================
  window.sendManualMessage = function () {
    const input = document.getElementById("manual-text-input");
    const text = input ? input.value.trim() : "";
    if (!text) return;
    input.value = "";
    processUserInput(text, "text");
  };

  async function processUserInput(userText, source = "voice") {
    const liveEl = document.getElementById("live-transcript-text");
    if (userText !== "INICIAR_LLAMADA" && userText !== "TERMINAR_CLASE") {
      logMessage("user", userText);
      if (liveEl) liveEl.innerText = `🗣️ Escuchado (${source}): "${userText}"`;
    }

    setCallStatus("Eva analizando y preparando guía...", "#38bdf8");
    safeStopRecognition();

    const shouldEvaluateSpeech =
      userText !== "INICIAR_LLAMADA" &&
      userText !== "TERMINAR_CLASE" &&
      currentExerciseText.length > 0 &&
      (currentActivityType === "speech_practice" || currentActivityType === "lexical_evocation" || currentActivityType === "auditory_pairs");

    try {
      const res = await fetch("/api/eva-chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: userText,
          mode: userProfile.mode,
          exerciseContext: `${currentExerciseName}: ${currentExerciseText}`,
          history: chatHistory,
          cameraActive: isCameraActive,
          lipMetrics: latestLipTelemetry,
          userProfile,
          sessionScoresHistory,
          currentMission: {
            worldName: currentTrack?.name || "",
            missionName: currentExerciseName,
            starsCount: progressState.totalStars,
          },
          lessonStage: currentStageIndex + 1,
          activeActivityType: currentActivityType,
          consecutiveSttFailures,
          diagnosticSummary: progressState.diagnosticSummary,
          evaluateTargetText: shouldEvaluateSpeech ? currentExerciseText : "",
        }),
      });
      const data = await res.json();
      if (data.updatedProfile) {
        userProfile = { ...userProfile, ...data.updatedProfile };
        saveState();
        updatePlayerDisplay();
      }
      if (data.evaluation) {
        const ev = data.evaluation;
        consecutiveSttFailures = ev.understood ? 0 : consecutiveSttFailures + 1;
        const targetDomain =
          currentActivityType === "verbal_memory"
            ? "memory"
            : currentActivityType === "lip_praxia_mirror"
              ? "lipMobility"
              : currentActivityType === "speech_practice"
                ? "articulation"
                : "comprehension";
        recordDomainMetric(targetDomain, ev.score, userText);
        showScoreFeedback(ev.score, ev.feedbackTitle, ev.feedbackTip);
        if (ev.score >= 60) markCurrentStageCompleteOrAdvance();
      }
      if (data.reply) {
        chatHistory.push({ role: "user", content: userText });
        chatHistory.push({ role: "assistant", content: data.reply });
        logMessage("eva", data.reply);
        if (userText === "TERMINAR_CLASE") {
          const sumEl = document.getElementById("reward-ai-summary");
          if (sumEl) sumEl.innerText = data.reply;
        }
        await speak(data.reply);
      }
    } catch (err) {
      console.warn("Evaluación local offline activada:", err);
      const offlineResult = localOfflineEvaluate(userText, currentExerciseText, userProfile.mode, latestLipTelemetry);
      if (userText === "TERMINAR_CLASE") {
        const localSum = `Sesión completada en bóveda local. Has acumulado ${progressState.totalStars || 0} estrellas en este dispositivo sin subir archivos a servidores externos.`;
        const sumEl = document.getElementById("reward-ai-summary");
        if (sumEl) sumEl.innerText = localSum;
        logMessage("eva", localSum);
        await speak(localSum);
        return;
      }
      if (shouldEvaluateSpeech) {
        const targetDomain =
          currentActivityType === "verbal_memory"
            ? "memory"
            : currentActivityType === "lip_praxia_mirror"
              ? "lipMobility"
              : currentActivityType === "speech_practice"
                ? "articulation"
                : "comprehension";
        recordDomainMetric(targetDomain, offlineResult.score, userText);
        showScoreFeedback(offlineResult.score, offlineResult.feedbackTitle, offlineResult.feedbackTip);
        if (offlineResult.score >= 60) markCurrentStageCompleteOrAdvance();
      }
      const reply = offlineResult.reply;
      logMessage("eva", reply);
      setCallStatus("Modo offline · Progreso guardado en tu dispositivo", "#10b981");
      await speak(reply);
    }
  }

  function localOfflineEvaluate(attemptRaw, expectedRaw, mode, lipMetrics) {
    const a = normalizeSpeech(attemptRaw);
    const e = normalizeSpeech(expectedRaw);
    if (!a || !e) {
      const mouthOk = Boolean(lipMetrics?.mouthDetected && (lipMetrics?.marPeak || 0) >= 0.14);
      const score = mouthOk ? 72 : 58;
      return {
        score,
        feedbackTitle: mouthOk ? "¡Buen movimiento labial captado!" : "¡Excelente intención!",
        feedbackTip: "Evaluación local en tu dispositivo. Puedes avanzar cuando quieras.",
        reply: mode === "rehab" ? "Muy bien trabajado. El progreso se ha guardado localmente en tu equipo." : "¡Genial esfuerzo! Tu progreso ya está guardado en tu dispositivo.",
      };
    }
    const eWords = e.split(" ").filter(Boolean);
    const aWords = a.split(" ").filter(Boolean);
    let hits = 0;
    for (const ew of eWords) {
      if (aWords.some((aw) => aw === ew || (aw.length >= 2 && ew.includes(aw)) || (ew.length >= 2 && aw.includes(ew)))) {
        hits++;
      }
    }
    const ratio = eWords.length > 0 ? hits / eWords.length : 0.75;
    const score = Math.max(55, Math.min(98, Math.round(52 + ratio * 46)));
    return {
      score,
      feedbackTitle: score >= 80 ? "¡Muy bien articulado! 🌟" : "¡Buen intento, seguimos avanzando!",
      feedbackTip: score >= 80 ? "Precisión y claridad validadas en modo local." : "Repite despacio usando las sílabas guía o pulsa Siguiente Etapa.",
      reply:
        score >= 80
          ? mode === "rehab"
            ? `Correcto (${score}%). Guardado en tu bóveda local. Pasamos al siguiente paso.`
            : `¡Súper bien (${score}%)! Guardamos tu estrella en el equipo.`
          : mode === "rehab"
            ? "Buen acercamiento. Tómate aire y repite si deseas, o avanza a la siguiente etapa."
            : "¡Casi perfecto! Probamos otra vez con calma o pasamos al siguiente reto.",
    };
  }

  window.finishFullClassSession = async function () {
    const titleEl = document.getElementById("reward-title");
    const subEl = document.getElementById("reward-congrats-text");
    if (titleEl) titleEl.innerText = userProfile.mode === "rehab" ? "Sesión Terapéutica Completada" : "¡Clase Mágica Completada! 🎉";
    if (subEl) subEl.innerText = "Evaluación funcional generada con tu esfuerzo real de esta sesión.";
    window.showScreen("reward");
    playChimeVictory();
    await processUserInput("TERMINAR_CLASE", "system");
  };

  function showScoreFeedback(score, title, tip) {
    const container = document.getElementById("score-container");
    const valEl = document.getElementById("score-val");
    const commentEl = document.getElementById("score-comment");
    const tipEl = document.getElementById("score-tip");
    if (container) container.style.display = "flex";
    if (valEl) valEl.innerText = `${score}%`;
    if (commentEl) commentEl.innerText = title || "¡Buen avance!";
    if (tipEl) tipEl.innerText = tip || "";
  }

  // ========================================================
  // RECONOCIMIENTO DE VOZ HÍBRIDO (WEBSPEECH + WHISPER RAM)
  // ========================================================
  async function getOrOpenMicStream() {
    if (micStream && micStream.active) return micStream;
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    return micStream;
  }

  function releaseMicStream() {
    if (micStream) {
      micStream.getTracks().forEach((t) => t.stop());
      micStream = null;
    }
  }

  function safeStartRecognition() {
    if (!recognition || isSpeakingTTS || isRecognitionRunning || isWhisperRecording) return;
    try {
      recognition.start();
      isRecognitionRunning = true;
    } catch {}
  }

  function safeStopRecognition() {
    if (!recognition || !isRecognitionRunning) return;
    try {
      recognition.stop();
      isRecognitionRunning = false;
    } catch {}
  }

  async function startWhisperClipCapture(maxMs = 4500) {
    if (isWhisperRecording) return;
    try {
      const stream = await getOrOpenMicStream();
      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/mp4")
          ? "audio/mp4"
          : "audio/webm";
      recordedChunks = [];
      mediaRecorder = new MediaRecorder(stream, { mimeType });
      isWhisperRecording = true;
      safeStopRecognition();
      document.getElementById("stt-engine-badge").innerText = "Whisper RAM Activo";
      document.getElementById("live-transcript-text").innerText = "🎙️ Grabando audio claro en memoria...";

      mediaRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recordedChunks.push(ev.data);
      };
      mediaRecorder.onstop = async () => {
        isWhisperRecording = false;
        const blob = new Blob(recordedChunks, { type: mimeType });
        recordedChunks = [];
        await sendAudioBlobToWhisperRAM(blob, mimeType);
      };
      mediaRecorder.start(250);
      setTimeout(() => {
        if (mediaRecorder && mediaRecorder.state === "recording") {
          mediaRecorder.stop();
        }
      }, maxMs);
    } catch (err) {
      isWhisperRecording = false;
      console.warn("No se pudo abrir micrófono para Whisper RAM:", err);
      handleSttSilenceRecovery("Permiso de micrófono no disponible; usa tarjetas táctiles o texto.");
    }
  }

  window.activateWhisperFallbackNow = function () {
    if (mediaRecorder && mediaRecorder.state === "recording") {
      mediaRecorder.stop();
      return;
    }
    startWhisperClipCapture(4500);
  };

  async function sendAudioBlobToWhisperRAM(blob, mimeType) {
    if (!blob || blob.size < 400) {
      handleSttSilenceRecovery("Audio demasiado corto.");
      return;
    }
    document.getElementById("live-transcript-text").innerText = "⏳ Analizando voz en RAM...";
    const base64 = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(String(reader.result || "").split(",")[1] || "");
      reader.readAsDataURL(blob);
    });
    try {
      const res = await fetch("/api/eva-audio", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          audioBase64: base64,
          mimeType,
          promptHint: currentExerciseText,
          targetText: currentExerciseText,
          mode: userProfile.mode,
          lipMetrics: latestLipTelemetry,
          toleranceHigh: userProfile.mode === "rehab" || parseInt(userProfile.age || "0", 10) <= 7,
        }),
      });
      const data = await res.json();
      if (data.ok && data.text) {
        consecutiveSttFailures = 0;
        await processUserInput(data.text, "Whisper IA");
      } else {
        handleSttSilenceRecovery("No se distinguió palabra clara; prueba tocando la tarjeta o hablando despacio.");
      }
    } catch (err) {
      handleSttSilenceRecovery("Error temporal de conexión de audio.");
    }
  }

  function handleSttSilenceRecovery(reasonText) {
    consecutiveSttFailures++;
    const liveEl = document.getElementById("live-transcript-text");
    if (liveEl) liveEl.innerText = `💡 ${reasonText}`;
    if (consecutiveSttFailures >= 2) {
      showScoreFeedback(
        65,
        "Continuamos sin bloqueos 👍",
        "Cuando el audio cuesta o hay ruido, usa las tarjetas en pantalla, el silabeo o 'Marcar Practicado' para avanzar tu clase."
      );
      logMessage(
        "eva",
        "Tranquilo, si ahora el micrófono no te capta bien puedes tocar las tarjetas, usar el espejo labial o pulsar Siguiente Etapa para no frenar tu avance."
      );
    }
  }

  window.startPushToTalk = function (e) {
    if (e) e.preventDefault();
    document.getElementById("btn-ptt")?.classList.add("active");
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    isSpeakingTTS = false;
    setCallStatus("Escuchando tu voz... (Suelta al terminar)", "#10b981");
    if (!speechSupported) {
      startWhisperClipCapture(5500);
    } else {
      safeStartRecognition();
    }
  };

  window.stopPushToTalk = function (e) {
    if (e) e.preventDefault();
    document.getElementById("btn-ptt")?.classList.remove("active");
    if (mediaRecorder && mediaRecorder.state === "recording") {
      mediaRecorder.stop();
      return;
    }
    if (isRecognitionRunning) {
      setTimeout(() => safeStopRecognition(), 650);
    }
  };

  window.toggleCall = async function () {
    const btn = document.getElementById("btn-call");
    if (!isCalling) {
      isCalling = true;
      if (btn) {
        btn.className = "btn-control btn-call-end";
        btn.innerHTML = '<i class="fa-solid fa-phone-slash"></i>';
      }
      await startAudioVisualizer();
      if (window.speechSynthesis) window.speechSynthesis.cancel();
      setCallStatus("Sesión de voz activa", "#10b981");
      if (!speechSupported) {
        logMessage("eva", "Tu navegador usará grabación Whisper RAM con el botón Mantén para Hablar o Grabar Voz IA.");
      }
      processUserInput("INICIAR_LLAMADA", "system");
    } else {
      isCalling = false;
      if (btn) {
        btn.className = "btn-control btn-call-start";
        btn.innerHTML = '<i class="fa-solid fa-phone"></i>';
      }
      setCallStatus("Sesión de voz en pausa", "#64748b");
      safeStopRecognition();
      if (window.speechSynthesis) window.speechSynthesis.cancel();
      stopAudioVisualizer();
      releaseMicStream();
    }
  };

  async function startAudioVisualizer() {
    try {
      const stream = await getOrOpenMicStream();
      if (!audioContext) audioContext = new (window.AudioContext || window.webkitAudioContext)();
      if (audioContext.state === "suspended") await audioContext.resume();
      const source = audioContext.createMediaStreamSource(stream);
      analyser = audioContext.createAnalyser();
      analyser.fftSize = 64;
      source.connect(analyser);
      drawWave();
    } catch (err) {
      console.warn("Visualizador audio no disponible:", err);
    }
  }

  function drawWave() {
    const canvas = document.getElementById("wave-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const dataArray = new Uint8Array(analyser ? analyser.frequencyBinCount : 32);
    function render() {
      visualizerAnimId = requestAnimationFrame(render);
      if (analyser) analyser.getByteFrequencyData(dataArray);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const avg = dataArray.reduce((a, b) => a + b, 0) / dataArray.length;
      ctx.beginPath();
      ctx.arc(56, 56, 38 + avg * 0.14, 0, Math.PI * 2);
      ctx.strokeStyle = isSpeakingTTS ? "rgba(168,85,247,0.75)" : "rgba(16,185,129,0.55)";
      ctx.lineWidth = 3;
      ctx.stroke();
    }
    render();
  }

  function stopAudioVisualizer() {
    if (visualizerAnimId) cancelAnimationFrame(visualizerAnimId);
    visualizerAnimId = null;
  }

  // ========================================================
  // LECTOR DE LABIOS MEDIAPIPE FACEMESH + ESPEJO VISUAL REAL
  // ========================================================
  window.toggleCamera = async function () {
    const btn = document.getElementById("btn-camera");
    const badgeBtn = document.getElementById("btn-camera-badge");
    if (!isCameraActive) {
      try {
        await startCameraAndFaceMesh();
        isCameraActive = true;
        latestLipTelemetry.cameraActive = true;
        if (btn) {
          btn.className = "btn-control btn-camera-on";
          btn.innerHTML = '<i class="fa-solid fa-video"></i>';
        }
        if (badgeBtn) badgeBtn.innerText = "Apagar Cámara";
      } catch (err) {
        console.error("Error lector labial:", err);
        document.getElementById("vision-tip").innerText =
          "⚠️ No se pudo iniciar cámara o FaceMesh (" + (err.message || "verifica permisos HTTPS/cámara") + "). Seguimos por voz y tarjetas.";
      }
    } else {
      stopCameraAndFaceMesh();
      isCameraActive = false;
      latestLipTelemetry.cameraActive = false;
      latestLipTelemetry.mouthDetected = false;
      if (btn) {
        btn.className = "btn-control btn-camera-off";
        btn.innerHTML = '<i class="fa-solid fa-video-slash"></i>';
      }
      if (badgeBtn) badgeBtn.innerText = "Encender Cámara";
      document.getElementById("vision-tip").innerText = "Cámara desactivada. Puedes volver a activarla cuando quieras.";
    }
  };

  async function startCameraAndFaceMesh() {
    if (typeof FaceMesh === "undefined") {
      throw new Error("Librería FaceMesh no cargada");
    }
    const videoEl = document.getElementById("webcam-video");
    camStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 320 }, height: { ideal: 240 } },
      audio: false,
    });
    videoEl.srcObject = camStream;
    await videoEl.play();

    faceMeshInstance = new FaceMesh({
      locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh@0.4.1633559619/${file}`,
    });
    faceMeshInstance.setOptions({
      maxNumFaces: 1,
      refineLandmarks: true,
      minDetectionConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
    faceMeshInstance.onResults(onFaceMeshResults);
    if (typeof faceMeshInstance.initialize === "function") {
      await faceMeshInstance.initialize();
    }

    async function pumpFrame(ts) {
      if (!isCameraActive && !camStream) return;
      if (faceMeshInstance && videoEl.readyState >= 2 && ts - lastFaceTick >= 55) {
        lastFaceTick = ts;
        try {
          await faceMeshInstance.send({ image: videoEl });
        } catch {}
      }
      camFrameLoopId = requestAnimationFrame(pumpFrame);
    }
    camFrameLoopId = requestAnimationFrame(pumpFrame);
  }

  function onFaceMeshResults(results) {
    const mirror = document.getElementById("lip-mirror-canvas");
    const videoEl = document.getElementById("webcam-video");
    const ctx = mirror ? mirror.getContext("2d") : null;
    if (ctx && videoEl && videoEl.readyState >= 2) {
      ctx.save();
      ctx.scale(-1, 1);
      ctx.drawImage(videoEl, -mirror.width, 0, mirror.width, mirror.height);
      ctx.restore();
    }

    if (!results.multiFaceLandmarks || results.multiFaceLandmarks.length === 0) {
      latestLipTelemetry.mouthDetected = false;
      document.getElementById("vision-tip").innerText = "Centra tu rostro frente a la cámara con buena iluminación.";
      return;
    }

    const lm = results.multiFaceLandmarks[0];
    latestLipTelemetry.mouthDetected = true;

    const u = lm[13], l = lm[14], lc = lm[61], rc = lm[291], lCheek = lm[234], rCheek = lm[454], nose = lm[1];
    const vDist = Math.hypot(u.x - l.x, u.y - l.y);
    const hDist = Math.hypot(lc.x - rc.x, lc.y - rc.y);
    const faceW = Math.max(0.01, Math.hypot(lCheek.x - rCheek.x, lCheek.y - rCheek.y));
    const mar = hDist > 0.005 ? vDist / hDist : 0;
    const spreadRatio = hDist / faceW;

    // Simetría comisuras izquierda vs derecha respecto a eje nasal y apertura bilateral
    const leftVert = Math.hypot(lm[82].x - lm[87].x, lm[82].y - lm[87].y);
    const rightVert = Math.hypot(lm[312].x - lm[317].x, lm[312].y - lm[317].y);
    const gapDiff = Math.abs(leftVert - rightVert) / Math.max(vDist, 0.015);
    const cornerYDiff = Math.abs((lc.y - nose.y) - (rc.y - nose.y)) * 8;
    const rawSym = Math.max(40, Math.min(100, Math.round(100 - gapDiff * 45 - cornerYDiff * 50)));
    smoothSymmetry = Math.round(smoothSymmetry * 0.72 + rawSym * 0.28);

    latestLipTelemetry.marAvg = Number(((latestLipTelemetry.marAvg * 0.7) + (mar * 0.3)).toFixed(3));
    latestLipTelemetry.marPeak = Number(Math.max(latestLipTelemetry.marPeak, mar).toFixed(3));
    latestLipTelemetry.spreadRatio = Number(spreadRatio.toFixed(3));
    latestLipTelemetry.symmetryScore = smoothSymmetry;
    latestLipTelemetry.closureDetected = mar < 0.09;

    // Dibujar contorno labial brillante espejado en canvas
    if (ctx && mirror) {
      const lipLoop = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185, 61];
      ctx.beginPath();
      lipLoop.forEach((idx, i) => {
        const px = (1 - lm[idx].x) * mirror.width;
        const py = lm[idx].y * mirror.height;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 2.4;
      ctx.stroke();
    }

    // Actualizar medidores visuales
    document.getElementById("mar-val-label").innerText = mar.toFixed(2);
    document.getElementById("mar-meter-fill").style.width = `${Math.min(100, Math.round((mar / 0.55) * 100))}%`;
    document.getElementById("spread-val-label").innerText = spreadRatio.toFixed(2);
    document.getElementById("spread-meter-fill").style.width = `${Math.min(100, Math.round(((spreadRatio - 0.25) / 0.3) * 100))}%`;
    document.getElementById("sym-val-label").innerText = `${smoothSymmetry}%`;
    document.getElementById("sym-meter-fill").style.width = `${smoothSymmetry}%`;

    // Evaluar pose objetivo en tiempo real si estamos en Praxias Labiales
    let poseOk = false;
    const tPose = latestLipTelemetry.targetPose;
    if (tPose === "open_a") poseOk = mar >= 0.26;
    else if (tPose === "round_ou") poseOk = mar >= 0.11 && mar <= 0.34 && spreadRatio <= 0.44;
    else if (tPose === "smile_ie") poseOk = spreadRatio >= 0.41 && mar < 0.26;
    else if (tPose === "closed_mpb") poseOk = mar <= 0.095;
    else if (tPose === "dynamic_seq") poseOk = mar >= 0.15 || spreadRatio >= 0.42;

    latestLipTelemetry.poseMatched = poseOk;

    if (currentActivityType === "lip_praxia_mirror") {
      const now = performance.now();
      const dt = lastPraxiaTs ? Math.min(200, now - lastPraxiaTs) : 60;
      lastPraxiaTs = now;
      if (poseOk) praxiaHoldMs = Math.min(2000, praxiaHoldMs + dt);
      const pct = Math.round((praxiaHoldMs / 2000) * 100);
      const bar = document.getElementById("praxia-hold-bar");
      const pctEl = document.getElementById("praxia-hold-pct");
      if (bar) bar.style.width = `${pct}%`;
      if (pctEl) pctEl.innerText = `${pct}%`;
      if (pct >= 100 && !window.__praxiaAutoAwarded) {
        window.__praxiaAutoAwarded = true;
        recordDomainMetric("lipMobility", Math.max(82, smoothSymmetry), `Pose labial ${tPose} lograda`);
        showScoreFeedback(Math.max(85, smoothSymmetry), "¡Gesto labial logrado! 🎯", `Simetría medida: ${smoothSymmetry}%`);
        markCurrentStageCompleteOrAdvance();
        setTimeout(() => { window.__praxiaAutoAwarded = false; }, 2500);
      }
    }

    const tipEl = document.getElementById("vision-tip");
    if (tipEl) {
      if (mar > 0.28) tipEl.innerText = "Apertura amplia (/A/). Buena bajada mandibular.";
      else if (mar < 0.09) tipEl.innerText = "Cierre bilabial detectado (/M/, /P/, /B/).";
      else if (spreadRatio <= 0.40) tipEl.innerText = "Redondeo labial detectado (/O/, /U/).";
      else tipEl.innerText = "Labios activos y centrados.";
    }
  }

  function stopCameraAndFaceMesh() {
    if (camFrameLoopId) cancelAnimationFrame(camFrameLoopId);
    camFrameLoopId = null;
    if (camStream) {
      camStream.getTracks().forEach((t) => t.stop());
      camStream = null;
    }
    if (faceMeshInstance) {
      try { faceMeshInstance.close(); } catch {}
      faceMeshInstance = null;
    }
  }

  // ========================================================
  // EVALUACIÓN INICIAL GUIADA (4 DOMINIOS) & PANEL DE EVOLUCIÓN
  // ========================================================
  window.startDiagnosticFlow = function () {
    window.showScreen("diagnostic");
    const state = { step: 1, scores: { articulation: 70, lipMobility: 75, comprehension: 75, memory: 75 } };
    renderDiagnosticStep(state);
  };

  function renderDiagnosticStep(state) {
    const titleEl = document.getElementById("diag-title");
    const bodyEl = document.getElementById("diagnostic-body");
    if (!bodyEl) return;
    if (titleEl) titleEl.innerText = `Evaluación Funcional Inicial (Paso ${state.step} de 4)`;

    if (state.step === 1) {
      const samplePhrase = userProfile.mode === "rehab" ? "Quiero agua fresca" : "La mariposa vuela";
      currentExerciseText = samplePhrase;
      bodyEl.innerHTML = `
        <h3 style="margin-bottom:0.4rem;">1. Claridad de Habla Base</h3>
        <p style="font-size:0.88rem; color:var(--text-muted); margin-bottom:1rem;">Di en voz alta: <strong>"${samplePhrase}"</strong> (o indica si ahora prefieres ejercicios táctiles/visuales).</p>
        <div style="display:flex; gap:0.6rem; flex-wrap:wrap;">
          <button class="btn-primary-eva" onclick="runDiagVoiceSample()"><i class="fa-solid fa-microphone"></i> Grabar Prueba (3s)</button>
          <button class="btn-secondary-eva" onclick="finishDiagStep(1, 50)">Me cuesta hablar hoy (adaptar suave)</button>
          <button class="btn-secondary-eva" onclick="finishDiagStep(1, 82)">Lo digo con facilidad</button>
        </div>
        <div id="diag-voice-res" style="margin-top:0.8rem; font-size:0.85rem; color:#7dd3fc;"></div>`;
      window.runDiagVoiceSample = async () => {
        const out = document.getElementById("diag-voice-res");
        out.innerText = "🎙️ Escuchando 3 segundos...";
        try {
          const st = await getOrOpenMicStream();
          const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "audio/webm";
          const mr = new MediaRecorder(st, { mimeType: mime });
          const ch = [];
          mr.ondataavailable = (e) => e.data.size > 0 && ch.push(e.data);
          mr.onstop = async () => {
            const b = new Blob(ch, { type: mime });
            const b64 = await new Promise((r) => { const rd = new FileReader(); rd.onloadend = () => r(String(rd.result || "").split(",")[1] || ""); rd.readAsDataURL(b); });
            const resp = await fetch("/api/eva-audio", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ audioBase64: b64, mimeType: mime, targetText: samplePhrase, mode: userProfile.mode, toleranceHigh: true }),
            });
            const d = await resp.json();
            const sc = d.evaluation?.score || (d.ok ? 78 : 52);
            out.innerText = d.ok ? `Captado: "${d.text}" · Indicador: ${sc}%` : "No se captó claro — adaptaremos ejercicios suaves sin bloquearte.";
            setTimeout(() => window.finishDiagStep(1, sc), 900);
          };
          mr.start();
          setTimeout(() => mr.state === "recording" && mr.stop(), 3200);
        } catch {
          out.innerText = "Micrófono no disponible ahora; selecciona una opción abajo para continuar.";
        }
      };
    } else if (state.step === 2) {
      bodyEl.innerHTML = `
        <h3 style="margin-bottom:0.4rem;">2. Movilidad y Control Labial</h3>
        <p style="font-size:0.88rem; color:var(--text-muted); margin-bottom:1rem;">Prueba abrir grande la boca (/A/) y cerrar suavemente los labios (/M/). ¿Cómo sientes la movilidad hoy?</p>
        <div style="display:flex; gap:0.6rem; flex-wrap:wrap;">
          <button class="btn-primary-eva" onclick="finishDiagStep(2, 85)">Movimiento fluido y cómodo</button>
          <button class="btn-secondary-eva" onclick="finishDiagStep(2, 65)">Ligera tensión o asimetría</button>
          <button class="btn-secondary-eva" onclick="finishDiagStep(2, 48)">Dificultad motora alta (enfatizar praxias)</button>
        </div>`;
    } else if (state.step === 3) {
      const q = userProfile.mode === "rehab" ? "¿Qué necesitas para abrir una puerta cerrada?" : "¿Cuál de estas frutas es amarilla?";
      const opts = userProfile.mode === "rehab"
        ? [{ t: "🔑 Llaves", ok: true }, { t: "🥄 Cuchara", ok: false }, { t: "👞 Zapato", ok: false }]
        : [{ t: "🍌 Plátano", ok: true }, { t: "🥦 Brócoli", ok: false }, { t: "🍓 Fresa", ok: false }];
      bodyEl.innerHTML = `
        <h3 style="margin-bottom:0.4rem;">3. Comprensión Semántica</h3>
        <p style="font-size:0.95rem; margin-bottom:1rem;">${q}</p>
        <div class="game-options-grid">
          ${opts.map((o) => `<button class="game-choice-btn" onclick="finishDiagStep(3, ${o.ok ? 95 : 55})">${o.t}</button>`).join("")}
        </div>`;
    } else if (state.step === 4) {
      bodyEl.innerHTML = `
        <h3 style="margin-bottom:0.4rem;">4. Memoria Verbal Secuencial</h3>
        <p style="font-size:0.92rem; color:var(--text-muted); margin-bottom:0.8rem;">Recuerda el orden: <strong>SOL → CASA → AGUA</strong>. Selecciona la secuencia idéntica:</p>
        <div class="game-options-grid">
          <button class="game-choice-btn" onclick="finishDiagStep(4, 95)">☀️ SOL → 🏠 CASA → 💧 AGUA</button>
          <button class="game-choice-btn" onclick="finishDiagStep(4, 55)">🏠 CASA → ☀️ SOL → 💧 AGUA</button>
          <button class="game-choice-btn" onclick="finishDiagStep(4, 55)">💧 AGUA → 🏠 CASA → ☀️ SOL</button>
        </div>`;
    }

    window.finishDiagStep = (stepNum, val) => {
      if (stepNum === 1) state.scores.articulation = val;
      if (stepNum === 2) state.scores.lipMobility = val;
      if (stepNum === 3) state.scores.comprehension = val;
      if (stepNum === 4) {
        state.scores.memory = val;
        progressState.diagnosticSummary = { ...state.scores, updatedAt: new Date().toISOString() };
        ["articulation", "lipMobility", "comprehension", "memory"].forEach((k) => {
          progressState.domainScores[k].push(state.scores[k]);
        });
        saveState();
        window.openProgressPanel();
        speak("Evaluación inicial lista. Ya tienes tus indicadores orientativos y el módulo recomendado.");
        return;
      }
      state.step += 1;
      renderDiagnosticStep(state);
    };
  }

  window.openProgressPanel = function () {
    window.showScreen("progress");
    const cap = document.getElementById("progress-profile-caption");
    if (cap) {
      cap.innerText = `${userProfile.name || "Usuario"} · Modo: ${userProfile.mode === "rehab" ? "Rehabilitación / Adultos" : "Infantil (4-12 años)"} · Almacenamiento local (0 Scopes Google)`;
    }

    const avgOf = (arr, fallback) =>
      arr && arr.length > 0 ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : fallback;

    const d = progressState.diagnosticSummary || {};
    const stats = [
      { key: "Articulación / Habla", val: avgOf(progressState.domainScores.articulation, d.articulation ?? "--") },
      { key: "Movilidad Labial", val: avgOf(progressState.domainScores.lipMobility, d.lipMobility ?? "--") },
      { key: "Comprensión Semántica", val: avgOf(progressState.domainScores.comprehension, d.comprehension ?? "--") },
      { key: "Memoria Verbal", val: avgOf(progressState.domainScores.memory, d.memory ?? "--") },
    ];

    const grid = document.getElementById("progress-domains-grid");
    if (grid) {
      grid.innerHTML = stats
        .map(
          (s) => `<div class="domain-stat-card">
          <div style="font-size:0.78rem; color:var(--text-muted);">${s.key}</div>
          <div class="domain-val">${s.val}${typeof s.val === "number" ? "%" : ""}</div>
        </div>`
        )
        .join("");
    }

    const recBox = document.getElementById("progress-recommendation-box");
    if (recBox) {
      const lowest = [...stats].filter((s) => typeof s.val === "number").sort((a, b) => a.val - b.val)[0];
      recBox.innerHTML = lowest
        ? `<strong>Orientación adaptativa:</strong> Tu área con mayor margen de refuerzo actual es <strong>${lowest.key} (${lowest.val}%)</strong>. Recomendamos iniciar en el Módulo 1 y combinar juegos cognitivos. <em>(Indicadores de apoyo educativo/terapéutico, no sustituyen valoración médica colegiada.)</em>`
        : `Completa la <strong>Evaluación Inicial</strong> o un ejercicio para ver tu comparativa de progreso.`;
    }

    const listEl = document.getElementById("progress-history-list");
    if (listEl) {
      const hist = progressState.history || [];
      listEl.innerHTML =
        hist.length > 0
          ? hist
              .slice(0, 15)
              .map(
                (h) => `<div class="history-row">
              <span><strong>${h.exercise}</strong> <small style="color:var(--text-muted);">(${h.domain})</small></span>
              <strong style="color:var(--accent);">${h.score}%</strong>
            </div>`
              )
              .join("")
          : `<div style="font-size:0.84rem; color:var(--text-muted); padding:0.5rem;">Aún no hay sesiones registradas en este dispositivo.</div>`;
    }

    renderLocalClipsGallery();
    updateStorageEstimateUI();
  };

  window.exportProgressReportJson = function () {
    const payload = {
      exportedAt: new Date().toISOString(),
      disclaimer: "Informe orientativo de estimulación del habla y cognición generado localmente por Eva (Silvania.ai). No sustituye diagnóstico clínico.",
      storageMode: "100% local (IndexedDB + copia JSON, 0 Scopes Google)",
      profile: userProfile,
      progress: progressState,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `eva_informe_${(userProfile.name || "paciente").toLowerCase().replace(/[^a-z0-9]/g, "_")}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // ========================================================
  // MINIJUEGO DE BURBUJAS (MODO RECOMPENSA / REFLEJOS)
  // ========================================================
  let mgInterval = null, mgAnimId = null, mgTimeLeft = 15, mgScore = 0, bubbles = [];
  window.startRewardMiniGame = function () {
    window.showScreen("minigame");
    const canvas = document.getElementById("bubble-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    mgTimeLeft = 15;
    mgScore = 0;
    bubbles = [];
    document.getElementById("mg-timer").innerText = "15";
    document.getElementById("mg-score").innerText = "0";
    const colors = ["rgba(168,85,247,0.7)", "rgba(56,189,248,0.7)", "rgba(16,185,129,0.7)", "rgba(251,191,36,0.8)"];
    const spawn = () =>
      bubbles.push({
        x: Math.random() * (canvas.width - 60) + 30,
        y: canvas.height + 25,
        r: Math.random() * 16 + 20,
        sp: Math.random() * 1.4 + 1.1,
        c: colors[Math.floor(Math.random() * colors.length)],
      });
    for (let i = 0; i < 8; i++) spawn();
    if (mgInterval) clearInterval(mgInterval);
    mgInterval = setInterval(() => {
      mgTimeLeft--;
      const t = document.getElementById("mg-timer");
      if (t) t.innerText = String(mgTimeLeft);
      if (mgTimeLeft <= 0) window.endRewardMiniGame();
    }, 1000);
    canvas.onpointerdown = (e) => {
      const r = canvas.getBoundingClientRect();
      const x = (e.clientX - r.left) * (canvas.width / r.width);
      const y = (e.clientY - r.top) * (canvas.height / r.height);
      for (let i = bubbles.length - 1; i >= 0; i--) {
        if (Math.hypot(bubbles[i].x - x, bubbles[i].y - y) <= bubbles[i].r + 14) {
          bubbles.splice(i, 1);
          mgScore += 10;
          document.getElementById("mg-score").innerText = String(mgScore);
          playBeepTone(520 + Math.random() * 200, 0.1, 0.14);
          break;
        }
      }
    };
    function loop() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (Math.random() < 0.05 && bubbles.length < 14) spawn();
      for (let i = bubbles.length - 1; i >= 0; i--) {
        const b = bubbles[i];
        b.y -= b.sp;
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
        ctx.fillStyle = b.c;
        ctx.fill();
        if (b.y + b.r < 0) bubbles.splice(i, 1);
      }
      mgAnimId = requestAnimationFrame(loop);
    }
    loop();
  };

  window.endRewardMiniGame = function () {
    if (mgInterval) clearInterval(mgInterval);
    if (mgAnimId) cancelAnimationFrame(mgAnimId);
    window.showScreen("map");
  };

  // ========================================================
  // UTILIDADES UI, TTS SEGURO Y AUDIO EFFECTS
  // ========================================================
  function setCallStatus(text, color) {
    const el = document.getElementById("call-status");
    if (el) el.innerHTML = `<div class="pulse-dot" style="background:${color}; box-shadow:0 0 8px ${color};"></div><span>${text}</span>`;
  }

  function logMessage(sender, text) {
    const logger = document.getElementById("dialogue-logger");
    if (!logger) return;
    const b = document.createElement("div");
    b.className = `bubble ${sender}`;
    b.innerText = text;
    logger.appendChild(b);
    logger.scrollTop = logger.scrollHeight;
  }

  function selectBestSpanishVoice() {
    if (!window.speechSynthesis) return null;
    const voices = window.speechSynthesis.getVoices();
    for (const p of ["Google español", "Mónica", "Helena", "Laura", "es-ES", "es"]) {
      const f = voices.find((v) => v.name.includes(p) || (v.lang && v.lang.toLowerCase().startsWith(p)));
      if (f) return f;
    }
    return null;
  }

  let currentAudioPlayer = null;
  let currentAudioAbort = null;
  const evaTtsBlobCache = new Map();

  function updateTtsVoiceButtonUI() {
    const btn = document.getElementById("btn-tts-voice-toggle");
    if (!btn) return;
    const isAlvaro = String(userProfile.ttsVoice || "Lucia").toLowerCase().includes("alvaro");
    btn.innerHTML = isAlvaro
      ? `<i class="fa-solid fa-volume-high" style="color:#38bdf8;"></i> <span>Voz: Álvaro</span>`
      : `<i class="fa-solid fa-volume-high" style="color:#a855f7;"></i> <span>Voz: Lucía</span>`;
  }

  window.toggleEvaTtsVoice = function () {
    const cur = String(userProfile.ttsVoice || "Lucia").toLowerCase();
    userProfile.ttsVoice = cur.includes("alvaro") ? "Lucia" : "Alvaro";
    saveState();
    updateTtsVoiceButtonUI();
    speak(
      userProfile.ttsVoice === "Lucia"
        ? "Hola, ahora te acompaño con la voz natural de Lucía."
        : "Hola, ahora te acompaño con la voz natural de Álvaro."
    );
  };

  function speakBrowserFallback(text, customRate) {
    return new Promise((resolve) => {
      if (!window.speechSynthesis || !text) return resolve();
      window.speechSynthesis.cancel();
      const ut = new SpeechSynthesisUtterance(text);
      ut.lang = "es-ES";
      if (!ttsVoice) ttsVoice = selectBestSpanishVoice();
      if (ttsVoice) ut.voice = ttsVoice;
      ut.rate = customRate || (userProfile.mode === "rehab" ? 0.9 : 0.94);
      ut.pitch = userProfile.mode === "rehab" ? 1.0 : 1.06;

      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        if (ttsWatchdogTimer) clearTimeout(ttsWatchdogTimer);
        isSpeakingTTS = false;
        evaFinishedSpeakingTime = Date.now();
        document.getElementById("vocal-avatar")?.classList.remove("speaking");
        setTimeout(() => {
          if (isCalling && !isWhisperRecording) safeStartRecognition();
        }, 450);
        resolve();
      };

      ut.onstart = () => {
        isSpeakingTTS = true;
        safeStopRecognition();
        document.getElementById("vocal-avatar")?.classList.add("speaking");
      };
      ut.onend = done;
      ut.onerror = done;
      ttsWatchdogTimer = setTimeout(done, Math.max(4500, text.length * 95));
      window.speechSynthesis.speak(ut);
    });
  }

  async function speak(text, customRate) {
    if (!text) return;
    if (ttsWatchdogTimer) clearTimeout(ttsWatchdogTimer);
    if (currentAudioAbort) {
      try { currentAudioAbort.abort(); } catch {}
      currentAudioAbort = null;
    }
    if (currentAudioPlayer) {
      try {
        currentAudioPlayer.pause();
        currentAudioPlayer.src = "";
      } catch {}
      currentAudioPlayer = null;
    }
    try { window.speechSynthesis?.cancel(); } catch {}

    const clean = normalizeSpeech(text);
    if (clean && clean !== normalizeSpeech(currentExerciseText)) {
      evaChatterHistory.push(clean);
      if (evaChatterHistory.length > 5) evaChatterHistory.shift();
    }

    if (!navigator.onLine) {
      return speakBrowserFallback(text, customRate);
    }

    const voiceName = userProfile.ttsVoice || "Lucia";
    const slowFlag = Boolean(typeof customRate === "number" && customRate < 0.88);
    const cacheKey = `${voiceName}::${customRate || "def"}::${text}`;

    try {
      let blobUrl = evaTtsBlobCache.get(cacheKey);
      if (!blobUrl) {
        const ac = new AbortController();
        currentAudioAbort = ac;
        const res = await fetch("/api/eva-tts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: ac.signal,
          body: JSON.stringify({
            text,
            voice: voiceName,
            rate: typeof customRate === "number" ? customRate : undefined,
            slow: slowFlag,
            mode: userProfile.mode,
          }),
        });
        if (ac.signal.aborted) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const audioBlob = await res.blob();
        blobUrl = URL.createObjectURL(audioBlob);
        if (evaTtsBlobCache.size >= 40) {
          const oldest = evaTtsBlobCache.keys().next().value;
          if (oldest) {
            URL.revokeObjectURL(evaTtsBlobCache.get(oldest));
            evaTtsBlobCache.delete(oldest);
          }
        }
        evaTtsBlobCache.set(cacheKey, blobUrl);
      }

      await new Promise((resolve) => {
        const audio = new Audio(blobUrl);
        currentAudioPlayer = audio;
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          if (ttsWatchdogTimer) clearTimeout(ttsWatchdogTimer);
          if (currentAudioPlayer === audio) currentAudioPlayer = null;
          isSpeakingTTS = false;
          evaFinishedSpeakingTime = Date.now();
          document.getElementById("vocal-avatar")?.classList.remove("speaking");
          setTimeout(() => {
            if (isCalling && !isWhisperRecording) safeStartRecognition();
          }, 450);
          resolve();
        };

        audio.onplay = () => {
          isSpeakingTTS = true;
          safeStopRecognition();
          document.getElementById("vocal-avatar")?.classList.add("speaking");
        };
        audio.onended = done;
        audio.onerror = done;
        ttsWatchdogTimer = setTimeout(done, Math.max(6000, text.length * 120));
        audio.play().catch(done);
      });
    } catch (err) {
      if (err?.name === "AbortError") return;
      return speakBrowserFallback(text, customRate);
    }
  }
  window.speak = speak;

  function playBeepTone(freq, dur, vol) {
    try {
      const ctx = audioContext || new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.frequency.setValueAtTime(freq, ctx.currentTime);
      g.gain.setValueAtTime(vol, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + dur);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + dur);
    } catch {}
  }

  function playChimeVictory() {
    [523.25, 659.25, 783.99, 1046.5].forEach((f, idx) => {
      setTimeout(() => playBeepTone(f, 0.25, 0.12), idx * 120);
    });
  }

  // ========================================================
  // CLIPS COMPARATIVOS LOCALES (ANTES/DESPUÉS) + CARPETA LOCAL + PWA
  // ========================================================
  let clipMediaRecorder = null;
  let clipRecordTimer = null;
  let clipTempStream = null;
  let activeClipObjectUrls = [];
  let deferredInstallPrompt = null;

  async function updateStorageEstimateUI() {
    const el = document.getElementById("progress-storage-badge");
    if (!el) return;
    try {
      const clips = await EvaVault.getClipsByProfile(activeProfileId);
      const totalClipBytes = clips.reduce((acc, c) => acc + (c.sizeBytes || 0), 0);
      const clipMb = (totalClipBytes / (1024 * 1024)).toFixed(2);
      const persisted = navigator.storage?.persisted ? await navigator.storage.persisted() : false;
      el.innerText = `${clips.length} clip(s) locales (${clipMb} MB) · ${persisted ? "Bóveda protegida" : "Almacenamiento local"}`;
    } catch {
      el.innerText = "Almacenamiento 100% local en este equipo";
    }
  }

  function updateLocalClipBtnUI(recording, secondsLeft = 5) {
    const btn = document.getElementById("btn-record-local-clip");
    if (!btn) return;
    if (recording) {
      btn.classList.add("active");
      btn.innerHTML = `<i class="fa-solid fa-stop"></i> Detener Clip (${secondsLeft}s)`;
    } else {
      btn.classList.remove("active");
      btn.innerHTML = `<i class="fa-solid fa-film"></i> Guardar Clip Local (Antes/Después)`;
    }
  }

  window.toggleLocalClipRecording = async function () {
    const statusEl = document.getElementById("local-clip-status");
    if (clipMediaRecorder && clipMediaRecorder.state === "recording") {
      clipMediaRecorder.stop();
      return;
    }

    let targetStream = null;
    let clipKind = "video";
    let ownedTemp = false;

    try {
      if (isCameraActive && camStream && camStream.active) {
        const tracks = [...camStream.getVideoTracks()];
        try {
          const audStream = await getOrOpenMicStream();
          tracks.push(...audStream.getAudioTracks());
        } catch {}
        targetStream = new MediaStream(tracks);
      } else {
        try {
          clipTempStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
            audio: true,
          });
          targetStream = clipTempStream;
          ownedTemp = true;
        } catch {
          clipTempStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          targetStream = clipTempStream;
          clipKind = "audio";
          ownedTemp = true;
        }
      }

      const candidates =
        clipKind === "video"
          ? ["video/webm;codecs=vp8,opus", "video/webm", "video/mp4"]
          : ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"];
      const mimeType = candidates.find((m) => MediaRecorder.isTypeSupported(m)) || "";
      const chunks = [];
      clipMediaRecorder = mimeType ? new MediaRecorder(targetStream, { mimeType }) : new MediaRecorder(targetStream);

      clipMediaRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };

      clipMediaRecorder.onstop = async () => {
        if (clipRecordTimer) clearInterval(clipRecordTimer);
        if (ownedTemp && clipTempStream) {
          clipTempStream.getTracks().forEach((t) => t.stop());
          clipTempStream = null;
        }
        updateLocalClipBtnUI(false);
        const finalMime = clipMediaRecorder?.mimeType || mimeType || (clipKind === "video" ? "video/webm" : "audio/webm");
        const blob = new Blob(chunks, { type: finalMime });
        clipMediaRecorder = null;

        if (blob.size < 400) {
          if (statusEl) statusEl.innerText = "Clip demasiado corto; inténtalo de nuevo.";
          return;
        }

        const clipRec = {
          id: "clip_" + Date.now().toString(36),
          profileId: activeProfileId,
          mode: userProfile.mode,
          kind: finalMime.startsWith("audio/") ? "audio" : clipKind,
          mimeType: finalMime,
          sizeBytes: blob.size,
          exerciseName: currentExerciseName || currentTrack?.name || "Práctica libre",
          createdAt: new Date().toISOString(),
          createdAtMs: Date.now(),
          lipSnapshot: {
            mouthDetected: Boolean(latestLipTelemetry.mouthDetected),
            marAvg: latestLipTelemetry.marAvg || 0,
            symmetryScore: latestLipTelemetry.symmetryScore || 100,
          },
          blob,
        };

        await EvaVault.putClip(clipRec);
        updateStorageEstimateUI();
        if (statusEl) {
          statusEl.innerText = "✅ Clip guardado 100% en tu equipo (sin subir a ningún servidor). Véalo en Evolución.";
        }
        if (linkedDirHandle) {
          syncLocalFolderNow(true);
        }
      };

      let sec = 5;
      updateLocalClipBtnUI(true, sec);
      if (statusEl) statusEl.innerText = "🔴 Grabando clip comparativo únicamente en memoria de tu equipo...";
      clipMediaRecorder.start(250);

      clipRecordTimer = setInterval(() => {
        sec -= 1;
        if (sec <= 0) {
          clearInterval(clipRecordTimer);
          if (clipMediaRecorder && clipMediaRecorder.state === "recording") {
            clipMediaRecorder.stop();
          }
        } else {
          updateLocalClipBtnUI(true, sec);
        }
      }, 1000);
    } catch (err) {
      updateLocalClipBtnUI(false);
      if (statusEl) statusEl.innerText = "Permite cámara o micrófono para guardar tu clip local.";
      console.warn("Error grabando clip local:", err);
    }
  };

  async function renderLocalClipsGallery() {
    const box = document.getElementById("local-clips-gallery");
    if (!box) return;
    activeClipObjectUrls.forEach((u) => {
      try { URL.revokeObjectURL(u); } catch {}
    });
    activeClipObjectUrls = [];

    const clips = await EvaVault.getClipsByProfile(activeProfileId);
    if (clips.length === 0) {
      box.innerHTML = `<div style="font-size:0.83rem; color:var(--text-muted); padding:0.75rem; border:1px dashed var(--card-border); border-radius:12px;">
        Aún no hay clips guardados para este perfil. Durante cualquier ejercicio puedes pulsar <strong>Guardar Clip Local (Antes/Después)</strong> para comparar tu evolución sin que el vídeo salga jamás de tu ordenador o móvil.
      </div>`;
      return;
    }

    box.innerHTML = clips
      .map((clip) => {
        const url = URL.createObjectURL(clip.blob);
        activeClipObjectUrls.push(url);
        const when = new Date(clip.createdAt).toLocaleString("es-ES", { dateStyle: "short", timeStyle: "short" });
        const kb = Math.max(1, Math.round((clip.sizeBytes || 0) / 1024));
        const mediaEl =
          clip.kind === "audio"
            ? `<audio controls src="${url}" style="width:100%; height:36px;"></audio>`
            : `<video controls playsinline src="${url}" style="width:100%; border-radius:10px; max-height:190px; background:#020617;"></video>`;
        return `<div class="clip-local-card">
          ${mediaEl}
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:0.5rem; margin-top:0.5rem;">
            <div>
              <div style="font-weight:700; font-size:0.84rem;">${escapeHtml(clip.exerciseName)}</div>
              <div style="font-size:0.74rem; color:var(--text-muted);">${when} · ${kb} KB · Simetría ${clip.lipSnapshot?.symmetryScore ?? 100}%</div>
            </div>
            <div style="display:flex; gap:0.35rem;">
              <button class="mini-chip-btn" onclick="downloadLocalClip('${escapeHtml(clip.id)}')" title="Descargar archivo local"><i class="fa-solid fa-download"></i></button>
              <button class="mini-chip-btn" onclick="deleteLocalClip('${escapeHtml(clip.id)}')" title="Borrar clip"><i class="fa-solid fa-trash"></i></button>
            </div>
          </div>
        </div>`;
      })
      .join("");
  }

  window.downloadLocalClip = async function (clipId) {
    const clips = await EvaVault.getClipsByProfile(activeProfileId);
    const clip = clips.find((c) => c.id === clipId);
    if (!clip) return;
    const ext = (clip.mimeType || "").includes("mp4") ? "mp4" : "webm";
    const url = URL.createObjectURL(clip.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `eva_clip_${clip.id}.${ext}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  window.deleteLocalClip = async function (clipId) {
    await EvaVault.deleteClip(clipId);
    renderLocalClipsGallery();
    updateStorageEstimateUI();
  };

  window.connectLocalFolder = async function () {
    const statusEl = document.getElementById("folder-sync-status");
    if (!window.showDirectoryPicker) {
      if (statusEl) {
        statusEl.innerText = "Este navegador protege los datos en bóveda PWA interna; usa 'Exportar Informe JSON' para guardar copia física.";
      }
      return;
    }
    try {
      linkedDirHandle = await window.showDirectoryPicker({ mode: "readwrite" });
      await syncLocalFolderNow(false);
    } catch (err) {
      if (err?.name !== "AbortError" && statusEl) {
        statusEl.innerText = "No se otorgó permiso a la carpeta local.";
      }
    }
  };

  async function syncLocalFolderNow(silent) {
    const statusEl = document.getElementById("folder-sync-status");
    if (!linkedDirHandle) {
      if (!silent) await window.connectLocalFolder();
      return;
    }
    try {
      const slug = (userProfile.name || activeProfileId || "paciente").toLowerCase().replace(/[^a-z0-9]/g, "_");
      const jsonHandle = await linkedDirHandle.getFileHandle(`eva_boveda_${slug}.json`, { create: true });
      const writable = await jsonHandle.createWritable();
      await writable.write(
        JSON.stringify(
          {
            syncedAt: new Date().toISOString(),
            disclaimer: "Copia local generada por Eva PWA. 0 Scopes Google.",
            profile: userProfile,
            progress: progressState,
          },
          null,
          2
        )
      );
      await writable.close();

      const clips = await EvaVault.getClipsByProfile(activeProfileId);
      if (clips.length > 0) {
        const clipsDir = await linkedDirHandle.getDirectoryHandle("clips", { create: true });
        for (const c of clips) {
          const ext = (c.mimeType || "").includes("mp4") ? "mp4" : "webm";
          const fh = await clipsDir.getFileHandle(`${c.id}.${ext}`, { create: true });
          const cw = await fh.createWritable();
          await cw.write(c.blob);
          await cw.close();
        }
      }

      if (statusEl) {
        statusEl.innerText = `📁 Carpeta "${linkedDirHandle.name}" sincronizada (${new Date().toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" })})`;
      }
    } catch (err) {
      console.warn("Error sincronizando carpeta local:", err);
      if (statusEl && !silent) statusEl.innerText = "Reconecta la carpeta local para volver a escribir en disco.";
    }
  }
  window.syncLocalFolderNow = () => syncLocalFolderNow(false);

  window.triggerPwaInstall = async function () {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const res = await deferredInstallPrompt.userChoice;
      if (res?.outcome === "accepted") {
        deferredInstallPrompt = null;
        document.getElementById("btn-install-pwa")?.classList.remove("ready");
      }
      return;
    }
    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
    const tip = isIos
      ? "En Safari (iPhone/iPad): pulsa el botón Compartir (cuadrado con flecha) y elige 'Añadir a pantalla de inicio'."
      : "En Chrome/Edge: pulsa el icono de instalar App (monitor/+) en la barra derecha del navegador para tener Eva en tu escritorio.";
    window.alert(tip);
  };

  function updateNetworkBadge() {
    const pill = document.getElementById("net-status-pill");
    if (!pill) return;
    if (navigator.onLine) {
      pill.innerHTML = `<i class="fa-solid fa-wifi" style="color:#10b981;"></i> <span>En línea</span>`;
      pill.title = "IA conversacional y Whisper RAM disponibles · Bóveda local activa";
    } else {
      pill.innerHTML = `<i class="fa-solid fa-database" style="color:#38bdf8;"></i> <span>Offline · Bóveda Local</span>`;
      pill.title = "Sin conexión: juegos cognitivos, espejo labial FaceMesh y progreso local funcionan normalmente";
    }
  }

  // Arranque inicial de SpeechRecognition híbrido + Service Worker + Bóveda IndexedDB
  window.addEventListener("DOMContentLoaded", async () => {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/founder/eva-sw.js", { scope: "/founder/" }).catch(() => {});
    }

    window.addEventListener("beforeinstallprompt", (ev) => {
      ev.preventDefault();
      deferredInstallPrompt = ev;
      document.getElementById("btn-install-pwa")?.classList.add("ready");
    });

    window.addEventListener("online", updateNetworkBadge);
    window.addEventListener("offline", updateNetworkBadge);
    updateNetworkBadge();

    await EvaVault.boot();
    await renderLocalProfilesBar();

    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SpeechRec) {
      speechSupported = true;
      recognition = new SpeechRec();
      recognition.continuous = false;
      recognition.interimResults = true;
      recognition.lang = "es-ES";

      recognition.onstart = () => {
        isRecognitionRunning = true;
      };
      recognition.onerror = (ev) => {
        isRecognitionRunning = false;
        if (ev?.error === "network" || ev?.error === "service-not-allowed" || ev?.error === "not-allowed") {
          speechSupported = false;
          document.getElementById("stt-engine-badge").innerText = "Fallback Whisper RAM";
          handleSttSilenceRecovery("Web Speech no disponible aquí; usando respaldo Whisper RAM o tarjetas.");
        } else if (ev?.error === "no-speech") {
          handleSttSilenceRecovery("No se oyó sonido; prueba 'Grabar Voz IA' o toca la respuesta.");
        }
      };
      recognition.onend = () => {
        isRecognitionRunning = false;
        if (isCalling && !isSpeakingTTS && !isWhisperRecording && speechSupported) {
          setTimeout(safeStartRecognition, 450);
        }
      };
      recognition.onresult = (event) => {
        const resObj = event.results[event.results.length - 1];
        const transcript = String(resObj[0]?.transcript || "").trim();
        const liveEl = document.getElementById("live-transcript-text");
        if (liveEl && transcript) {
          liveEl.innerText = resObj.isFinal ? `🎙️ "${transcript}"` : `👂 Oyendo: "${transcript}..."`;
        }
        if (resObj.isFinal && transcript && !isEchoOfEva(transcript)) {
          consecutiveSttFailures = 0;
          processUserInput(transcript, "Voz navegador");
        }
      };
    } else {
      document.getElementById("stt-engine-badge").innerText = "Modo Whisper RAM";
    }

    await loadEvaCatalog();
    applyUserModeTheme(userProfile.mode || "kids");

    const nameIn = document.getElementById("setup-name");
    const ageIn = document.getElementById("setup-age");
    const focusEl = document.getElementById("setup-focus");
    if (nameIn && userProfile.name) nameIn.value = userProfile.name;
    if (ageIn && userProfile.age) ageIn.value = userProfile.age;
    if (focusEl && userProfile.difficulty) focusEl.value = userProfile.difficulty;
    if (userProfile.configuredOnce) {
      window.showScreen("map");
    }
  });
})();
