const { createServer } = require("node:http");
const { randomBytes, createHash, timingSafeEqual } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = __dirname;
const INITIAL_MENU = JSON.parse(fs.readFileSync(path.join(ROOT, "menu.json"), "utf8"));
const NINETY_NINERS_NAMES = new Set([
  "Rosie's Fried Chicken",
  "Rosie's Porkchop",
  "Pork BBQ (2 pcs)",
  "Pork Sisig",
  "Chicken Sisig",
  "Sizzling Beefy Garlic Steak",
  "Sizzling Burger Steak",
  "Sweet and Sour Pork",
  "Sweet and Sour Fish",
  "Sweet and Sour Chicken",
  "Chicken Pastil",
  "Chicken with Mushroom Steak",
  "Chicken Sweet Chili",
  "Chicken Soy Garlic",
  "Chicken Buffalo",
  "Fish Ala King",
  "Fish Fillet with Corn Sauce",
]);
const NINETY_NINERS = INITIAL_MENU.filter((item) => NINETY_NINERS_NAMES.has(item.name));
const NINETY_NINERS_MIGRATION = "juicy-rosie-99ers-with-rice-v1";
const LEGACY_GENERIC_MENU_NAMES = new Set([
  "Lumpiang Shanghai",
  "Pancit Bihon",
  "Pancit Canton",
  "Lechon Baboy",
  "Lechon Belly",
  "Fried Chicken",
  "Chicken Adobo",
  "Pork Adobo",
  "Beef Caldereta",
  "Pork Menudo",
  "Pork Afritada",
  "Pork BBQ",
  "Chicken BBQ",
  "Lechon Kawali",
  "Crispy Pata",
  "Beef Kare-Kare",
  "Beef Steak",
  "Chopsuey",
  "Pinakbet",
  "Ginataang Gulay",
  "Filipino Spaghetti",
  "Carbonara",
  "Baked Macaroni",
  "Embutido",
  "Fish Fillet",
  "Sweet and Sour Fish",
  "Steamed Rice",
  "Java Rice",
  "Garlic Rice",
  "Halo-Halo",
  "Leche Flan",
  "Buko Pandan",
  "Fruit Salad",
]);
const ACCESS_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const SMS_RATE_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_LIVE_SERVER_ORIGINS = [
  "http://127.0.0.1:5500",
  "http://localhost:5500",
];
const POLICY_VERSION = "2026-12-01-v2";
const PAYMENT_METHODS = new Set(["GCash", "Bank Transfer", "Cash at Counter"]);
const PAYMENT_INSTRUCTIONS = {
  "GCash": process.env.GCASH_PAYMENT_INSTRUCTIONS ||
    "Pay the selected amount (50% deposit or full payment). Any remaining balance is due at the counter before the food is released.",
  "Bank Transfer": process.env.BANK_TRANSFER_PAYMENT_INSTRUCTIONS ||
    "Pay the selected amount (50% deposit or full payment). Any remaining balance is due at the counter before the food is released.",
  "Cash at Counter": process.env.CASH_AT_COUNTER_INSTRUCTIONS ||
    "Pay the selected 50% deposit or full payment at the restaurant counter. Any remaining balance is due before the food is released. Provide your reservation access code.",
};
const PAYMENT_ACCOUNTS = {
  "GCash": {
    accountName: process.env.GCASH_ACCOUNT_NAME?.trim() || "",
    accountNumber: process.env.GCASH_ACCOUNT_NUMBER?.trim() || "",
  },
  "Bank Transfer": {
    bankName: process.env.BANK_NAME?.trim() || "",
    accountName: process.env.BANK_ACCOUNT_NAME?.trim() || "",
    accountNumber: process.env.BANK_ACCOUNT_NUMBER?.trim() || "",
  },
};
const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".jpg": "image/jpeg",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function jsonResponse(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(JSON.stringify(value));
}

async function readJsonBody(request) {
  if (!request.headers["content-type"]?.includes("application/json")) {
    throw new HttpError(415, "Send data as JSON.");
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, "Request is too large.");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body must be valid JSON.");
  }
}

async function readImageBody(request) {
  const contentType = request.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (!["image/jpeg", "image/png", "image/webp"].includes(contentType)) {
    throw new HttpError(415, "Upload a PNG, JPEG, or WebP image.");
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_IMAGE_BYTES) {
      throw new HttpError(413, "Images must be 5 MB or smaller.");
    }
    chunks.push(chunk);
  }
  const image = Buffer.concat(chunks);
  let detectedType = "";
  if (image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    detectedType = "image/png";
  } else if (image.length >= 3 && image[0] === 255 && image[1] === 216 && image[2] === 255) {
    detectedType = "image/jpeg";
  } else if (image.length >= 12 && image.toString("ascii", 0, 4) === "RIFF" &&
      image.toString("ascii", 8, 12) === "WEBP") {
    detectedType = "image/webp";
  }
  if (detectedType !== contentType) {
    throw new HttpError(400, "The image file does not match its file type.");
  }
  return {
    contentType,
    extension: { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[contentType],
    image,
  };
}

function requiredText(value, field, maxLength) {
  if (typeof value !== "string") {
    throw new HttpError(400, `${field} is required.`);
  }
  const text = value.trim();
  if (!text || text.length > maxLength) {
    throw new HttpError(400, `${field} must be between 1 and ${maxLength} characters.`);
  }
  return text;
}

