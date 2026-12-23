(function () {
  var SUPPORTED = ["es", "en", "fr", "de"];
  var STORAGE_KEY = "silvania_lang";

  var WA_MESSAGES = {
    hub: {
      es: "Hola, vengo de silvania.ai y quiero información sobre CoreAgent",
      en: "Hi, I come from silvania.ai and would like information about CoreAgent",
      fr: "Bonjour, je viens de silvania.ai et je souhaite des informations sur CoreAgent",
      de: "Hallo, ich komme von silvania.ai und möchte Informationen zu CoreAgent"
    },
    core: {
      es: "Hola, quiero probar Silvania CoreAgent",
      en: "Hi, I would like to try Silvania CoreAgent",
      fr: "Bonjour, je souhaite essayer Silvania CoreAgent",
      de: "Hallo, ich möchte Silvania CoreAgent testen"
    },
    marketing: {
      es: "Hola, quiero acceso anticipado a Marketing Studio",
      en: "Hi, I would like early access to Marketing Studio",
      fr: "Bonjour, je souhaite un accès anticipé à Marketing Studio",
      de: "Hallo, ich möchte frühen Zugang zu Marketing Studio"
    },
    asesoria: {
      es: "Hola, quiero una asesoría de implementación IA",
      en: "Hi, I would like an AI implementation consultation",
      fr: "Bonjour, je souhaite un conseil pour l'implémentation IA",
      de: "Hallo, ich möchte eine KI-Implementierungsberatung"
    }
  };

  var TRANSLATIONS = {
    en: {
      "hub.meta.title": "Silvania.ai — Digital Office of Specialized AI Agents",
      "hub.meta.desc": "Silvania.ai — Your digital office: specialized agents that empower your work, not replace it. Start with CoreAgent on Telegram, WhatsApp and Google Workspace.",
      "hub.nav.marketing": "Marketing",
      "hub.nav.eva": "Eva",
      "hub.nav.demos": "Demos",
      "hub.nav.ecosistema": "Ecosystem",
      "hub.nav.vision": "Vision",
      "hub.nav.channel": "Silvania Channel",
      "hub.nav.tryBot": '<i class="fa-brands fa-telegram"></i> Try Bot',
      "hub.hero.badge": '<i class="fa-solid fa-shield-halved"></i> Verified by Google · minimal permissions',
      "hub.hero.title": "Your digital office:<br><span>agents that empower your work</span>",
      "hub.hero.lema": "«Your digital office: specialized agents that empower your work, not replace it.»",
      "hub.hero.subtext": "Start with one agent that organizes your schedule, data and appointments. Your digital team grows with you, module by module.",
      "hub.hero.ctaCore": '<i class="fa-solid fa-bolt"></i> View CoreAgent',
      "hub.hero.ctaTg": '<i class="fa-brands fa-telegram"></i> Try on Telegram',
      "hub.hero.ctaWa": '<i class="fa-brands fa-whatsapp"></i> WhatsApp',
      "hub.hero.ctaAgents": '<i class="fa-solid fa-compass"></i> Agents',
      "hub.how30.badge": '<i class="fa-solid fa-comments"></i> In 30 seconds',
      "hub.how30.title": "How Silvania works in <span>30 seconds</span>",
      "hub.how30.sub": "No technical dashboards or setup forms: teach your agent by talking, it saves your rules in your Drive and loads them whenever it connects.",
      "hub.how30.s1.t": "1. Teach by talking",
      "hub.how30.s1.d": "Share your services, schedule, tone and indicative price ranges right in chat.",
      "hub.how30.s2.t": "2. Saved in Drive",
      "hub.how30.s2.d": "Writes and updates its prompts and config in the <code>silvania/</code> folder of your Google Drive.",
      "hub.how30.s3.t": "3. Loads on connect",
      "hub.how30.s3.d": "Each time it connects, it loads that configuration, tools and allowed skills.",
      "hub.how30.s4.t": "4. It doesn't invent prices",
      "hub.how30.s4.d": "If you haven't taught it a price, it qualifies the customer and asks you.",
      "hub.how30.note": 'Want to see it live? Try our <a href="/demos">simulated sector demos</a> (no real bookings or writes).',
      "hub.agents.heading": "Your digital office, <span>module by module</span>",
      "hub.agents.sub": "Start with daily operations in CoreAgent and add specialized capabilities at your pace, always under human control.",
      "hub.card.core.tag1": '<i class="fa-solid fa-bolt"></i> Entry Point · Active',
      "hub.card.core.tag2": '<i class="fa-solid fa-shield-halved"></i> Verified by Google · minimal permissions',
      "hub.card.core.head": "Telegram + WhatsApp + Web + Google Workspace in your chat.",
      "hub.card.core.desc": "Your operational digital office: start chatting free in conversational mode, link Google via <code>/auth</code> for Workspace tools, and scale up to business WhatsApp, 24/7 qualification &amp; Web Widget.",
      "hub.card.core.li1": '<i class="fa-solid fa-check"></i> <strong>Real Google Workspace:</strong> Calendar, Sheets (CRM, budgets &amp; formula invoices) and confirmed email sending',
      "hub.card.core.li2": '<i class="fa-solid fa-check"></i> <strong>Document creation in Drive:</strong> executive PDFs, Word (<code>.docx</code>), Docs, PPTX/Slides &amp; motion videos (app files only)',
      "hub.card.core.li3": '<i class="fa-solid fa-check"></i> <strong>Receipt reading, YouTube &amp; Web Research:</strong> invoice/PDF visual reading, YouTube search/transcripts to Drive &amp; live company research',
      "hub.card.core.li4": '<i class="fa-solid fa-check"></i> <strong>Neural voices &amp; Channels:</strong> Alvaro/Lucia voice, Drive memory, business WhatsApp &amp; Web Widget',
      "hub.card.core.btn": 'View CoreAgent &amp; tiers <i class="fa-solid fa-arrow-right"></i>',
      "hub.card.mkt.tag1": '<i class="fa-solid fa-bullhorn"></i> Growth &amp; Content',
      "hub.card.mkt.tag2": '<i class="fa-solid fa-sparkles"></i> Early Access',
      "hub.card.mkt.head": "Content and digital presence with human approval.",
      "hub.card.mkt.desc": "Drafts posts, scripts and visuals for your business and sends them for your review. Nothing is published without your one-click sign-off.",
      "hub.card.mkt.li1": '<i class="fa-solid fa-check"></i> Copy, scripts and assets tailored to your brand',
      "hub.card.mkt.li2": '<i class="fa-solid fa-check"></i> Mandatory human review before publishing',
      "hub.card.mkt.li3": '<i class="fa-solid fa-check"></i> Available via guided early access',
      "hub.card.mkt.btn": '<i class="fa-brands fa-whatsapp"></i> Request Early Access',
      "hub.card.eva.tag1": '<i class="fa-solid fa-face-smile"></i> Voice &amp; Coaching',
      "hub.card.eva.tag2": '<i class="fa-solid fa-flask"></i> In the Lab',
      "hub.card.eva.head": "AI speech and pronunciation practice.",
      "hub.card.eva.desc": "Interactive speech-practice companion in the browser for families and children, using ephemeral audio and no Google permissions. Currently in the lab (not generally available).",
      "hub.card.eva.li1": '<i class="fa-solid fa-flask"></i> Real-time phonetic practice in the browser',
      "hub.card.eva.li2": '<i class="fa-solid fa-flask"></i> Playful worlds built around family privacy',
      "hub.card.eva.li3": '<i class="fa-solid fa-flask"></i> Internal testing phase, not open to general public',
      "hub.card.eva.btn": '<i class="fa-solid fa-flask"></i> In the Lab',
      "hub.eco.tag": '<i class="fa-solid fa-network-wired"></i> Unified Architecture',
      "hub.eco.head": "One tech core. Tailored modules.",
      "hub.eco.desc": "Silvania.ai decouples artificial intelligence from closed dashboards. Each agent runs with its own privacy model, transparent permissions and specialized workflows on top of a unified execution core.",
      "hub.eco.m1": "Data Sovereignty",
      "hub.eco.m2": "Minimal Permissions",
      "hub.eco.m3": "Zero Google Access",
      "hub.vision.quote": '"Your digital office: specialized agents that empower your work, not replace it."',
      "hub.vision.sub": "Start with one agent that organizes your schedule, data and appointments. Your digital team grows with you, module by module — without blind automation or reading your private data.",
      "hub.adv.tag": '<i class="fa-solid fa-compass-drafting"></i> AI Implementation Diagnostic',
      "hub.adv.head": "Want to see which modules fit your business?",
      "hub.adv.desc": "In a short 20–30 minute session we map how to organize your schedule, clients, Sheets data and content under human control — no lock-in or hidden fees.",
      "hub.adv.ctaWa": '<i class="fa-brands fa-whatsapp"></i> Request Diagnostic on WhatsApp',
      "hub.adv.ctaTg": '<i class="fa-brands fa-telegram"></i> Try CoreAgent First',
      "hub.adv.privacy": 'By opening chat or requesting a diagnostic, we use your inquiry only to reply. See our <a href="/privacy">Privacy Policy</a>.',
      "social.tag": '<i class="fa-solid fa-satellite-dish"></i> Official Channels &amp; Community',
      "social.heading": "Connect with the Silvania.ai Ecosystem",
      "social.desc": "Follow hands-on demos, automation walkthroughs and live updates across our channels.",
      "social.tgDetail": "News &amp; Demos",
      "social.badgeOfficial": "Official",
      "social.badgeDirect": "Direct",
      "social.liDetail": "B2B Use Cases",
      "social.xDetail": "News &amp; Threads",
      "social.ytDetail": "Videos &amp; Demos",
      "social.ttDetail": "Shorts &amp; AI Tips",
      "social.fbDetail": "Digital Community",
      "footer.mkt": "Marketing Studio (Early Access)",
      "footer.eva": "Eva Agent (In the Lab)",
      "footer.adv": "AI Advisory",
      "footer.privacy": "Privacy Policy",
      "footer.terms": "Terms of Service",
      "hub.footer.copy": "&copy; 2026 Silvania.ai — Ecosystem of Intelligent Agents. Built with rigor and purpose.",
      "float.wa": '<i class="fa-brands fa-whatsapp"></i> WhatsApp',
      "widget.launcher": "🎙️ Talk to Silvania",

      "core.meta.title": "Silvania CoreAgent — Your Digital Office on Telegram & WhatsApp",
      "core.meta.desc": "Silvania CoreAgent: organize schedule, clients and data in Google Workspace from Telegram and WhatsApp with Google-verified minimal permissions.",
      "core.nav.how": "How it works",
      "core.nav.video": "Demo Video",
      "core.nav.tools": "Tools",
      "core.nav.levels": "Tiers",
      "core.nav.security": "Security",
      "core.nav.demos": "Demos",
      "core.nav.hub": '<i class="fa-solid fa-arrow-left"></i> Hub',
      "core.nav.tryTg": '<i class="fa-brands fa-telegram"></i> Try on Telegram',
      "core.hero.badge": '<i class="fa-solid fa-shield-halved"></i> Verified by Google · Minimal permissions',
      "core.hero.title": "Your digital office on <span>Telegram &amp; WhatsApp</span>",
      "core.hero.lead": "For freelancers and SMBs: your first operational agent in Google Workspace.",
      "core.hero.desc": "Organize schedule, clients, invoices in Sheets, PDF/PPTX deliverables and motion summary videos from chat. Operate Calendar, Sheets and scoped Drive without switching apps, and send Gmail messages only with your confirmation.",
      "core.hero.ctaStart": '<i class="fa-brands fa-telegram"></i> Start on Telegram',
      "core.hero.ctaWa": '<i class="fa-brands fa-whatsapp"></i> WhatsApp',
      "core.hero.ctaHow": '<i class="fa-solid fa-arrow-down"></i> How it works',
      "core.trust.pill": '<i class="fa-solid fa-shield-halved"></i> Verified by Google · Minimal permissions',
      "core.trust.stmt": "Silvania CoreAgent is verified by Google for Calendar, Sheets, assisted email sending and app-created files in Drive (minimal permissions).",
      "core.trust.sub": 'You connect via OAuth 2.0. You control what you authorize and can revoke access from your Google Account at any time. <span class="trust-links"><a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms</a></span>',
      "core.how30.badge": '<i class="fa-solid fa-comments"></i> How your agent learns',
      "core.how30.title": "Configure your agent <span>just by talking</span>",
      "core.how30.sub": "No technical dashboards: explain your business, it saves your rules in Google Drive and loads them whenever it connects.",
      "core.how30.s1.t": "1. Teach by talking",
      "core.how30.s1.d": "Share services, opening hours, tone, rules and indicative price ranges in chat.",
      "core.how30.s2.t": "2. Folder silvania/",
      "core.how30.s2.d": "Saves its prompts and setup in <code>silvania/</code> inside your own Google Drive.",
      "core.how30.s3.t": "3. Loads on connect",
      "core.how30.s3.d": "Restores its rules, tools and allowed skills to handle inquiries your way.",
      "core.how30.s4.t": "4. It doesn't invent prices",
      "core.how30.s4.d": "If you haven't taught it a price, it qualifies the customer and asks you.",
      "core.steps.head": "Real Productivity in <span>3 Steps</span>",
      "core.steps.sub": "No complex setup. Your assistant ready to work in under 2 minutes.",
      "core.step1.title": "Start free on Telegram",
      "core.step1.desc": "Open the official bot chat and send <code>/start</code>. Begin in <strong>free conversational mode</strong> to explore ideas for your business (no Workspace tools or receipt reading yet).",
      "core.step2.title": "Activate your Office with /auth",
      "core.step2.desc": "Send <code>/auth</code> when ready to connect Google OAuth 2.0 minimal permissions and start your <strong>7-day Basic / Office CoreAgent trial</strong>.",
      "core.step3.title": "Ask for what you need",
      "core.step3.desc": 'Send a voice note or text: <em>"Schedule a meeting tomorrow at 10 with David"</em> or <em>"Log this expense in my Finance sheet"</em>.',
      "core.tools.head": "Real <span>Google Workspace</span> Tools",
      "core.tools.sub": "Transparent permissions designed to protect your data sovereignty and privacy.",
      "core.t1.title": "Google Calendar",
      "core.t1.desc": "Check your daily agenda and create events or appointments with reminders directly via voice or text.",
      "core.t1.perm": "Access: Calendar events",
      "core.t2.title": "Google Sheets",
      "core.t2.desc": "Log revenue, expenses, client lists or convert an invoice/receipt photo directly into a formatted Google Sheets table.",
      "core.t2.perm": "Access: Spreadsheets",
      "core.t3.title": "Scoped Google Drive",
      "core.t3.desc": "Generate executive PDFs, Google Docs, Word (.docx), PPTX/Slides decks or convert digital PDFs safely (only files created or opened by the app).",
      "core.t3.perm": "Access: App-created files only",
      "core.t4.title": "Assisted Email Sending",
      "core.t4.desc": "Dictate an email draft and ask Silvania to send it from your Gmail strictly after your confirmation.",
      "core.t4.perm": "Access: Confirmed sending only",
      "core.t5.title": "YouTube, Docs Reading &amp; Web Research",
      "core.t5.desc": "Extracts data from photos and PDFs, searches and saves YouTube transcripts to Drive, and runs live web research with Alvaro/Lucia voices.",
      "core.t5.perm": "Vision + Neural Voice + Research",
      "core.t6.title": "Deliverables, WhatsApp &amp; Web 24/7",
      "core.t6.desc": "Generates PDFs, PPTX and motion videos, and handles leads via business WhatsApp and Web Widget synced with Calendar.",
      "core.t6.perm": "Pro Business + Supervised Marketing",
      "core.levels.head": "Access Tiers: <span>grow at your own pace</span>",
      "core.levels.sub": "Validation phase with no public pricing or online checkout yet. Start chatting free and unlock Workspace, WhatsApp or Marketing only as needed.",
      "core.lvl0.pill": "Tier 0 · Always Free",
      "core.lvl0.title": "Free · Conversational",
      "core.lvl0.sub": "Chat freely with Silvania on Telegram without linking Google or commitments.",
      "core.lvl0.li1": '<i class="fa-solid fa-check"></i> Smart conversational Q&amp;A about your business &amp; Silvania',
      "core.lvl0.li2": '<i class="fa-solid fa-check"></i> Step-by-step plan guidance and instant <code>/auth</code> link',
      "core.lvl0.li3": '<i class="fa-solid fa-minus"></i> No Google Workspace tools, invoice reading, WhatsApp or Web Widget',
      "core.lvl0.cta": '<i class="fa-brands fa-telegram"></i> Chat free on Telegram',
      "core.lvl1.pill": "7 days free when linking Google",
      "core.lvl1.title": "Basic / Office",
      "core.lvl1.sub": "Your full executive assistant inside Telegram &amp; Google Workspace.",
      "core.lvl1.li1": '<i class="fa-solid fa-check"></i> App-scoped Drive, Calendar, Sheets &amp; confirmed Gmail sending',
      "core.lvl1.li2": '<i class="fa-solid fa-check"></i> Docs (PDF, Word, PPTX), invoice reading, YouTube, Research &amp; Voice',
      "core.lvl1.li3": '<i class="fa-solid fa-minus"></i> Excludes 24/7 Business WhatsApp &amp; Web Widget',
      "core.lvl1.cta": '<i class="fa-solid fa-key"></i> Try 7 days by linking Google',
      "core.lvl2.pill": "In Validation · SMBs",
      "core.lvl2.title": "Pro · Business &amp; Channels",
      "core.lvl2.sub": "Everything in Basic / Office plus 24/7 multi-channel lead capture.",
      "core.lvl2.li1": '<i class="fa-solid fa-check"></i> Full CoreAgent + business WhatsApp linked via Telegram (<code>/whatsapp</code>)',
      "core.lvl2.li2": '<i class="fa-solid fa-check"></i> Owner mobile mode to operate right from your WhatsApp',
      "core.lvl2.li3": '<i class="fa-solid fa-check"></i> 24/7 lead qualification (supervised or automated) + Web Widget',
      "core.lvl2.cta": '<i class="fa-solid fa-layer-group"></i> View Simulated Demos',
      "core.lvl3.pill": "Early Access · Supervised",
      "core.lvl3.title": "Premium · + Marketing",
      "core.lvl3.sub": "Digital office + channels + 1-click human-approved content studio.",
      "core.lvl3.li1": '<i class="fa-solid fa-check"></i> Everything in Basic / Office and Pro Business',
      "core.lvl3.li2": '<i class="fa-solid fa-check"></i> Silvania Marketing Studio (<code>/marketing</code>): videos, scripts &amp; posts',
      "core.lvl3.li3": '<i class="fa-solid fa-check"></i> Visual Drive bank &amp; publishing always with human review',
      "core.lvl3.cta": '<i class="fa-brands fa-whatsapp"></i> Request guided access',
      "core.sec.title": "Security &amp; Privacy by Design",
      "core.sec.desc": "Silvania CoreAgent is verified by Google and operates under strict Principle of Least Privilege via official OAuth 2.0.",
      "core.sec.li1": '<i class="fa-solid fa-check"></i> <strong>YES</strong> manages Calendar events and Sheets under your explicit instruction.',
      "core.sec.li2": '<i class="fa-solid fa-check"></i> <strong>YES</strong> stores only app-created files in Drive (never touches the rest).',
      "core.sec.li3": '<i class="fa-solid fa-check"></i> <strong>YES</strong> sends emails only after your confirmation.',
      "core.sec.li4": '<i class="fa-solid fa-xmark"></i> <strong>NO</strong> reading your emails or accessing your Gmail inbox.',
      "core.sec.li5": '<i class="fa-solid fa-xmark"></i> <strong>NO</strong> access to the rest of your personal files in Google Drive.',
      "core.sec.li6": '<i class="fa-solid fa-check"></i> <strong>Instant revocation:</strong> Disconnect anytime from your Google Account security settings.',
      "core.vid.badge": '<i class="fa-solid fa-circle-play"></i> Interactive Live Demo',
      "core.vid.head": 'Silvania CoreAgent <span style="background: linear-gradient(135deg, #10b981, #6366f1); -webkit-background-clip: text; -webkit-text-fill-color: transparent;">in Real Action</span>',
      "core.vid.sub": "Step-by-step walkthrough across 16 operational use cases: Google Workspace, web research, visual reading and document analysis. <strong>Click any chapter to jump right to it.</strong>",
      "core.vid.restart": '<i class="fa-solid fa-arrow-rotate-left"></i> Restart video',
      "core.vid.chapHeader": '<i class="fa-solid fa-list-ul" style="color: #10b981;"></i> Demo Chapters',
      "core.vid.chapCount": "16 use cases",
      "core.vid.jumpTop": '<i class="fa-solid fa-arrow-up"></i> Watch video player',
      "core.brain.pill": '<i class="fa-solid fa-check-double"></i> Execution on Request',
      "core.brain.head": "Your operational back-office in <span>Google Workspace</span>",
      "core.brain.quote": "«We don't ask for another workspace. We work where you already are: chat and Google.»",
      "core.brain.desc": "Silvania CoreAgent turns voice notes or texts into real actions inside the tools you already use. No extra dashboards to learn: ask in chat and it runs on your account under your permissions.",
      "core.brain.li1": '<i class="fa-solid fa-check"></i> <strong>Voice, text, photos &amp; docs:</strong> Turn a receipt photo into a Sheet or request a PDF, slide deck or motion summary video right from chat.',
      "core.brain.li2": '<i class="fa-solid fa-check"></i> <strong>Inside your Google Workspace:</strong> Events, sheets and folders live in your own account.',
      "core.brain.li3": '<i class="fa-solid fa-check"></i> <strong>Always under human control:</strong> Sensitive actions like sending an email require your confirmation.',
      "core.brain.cta": '<i class="fa-brands fa-telegram"></i> Try Silvania CoreAgent',
      "core.brain.badgeTitle": "CoreAgent Active",
      "core.faq.head": "Frequently Asked <span>Questions</span>",
      "core.faq.sub": "Honest answers on workflow, permissions and early access.",
      "core.faq.q1": "How does it connect to my Google account?",
      "core.faq.a1": "It uses Google's official OAuth 2.0 flow. Type <code>/auth</code> in the bot, open Google's secure consent screen, and choose the permissions to grant.",
      "core.faq.q2": "Can Silvania read all my emails or full Drive?",
      "core.faq.a2": "No. In public production, CoreAgent only uses <code>gmail.send</code> (sending on your confirmation, never reading your inbox) and <code>drive.file</code> (only files created or opened by the app).",
      "core.faq.q3": "Can I use it for appointments, client sheets and SMB WhatsApp?",
      "core.faq.a3": "Yes. CoreAgent organizes Calendar slots, converts invoice photos into Sheets, creates PDFs, slide decks (.pptx/Slides) or short motion summary videos, and supports Telegram/WhatsApp reception under human control.",
      "core.faq.q4": "How do I start testing and what does each tier include?",
      "core.faq.a4": 'Start on Telegram with <code>/start</code> in free conversational mode, then get 7 days free when linking your Google account for Basic / Office. Explore our <a href="/demo" style="color: #38bdf8; text-decoration: underline;">sector demos</a> or <a href="https://wa.me/34617524809?text=Hola%2C%20quiero%20una%20asesor%C3%ADa%20de%20implementaci%C3%B3n%20IA" data-wa-kind="asesoria" target="_blank" rel="noopener noreferrer" style="color: #25D366; text-decoration: underline;">message us on WhatsApp</a>.',
      "core.faq.q5": "Can I disconnect my account at any time?",
      "core.faq.a5": "Yes. You can unlink your account via the bot or revoke access in one click from your Google Account security page.",
      "core.bot.head": "Start with schedule, data and bookings. Your team grows module by module.",
      "core.bot.sub": "Built for SMBs and freelancers who want real results in Google Workspace without losing human oversight.",
      "core.bot.diag": '<i class="fa-solid fa-calendar-check"></i> Request AI Diagnostic',
      "core.bot.privacy": 'By opening chat or requesting a diagnostic, we use your inquiry only to reply. See our <a href="/privacy">Privacy Policy</a>.',
      "core.footer.copy": "&copy; 2026 Silvania.ai — All rights reserved. Modular AI Agent Architecture."
    },

    fr: {
      "hub.meta.title": "Silvania.ai — Votre bureau numérique d'agents IA spécialisés",
      "hub.meta.desc": "Silvania.ai — Votre bureau numérique : des agents spécialisés qui amplifient votre travail sans le remplacer. Commencez avec CoreAgent sur Telegram, WhatsApp et Google Workspace.",
      "hub.nav.marketing": "Marketing",
      "hub.nav.eva": "Eva",
      "hub.nav.demos": "Démos",
      "hub.nav.ecosistema": "Écosystème",
      "hub.nav.vision": "Vision",
      "hub.nav.channel": "Chaîne Silvania",
      "hub.nav.tryBot": '<i class="fa-brands fa-telegram"></i> Tester le Bot',
      "hub.hero.badge": '<i class="fa-solid fa-shield-halved"></i> Vérifié par Google · autorisations minimales',
      "hub.hero.title": "Votre bureau numérique :<br><span>des agents qui amplifient votre travail</span>",
      "hub.hero.lema": "« Votre bureau numérique : des agents spécialisés qui amplifient votre travail sans le remplacer. »",
      "hub.hero.subtext": "Vous commencez avec un agent qui organise votre agenda, vos données et vos rendez-vous. L'équipe numérique grandit avec vous, module par module.",
      "hub.hero.ctaCore": '<i class="fa-solid fa-bolt"></i> Voir CoreAgent',
      "hub.hero.ctaTg": '<i class="fa-brands fa-telegram"></i> Tester sur Telegram',
      "hub.hero.ctaWa": '<i class="fa-brands fa-whatsapp"></i> WhatsApp',
      "hub.hero.ctaAgents": '<i class="fa-solid fa-compass"></i> Agents',
      "hub.how30.badge": '<i class="fa-solid fa-comments"></i> En 30 secondes',
      "hub.how30.title": "Silvania en <span>30 secondes</span>",
      "hub.how30.sub": "Sans panneau technique : vous formez votre agent à l'oral ou par écrit, il enregistre vos règles dans Drive et les applique à chaque connexion.",
      "hub.how30.s1.t": "1. Formez en parlant",
      "hub.how30.s1.d": "Indiquez services, horaires, ton et fourchettes de prix directement dans le chat.",
      "hub.how30.s2.t": "2. Sauvegardé dans Drive",
      "hub.how30.s2.d": "Crée et met à jour ses règles dans le dossier <code>silvania/</code> de votre Google Drive.",
      "hub.how30.s3.t": "3. Chargé au démarrage",
      "hub.how30.s3.d": "À chaque connexion, il recharge sa configuration, ses outils et compétences autorisées.",
      "hub.how30.s4.t": "4. Aucun tarif inventé",
      "hub.how30.s4.d": "Si vous ne lui avez pas appris un prix, il qualifie le client et vous consulte.",
      "hub.how30.note": 'Envie de tester ? Essayez nos <a href="/demos">démos sectorielles simulées</a> (aucun vrai rendez-vous).',
      "hub.agents.heading": "Votre bureau numérique, <span>module par module</span>",
      "hub.agents.sub": "Commencez par la gestion quotidienne avec CoreAgent et ajoutez des modules spécialisés à votre rythme, toujours sous contrôle humain.",
      "hub.card.core.tag1": '<i class="fa-solid fa-bolt"></i> Porte d\'entrée · Actif',
      "hub.card.core.tag2": '<i class="fa-solid fa-shield-halved"></i> Vérifié par Google · droits minimaux',
      "hub.card.core.head": "Telegram + WhatsApp + Web + Google Workspace dans votre chat.",
      "hub.card.core.desc": "Votre bureau numérique : discutez gratuitement en mode Free, connectez Google avec <code>/auth</code> pour Workspace, et passez au WhatsApp d'entreprise, qualification 24/7 et Widget Web.",
      "hub.card.core.li1": '<i class="fa-solid fa-check"></i> <strong>Vrai Google Workspace :</strong> Calendar, Sheets (CRM, devis et factures à formules) et envoi Gmail confirmé',
      "hub.card.core.li2": '<i class="fa-solid fa-check"></i> <strong>Création de documents Drive :</strong> PDF, Word (<code>.docx</code>), Docs, PPTX/Slides et vidéos motion (fichiers de l\'app uniquement)',
      "hub.card.core.li3": '<i class="fa-solid fa-check"></i> <strong>Lecture de factures, YouTube &amp; Web :</strong> analyse photo/PDF, transcription YouTube vers Drive et veille web',
      "hub.card.core.li4": '<i class="fa-solid fa-check"></i> <strong>Voix neurales &amp; Canaux :</strong> Álvaro/Lucía, mémoire Drive, WhatsApp pro et Widget web',
      "hub.card.core.btn": 'Voir CoreAgent &amp; niveaux <i class="fa-solid fa-arrow-right"></i>',
      "hub.card.mkt.tag1": '<i class="fa-solid fa-bullhorn"></i> Croissance &amp; Contenu',
      "hub.card.mkt.tag2": '<i class="fa-solid fa-sparkles"></i> Accès anticipé',
      "hub.card.mkt.head": "Contenus et visibilité avec validation humaine.",
      "hub.card.mkt.desc": "Prépare des brouillons, scripts et visuels pour votre activité et vous les envoie pour validation. Rien n'est publié sans votre accord en un clic.",
      "hub.card.mkt.li1": '<i class="fa-solid fa-check"></i> Textes, scripts et formats adaptés à votre marque',
      "hub.card.mkt.li2": '<i class="fa-solid fa-check"></i> Validation humaine obligatoire avant publication',
      "hub.card.mkt.li3": '<i class="fa-solid fa-check"></i> Disponible sur accès anticipé accompagné',
      "hub.card.mkt.btn": '<i class="fa-brands fa-whatsapp"></i> Demander l\'accès anticipé',
      "hub.card.eva.tag1": '<i class="fa-solid fa-face-smile"></i> Voix &amp; Orthophonie',
      "hub.card.eva.tag2": '<i class="fa-solid fa-flask"></i> En laboratoire',
      "hub.card.eva.head": "Entraînement vocal et phonétique par IA.",
      "hub.card.eva.desc": "Compagnon interactif d'éveil vocal sur navigateur pour familles et enfants, avec audio éphémère et sans permissions Google. En laboratoire (pas d'ouverture générale).",
      "hub.card.eva.li1": '<i class="fa-solid fa-flask"></i> Exercices phonétiques en direct dans le navigateur',
      "hub.card.eva.li2": '<i class="fa-solid fa-flask"></i> Univers ludiques centrés sur la vie privée familiale',
      "hub.card.eva.li3": '<i class="fa-solid fa-flask"></i> En tests internes, sans ouverture au grand public',
      "hub.card.eva.btn": '<i class="fa-solid fa-flask"></i> En laboratoire',
      "hub.eco.tag": '<i class="fa-solid fa-network-wired"></i> Architecture Unifiée',
      "hub.eco.head": "Un seul noyau technologique. Des modules sur mesure.",
      "hub.eco.desc": "Silvania.ai libère l'IA des tableaux fermés. Chaque agent applique sa propre confidentialité, des droits transparents et des flux dédiés sur un socle commun.",
      "hub.eco.m1": "Souveraineté des données",
      "hub.eco.m2": "Droits minimaux",
      "hub.eco.m3": "Sans accès Google",
      "hub.vision.quote": '"Votre bureau numérique : des agents spécialisés qui amplifient votre travail sans le remplacer."',
      "hub.vision.sub": "Vous commencez avec un agent qui organise agenda, données et rendez-vous. L'équipe grandit module par module — sans automatismes aveugles ni lecture privée.",
      "hub.adv.tag": '<i class="fa-solid fa-compass-drafting"></i> Diagnostic d\'implémentation IA',
      "hub.adv.head": "Envie de voir quels modules conviennent à votre entreprise ?",
      "hub.adv.desc": "En 20–30 minutes, nous analysons comment structurer agenda, clients, tableaux Sheets et contenus sous contrôle humain — sans engagement.",
      "hub.adv.ctaWa": '<i class="fa-brands fa-whatsapp"></i> Demander un diagnostic WhatsApp',
      "hub.adv.ctaTg": '<i class="fa-brands fa-telegram"></i> Tester CoreAgent d\'abord',
      "hub.adv.privacy": 'En lançant le chat ou un diagnostic, nous utilisons votre demande uniquement pour vous répondre. Voir la <a href="/privacy">Confidentialité</a>.',
      "social.tag": '<i class="fa-solid fa-satellite-dish"></i> Communauté &amp; Chaînes Officielles',
      "social.heading": "Connectez-vous à l'écosystème Silvania.ai",
      "social.desc": "Suivez nos démos pratiques, tutoriels et nouveautés sur nos réseaux officiels.",
      "social.tgDetail": "Actus &amp; Démos",
      "social.badgeOfficial": "Officiel",
      "social.badgeDirect": "Direct",
      "social.liDetail": "Cas B2B",
      "social.xDetail": "Actus &amp; Fils",
      "social.ytDetail": "Vidéos &amp; Démos",
      "social.ttDetail": "Shorts &amp; Astuces IA",
      "social.fbDetail": "Communauté",
      "footer.mkt": "Marketing Studio (Accès anticipé)",
      "footer.eva": "Eva Agent (En laboratoire)",
      "footer.adv": "Conseil IA",
      "footer.privacy": "Confidentialité",
      "footer.terms": "Conditions",
      "hub.footer.copy": "&copy; 2026 Silvania.ai — Écosystème d'agents intelligents. Conçu avec rigueur.",
      "float.wa": '<i class="fa-brands fa-whatsapp"></i> WhatsApp',
      "widget.launcher": "🎙️ Parler à Silvania",

      "core.meta.title": "Silvania CoreAgent — Votre bureau numérique sur Telegram & WhatsApp",
      "core.meta.desc": "Silvania CoreAgent : organisez agenda, clients et données Google Workspace depuis Telegram et WhatsApp avec autorisations minimales vérifiées.",
      "core.nav.how": "Fonctionnement",
      "core.nav.video": "Vidéo Démo",
      "core.nav.tools": "Outils",
      "core.nav.levels": "Niveaux",
      "core.nav.security": "Sécurité",
      "core.nav.demos": "Démos",
      "core.nav.hub": '<i class="fa-solid fa-arrow-left"></i> Hub',
      "core.nav.tryTg": '<i class="fa-brands fa-telegram"></i> Tester sur Telegram',
      "core.hero.badge": '<i class="fa-solid fa-shield-halved"></i> Vérifié par Google · Autorisations minimales',
      "core.hero.title": "Votre bureau numérique sur <span>Telegram &amp; WhatsApp</span>",
      "core.hero.lead": "Pour indépendants et PME : votre premier agent opérationnel sur Google Workspace.",
      "core.hero.desc": "Organisez agenda, clients, factures dans Sheets, documents PDF/PPTX et vidéos récapitulatives animées depuis le chat. Pilotez Calendar, Sheets et Drive restreint sans changer d'outil, avec envoi Gmail confirmé.",
      "core.hero.ctaStart": '<i class="fa-brands fa-telegram"></i> Démarrer sur Telegram',
      "core.hero.ctaWa": '<i class="fa-brands fa-whatsapp"></i> WhatsApp',
      "core.hero.ctaHow": '<i class="fa-solid fa-arrow-down"></i> Comment ça marche',
      "core.trust.pill": '<i class="fa-solid fa-shield-halved"></i> Vérifié par Google · Autorisations minimales',
      "core.trust.stmt": "Silvania CoreAgent est vérifié par Google pour Calendar, Sheets, l'envoi assisté d'e-mails et les fichiers créés par l'application dans Drive.",
      "core.trust.sub": 'Connexion via OAuth 2.0 officiel. Vous contrôlez les autorisations et pouvez révoquer l\'accès à tout moment depuis votre compte Google. <span class="trust-links"><a href="/privacy">Confidentialité</a> · <a href="/terms">Conditions</a></span>',
      "core.how30.badge": '<i class="fa-solid fa-comments"></i> Comment votre agent apprend',
      "core.how30.title": "Configurez votre agent <span>en parlant</span>",
      "core.how30.sub": "Sans panneau complexe : décrivez votre activité, il sauvegarde vos règles dans Drive et les recharge à la connexion.",
      "core.how30.s1.t": "1. Formez en parlant",
      "core.how30.s1.d": "Indiquez vos services, horaires, ton, règles et fourchettes de tarifs dans le chat.",
      "core.how30.s2.t": "2. Dossier silvania/",
      "core.how30.s2.d": "Enregistre ses consignes et réglages dans <code>silvania/</code> sur votre Google Drive.",
      "core.how30.s3.t": "3. Chargé à la connexion",
      "core.how30.s3.d": "Récupère règles, outils et compétences autorisées pour répondre selon votre méthode.",
      "core.how30.s4.t": "4. Aucun tarif inventé",
      "core.how30.s4.d": "Si vous ne lui avez pas appris un prix, il qualifie le client et vous consulte.",
      "core.steps.head": "Productivité réelle en <span>3 étapes</span>",
      "core.steps.sub": "Sans configuration complexe. Votre assistant est prêt en moins de 2 minutes.",
      "core.step1.title": "Démarrez gratuitement",
      "core.step1.desc": "Ouvrez le chat du bot et envoyez <code>/start</code>. Commencez en <strong>mode Free conversationnel</strong> (sans outils Google ni lecture de factures).",
      "core.step2.title": "Activez votre Bureau (/auth)",
      "core.step2.desc": "Tapez <code>/auth</code> pour lier Google OAuth 2.0 minimal et activer vos <strong>7 jours d'essai CoreAgent Basique / Bureau</strong>.",
      "core.step3.title": "Demandez en langage naturel",
      "core.step3.desc": 'Envoyez un vocal ou un message : <em>"Planifie une réunion demain à 10h avec David"</em> ou <em>"Ajoute cette dépense dans Finances"</em>.',
      "core.tools.head": "De vrais outils <span>Google Workspace</span>",
      "core.tools.sub": "Des droits transparents pensés pour protéger la souveraineté de vos données.",
      "core.t1.title": "Google Calendar",
      "core.t1.desc": "Consultez votre agenda et planifiez réunions ou rendez-vous avec rappels par voix ou texte.",
      "core.t1.perm": "Accès : événements Calendar",
      "core.t2.title": "Google Sheets",
      "core.t2.desc": "Enregistrez revenus, dépenses ou convertissez la photo d'une facture/ticket directement en tableau Google Sheets structuré.",
      "core.t2.perm": "Accès : feuilles Sheets",
      "core.t3.title": "Google Drive restreint",
      "core.t3.desc": "Générez des PDF exécutifs, Google Docs, Word (.docx), présentations PPTX/Slides ou convertissez des PDF numériques (uniquement les fichiers créés par l'app).",
      "core.t3.perm": "Accès : fichiers créés par l'app",
      "core.t4.title": "Envoi assisté d'e-mails",
      "core.t4.desc": "Dictez un brouillon d'e-mail et demandez l'envoi via Gmail uniquement après votre validation.",
      "core.t4.perm": "Accès : envoi confirmé uniquement",
      "core.t5.title": "YouTube, Lecture de Docs &amp; Web",
      "core.t5.desc": "Extrait les données de photos et PDF, recherche et transcrit YouTube dans Drive, et explore le web en direct avec voix Álvaro/Lucía.",
      "core.t5.perm": "Vision + Voix Neurale + Veille",
      "core.t6.title": "Livrables, WhatsApp &amp; Web 24/7",
      "core.t6.desc": "Génère PDF, PPTX et vidéos, et gère vos prospects par WhatsApp d'entreprise et Widget web relié à Calendar.",
      "core.t6.perm": "Pro Business + Marketing Supervisé",
      "core.levels.head": "Niveaux d'accès : <span>évoluez à votre rythme</span>",
      "core.levels.sub": "Phase de validation sans tarifs publics ni souscription en ligne. Échangez gratuitement et activez Workspace, WhatsApp ou Marketing selon vos besoins.",
      "core.lvl0.pill": "Niveau 0 · Toujours Gratuit",
      "core.lvl0.title": "Free · Conversationnel",
      "core.lvl0.sub": "Discutez librement sur Telegram sans compte Google ni engagement.",
      "core.lvl0.li1": '<i class="fa-solid fa-check"></i> Chat conversationnel sur votre activité et Silvania',
      "core.lvl0.li2": '<i class="fa-solid fa-check"></i> Guide des niveaux et lien instantané vers <code>/auth</code>',
      "core.lvl0.li3": '<i class="fa-solid fa-minus"></i> Sans outils Workspace, lecture de factures, WhatsApp ni Widget web',
      "core.lvl0.cta": '<i class="fa-brands fa-telegram"></i> Parler gratuit sur Telegram',
      "core.lvl1.pill": "7 jours offerts en reliant Google",
      "core.lvl1.title": "Basique / Bureau",
      "core.lvl1.sub": "Votre assistant exécutif complet sur Telegram &amp; Google Workspace.",
      "core.lvl1.li1": '<i class="fa-solid fa-check"></i> Drive limité aux fichiers créés, Calendar, Sheets &amp; envoi Gmail confirmé',
      "core.lvl1.li2": '<i class="fa-solid fa-check"></i> Documents (PDF, Word, PPTX), lecture de factures, YouTube, Web &amp; Voix',
      "core.lvl1.li3": '<i class="fa-solid fa-minus"></i> Hors WhatsApp clients/dirigeant et Widget Web 24/7',
      "core.lvl1.cta": '<i class="fa-solid fa-key"></i> Essayer 7 jours en reliant Google',
      "core.lvl2.pill": "En Validation · PME",
      "core.lvl2.title": "Pro · Entreprise &amp; Canaux",
      "core.lvl2.sub": "Tout Basique / Bureau + accueil et qualification de prospects 24/7.",
      "core.lvl2.li1": '<i class="fa-solid fa-check"></i> Tout CoreAgent + WhatsApp pro relié dans Telegram (<code>/whatsapp</code>)',
      "core.lvl2.li2": '<i class="fa-solid fa-check"></i> Mode dirigeant sur votre mobile pour piloter par WhatsApp',
      "core.lvl2.li3": '<i class="fa-solid fa-check"></i> Qualification commerciale 24/7 (supervisée ou auto) + Widget Web',
      "core.lvl2.cta": '<i class="fa-solid fa-layer-group"></i> Voir Démos Simulées',
      "core.lvl3.pill": "Accès Anticipé Supervisé",
      "core.lvl3.title": "Premium · + Marketing",
      "core.lvl3.sub": "Bureau numérique + canaux + studio contenu validé en 1 clic.",
      "core.lvl3.li1": '<i class="fa-solid fa-check"></i> Tout ce qui est inclus dans Basique / Bureau et Pro',
      "core.lvl3.li2": '<i class="fa-solid fa-check"></i> Marketing Studio (<code>/marketing</code>) : vidéos, scripts &amp; posts',
      "core.lvl3.li3": '<i class="fa-solid fa-check"></i> Banque visuelle Drive &amp; publication toujours validée par un humain',
      "core.lvl3.cta": '<i class="fa-brands fa-whatsapp"></i> Demander accès guidé',
      "core.sec.title": "Sécurité et confidentialité dès la conception",
      "core.sec.desc": "Silvania CoreAgent est vérifié par Google selon le principe du moindre privilège via OAuth 2.0 officiel.",
      "core.sec.li1": '<i class="fa-solid fa-check"></i> <strong>OUI</strong> gère Calendar et Sheets uniquement à votre demande.',
      "core.sec.li2": '<i class="fa-solid fa-check"></i> <strong>OUI</strong> stocke dans Drive uniquement les fichiers créés par l\'app.',
      "core.sec.li3": '<i class="fa-solid fa-check"></i> <strong>OUI</strong> envoie des e-mails uniquement avec votre confirmation.',
      "core.sec.li4": '<i class="fa-solid fa-xmark"></i> <strong>NON</strong> ne lit pas vos e-mails et n\'accède pas à votre boîte Gmail.',
      "core.sec.li5": '<i class="fa-solid fa-xmark"></i> <strong>NON</strong> n\'a pas accès au reste de vos documents personnels sur Drive.',
      "core.sec.li6": '<i class="fa-solid fa-check"></i> <strong>Révocation immédiate :</strong> déconnectez l\'accès à tout moment depuis votre compte Google.',
      "core.vid.badge": '<i class="fa-solid fa-circle-play"></i> Démonstration interactive',
      "core.vid.head": 'Silvania CoreAgent <span style="background: linear-gradient(135deg, #10b981, #6366f1); -webkit-background-clip: text; -webkit-text-fill-color: transparent;">en action réelle</span>',
      "core.vid.sub": "Parcours guidé sur 16 cas d'usage concrets : Google Workspace, recherche web, lecture de justificatifs et analyse PDF. <strong>Cliquez sur un chapitre pour y accéder.</strong>",
      "core.vid.restart": '<i class="fa-solid fa-arrow-rotate-left"></i> Redémarrer la vidéo',
      "core.vid.chapHeader": '<i class="fa-solid fa-list-ul" style="color: #10b981;"></i> Chapitres de la démo',
      "core.vid.chapCount": "16 cas d'usage",
      "core.vid.jumpTop": '<i class="fa-solid fa-arrow-up"></i> Voir la vidéo',
      "core.brain.pill": '<i class="fa-solid fa-check-double"></i> Exécution sur demande',
      "core.brain.head": "Votre secrétariat opérationnel sur <span>Google Workspace</span>",
      "core.brain.quote": "« Nous n'imposons aucun nouvel outil. Nous travaillons là où vous êtes déjà : le chat et Google. »",
      "core.brain.desc": "Silvania CoreAgent transforme vos messages vocaux ou écrits en actions réelles dans vos outils quotidiens, directement sur votre compte et sous vos autorisations.",
      "core.brain.li1": '<i class="fa-solid fa-check"></i> <strong>Voix, texte, photos et fichiers :</strong> transformez une photo de facture en tableau Sheets ou demandez un PDF, PowerPoint ou vidéo motion.',
      "core.brain.li2": '<i class="fa-solid fa-check"></i> <strong>Dans votre Google Workspace :</strong> événements, tableaux et dossiers restent chez vous.',
      "core.brain.li3": '<i class="fa-solid fa-check"></i> <strong>Contrôle humain permanent :</strong> chaque action sensible (envoi d\'e-mail) demande votre feu vert.',
      "core.brain.cta": '<i class="fa-brands fa-telegram"></i> Tester Silvania CoreAgent',
      "core.brain.badgeTitle": "CoreAgent Actif",
      "core.faq.head": "Questions <span>fréquentes</span>",
      "core.faq.sub": "Réponses honnêtes sur le fonctionnement, la confidentialité et l'accès.",
      "core.faq.q1": "Comment le connecter à mon compte Google ?",
      "core.faq.a1": "Via le protocole officiel Google OAuth 2.0. Écrivez <code>/auth</code> dans le bot pour recevoir le lien sécurisé Google et choisir votre compte.",
      "core.faq.q2": "Silvania peut-elle lire tous mes e-mails ou tout mon Drive ?",
      "core.faq.a2": "Non. En production publique, l'agent n'utilise que <code>gmail.send</code> (envoi après votre accord, sans lecture de boîte) et <code>drive.file</code> (uniquement les fichiers créés par l'application).",
      "core.faq.q3": "Puis-je l'utiliser pour les rendez-vous, clients et WhatsApp de ma PME ?",
      "core.faq.a3": "Oui. CoreAgent gère vos créneaux Calendar, convertit vos factures photo en Sheets, crée des PDF, présentations (.pptx/Slides) ou vidéos motion courtes, et soutient l'accueil Telegram/WhatsApp.",
      "core.faq.q4": "Comment démarrer et que comprend chaque niveau ?",
      "core.faq.a4": 'Démarrez sur Telegram avec <code>/start</code> en mode Free conversationnel et profitez de 7 jours offerts en reliant votre compte Google. Découvrez nos <a href="/demo" style="color: #38bdf8; text-decoration: underline;">démos sectorielles</a> ou <a href="https://wa.me/34617524809?text=Hola%2C%20quiero%20una%20asesor%C3%ADa%20de%20implementaci%C3%B3n%20IA" data-wa-kind="asesoria" target="_blank" rel="noopener noreferrer" style="color: #25D366; text-decoration: underline;">écrivez-nous sur WhatsApp</a>.',
      "core.faq.q5": "Puis-je révoquer l'accès à tout moment ?",
      "core.faq.a5": "Oui, directement depuis le bot ou en un clic dans les paramètres de sécurité de votre compte Google.",
      "core.bot.head": "Commencez par l'agenda, les données et les rendez-vous. L'équipe grandit module par module.",
      "core.bot.sub": "Conçu pour les PME et indépendants qui veulent des résultats dans Google Workspace en gardant la main.",
      "core.bot.diag": '<i class="fa-solid fa-calendar-check"></i> Demander un diagnostic IA',
      "core.bot.privacy": 'En lançant le chat ou un diagnostic, nous utilisons votre demande uniquement pour vous répondre. Voir la <a href="/privacy">Confidentialité</a>.',
      "core.footer.copy": "&copy; 2026 Silvania.ai — Tous droits réservés. Architecture modulaire d'agents IA."
    },

    de: {
      "hub.meta.title": "Silvania.ai — Ihr digitales Büro mit spezialisierten KI-Agenten",
      "hub.meta.desc": "Silvania.ai — Ihr digitales Büro: spezialisierte Agenten, die Ihre Arbeit stärken statt ersetzen. Starten Sie mit CoreAgent in Telegram, WhatsApp und Google Workspace.",
      "hub.nav.marketing": "Marketing",
      "hub.nav.eva": "Eva",
      "hub.nav.demos": "Demos",
      "hub.nav.ecosistema": "Ökosystem",
      "hub.nav.vision": "Vision",
      "hub.nav.channel": "Silvania-Kanal",
      "hub.nav.tryBot": '<i class="fa-brands fa-telegram"></i> Bot testen',
      "hub.hero.badge": '<i class="fa-solid fa-shield-halved"></i> Von Google verifiziert · minimale Berechtigungen',
      "hub.hero.title": "Ihr digitales Büro:<br><span>Agenten, die Ihre Arbeit stärken</span>",
      "hub.hero.lema": "«Ihr digitales Büro: spezialisierte Agenten, die Ihre Arbeit stärken, nicht ersetzen.»",
      "hub.hero.subtext": "Sie starten mit einem Agenten, der Termine, Daten und Buchungen ordnet. Ihr digitales Team wächst Modul für Modul mit Ihnen.",
      "hub.hero.ctaCore": '<i class="fa-solid fa-bolt"></i> CoreAgent ansehen',
      "hub.hero.ctaTg": '<i class="fa-brands fa-telegram"></i> In Telegram testen',
      "hub.hero.ctaWa": '<i class="fa-brands fa-whatsapp"></i> WhatsApp',
      "hub.hero.ctaAgents": '<i class="fa-solid fa-compass"></i> Agenten',
      "hub.how30.badge": '<i class="fa-solid fa-comments"></i> In 30 Sekunden',
      "hub.how30.title": "Silvania in <span>30 Sekunden</span>",
      "hub.how30.sub": "Ohne technisches Dashboard: Sie erklären Ihrem Agenten Ihr Geschäft im Gespräch, er speichert alles in Drive und lädt Ihre Regeln beim Start.",
      "hub.how30.s1.t": "1. Im Gespräch anlernen",
      "hub.how30.s1.d": "Sie nennen Leistungen, Öffnungszeiten, Ton und Richtpreise direkt im Chat.",
      "hub.how30.s2.t": "2. Sicher im Drive",
      "hub.how30.s2.d": "Speichert Regeln und Einstellungen im Ordner <code>silvania/</code> Ihres Google Drive.",
      "hub.how30.s3.t": "3. Lädt beim Verbinden",
      "hub.how30.s3.d": "Lädt bei jeder Verbindung Konfiguration, Tools und freigegebene Fähigkeiten.",
      "hub.how30.s4.t": "4. Keine erfundenen Preise",
      "hub.how30.s4.d": "Wenn Sie keinen Preis genannt haben, qualifiziert er den Kunden und fragt bei Ihnen nach.",
      "hub.how30.note": 'Live erleben? Testen Sie unsere <a href="/demos">simulierten Branchen-Demos</a> (ohne echte Termine).',
      "hub.agents.heading": "Ihr digitales Büro, <span>Modul für Modul</span>",
      "hub.agents.sub": "Beginnen Sie im Alltag mit CoreAgent und ergänzen Sie spezialisierte Module in Ihrem Tempo – immer unter menschlicher Kontrolle.",
      "hub.card.core.tag1": '<i class="fa-solid fa-bolt"></i> Einstiegspunkt · Aktiv',
      "hub.card.core.tag2": '<i class="fa-solid fa-shield-halved"></i> Google-verifiziert · minimale Rechte',
      "hub.card.core.head": "Telegram + WhatsApp + Web + Google Workspace im Chat.",
      "hub.card.core.desc": "Ihr operatives Digitalbüro: kostenlos im Free-Chat starten, per <code>/auth</code> Google Workspace aktivieren und bei Bedarf auf Business-WhatsApp, 24/7-Qualifizierung &amp; Web-Widget erweitern.",
      "hub.card.core.li1": '<i class="fa-solid fa-check"></i> <strong>Echtes Google Workspace:</strong> Calendar, Sheets (CRM, Angebote &amp; Formel-Rechnungen) + bestätigter Gmail-Versand',
      "hub.card.core.li2": '<i class="fa-solid fa-check"></i> <strong>Dokumente in Drive:</strong> PDFs, Word (<code>.docx</code>), Docs, PPTX/Slides &amp; Motion-Videos (nur App-eigene Dateien)',
      "hub.card.core.li3": '<i class="fa-solid fa-check"></i> <strong>Beleg-Erkennung, YouTube &amp; Web:</strong> Foto-/PDF-Auswertung, YouTube-Transkripte nach Drive &amp; Live-Recherche',
      "hub.card.core.li4": '<i class="fa-solid fa-check"></i> <strong>Stimmen &amp; Kanäle:</strong> Álvaro/Lucía-Stimme, Drive-Gedächtnis, Business-WhatsApp &amp; Web-Widget',
      "hub.card.core.btn": 'CoreAgent &amp; Stufen ansehen <i class="fa-solid fa-arrow-right"></i>',
      "hub.card.mkt.tag1": '<i class="fa-solid fa-bullhorn"></i> Wachstum &amp; Content',
      "hub.card.mkt.tag2": '<i class="fa-solid fa-sparkles"></i> Früher Zugang',
      "hub.card.mkt.head": "Content &amp; Präsenz mit menschlicher Freigabe.",
      "hub.card.mkt.desc": "Erstellt Entwürfe, Skripte und Beiträge für Ihr Unternehmen und sendet sie zur Prüfung. Nichts geht ohne Ihren Ein-Klick-Check online.",
      "hub.card.mkt.li1": '<i class="fa-solid fa-check"></i> Texte, Skripte und Assets passend zu Ihrer Marke',
      "hub.card.mkt.li2": '<i class="fa-solid fa-check"></i> Menschliche Prüfung vor jeder Veröffentlichung',
      "hub.card.mkt.li3": '<i class="fa-solid fa-check"></i> Im begleiteten Early Access verfügbar',
      "hub.card.mkt.btn": '<i class="fa-brands fa-whatsapp"></i> Early Access anfragen',
      "hub.card.eva.tag1": '<i class="fa-solid fa-face-smile"></i> Sprache &amp; Training',
      "hub.card.eva.tag2": '<i class="fa-solid fa-flask"></i> Im Labor',
      "hub.card.eva.head": "KI-gestütztes Stimm- und Aussprachetraining.",
      "hub.card.eva.desc": "Interaktiver Browser-Begleiter für Familien und Kinder mit flüchtigem Audio und ohne Google-Berechtigungen. Derzeit im Labor (noch nicht allgemein geöffnet).",
      "hub.card.eva.li1": '<i class="fa-solid fa-flask"></i> Echtzeit-Ausspracheübung direkt im Browser',
      "hub.card.eva.li2": '<i class="fa-solid fa-flask"></i> Spielerische Welten mit starkem Datenschutz',
      "hub.card.eva.li3": '<i class="fa-solid fa-flask"></i> Interne Testphase, noch keine öffentliche Freigabe',
      "hub.card.eva.btn": '<i class="fa-solid fa-flask"></i> Im Labor',
      "hub.eco.tag": '<i class="fa-solid fa-network-wired"></i> Einheitliche Architektur',
      "hub.eco.head": "Ein Technologie-Kern. Passgenaue Module.",
      "hub.eco.desc": "Silvania.ai löst KI aus geschlossenen Oberflächen. Jeder Agent arbeitet mit eigenem Datenschutzmodell, transparenten Rechten und klaren Abläufen.",
      "hub.eco.m1": "Datensouveränität",
      "hub.eco.m2": "Minimale Rechte",
      "hub.eco.m3": "Ohne Google-Zugriff",
      "hub.vision.quote": '"Ihr digitales Büro: spezialisierte Agenten, die Ihre Arbeit stärken, nicht ersetzen."',
      "hub.vision.sub": "Sie starten mit einem Agenten für Termine, Daten und Buchungen. Ihr digitales Team wächst Modul für Modul — ehrlich, ohne blinde Automatik.",
      "hub.adv.tag": '<i class="fa-solid fa-compass-drafting"></i> KI-Implementierungsberatung',
      "hub.adv.head": "Prüfen, welche Module zu Ihrem Betrieb passen?",
      "hub.adv.desc": "In einem kurzen 20–30-Minuten-Gespräch zeigen wir, wie Sie Termine, Kunden, Sheets-Daten und Content unter menschlicher Kontrolle strukturieren – unverbindlich.",
      "hub.adv.ctaWa": '<i class="fa-brands fa-whatsapp"></i> Beratung per WhatsApp anfragen',
      "hub.adv.ctaTg": '<i class="fa-brands fa-telegram"></i> CoreAgent zuerst testen',
      "hub.adv.privacy": 'Mit dem Chat-Start oder der Anfrage verarbeiten wir Ihr Anliegen nur zur Antwort. Siehe <a href="/privacy">Datenschutz</a>.',
      "social.tag": '<i class="fa-solid fa-satellite-dish"></i> Community &amp; Offizielle Kanäle',
      "social.heading": "Mit dem Silvania.ai-Ökosystem verbinden",
      "social.desc": "Verfolgen Sie Praxis-Demos, Automatisierungs-Guides und Live-Updates über unsere Kanäle.",
      "social.tgDetail": "News &amp; Demos",
      "social.badgeOfficial": "Offiziell",
      "social.badgeDirect": "Direkt",
      "social.liDetail": "B2B-Beispiele",
      "social.xDetail": "News &amp; Threads",
      "social.ytDetail": "Videos &amp; Demos",
      "social.ttDetail": "Shorts &amp; KI-Tipps",
      "social.fbDetail": "Community",
      "footer.mkt": "Marketing Studio (Früher Zugang)",
      "footer.eva": "Eva Agent (Im Labor)",
      "footer.adv": "KI-Beratung",
      "footer.privacy": "Datenschutz",
      "footer.terms": "Nutzungsbedingungen",
      "hub.footer.copy": "&copy; 2026 Silvania.ai — Ökosystem intelligenter Agenten. Mit Präzision entwickelt.",
      "float.wa": '<i class="fa-brands fa-whatsapp"></i> WhatsApp',
      "widget.launcher": "🎙️ Mit Silvania sprechen",

      "core.meta.title": "Silvania CoreAgent — Ihr digitales Büro in Telegram & WhatsApp",
      "core.meta.desc": "Silvania CoreAgent: Termine, Kunden und Daten in Google Workspace über Telegram und WhatsApp verwalten – mit Google-geprüften Minimalrechten.",
      "core.nav.how": "Ablauf",
      "core.nav.video": "Demo-Video",
      "core.nav.tools": "Tools",
      "core.nav.levels": "Stufen",
      "core.nav.security": "Sicherheit",
      "core.nav.demos": "Demos",
      "core.nav.hub": '<i class="fa-solid fa-arrow-left"></i> Hub',
      "core.nav.tryTg": '<i class="fa-brands fa-telegram"></i> In Telegram testen',
      "core.hero.badge": '<i class="fa-solid fa-shield-halved"></i> Von Google verifiziert · Minimale Rechte',
      "core.hero.title": "Ihr digitales Büro in <span>Telegram &amp; WhatsApp</span>",
      "core.hero.lead": "Für Selbstständige & KMU: Ihr erster operativer KI-Agent für Google Workspace.",
      "core.hero.desc": "Organisieren Sie Termine, Kunden, Belege in Sheets, PDF/PPTX-Dokumente und animierte Motion-Zusammenfassungen direkt im Chat. Calendar, Sheets und begrenztes Drive ohne App-Wechsel – Gmail nur nach Freigabe.",
      "core.hero.ctaStart": '<i class="fa-brands fa-telegram"></i> In Telegram starten',
      "core.hero.ctaWa": '<i class="fa-brands fa-whatsapp"></i> WhatsApp',
      "core.hero.ctaHow": '<i class="fa-solid fa-arrow-down"></i> So funktioniert\'s',
      "core.trust.pill": '<i class="fa-solid fa-shield-halved"></i> Von Google verifiziert · Minimale Rechte',
      "core.trust.stmt": "Silvania CoreAgent ist von Google für Calendar, Sheets, bestätigten E-Mail-Versand und App-eigene Dateien in Drive (minimale Rechte) verifiziert.",
      "core.trust.sub": 'Anmeldung per offiziellem OAuth 2.0. Sie behalten volle Kontrolle und können den Zugriff jederzeit in Ihrem Google-Konto widerrufen. <span class="trust-links"><a href="/privacy">Datenschutz</a> · <a href="/terms">Bedingungen</a></span>',
      "core.how30.badge": '<i class="fa-solid fa-comments"></i> So lernt Ihr Agent',
      "core.how30.title": "Konfiguration <span>einfach per Gespräch</span>",
      "core.how30.sub": "Ohne technisches Panel: Sie erklären Ihr Geschäft, alles wird im Drive gespeichert und bei jeder Verbindung geladen.",
      "core.how30.s1.t": "1. Per Gespräch lehren",
      "core.how30.s1.d": "Sie nennen Leistungen, Zeiten, Ton, Regeln und Richtpreise direkt im Chat.",
      "core.how30.s2.t": "2. Ordner silvania/",
      "core.how30.s2.d": "Speichert Regeln und Einstellungen im Ordner <code>silvania/</code> Ihres Google Drive.",
      "core.how30.s3.t": "3. Lädt beim Start",
      "core.how30.s3.d": "Lädt Regeln, Tools und freigegebene Fähigkeiten – passend zu Ihrem Betrieb.",
      "core.how30.s4.t": "4. Keine erfundenen Preise",
      "core.how30.s4.d": "Wenn Sie keinen Preis genannt haben, qualifiziert der Agent den Kunden und fragt bei Ihnen nach.",
      "core.steps.head": "Echte Produktivität in <span>3 Schritten</span>",
      "core.steps.sub": "Ohne komplexe Einrichtung. In unter 2 Minuten einsatzbereit.",
      "core.step1.title": "Kostenlos starten",
      "core.step1.desc": "Öffnen Sie den Bot-Chat und tippen Sie <code>/start</code>. Sie beginnen im <strong>kostenlosen Free-Chat</strong> (noch ohne Google-Tools oder Beleg-Lesen).",
      "core.step2.title": "Büro per /auth aktivieren",
      "core.step2.desc": "Tippen Sie <code>/auth</code>, um Google OAuth 2.0 Minimalrechte zu verbinden und <strong>7 Tage CoreAgent Basis / Büro kostenlos</strong> zu testen.",
      "core.step3.title": "Einfach anfragen",
      "core.step3.desc": 'Per Sprache oder Text: <em>"Plane morgen um 10 Uhr einen Termin mit David"</em> oder <em>"Trage diese Ausgabe in Finanzen ein"</em>.',
      "core.tools.head": "Echte <span>Google Workspace</span>-Tools",
      "core.tools.sub": "Transparente Berechtigungen für maximale Datensouveränität.",
      "core.t1.title": "Google Calendar",
      "core.t1.desc": "Prüfen Sie Ihren Tagesplan und erstellen Sie Termine inklusive Erinnerungen per Sprache oder Chat.",
      "core.t1.perm": "Zugriff: Calendar-Termine",
      "core.t2.title": "Google Sheets",
      "core.t2.desc": "Erfassen Sie Einnahmen, Ausgaben oder übertragen Sie Rechnungs-/Belegfotos direkt als strukturierte Tabelle in Google Sheets.",
      "core.t2.perm": "Zugriff: Tabellen in Sheets",
      "core.t3.title": "Begrenztes Google Drive",
      "core.t3.desc": "Erstellt Executive-PDFs, Google Docs, Word (.docx), PPTX/Slides-Decks oder konvertiert digitale PDFs sicher (nur App-eigene Dateien).",
      "core.t3.perm": "Zugriff: Nur App-eigene Dateien",
      "core.t4.title": "Bestätigter E-Mail-Versand",
      "core.t4.desc": "Diktieren Sie einen Entwurf – der Versand über Gmail erfolgt ausschließlich nach Ihrer ausdrücklichen Freigabe.",
      "core.t4.perm": "Zugriff: Nur bestätigter Versand",
      "core.t5.title": "YouTube, Belege &amp; Web-Recherche",
      "core.t5.desc": "Liest Fotos und PDFs aus, sucht/transkribiert YouTube nach Drive und recherchiert Websites live mit Álvaro/Lucía-Stimme.",
      "core.t5.perm": "Vision + KI-Stimme + Recherche",
      "core.t6.title": "Dokumente, WhatsApp &amp; Web 24/7",
      "core.t6.desc": "Erzeugt PDFs, PPTX und Videos, betreut Leads über Business-WhatsApp und Web-Widget mit Calendar-Abgleich.",
      "core.t6.perm": "Pro Business + Marketing Supervisé",
      "core.levels.head": "Zugangsstufen: <span>nach Bedarf wachsen</span>",
      "core.levels.sub": "Validierungsphase ohne öffentliche Preise oder Online-Checkout. Starten Sie kostenlos und schalten Sie Module erst bei Bedarf frei.",
      "core.lvl0.pill": "Stufe 0 · Immer Kostenlos",
      "core.lvl0.title": "Free · Konversationell",
      "core.lvl0.sub": "Frei mit Silvania in Telegram chatten – ohne Kontoverknüpfung oder Pflichten.",
      "core.lvl0.li1": '<i class="fa-solid fa-check"></i> Klare Fragen &amp; Beratung zu Ihrem Betrieb und Silvania',
      "core.lvl0.li2": '<i class="fa-solid fa-check"></i> Orientierung zu allen Stufen und direkter <code>/auth</code>-Link',
      "core.lvl0.li3": '<i class="fa-solid fa-minus"></i> Ohne Google Workspace, Beleg-Auslesen, WhatsApp oder Web-Widget',
      "core.lvl0.cta": '<i class="fa-brands fa-telegram"></i> Kostenlos in Telegram starten',
      "core.lvl1.pill": "7 Tage gratis bei Google-Verknüpfung",
      "core.lvl1.title": "Basis / Büro",
      "core.lvl1.sub": "Ihr vollständiger Executive-Assistent in Telegram &amp; Google Workspace.",
      "core.lvl1.li1": '<i class="fa-solid fa-check"></i> App-begrenztes Drive, Calendar, Sheets &amp; bestätigter Gmail-Versand',
      "core.lvl1.li2": '<i class="fa-solid fa-check"></i> Dokumente (PDF, Word, PPTX), Beleg-Auslesen, YouTube, Web &amp; Stimme',
      "core.lvl1.li3": '<i class="fa-solid fa-minus"></i> Ohne Kunden-/Inhaber-WhatsApp &amp; 24/7 Web-Widget',
      "core.lvl1.cta": '<i class="fa-solid fa-key"></i> 7 Tage mit Google-Verknüpfung testen',
      "core.lvl2.pill": "In Validierung · KMU",
      "core.lvl2.title": "Pro · Business &amp; Kanäle",
      "core.lvl2.sub": "Alles aus Basis / Büro plus 24/7 Multikanal-Kundengewinnung.",
      "core.lvl2.li1": '<i class="fa-solid fa-check"></i> Voller CoreAgent + Business-WhatsApp direkt aus Telegram (<code>/whatsapp</code>)',
      "core.lvl2.li2": '<i class="fa-solid fa-check"></i> Inhaber-Modus auf Ihrem Handy zur Steuerung per WhatsApp',
      "core.lvl2.li3": '<i class="fa-solid fa-check"></i> 24/7 Lead-Qualifizierung (betreut oder automatisch) + Web-Widget',
      "core.lvl2.cta": '<i class="fa-solid fa-layer-group"></i> Simulierte Demos ansehen',
      "core.lvl3.pill": "Early Access · Freigabe",
      "core.lvl3.title": "Premium · + Marketing",
      "core.lvl3.sub": "Digitalbüro + Kanäle + Content-Studio mit Ein-Klick-Freigabe.",
      "core.lvl3.li1": '<i class="fa-solid fa-check"></i> Alles aus Basis / Büro und Pro Business',
      "core.lvl3.li2": '<i class="fa-solid fa-check"></i> Silvania Marketing Studio (<code>/marketing</code>): Videos, Skripte &amp; Posts',
      "core.lvl3.li3": '<i class="fa-solid fa-check"></i> Visuelle Drive-Bank &amp; Veröffentlichung nur nach menschlicher Prüfung',
      "core.lvl3.cta": '<i class="fa-brands fa-whatsapp"></i> Begleiteten Zugang anfragen',
      "core.sec.title": "Sicherheit &amp; Datenschutz ab Werk",
      "core.sec.desc": "Silvania CoreAgent ist Google-verifiziert und arbeitet strikt nach dem Prinzip minimaler Rechte via OAuth 2.0.",
      "core.sec.li1": '<i class="fa-solid fa-check"></i> <strong>JA</strong> verwaltet Calendar-Termine und Sheets auf Ihren Wunsch.',
      "core.sec.li2": '<i class="fa-solid fa-check"></i> <strong>JA</strong> speichert nur App-eigene Dateien in Drive (keine anderen Dateien).',
      "core.sec.li3": '<i class="fa-solid fa-check"></i> <strong>JA</strong> sendet E-Mails nur nach Ihrer Bestätigung.',
      "core.sec.li4": '<i class="fa-solid fa-xmark"></i> <strong>NEIN</strong> liest keine E-Mails und hat keinen Zugriff auf Ihren Posteingang.',
      "core.sec.li5": '<i class="fa-solid fa-xmark"></i> <strong>NEIN</strong> greift nicht auf Ihre übrigen persönlichen Drive-Dateien zu.',
      "core.sec.li6": '<i class="fa-solid fa-check"></i> <strong>Sofort widerrufbar:</strong> jederzeit per Klick im Google-Konto trennen.',
      "core.vid.badge": '<i class="fa-solid fa-circle-play"></i> Interaktive Live-Demo',
      "core.vid.head": 'Silvania CoreAgent <span style="background: linear-gradient(135deg, #10b981, #6366f1); -webkit-background-clip: text; -webkit-text-fill-color: transparent;">im Praxiseinsatz</span>',
      "core.vid.sub": "Geführter Rundgang durch 16 reale Anwendungsfälle: Google Workspace, Web-Recherche, Beleg-Erkennung und PDF-Analyse. <strong>Klicken Sie auf ein Kapitel.</strong>",
      "core.vid.restart": '<i class="fa-solid fa-arrow-rotate-left"></i> Video neu starten',
      "core.vid.chapHeader": '<i class="fa-solid fa-list-ul" style="color: #10b981;"></i> Demo-Kapitel',
      "core.vid.chapCount": "16 Anwendungsfälle",
      "core.vid.jumpTop": '<i class="fa-solid fa-arrow-up"></i> Zum Videoplayer',
      "core.brain.pill": '<i class="fa-solid fa-check-double"></i> Ausführung auf Abruf',
      "core.brain.head": "Ihr digitales Sekretariat für <span>Google Workspace</span>",
      "core.brain.quote": "«Kein neues Dashboard nötig. Wir arbeiten dort, wo Sie schon sind: Chat und Google.»",
      "core.brain.desc": "Silvania CoreAgent wandelt Sprach- und Textnachrichten direkt in Aktionen innerhalb Ihres bestehenden Google-Kontos um – genau im Rahmen Ihrer Rechte.",
      "core.brain.li1": '<i class="fa-solid fa-check"></i> <strong>Sprache, Text, Fotos &amp; Doks:</strong> Rechnungsfoto direkt in Sheets übertragen oder PDF, PowerPoint bzw. kurzes Motion-Video anfordern.',
      "core.brain.li2": '<i class="fa-solid fa-check"></i> <strong>In Ihrem eigenen Google Workspace:</strong> Termine, Tabellen und Ordner bleiben bei Ihnen.',
      "core.brain.li3": '<i class="fa-solid fa-check"></i> <strong>Menschliche Kontrolle:</strong> Kritische Schritte wie E-Mail-Versand erfordern Ihre Freigabe.',
      "core.brain.cta": '<i class="fa-brands fa-telegram"></i> Silvania CoreAgent testen',
      "core.brain.badgeTitle": "CoreAgent Aktiv",
      "core.faq.head": "Häufige <span>Fragen</span>",
      "core.faq.sub": "Klare Antworten zu Funktion, Datenschutz und frühem Zugang.",
      "core.faq.q1": "Wie verbinde ich mein Google-Konto?",
      "core.faq.a1": "Über Googles offizielles OAuth 2.0-Verfahren. Schreiben Sie <code>/auth</code> im Bot und bestätigen Sie die gewünschten Rechte direkt bei Google.",
      "core.faq.q2": "Kann Silvania meine E-Mails oder mein ganzes Drive lesen?",
      "core.faq.a2": "Nein. In der öffentlichen Produktion nutzt CoreAgent nur <code>gmail.send</code> (Versand erst nach Freigabe, kein Lesen des Posteingangs) und <code>drive.file</code> (nur App-erstellte Dateien).",
      "core.faq.q3": "Eignet es sich für Termine, Kundenlisten und KMU-WhatsApp?",
      "core.faq.a3": "Ja. CoreAgent koordiniert Calendar-Zeiten, überträgt Rechnungsfotos in Sheets, erstellt PDFs, Slides (.pptx/Google Slides) oder kurze Motion-Videos und unterstützt den Empfang per Telegram/WhatsApp.",
      "core.faq.q4": "Wie starte ich den Test und was umfasst jede Stufe?",
      "core.faq.a4": 'Starten Sie in Telegram mit <code>/start</code> kostenlos im Dialog und erhalten Sie 7 Tage gratis beim Verknüpfen Ihres Google-Kontos. Sehen Sie unsere <a href="/demo" style="color: #38bdf8; text-decoration: underline;">Branchen-Demos</a> oder <a href="https://wa.me/34617524809?text=Hola%2C%20quiero%20una%20asesor%C3%ADa%20de%20implementaci%C3%B3n%20IA" data-wa-kind="asesoria" target="_blank" rel="noopener noreferrer" style="color: #25D366; text-decoration: underline;">schreiben Sie uns auf WhatsApp</a>.',
      "core.faq.q5": "Kann ich die Verbindung jederzeit trennen?",
      "core.faq.a5": "Ja, direkt über den Bot oder mit einem Klick in den Sicherheitseinstellungen Ihres Google-Kontos.",
      "core.bot.head": "Starten Sie mit Kalender, Daten und Terminen. Ihr Team wächst Modul für Modul.",
      "core.bot.sub": "Für KMU und Selbstständige, die echte Ergebnisse in Google Workspace wollen – bei voller Kontrolle.",
      "core.bot.diag": '<i class="fa-solid fa-calendar-check"></i> KI-Diagnose anfragen',
      "core.bot.privacy": 'Mit dem Chat-Start oder der Anfrage verarbeiten wir Ihr Anliegen nur zur Antwort. Siehe <a href="/privacy">Datenschutz</a>.',
      "core.footer.copy": "&copy; 2026 Silvania.ai — Alle Rechte vorbehalten. Modulare KI-Agenten-Architektur."
    }
  };

  var baselines = { text: {}, html: {} };
  var metaEs = {
    title: document.title,
    desc: "",
    ogTitle: "",
    ogDesc: ""
  };

  function captureEsBaselines() {
    var descEl = document.querySelector('meta[name="description"]');
    var ogTitleEl = document.querySelector('meta[property="og:title"]');
    var ogDescEl = document.querySelector('meta[property="og:description"]');
    metaEs.desc = descEl ? descEl.getAttribute("content") || "" : "";
    metaEs.ogTitle = ogTitleEl ? ogTitleEl.getAttribute("content") || "" : "";
    metaEs.ogDesc = ogDescEl ? ogDescEl.getAttribute("content") || "" : "";

    var els = document.querySelectorAll("[data-i18n]");
    for (var i = 0; i < els.length; i++) {
      var k = els[i].getAttribute("data-i18n");
      if (k && baselines.text[k] === undefined) {
        baselines.text[k] = els[i].textContent;
      }
    }
    var htmlEls = document.querySelectorAll("[data-i18n-html]");
    for (var j = 0; j < htmlEls.length; j++) {
      var hk = htmlEls[j].getAttribute("data-i18n-html");
      if (hk && baselines.html[hk] === undefined) {
        baselines.html[hk] = htmlEls[j].innerHTML;
      }
    }
    var botEls = document.querySelectorAll("[data-i18n-bot-open]");
    for (var b = 0; b < botEls.length; b++) {
      if (baselines.html["__bot_open_" + b] === undefined) {
        baselines.html["__bot_open_" + b] = botEls[b].innerHTML;
      }
    }
  }

  function detectInitialLang() {
    try {
      var urlParams = new URLSearchParams(window.location.search);
      var qLang = (urlParams.get("lang") || "").trim().toLowerCase().slice(0, 2);
      if (SUPPORTED.indexOf(qLang) !== -1) return qLang;
    } catch (e) {}
    try {
      var saved = (window.localStorage && window.localStorage.getItem(STORAGE_KEY) || "").toLowerCase();
      if (SUPPORTED.indexOf(saved) !== -1) return saved;
    } catch (e) {}
    return "es";
  }

  function updateWhatsAppLinks(lang) {
    var links = document.querySelectorAll("a[data-wa-kind]");
    for (var i = 0; i < links.length; i++) {
      var kind = links[i].getAttribute("data-wa-kind");
      var msgMap = WA_MESSAGES[kind];
      if (!msgMap) continue;
      var msg = msgMap[lang] || msgMap.es;
      try {
        var u = new URL(links[i].href);
        u.searchParams.set("text", msg);
        links[i].href = u.toString();
      } catch (e) {}
    }
  }

  function updateWidgetLauncher(lang) {
    var launcher = document.getElementById("silvania-launcher");
    if (!launcher) return false;
    var spans = launcher.querySelectorAll("span");
    var labelSpan = spans.length >= 2 ? spans[1] : null;
    if (!labelSpan) return false;
    if (baselines.text["__widget_launcher"] === undefined) {
      baselines.text["__widget_launcher"] = labelSpan.textContent;
    }
    if (lang === "es") {
      labelSpan.textContent = baselines.text["__widget_launcher"];
    } else if (TRANSLATIONS[lang] && TRANSLATIONS[lang]["widget.launcher"]) {
      labelSpan.textContent = TRANSLATIONS[lang]["widget.launcher"];
    }
    return true;
  }

  function applyLanguage(lang) {
    if (SUPPORTED.indexOf(lang) === -1) lang = "es";
    try {
      if (window.localStorage) window.localStorage.setItem(STORAGE_KEY, lang);
    } catch (e) {}

    document.documentElement.lang = lang;

    var pagePrefix = document.body && document.body.getAttribute("data-i18n-page");
    var dict = lang === "es" ? null : TRANSLATIONS[lang];

    if (pagePrefix && dict && dict[pagePrefix + ".meta.title"]) {
      document.title = dict[pagePrefix + ".meta.title"];
    } else {
      document.title = metaEs.title;
    }

    var descEl = document.querySelector('meta[name="description"]');
    var ogTitleEl = document.querySelector('meta[property="og:title"]');
    var ogDescEl = document.querySelector('meta[property="og:description"]');
    if (descEl) descEl.setAttribute("content", (pagePrefix && dict && dict[pagePrefix + ".meta.desc"]) || metaEs.desc);
    if (ogTitleEl) ogTitleEl.setAttribute("content", (pagePrefix && dict && dict[pagePrefix + ".meta.title"]) || metaEs.ogTitle);
    if (ogDescEl) ogDescEl.setAttribute("content", (pagePrefix && dict && dict[pagePrefix + ".meta.desc"]) || metaEs.ogDesc);

    var els = document.querySelectorAll("[data-i18n]");
    for (var i = 0; i < els.length; i++) {
      var k = els[i].getAttribute("data-i18n");
      if (!k) continue;
      els[i].textContent = (dict && dict[k]) || baselines.text[k] || els[i].textContent;
    }

    var htmlEls = document.querySelectorAll("[data-i18n-html]");
    for (var j = 0; j < htmlEls.length; j++) {
      var hk = htmlEls[j].getAttribute("data-i18n-html");
      if (!hk) continue;
      htmlEls[j].innerHTML = (dict && dict[hk]) || baselines.html[hk] || htmlEls[j].innerHTML;
    }

    var botEls = document.querySelectorAll("[data-i18n-bot-open]");
    for (var b = 0; b < botEls.length; b++) {
      if (lang === "es") {
        if (baselines.html["__bot_open_" + b]) botEls[b].innerHTML = baselines.html["__bot_open_" + b];
      } else {
        var href = botEls[b].getAttribute("href") || "";
        var handleMatch = href.match(/t\.me\/([^/?#]+)/);
        var handle = handleMatch && handleMatch[1] ? "@" + handleMatch[1] : null;
        var label = handle
          ? (lang === "en"
              ? "Open " + handle + " on Telegram"
              : lang === "fr"
                ? "Ouvrir " + handle + " sur Telegram"
                : handle + " auf Telegram öffnen")
          : (lang === "en"
              ? "Open on Telegram"
              : lang === "fr"
                ? "Ouvrir sur Telegram"
                : "Auf Telegram öffnen");
        botEls[b].innerHTML = '<i class="fa-brands fa-telegram"></i> ' + label;
      }
    }

    updateWhatsAppLinks(lang);
    updateWidgetLauncher(lang);

    var btns = document.querySelectorAll(".lang-btn[data-lang]");
    for (var idx = 0; idx < btns.length; idx++) {
      var isActive = btns[idx].getAttribute("data-lang") === lang;
      btns[idx].classList.toggle("active", isActive);
      btns[idx].setAttribute("aria-pressed", isActive ? "true" : "false");
    }
  }

  function init() {
    captureEsBaselines();

    var btns = document.querySelectorAll(".lang-btn[data-lang]");
    for (var i = 0; i < btns.length; i++) {
      btns[i].addEventListener("click", function () {
        applyLanguage(this.getAttribute("data-lang"));
      });
    }

    var initialLang = detectInitialLang();
    applyLanguage(initialLang);

    // Ensure floating launcher label updates if widget initializes right after DOM load
    var attempts = 0;
    var timer = setInterval(function () {
      attempts++;
      var current = (window.localStorage && window.localStorage.getItem(STORAGE_KEY)) || initialLang;
      if (updateWidgetLauncher(current) || attempts > 20) {
        clearInterval(timer);
      }
    }, 150);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
