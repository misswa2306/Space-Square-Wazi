require("dotenv").config();

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const rateLimit = require("express-rate-limit");
const twilio = require("twilio");

const app = express();
const port = Number(process.env.PORT) || 3000;
const businessName = process.env.BUSINESS_NAME || "MAISON NOIRE";
const dataDirectory = path.join(__dirname, "data");
const reservationsFile = path.join(dataDirectory, "reservations.json");
const smsAttemptsFile = path.join(dataDirectory, "sms-attempts.json");
const smsWindowMs = 60 * 60 * 1000;
const smsLimit = 2;
const turnstileSiteKey = process.env.TURNSTILE_SITE_KEY;
const turnstileSecretKey = process.env.TURNSTILE_SECRET_KEY;
const turnstileConfigured = Boolean(turnstileSiteKey && turnstileSecretKey);
const hasAnyTwilioSetting = Boolean(
  process.env.TWILIO_ACCOUNT_SID || process.env.TWILIO_AUTH_TOKEN || process.env.TWILIO_PHONE_NUMBER
);
const twilioConfigured = Boolean(
  process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_PHONE_NUMBER
);

if (hasAnyTwilioSetting && !twilioConfigured) {
  throw new Error("Configurez TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN et TWILIO_PHONE_NUMBER ensemble.");
}

function normalizePhone(value) {
  if (typeof value !== "string") return null;
  const phone = value.trim().replace(/[\s().-]/g, "");
  return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null;
}

if (twilioConfigured && !normalizePhone(process.env.TWILIO_PHONE_NUMBER)) {
  throw new Error("TWILIO_PHONE_NUMBER doit être au format international E.164.");
}

const barberPhone = process.env.BARBER_PHONE ? normalizePhone(process.env.BARBER_PHONE) : null;
if (process.env.BARBER_PHONE && !barberPhone) {
  throw new Error("BARBER_PHONE doit être au format international E.164.");
}

const services = {
  coupe: { name: "La coupe signature", duration: 45, price: 55 },
  barbe: { name: "Coupe & taille de barbe", duration: 75, price: 85 },
  rituel: { name: "Le rituel complet", duration: 90, price: 120 },
  entretien: { name: "Taille de barbe", duration: 30, price: 40 }
};

const openingHours = {
  2: { open: 9 * 60, close: 19 * 60 },
  3: { open: 9 * 60, close: 19 * 60 },
  4: { open: 9 * 60, close: 19 * 60 },
  5: { open: 9 * 60, close: 19 * 60 },
  6: { open: 10 * 60, close: 17 * 60 }
};

app.disable("x-powered-by");
app.use(express.json({ limit: "10kb" }));
app.use((_request, response, next) => {
  response.set({
    "Content-Security-Policy": [
      "default-src 'self'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "object-src 'none'",
      "script-src 'self' https://challenges.cloudflare.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: https://images.unsplash.com",
      "connect-src 'self' https://challenges.cloudflare.com",
      "frame-src https://challenges.cloudflare.com"
    ].join("; "),
    "Permissions-Policy": "camera=(), geolocation=(), microphone=()",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY"
  });
  next();
});
app.use(express.static(path.join(__dirname, "public")));

const reservationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Trop de tentatives. Merci de réessayer dans quelques minutes." }
});

