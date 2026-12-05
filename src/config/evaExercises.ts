export interface EvaExercise {
  id: string;
  category: "R" | "S" | "L" | "D_T" | "VOCALES" | "TRABALENGUAS";
  name: string;
  targetText: string;
  level: "Inicial" | "Intermedio" | "Avanzado";
  description: string;
  tips: string;
  expectedMarMin?: number;
  expectedMarMax?: number;
}

export interface EvaLessonStage {
  step: number;
  title: string;
  durationMinutes: number;
  instruction: string;
  exercise: EvaExercise;
}

export interface EvaLesson {
  id: string;
  title: string;
  totalDurationMinutes: number;
  description: string;
  category: string;
  stages: EvaLessonStage[];
}

export const EVA_EXERCISES_DATABASE: EvaExercise[] = [
  // --- ROTACISMO (R / RR) ---
  {
    id: "r-01",
    category: "R",
    name: "La R Suave en Posición Intervocálica",
    targetText: "El loro y la mariposa vuelan sobre el faro de arena.",
    level: "Inicial",
    description: "Practica el roce suave de la punta de la lengua contra el paladar.",
    tips: "Toca ligeramente los alveolos con la punta de la lengua sin hacer presión fuerte."
  },
  {
    id: "r-02",
    category: "R",
    name: "Sínfones con T y D (Tr / Dr)",
    targetText: "El tren del dragón cruza la pradera de cristal.",
    level: "Intermedio",
    description: "Ideal para preparar la articulación antes de la R vibrante.",
    tips: "Pronuncia la 'T' o 'D' y deja escapar el aire rápidamente para arrastrar la R."
  },
  {
    id: "r-03",
    category: "R",
    name: "La R Doble Vibrante Fuerte",
    targetText: "El ferrocarril lleva un carro cargado de arroz y torres de madera.",
    level: "Avanzado",
    description: "Vibración múltiple de la punta de la lengua.",
    tips: "Proyecta el aire con fuerza desde el diafragma manteniendo la lengua relajada pero firme."
  },
  {
    id: "r-04",
    category: "R",
    name: "Trabalenguas de la R",
    targetText: "El perro de San Roque no tiene rabo porque Ramón Ramírez se lo ha robado.",
    level: "Avanzado",
    description: "Desafío de agilidad para la R vibrante continua.",
    tips: "Comienza despacio marcando cada sílaba y acelera gradualmente."
  },

  // --- SIGMATISMO (S / Z) ---
  {
    id: "s-01",
    category: "S",
    name: "Siseo Inicial Suave",
    targetText: "El sol de la mañana ilumina la silla y la sombrilla.",
    level: "Inicial",
    description: "Control de la salida de aire central por los dientes.",
    tips: "Mantén los dientes ligeramente juntos y sopla suavemente por el centro."
  },
  {
    id: "s-02",
    category: "S",
    name: "S Trabada y Combinada",
    targetText: "En la cesta del castillo hay pasteles de frutas y almendras.",
    level: "Intermedio",
    description: "Articulación de la S al final de sílaba.",
    tips: "Evita arrastrar la S; haz un corte limpio al final de la palabra."
  },
  {
    id: "s-03",
    category: "S",
    name: "Trabalenguas del Sigmatismo",
    targetText: "Si Sansón no sana su salsa con sal, Sansón no saboreará su salsa salada.",
    level: "Avanzado",
    description: "Repetición acelerada del fonema S.",
    tips: "Mantén una ligera sonrisa fonética durante todo el trabalenguas."
  },

  // --- LAMBDACISMO Y DELTACISMO (L / D / T) ---
  {
    id: "l-01",
    category: "L",
    name: "Lateralización de la L",
    targetText: "La lámpara del salón alumbra el libro azul de Lalo.",
    level: "Inicial",
    description: "Escape del aire por los laterales de la lengua.",
    tips: "Apoya la punta de la lengua arriba y deja que el aire salga por los lados."
  },
  {
    id: "d-01",
    category: "D_T",
    name: "Control Dental de D y T",
    targetText: "El dado de David cayó en la tienda del teniente Daniel.",
    level: "Intermedio",
    description: "Contacto entre los incisivos superiores y la punta lingual.",
    tips: "No muerdas la lengua; solo tócala con la punta de los dientes."
  },

  // --- VOCALIZACIÓN Y GESTICULACIÓN POR CÁMARA (A, E, I, O, U) ---
  {
    id: "vocal-01",
    category: "VOCALES",
    name: "Apertura Máxima para la A y O",
    targetText: "Ana la arpa toca mientras Carlos canta bajo la luna.",
    level: "Inicial",
    description: "Entrenamiento de apertura vertical de mandíbula (MAR > 0.35).",
    tips: "Abre la boca como si fueras a bostezar. La cámara evaluará el ratio MAR.",
    expectedMarMin: 0.30
  },
  {
    id: "vocal-02",
    category: "VOCALES",
    name: "Proyección de Labios para O y U",
    targetText: "El oso Bruno busca uvas dulces en el bosque profundo.",
    level: "Intermedio",
    description: "Redondeo labial proyectado hacia adelante.",
    tips: "Forma un círculo perfecto con los labios proyectados hacia afuera.",
    expectedMarMin: 0.15,
    expectedMarMax: 0.30
  },

  // --- TRABALENGUAS EXTREMOS ---
  {
    id: "tb-01",
    category: "TRABALENGUAS",
    name: "Tres Tristes Tigres",
    targetText: "Tres tristes tigres tragaban trigo en un trigal, en un trigal tragaban trigo tres tristes tigres.",
    level: "Avanzado",
    description: "Combinación de TR, S y G para máxima agilidad verbal.",
    tips: "Enfócate en articular claramente la sílaba 'TRI' en cada repetición."
  },
  {
    id: "tb-02",
    category: "TRABALENGUAS",
    name: "Lado, Ledo, Lido",
    targetText: "Lado, ledo, lido, lodo, ludo, decirlo al revés lo dudo. Ludo, lodo, lido, ledo, lado, ¡qué trabajo me ha costado!",
    level: "Avanzado",
    description: "Inversión fonética rápida.",
    tips: "Modula la voz aumentando la velocidad en la segunda frase."
  }
];

