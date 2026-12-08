require("dotenv").config();

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const rateLimit = require("express-rate-limit");
const { neon } = require("@neondatabase/serverless");

const app = express();
const port = Number(process.env.PORT) || 3000;
const businessName = process.env.BUSINESS_NAME || "Zkr Mobile Kutz";
const dataDirectory = process.env.DATA_DIRECTORY || path.join(__dirname, "data");
const reservationsFile = path.join(dataDirectory, "reservations.json");
const bookingLimit = 5;
const bookingWindowMs = 15 * 60 * 1000;
const sql = process.env.DATABASE_URL ? neon(process.env.DATABASE_URL) : null;
const resendApiKey = process.env.RESEND_API_KEY?.trim();
const barberEmail = normalizeEmail(process.env.BARBER_EMAIL);
const resendFromEmail = process.env.RESEND_FROM_EMAIL?.trim() || "Zkr Mobile Kutz <onboarding@resend.dev>";
const turnstileSiteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || process.env.TURNSTILE_SITE_KEY;
const turnstileSecretKey = process.env.TURNSTILE_SECRET_KEY;
const turnstileEnabled = Boolean(turnstileSecretKey);
const bookingStorageConfigured = Boolean(sql) || !process.env.VERCEL;

function normalizePhone(value) {
  if (typeof value !== "string") return null;
  if (!/^\+?[0-9\s().-]+$/.test(value.trim())) return null;
  const digits = value.trim().replace(/\D/g, "");
  const nationalNumber = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(nationalNumber) ? `+1${nationalNumber}` : null;
}

function normalizeEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(email)
    ? email
    : null;
}

const services = {
  coupe: { name: "Coupe à domicile", duration: 45, price: 60 }
};

const openingHours = {
  2: { open: 9 * 60, close: 19 * 60 },
  3: { open: 9 * 60, close: 19 * 60 },
  4: { open: 9 * 60, close: 19 * 60 },
  5: { open: 9 * 60, close: 19 * 60 },
  6: { open: 10 * 60, close: 17 * 60 }
};

