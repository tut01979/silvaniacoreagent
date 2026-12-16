import type { CreatePresentationParams } from "../tools/documents.js";

/**
 * Definición oficial del deck ejecutivo (portada + 9 diapositivas = 10 diapositivas)
 * para el directo B2B en LinkedIn con Vivian Francos.
 * Cubre CoreAgent + Google Workspace (permisos mínimos) y Pro (WhatsApp Jefe / Setter / Widget).
 */
export const VIVIAN_B2B_DECK_PARAMS: Omit<CreatePresentationParams, "userId" | "parent_id"> = {
  title: "Silvania.ai · Tu Oficina Ejecutiva en Telegram y WhatsApp",
  subtitle: "Operativa real en Google Workspace con permisos mínimos y atención 24/7",
  filename: "Presentacion_Silvania_Directo_Vivian.pptx",
  theme: "dark_executive",
  also_google_slides: true,
  send_telegram: true,
  slides: [
    {
      title: "El cuello de botella invisible en pymes y consultoras",
      subtitle: "Demasiadas pestañas abiertas para tareas administrativas repetitivas",
      metrics: [
        { value: "60-90 min", label: "Perdidos al día en tareas manuales" },
        { value: "5+ apps", label: "Drive, Gmail, Calendar, Sheets y chat" },
        { value: "24/7", label: "Clientes esperando respuesta ágil" },
      ],
      bullets: [
        "Crear carpetas de clientes, redactar propuestas en PDF/PPTX, calcular presupuestos y agendar citas consume horas facturables.",
        "Mientras respondes mensajes sueltos por WhatsApp o web, se escapan oportunidades comerciales o se duplican citas en agenda.",
      ],
      notes: "Hoy muchos despachos y pymes no fracasan por falta de tecnología, sino por fricción operativa diaria. Cada solicitud llega por un canal distinto, obligando a copiar datos a mano entre Calendar, correo, hojas de cálculo y documentos, lo que hace perder entre sesenta y noventa minutos al día y enfriar oportunidades comerciales.",
    },
    {
      title: "Qué NO es Silvania vs. Qué SÍ resuelve en tu día a día",
      subtitle: "No vienes a rellenar otro software pesado: el agente opera en tus herramientas",
      table: {
        headers: ["Criterio", "Chatbots genéricos / Otros CRM", "Silvania CoreAgent"],
        rows: [
          ["Ejecución real", "Te da texto para copiar y pegar", "Crea carpetas, PDFs, Sheets, PPTX y citas reales"],
          ["Tus datos", "Atrapados en nubes de terceros", "Viven directamente en tu Google Drive y Calendar"],
          ["Canal de uso", "Otra pestaña con 40 menús", "Texto o nota de voz desde Telegram o WhatsApp"],
          ["Privacidad", "Pide acceso total a tu cuenta", "Permisos mínimos verificados (drive.file + gmail.send)"],
        ],
      },
      notes: "Frente a un chat convencional que solo sugiere texto, Silvania CoreAgent ejecuta tareas reales con resultados verificados en tu propio Google Workspace: consulta disponibilidad libre antes de agendar, envía presupuestos y confirma por escrito cada operación directamente desde Telegram o WhatsApp.",
    },
    {
      title: "Arquitectura de privacidad: permisos mínimos verificados",
      subtitle: "Diseñado para que empresas, despachos y clínicas trabajen sin exponer sus datos",
      metrics: [
        { value: "drive.file", label: "Solo ve lo creado con el agente" },
        { value: "gmail.send", label: "Solo envía bajo orden explícita" },
        { value: "0 lectura", label: "No lee tu bandeja privada" },
      ],
      bullets: [
        "Entorno aislado en la carpeta silvania/ y rutas creadas por ti dentro de tu propio Google Drive.",
        "Validación de identidad por usuario y petición de confirmación antes de enviar correos o invitar a eventos.",
      ],
      notes: "En seguridad y privacidad seguimos un principio estricto de privilegios mínimos en Google OAuth. En producción pública, el agente opera únicamente sobre la carpeta silvania que él mismo crea en tu Drive y las citas o envíos que tú ordenas, sin leer tu bandeja de Gmail ni archivos previos.",
    },
    {
      title: "De charla gratuita a oficina conectada en 30 segundos",
      subtitle: "Empieza sin riesgos y escala capacidades según tu momento operativo",
      layout: "two_column",
      bullets: [
        "Modo Free conversacional: habla en Telegram desde el segundo uno sin conectar permisos.",
        "Comando /auth: vincula tu cuenta Google en 30 segundos con permisos mínimos de producción.",
        "CoreAgent Office: voz bidireccional (Álvaro o Lucía), OCR, Web Research, Drive, Docs y Calendar.",
        "Prompts vivos en Drive: guarda tus reglas .md en silvania/prompts/ y recárgalas con /start.",
        "Nivel Pro Negocio: conecta WhatsApp Jefe, WhatsApp Setter y Widget Web 24/7.",
        "Control directo: cambia voz (/voz), reinicia memoria (/clear) o consulta niveles (/plan).",
      ],
      notes: "Nuestra arquitectura modula la entrada sin fricción en tres niveles progresivos: puedes probar la inteligencia conversacional sin conectar cuentas, activar tu oficina ejecutiva completa con CoreAgent al vincular Google Workspace mediante slash auth, o escalar con Pro para captar y agendar clientes automáticamente en WhatsApp y tu web.",
    },
    {
      title: "Organización viva: carpetas, subcarpetas y documentos en su sitio",
      subtitle: "Pídelo por voz o texto y cada entregable se guarda en la subcarpeta exacta",
      bullets: [
        "Creación inteligente de carpetas y subcarpetas jerárquicas evitando duplicados en Drive.",
        "Generación directa de PDFs ejecutivos, Word (.docx), Google Docs, PowerPoint (.pptx) y Google Slides dentro de la subcarpeta que indiques.",
        "Investigación web en tiempo real convertida al instante en informe listo para entregar a cliente.",
        "Lectura OCR de imágenes, tickets, contratos o PDFs enviados al chat para extraer datos y tabularlos.",
      ],
      notes: "Cada documento o presupuesto nace ordenado dentro de tu entorno de trabajo digital. Desde una sola instrucción, incluso por nota de voz, el agente crea subcarpetas por cliente y guarda allí cada hoja de cálculo, factura, informe o PDF maquetado sin dejar archivos dispersos.",
    },
    {
      title: "Inteligencia por sector: presupuestos, facturas y CRM reales",
      subtitle: "Adapta columnas, observaciones, impuestos y plantillas a tu actividad",
      table: {
        headers: ["Vertical B2B / Servicios", "Flujo operativo en Workspace", "Fiscalidad y cálculo"],
        rows: [
          ["Consultorías y Agencias", "Propuestas Setup/Mensual, PDF y Slides en subcarpeta", "Base + IVA 21 % automático"],
          ["Despachos y Asesorías", "Expedientes, facturas ordinarias/proforma y CRM Sheets", "IVA o rectificativas adaptadas"],
          ["Clínicas y Salud", "Actos clínicos, historia/observaciones y citas", "Exención IVA Art. 20.1.3º LIVA"],
          ["Reformas y Oficios", "Gremios, partidas y visita técnica en Calendar", "IVA configurable por partida"],
        ],
      },
      notes: "El motor de documentos adapta impuestos, partidas y formato según tu sector, ya sea una consultora B2B, una asesoría, un taller o una clínica dental con exención sanitaria. Todo queda calculado con precisión y listo para enviar en PDF en segundos.",
    },
    {
      title: "Plan Pro: WhatsApp Jefe, Setter IA y Widget Web 24/7",
      subtitle: "Atiende y agenda clientes automáticamente mientras diriges todo desde el móvil",
      layout: "two_column",
      bullets: [
        "WhatsApp Jefe (/whatsapp jefe): ejecuta CoreAgent desde tu propio WhatsApp personal por voz o texto.",
        "Widget Web 24/7 (/widget): asistente conversacional con voz y chat adaptado a tu negocio.",
        "Agenda fiable sin solapes: consulta huecos libres reales en Calendar y envía enlace de Google Meet.",
        "CRM automático en Sheets: guarda canal de origen, estado y columna Observaciones en cada lead.",
        "Modo HITL o Autónomo: aprueba respuestas en 1 clic desde Telegram o automatiza según reglas.",
        "Seguridad anti-bot: freno automático y aviso al fundador ante conversaciones sensibles.",
      ],
      notes: "El Setter de Silvania califica cada consulta en WhatsApp Business o en el widget web leyendo una única fuente de horarios reales directamente desde tu Google Calendar. Así propone huecos auténticos, envía invitaciones oficiales con Google Meet y actualiza tu hoja de CRM al instante.",
    },
    {
      title: "Qué vamos a demostrar en directo hoy",
      subtitle: "Flujo completo de extremo a extremo sobre Google Workspace real",
      metrics: [
        { value: "1. Drive", label: "Carpeta + subcarpeta por voz" },
        { value: "2. Docs", label: "Informe PDF, Presupuesto y PPTX" },
        { value: "3. Correo", label: "gmail.send y cita Google Meet" },
        { value: "4. Pro", label: "Widget Web + WhatsApp Jefe" },
      ],
      bullets: [
        "Verás en pantalla dividida cómo lo que dictamos por Telegram aparece al segundo en Google Drive, Calendar, Sheets y Gmail sin trucos.",
      ],
      notes: "En la demostración operativa en directo recorremos el circuito completo: desde una petición por voz en Telegram creando una carpeta de cliente y un presupuesto en PDF, hasta un visitante reservando una cita desde el widget web con confirmación inmediata en Calendar y en el CRM.",
    },
    {
      title: "Acceso Anticipado · Diagnóstico B2B con Silvania",
      subtitle: "Prueba CoreAgent sobre tu propio Google Workspace sin compromiso",
      layout: "closing",
      bullets: [
        "1. Entra en Telegram (@Silvania_Core_Agent_Bot) y pulsa /start para conversar gratis sin vincular nada.",
        "2. Ejecuta /auth para activar 7 días de CoreAgent Office en tu Drive, Calendar, Sheets y Gmail bajo permisos mínimos.",
        "3. ¿Quieres ver Pro en tu web o WhatsApp? Solicita un diagnóstico 1-a-1 de 15 min en https://silvania.ai.",
      ],
      notes: "Actualmente Silvania.ai se encuentra en fase de acceso anticipado con prueba guiada de siete días en Telegram, sin tarifas públicas cerradas. Si buscas ordenar tu operativa diaria con tu propio Google Workspace y validar el Setter en tu negocio, hablamos y lo probamos sobre un caso real tuyo.",
    },
  ],
};