function sanitizeText(value) {
  if (typeof value !== "string") return null;
  return value
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function loadReservationInput(request, response, next) {
  const body = request.body || {};
  const serviceId = body.service;
  const service = typeof serviceId === "string" && Object.hasOwn(services, serviceId)
    ? services[serviceId]
    : null;
  const name = sanitizeText(body.name);
  const address = sanitizeText(body.address);
  const phone = normalizePhone(body.phone);

  if (!service || !isValidDate(body.date)) {
    return response.status(400).json({ error: "Choisissez une prestation et une date valides." });
  }
  if (!name || name.length < 2 || name.length > 100 || !/^[\p{L}\p{M}][\p{L}\p{M} .’'-]*$/u.test(name)) {
    return response.status(400).json({ error: "Saisissez un nom valide, sans caractères de balisage." });
  }
  if (!address || address.length < 8 || address.length > 300 || !/^[\p{L}\p{M}\p{N}\s.,'’#/-]+$/u.test(address)) {
    return response.status(400).json({ error: "Saisissez une adresse complète valide." });
  }
  if (!phone) {
    return response.status(400).json({ error: "Utilisez un numéro au format international E.164, par exemple +33612345678." });
  }
  if (typeof body.time !== "string" || !/^\d{2}:\d{2}$/.test(body.time)) {
    return response.status(400).json({ error: "Choisissez un créneau disponible." });
  }

  request.reservationInput = {
    serviceId,
    service,
    date: body.date,
    time: body.time,
    name,
    address,
    phone,
    turnstileToken: body.turnstileToken
  };
  next();
}

async function verifyTurnstile(token, remoteIp) {
  if (!turnstileConfigured || typeof token !== "string" || token.length === 0 || token.length > 2048) {
    return false;
  }

  const body = new URLSearchParams({
    secret: turnstileSecretKey,
    response: token
  });
  if (remoteIp) body.set("remoteip", remoteIp);

  const result = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(10000)
  });
  if (!result.ok) throw new Error(`Turnstile verification returned HTTP ${result.status}.`);

  const verification = await result.json();
  return verification.success === true
    && (!verification.action || verification.action === "booking")
    && (!process.env.TURNSTILE_ALLOWED_HOSTNAME
      || verification.hostname === process.env.TURNSTILE_ALLOWED_HOSTNAME);
}

async function verifyTurnstileRequest(request, response, next) {
  if (!turnstileConfigured) {
    return response.status(503).json({ error: "La protection anti-bot n'est pas configurée. La réservation est temporairement indisponible." });
  }

  try {
    const valid = await verifyTurnstile(request.reservationInput.turnstileToken, request.ip);
    if (!valid) return response.status(403).json({ error: "La vérification anti-bot a échoué. Réessayez." });
    return next();
  } catch (error) {
    console.error("Échec de vérification Turnstile :", error.message);
    return response.status(503).json({ error: "La vérification anti-bot est momentanément indisponible. Réessayez." });
  }
}

function isValidDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function getHoursForDate(date) {
  const day = new Date(`${date}T00:00:00.000Z`).getUTCDay();
  return openingHours[day] || null;
}

function getParisDateTime() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    minutes: Number(values.hour) * 60 + Number(values.minute)
  };
}

function readReservations() {
  fs.mkdirSync(dataDirectory, { recursive: true });
  if (!fs.existsSync(reservationsFile)) return [];
  const contents = fs.readFileSync(reservationsFile, "utf8");
  const reservations = JSON.parse(contents);
  if (!Array.isArray(reservations)) {
    throw new Error("Le fichier des réservations doit contenir un tableau.");
  }
  return reservations;
}

function writeJsonFile(file, value) {
  fs.mkdirSync(dataDirectory, { recursive: true });
  const temporaryFile = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryFile, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(temporaryFile, file);
}

function readSmsAttempts() {
  fs.mkdirSync(dataDirectory, { recursive: true });
  if (!fs.existsSync(smsAttemptsFile)) return [];
  const attempts = JSON.parse(fs.readFileSync(smsAttemptsFile, "utf8"));
  if (!Array.isArray(attempts)) throw new Error("Le journal de limitation SMS est invalide.");
  return attempts;
}

function hashSmsLimitKey(value) {
  return crypto
    .createHmac("sha256", process.env.TWILIO_AUTH_TOKEN)
    .update(value || "unknown")
    .digest("hex");
}

function reserveSmsAttempts(ip, recipients) {
  const now = Date.now();
  const cutoff = now - smsWindowMs;
  const ipHash = hashSmsLimitKey(ip);
  const attempts = readSmsAttempts().filter((attempt) => attempt.at > cutoff);
  const ipCount = attempts.filter((attempt) => attempt.ipHash === ipHash).length;
  if (ipCount + recipients.length > smsLimit) return false;

  const countsByPhoneHash = new Map();
  for (const recipient of recipients) {
    const phoneHash = hashSmsLimitKey(recipient);
    const count = (countsByPhoneHash.get(phoneHash) || 0) + 1;
    countsByPhoneHash.set(phoneHash, count);
    const previousCount = attempts.filter((attempt) => attempt.phoneHash === phoneHash).length;
    if (previousCount + count > smsLimit) return false;
  }

  for (const recipient of recipients) {
    attempts.push({ ipHash, phoneHash: hashSmsLimitKey(recipient), at: now });
  }
  writeJsonFile(smsAttemptsFile, attempts);
  return true;
}

function saveReservation(reservation) {
  const reservations = readReservations();
  const overlaps = reservations.some((existing) => {
    if (existing.date !== reservation.date) return false;
    const existingEnd = existing.startMinutes + existing.duration;
    const requestedEnd = reservation.startMinutes + reservation.duration;
    return reservation.startMinutes < existingEnd && requestedEnd > existing.startMinutes;
  });
  if (overlaps) return false;

  reservations.push(reservation);
  writeJsonFile(reservationsFile, reservations);
  return true;
}