function manilaToday() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function validateMenuItem(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "Menu item details are required.");
  }
  const name = requiredText(input.name, "Food name", 120);
  const price = Number(input.price);
  if (!Number.isSafeInteger(price) || price < 1) {
    throw new HttpError(400, "Price must be a positive whole number.");
  }
  const unit = requiredText(input.unit, "Unit", 40);
  const img = input.img === undefined || input.img === null ? "" : input.img;
  if (typeof img !== "string" || img.trim().length > 2048) {
    throw new HttpError(400, "Image URL must be 2048 characters or fewer.");
  }
  const imageUrl = img.trim();
  if (imageUrl && !/^\/uploads\/[a-f0-9]{32}\.(?:jpg|png|webp)$/.test(imageUrl)) {
    let parsedImageUrl;
    try {
      parsedImageUrl = new URL(imageUrl);
    } catch {
      throw new HttpError(400, "Image URL must be a valid HTTP or HTTPS URL.");
    }
    if (!["http:", "https:"].includes(parsedImageUrl.protocol)) {
      throw new HttpError(400, "Image URL must be a valid HTTP or HTTPS URL.");
    }
  }
  if (input.available !== undefined && typeof input.available !== "boolean") {
    throw new HttpError(400, "Availability must be true or false.");
  }
  return {
    name,
    price,
    unit,
    img: imageUrl,
    available: input.available !== false,
  };
}

function menuItemFromRow(row) {
  return {
    id: row.id,
    name: row.name,
    price: row.price,
    unit: row.unit,
    img: row.img,
    available: Boolean(row.available),
  };
}

function validateReservation(input, menuItems) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "Reservation details are required.");
  }
  const customer = requiredText(input.customer, "Full name", 120);
  const contact = requiredText(input.contact, "Contact number", 40);
  const date = requiredText(input.date, "Reservation date", 10);
  const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? new Date(`${date}T00:00:00Z`)
    : null;
  if (!parsedDate || Number.isNaN(parsedDate.getTime()) ||
      parsedDate.toISOString().slice(0, 10) !== date || date < manilaToday()) {
    throw new HttpError(400, "Choose a valid reservation date that is today or later.");
  }
  if (!PAYMENT_METHODS.has(input.paymentMethod)) {
    throw new HttpError(400, "Choose a valid payment method.");
  }
  const paymentChoice = input.paymentChoice === undefined
    ? input.paymentMethod === "Cash at Counter" ? "full" : "half"
    : input.paymentChoice;
  if (paymentChoice !== "half" && paymentChoice !== "full") {
    throw new HttpError(400, "Choose to pay half or in full.");
  }
  if (input.policyAccepted !== true) {
    throw new HttpError(400, "You must accept the reservation policy.");
  }
  const guests = Number(input.guests);
  if (!Number.isInteger(guests) || guests < 1 || guests > 10000) {
    throw new HttpError(400, "Number of guests must be between 1 and 10000.");
  }
  if (input.requests !== undefined && input.requests !== null &&
      typeof input.requests !== "string") {
    throw new HttpError(400, "Additional requests must be text.");
  }
  const requests = input.requests ? input.requests.trim() : "";
  if (requests.length > 2000) {
    throw new HttpError(400, "Additional requests must be 2000 characters or fewer.");
  }
  if (!Array.isArray(input.foods) || input.foods.length === 0) {
    throw new HttpError(400, "Select at least one menu item.");
  }

  const menuByName = new Map(menuItems.map((item) => [item.name, item]));
  const selectedNames = new Set();
  const foods = input.foods.map((selected) => {
    if (!selected || typeof selected.name !== "string") {
      throw new HttpError(400, "A selected menu item is invalid.");
    }
    const menuItem = menuByName.get(selected.name);
    const quantity = Number(selected.quantity);
    if (!menuItem || !Number.isInteger(quantity) || quantity < 1 || quantity > 10000) {
      throw new HttpError(400, "A selected menu item or quantity is invalid.");
    }
    if (!menuItem.available) {
      throw new HttpError(409, `${menuItem.name} is sold out. Refresh the menu and choose another item.`);
    }
    if (selectedNames.has(menuItem.name)) {
      throw new HttpError(400, "Each menu item can only be selected once.");
    }
    selectedNames.add(menuItem.name);
    return {
      name: menuItem.name,
      price: menuItem.price,
      unit: menuItem.unit,
      quantity,
      subtotal: menuItem.price * quantity,
    };
  });
  const total = foods.reduce((sum, item) => sum + item.subtotal, 0);
  if (!Number.isSafeInteger(total)) {
    throw new HttpError(400, "Reservation total is too large.");
  }
  return {
    customer,
    contact,
    date,
    location: "Dine-in",
    guests,
    requests,
    paymentMethod: input.paymentMethod,
    paymentChoice,
    policyAcceptedAt: new Date().toISOString(),
    policyVersion: POLICY_VERSION,
    foods,
    total,
    amountDue: paymentChoice === "full" ? total : total / 2,
  };
}

