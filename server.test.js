const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createReservationServer } = require("./server");

const adminPassword = "test-admin-password-2026";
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
      foods: [{ name: "Pancit Bihon", quantity: 2, price: 1 }],
    }),
  });
  assert.equal(response.status, 201);
  const reservation = await response.json();
  assert.match(reservation.accessCode, /^[A-HJ-NP-Z2-9]{10}$/);
  assert.equal(reservation.total, 900);
  assert.equal(reservation.depositAmount, 450);
  assert.equal(reservation.paymentStatus, "Pending Deposit");
  assert.equal(reservation.foods[0].price, 450);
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
      foods: [{ name: "Pancit Bihon", quantity: 1 }],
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
  assert.match(paymentDetails.instructions.GCash, /50% deposit/);
  assert.match(paymentDetails.instructions["Bank Transfer"], /50% deposit/);
  assert.match(paymentDetails.instructions["Cash at Counter"], /full amount/i);
});

test("cash-at-counter reservations require and record full payment before completion", async () => {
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
        location: "Test Venue",
        guests: 4,
        paymentMethod: "Cash at Counter",
        policyAccepted: true,
        foods: [{ name: "Pancit Bihon", quantity: 1 }],
      }),
    });
    assert.equal(create.status, 201);
    const reservation = await create.json();
    assert.equal(reservation.total, 450);
    assert.equal(reservation.amountDue, reservation.total);
    assert.equal(reservation.depositAmount, reservation.total);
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
      foods: [{ name: "Pancit Bihon", quantity: 1 }],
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

  const confirm = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/confirm-deposit`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(confirm.status, 200);
  const confirmedReservation = await confirm.json();
  assert.equal(confirmedReservation.status, "Confirmed");
  assert.equal(confirmedReservation.paymentStatus, "Deposit Paid");
  assert.ok(confirmedReservation.depositPaidAt);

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

  const duplicateCompletion = await fetch(
    `${baseUrl}/api/admin/reservations/${createdReservation.id}/complete`,
    { method: "POST", headers: { Cookie: cookie } }
  );
  assert.equal(duplicateCompletion.status, 409);

  const completedLookup = await fetch(
    `${baseUrl}/api/reservations/${createdReservation.accessCode}`
  );
  assert.equal((await completedLookup.json()).status, "Completed");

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
        foods: [{ name: "Pancit Bihon", quantity: 1 }],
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
  } finally {
    if (migratedServer?.listening) await new Promise((resolve) => migratedServer.close(resolve));
    if (migratedApp) migratedApp.closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
