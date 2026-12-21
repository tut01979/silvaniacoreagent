export type DocumentTemplateSector =
  | "agencia_ia"
  | "clinica_dental"
  | "reformas"
  | "taller"
  | "inmobiliaria"
  | "asesoria"
  | "servicios";

export type InvoiceDocumentType =
  | "ordinaria"
  | "proforma"
  | "rectificativa"
  | "simplificada"
  | "recurrente"
  | "exenta";

export interface SectorRGBColor {
  r: number;
  g: number;
  b: number;
}

export interface SectorSampleItem {
  unit: number;
  description: string;
  unitPrice: number;
  extraCol?: string; // Periodicidad / Pieza / Gremio / Zona / Área / Alcance
}

export interface BudgetSectorTemplateConfig {
  sector: DocumentTemplateSector;
  label: string;
  documentTitlePrefix: string; // e.g. "PRESUPUESTO", "PROFORMA"
  defaultCompany: string;
  defaultClient: string;
  defaultTaxRate: number; // 21, 10, 0
  defaultIncludeIva: boolean;
  defaultNote: string;
  columnCount: 4 | 5;
  tableHeaders: string[]; // ultima columna siempre Total/Importe (€)
  colWidths: number[];
  qtyColIndex: number;
  priceColIndex: number;
  totalColIndex: number;
  bannerColor: SectorRGBColor; // RGB 0..1
  headerColor: SectorRGBColor; // RGB 0..1
  accentRowColor: SectorRGBColor; // RGB 0..1
  metadataLabels: {
    projectLabel: string;
    referenceLabel: string;
    extraRowLeftLabel: string;
    extraRowRightLabel: string;
    defaultProject: string;
    defaultReference: string;
    defaultValidity: string;
    defaultPaymentTerms: string;
  };
  sampleItems: SectorSampleItem[];
}

export interface InvoiceTypeMetadata {
  type: InvoiceDocumentType;
  bannerTitle: string;
  defaultTaxRate?: number;
  fiscalNote?: string;
  requireClientTaxDetails: boolean;
}

const rgb = (r255: number, g255: number, b255: number): SectorRGBColor => ({
  r: r255 / 255,
  g: g255 / 255,
  b: b255 / 255,
});