function reservationFromRow(row) {
  return {
    id: row.id,
    accessCode: row.access_code,
    customer: row.customer,
    contact: row.contact,
    date: row.event_date,
    location: row.location,
    guests: row.guests,
    requests: row.requests,
    paymentMethod: row.payment_method,
    paymentChoice: row.payment_choice ||
      (["Pending Full Payment", "Paid in Full"].includes(row.payment_status) ||
       row.payment_method === "Cash at Counter" ? "full" : "half"),
    depositAmount: row.deposit_amount,
    amountDue: row.deposit_amount ||
      (row.payment_method === "Cash at Counter" ? row.total : row.deposit_amount),
    paymentStatus: row.payment_status,
    policyAcceptedAt: row.policy_accepted_at,
    policyVersion: row.policy_version,
    depositPaidAt: row.deposit_paid_at,
    foods: JSON.parse(row.foods_json),
    total: row.total,
    status: row.status,
    preparedAt: row.prepared_at || null,
    archivedAt: row.archived_at || null,
    createdAt: row.created_at,
  };
}

function getCookie(request, name) {
  const cookies = request.headers.cookie || "";
  const cookie = cookies.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
  return cookie ? cookie.slice(name.length + 1) : "";
}

function passwordsMatch(supplied, expected) {
  const suppliedHash = createHash("sha256").update(String(supplied)).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(suppliedHash, expectedHash);
}

function configuredLiveServerOrigins() {
  const configured = process.env.LIVE_SERVER_ORIGINS;
  const values = configured === undefined
    ? DEFAULT_LIVE_SERVER_ORIGINS
    : configured.split(",").map((origin) => origin.trim()).filter(Boolean);
  const origins = new Set();
  for (const value of values) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error(`Invalid LIVE_SERVER_ORIGINS entry: ${value}`);
    }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.origin !== value) {
      throw new Error(`LIVE_SERVER_ORIGINS entries must be HTTP(S) origins without a path: ${value}`);
    }
    origins.add(parsed.origin);
  }
  return origins;
}

