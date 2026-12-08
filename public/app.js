const form = document.querySelector("#booking-form");
const serviceSelect = document.querySelector("#service");
const dateInput = document.querySelector("#date");
const timeSelect = document.querySelector("#time");
const message = document.querySelector("#form-message");
const turnstileContainer = document.querySelector("#turnstile-widget");
const turnstileStatus = document.querySelector("#turnstile-status");
const submitButton = form.querySelector('button[type="submit"]');
let turnstileWidgetId;
let turnstileToken = "";
let turnstileRequired = false;

submitButton.disabled = true;

function getTodayInMontreal() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Toronto",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

document.querySelector("#year").textContent = new Date().getFullYear();
dateInput.min = getTodayInMontreal();

function setMessage(text, kind = "") {
  message.textContent = text;
  message.className = `form-message ${kind}`.trim();
}

function setTurnstileStatus(text, kind = "") {
  turnstileStatus.textContent = text;
  turnstileStatus.className = `turnstile-status ${kind}`.trim();
}

function resetTurnstile() {
  turnstileToken = "";
  submitButton.disabled = turnstileRequired;
  if (turnstileWidgetId !== undefined && window.turnstile) {
    window.turnstile.reset(turnstileWidgetId);
  }
}

async function initializeTurnstile() {
  try {
    const response = await fetch("/api/config");
    const config = await response.json();
    if (!response.ok || !config.databaseConfigured) {
      setTurnstileStatus("Base de données non configurée. Les réservations seront activées après la configuration de Neon.", "error");
      return;
    }
    if (!config.turnstileEnabled) {
      turnstileContainer.closest(".turnstile-wrap").hidden = true;
      submitButton.disabled = false;
      return;
    }
    if (!config.turnstileSiteKey) {
      setTurnstileStatus("La clé publique Turnstile n'est pas configurée. La réservation est temporairement indisponible.", "error");
      return;
    }

    turnstileRequired = true;
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.onload = () => {
      if (!window.turnstile) {
        setTurnstileStatus("Impossible de charger la protection anti-robot. Vérifiez votre connexion.", "error");
        return;
      }

      turnstileWidgetId = window.turnstile.render(turnstileContainer, {
        sitekey: config.turnstileSiteKey,
        action: "booking",
        callback(token) {
          turnstileToken = token;
          submitButton.disabled = false;
          setTurnstileStatus("Vérification terminée.", "success");
        },
        "expired-callback"() {
          turnstileToken = "";
          submitButton.disabled = true;
          setTurnstileStatus("La vérification a expiré. Recommencez-la.");
        },
        "error-callback"() {
          turnstileToken = "";
          submitButton.disabled = true;
          setTurnstileStatus("La vérification a échoué. Vérifiez votre connexion puis réessayez.", "error");
        }
      });
      setTurnstileStatus("Confirmez la vérification anti-robot pour continuer.");
    };
    script.onerror = () => {
      setTurnstileStatus("Impossible de charger la protection anti-robot. Vérifiez votre connexion.", "error");
    };
    document.head.append(script);
  } catch {
    setTurnstileStatus("La protection anti-robot est momentanément indisponible.", "error");
  }
}

async function updateAvailability() {
  timeSelect.innerHTML = '<option value="" selected>Chargement des créneaux...</option>';
  timeSelect.disabled = true;
  setMessage("");

  if (!dateInput.value || !serviceSelect.value) {
    timeSelect.innerHTML = '<option value="" selected>Choisir d’abord une date et une prestation</option>';
    return;
  }

  try {
    const query = new URLSearchParams({ date: dateInput.value, service: serviceSelect.value });
    const response = await fetch(`/api/availability?${query}`);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Impossible de charger les créneaux.");

    timeSelect.replaceChildren();
    if (result.slots.length === 0) {
      timeSelect.add(new Option("Aucun créneau disponible", ""));
      return;
    }

    timeSelect.add(new Option("Choisir un horaire", ""));
    result.slots.forEach((slot) => timeSelect.add(new Option(slot, slot)));
    timeSelect.disabled = false;
  } catch (error) {
    timeSelect.innerHTML = '<option value="" selected>Créneaux indisponibles</option>';
    setMessage(error.message, "error");
  }
}

serviceSelect.addEventListener("change", updateAvailability);
dateInput.addEventListener("change", updateAvailability);

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  setMessage("");
  submitButton.disabled = true;
  submitButton.querySelector(".submit-label").textContent = "Enregistrement…";

  const payload = Object.fromEntries(new FormData(form).entries());
  payload.phone = payload.phone.replace(/\s+/g, "");
  payload.turnstileToken = turnstileToken;

  let verificationAttempted = false;
  try {
    verificationAttempted = true;
    const response = await fetch("/api/reservations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const result = await response.json();
    if (!response.ok) {
      const error = new Error(result.error || "La réservation n’a pas pu être enregistrée.");
      error.status = response.status;
      throw error;
    }

    const smsStatuses = [result.sms.customer.status, result.sms.barber.status];
    const everySmsSent = smsStatuses.every((status) => status === "sent");
    const smsNotConfigured = smsStatuses.every((status) => status === "not_configured");
    const smsNote = everySmsSent
      ? " Un SMS de confirmation vous a été envoyé."
      : smsNotConfigured
        ? " La confirmation SMS sera activée dès que Twilio sera configuré."
        : " La réservation est enregistrée, mais un SMS n’a pas pu être envoyé. Nous vous contacterons.";

    setMessage(`Merci ${payload.name} — votre rendez-vous est confirmé pour le ${result.reservation.date} à ${result.reservation.time}.${smsNote}`, "success");
    form.reset();
    dateInput.min = getTodayInMontreal();
    timeSelect.disabled = true;
    timeSelect.innerHTML = '<option value="" selected>Choisir d’abord une date</option>';
  } catch (error) {
    setMessage(error.message, "error");
    if (error.status === 409) updateAvailability();
  } finally {
    submitButton.querySelector(".submit-label").textContent = "Confirmer mon rendez-vous";
    if (verificationAttempted) resetTurnstile();
  }
});

initializeTurnstile();