export const SECTOR_TEMPLATES: Record<DocumentTemplateSector, BudgetSectorTemplateConfig> = {
  agencia_ia: {
    sector: "agencia_ia",
    label: "Agencia IA & Desarrollo Web",
    documentTitlePrefix: "PRESUPUESTO DE SERVICIOS IA",
    defaultCompany: "SILVANIA AI",
    defaultClient: "[Nombre de Empresa / Cliente]",
    defaultTaxRate: 21,
    defaultIncludeIva: true,
    defaultNote: "Condiciones: Setup inicial al aceptar; cuota de mantenimiento mensual con soporte SLA e infraestructura cloud/IA.",
    columnCount: 5,
    tableHeaders: ["SERVICIO / ENTREGABLE", "MODALIDAD", "CANT. / HORAS", "TARIFA (€)", "TOTAL (€)"],
    colWidths: [285, 135, 110, 195, 160],
    qtyColIndex: 2,
    priceColIndex: 3,
    totalColIndex: 4,
    bannerColor: rgb(15, 23, 42),
    headerColor: rgb(30, 41, 59),
    accentRowColor: rgb(224, 242, 254),
    metadataLabels: {
      projectLabel: "PROYECTO:",
      referenceLabel: "ALCANCE:",
      extraRowLeftLabel: "VALIDEZ:",
      extraRowRightLabel: "FORMA DE PAGO:",
      defaultProject: "Plataforma Web & Automatización IA",
      defaultReference: "Implementación + Mantenimiento",
      defaultValidity: "15 días naturales",
      defaultPaymentTerms: "50% inicio / Cuota mensual",
    },
    sampleItems: [
      { unit: 1, extraCol: "Pago único (Setup)", description: "Auditoría, arquitectura e integración de Agente IA", unitPrice: 950 },
      { unit: 1, extraCol: "Mensual", description: "Mantenimiento web, actualizaciones y seguridad SSL/cloud", unitPrice: 140 },
      { unit: 1, extraCol: "Mensual", description: "Soporte evolutivo, monitorización y consumo APIs IA", unitPrice: 110 },
    ],
  },
  clinica_dental: {
    sector: "clinica_dental",
    label: "Clínica Dental / Salud",
    documentTitlePrefix: "PRESUPUESTO ODONTOLÓGICO",
    defaultCompany: "[Nombre de la Clínica Dental]",
    defaultClient: "[Nombre del Paciente]",
    defaultTaxRate: 0,
    defaultIncludeIva: false,
    defaultNote: "Nota fiscal: Servicios sanitarios exentos de IVA (Art. 20.Uno.3º Ley 37/1992). Posibilidad de financiación a medida.",
    columnCount: 5,
    tableHeaders: ["TRATAMIENTO / ACTO", "PIEZA / ARCADA", "SESIONES / UDS.", "PRECIO UNIT. (€)", "IMPORTE (€)"],
    colWidths: [285, 135, 120, 150, 155],
    qtyColIndex: 2,
    priceColIndex: 3,
    totalColIndex: 4,
    bannerColor: rgb(12, 74, 110),
    headerColor: rgb(15, 118, 110),
    accentRowColor: rgb(204, 251, 241),
    metadataLabels: {
      projectLabel: "ESPECIALISTA:",
      referenceLabel: "Nº HISTORIA:",
      extraRowLeftLabel: "VALIDEZ:",
      extraRowRightLabel: "FINANCIACIÓN:",
      defaultProject: "Dr./Dra. [Especialista]",
      defaultReference: "[Pendiente / HC-001]",
      defaultValidity: "30 días naturales",
      defaultPaymentTerms: "Por fases / Cuotas sin intereses",
    },
    sampleItems: [
      { unit: 1, extraCol: "General", description: "Estudio diagnóstico, radiografía panorámica y plan de tratamiento", unitPrice: 60 },
      { unit: 1, extraCol: "Arcada sup./inf.", description: "Higiene bucodental completa con ultrasonidos y pulido", unitPrice: 65 },
      { unit: 2, extraCol: "Piezas 16, 26", description: "Obturación estética (empaste composite)", unitPrice: 75 },
    ],
  },
  reformas: {
    sector: "reformas",
    label: "Reformas, Obras e Interiorismo",
    documentTitlePrefix: "PRESUPUESTO DE OBRA / REFORMA",
    defaultCompany: "[Empresa de Reformas]",
    defaultClient: "[Nombre del Cliente]",
    defaultTaxRate: 10,
    defaultIncludeIva: true,
    defaultNote: "Nota: IVA reducido del 10% aplicable en reformas de vivienda habitual (21% en locales/obra nueva). Mediciones orientativas.",
    columnCount: 5,
    tableHeaders: ["CAPÍTULO / GREMIO", "DESCRIPCIÓN DE PARTIDA", "MEDICIÓN", "PRECIO UNIT. (€)", "TOTAL (€)"],
    colWidths: [155, 290, 110, 145, 155],
    qtyColIndex: 2,
    priceColIndex: 3,
    totalColIndex: 4,
    bannerColor: rgb(31, 41, 55),
    headerColor: rgb(55, 65, 81),
    accentRowColor: rgb(254, 243, 199),
    metadataLabels: {
      projectLabel: "DIRECCIÓN OBRA:",
      referenceLabel: "PLAZO ESTIMADO:",
      extraRowLeftLabel: "VALIDEZ:",
      extraRowRightLabel: "HITOS DE PAGO:",
      defaultProject: "[Dirección del inmueble]",
      defaultReference: "3–4 semanas aprox.",
      defaultValidity: "30 días",
      defaultPaymentTerms: "40% inicio / 40% ejecución / 20% fin",
    },
    sampleItems: [
      { unit: 1, extraCol: "Albañilería", description: "Demolición, desescombro y preparación de paramentos", unitPrice: 680 },
      { unit: 18, extraCol: "Alicatado (m²)", description: "Suministro y colocación de pavimento/revestimiento porcelánico", unitPrice: 48 },
      { unit: 1, extraCol: "Fontanería", description: "Renovación de tomas de agua fría/caliente y desagües", unitPrice: 540 },
    ],
  },
  taller: {
    sector: "taller",
    label: "Taller Mecánico",
    documentTitlePrefix: "PROFORMA",
    defaultCompany: "[Nombre del Taller]",
    defaultClient: "[Nombre del Cliente]",
    defaultTaxRate: 21,
    defaultIncludeIva: false,
    defaultNote: "Nota: Esta proforma no incluye IVA. Presupuesto sujeto a verificación técnica en taller.",
    columnCount: 4,
    tableHeaders: ["UNIDAD", "DESCRIPCION", "PRECIO UNIT. (€)", "TOTAL (€)"],
    colWidths: [130, 310, 165, 170],
    qtyColIndex: 0,
    priceColIndex: 2,
    totalColIndex: 3,
    bannerColor: rgb(26, 54, 93),
    headerColor: rgb(45, 55, 72),
    accentRowColor: rgb(219, 234, 254),
    metadataLabels: {
      projectLabel: "VEHICULO:",
      referenceLabel: "MATRICULA:",
      extraRowLeftLabel: "TELEFONO:",
      extraRowRightLabel: "KM:",
      defaultProject: "[Marca / Modelo]",
      defaultReference: "[Matrícula]",
      defaultValidity: "[Teléfono]",
      defaultPaymentTerms: "[N/D]",
    },
    sampleItems: [
      { unit: 1, description: "Diagnosis electrónica y comprobación mecánica inicial", unitPrice: 60 },
      { unit: 1, description: "Revisión técnica de sistemas y niveles", unitPrice: 90 },
      { unit: 1, description: "Mano de obra especializada (estimación inicial)", unitPrice: 120 },
    ],
  },
  inmobiliaria: {
    sector: "inmobiliaria",
    label: "Inmobiliaria y Gestión de Activos",
    documentTitlePrefix: "PROPUESTA DE HONORARIOS",
    defaultCompany: "[Agencia Inmobiliaria]",
    defaultClient: "[Propietario / Cliente]",
    defaultTaxRate: 21,
    defaultIncludeIva: true,
    defaultNote: "Honorarios sujetos al 21% de IVA vigente; devengables según contrato de encargo o firma en notaría.",
    columnCount: 5,
    tableHeaders: ["SERVICIO / GESTIÓN", "INMUEBLE / REF.", "UDS.", "IMPORTE BASE (€)", "TOTAL (€)"],
    colWidths: [275, 155, 95, 150, 155],
    qtyColIndex: 2,
    priceColIndex: 3,
    totalColIndex: 4,
    bannerColor: rgb(30, 58, 138),
    headerColor: rgb(51, 65, 85),
    accentRowColor: rgb(224, 231, 255),
    metadataLabels: {
      projectLabel: "INMUEBLE / REF.:",
      referenceLabel: "OPERACIÓN:",
      extraRowLeftLabel: "VALIDEZ:",
      extraRowRightLabel: "CONDICIONES:",
      defaultProject: "[Dirección / Ref. catastral]",
      defaultReference: "Compraventa / Alquiler",
      defaultValidity: "30 días",
      defaultPaymentTerms: "A firma / Formalización",
    },
    sampleItems: [
      { unit: 1, extraCol: "Comercialización", description: "Reportaje fotográfico profesional, tour y publicación en portales", unitPrice: 250 },
      { unit: 1, extraCol: "Intermediación", description: "Gestión de visitas, negociación, arras y acompañamiento notarial", unitPrice: 1800 },
    ],
  },
  asesoria: {
    sector: "asesoria",
    label: "Asesoría, Legal y Consultoría",
    documentTitlePrefix: "PROPUESTA DE HONORARIOS",
    defaultCompany: "[Asesoría / Despacho]",
    defaultClient: "[Nombre / Razón Social]",
    defaultTaxRate: 21,
    defaultIncludeIva: true,
    defaultNote: "Honorarios profesionales (+21% IVA; aplicar retención IRPF si corresponde). Suplidos oficiales se facturan aparte.",
    columnCount: 5,
    tableHeaders: ["SERVICIO / ACTUACIÓN", "ÁREA", "UDS. / MESES", "HONORARIOS (€)", "TOTAL (€)"],
    colWidths: [290, 130, 115, 145, 155],
    qtyColIndex: 2,
    priceColIndex: 3,
    totalColIndex: 4,
    bannerColor: rgb(23, 37, 84),
    headerColor: rgb(49, 46, 129),
    accentRowColor: rgb(224, 231, 255),
    metadataLabels: {
      projectLabel: "ASUNTO / EXP.:",
      referenceLabel: "NIF / CIF:",
      extraRowLeftLabel: "VALIDEZ:",
      extraRowRightLabel: "FORMA DE PAGO:",
      defaultProject: "Asesoramiento Fiscal y Contable",
      defaultReference: "[NIF/CIF Cliente]",
      defaultValidity: "15 días",
      defaultPaymentTerms: "Domiciliación / Transferencia",
    },
    sampleItems: [
      { unit: 1, extraCol: "Fiscal / Contable", description: "Igualá mensual de contabilidad y presentación de modelos trimestrales", unitPrice: 180 },
      { unit: 1, extraCol: "Laboral", description: "Gestión de nóminas y seguros sociales", unitPrice: 90 },
    ],
  },
  servicios: {
    sector: "servicios",
    label: "Servicios Profesionales",
    documentTitlePrefix: "PRESUPUESTO",
    defaultCompany: "[Tu Empresa / Marca]",
    defaultClient: "[Nombre del Cliente]",
    defaultTaxRate: 21,
    defaultIncludeIva: true,
    defaultNote: "Presupuesto válido durante el plazo indicado. Impuestos detallados según legislación vigente.",
    columnCount: 5,
    tableHeaders: ["CONCEPTO / ENTREGABLE", "DETALLE / ALCANCE", "CANTIDAD", "PRECIO UNIT. (€)", "TOTAL (€)"],
    colWidths: [280, 150, 110, 145, 155],
    qtyColIndex: 2,
    priceColIndex: 3,
    totalColIndex: 4,
    bannerColor: rgb(26, 54, 93),
    headerColor: rgb(45, 55, 72),
    accentRowColor: rgb(219, 234, 254),
    metadataLabels: {
      projectLabel: "PROYECTO:",
      referenceLabel: "REFERENCIA:",
      extraRowLeftLabel: "VALIDEZ:",
      extraRowRightLabel: "FORMA DE PAGO:",
      defaultProject: "[Nombre del Proyecto]",
      defaultReference: "[Ref. Interna]",
      defaultValidity: "15 días",
      defaultPaymentTerms: "Transferencia bancaria",
    },
    sampleItems: [
      { unit: 1, extraCol: "Servicio", description: "Prestación de servicio principal", unitPrice: 350 },
      { unit: 1, extraCol: "Soporte", description: "Seguimiento y entregables complementarios", unitPrice: 150 },
    ],
  },
};

