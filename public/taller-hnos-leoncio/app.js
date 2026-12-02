(function () {
  var AGENT_ID = "taller-leoncio";
  var slotsContainer = document.getElementById("leoncio-slots-grid");
  var selectedInput = document.getElementById("leoncio-slot-start");
  var selectedLabelInput = document.getElementById("leoncio-slot-label");
  var nameInput = document.getElementById("leoncio-name");
  var emailInput = document.getElementById("leoncio-email");
  var notesInput = document.getElementById("leoncio-notes");
  var formEl = document.getElementById("leoncio-booking-form");
  var submitBtn = document.getElementById("leoncio-submit-btn");
  var statusBox = document.getElementById("leoncio-booking-status");

  function showStatus(type, htmlText) {
    if (!statusBox) return;
    statusBox.className = "booking-status " + type;
    statusBox.innerHTML = htmlText;
  }

  function renderSlots(slots) {
    if (!slotsContainer) return;
    slotsContainer.innerHTML = "";
    if (!slots || !slots.length) {
      slotsContainer.innerHTML =
        '<div class="booking-sub">No hay huecos automáticos visibles ahora mismo. Llámanos al <a href="tel:+34631151209"><strong>631 151 209</strong></a> o escríbenos por WhatsApp.</div>';
      return;
    }

    slots.forEach(function (slot, idx) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "slot-choice" + (idx === 0 ? " active" : "");
      btn.textContent = "🕒 " + slot.label;
      btn.onclick = function () {
        var all = slotsContainer.querySelectorAll(".slot-choice");
        for (var i = 0; i < all.length; i++) all[i].classList.remove("active");
        btn.classList.add("active");
        if (selectedInput) selectedInput.value = slot.start;
        if (selectedLabelInput) selectedLabelInput.value = slot.label;
      };
      slotsContainer.appendChild(btn);

      if (idx === 0) {
        if (selectedInput) selectedInput.value = slot.start;
        if (selectedLabelInput) selectedLabelInput.value = slot.label;
      }
    });
  }

  function loadFreeSlots() {
    if (!slotsContainer) return;
    slotsContainer.innerHTML = '<div class="booking-sub">Consultando huecos libres reales en calendario...</div>';
    fetch("/api/widget/slots?agentId=" + encodeURIComponent(AGENT_ID) + "&count=4")
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data && data.success && Array.isArray(data.slots)) {
          renderSlots(data.slots);
        } else {
          renderSlots([]);
        }
      })
      .catch(function () {
        renderSlots([]);
      });
  }

  if (formEl) {
    formEl.addEventListener("submit", function (e) {
      e.preventDefault();
      var name = nameInput ? nameInput.value.trim() : "";
      var email = emailInput ? emailInput.value.trim() : "";
      var notes = notesInput ? notesInput.value.trim() : "";
      var slotStart = selectedInput ? selectedInput.value.trim() : "";
      var slotLabel = selectedLabelInput ? selectedLabelInput.value.trim() : "";

      if (!slotStart) {
        showStatus("err", "Selecciona uno de los huecos disponibles antes de confirmar.");
        return;
      }
      if (!name || !email || email.indexOf("@") === -1) {
        showStatus("err", "Introduce tu nombre y un email válido para enviarte la confirmación.");
        return;
      }

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Confirmando cita...";
      }
      if (statusBox) statusBox.className = "booking-status";

      fetch("/api/widget/book", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId: AGENT_ID,
          voice: "Lucia",
          name: name,
          email: email,
          notes: notes,
          slotStart: slotStart,
          slotLabel: slotLabel,
        }),
      })
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = "Confirmar cita online";
          }
          if (data && data.success) {
            var safeMsg = (data.replyText || "Cita registrada con éxito.")
              .replace(/&/g, "&amp;")
              .replace(/</g, "&lt;")
              .replace(/>/g, "&gt;");
            var calLinkHtml = data.eventLink
              ? ' <br><a href="' + data.eventLink + '" target="_blank" rel="noopener" style="color:#6ee7b7;text-decoration:underline;">Ver cita en Google Calendar</a>'
              : "";
            showStatus("ok", "✅ " + safeMsg + calLinkHtml);
            formEl.reset();
            loadFreeSlots();
          } else if (data && data.conflict && Array.isArray(data.slots)) {
            showStatus("err", "⚠️ " + (data.error || "Ese horario acaba de ocuparse. Elige otro de la lista."));
            renderSlots(data.slots);
          } else {
            showStatus("err", "❌ " + ((data && data.error) || "No se pudo confirmar ahora. Llámanos al 631 151 209."));
          }
        })
        .catch(function () {
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = "Confirmar cita online";
          }
          showStatus("err", "❌ Error de conexión. Puedes llamarnos al 631 151 209 o escribir por WhatsApp.");
        });
    });
  }

  // Click en tarjeta de servicio pre-rellena el motivo y lleva a #pedir-cita
  var serviceCards = document.querySelectorAll(".service-card[data-service]");
  for (var i = 0; i < serviceCards.length; i++) {
    serviceCards[i].addEventListener("click", function () {
      var serviceName = this.getAttribute("data-service") || "";
      if (notesInput && serviceName) {
        notesInput.value = serviceName;
      }
      var target = document.getElementById("pedir-cita");
      if (target && target.scrollIntoView) {
        target.scrollIntoView({ behavior: "smooth" });
      }
    });
  }

  // Botones que abren el widget conversacional con voz/chat de Silvania configurado para el taller
  var widgetTriggers = document.querySelectorAll("[data-open-leoncio-widget]");
  for (var j = 0; j < widgetTriggers.length; j++) {
    widgetTriggers[j].addEventListener("click", function (ev) {
      ev.preventDefault();
      if (window.SilvaniaWidget && typeof window.SilvaniaWidget.open === "function") {
        window.SilvaniaWidget.open();
      } else {
        var el = document.getElementById("pedir-cita");
        if (el) el.scrollIntoView({ behavior: "smooth" });
      }
    });
  }

  // Animación 3D del mecánico vinculada al scroll + parallax sutil y toggle manual
  (function initMascotScrollStage() {
    var cardEl = document.getElementById("leoncio-mascot-card");
    var stageEl = document.getElementById("leoncio-mascot-stage");
    var startImg = document.getElementById("mascot-img-start");
    var endImg = document.getElementById("mascot-img-end");
    var gleamEl = document.getElementById("mascot-gleam");
    var fillEl = document.getElementById("mascot-scroll-fill");
    var toggleBtn = document.getElementById("mascot-pose-toggle");
    var labelEl = document.getElementById("mascot-pose-label");
    if (!stageEl || !startImg || !endImg) return;

    var manualTarget = null;
    var currentP = 0;
    var pointerX = 0;
    var pointerY = 0;
    var rafId = 0;
    var reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    function clamp01(v) {
      return v < 0 ? 0 : v > 1 ? 1 : v;
    }

    function smoothstep(t) {
      t = clamp01(t);
      return t * t * (3 - 2 * t);
    }

    function computeScrollProgress() {
      var rect = stageEl.getBoundingClientRect();
      var vh = window.innerHeight || document.documentElement.clientHeight || 800;
      var sy = window.scrollY || window.pageYOffset || 0;
      var absTop = rect.top + sy;
      var startScroll = absTop < vh * 0.52 ? 12 : Math.max(24, absTop - vh * 0.46);
      var endScroll = Math.max(startScroll + 165, absTop + rect.height * 0.32 - 70);
      if (sy <= 6) return 0;
      return clamp01((sy - startScroll) / (endScroll - startScroll));
    }

    function applyPose(p) {
      var eased = smoothstep(p);
      // Concentra la transición en el tramo central para evitar efecto fantasma prolongado
      var blend = smoothstep((eased - 0.12) / 0.72);
      var scale = reduceMotion ? 1 : 1 + 0.052 * eased;
      var liftY = reduceMotion ? 0 : -4 * eased;
      var tiltY = reduceMotion ? 0 : Math.sin(eased * Math.PI) * 2.6 + pointerX * 3.2;
      var tiltX = reduceMotion ? 0 : pointerY * -2.6;

      var tf =
        "perspective(1000px) translate3d(0, " +
        liftY.toFixed(2) +
        "px, 0) scale(" +
        scale.toFixed(4) +
        ") rotateY(" +
        tiltY.toFixed(2) +
        "deg) rotateX(" +
        tiltX.toFixed(2) +
        "deg)";

      startImg.style.transform = tf;
      endImg.style.transform = tf;
      startImg.style.opacity = String((1 - blend).toFixed(4));
      endImg.style.opacity = String(blend.toFixed(4));

      if (gleamEl && !reduceMotion) {
        var sweep = Math.sin(blend * Math.PI);
        gleamEl.style.opacity = String((sweep * 0.9).toFixed(3));
        gleamEl.style.transform = "translate3d(" + (-45 + blend * 90).toFixed(1) + "%, 0, 0)";
      }

      if (fillEl) {
        fillEl.style.width = (12 + blend * 88).toFixed(1) + "%";
      }

      var isProud = blend >= 0.5;
      if (cardEl) cardEl.classList.toggle("is-proud", isProud);
      if (toggleBtn) toggleBtn.setAttribute("aria-pressed", isProud ? "true" : "false");
      if (labelEl) {
        labelEl.textContent = isProud ? "Listo para tu coche · Pose 2/2" : "Desliza · Pose 1/2";
      }
    }

    function tick() {
      rafId = 0;
      var target = manualTarget !== null ? manualTarget : computeScrollProgress();
      if (reduceMotion) {
        currentP = target;
      } else {
        currentP += (target - currentP) * 0.18;
      }
      applyPose(currentP);
      if (Math.abs(target - currentP) > 0.002) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        currentP = target;
        applyPose(currentP);
      }
    }

    function schedule() {
      if (!rafId) rafId = window.requestAnimationFrame(tick);
    }

    window.addEventListener(
      "scroll",
      function () {
        manualTarget = null;
        schedule();
      },
      { passive: true }
    );
    window.addEventListener("resize", schedule, { passive: true });

    stageEl.addEventListener("pointermove", function (ev) {
      if (ev.pointerType !== "mouse") return;
      var r = stageEl.getBoundingClientRect();
      if (!r.width || !r.height) return;
      pointerX = ((ev.clientX - r.left) / r.width - 0.5) * 2;
      pointerY = ((ev.clientY - r.top) / r.height - 0.5) * 2;
      schedule();
    });

    stageEl.addEventListener("pointerleave", function () {
      pointerX = 0;
      pointerY = 0;
      schedule();
    });

    function togglePoseManual() {
      manualTarget = currentP < 0.5 ? 1 : 0;
      schedule();
    }

    stageEl.addEventListener("click", togglePoseManual);
    stageEl.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        togglePoseManual();
      }
    });
    if (toggleBtn) {
      toggleBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        togglePoseManual();
      });
    }

    applyPose(0);
  })();

  loadFreeSlots();
})();
