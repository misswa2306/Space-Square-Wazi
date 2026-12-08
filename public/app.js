const form = document.querySelector("#booking-form");
const serviceSelect = document.querySelector("#service");
const dateInput = document.querySelector("#date");
const timeSelect = document.querySelector("#time");
const phoneInput = document.querySelector("#phone");
const message = document.querySelector("#form-message");
const turnstileContainer = document.querySelector("#turnstile-widget");
const turnstileStatus = document.querySelector("#turnstile-status");
const confirmation = document.querySelector("#reservation-confirmation");
const submitButton = form.querySelector('button[type="submit"]');
const calendarLink = document.querySelector("#calendar-link");
let turnstileWidgetId;
let turnstileToken = "";
let turnstileRequired = false;
let availabilityRequestId = 0;
let submitting = false;
let calendarObjectUrl;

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

function normalizeNorthAmericanPhone(value) {
  if (!/^\+?[0-9\s().-]+$/.test(value.trim())) return null;
  const digits = value.replace(/\D/g, "");
  const nationalNumber = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(nationalNumber) ? `+1${nationalNumber}` : null;
}

function getMontrealDateTime(date, time) {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const localTimestamp = Date.UTC(year, month - 1, day, hour, minute);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Toronto",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  });
  let timestamp = localTimestamp;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const parts = Object.fromEntries(
      formatter.formatToParts(new Date(timestamp)).map(({ type, value }) => [type, value])
    );
    const renderedTimestamp = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute)
    );
    timestamp += localTimestamp - renderedTimestamp;
  }

  return new Date(timestamp);
}

function formatIcsDate(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function escapeIcsText(value) {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/([,;])/g, "\\$1");
}

function createCalendarFile(reservation) {
  const start = getMontrealDateTime(reservation.date, reservation.time);
  const end = new Date(start.getTime() + reservation.duration * 60 * 1000);
  const details = [
    `Prestation : ${reservation.service}`,
    `Prix : ${reservation.price} $ CAD`,
    `Nom : ${reservation.name}`,
    `Téléphone : ${reservation.phone}`,
    ...(reservation.email ? [`Courriel : ${reservation.email}`] : [])
  ].join("\n");
  const event = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Zkr Mobile Kutz//Reservation//FR",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${reservation.id}@zkrmobilekutz`,
    `DTSTAMP:${formatIcsDate(new Date())}`,
    `DTSTART:${formatIcsDate(start)}`,
    `DTEND:${formatIcsDate(end)}`,
    `SUMMARY:${escapeIcsText(`${reservation.service} — ${reservation.name}`)}`,
    `LOCATION:${escapeIcsText(reservation.address)}`,
    `DESCRIPTION:${escapeIcsText(details)}`,
    "END:VEVENT",
    "END:VCALENDAR"
  ].join("\r\n");

  if (calendarObjectUrl) URL.revokeObjectURL(calendarObjectUrl);
  calendarObjectUrl = URL.createObjectURL(new Blob([event], { type: "text/calendar;charset=utf-8" }));
  calendarLink.href = calendarObjectUrl;
  calendarLink.download = `zkr-mobile-kutz-${reservation.date}.ics`;
  calendarLink.hidden = false;
}

async function readJsonResponse(response, fallbackMessage) {
  try {
    return await response.json();
  } catch {
    throw new Error(fallbackMessage);
  }
}

async function initializeTurnstile() {
  try {
    const response = await fetch("/api/config");
    const config = await readJsonResponse(response, "La configuration du formulaire est momentanément indisponible.");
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
  } catch (error) {
    setTurnstileStatus(error.message || "La configuration du formulaire est momentanément indisponible.", "error");
    submitButton.disabled = false;
  }
}

async function updateAvailability({ preserveMessage = false } = {}) {
  const requestId = ++availabilityRequestId;
  timeSelect.innerHTML = '<option value="" selected>Chargement des créneaux...</option>';
  timeSelect.disabled = true;
  if (!preserveMessage) setMessage("");
  confirmation.hidden = true;

  if (!dateInput.value || !serviceSelect.value) {
    timeSelect.innerHTML = '<option value="" selected>Choisir d’abord une date et une prestation</option>';
    return;
  }

  try {
    const query = new URLSearchParams({ date: dateInput.value, service: serviceSelect.value });
    const response = await fetch(`/api/availability?${query}`);
    const result = await readJsonResponse(response, "Impossible de lire les créneaux disponibles. Réessayez.");
    if (requestId !== availabilityRequestId) return;
    if (!response.ok) throw new Error(result.error || "Impossible de charger les créneaux.");
    if (!Array.isArray(result.slots)) throw new Error("La liste des créneaux reçue est invalide.");

    timeSelect.replaceChildren();
    if (result.slots.length === 0) {
      timeSelect.add(new Option("Aucun créneau disponible", ""));
      return;
    }

    timeSelect.add(new Option("Choisir un horaire", ""));
    result.slots.forEach((slot) => timeSelect.add(new Option(slot, slot)));
    timeSelect.disabled = false;
  } catch (error) {
    if (requestId !== availabilityRequestId) return;
    timeSelect.innerHTML = '<option value="" selected>Créneaux indisponibles</option>';
    setMessage(error instanceof TypeError
      ? "Impossible de joindre le serveur pour charger les créneaux. Vérifiez votre connexion."
      : error.message, "error");
  }
}