export const INVOICE_TYPES: Record<InvoiceDocumentType, InvoiceTypeMetadata> = {
  ordinaria: {
    type: "ordinaria",
    bannerTitle: "FACTURA",
    requireClientTaxDetails: true,
  },
  proforma: {
    type: "proforma",
    bannerTitle: "FACTURA PROFORMA",
    fiscalNote: "Nota: Factura proforma meramente informativa. No tiene validez fiscal como factura definitiva.",
    requireClientTaxDetails: true,
  },
  rectificativa: {
    type: "rectificativa",
    bannerTitle: "FACTURA RECTIFICATIVA",
    fiscalNote: "Nota: Factura rectificativa emitida conforme al Art. 15 RD 1619/2012.",
    requireClientTaxDetails: true,
  },
  simplificada: {
    type: "simplificada",
    bannerTitle: "FACTURA SIMPLIFICADA",
    fiscalNote: "Nota: Factura simplificada (Art. 7 RD 1619/2012).",
    requireClientTaxDetails: false,
  },
  recurrente: {
    type: "recurrente",
    bannerTitle: "FACTURA DE SUSCRIPCIÓN / MANTENIMIENTO",
    fiscalNote: "Nota: Facturación periódica recurrente de servicio.",
    requireClientTaxDetails: true,
  },
  exenta: {
    type: "exenta",
    bannerTitle: "FACTURA (EXENTA DE IVA)",
    defaultTaxRate: 0,
    fiscalNote: "Nota fiscal: Operación exenta de IVA conforme al Art. 20 Ley 37/1992.",
    requireClientTaxDetails: true,
  },
};

