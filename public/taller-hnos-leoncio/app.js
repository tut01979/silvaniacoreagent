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

  loadFreeSlots();
})();