export const EVA_LESSONS: EvaLesson[] = [
  {
    id: "lesson-r-25min",
    title: "Dominando la R Vibrante y la Dicción",
    totalDurationMinutes: 25,
    category: "Rotacismo",
    description: "Clase completa de 25 minutos para superar el rotacismo y lograr una R potente y fluida.",
    stages: [
      {
        step: 1,
        title: "Calentamiento Bucofacial y Praxias Linguales",
        durationMinutes: 4,
        instruction: "Realiza masajes suaves en los labios y haz vibrar la lengua suelta imitando el sonido de un motor.",
        exercise: EVA_EXERCISES_DATABASE[0]
      },
      {
        step: 2,
        title: "Preparación Fonética con Tr y Dr",
        durationMinutes: 6,
        instruction: "Practica combinaciones auxiliares para ablandar la punta de la lengua.",
        exercise: EVA_EXERCISES_DATABASE[1]
      },
      {
        step: 3,
        title: "La R Doble Vibrante en Frases",
        durationMinutes: 10,
        instruction: "Articula frases completas expulsando el aire con potencia desde el abdomen.",
        exercise: EVA_EXERCISES_DATABASE[2]
      },
      {
        step: 4,
        title: "Desafío de Trabalenguas y Evaluación",
        durationMinutes: 5,
        instruction: "Lee el trabalenguas a máxima velocidad reteniendo la claridad fonética.",
        exercise: EVA_EXERCISES_DATABASE[3]
      }
    ]
  },
  {
    id: "lesson-s-20min",
    title: "Fluidez, Claridad y Control de la S",
    totalDurationMinutes: 20,
    category: "Sigmatismo",
    description: "Elimina el siseo excesivo y logra una S nítida y profesional.",
    stages: [
      {
        step: 1,
        title: "Control del Canal de Aire Central",
        durationMinutes: 4,
        instruction: "Sopla aire de forma continua juntando ligeramente los incisivos.",
        exercise: EVA_EXERCISES_DATABASE[4]
      },
      {
        step: 2,
        title: "Articulación de la S en Frases Limpias",
        durationMinutes: 6,
        instruction: "Pronuncia las consonantes trabadas asegurando el corte limpio al final.",
        exercise: EVA_EXERCISES_DATABASE[5]
      },
      {
        step: 3,
        title: "Trabalenguas y Agilidad Verbal",
        durationMinutes: 10,
        instruction: "Supera el reto de Sansón articulando a ritmo rápido.",
        exercise: EVA_EXERCISES_DATABASE[6]
      }
    ]
  },
  {
    id: "lesson-camera-20min",
    title: "Vocalización y Proyección Labial con Cámara",
    totalDurationMinutes: 20,
    category: "Visión & Cámara",
    description: "Usa la cámara y la inteligencia artificial para medir y perfeccionar la apertura de tu boca.",
    stages: [
      {
        step: 1,
        title: "Apertura Máxima de Mandíbula (Vocales Abiertas)",
        durationMinutes: 8,
        instruction: "Activa la cámara y abre la boca hasta alcanzar un ratio MAR superior a 0.30.",
        exercise: EVA_EXERCISES_DATABASE[9]
      },
      {
        step: 2,
        title: "Redondeo y Proyección Labial",
        durationMinutes: 12,
        instruction: "Mantén los labios redondeados frente a la cámara al vocalizar las palabras clave.",
        exercise: EVA_EXERCISES_DATABASE[10]
      }
    ]
  },
  {
    id: "lesson-speed-25min",
    title: "Trabalenguas Extremos y Velocidad de Habla",
    totalDurationMinutes: 25,
    category: "Agilidad",
    description: "Entrenamiento intensivo de 25 minutos para locutores, oradores y estudiantes de idiomas.",
    stages: [
      {
        step: 1,
        title: "Calentamiento Lingual de Alta Velocidad",
        durationMinutes: 5,
        instruction: "Acelera el ritmo vocalizando sílabas compuestas.",
        exercise: EVA_EXERCISES_DATABASE[11]
      },
      {
        step: 2,
        title: "Inversión Fonética y Reto Final",
        durationMinutes: 20,
        instruction: "Completa la lección recitando trabalenguas invertidos sin trabarte.",
        exercise: EVA_EXERCISES_DATABASE[12]
      }
    ]
  }
];