function validateSameOrigin(request, additionalAllowedOrigins) {
  const origin = request.headers.origin;
  if (!origin) return;
  try {
    const parsedOrigin = new URL(origin);
    if (parsedOrigin.host !== request.headers.host &&
        !additionalAllowedOrigins.has(parsedOrigin.origin)) {
      throw new HttpError(403, "Cross-origin requests are not allowed.");
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(403, "Request origin is invalid.");
  }
}

function normalizePhilippineMobileNumber(value) {
  const digits = String(value).replace(/\D/g, "");
  if (/^09\d{9}$/.test(digits)) return `63${digits.slice(1)}`;
  if (/^639\d{9}$/.test(digits)) return digits;
  return null;
}

async function sendSemaphoreAccessCode({
  apiKey,
  senderName,
  phoneNumber,
  accessCode,
  fetchImpl,
}) {
  if (!apiKey) return { status: "not_configured" };
  const number = normalizePhilippineMobileNumber(phoneNumber);
  if (!number) return { status: "invalid_number" };

  const body = new URLSearchParams({
    apikey: apiKey,
    number,
    message: `Food Reservation access code: ${accessCode}. Use this code to check your reservation.`,
  });
  if (senderName) body.set("sendername", senderName);

  let response;
  try {
    response = await fetchImpl("https://api.semaphore.co/api/v4/messages", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    console.error("Semaphore SMS request failed.", error.name || "Unknown error");
    return { status: "failed" };
  }

  if (!response.ok) {
    console.error(`Semaphore SMS request returned HTTP ${response.status}.`);
    return { status: "failed" };
  }

  let messages;
  try {
    messages = await response.json();
  } catch (error) {
    console.error("Semaphore SMS response was not valid JSON.", error.name || "Unknown error");
    return { status: "failed" };
  }
  const providerStatus = Array.isArray(messages) ? messages[0]?.status : null;
  if (providerStatus === "Sent") return { status: "sent" };
  if (providerStatus === "Queued" || providerStatus === "Pending") {
    return { status: "queued" };
  }

  console.error("Semaphore did not accept the reservation access-code SMS.");
  return { status: "failed" };
}

function createReservationServer(options = {}) {
  const adminPassword = options.adminPassword || process.env.ADMIN_PASSWORD;
  if (!adminPassword || adminPassword.length < 12) {
    throw new Error("Set ADMIN_PASSWORD to a unique password with at least 12 characters.");
  }
  const semaphoreApiKey = String(
    options.semaphoreApiKey ?? process.env.SEMAPHORE_API_KEY ?? ""
  ).trim();
  const semaphoreSenderName = String(
    options.semaphoreSenderName ?? process.env.SEMAPHORE_SENDER_NAME ?? ""
  ).trim();
  const smsFetch = options.smsFetch || globalThis.fetch;

  const databasePath = options.databasePath || process.env.DATABASE_PATH ||
    path.join(ROOT, "data", "reservations.sqlite");
  if (databasePath !== ":memory:") {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  }
  const imageDirectory = options.imageDirectory || path.join(
    databasePath === ":memory:" ? path.join(ROOT, "data") : path.dirname(databasePath),
    "food-images"
  );
  fs.mkdirSync(imageDirectory, { recursive: true });
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE IF NOT EXISTS reservations (
      id INTEGER PRIMARY KEY,
      access_code TEXT NOT NULL UNIQUE,
      customer TEXT NOT NULL,
      contact TEXT NOT NULL,
      event_date TEXT NOT NULL,
      location TEXT NOT NULL,
      guests INTEGER NOT NULL,
      requests TEXT NOT NULL,
      payment_method TEXT NOT NULL,
      payment_choice TEXT,
      deposit_amount REAL NOT NULL,
      payment_status TEXT NOT NULL DEFAULT 'Pending Deposit',
      policy_accepted_at TEXT,
      policy_version TEXT,
      deposit_paid_at TEXT,
      foods_json TEXT NOT NULL,
      total INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pending',
      prepared_at TEXT,
      archived_at TEXT,
      created_at TEXT NOT NULL
    );
  `);
  const reservationColumns = new Set(database.prepare("PRAGMA table_info(reservations)")
    .all().map((column) => column.name));
  const migrations = [
    ["payment_method", "TEXT NOT NULL DEFAULT 'Not recorded'"],
    ["payment_choice", "TEXT"],
    ["deposit_amount", "REAL NOT NULL DEFAULT 0"],
    ["payment_status", "TEXT NOT NULL DEFAULT 'Not recorded'"],
    ["policy_accepted_at", "TEXT"],
    ["policy_version", "TEXT"],
    ["deposit_paid_at", "TEXT"],
    ["prepared_at", "TEXT"],
    ["archived_at", "TEXT"],
  ];
  for (const [column, definition] of migrations) {
    if (!reservationColumns.has(column)) {
      database.exec(`ALTER TABLE reservations ADD COLUMN ${column} ${definition}`);
    }
  }
  database.exec(`
    UPDATE reservations
    SET payment_choice = CASE
      WHEN payment_status IN ('Pending Full Payment', 'Paid in Full') THEN 'full'
      WHEN payment_status IN ('Pending Deposit', 'Deposit Paid') THEN 'half'
      WHEN payment_method = 'Cash at Counter' THEN 'full'
      ELSE 'half'
    END
    WHERE payment_choice IS NULL OR payment_choice NOT IN ('half', 'full')
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS menu_items (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      price INTEGER NOT NULL,
      unit TEXT NOT NULL,
      img TEXT NOT NULL DEFAULT '',
      available INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS menu_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const existingMenuItems = database.prepare("SELECT name, price, unit, img FROM menu_items").all();
  const isLegacyGenericMenu = existingMenuItems.length > 0 &&
    existingMenuItems.every(({ name }) => LEGACY_GENERIC_MENU_NAMES.has(name));
  const isStarterMenuWithoutImages = (
    existingMenuItems.length === INITIAL_MENU.length ||
    existingMenuItems.length === INITIAL_MENU.length - NINETY_NINERS.length
  ) &&
    existingMenuItems.every((existingItem) => {
      const starterItem = INITIAL_MENU.find((item) => item.name === existingItem.name);
      return starterItem &&
        starterItem.price === existingItem.price &&
        starterItem.unit === existingItem.unit &&
        existingItem.img === "";
    });
  if (existingMenuItems.length === 0 || isLegacyGenericMenu) {
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec("DELETE FROM menu_items");
      const insertMenuItem = database.prepare(`
        INSERT INTO menu_items (name, price, unit, img, available)
        VALUES (?, ?, ?, ?, 1)
      `);
      for (const item of INITIAL_MENU) {
        insertMenuItem.run(item.name, item.price, item.unit, item.img || "");
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  } else if (isStarterMenuWithoutImages) {
    database.exec("BEGIN IMMEDIATE");
    try {
      const updateMenuImage = database.prepare(
        "UPDATE menu_items SET img = ? WHERE name = ? AND img = ''"
      );
      for (const item of INITIAL_MENU) {
        updateMenuImage.run(item.img || "", item.name);
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  const ninetyNinersMigration = database.prepare(
    "SELECT name FROM menu_migrations WHERE name = ?"
  ).get(NINETY_NINERS_MIGRATION);
  if (!ninetyNinersMigration) {
    database.exec("BEGIN IMMEDIATE");
    try {
      const insertMenuItem = database.prepare(`
        INSERT INTO menu_items (name, price, unit, img, available)
        VALUES (?, ?, ?, ?, 1)
        ON CONFLICT(name) DO NOTHING
      `);
      for (const item of NINETY_NINERS) {
        insertMenuItem.run(item.name, item.price, item.unit, item.img || "");
      }
      database.prepare("INSERT INTO menu_migrations (name) VALUES (?)")
        .run(NINETY_NINERS_MIGRATION);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  const sessions = new Map();
  const loginAttempts = new Map();
  const lookupAttempts = new Map();
  const smsAttempts = new Map();
  const secureCookies = process.env.NODE_ENV === "production";
  const liveServerOrigins = secureCookies ? new Set() : configuredLiveServerOrigins();

  function getAdminSession(request) {
    const token = getCookie(request, "food_admin_session");
    const session = sessions.get(token);
    if (!session) return false;
    if (session.expiresAt <= Date.now()) {
      sessions.delete(token);
      return false;
    }
    return true;
  }

  function issueSession(response) {
    for (const [token, session] of sessions) {
      if (session.expiresAt <= Date.now()) sessions.delete(token);
    }
    const token = randomBytes(32).toString("base64url");
    sessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS });
    const secure = secureCookies ? "; Secure" : "";
    response.setHeader(
      "Set-Cookie",
      `food_admin_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`
    );
  }

  function expireSession(request, response) {
    sessions.delete(getCookie(request, "food_admin_session"));
    const secure = secureCookies ? "; Secure" : "";
    response.setHeader(
      "Set-Cookie",
      `food_admin_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`
    );
  }

  function checkRateLimit(map, key, windowMs, maximum) {
    const now = Date.now();
    const current = map.get(key);
    if (!current || current.expiresAt <= now) {
      map.set(key, { count: 0, expiresAt: now + windowMs });
      return 0;
    }
    return current.count >= maximum ? Math.ceil((current.expiresAt - now) / 1000) : 0;
  }

  function recordAttempt(map, key, windowMs) {
    const now = Date.now();
    const current = map.get(key);
    if (!current || current.expiresAt <= now) {
      map.set(key, { count: 1, expiresAt: now + windowMs });
      return;
    }
    current.count += 1;
  }

  async function notifyReservationAccessCode(request, contact, accessCode) {
    if (!semaphoreApiKey) return { status: "not_configured" };
    const number = normalizePhilippineMobileNumber(contact);
    if (!number) return { status: "invalid_number" };

    const phoneKey = `phone:${number}`;
    const ipKey = `ip:${request.socket.remoteAddress || "unknown"}`;
    const phoneRetryAfter = checkRateLimit(smsAttempts, phoneKey, SMS_RATE_WINDOW_MS, 3);
    const ipRetryAfter = checkRateLimit(smsAttempts, ipKey, SMS_RATE_WINDOW_MS, 10);
    if (phoneRetryAfter || ipRetryAfter) return { status: "rate_limited" };
    recordAttempt(smsAttempts, phoneKey, SMS_RATE_WINDOW_MS);
    recordAttempt(smsAttempts, ipKey, SMS_RATE_WINDOW_MS);

    return sendSemaphoreAccessCode({
      apiKey: semaphoreApiKey,
      senderName: semaphoreSenderName,
      phoneNumber: contact,
      accessCode,
      fetchImpl: smsFetch,
    });
  }

  function getByAccessCode(code) {
    return database.prepare("SELECT * FROM reservations WHERE access_code = ?")
      .get(code.toUpperCase());
  }

  const server = createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    if (secureCookies) {
      response.setHeader("Strict-Transport-Security", "max-age=31536000");
    }
    const requestOrigin = request.headers.origin;
    if (requestOrigin && liveServerOrigins.has(requestOrigin)) {
      response.setHeader("Access-Control-Allow-Origin", requestOrigin);
      response.setHeader("Access-Control-Allow-Credentials", "true");
      response.setHeader("Vary", "Origin");
    }
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    const ip = request.socket.remoteAddress || "unknown";

    try {
      if (request.method === "OPTIONS") {
        const requestedMethod = request.headers["access-control-request-method"];
        const requestedHeaders = (request.headers["access-control-request-headers"] || "")
          .split(",").map((header) => header.trim().toLowerCase()).filter(Boolean);
        if (!url.pathname.startsWith("/api/") || !requestOrigin ||
            !liveServerOrigins.has(requestOrigin) ||
            !["GET", "POST", "PUT", "DELETE"].includes(requestedMethod) ||
            requestedHeaders.some((header) => header !== "content-type")) {
          return jsonResponse(response, 403, { error: "Cross-origin requests are not allowed." });
        }
        response.writeHead(204, {
          "Access-Control-Allow-Origin": requestOrigin,
          "Access-Control-Allow-Credentials": "true",
          "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "600",
          "Vary": "Origin",
        });
        response.end();
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/health") {
        return jsonResponse(response, 200, { ok: true });
      }
      if (request.method === "GET" && url.pathname === "/api/menu") {
        const rows = database.prepare("SELECT * FROM menu_items ORDER BY id").all();
        return jsonResponse(response, 200, rows.map(menuItemFromRow));
      }
      if (request.method === "GET" && url.pathname === "/api/payment-instructions") {
        return jsonResponse(response, 200, {
          instructions: PAYMENT_INSTRUCTIONS,
          accounts: PAYMENT_ACCOUNTS,
        });
      }
      if (request.method === "POST" && url.pathname === "/api/reservations") {
        validateSameOrigin(request, liveServerOrigins);
        const menuItems = database.prepare("SELECT * FROM menu_items ORDER BY id")
          .all().map(menuItemFromRow);
        const reservation = validateReservation(await readJsonBody(request), menuItems);
        let row;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const bytes = randomBytes(10);
          const accessCode = Array.from(bytes, (byte) =>
            ACCESS_CODE_ALPHABET[byte & 31]).join("");
          try {
            const result = database.prepare(`
              INSERT INTO reservations
                (access_code, customer, contact, event_date, location, guests,
                 requests, payment_method, payment_choice, deposit_amount, payment_status,
                 policy_accepted_at, policy_version, foods_json, total, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              accessCode,
              reservation.customer,
              reservation.contact,
              reservation.date,
              reservation.location,
              reservation.guests,
              reservation.requests,
              reservation.paymentMethod,
              reservation.paymentChoice,
              reservation.amountDue,
              reservation.paymentChoice === "full"
                ? "Pending Full Payment"
                : "Pending Deposit",
              reservation.policyAcceptedAt,
              reservation.policyVersion,
              JSON.stringify(reservation.foods),
              reservation.total,
              new Date().toISOString()
            );
            row = database.prepare("SELECT * FROM reservations WHERE id = ?")
              .get(Number(result.lastInsertRowid));
            break;
          } catch (error) {
            if (!String(error.code).includes("CONSTRAINT") || attempt === 4) throw error;
          }
        }
        const smsNotification = await notifyReservationAccessCode(
          request,
          reservation.contact,
          row.access_code
        );
        return jsonResponse(response, 201, {
          ...reservationFromRow(row),
          smsNotification,
        });
      }
      const reservationMatch = url.pathname.match(/^\/api\/reservations\/([a-z0-9]{10})$/i);
      if (reservationMatch && request.method === "GET") {
        const retryAfter = checkRateLimit(lookupAttempts, ip, 60 * 1000, 60);
        if (retryAfter) {
          return jsonResponse(response, 429, { error: "Too many lookup attempts. Try again shortly." }, {
            "Retry-After": String(retryAfter),
          });
        }
        lookupAttempts.get(ip).count += 1;
        const row = getByAccessCode(reservationMatch[1]);
        if (!row) return jsonResponse(response, 404, { error: "Reservation not found." });
        return jsonResponse(response, 200, reservationFromRow(row));
      }
      if (reservationMatch && request.method === "DELETE") {
        validateSameOrigin(request, liveServerOrigins);
        const row = getByAccessCode(reservationMatch[1]);
        if (!row) return jsonResponse(response, 404, { error: "Reservation not found." });
        if (row.status !== "Pending" || row.prepared_at) {
          return jsonResponse(response, 409, { error: "This reservation can no longer be cancelled." });
        }
        database.prepare("UPDATE reservations SET status = 'Cancelled' WHERE id = ?").run(row.id);
        return jsonResponse(response, 200, reservationFromRow(
          database.prepare("SELECT * FROM reservations WHERE id = ?").get(row.id)
        ));
      }
      if (request.method === "POST" && url.pathname === "/api/admin/login") {
        validateSameOrigin(request, liveServerOrigins);
        const retryAfter = checkRateLimit(loginAttempts, ip, LOGIN_WINDOW_MS, MAX_LOGIN_ATTEMPTS);
        if (retryAfter) {
          return jsonResponse(response, 429, { error: "Too many login attempts. Try again later." }, {
            "Retry-After": String(retryAfter),
          });
        }
        const body = await readJsonBody(request);
        if (!body || typeof body.password !== "string" ||
            !passwordsMatch(body.password, adminPassword)) {
          recordAttempt(loginAttempts, ip, LOGIN_WINDOW_MS);
          return jsonResponse(response, 401, { error: "Invalid admin password." });
        }
        loginAttempts.delete(ip);
        issueSession(response);
        return jsonResponse(response, 200, { authenticated: true });
      }
      if (request.method === "GET" && url.pathname === "/api/admin/session") {
        if (!getAdminSession(request)) {
          return jsonResponse(response, 401, { error: "Admin login required." });
        }
        return jsonResponse(response, 200, { authenticated: true });
      }
      if (request.method === "POST" && url.pathname === "/api/admin/logout") {
        validateSameOrigin(request, liveServerOrigins);
        if (getAdminSession(request)) expireSession(request, response);
        return jsonResponse(response, 200, { authenticated: false });
      }
      if (request.method === "GET" && url.pathname === "/api/admin/reservations") {
        if (!getAdminSession(request)) {
          return jsonResponse(response, 401, { error: "Admin login required." });
        }
        const showArchived = url.searchParams.get("archived") === "1";
        const rows = database.prepare(showArchived
          ? "SELECT * FROM reservations WHERE archived_at IS NOT NULL ORDER BY id DESC"
          : "SELECT * FROM reservations WHERE archived_at IS NULL ORDER BY id DESC"
        ).all();
        return jsonResponse(response, 200, rows.map(reservationFromRow));
      }
      if (request.method === "GET" && url.pathname === "/api/admin/menu") {
        if (!getAdminSession(request)) {
          return jsonResponse(response, 401, { error: "Admin login required." });
        }
        const rows = database.prepare("SELECT * FROM menu_items ORDER BY id").all();
        return jsonResponse(response, 200, rows.map(menuItemFromRow));
      }
      if (request.method === "POST" && url.pathname === "/api/admin/menu/image") {
        validateSameOrigin(request, liveServerOrigins);
        if (!getAdminSession(request)) {
          return jsonResponse(response, 401, { error: "Admin login required." });
        }
        const { image, extension } = await readImageBody(request);
        const fileName = `${randomBytes(16).toString("hex")}.${extension}`;
        await fs.promises.writeFile(path.join(imageDirectory, fileName), image, { flag: "wx" });
        return jsonResponse(response, 201, { imageUrl: `/uploads/${fileName}` });
      }
      if (request.method === "POST" && url.pathname === "/api/admin/menu") {
        validateSameOrigin(request, liveServerOrigins);
        if (!getAdminSession(request)) {
          return jsonResponse(response, 401, { error: "Admin login required." });
        }
        const item = validateMenuItem(await readJsonBody(request));
        try {
          const result = database.prepare(`
            INSERT INTO menu_items (name, price, unit, img, available)
            VALUES (?, ?, ?, ?, ?)
          `).run(item.name, item.price, item.unit, item.img, Number(item.available));
          const row = database.prepare("SELECT * FROM menu_items WHERE id = ?")
            .get(Number(result.lastInsertRowid));
          return jsonResponse(response, 201, menuItemFromRow(row));
        } catch (error) {
          if (error.code === "ERR_SQLITE_CONSTRAINT_UNIQUE") {
            throw new HttpError(409, "A food with that name already exists.");
          }
          throw error;
        }
      }
      const menuItemMatch = url.pathname.match(/^\/api\/admin\/menu\/(\d+)$/);
      if (request.method === "PUT" && menuItemMatch) {
        validateSameOrigin(request, liveServerOrigins);
        if (!getAdminSession(request)) {
          return jsonResponse(response, 401, { error: "Admin login required." });
        }
        const item = validateMenuItem(await readJsonBody(request));
        const id = Number(menuItemMatch[1]);
        const existing = database.prepare("SELECT id FROM menu_items WHERE id = ?").get(id);
        if (!existing) return jsonResponse(response, 404, { error: "Menu item not found." });
        try {
          database.prepare(`
            UPDATE menu_items
            SET name = ?, price = ?, unit = ?, img = ?, available = ?
            WHERE id = ?
          `).run(item.name, item.price, item.unit, item.img, Number(item.available), id);
          const row = database.prepare("SELECT * FROM menu_items WHERE id = ?").get(id);
          return jsonResponse(response, 200, menuItemFromRow(row));
        } catch (error) {
          if (error.code === "ERR_SQLITE_CONSTRAINT_UNIQUE") {
            throw new HttpError(409, "A food with that name already exists.");
          }
          throw error;
        }
      }
      if (request.method === "DELETE" && menuItemMatch) {
        validateSameOrigin(request, liveServerOrigins);
        if (!getAdminSession(request)) {
          return jsonResponse(response, 401, { error: "Admin login required." });
        }
        const result = database.prepare("DELETE FROM menu_items WHERE id = ?")
          .run(Number(menuItemMatch[1]));
        if (result.changes === 0) {
          return jsonResponse(response, 404, { error: "Menu item not found." });
        }
        return jsonResponse(response, 200, { deleted: true });
      }
      const paymentConfirmationMatch =
        url.pathname.match(/^\/api\/admin\/reservations\/(\d+)\/confirm-(?:payment|deposit)$/);
      if (request.method === "POST" && paymentConfirmationMatch) {
        validateSameOrigin(request, liveServerOrigins);
        if (!getAdminSession(request)) {
          return jsonResponse(response, 401, { error: "Admin login required." });
        }
        const row = database.prepare("SELECT * FROM reservations WHERE id = ?")
          .get(Number(paymentConfirmationMatch[1]));
        if (!row) return jsonResponse(response, 404, { error: "Reservation not found." });
        const acceptableStatuses = row.payment_choice === "full"
          ? ["Pending Full Payment"]
          : ["Pending Deposit"];
        if (row.archived_at || row.status !== "Pending" ||
            !acceptableStatuses.includes(row.payment_status)) {
          return jsonResponse(response, 409, { error: "This payment cannot be confirmed." });
        }
        database.prepare(`
          UPDATE reservations
          SET status = 'Confirmed', payment_status = ?, deposit_paid_at = ?
          WHERE id = ?
        `).run(
          row.payment_choice === "full" ? "Paid in Full" : "Deposit Paid",
          new Date().toISOString(),
          row.id
        );
        const updated = database.prepare("SELECT * FROM reservations WHERE id = ?").get(row.id);
        return jsonResponse(response, 200, reservationFromRow(updated));
      }
      const reservationPreparationMatch =
        url.pathname.match(/^\/api\/admin\/reservations\/(\d+)\/prepare$/);
      if (request.method === "POST" && reservationPreparationMatch) {
        validateSameOrigin(request, liveServerOrigins);
        if (!getAdminSession(request)) {
          return jsonResponse(response, 401, { error: "Admin login required." });
        }
        const row = database.prepare("SELECT * FROM reservations WHERE id = ?")
          .get(Number(reservationPreparationMatch[1]));
        if (!row) return jsonResponse(response, 404, { error: "Reservation not found." });
        if (row.archived_at || !["Pending", "Confirmed"].includes(row.status)) {
          return jsonResponse(response, 409, {
            error: "Only active reservations can be marked as prepared.",
          });
        }
        if (row.prepared_at) {
          return jsonResponse(response, 409, {
            error: "This reservation has already been marked as prepared.",
          });
        }
        const result = database.prepare(`
          UPDATE reservations
          SET prepared_at = ?
          WHERE id = ? AND prepared_at IS NULL AND status IN ('Pending', 'Confirmed')
        `).run(new Date().toISOString(), row.id);
        if (result.changes !== 1) {
          return jsonResponse(response, 409, {
            error: "This reservation can no longer be marked as prepared.",
          });
        }
        const updated = database.prepare("SELECT * FROM reservations WHERE id = ?").get(row.id);
        return jsonResponse(response, 200, reservationFromRow(updated));
      }
      const reservationArchiveMatch =
        url.pathname.match(/^\/api\/admin\/reservations\/(\d+)\/archive$/);
      if (request.method === "POST" && reservationArchiveMatch) {
        validateSameOrigin(request, liveServerOrigins);
        if (!getAdminSession(request)) {
          return jsonResponse(response, 401, { error: "Admin login required." });
        }
        const row = database.prepare("SELECT * FROM reservations WHERE id = ?")
          .get(Number(reservationArchiveMatch[1]));
        if (!row) return jsonResponse(response, 404, { error: "Reservation not found." });
        if (row.archived_at) {
          return jsonResponse(response, 409, { error: "This reservation is already archived." });
        }
        if (!["Cancelled", "Completed"].includes(row.status) && !row.prepared_at) {
          return jsonResponse(response, 409, {
            error: "Only cancelled, completed, or prepared reservations can be archived.",
          });
        }
        const result = database.prepare(`
          UPDATE reservations
          SET archived_at = ?
          WHERE id = ? AND archived_at IS NULL
        `).run(new Date().toISOString(), row.id);
        if (result.changes !== 1) {
          return jsonResponse(response, 409, { error: "This reservation could not be archived." });
        }
        const updated = database.prepare("SELECT * FROM reservations WHERE id = ?").get(row.id);
        return jsonResponse(response, 200, reservationFromRow(updated));
      }
      const reservationRestoreMatch =
        url.pathname.match(/^\/api\/admin\/reservations\/(\d+)\/restore$/);
      if (request.method === "POST" && reservationRestoreMatch) {
        validateSameOrigin(request, liveServerOrigins);
        if (!getAdminSession(request)) {
          return jsonResponse(response, 401, { error: "Admin login required." });
        }
        const row = database.prepare("SELECT * FROM reservations WHERE id = ?")
          .get(Number(reservationRestoreMatch[1]));
        if (!row) return jsonResponse(response, 404, { error: "Reservation not found." });
        if (!row.archived_at) {
          return jsonResponse(response, 409, { error: "This reservation is not archived." });
        }
        const result = database.prepare(`
          UPDATE reservations
          SET archived_at = NULL
          WHERE id = ? AND archived_at IS NOT NULL
        `).run(row.id);
        if (result.changes !== 1) {
          return jsonResponse(response, 409, { error: "This reservation could not be restored." });
        }
        const updated = database.prepare("SELECT * FROM reservations WHERE id = ?").get(row.id);
        return jsonResponse(response, 200, reservationFromRow(updated));
      }
      const reservationCompletionMatch =
        url.pathname.match(/^\/api\/admin\/reservations\/(\d+)\/complete$/);
      if (request.method === "POST" && reservationCompletionMatch) {
        validateSameOrigin(request, liveServerOrigins);
        if (!getAdminSession(request)) {
          return jsonResponse(response, 401, { error: "Admin login required." });
        }
        const row = database.prepare("SELECT * FROM reservations WHERE id = ?")
          .get(Number(reservationCompletionMatch[1]));
        if (!row) return jsonResponse(response, 404, { error: "Reservation not found." });
        if (row.archived_at || row.status !== "Confirmed" ||
            !["Deposit Paid", "Paid in Full"].includes(row.payment_status)) {
          return jsonResponse(response, 409, {
            error: "Only confirmed reservations with payment received can be marked completed.",
          });
        }
        database.prepare("UPDATE reservations SET status = 'Completed' WHERE id = ?").run(row.id);
        const updated = database.prepare("SELECT * FROM reservations WHERE id = ?").get(row.id);
        return jsonResponse(response, 200, reservationFromRow(updated));
      }
      if (url.pathname.startsWith("/api/")) {
        return jsonResponse(response, 404, { error: "API endpoint not found." });
      }
      const uploadedImageMatch = url.pathname.match(/^\/uploads\/([a-f0-9]{32}\.(?:jpg|png|webp))$/);
      if (request.method === "GET" && uploadedImageMatch) {
        const filePath = path.join(imageDirectory, uploadedImageMatch[1]);
        let image;
        try {
          image = await fs.promises.readFile(filePath);
        } catch (error) {
          if (error.code === "ENOENT") {
            return jsonResponse(response, 404, { error: "Image not found." });
          }
          throw error;
        }
        const contentType = {
          ".jpg": "image/jpeg",
          ".png": "image/png",
          ".webp": "image/webp",
        }[path.extname(filePath)];
        response.writeHead(200, {
          "Cache-Control": "public, max-age=31536000, immutable",
          "Content-Type": contentType,
          "X-Content-Type-Options": "nosniff",
        });
        response.end(image);
        return;
      }
      const imageAssetMatch = request.method === "GET" &&
        url.pathname.match(/^\/assets\/(menu|brand)\/([a-z0-9-]+\.jpg)$/);
      if (imageAssetMatch) {
        const filePath = path.join(ROOT, "assets", imageAssetMatch[1], imageAssetMatch[2]);
        let image;
        try {
          image = await fs.promises.readFile(filePath);
        } catch (error) {
          if (error.code === "ENOENT") {
            return jsonResponse(response, 404, { error: "Image not found." });
          }
          throw error;
        }
        response.writeHead(200, {
          "Cache-Control": "public, max-age=31536000, immutable",
          "Content-Type": MIME_TYPES[".jpg"],
          "X-Content-Type-Options": "nosniff",
        });
        response.end(image);
        return;
      }
      if (request.method === "GET") {
        const files = {
          "/": "foodreservation.html",
          "/foodreservation.html": "foodreservation.html",
          "/style.css": "style.css",
        };
        const fileName = files[url.pathname];
        if (fileName) {
          const filePath = path.join(ROOT, fileName);
          response.writeHead(200, {
            "Cache-Control": "no-cache",
            "Content-Type": MIME_TYPES[path.extname(filePath)],
          });
          return fs.createReadStream(filePath).pipe(response);
        }
      }
      return jsonResponse(response, 404, { error: "Page not found." });
    } catch (error) {
      if (error instanceof HttpError) {
        return jsonResponse(response, error.status, { error: error.message });
      }
      console.error("Reservation server request failed:", error);
      return jsonResponse(response, 500, { error: "The server could not complete this request." });
    }
  });

  return { server, closeDatabase: () => database.close() };
}

if (require.main === module) {
  const { server, closeDatabase } = createReservationServer();
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || "127.0.0.1";
  server.listen(port, host, () => {
    console.log(`Food reservation app listening at http://${host}:${port}`);
  });
  const shutdown = () => {
    server.close(() => {
      closeDatabase();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = { createReservationServer };
