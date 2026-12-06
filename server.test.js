const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createReservationServer } = require("./server");

const adminPassword = "test-admin-password-2026";
const ninetyNinersNames = [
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
];
let app;
let baseUrl;
let server;

before(async () => {
  app = createReservationServer({
    databasePath: ":memory:",
    adminPassword,
    semaphoreApiKey: "",
  });
  server = app.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  app.closeDatabase();
});

test("the starter menu uses Juicy Rosie dishes and published seed prices", async () => {
  const response = await fetch(`${baseUrl}/api/menu`);
  assert.equal(response.status, 200);
  const menu = await response.json();
  assert.equal(menu.find((item) => item.name === "Siomai Silog").price, 55);
  assert.equal(menu.find((item) => item.name === "Chicken Inasal Paa").price, 160);
  assert.equal(menu.find((item) => item.name === "Chicken Wings (3 pcs)").price, 99);
  assert.equal(menu.find((item) => item.name === "Chicken Inasal Pecho (Unlimited Rice)").price, 170);
  assert.equal(menu.some((item) => item.name === "Pancit Bihon"), false);
  assert.equal(menu.length, 46);
  const ninetyNiners = menu.filter((item) => ninetyNinersNames.includes(item.name));
  assert.equal(ninetyNiners.length, 17);
  assert.ok(ninetyNiners.every((item) =>
    item.price === 99 && item.unit === "meal (1 cup rice)"));
  assert.ok(menu.every((item) => item.img.startsWith("/assets/menu/")));
  const logoResponse = await fetch(`${baseUrl}/assets/brand/juicy-rosie-logo.jpg`);
  assert.equal(logoResponse.status, 200);
  assert.equal(logoResponse.headers.get("content-type"), "image/jpeg");
  const imageUrls = [...new Set(menu.map((item) => item.img))];
  const imageResponses = await Promise.all(imageUrls.map((imageUrl) => fetch(`${baseUrl}${imageUrl}`)));
  assert.ok(imageResponses.every((imageResponse) =>
    imageResponse.status === 200 && imageResponse.headers.get("content-type") === "image/jpeg"));
});