export type EvaUserMode = "kids" | "rehab";

export type EvaCognitiveGameType =
  | "auditory_pairs"
  | "lip_praxia_mirror"
  | "verbal_memory"
  | "semantic_comprehension"
  | "lexical_evocation";

export interface EvaStageModule {
  stageNumber: 1 | 2 | 3 | 4;
  kind: "praxia" | "cognitive_game" | "speech_practice" | "functional_challenge";
  title: string;
  goal: string;
  gameType?: EvaCognitiveGameType;
  targetText?: string;
  scaffoldSyllables?: string;
  tips?: string;
}

export interface EvaGuidedTrack {
  id: string;
  trackIndex: number;
  mode: EvaUserMode;
  name: string;
  badge: string;
  subtitle: string;
  focusArea: string;
  phrase: string;
  scaffoldSyllables: string;
  targetFonema: string;
  stages: EvaStageModule[];
}

export interface EvaAuditoryPairItem {
  id: string;
  mode: EvaUserMode;
  targetWord: string;
  distractorWord: string;
  contrastLabel: string;
  promptHint: string;
  emojiA: string;
  emojiB: string;
}

export interface EvaLipPraxiaItem {
  id: string;
  mode: EvaUserMode;
  label: string;
  targetPose: "open_a" | "round_ou" | "smile_ie" | "closed_mpb" | "dynamic_seq";
  title: string;
  instruction: string;
  soundCue: string;
  holdSeconds: number;
}

export interface EvaMemorySequenceItem {
  id: string;
  mode: EvaUserMode;
  level: 1 | 2 | 3;
  promptTitle: string;
  sequence: string[];
  distractors: string[];
}

export interface EvaSemanticItem {
  id: string;
  mode: EvaUserMode;
  subtype: "intruder" | "multi_step_order" | "functional_choice";
  question: string;
  options: Array<{ id: string; label: string; icon: string }>;
  expectedOrderIds: string[];
  explanation: string;
}

export interface EvaEvocationItem {
  id: string;
  mode: EvaUserMode;
  sentenceWithBlank: string;
  acceptedAnswers: string[];
  choices: string[];
  categoryHint: string;
  pacedSyllables: string;
}

