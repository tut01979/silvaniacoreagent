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
      notes: "Slide 2: Abre conectando con el dolor real de consultoras, despachos y clínicas en LinkedIn: exceso de herramientas para gestiones cotidianas.",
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
      notes: "Slide 3: Marca la diferencia frente a ChatGPT web: aquí hay ejecución real verificada dentro de tu Google Workspace.",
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
      notes: "Slide 4: Este punto responde al mayor miedo B2B en LinkedIn. Destaca que en producción no lee tu bandeja ni husmea archivos previos.",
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
      notes: "Slide 5: Explica la progresión natural sin agobiar al cliente: Free -> Office (/auth) -> Pro.",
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
      notes: "Slide 6: Remarca que no tira archivos sueltos en la raíz; ordena cada expediente por cliente y subcarpeta.",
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
      notes: "Slide 7: En el directo enfoca el ejemplo principal en consultoría/agencia o despacho, y menciona la exención sanitaria como prueba de rigor.",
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
      notes: "Slide 8: Conecta la historia del fallo corregido con Vivian: una sola fuente de horarios reales entre chat, formulario y Calendar.",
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
      notes: "Slide 9: Sirve de puente directo hacia la demo compartiendo pantalla de Telegram + Google Workspace.",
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
      notes: "Slide 10: Cierre limpio sin tarifas públicas cerradas mientras dure la fase de validación.",
    },
  ],
};