test("the previous generic starter menu is replaced on startup", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "food-reservation-seed-menu-"));
  const databasePath = path.join(directory, "reservations.sqlite");
  const legacyDatabase = new DatabaseSync(databasePath);
  legacyDatabase.exec(`
    CREATE TABLE menu_items (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      price INTEGER NOT NULL,
      unit TEXT NOT NULL,
      img TEXT NOT NULL DEFAULT '',
      available INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0, 1))
    );
  `);
  legacyDatabase.prepare(`
    INSERT INTO menu_items (name, price, unit, img, available)
    VALUES ('Pancit Bihon', 450, 'trays', '', 1)
  `).run();
  legacyDatabase.close();

  const migratedApp = createReservationServer({ databasePath, adminPassword });
  try {
    const migratedDatabase = new DatabaseSync(databasePath, { readOnly: true });
    const migratedMenu = migratedDatabase.prepare("SELECT name, price FROM menu_items").all();
    migratedDatabase.close();
    assert.ok(migratedMenu.some((item) => item.name === "Siomai Silog" && item.price === 55));
    assert.equal(migratedMenu.some((item) => item.name === "Pancit Bihon"), false);
  } finally {
    migratedApp.closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("existing Juicy Rosie starter menus receive bundled photos without changing availability", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "food-reservation-image-seed-"));
  const databasePath = path.join(directory, "reservations.sqlite");
  const starterMenu = JSON.parse(fs.readFileSync(path.join(__dirname, "menu.json"), "utf8"));
  const existingDatabase = new DatabaseSync(databasePath);
  existingDatabase.exec(`
    CREATE TABLE menu_items (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      price INTEGER NOT NULL,
      unit TEXT NOT NULL,
      img TEXT NOT NULL DEFAULT '',
      available INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0, 1))
    );
  `);
  const insertMenuItem = existingDatabase.prepare(`
    INSERT INTO menu_items (name, price, unit, img, available)
    VALUES (?, ?, ?, '', ?)
  `);
  for (const [index, item] of starterMenu.entries()) {
    insertMenuItem.run(item.name, item.price, item.unit, index === 0 ? 0 : 1);
  }
  existingDatabase.close();

  const migratedApp = createReservationServer({ databasePath, adminPassword });
  try {
    const migratedDatabase = new DatabaseSync(databasePath, { readOnly: true });
    const migratedMenu = migratedDatabase.prepare("SELECT name, img, available FROM menu_items").all();
    migratedDatabase.close();
    assert.ok(migratedMenu.every((item) => item.img.startsWith("/assets/menu/")));
    assert.equal(migratedMenu.find((item) => item.name === "Chicken Inasal Paa").available, 0);
  } finally {
    migratedApp.closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("the 99'ers migration preserves existing menu edits and reservations", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "food-reservation-99ers-"));
  const databasePath = path.join(directory, "reservations.sqlite");
  const starterMenu = JSON.parse(fs.readFileSync(path.join(__dirname, "menu.json"), "utf8"));
  const existingStarterMenu = starterMenu.filter((item) =>
    !ninetyNinersNames.includes(item.name));
  assert.equal(existingStarterMenu.length, 29);

  const existingDatabase = new DatabaseSync(databasePath);
  existingDatabase.exec(`
    CREATE TABLE menu_items (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      price INTEGER NOT NULL,
      unit TEXT NOT NULL,
      img TEXT NOT NULL DEFAULT '',
      available INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0, 1))
    );
    CREATE TABLE reservations (
      id INTEGER PRIMARY KEY,
      access_code TEXT NOT NULL UNIQUE,
      customer TEXT NOT NULL,
      contact TEXT NOT NULL,
      event_date TEXT NOT NULL,
      location TEXT NOT NULL,
      guests INTEGER NOT NULL,
      requests TEXT NOT NULL,
      foods_json TEXT NOT NULL,
      total INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pending',
      created_at TEXT NOT NULL
    );
    INSERT INTO reservations
      (access_code, customer, contact, event_date, location, guests,
       requests, foods_json, total, status, created_at)
    VALUES
      ('KEEPBOOKING1', 'Existing Customer', '09123456789', '2099-12-31',
       'Existing Venue', 5, '', '[]', 1000, 'Pending', '2026-01-01T00:00:00.000Z');
  `);
  const insertMenuItem = existingDatabase.prepare(`
    INSERT INTO menu_items (name, price, unit, img, available)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const item of existingStarterMenu) {
    insertMenuItem.run(
      item.name,
      item.price,
      item.unit,
      item.img,
      item.name === "Chicken Inasal Paa" ? 0 : 1
    );
  }
  insertMenuItem.run("Chicken Buffalo", 135, "serving", "/custom/buffalo.jpg", 0);
  existingDatabase.close();

  let migratedApp;
  let restartedApp;
  try {
    migratedApp = createReservationServer({ databasePath, adminPassword });
    migratedApp.closeDatabase();
    migratedApp = null;

    const migratedDatabase = new DatabaseSync(databasePath, { readOnly: true });
    const migratedMenu = migratedDatabase.prepare(
      "SELECT name, price, unit, img, available FROM menu_items"
    ).all();
    const preservedBookingCount = migratedDatabase.prepare(
      "SELECT COUNT(*) AS count FROM reservations WHERE access_code = 'KEEPBOOKING1'"
    ).get().count;
    migratedDatabase.close();
    assert.equal(migratedMenu.length, 46);
    assert.equal(migratedMenu.find((item) => item.name === "Chicken Inasal Paa").available, 0);
    assert.deepEqual(
      { ...migratedMenu.find((item) => item.name === "Chicken Buffalo") },
      {
        name: "Chicken Buffalo",
        price: 135,
        unit: "serving",
        img: "/custom/buffalo.jpg",
        available: 0,
      }
    );
    assert.equal(preservedBookingCount, 1);

    const deletedItemDatabase = new DatabaseSync(databasePath);
    deletedItemDatabase.prepare("DELETE FROM menu_items WHERE name = ?").run("Rosie's Porkchop");
    deletedItemDatabase.close();

    restartedApp = createReservationServer({ databasePath, adminPassword });
    restartedApp.closeDatabase();
    restartedApp = null;
    const restartedDatabase = new DatabaseSync(databasePath, { readOnly: true });
    const deletedItem = restartedDatabase.prepare(
      "SELECT name FROM menu_items WHERE name = ?"
    ).get("Rosie's Porkchop");
    restartedDatabase.close();
    assert.equal(deletedItem, undefined);
  } finally {
    if (migratedApp) migratedApp.closeDatabase();
    if (restartedApp) restartedApp.closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("customer reservations use a server-priced menu and can be retrieved by access code", async () => {
  const response = await fetch(`${baseUrl}/api/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      customer: "Test Customer",
      contact: "09123456789",
      date: "2099-12-31",
      location: "Test Venue",
      guests: 10,
      requests: "",
      paymentMethod: "GCash",
      policyAccepted: true,
      foods: [{ name: "Siomai Silog", quantity: 2, price: 1 }],
    }),
  });
  assert.equal(response.status, 201);
  const reservation = await response.json();
  assert.match(reservation.accessCode, /^[A-HJ-NP-Z2-9]{10}$/);
  assert.equal(reservation.total, 110);
  assert.equal(reservation.depositAmount, 55);
  assert.equal(reservation.paymentStatus, "Pending Deposit");
  assert.equal(reservation.foods[0].price, 55);
  assert.equal(reservation.smsNotification.status, "not_configured");

  const lookup = await fetch(`${baseUrl}/api/reservations/${reservation.accessCode.toLowerCase()}`);
  assert.equal(lookup.status, 200);
  assert.equal((await lookup.json()).customer, "Test Customer");

  const missing = await fetch(`${baseUrl}/api/reservations/AAAAAAAAAA`);
  assert.equal(missing.status, 404);

  const cancel = await fetch(`${baseUrl}/api/reservations/${reservation.accessCode}`, {
    method: "DELETE",
  });
  assert.equal(cancel.status, 200);
  assert.equal((await cancel.json()).status, "Cancelled");
});