export const EVA_GUIDED_TRACKS: EvaGuidedTrack[] = [
  // ================= MODO INFANTIL (4-12 AÑOS) =================
  {
    id: "kids-world-1",
    trackIndex: 1,
    mode: "kids",
    name: "La Granja Sonora",
    badge: "Mundo 1: La Granja Sonora 🚜",
    subtitle: "Vocales abiertas, praxias y memoria auditiva",
    focusArea: "Vocales, labios y atención inicial",
    phrase: "La vaca Lola come hierba verde.",
    scaffoldSyllables: "La va-ca Lo-la co-me hier-ba ver-de",
    targetFonema: "Vocales A/O/U y cierre bilabial",
    stages: [
      {
        stageNumber: 1,
        kind: "praxia",
        gameType: "lip_praxia_mirror",
        title: "1. Despertar de Labios y Boca de León",
        goal: "Preparar apertura bucal y redondeo antes de vocalizar.",
        tips: "Abre la boca grande como un bostezo para la A y pon boca de pez para la O."
      },
      {
        stageNumber: 2,
        kind: "cognitive_game",
        gameType: "auditory_pairs",
        title: "2. Juego de Oído: Sonidos de la Granja",
        goal: "Distinguir palabras parecidas por sonido inicial."
      },
      {
        stageNumber: 3,
        kind: "speech_practice",
        title: "3. Frase Guía con Silabeo Lento",
        goal: "Vocalizar la frase corta o sus sílabas sin prisa.",
        targetText: "La vaca Lola come hierba verde.",
        scaffoldSyllables: "La va-ca Lo-la co-me hier-ba ver-de",
        tips: "Marca primero 'va-ca Lo-la' abriendo bien la boca."
      },
      {
        stageNumber: 4,
        kind: "functional_challenge",
        gameType: "semantic_comprehension",
        title: "4. Reto Cognitivo: ¿Qué pasa en la Granja?",
        goal: "Comprender y asociar significado mientras hablas."
      }
    ]
  },
  {
    id: "kids-world-2",
    trackIndex: 2,
    mode: "kids",
    name: "El Bosque del Silbido",
    badge: "Mundo 2: El Bosque del Silbido 🌲",
    subtitle: "Fonemas /s/, /z/, /l/ y memoria secuencial",
    focusArea: "Soplo controlado, /s/-/l/ y memoria verbal",
    phrase: "El sol sale suave sobre la selva.",
    scaffoldSyllables: "El sol sa-le sua-ve so-bre la sel-va",
    targetFonema: "Fonemas S y L",
    stages: [
      {
        stageNumber: 1,
        kind: "praxia",
        gameType: "lip_praxia_mirror",
        title: "1. Sonrisa del Gato para la S e I",
        goal: "Estirar suavemente las comisuras y canalizar el aire.",
        tips: "Junta casi los dientes y sonríe suavemente dejando escapar aire por el centro."
      },
      {
        stageNumber: 2,
        kind: "cognitive_game",
        gameType: "verbal_memory",
        title: "2. Eco del Bosque (Memoria Verbal)",
        goal: "Recordar y repetir una secuencia de palabras en orden."
      },
      {
        stageNumber: 3,
        kind: "speech_practice",
        title: "3. Práctica de Siseo Suave",
        goal: "Articular S y L con ritmo pausado.",
        targetText: "El sol sale suave sobre la selva.",
        scaffoldSyllables: "El sol sa-le sua-ve so-bre la sel-va",
        tips: "Sube la punta de la lengua para 'sol' y mantén la sonrisa suave."
      },
      {
        stageNumber: 4,
        kind: "functional_challenge",
        gameType: "lexical_evocation",
        title: "4. Adivinanza de Palabras",
        goal: "Evocar la palabra exacta que completa la escena."
      }
    ]
  },
  {
    id: "kids-world-3",
    trackIndex: 3,
    mode: "kids",
    name: "El Reino Musical",
    badge: "Mundo 3: El Reino Musical 🏰",
    subtitle: "Fonema /r/ suave, doble /rr/ y órdenes en pasos",
    focusArea: "Rotacismo /r/-/rr/ y comprensión secuencial",
    phrase: "Rápido rueda el carro por la carretera.",
    scaffoldSyllables: "Rá-pi-do rue-da el ca-rro por la ca-rre-te-ra",
    targetFonema: "Fonema R y RR",
    stages: [
      {
        stageNumber: 1,
        kind: "praxia",
        gameType: "lip_praxia_mirror",
        title: "1. Praxia del Motor y Apertura",
        goal: "Preparar tono labial y vibración lingual relajada.",
        tips: "Toma aire por la nariz y haz vibrar la lengua suavemente diciendo 'tra-ra-ra'."
      },
      {
        stageNumber: 2,
        kind: "cognitive_game",
        gameType: "auditory_pairs",
        title: "2. ¿Caro o Carro? Oído Fino",
        goal: "Diferenciar R suave y RR vibrante antes de pronunciar."
      },
      {
        stageNumber: 3,
        kind: "speech_practice",
        title: "3. Ritmo del Carro Musical",
        goal: "Articular R vibrante sin tensión en mandíbula.",
        targetText: "Rápido rueda el carro por la carretera.",
        scaffoldSyllables: "Rá-pi-do rue-da el ca-rro por la ca-rre-te-ra",
        tips: "Apóyate primero en 'ra-re-ri' despacio."
      },
      {
        stageNumber: 4,
        kind: "functional_challenge",
        gameType: "semantic_comprehension",
        title: "4. Misión en 2 Pasos del Castillo",
        goal: "Seguir instrucciones comprensivas secuenciales."
      }
    ]
  },
  {
    id: "kids-world-4",
    trackIndex: 4,
    mode: "kids",
    name: "La Galaxia Cósmica",
    badge: "Mundo 4: La Galaxia Cósmica 🚀",
    subtitle: "Trabalenguas, evocación rápida y fluidez verbal",
    focusArea: "Agilidad articulatoria y lenguaje expresivo",
    phrase: "Tres astronautas viajan hacia las estrellas.",
    scaffoldSyllables: "Tres as-tro-nau-tas via-jan ha-cia las es-tre-llas",
    targetFonema: "Grupos TR/STR y fluidez narrativa",
    stages: [
      {
        stageNumber: 1,
        kind: "praxia",
        gameType: "lip_praxia_mirror",
        title: "1. Gimnasia Labial Rápida A-U-M",
        goal: "Alternar apertura, proyección y cierre con agilidad."
      },
      {
        stageNumber: 2,
        kind: "cognitive_game",
        gameType: "verbal_memory",
        title: "2. Código Espacial (Memoria Larga)",
        goal: "Retener 3-4 elementos verbales seguidos."
      },
      {
        stageNumber: 3,
        kind: "speech_practice",
        title: "3. Despegue con Sínfones",
        goal: "Pronunciar grupos 'tr' y 'str' con claridad.",
        targetText: "Tres astronautas viajan hacia las estrellas.",
        scaffoldSyllables: "Tres as-tro-nau-tas via-jan ha-cia las es-tre-llas",
        tips: "Separa ligeramente 'tres' antes de 'as-tro-nau-tas'."
      },
      {
        stageNumber: 4,
        kind: "functional_challenge",
        gameType: "lexical_evocation",
        title: "4. Diario de Misión Espacial",
        goal: "Completar ideas funcionales y narrar un cierre."
      }
    ]
  },

  // ================= MODO JÓVENES Y REHABILITACIÓN =================
  {
    id: "rehab-mod-1",
    trackIndex: 1,
    mode: "rehab",
    name: "Activación Labial y Simetría",
    badge: "Módulo 1 · Movilidad Facial y Fonación Base",
    subtitle: "Control articulatorio suave, simetría y vocales claras",
    focusArea: "Post-lesión / disartria / recuperación motora inicial",
    phrase: "Buenos días, hoy me siento con más fuerza y claridad.",
    scaffoldSyllables: "Bue-nos dí-as | hoy me sien-to con más fuer-za",
    targetFonema: "Simetría facial, bilabiales (/b/, /m/, /p/) y vocales",
    stages: [
      {
        stageNumber: 1,
        kind: "praxia",
        gameType: "lip_praxia_mirror",
        title: "1. Espejo Motor: Cierre, Apertura y Simetría",
        goal: "Activar musculatura orbicular y evaluar apertura uniforme.",
        tips: "No fuerces velocidad; busca movimiento equilibrado en ambos lados del labio."
      },
      {
        stageNumber: 2,
        kind: "cognitive_game",
        gameType: "auditory_pairs",
        title: "2. Contraste Fonémico P / B / M",
        goal: "Reforzar discriminación auditiva de oclusivas sonoras y sordas."
      },
      {
        stageNumber: 3,
        kind: "speech_practice",
        title: "3. Lectura Paced con Ritmo Silábico",
        goal: "Articular frase cotidiana apoyándose en pausas respiratorias.",
        targetText: "Buenos días, hoy me siento con más fuerza y claridad.",
        scaffoldSyllables: "Bue-nos dí-as · hoy me sien-to · con más fuer-za",
        tips: "Activa el metrónomo si te ayuda marcar una sílaba por pulso."
      },
      {
        stageNumber: 4,
        kind: "functional_challenge",
        gameType: "lexical_evocation",
        title: "4. Comunicación Funcional: Saludo y Estado",
        goal: "Recuperar vocabulario de uso diario sin presión temporal."
      }
    ]
  },
  {
    id: "rehab-mod-2",
    trackIndex: 2,
    mode: "rehab",
    name: "Claridad Articulatoria y Ritmo",
    badge: "Módulo 2 · Dicción, Sílaba Pausada y Respiración",
    subtitle: "Control del ritmo verbal, consonantes finales y prosodia",
    focusArea: "Disartria, tartamudez o habla apresurada",
    phrase: "Necesito hablar más despacio para que cada palabra suene nítida.",
    scaffoldSyllables: "Ne-ce-si-to ha-blar más des-pa-cio | ca-da pa-la-bra ní-ti-da",
    targetFonema: "Transiciones consonánticas y prosodia estable",
    stages: [
      {
        stageNumber: 1,
        kind: "praxia",
        gameType: "lip_praxia_mirror",
        title: "1. Transición Labial I - O - U Controlada",
        goal: "Suavizar el cambio entre estiramiento y redondeo."
      },
      {
        stageNumber: 2,
        kind: "cognitive_game",
        gameType: "verbal_memory",
        title: "2. Memoria de Trabajo Verbal",
        goal: "Retener secuencias funcionales de 3 a 4 palabras."
      },
      {
        stageNumber: 3,
        kind: "speech_practice",
        title: "3. Entrenamiento de Frase Estructurada",
        goal: "Mantener volumen constante y cierre claro al final.",
        targetText: "Necesito hablar más despacio para que cada palabra suene nítida.",
        scaffoldSyllables: "Ne-ce-si-to ha-blar des-pa-cio",
        tips: "Toma aire breve antes de cada coma."
      },
      {
        stageNumber: 4,
        kind: "functional_challenge",
        gameType: "semantic_comprehension",
        title: "4. Comprensión de Mensajes en Pasos",
        goal: "Procesar indicaciones cotidianas en orden lógico."
      }
    ]
  },
  {
    id: "rehab-mod-3",
    trackIndex: 3,
    mode: "rehab",
    name: "Evocación y Vida Cotidiana",
    badge: "Módulo 3 · Acceso Léxico y Autonomía Diaria",
    subtitle: "Superar bloqueos al buscar palabras en gestiones reales",
    focusArea: "Anomia, afasia expresiva y autonomía comunicativa",
    phrase: "Por favor, quiero pedir cita médica para el martes por la mañana.",
    scaffoldSyllables: "Por fa-vor | quie-ro pe-dir ci-ta mé-di-ca | el mar-tes",
    targetFonema: "Acceso léxico y frases funcionales",
    stages: [
      {
        stageNumber: 1,
        kind: "cognitive_game",
        gameType: "semantic_comprehension",
        title: "1. Categorías y Contexto Funcional",
        goal: "Activar redes semánticas (farmacia, hogar, gestiones)."
      },
      {
        stageNumber: 2,
        kind: "cognitive_game",
        gameType: "lexical_evocation",
        title: "2. Evocación Guiada por Cierre de Frase",
        goal: "Encontrar la palabra exacta con ayuda contextual."
      },
      {
        stageNumber: 3,
        kind: "speech_practice",
        title: "3. Simulación de Petición Práctica",
        goal: "Expresar una petición clara de cita o compra.",
        targetText: "Por favor, quiero pedir cita médica para el martes por la mañana.",
        scaffoldSyllables: "Quie-ro pe-dir ci-ta mé-di-ca",
        tips: "Puedes decir primero solo la idea clave ('cita médica martes')."
      },
      {
        stageNumber: 4,
        kind: "praxia",
        gameType: "lip_praxia_mirror",
        title: "4. Relajación Final y Control Facial",
        goal: "Consolidar coordinación de voz y articulación relajada."
      }
    ]
  },
  {
    id: "rehab-mod-4",
    trackIndex: 4,
    mode: "rehab",
    name: "Comprensión, Memoria y Discurso",
    badge: "Módulo 4 · Fluidez Avanzada y Atención Ejecutiva",
    subtitle: "Secuenciación lógica, retención verbal y conversación fluida",
    focusArea: "Rehabilitación cognitivo-lingüística y oratoria",
    phrase: "Organizo primero mis ideas clave y después las expreso con calma.",
    scaffoldSyllables: "Or-ga-ni-zo mis i-deas cla-ve | las ex-pre-so con cal-ma",
    targetFonema: "Coherencia discursiva y agilidad cognitiva",
    stages: [
      {
        stageNumber: 1,
        kind: "cognitive_game",
        gameType: "auditory_pairs",
        title: "1. Precisión Auditiva Avanzada",
        goal: "Detectar contrastes sutiles entre palabras similares."
      },
      {
        stageNumber: 2,
        kind: "cognitive_game",
        gameType: "verbal_memory",
        title: "2. Retención y Orden Verbal",
        goal: "Recordar y reconstruir listas secuenciales."
      },
      {
        stageNumber: 3,
        kind: "cognitive_game",
        gameType: "semantic_comprehension",
        title: "3. Instrucciones Complejas (2-3 Pasos)",
        goal: "Ejecutar órdenes múltiples manteniendo atención."
      },
      {
        stageNumber: 4,
        kind: "speech_practice",
        title: "4. Síntesis Hablada en Voz Alta",
        goal: "Expresar una frase completa estructurada con fluidez.",
        targetText: "Organizo primero mis ideas clave y después las expreso con calma.",
        scaffoldSyllables: "Or-ga-ni-zo mis i-deas | las ex-pre-so con cal-ma",
        tips: "Mantén un ritmo firme y respirado."
      }
    ]
  }
];