serviceSelect.addEventListener("change", updateAvailability);
dateInput.addEventListener("change", updateAvailability);
phoneInput.addEventListener("input", () => {
  phoneInput.setCustomValidity(
    phoneInput.value && !normalizeNorthAmericanPhone(phoneInput.value)
      ? "Entrez un numéro canadien valide à 10 chiffres, par exemple (514) 555-0199 ou +1 514 555-0199."
      : ""
  );
});
form.addEventListener("input", () => {
  confirmation.hidden = true;
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submitting) return;
  const normalizedPhone = normalizeNorthAmericanPhone(phoneInput.value);
  if (!normalizedPhone) {
    phoneInput.setCustomValidity("Entrez un numéro canadien valide à 10 chiffres, par exemple (514) 555-0199 ou +1 514 555-0199.");
    phoneInput.reportValidity();
    return;
  }
  phoneInput.setCustomValidity("");
  submitting = true;
  setMessage("");
  submitButton.disabled = true;
  submitButton.querySelector(".submit-label").textContent = "Enregistrement…";

  const payload = Object.fromEntries(new FormData(form).entries());
  payload.phone = normalizedPhone;
  payload.turnstileToken = turnstileToken;

  let verificationAttempted = false;
  try {
    verificationAttempted = true;
    const response = await fetch("/api/reservations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const result = await readJsonResponse(response, "Le serveur a retourné une réponse invalide. Votre réservation n'a pas été confirmée.");
    if (!response.ok) {
      const error = new Error(result.error || "La réservation n’a pas pu être enregistrée.");
      error.status = response.status;
      throw error;
    }

    const reservation = result.reservation;
    if (!reservation || ["service", "date", "time", "address", "name", "phone", "email"].some((field) => typeof reservation[field] !== "string") || !Number.isInteger(reservation.price) || reservation.price < 0 || !Number.isInteger(reservation.duration) || reservation.duration < 1) {
      throw new Error("Le serveur n'a pas retourné le récapitulatif attendu. Vérifiez auprès du barbier avant de soumettre à nouveau.");
    }
    document.querySelector("#confirmation-service").textContent = reservation.service;
    document.querySelector("#confirmation-price").textContent = new Intl.NumberFormat("fr-CA", {
      style: "currency",
      currency: "CAD",
      maximumFractionDigits: 0
    }).format(reservation.price);
    document.querySelector("#confirmation-date").textContent = new Date(`${reservation.date}T12:00:00`).toLocaleDateString("fr-CA", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric"
    });
    document.querySelector("#confirmation-time").textContent = reservation.time;
    document.querySelector("#confirmation-address").textContent = reservation.address;
    document.querySelector("#confirmation-name").textContent = reservation.name;
    document.querySelector("#confirmation-phone").textContent = reservation.phone;
    const emailRow = document.querySelector("#confirmation-email-row");
    emailRow.hidden = !reservation.email;
    document.querySelector("#confirmation-email").textContent = reservation.email;
    const notesRow = document.querySelector("#confirmation-notes-row");
    notesRow.hidden = !reservation.notes;
    document.querySelector("#confirmation-notes").textContent = reservation.notes || "";
    const customerEmailStatus = result.email?.customer?.status;
    document.querySelector("#confirmation-email-status").textContent = customerEmailStatus === "sent"
      ? "Un courriel de confirmation vous a été envoyé."
      : customerEmailStatus === "failed"
        ? "Votre réservation est confirmée, mais le courriel n’a pas pu être envoyé."
        : reservation.email
          ? "Votre réservation est confirmée à l’écran. La confirmation par courriel n’est pas configurée pour le moment."
          : "Votre réservation est confirmée à l’écran. Aucun courriel client n’a été renseigné.";
    createCalendarFile(reservation);
    confirmation.hidden = false;
    setMessage("Votre réservation est confirmée. Voici le récapitulatif de votre rendez-vous.", "success");
    form.reset();
    dateInput.min = getTodayInMontreal();
    availabilityRequestId += 1;
    timeSelect.disabled = true;
    timeSelect.innerHTML = '<option value="" selected>Choisir d’abord une date</option>';
  } catch (error) {
    setMessage(error instanceof TypeError
      ? "Impossible de joindre le serveur. Vérifiez votre connexion puis réessayez."
      : error.message, "error");
    if (error.status === 409) updateAvailability({ preserveMessage: true });
  } finally {
    submitting = false;
    submitButton.querySelector(".submit-label").textContent = "Confirmer mon rendez-vous";
    if (verificationAttempted) resetTurnstile();
  }
});

initializeTurnstile();
