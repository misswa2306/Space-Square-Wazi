require("dotenv").config();

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const rateLimit = require("express-rate-limit");
const { neon } = require("@neondatabase/serverless");
const twilio = require("twilio");

const app = express();
const port = Number(process.env.PORT) || 3000;
const businessName = process.env.BUSINESS_NAME || "Zkr Mobile Kutz";
const dataDirectory = path.join(__dirname, "data");
const reservationsFile = path.join(dataDirectory, "reservations.json");
const smsAttemptsFile = path.join(dataDirectory, "sms-attempts.json");
const smsWindowMs = 60 * 60 * 1000;
const smsLimit = 2;
const bookingLimit = 5;
const bookingWindowMs = 15 * 60 * 1000;
const sql = process.env.DATABASE_URL ? neon(process.env.DATABASE_URL) : null;
const turnstileSiteKey = process.env.TURNSTILE_SITE_KEY;
const turnstileSecretKey = process.env.TURNSTILE_SECRET_KEY;
const turnstileConfigured = Boolean(turnstileSiteKey && turnstileSecretKey);
const bookingStorageConfigured = Boolean(sql) || !process.env.VERCEL;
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
    return response.status(400).json({ error: "Utilisez un numéro au format international E.164, par exemple +15145550100." });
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
  if (!bookingStorageConfigured) {
    return response.status(503).json({ error: "La base de données des réservations n'est pas configurée." });
  }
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
    || process.env.TWILIO_AUTH_TOKEN
    || process.env.DATABASE_URL;
  if (!hashSecret) throw new Error("RATE_LIMIT_HASH_SECRET or a persistent server-side secret must be configured.");
  return crypto.createHmac("sha256", hashSecret).update(value || "unknown").digest("hex");
}

function hashSmsLimitKey(value) {
  return getLimitHash(value);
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

async function reserveBookingAttempt(ip) {
  if (!sql) return null;
  const ipHash = getLimitHash(ip);
  const [, , , inserted] = await sql.transaction([
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${"booking-limit:" + ipHash}, 0))`,
    sql`
      DELETE FROM booking_attempts
      WHERE attempted_at < NOW() - INTERVAL '24 hours'
    `,
    sql`
      DELETE FROM sms_attempts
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

function reserveLocalSmsAttempts(ip, recipients) {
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

async function createReservation(reservation, ip, recipients) {
  if (sql) {
    const ipHash = getLimitHash(ip);
    const phoneHashes = recipients.map(hashSmsLimitKey);
    const lockKeys = [
      `reservation:${reservation.date}`,
      `sms-ip:${ipHash}`,
      ...phoneHashes.map((hash) => `sms-phone:${hash}`)
    ];
    const locks = [...new Set(lockKeys)].sort().map(
      (key) => sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`
    );
    const results = await sql.transaction([
      ...locks,
      sql`
        WITH requested_sms AS (
          SELECT phone_hash, COUNT(*)::int AS requested_count
          FROM unnest(${phoneHashes}::text[]) AS requested(phone_hash)
          GROUP BY phone_hash
        ),
        sms_allowed AS (
          SELECT
            (
              (
                SELECT COUNT(*)
                FROM sms_attempts
                WHERE ip_hash = ${ipHash}
                  AND attempted_at > NOW() - INTERVAL '1 hour'
              ) + ${recipients.length} <= ${smsLimit}
            )
            AND NOT EXISTS (
              SELECT 1
              FROM requested_sms
              WHERE requested_count + (
                SELECT COUNT(*)
                FROM sms_attempts
                WHERE phone_hash = requested_sms.phone_hash
                  AND attempted_at > NOW() - INTERVAL '1 hour'
              ) > ${smsLimit}
            ) AS allowed
        ),
        inserted_reservation AS (
          INSERT INTO reservations (
            id, service, service_name, duration, price,
            appointment_date, appointment_time, start_minutes,
            address, customer_name, phone_e164, created_at
          )
          SELECT
            ${reservation.id}, ${reservation.service}, ${reservation.serviceName},
            ${reservation.duration}, ${reservation.price}, ${reservation.date}::date,
            ${reservation.time}, ${reservation.startMinutes}, ${reservation.address},
            ${reservation.name}, ${reservation.phone}, ${reservation.createdAt}::timestamptz
          FROM sms_allowed
          WHERE sms_allowed.allowed
            AND NOT EXISTS (
              SELECT 1
              FROM reservations existing
              WHERE existing.appointment_date = ${reservation.date}::date
                AND existing.start_minutes < ${reservation.startMinutes + reservation.duration}
                AND ${reservation.startMinutes} < existing.start_minutes + existing.duration
            )
          RETURNING id
        ),
        inserted_sms AS (
          INSERT INTO sms_attempts (ip_hash, phone_hash)
          SELECT ${ipHash}, requested_sms.phone_hash
          FROM requested_sms
          CROSS JOIN inserted_reservation
          RETURNING phone_hash
        )
        SELECT
          (SELECT COUNT(*)::int FROM inserted_reservation) AS reservations_created,
          sms_allowed.allowed AS sms_allowed
        FROM sms_allowed
      `
    ]);
    const result = results.at(-1);

    return {
      created: result[0]?.reservations_created === 1,
      smsAllowed: result[0]?.sms_allowed === true
    };
  }

  if (recipients.length && !reserveLocalSmsAttempts(ip, recipients)) {
    return { created: false, smsAllowed: false };
  }
  return { created: saveLocalReservation(reservation), smsAllowed: true };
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
    turnstileEnabled: turnstileConfigured && bookingStorageConfigured,
    turnstileSiteKey: turnstileConfigured && bookingStorageConfigured ? turnstileSiteKey : null,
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
    if (minute % 30 !== 0 || hour > 23 || minute > 59) {
      return response.status(400).json({ error: "Créneau invalide." });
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
      createdAt: new Date().toISOString()
    };

    const client = getTwilioClient();
    let sms = { customer: { status: "not_configured" }, barber: { status: "not_configured" } };
    const recipients = [];
    if (client) {
      recipients.push(reservation.phone);
      if (barberPhone) recipients.push(barberPhone);
    }

    const creation = await createReservation(reservation, request.ip, recipients);
    if (!creation.smsAllowed) {
      return response.status(429).json({
        error: "Limite atteinte : deux SMS maximum par heure pour cette adresse IP ou ce numéro."
      });
    }
    if (!creation.created) {
      return response.status(409).json({ error: "Ce créneau vient d'être réservé. Choisissez-en un autre." });
    }

    if (client) {
      const dateLabel = new Date(`${date}T12:00:00`).toLocaleDateString("fr-CA", {
        timeZone: "America/Toronto",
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