export const EVA_AUDITORY_PAIRS: EvaAuditoryPairItem[] = [
  { id: "ap-k1", mode: "kids", targetWord: "carro", distractorWord: "caro", contrastLabel: "RR fuerte vs R suave", promptHint: "Escucha si vibra fuerte", emojiA: "🚗", emojiB: "💎" },
  { id: "ap-k2", mode: "kids", targetWord: "lana", distractorWord: "rana", contrastLabel: "L vs R inicial", promptHint: "Lengua arriba o vibrando", emojiA: "🧶", emojiB: "🐸" },
  { id: "ap-k3", mode: "kids", targetWord: "pato", distractorWord: "bato", contrastLabel: "P suave vs B sonora", promptHint: "Explosión de labios", emojiA: "🦆", emojiB: "🪵" },
  { id: "ap-k4", mode: "kids", targetWord: "sol", distractorWord: "col", contrastLabel: "S vs C/K", promptHint: "Soplo de aire suave", emojiA: "☀️", emojiB: "🥬" },
  { id: "ap-r1", mode: "rehab", targetWord: "peso", distractorWord: "beso", contrastLabel: "Bilabial P vs B", promptHint: "Observa si vibra la garganta", emojiA: "⚖️", emojiB: "💋" },
  { id: "ap-r2", mode: "rehab", targetWord: "ropa", distractorWord: "sopa", contrastLabel: "R vs S inicial", promptHint: "Vibración frente a fricción", emojiA: "👕", emojiB: "🍲" },
  { id: "ap-r3", mode: "rehab", targetWord: "cama", distractorWord: "gama", contrastLabel: "Velar C/K vs G", promptHint: "Golpe seco vs sonoro", emojiA: "🛏️", emojiB: "🎨" },
  { id: "ap-r4", mode: "rehab", targetWord: "vino", distractorWord: "pino", contrastLabel: "V/B vs P", promptHint: "Cierre labial suave vs explosivo", emojiA: "🍇", emojiB: "🌲" }
];