const SECTOR_ALIASES: Array<{ sector: DocumentTemplateSector; re: RegExp }> = [
  {
    sector: "agencia_ia",
    re: /\b(agencia\s+ia|plataforma\s+ia|inteligencia\s+artificial|agente[s]?\s+ia|mantenimiento\s+web|desarrollo\s+web|chatbot|automatizaci[oó]n|saas|landing|setter|software|app\s+web)\b/i,
  },
  {
    sector: "clinica_dental",
    re: /\b(cl[ií]nica\s+dental|dental|odontolog[ií]a|dentista|ortodoncia|implante[s]?|endodoncia|periodoncia|est[eé]tica\s+dental|higiene\s+bucal|salud|cl[ií]nica\s+m[eé]dica|fisioterapia)\b/i,
  },
  {
    sector: "reformas",
    re: /\b(reforma[s]?|construcci[oó]n|(?<!mano\s+de\s+)obra[s]?|interiorismo|alba[ñn]iler[ií]a|fontaner[ií]a|electricidad|alicatado|pintura|carpinter[ií]a|pladur|cocina|ba[ñn]o|rehabilitaci[oó]n\s+vivienda)\b/i,
  },
  {
    sector: "taller",
    re: /\b(taller|mec[aá]nico|veh[ií]culo|moto|scooter|coche|matr[ií]cula|kilometraje|neum[aá]tico|horquilla|frenos|aceite|revisi[oó]n\s+veh[ií]culo|carrocer[ií]a|chapa)\b/i,
  },
  {
    sector: "inmobiliaria",
    re: /\b(inmobiliaria|real\s+estate|alquiler|compraventa|piso|chalet|vivienda|catastro|honorarios\s+inmobiliarios|arras)\b/i,
  },
  {
    sector: "asesoria",
    re: /\b(asesor[ií]a|gestor[ií]a|abogado[s]?|despacho|consultor[ií]a\s+fiscal|n[oó]minas|contabilidad|mercantil|jur[ií]dic[oa])\b/i,
  },
  {
    sector: "agencia_ia",
    re: /\bsilvania\b/i,
  },
];