test("sends reservation access codes through Semaphore without losing bookings on SMS failures", async () => {
  const requests = [];
  const smsFetch = async (url, options) => {
    requests.push({ url, options });
    if (requests.length === 2) return new Response("Provider unavailable", { status: 503 });
    const status = requests.length === 1 ? "Queued" : "Sent";
    return new Response(JSON.stringify([{ status }]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const smsApp = createReservationServer({
    databasePath: ":memory:",
    adminPassword,
    semaphoreApiKey: "test-semaphore-key",
    semaphoreSenderName: "Fork It",
    smsFetch,
  });
  const smsServer = smsApp.server;
  await new Promise((resolve) => smsServer.listen(0, "127.0.0.1", resolve));
  const smsBaseUrl = `http://127.0.0.1:${smsServer.address().port}`;
  const submitReservation = () => fetch(`${smsBaseUrl}/api/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      customer: "SMS Test Customer",
      contact: "0912 345 6789",
      date: "2099-12-31",
      location: "Test Venue",
      guests: 4,
      paymentMethod: "GCash",
      policyAccepted: true,
      foods: [{ name: "Siomai Silog", quantity: 1 }],
    }),
  });

  try {
    const queuedResponse = await submitReservation();
    assert.equal(queuedResponse.status, 201);
    const queuedReservation = await queuedResponse.json();
    assert.equal(queuedReservation.smsNotification.status, "queued");
    const smsRequest = requests[0];
    assert.equal(smsRequest.url, "https://api.semaphore.co/api/v4/messages");
    assert.equal(smsRequest.options.method, "POST");
    const smsBody = new URLSearchParams(smsRequest.options.body);
    assert.equal(smsBody.get("apikey"), "test-semaphore-key");
    assert.equal(smsBody.get("number"), "639123456789");
    assert.equal(smsBody.get("sendername"), "Fork It");
    assert.ok(smsBody.get("message").includes(queuedReservation.accessCode));

    const failedResponse = await submitReservation();
    assert.equal(failedResponse.status, 201);
    const failedReservation = await failedResponse.json();
    assert.match(failedReservation.accessCode, /^[A-HJ-NP-Z2-9]{10}$/);
    assert.equal(failedReservation.smsNotification.status, "failed");

    const sentResponse = await submitReservation();
    assert.equal(sentResponse.status, 201);
    assert.equal((await sentResponse.json()).smsNotification.status, "sent");

    const rateLimitedResponse = await submitReservation();
    assert.equal(rateLimitedResponse.status, 201);
    const rateLimitedReservation = await rateLimitedResponse.json();
    assert.match(rateLimitedReservation.accessCode, /^[A-HJ-NP-Z2-9]{10}$/);
    assert.equal(rateLimitedReservation.smsNotification.status, "rate_limited");
    assert.equal(requests.length, 3);
  } finally {
    await new Promise((resolve, reject) => {
      smsServer.close((error) => error ? reject(error) : resolve());
    });
    smsApp.closeDatabase();
  }
});

test("payment instructions include blank editable account details by method", async () => {
  const response = await fetch(`${baseUrl}/api/payment-instructions`);
  assert.equal(response.status, 200);
  const paymentDetails = await response.json();
  assert.equal(paymentDetails.accounts.GCash.accountName, "");
  assert.equal(paymentDetails.accounts.GCash.accountNumber, "");
  assert.equal(paymentDetails.accounts["Bank Transfer"].bankName, "");
  assert.equal(paymentDetails.accounts["Bank Transfer"].accountName, "");
  assert.equal(paymentDetails.accounts["Bank Transfer"].accountNumber, "");
  assert.match(paymentDetails.instructions.GCash, /50% deposit or full payment/);
  assert.match(paymentDetails.instructions["Bank Transfer"], /50% deposit or full payment/);
  assert.match(paymentDetails.instructions["Cash at Counter"], /50% deposit or full payment/);
});

test("customers can choose half or full payment with every payment method", async () => {
  const choiceApp = createReservationServer({
    databasePath: ":memory:",
    adminPassword,
    semaphoreApiKey: "",
  });
  const choiceServer = choiceApp.server;
  await new Promise((resolve) => choiceServer.listen(0, "127.0.0.1", resolve));
  const choiceBaseUrl = `http://127.0.0.1:${choiceServer.address().port}`;

  try {
    const login = await fetch(`${choiceBaseUrl}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: adminPassword }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];

    for (const paymentMethod of ["GCash", "Bank Transfer", "Cash at Counter"]) {
      for (const paymentChoice of ["half", "full"]) {
        const create = await fetch(`${choiceBaseUrl}/api/reservations`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            customer: "Dine-in Customer",
            contact: "09123456789",
            date: "2099-12-31",
            guests: 4,
            paymentMethod,
            paymentChoice,
            policyAccepted: true,
            foods: [{ name: "Siomai Silog", quantity: 1 }],
          }),
        });
        assert.equal(create.status, 201);
        const reservation = await create.json();
        assert.equal(reservation.location, "Dine-in");
        assert.equal(reservation.paymentChoice, paymentChoice);
        assert.equal(reservation.amountDue, paymentChoice === "full" ? 55 : 27.5);
        assert.equal(
          reservation.paymentStatus,
          paymentChoice === "full" ? "Pending Full Payment" : "Pending Deposit"
        );

        const confirm = await fetch(
          `${choiceBaseUrl}/api/admin/reservations/${reservation.id}/confirm-payment`,
          { method: "POST", headers: { Cookie: cookie } }
        );
        assert.equal(confirm.status, 200);
        const confirmed = await confirm.json();
        assert.equal(confirmed.status, "Confirmed");
        assert.equal(
          confirmed.paymentStatus,
          paymentChoice === "full" ? "Paid in Full" : "Deposit Paid"
        );
      }
    }

    const invalidChoice = await fetch(`${choiceBaseUrl}/api/reservations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        customer: "Dine-in Customer",
        contact: "09123456789",
        date: "2099-12-31",
        guests: 4,
        paymentMethod: "Cash at Counter",
        paymentChoice: "quarter",
        policyAccepted: true,
        foods: [{ name: "Siomai Silog", quantity: 1 }],
      }),
    });
    assert.equal(invalidChoice.status, 400);
  } finally {
    await new Promise((resolve, reject) => {
      choiceServer.close((error) => error ? reject(error) : resolve());
    });
    choiceApp.closeDatabase();
  }
});

test("cash-at-counter reservations can choose full payment and complete", async () => {
  const cashApp = createReservationServer({
    databasePath: ":memory:",
    adminPassword,
    semaphoreApiKey: "",
  });
  const cashServer = cashApp.server;
  await new Promise((resolve) => cashServer.listen(0, "127.0.0.1", resolve));
  const cashBaseUrl = `http://127.0.0.1:${cashServer.address().port}`;

  try {
    const create = await fetch(`${cashBaseUrl}/api/reservations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        customer: "Cash Customer",
        contact: "09123456789",
        date: "2099-12-31",
        guests: 4,
        paymentMethod: "Cash at Counter",
        paymentChoice: "full",
        policyAccepted: true,
        foods: [{ name: "Siomai Silog", quantity: 1 }],
      }),
    });
    assert.equal(create.status, 201);
    const reservation = await create.json();
    assert.equal(reservation.total, 55);
    assert.equal(reservation.amountDue, reservation.total);
    assert.equal(reservation.depositAmount, reservation.total);
    assert.equal(reservation.paymentChoice, "full");
    assert.equal(reservation.paymentStatus, "Pending Full Payment");

    const login = await fetch(`${cashBaseUrl}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: adminPassword }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const confirm = await fetch(
      `${cashBaseUrl}/api/admin/reservations/${reservation.id}/confirm-payment`,
      { method: "POST", headers: { Cookie: cookie } }
    );
    assert.equal(confirm.status, 200);
    const confirmedReservation = await confirm.json();
    assert.equal(confirmedReservation.status, "Confirmed");
    assert.equal(confirmedReservation.paymentStatus, "Paid in Full");
    assert.equal(confirmedReservation.amountDue, confirmedReservation.total);

    const complete = await fetch(
      `${cashBaseUrl}/api/admin/reservations/${reservation.id}/complete`,
      { method: "POST", headers: { Cookie: cookie } }
    );
    assert.equal(complete.status, 200);
    const completedReservation = await complete.json();
    assert.equal(completedReservation.status, "Completed");
    assert.equal(completedReservation.paymentStatus, "Paid in Full");
  } finally {
    await new Promise((resolve, reject) => {
      cashServer.close((error) => error ? reject(error) : resolve());
    });
    cashApp.closeDatabase();
  }
});

test("the VS Code Live Server origin can use the local API in development", async () => {
  const liveServerOrigin = "http://127.0.0.1:5500";
  const preflight = await fetch(`${baseUrl}/api/admin/login`, {
    method: "OPTIONS",
    headers: {
      Origin: liveServerOrigin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), liveServerOrigin);
  assert.equal(preflight.headers.get("access-control-allow-credentials"), "true");

  const menu = await fetch(`${baseUrl}/api/menu`, {
    headers: { Origin: liveServerOrigin },
  });
  assert.equal(menu.status, 200);
  assert.equal(menu.headers.get("access-control-allow-origin"), liveServerOrigin);

  const deniedOrigin = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { Origin: "https://example.com", "Content-Type": "application/json" },
    body: JSON.stringify({ password: adminPassword }),
  });
  assert.equal(deniedOrigin.status, 403);

  const login = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { Origin: liveServerOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({ password: adminPassword }),
  });
  assert.equal(login.status, 200);
  assert.equal(login.headers.get("access-control-allow-origin"), liveServerOrigin);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const adminMenu = await fetch(`${baseUrl}/api/admin/menu`, {
    headers: { Origin: liveServerOrigin, Cookie: cookie },
  });
  assert.equal(adminMenu.status, 200);
});