export const EVA_LIP_PRAXIA_ITEMS: EvaLipPraxiaItem[] = [
  { id: "lp-1", mode: "kids", label: "A", targetPose: "open_a", title: "Boca de León (/A/)", instruction: "Abre la boca grande como un león rugiendo suavemente: ¡Aaaaa!", soundCue: "Aaaaa", holdSeconds: 3 },
  { id: "lp-2", mode: "kids", label: "O / U", targetPose: "round_ou", title: "Beso de Pez (/O/ y /U/)", instruction: "Haz un círculo redondo con tus labios hacia adelante: ¡Ooooo - Uuuuu!", soundCue: "Uuuuu", holdSeconds: 3 },
  { id: "lp-3", mode: "kids", label: "I / S", targetPose: "smile_ie", title: "Sonrisa de Gato (/I/ y /S/)", instruction: "Estira los labios como una gran sonrisa enseñando un poquito los dientes: ¡Iiiii!", soundCue: "Iiiii", holdSeconds: 3 },
  { id: "lp-4", mode: "kids", label: "M / P", targetPose: "closed_mpb", title: "Labios Sellados (/M/ y /P/)", instruction: "Junta ambos labios con suavidad guardando el aire y suelta: ¡Mmmm-Pa!", soundCue: "Mmmm-Pa", holdSeconds: 2 },
  { id: "lp-r1", mode: "rehab", label: "M / P / B", targetPose: "closed_mpb", title: "Cierre Bilabial Simétrico", instruction: "Junta ambos labios de manera uniforme durante 2 segundos y relaja articulando /ma/.", soundCue: "Ma-ma", holdSeconds: 2 },
  { id: "lp-r2", mode: "rehab", label: "A", targetPose: "open_a", title: "Apertura Vertical Mandibular", instruction: "Desciende la mandíbula sin desviar hacia los lados sosteniendo una /a/ clara.", soundCue: "Aaaa", holdSeconds: 3 },
  { id: "lp-r3", mode: "rehab", label: "U / O", targetPose: "round_ou", title: "Proyección y Redondeo Labial", instruction: "Proyecta ambos labios en círculo manteniendo simetría izquierda-derecha.", soundCue: "Oooo - Uuuu", holdSeconds: 3 },
  { id: "lp-r4", mode: "rehab", label: "I -> U", targetPose: "dynamic_seq", title: "Alternancia Motora (Sonrisa ↔ Círculo)", instruction: "Alterna despacio entre sonrisa lateral (/i/) y proyección circular (/u/) 2 veces.", soundCue: "I - U - I - U", holdSeconds: 4 }
];