export function resolveDocumentSector(params: {
  explicitSector?: string;
  requestHint?: string;
  profileSector?: string;
  hasVehicleSignals?: boolean;
}): DocumentTemplateSector {
  const cleanExplicit = String(params.explicitSector || "")
    .toLowerCase()
    .trim()
    .replace(/[\s-]+/g, "_");
  if (cleanExplicit && cleanExplicit in SECTOR_TEMPLATES) {
    return cleanExplicit as DocumentTemplateSector;
  }

  // Si explícitamente pasan matrícula/vehículo/km, respetar Taller para retrocompatibilidad
  if (params.hasVehicleSignals) {
    return "taller";
  }

  const hint = String(params.requestHint || "");
  for (const rule of SECTOR_ALIASES) {
    if (rule.re.test(hint)) return rule.sector;
  }

  const prof = String(params.profileSector || "");
  for (const rule of SECTOR_ALIASES) {
    if (rule.re.test(prof)) return rule.sector;
  }

  return "servicios";
}

export function resolveInvoiceType(params: {
  explicitType?: string;
  requestHint?: string;
  sector?: DocumentTemplateSector;
}): InvoiceDocumentType {
  const clean = String(params.explicitType || "")
    .toLowerCase()
    .trim()
    .replace(/[\s-]+/g, "_");
  if (clean && clean in INVOICE_TYPES) {
    return clean as InvoiceDocumentType;
  }
  const hint = String(params.requestHint || "").toLowerCase();
  if (/\bproforma\b/.test(hint)) return "proforma";
  if (/\b(rectificativa|abono|devoluci[oó]n)\b/.test(hint)) return "rectificativa";
  if (/\b(simplificada|ticket)\b/.test(hint)) return "simplificada";
  if (/\b(recurrente|suscripci[oó]n|cuota\s+mensual|mensualidad)\b/.test(hint)) return "recurrente";
  if (/\b(exenta|sin\s+iva|art\.?\s*20)\b/.test(hint) || params.sector === "clinica_dental") {
    return "exenta";
  }
  return "ordinaria";
}

export function getDocumentTemplatesCatalogSummary(): string {
  return Object.values(SECTOR_TEMPLATES)
    .map(t => `- \`${t.sector}\` (${t.label}): ${t.tableHeaders.join(" | ")}`)
    .join("\n");
}