test("only an authenticated admin can list reservations; admin can log out", async () => {
  const create = await fetch(`${baseUrl}/api/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      customer: "Admin Test Customer",
      contact: "09123456789",
      date: "2099-12-31",
      location: "Test Venue",
      guests: 4,
      paymentMethod: "Bank Transfer",
      policyAccepted: true,
      foods: [{ name: "Siomai Silog", quantity: 1 }],
    }),
  });
  const createdReservation = await create.json();
  const denied = await fetch(`${baseUrl}/api/admin/reservations`);
  assert.equal(denied.status, 401);
  const deniedCompletion = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/complete`,
    { method: "POST" }
  );
  assert.equal(deniedCompletion.status, 401);
  const deniedPreparation = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/prepare`,
    { method: "POST" }
  );
  assert.equal(deniedPreparation.status, 401);
  const deniedArchive = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/archive`,
    { method: "POST" }
  );
  assert.equal(deniedArchive.status, 401);

  const badLogin = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "wrong-password" }),
  });
  assert.equal(badLogin.status, 401);

  const login = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: adminPassword }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];

  const reservations = await fetch(`${baseUrl}/api/admin/reservations`, {
    headers: { Cookie: cookie },
  });
  assert.equal(reservations.status, 200);
  assert.equal((await reservations.json()).length, 2);

  const completePending = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/complete`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(completePending.status, 409);
  const archivePending = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/archive`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(archivePending.status, 409);

  const prepare = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/prepare`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(prepare.status, 200);
  const preparedReservation = await prepare.json();
  assert.ok(preparedReservation.preparedAt);
  assert.equal(preparedReservation.status, "Pending");
  assert.equal(preparedReservation.paymentStatus, "Pending Deposit");

  const archivePrepared = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/archive`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(archivePrepared.status, 200);
  const archivedPreparedReservation = await archivePrepared.json();
  assert.ok(archivedPreparedReservation.archivedAt);
  const activeReservations = await fetch(`${baseUrl}/api/admin/reservations`, {
    headers: { Cookie: cookie },
  });
  assert.equal((await activeReservations.json()).some(
    (reservation) => reservation.id === createdReservation.id
  ), false);
  const archivedReservations = await fetch(`${baseUrl}/api/admin/reservations?archived=1`, {
    headers: { Cookie: cookie },
  });
  assert.equal((await archivedReservations.json()).some(
    (reservation) => reservation.id === createdReservation.id
  ), true);
  const confirmArchived = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/confirm-deposit`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(confirmArchived.status, 409);
  const restorePrepared = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/restore`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(restorePrepared.status, 200);
  const restoredPreparedReservation = await restorePrepared.json();
  assert.equal(restoredPreparedReservation.archivedAt, null);
  assert.equal(restoredPreparedReservation.preparedAt, preparedReservation.preparedAt);

  const cancelPrepared = await fetch(
    `${baseUrl}/api/reservations/${createdReservation.accessCode}`,
    { method: "DELETE" }
  );
  assert.equal(cancelPrepared.status, 409);

  const duplicatePreparation = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/prepare`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(duplicatePreparation.status, 409);

  const confirm = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/confirm-deposit`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(confirm.status, 200);
  const confirmedReservation = await confirm.json();
  assert.equal(confirmedReservation.status, "Confirmed");
  assert.equal(confirmedReservation.paymentStatus, "Deposit Paid");
  assert.ok(confirmedReservation.depositPaidAt);
  assert.equal(confirmedReservation.preparedAt, preparedReservation.preparedAt);

  const duplicateConfirmation = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/confirm-deposit`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(duplicateConfirmation.status, 409);

  const cancelConfirmed = await fetch(
    `${baseUrl}/api/reservations/${createdReservation.accessCode}`,
    { method: "DELETE" }
  );
  assert.equal(cancelConfirmed.status, 409);

  const complete = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/complete`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(complete.status, 200);
  const completedReservation = await complete.json();
  assert.equal(completedReservation.status, "Completed");
  assert.equal(completedReservation.paymentStatus, "Deposit Paid");
  assert.equal(completedReservation.preparedAt, preparedReservation.preparedAt);

  const duplicateCompletion = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/complete`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(duplicateCompletion.status, 409);
  const prepareCompleted = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/prepare`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(prepareCompleted.status, 409);

  const archiveCompleted = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/archive`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(archiveCompleted.status, 200);
  const archivedCompletedReservation = await archiveCompleted.json();
  assert.ok(archivedCompletedReservation.archivedAt);
  const restoreCompleted = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/restore`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(restoreCompleted.status, 200);
  assert.equal((await restoreCompleted.json()).archivedAt, null);

  const completedLookup = await fetch(
    `${baseUrl}/api/reservations/${createdReservation.accessCode}`
  );
  assert.equal((await completedLookup.json()).status, "Completed");

  const cancelledCreate = await fetch(`${baseUrl}/api/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      customer: "Cancelled Admin Test Customer",
      contact: "09123456789",
      date: "2099-12-31",
      location: "Test Venue",
      guests: 3,
      paymentMethod: "Cash at Counter",
      policyAccepted: true,
      foods: [{ name: "Siomai Silog", quantity: 1 }],
    }),
  });
  const cancelledReservation = await cancelledCreate.json();
  const cancel = await fetch(
    `${baseUrl}/api/reservations/${cancelledReservation.accessCode}`,
    { method: "DELETE" }
  );
  assert.equal(cancel.status, 200);
  assert.equal((await cancel.json()).status, "Cancelled");
  const archiveCancelled = await fetch(
    `${baseUrl}/api/admin/reservations/${cancelledReservation.id}/archive`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(archiveCancelled.status, 200);
  assert.equal((await archiveCancelled.json()).status, "Cancelled");

  const logout = await fetch(`${baseUrl}/api/admin/logout`, {
    method: "POST",
    headers: { Cookie: cookie },
  });
  assert.equal(logout.status, 200);
  const deniedAfterLogout = await fetch(`${baseUrl}/api/admin/reservations`, {
    headers: { Cookie: cookie },
  });
  assert.equal(deniedAfterLogout.status, 401);
});

test("invalid reservations are rejected by the server", async () => {
  const validReservation = {
      customer: "Test Customer",
      contact: "09123456789",
      date: "2099-12-31",
      location: "Test Venue",
      guests: 10,
      paymentMethod: "GCash",
      policyAccepted: true,
      foods: [{ name: "Unknown dish", quantity: 1 }],
  };
  for (const reservation of [
    { ...validReservation, foods: [{ name: "Unknown dish", quantity: 1 }] },
    { ...validReservation, paymentMethod: "Cryptocurrency" },
    { ...validReservation, policyAccepted: false },
  ]) {
    const response = await fetch(`${baseUrl}/api/reservations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reservation),
    });
    assert.equal(response.status, 400);
  }
});