app.disable("x-powered-by");
if (process.env.VERCEL) app.set("trust proxy", 1);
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
  windowMs: bookingWindowMs,
  limit: bookingLimit,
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
  const emailInput = body.email === undefined || body.email === "" ? "" : sanitizeText(body.email);
  const email = emailInput ? normalizeEmail(emailInput) : "";
  const notes = body.notes === undefined ? "" : sanitizeText(body.notes);

  if (!service) return response.status(400).json({ error: "Choisissez une prestation." });
  if (!isValidDate(body.date)) return response.status(400).json({ error: "Choisissez une date valide." });
  if (!name || name.length > 100 || !/^[\p{L}\p{M}][\p{L}\p{M} .’'-]*$/u.test(name) || name.trim().split(/\s+/u).length < 2) {
    return response.status(400).json({ error: "Saisissez votre nom et votre prénom." });
  }
  if (!address || address.length < 8 || address.length > 300 || !/^[\p{L}\p{M}\p{N}\s.,'’#/&()\-]+$/u.test(address)) {
    return response.status(400).json({ error: "Saisissez l'adresse complète du rendez-vous, avec la ville ou le quartier." });
  }
  if (!phone) return response.status(400).json({ error: "Entrez un numéro canadien valide à 10 chiffres, par exemple (514) 555-0199 ou +1 514 555-0199." });
  if (emailInput === null || (emailInput && (!email || emailInput.length > 254))) {
    return response.status(400).json({ error: "Saisissez une adresse courriel valide ou laissez le champ vide." });
  }
  if (notes === null || notes.length > 1000) return response.status(400).json({ error: "Les instructions ne doivent pas dépasser 1 000 caractères." });
  if (typeof body.time !== "string" || !/^\d{2}:\d{2}$/.test(body.time)) {
    return response.status(400).json({ error: "Choisissez un créneau horaire disponible." });
  }

  request.reservationInput = {
    serviceId,
    service,
    date: body.date,
    time: body.time,
    name,
    address,
    phone,
    email,
    notes,
    turnstileToken: body.turnstileToken
  };
  next();
}

async function verifyTurnstile(token, remoteIp) {
  if (!turnstileSecretKey || typeof token !== "string" || token.length === 0 || token.length > 2048) {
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
  if (!bookingStorageConfigured) {
    return response.status(503).json({ error: "La base de données des réservations n'est pas configurée." });
  }
  if (!turnstileEnabled) return next();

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

function getBusinessDateTime() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Toronto",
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

function getLimitHash(value) {
  const hashSecret = process.env.RATE_LIMIT_HASH_SECRET
    || process.env.DATABASE_URL;
  if (!hashSecret) throw new Error("RATE_LIMIT_HASH_SECRET or a persistent server-side secret must be configured.");
  return crypto.createHmac("sha256", hashSecret).update(value || "unknown").digest("hex");
}

function writeJsonFile(file, value) {
  fs.mkdirSync(dataDirectory, { recursive: true });
  const temporaryFile = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryFile, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(temporaryFile, file);
}

async function reserveBookingAttempt(ip) {
  if (!sql) return null;
  const ipHash = getLimitHash(ip);
  const [, , inserted] = await sql.transaction([
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${"booking-limit:" + ipHash}, 0))`,
    sql`
      DELETE FROM booking_attempts
      WHERE attempted_at < NOW() - INTERVAL '24 hours'
    `,
    sql`
      INSERT INTO booking_attempts (ip_hash)
      SELECT ${ipHash}
      WHERE (
        SELECT COUNT(*)
        FROM booking_attempts
        WHERE ip_hash = ${ipHash}
          AND attempted_at > NOW() - INTERVAL '15 minutes'
      ) < ${bookingLimit}
      RETURNING ip_hash
    `
  ]);
  return inserted.length > 0;
}

async function bookingRateLimit(request, response, next) {
  if (process.env.VERCEL && !sql) {
    return response.status(503).json({ error: "La base de données des réservations n'est pas configurée." });
  }
  if (!sql) return reservationLimiter(request, response, next);

  try {
    if (!(await reserveBookingAttempt(request.ip))) {
      return response.status(429).json({ error: "Trop de tentatives. Merci de réessayer dans quelques minutes." });
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

async function createReservation(reservation) {
  if (sql) {
    const lock = sql`SELECT pg_advisory_xact_lock(hashtextextended(${"reservation:" + reservation.date}, 0))`;
    const results = await sql.transaction([
      lock,
      sql`
        INSERT INTO reservations (
          id, service, service_name, duration, price,
          appointment_date, appointment_time, start_minutes,
          address, customer_name, phone_e164, customer_email, notes, created_at
        )
        SELECT
          ${reservation.id}, ${reservation.service}, ${reservation.serviceName},
          ${reservation.duration}, ${reservation.price}, ${reservation.date}::date,
          ${reservation.time}, ${reservation.startMinutes}, ${reservation.address},
          ${reservation.name}, ${reservation.phone}, ${reservation.email}, ${reservation.notes},
          ${reservation.createdAt}::timestamptz
        WHERE NOT EXISTS (
          SELECT 1
          FROM reservations existing
          WHERE existing.appointment_date = ${reservation.date}::date
            AND existing.start_minutes < ${reservation.startMinutes + reservation.duration}
            AND ${reservation.startMinutes} < existing.start_minutes + existing.duration
        )
        RETURNING id
      `
    ]);
    return { created: results.at(-1).length === 1 };
  }

  return { created: saveLocalReservation(reservation) };
}

function saveLocalReservation(reservation) {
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

async function getAvailableSlots(date, duration) {
  const hours = getHoursForDate(date);
  if (!hours) return [];

  const businessNow = getBusinessDateTime();
  let reservations;
  if (sql) {
    reservations = await sql`
      SELECT appointment_date::text AS date, start_minutes AS "startMinutes", duration
      FROM reservations
      WHERE appointment_date = ${date}::date
    `;
  } else {
    if (!bookingStorageConfigured) throw new Error("The reservation database is not configured.");
    reservations = readReservations().filter((reservation) => reservation.date === date);
  }
  const slots = [];

  for (let start = hours.open; start + duration <= hours.close; start += 30) {
    if (date === businessNow.date && start <= businessNow.minutes) continue;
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

async function sendEmail(to, subject, text) {
  if (!resendApiKey || !to) return { status: "not_configured" };
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: resendFromEmail,
        to: [to],
        subject,
        text
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) {
      throw new Error(`Resend returned HTTP ${response.status}.`);
    }
    return { status: "sent" };
  } catch (error) {
    console.error("Échec d'envoi d'un courriel Resend :", error.message);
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
    turnstileEnabled: turnstileEnabled && bookingStorageConfigured,
    turnstileSiteKey: turnstileEnabled && bookingStorageConfigured ? turnstileSiteKey || null : null,
    databaseConfigured: bookingStorageConfigured
  });
});

app.get("/api/availability", async (request, response, next) => {
  try {
    const { date, service: serviceId } = request.query;
    const service = typeof serviceId === "string" && Object.hasOwn(services, serviceId)
      ? services[serviceId]
      : null;

    if (!isValidDate(date) || !service) {
      return response.status(400).json({ error: "Date ou prestation invalide." });
    }
    if (!bookingStorageConfigured) {
      return response.status(503).json({ error: "La base de données des réservations n'est pas configurée." });
    }

    const today = getBusinessDateTime().date;
    if (date < today) return response.json({ slots: [] });

    return response.json({ slots: await getAvailableSlots(date, service.duration) });
  } catch (error) {
    return next(error);
  }
});

app.post(
  "/api/reservations",
  bookingRateLimit,
  loadReservationInput,
  verifyTurnstileRequest,
  async (request, response, next) => {
  try {
    const { serviceId, service, date, time, address, name, phone } = request.reservationInput;

    const [hour, minute] = time.split(":").map(Number);
    const startMinutes = hour * 60 + minute;
    if (minute % 30 !== 0 || hour > 23 || minute > 59 || startMinutes < 0 || startMinutes >= 1440) {
      return response.status(400).json({ error: "Choisissez un créneau horaire valide." });
    }

    const today = getBusinessDateTime().date;
    if (date < today || !(await getAvailableSlots(date, service.duration)).includes(time)) {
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
      email: request.reservationInput.email,
      notes: request.reservationInput.notes,
      createdAt: new Date().toISOString()
    };

    const creation = await createReservation(reservation);
    if (!creation.created) {
      return response.status(409).json({ error: "Ce créneau vient d'être réservé. Choisissez-en un autre." });
    }

    const dateLabel = new Date(`${date}T12:00:00`).toLocaleDateString("fr-CA", {
      timeZone: "America/Toronto",
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric"
    });
    const [customerEmailStatus, barberEmailStatus] = await Promise.all([
      sendEmail(
        reservation.email,
        `${businessName} — confirmation de votre coupe à domicile`,
        `Bonjour ${reservation.name},\n\nVotre réservation chez ${businessName} est confirmée.\n\nPrestation : ${service.name}\nPrix : ${reservation.price} $ CAD\nDate : ${dateLabel}\nHeure : ${time}\nAdresse : ${reservation.address}\n\nChez ${businessName}, chaque rendez-vous est une parenthèse de détente pensée pour vous. Merci de votre confiance.\n\nÀ bientôt,\n${businessName}`
      ),
      sendEmail(
        barberEmail,
        `Nouvelle réservation — ${reservation.name}`,
        `Nouvelle réservation chez ${businessName}.\n\nNom : ${reservation.name}\nTéléphone : ${reservation.phone}\nEmail : ${reservation.email || "Non renseigné"}\nAdresse : ${reservation.address}\nDate : ${dateLabel}\nHeure : ${time}\nPrestation : ${service.name}\nPrix : ${reservation.price} $ CAD${reservation.notes ? `\nInstructions : ${reservation.notes}` : ""}`
      )
    ]);
    const emailStatus = { customer: customerEmailStatus, barber: barberEmailStatus };

    return response.status(201).json({
      reservation: {
        id: reservation.id,
        service: reservation.serviceName,
        price: reservation.price,
        duration: reservation.duration,
        date: reservation.date,
        time: reservation.time,
        address: reservation.address,
        name: reservation.name,
        phone: reservation.phone,
        email: reservation.email,
        notes: reservation.notes
      },
      email: emailStatus,
      message: "Votre réservation est enregistrée."
    });
  } catch (error) {
    return next(error);
  }
});

app.use((error, _request, response, _next) => {
  console.error("Erreur serveur :", error);
  if (error.type === "entity.parse.failed") {
    return response.status(400).json({ error: "Les données envoyées sont invalides. Vérifiez le formulaire puis réessayez." });
  }
  if (error.type === "entity.too.large") {
    return response.status(413).json({ error: "Le formulaire est trop volumineux. Réduisez les instructions puis réessayez." });
  }
  response.status(500).json({ error: "Erreur serveur lors de l'enregistrement. Vérifiez votre connexion puis réessayez." });
});

app.listen(port, () => {
  console.log(`${businessName} est disponible sur http://localhost:${port}`);
});