export const EVA_MEMORY_SEQUENCES: EvaMemorySequenceItem[] = [
  { id: "mem-k1", mode: "kids", level: 1, promptTitle: "Nivel 1 · 2 palabras amigas", sequence: ["sol", "luna"], distractors: ["nube", "perro"] },
  { id: "mem-k2", mode: "kids", level: 2, promptTitle: "Nivel 2 · 3 sonidos de la granja", sequence: ["vaca", "pato", "casa"], distractors: ["tren", "flor", "mesa"] },
  { id: "mem-k3", mode: "kids", level: 3, promptTitle: "Nivel 3 · 4 pistas espaciales", sequence: ["estrella", "cohete", "planeta", "agua"], distractors: ["silla", "libro"] },
  { id: "mem-r1", mode: "rehab", level: 1, promptTitle: "Nivel 1 · Rutina base (2)", sequence: ["agua", "llaves"], distractors: ["reloj", "libro"] },
  { id: "mem-r2", mode: "rehab", level: 2, promptTitle: "Nivel 2 · Gestión diaria (3)", sequence: ["farmacia", "receta", "médico"], distractors: ["avión", "pintura", "jardín"] },
  { id: "mem-r3", mode: "rehab", level: 3, promptTitle: "Nivel 3 · Atención ejecutiva (4)", sequence: ["teléfono", "agenda", "cita", "correo"], distractors: ["martillo", "playa"] }
];