test("admin menu changes persist and sold-out foods cannot be reserved", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "food-reservation-menu-"));
  const databasePath = path.join(directory, "reservations.sqlite");
  let menuApp;
  let menuServer;
  let menuBaseUrl;
  try {
    menuApp = createReservationServer({ databasePath, adminPassword });
    menuServer = menuApp.server;
    await new Promise((resolve) => menuServer.listen(0, "127.0.0.1", resolve));
    menuBaseUrl = `http://127.0.0.1:${menuServer.address().port}`;
    const pngImage = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=",
      "base64"
    );

    const denied = await fetch(`${menuBaseUrl}/api/admin/menu`);
    assert.equal(denied.status, 401);
    const deniedCreate = await fetch(`${menuBaseUrl}/api/admin/menu`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Unauthorized Food",
        price: 100,
        unit: "pieces",
        available: true,
      }),
    });
    assert.equal(deniedCreate.status, 401);
    const deniedDelete = await fetch(`${menuBaseUrl}/api/admin/menu/1`, {
      method: "DELETE",
    });
    assert.equal(deniedDelete.status, 401);
    const deniedUpload = await fetch(`${menuBaseUrl}/api/admin/menu/image`, {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: pngImage,
    });
    assert.equal(deniedUpload.status, 401);

    const login = await fetch(`${menuBaseUrl}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: adminPassword }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const adminHeaders = { Cookie: cookie, "Content-Type": "application/json" };

    const invalidUpload = await fetch(`${menuBaseUrl}/api/admin/menu/image`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "text/plain" },
      body: "not an image",
    });
    assert.equal(invalidUpload.status, 415);
    const mismatchedImage = await fetch(`${menuBaseUrl}/api/admin/menu/image`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "image/png" },
      body: Buffer.from("not a PNG image"),
    });
    assert.equal(mismatchedImage.status, 400);

    const imageUpload = await fetch(`${menuBaseUrl}/api/admin/menu/image`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "image/png" },
      body: pngImage,
    });
    assert.equal(imageUpload.status, 201);
    const uploadedImage = await imageUpload.json();
    assert.match(uploadedImage.imageUrl, /^\/uploads\/[a-f0-9]{32}\.png$/);

    const create = await fetch(`${menuBaseUrl}/api/admin/menu`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        name: "Test Special",
        price: 250,
        unit: "trays",
        img: uploadedImage.imageUrl,
        available: true,
      }),
    });
    assert.equal(create.status, 201);
    const created = await create.json();

    const update = await fetch(`${menuBaseUrl}/api/admin/menu/${created.id}`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        name: "Test Special",
        price: 300,
        unit: "trays",
        img: uploadedImage.imageUrl,
        available: false,
      }),
    });
    assert.equal(update.status, 200);
    assert.equal((await update.json()).available, false);

    const publicMenu = await fetch(`${menuBaseUrl}/api/menu`);
    const publicItems = await publicMenu.json();
    const soldOutItem = publicItems.find((item) => item.id === created.id);
    assert.equal(soldOutItem.price, 300);
    assert.equal(soldOutItem.img, uploadedImage.imageUrl);
    assert.equal(soldOutItem.available, false);

    const soldOutReservation = await fetch(`${menuBaseUrl}/api/reservations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        customer: "Test Customer",
        contact: "09123456789",
        date: "2099-12-31",
        location: "Test Venue",
        guests: 2,
        paymentMethod: "GCash",
        policyAccepted: true,
        foods: [{ name: "Test Special", quantity: 1 }],
      }),
    });
    assert.equal(soldOutReservation.status, 409);

    const availableUpdate = await fetch(`${menuBaseUrl}/api/admin/menu/${created.id}`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        name: "Test Special",
        price: 300,
        unit: "trays",
        img: uploadedImage.imageUrl,
        available: true,
      }),
    });
    assert.equal(availableUpdate.status, 200);

    const pricedReservation = await fetch(`${menuBaseUrl}/api/reservations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        customer: "Test Customer",
        contact: "09123456789",
        date: "2099-12-31",
        location: "Test Venue",
        guests: 2,
        paymentMethod: "GCash",
        policyAccepted: true,
        foods: [{ name: "Test Special", quantity: 2 }],
      }),
    });
    assert.equal(pricedReservation.status, 201);
    const pricedOrder = await pricedReservation.json();
    assert.equal(pricedOrder.total, 600);

    await new Promise((resolve) => menuServer.close(resolve));
    menuApp.closeDatabase();
    menuApp = null;
    menuServer = null;

    menuApp = createReservationServer({ databasePath, adminPassword });
    menuServer = menuApp.server;
    await new Promise((resolve) => menuServer.listen(0, "127.0.0.1", resolve));
    menuBaseUrl = `http://127.0.0.1:${menuServer.address().port}`;
    const persistedMenu = await fetch(`${menuBaseUrl}/api/menu`);
    const persistedItems = await persistedMenu.json();
    assert.deepEqual(
      persistedItems.find((item) => item.id === created.id),
      {
        id: created.id,
        name: "Test Special",
        price: 300,
        unit: "trays",
        img: uploadedImage.imageUrl,
        available: true,
      }
    );
    const persistedImage = await fetch(`${menuBaseUrl}${uploadedImage.imageUrl}`);
    assert.equal(persistedImage.status, 200);
    assert.equal(persistedImage.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await persistedImage.arrayBuffer()), pngImage);

    const deleteLogin = await fetch(`${menuBaseUrl}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: adminPassword }),
    });
    assert.equal(deleteLogin.status, 200);
    const deleteCookie = deleteLogin.headers.get("set-cookie").split(";")[0];
    const deleted = await fetch(`${menuBaseUrl}/api/admin/menu/${created.id}`, {
      method: "DELETE",
      headers: { Cookie: deleteCookie },
    });
    assert.equal(deleted.status, 200);
    assert.deepEqual(await deleted.json(), { deleted: true });

    const duplicateDelete = await fetch(`${menuBaseUrl}/api/admin/menu/${created.id}`, {
      method: "DELETE",
      headers: { Cookie: deleteCookie },
    });
    assert.equal(duplicateDelete.status, 404);

    const menuAfterDelete = await fetch(`${menuBaseUrl}/api/menu`);
    const remainingItems = await menuAfterDelete.json();
    assert.equal(remainingItems.some((item) => item.id === created.id), false);

    const reservationAfterDelete = await fetch(
      `${menuBaseUrl}/api/reservations/${pricedOrder.accessCode}`
    );
    assert.equal(reservationAfterDelete.status, 200);
    const savedOrder = await reservationAfterDelete.json();
    assert.equal(savedOrder.foods[0].name, "Test Special");
    assert.equal(savedOrder.foods[0].subtotal, 600);
  } finally {
    if (menuServer?.listening) await new Promise((resolve) => menuServer.close(resolve));
    if (menuApp) menuApp.closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("reservations persist in SQLite after the server restarts", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "food-reservation-test-"));
  const databasePath = path.join(directory, "reservations.sqlite");
  let firstApp;
  let firstServer;
  let secondApp;
  let secondServer;
  try {
    firstApp = createReservationServer({ databasePath, adminPassword });
    firstServer = firstApp.server;
    await new Promise((resolve) => firstServer.listen(0, "127.0.0.1", resolve));
    const response = await fetch(`http://127.0.0.1:${firstServer.address().port}/api/reservations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        customer: "Persistent Customer",
        contact: "09123456789",
        date: "2099-12-31",
        location: "Test Venue",
        guests: 5,
        paymentMethod: "Cash at Counter",
        policyAccepted: true,
        foods: [{ name: "Siomai Silog", quantity: 1 }],
      }),
    });
    const reservation = await response.json();
    await new Promise((resolve) => firstServer.close(resolve));
    firstApp.closeDatabase();
    firstApp = null;

    secondApp = createReservationServer({ databasePath, adminPassword });
    secondServer = secondApp.server;
    await new Promise((resolve) => secondServer.listen(0, "127.0.0.1", resolve));
    const lookup = await fetch(
      `http://127.0.0.1:${secondServer.address().port}/api/reservations/${reservation.accessCode}`
    );
    assert.equal(lookup.status, 200);
    assert.equal((await lookup.json()).customer, "Persistent Customer");
  } finally {
    if (firstServer?.listening) await new Promise((resolve) => firstServer.close(resolve));
    if (firstApp) firstApp.closeDatabase();
    if (secondServer?.listening) await new Promise((resolve) => secondServer.close(resolve));
    if (secondApp) secondApp.closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("existing reservations databases are migrated without losing bookings", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "food-reservation-migration-"));
  const databasePath = path.join(directory, "reservations.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE reservations (
      id INTEGER PRIMARY KEY,
      access_code TEXT NOT NULL UNIQUE,
      customer TEXT NOT NULL,
      contact TEXT NOT NULL,
      event_date TEXT NOT NULL,
      location TEXT NOT NULL,
      guests INTEGER NOT NULL,
      requests TEXT NOT NULL,
      foods_json TEXT NOT NULL,
      total INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pending',
      created_at TEXT NOT NULL
    );
    INSERT INTO reservations
      (access_code, customer, contact, event_date, location, guests,
       requests, foods_json, total, status, created_at)
    VALUES
      ('OLDACCESS1', 'Existing Customer', '09123456789', '2099-12-31',
       'Existing Venue', 5, '', '[]', 1000, 'Pending', '2026-01-01T00:00:00.000Z');
  `);
  database.close();

  let migratedApp;
  let migratedServer;
  try {
    migratedApp = createReservationServer({ databasePath, adminPassword });
    migratedServer = migratedApp.server;
    await new Promise((resolve) => migratedServer.listen(0, "127.0.0.1", resolve));
    const response = await fetch(
      `http://127.0.0.1:${migratedServer.address().port}/api/reservations/OLDACCESS1`
    );
    assert.equal(response.status, 200);
    const reservation = await response.json();
    assert.equal(reservation.customer, "Existing Customer");
    assert.equal(reservation.depositAmount, 0);
    assert.equal(reservation.paymentStatus, "Not recorded");
    assert.equal(reservation.paymentChoice, "half");
    assert.equal(reservation.preparedAt, null);
    assert.equal(reservation.archivedAt, null);
  } finally {
    if (migratedServer?.listening) await new Promise((resolve) => migratedServer.close(resolve));
    if (migratedApp) migratedApp.closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("existing payment statuses migrate to their matching half or full choice", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "food-reservation-payment-migration-"));
  const databasePath = path.join(directory, "reservations.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE reservations (
      id INTEGER PRIMARY KEY,
      access_code TEXT NOT NULL UNIQUE,
      customer TEXT NOT NULL,
      contact TEXT NOT NULL,
      event_date TEXT NOT NULL,
      location TEXT NOT NULL,
      guests INTEGER NOT NULL,
      requests TEXT NOT NULL,
      payment_method TEXT NOT NULL,
      deposit_amount REAL NOT NULL,
      payment_status TEXT NOT NULL,
      foods_json TEXT NOT NULL,
      total INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pending',
      created_at TEXT NOT NULL
    );
    INSERT INTO reservations
      (access_code, customer, contact, event_date, location, guests, requests,
       payment_method, deposit_amount, payment_status, foods_json, total, created_at)
    VALUES
      ('OLDHALF001', 'Half Customer', '09123456789', '2099-12-31', 'Venue',
       2, '', 'GCash', 50, 'Pending Deposit', '[]', 100, '2026-01-01T00:00:00.000Z'),
      ('OLDFULL001', 'Full Customer', '09123456789', '2099-12-31', 'Venue',
       2, '', 'Cash at Counter', 100, 'Pending Full Payment', '[]', 100, '2026-01-01T00:00:00.000Z');
  `);
  database.close();

  let migratedApp;
  let migratedServer;
  try {
    migratedApp = createReservationServer({ databasePath, adminPassword });
    migratedServer = migratedApp.server;
    await new Promise((resolve) => migratedServer.listen(0, "127.0.0.1", resolve));
    const rootUrl = `http://127.0.0.1:${migratedServer.address().port}/api/reservations`;

    const halfResponse = await fetch(`${rootUrl}/OLDHALF001`);
    assert.equal(halfResponse.status, 200);
    const halfReservation = await halfResponse.json();
    assert.equal(halfReservation.paymentChoice, "half");
    assert.equal(halfReservation.amountDue, 50);

    const fullResponse = await fetch(`${rootUrl}/OLDFULL001`);
    assert.equal(fullResponse.status, 200);
    const fullReservation = await fullResponse.json();
    assert.equal(fullReservation.paymentChoice, "full");
    assert.equal(fullReservation.amountDue, 100);
  } finally {
    if (migratedServer?.listening) await new Promise((resolve) => migratedServer.close(resolve));
    if (migratedApp) migratedApp.closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