function getAvailableSlots(date, duration) {
  const hours = getHoursForDate(date);
  if (!hours) return [];

  const parisNow = getParisDateTime();
  const reservations = readReservations().filter((reservation) => reservation.date === date);
  const slots = [];

  for (let start = hours.open; start + duration <= hours.close; start += 30) {
    if (date === parisNow.date && start <= parisNow.minutes) continue;
    const end = start + duration;
    const overlaps = reservations.some((reservation) => {
      const reservedStart = reservation.startMinutes;
      const reservedEnd = reservedStart + reservation.duration;
      return start < reservedEnd && end > reservedStart;
    });

    if (!overlaps) {
      slots.push(`${String(Math.floor(start / 60)).padStart(2, "0")}:${String(start % 60).padStart(2, "0")}`);
    }
  }

  return slots;
}

function getTwilioClient() {
  const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN } = process.env;
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !process.env.TWILIO_PHONE_NUMBER) {
    return null;
  }
  return twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
}

async function sendSms(client, to, body) {
  if (!to) return { status: "not_configured" };
  try {
    await client.messages.create({ body, from: process.env.TWILIO_PHONE_NUMBER, to });
    return { status: "sent" };
  } catch (error) {
    console.error("Échec d'envoi d'un SMS Twilio :", error.message);
    return { status: "failed" };
  }
}

app.get("/api/services", (_request, response) => {
  response.json(
    Object.entries(services).map(([id, service]) => ({ id, ...service }))
  );
});

app.get("/api/config", (_request, response) => {
  response.json({
    turnstileEnabled: turnstileConfigured,
    turnstileSiteKey: turnstileConfigured ? turnstileSiteKey : null
  });
});

app.get("/api/availability", (request, response, next) => {
  try {
    const { date, service: serviceId } = request.query;
    const service = typeof serviceId === "string" && Object.hasOwn(services, serviceId)
      ? services[serviceId]
      : null;

    if (!isValidDate(date) || !service) {
      return response.status(400).json({ error: "Date ou prestation invalide." });
    }

    const today = getParisDateTime().date;
    if (date < today) return response.json({ slots: [] });

    return response.json({ slots: getAvailableSlots(date, service.duration) });
  } catch (error) {
    return next(error);
  }
});

app.post(
  "/api/reservations",
  reservationLimiter,
  loadReservationInput,
  verifyTurnstileRequest,
  async (request, response, next) => {
  try {
    const { serviceId, service, date, time, address, name, phone } = request.reservationInput;

    const [hour, minute] = time.split(":").map(Number);
    const startMinutes = hour * 60 + minute;
    if (minute % 30 !== 0 || hour > 23 || minute > 59) {
      return response.status(400).json({ error: "Créneau invalide." });
    }

    const today = getParisDateTime().date;
    if (date < today || !getAvailableSlots(date, service.duration).includes(time)) {
      return response.status(409).json({ error: "Ce créneau n'est plus disponible. Choisissez-en un autre." });
    }

    const reservation = {
      id: crypto.randomUUID(),
      service: serviceId,
      serviceName: service.name,
      duration: service.duration,
      price: service.price,
      date,
      time,
      startMinutes,
      address: address.trim(),
      name: name.trim(),
      phone: phone.trim(),
      createdAt: new Date().toISOString()
    };

    const client = getTwilioClient();
    let sms = { customer: { status: "not_configured" }, barber: { status: "not_configured" } };
    const recipients = [];
    if (client) {
      recipients.push(reservation.phone);
      if (barberPhone) recipients.push(barberPhone);
      if (!reserveSmsAttempts(request.ip, recipients)) {
        return response.status(429).json({
          error: "Limite atteinte : deux SMS maximum par heure pour cette adresse IP ou ce numéro."
        });
      }
    }

    if (!saveReservation(reservation)) {
      return response.status(409).json({ error: "Ce créneau vient d'être réservé. Choisissez-en un autre." });
    }

    if (client) {
      const dateLabel = new Date(`${date}T12:00:00`).toLocaleDateString("fr-FR", {
        weekday: "long",
        day: "numeric",
        month: "long"
      });
      const details = `${service.name}, le ${dateLabel} à ${time}. Adresse : ${reservation.address}.`;
      [sms.customer, sms.barber] = await Promise.all([
        sendSms(client, reservation.phone, `${businessName} : votre réservation est confirmée. ${details}`),
        sendSms(client, barberPhone, `Nouvelle réservation — ${reservation.name}. ${details} Tél. : ${reservation.phone}`)
      ]);
    }

    return response.status(201).json({
      reservation: {
        id: reservation.id,
        service: reservation.serviceName,
        date: reservation.date,
        time: reservation.time
      },
      sms,
      message: "Votre réservation est enregistrée."
    });
  } catch (error) {
    return next(error);
  }
});

app.use((error, _request, response, _next) => {
  console.error("Erreur serveur :", error);
  response.status(500).json({ error: "Une erreur est survenue. Merci de réessayer." });
});

app.listen(port, () => {
  console.log(`${businessName} est disponible sur http://localhost:${port}`);
});
