(function () {
  var cfg = window.SILVANIA_DEMO_CONFIG || {};
  var agentId = cfg.agentId || "silvania";
  var slotsGrid = document.getElementById("demo-slots-grid");
  var slotStartIn = document.getElementById("demo-slot-start");
  var slotLabelIn = document.getElementById("demo-slot-label");
  var formEl = document.getElementById("demo-booking-form");
  var submitBtn = document.getElementById("demo-submit-btn");
  var statusBox = document.getElementById("demo-booking-status");

  function setStatus(kind, msg) {
    if (!statusBox) return;
    statusBox.className = "demo-status " + kind;
    statusBox.textContent = msg;
  }

  function renderSlots(slots) {
    if (!slotsGrid) return;
    slotsGrid.innerHTML = "";
    if (!slots || !slots.length) {
      slotsGrid.innerHTML = '<div style="font-size:0.86rem;color:#94a3b8;">Agenda demo sin huecos automáticos ahora. Prueba el asistente flotante abajo a la derecha.</div>';
      return;
    }
    slots.forEach(function (s, idx) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "slot-choice" + (idx === 0 ? " active" : "");
      btn.textContent = "🕒 " + s.label;
      btn.onclick = function () {
        var all = slotsGrid.querySelectorAll(".slot-choice");
        for (var i = 0; i < all.length; i++) all[i].classList.remove("active");
        btn.classList.add("active");
        if (slotStartIn) slotStartIn.value = s.start;
        if (slotLabelIn) slotLabelIn.value = s.label;
      };
      slotsGrid.appendChild(btn);
      if (idx === 0) {
        if (slotStartIn) slotStartIn.value = s.start;
        if (slotLabelIn) slotLabelIn.value = s.label;
      }
    });
  }

  if (slotsGrid) {
    fetch("/api/widget/slots?agentId=" + encodeURIComponent(agentId) + "&count=4")
      .then(function (r) { return r.json(); })
      .then(function (d) {
        renderSlots(d && d.success ? d.slots : []);
        if (d && d.success && slotsGrid.parentNode) {
          var badge = document.createElement("div");
          badge.style.cssText = "font-size:0.78rem;margin:0.45rem 0 0.25rem 0;color:" + (d.verifiedWithCalendar ? "#34d399" : "#94a3b8") + ";";
          badge.textContent = d.verifiedWithCalendar
            ? "✅ Disponibilidad verificada en Google Calendar en tiempo real"
            : "🕒 Horarios orientativos de demostración";
          slotsGrid.parentNode.insertBefore(badge, slotsGrid.nextSibling);
        }
      })
      .catch(function () { renderSlots([]); });
  }

  if (formEl) {
    formEl.addEventListener("submit", function (e) {
      e.preventDefault();
      var name = (document.getElementById("demo-name") || {}).value || "";
      var email = (document.getElementById("demo-email") || {}).value || "";
      var notes = (document.getElementById("demo-notes") || {}).value || "";
      var slotStart = slotStartIn ? slotStartIn.value.trim() : "";
      var slotLabel = slotLabelIn ? slotLabelIn.value.trim() : "";

      if (!slotStart) return setStatus("err", "Elige un horario libre antes de confirmar.");
      if (!name.trim() || email.indexOf("@") === -1) {
        return setStatus("err", "Introduce nombre y un email válido para enviar la invitación de prueba.");
      }

      if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "Registrando en Calendar y Sheets..."; }
      fetch("/api/widget/book", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId: agentId,
          voice: "Lucia",
          name: name.trim(),
          email: email.trim(),
          notes: notes.trim(),
          slotStart: slotStart,
          slotLabel: slotLabel,
        }),
      })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d && d.success) {
            setStatus("ok", d.replyText || "¡Cita registrada correctamente en Google Calendar y Google Sheets!");
            formEl.reset();
          } else {
            setStatus("err", (d && d.error) || "No se pudo confirmar la cita ahora.");
          }
        })
        .catch(function () {
          setStatus("err", "Error de conexión con el servidor demo.");
        })
        .finally(function () {
          if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = "Confirmar Cita Demo"; }
        });
    });
  }

  var openBtns = document.querySelectorAll("[data-open-silvania-widget]");
  for (var i = 0; i < openBtns.length; i++) {
    openBtns[i].addEventListener("click", function () {
      var launcher = document.getElementById("silvania-launcher");
      if (launcher) launcher.click();
    });
  }
})();