export const EVA_SEMANTIC_ITEMS: EvaSemanticItem[] = [
  {
    id: "sem-k1",
    mode: "kids",
    subtype: "intruder",
    question: "¿Cuál de estos NO es un animal de la granja?",
    options: [
      { id: "vaca", label: "Vaca", icon: "🐄" },
      { id: "tractor", label: "Tractor", icon: "🚜" },
      { id: "oveja", label: "Oveja", icon: "🐑" },
      { id: "gallo", label: "Gallo", icon: "🐓" }
    ],
    expectedOrderIds: ["tractor"],
    explanation: "El tractor es un vehículo de trabajo; los demás son animales."
  },
  {
    id: "sem-k2",
    mode: "kids",
    subtype: "multi_step_order",
    question: "Orden de aventura: toca PRIMERO la llave dorada y DESPUÉS el sol.",
    options: [
      { id: "sol", label: "Sol", icon: "☀️" },
      { id: "llave", label: "Llave", icon: "🔑" },
      { id: "nube", label: "Nube", icon: "☁️" },
      { id: "flor", label: "Flor", icon: "🌸" }
    ],
    expectedOrderIds: ["llave", "sol"],
    explanation: "¡Genial comprensión secuencial en dos pasos!"
  },
  {
    id: "sem-r1",
    mode: "rehab",
    subtype: "functional_choice",
    question: "Vas a salir de casa para acudir a consulta médica. ¿Qué elemento necesitas primero para abrir la puerta?",
    options: [
      { id: "llaves", label: "Llaves", icon: "🔑" },
      { id: "cuchara", label: "Cuchara", icon: "🥄" },
      { id: "almohada", label: "Almohada", icon: "🛏️" },
      { id: "paraguas", label: "Peine", icon: "🪮" }
    ],
    expectedOrderIds: ["llaves"],
    explanation: "Asociación funcional correcta para autonomía en salidas del hogar."
  },
  {
    id: "sem-r2",
    mode: "rehab",
    subtype: "multi_step_order",
    question: "Secuencia práctica: selecciona PRIMERO la receta médica y LUEGO la farmacia.",
    options: [
      { id: "farmacia", label: "Farmacia", icon: "🏥" },
      { id: "receta", label: "Receta", icon: "📋" },
      { id: "cine", label: "Cine", icon: "🎬" },
      { id: "maleta", label: "Maleta", icon: "🧳" }
    ],
    expectedOrderIds: ["receta", "farmacia"],
    explanation: "Excelente planificación y seguimiento de instrucciones en dos pasos."
  }
];

export const EVA_EVOCATION_ITEMS: EvaEvocationItem[] = [
  { id: "evo-k1", mode: "kids", sentenceWithBlank: "Cuando llueve en la calle nos cubrimos con un...", acceptedAnswers: ["paraguas", "paragua"], choices: ["paraguas", "tenedor", "zapato", "reloj"], categoryHint: "Objeto de lluvia", pacedSyllables: "pa-ra-guas" },
  { id: "evo-k2", mode: "kids", sentenceWithBlank: "Para lavarnos los dientes usamos pasta y un...", acceptedAnswers: ["cepillo"], choices: ["cepillo", "avión", "libro", "tambor"], categoryHint: "Higiene diaria", pacedSyllables: "ce-pi-llo" },
  { id: "evo-r1", mode: "rehab", sentenceWithBlank: "Para cortar una rebanada de pan utilizamos un...", acceptedAnswers: ["cuchillo"], choices: ["cuchillo", "teléfono", "abrigo", "semáforo"], categoryHint: "Utensilio de cocina", pacedSyllables: "cu-chi-llo" },
  { id: "evo-r2", mode: "rehab", sentenceWithBlank: "Si tengo dolor de cabeza y necesito medicamento acudo a la...", acceptedAnswers: ["farmacia", "botica"], choices: ["farmacia", "ferretería", "estación", "panadería"], categoryHint: "Comercio de salud", pacedSyllables: "far-ma-cia" }
];

export function getExercisesByCategory(category: string): EvaExercise[] {
  return EVA_EXERCISES_DATABASE.filter(ex => ex.category === category);
}

export function getLessonById(id: string): EvaLesson | undefined {
  return EVA_LESSONS.find(lesson => lesson.id === id);
}

export function getEvaCatalogForMode(mode?: EvaUserMode) {
  const filterBy = <T extends { mode: EvaUserMode }>(arr: T[]) =>
    mode ? arr.filter((x) => x.mode === mode) : arr;
  return {
    exercises: EVA_EXERCISES_DATABASE,
    lessons: EVA_LESSONS,
    tracks: filterBy(EVA_GUIDED_TRACKS),
    auditoryPairs: filterBy(EVA_AUDITORY_PAIRS),
    lipPraxias: filterBy(EVA_LIP_PRAXIA_ITEMS),
    memorySequences: filterBy(EVA_MEMORY_SEQUENCES),
    semanticItems: filterBy(EVA_SEMANTIC_ITEMS),
    evocationItems: filterBy(EVA_EVOCATION_ITEMS),
  };
}
