# Food Reservation

## Run locally

Requires Node.js 22.13 or newer. Copy `.env.example` to `.env`, set a private password of at least 12 characters, then start the app:

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
notepad .env
npm start
```

Open `http://127.0.0.1:3000`. Reservations are stored in `data/reservations.sqlite` and remain available after restarting the server. Customers can reserve without an account and use their reservation access code to look up or cancel a booking.

## Use with VS Code Live Server

Live Server only hosts the page, so the Node API must also be running. Start `npm start` in one terminal, then use **Go Live** in another. Open the Live Server URL on port 5500; the page will send API requests to port 3000 on the same local hostname. Use the same hostname for both servers (`127.0.0.1` or `localhost`). For a custom Live Server origin, set `LIVE_SERVER_ORIGINS` to its exact origin, such as `http://127.0.0.1:5501`, then restart the Node server. This development CORS access is disabled when `NODE_ENV=production`.

The admin signs in from the **Admin** tab using the password set in `ADMIN_PASSWORD`. The password is not stored in the repository. Admin sessions use an HTTP-only, same-site cookie and expire after eight hours. Reservation statuses follow **Pending → Confirmed → Completed**: verify the 50% deposit for GCash or bank transfer, or the full payment for Cash at Counter, then mark the reservation completed after the order is served. Only authenticated admins can confirm payment or complete reservations, and customers can see the updated status with their access code. After signing in, use **Manage Food Menu** to add foods, edit their name, price, unit, or image, and mark foods unavailable by unchecking **Available to customers**. Food images can be pasted as a URL or uploaded as PNG, JPEG, or WebP files up to 5 MB. Uploaded images are stored in `data/food-images` beside the SQLite database and require persistent disk storage when hosting. Menu changes and image uploads are available only to authenticated admins.

Customers can choose GCash, bank transfer, or cash at the counter. The selected GCash or bank-transfer option displays its account details below the payment selector. Add the restaurant's details to `.env` using `GCASH_ACCOUNT_NAME`, `GCASH_ACCOUNT_NUMBER`, `BANK_NAME`, `BANK_ACCOUNT_NAME`, and `BANK_ACCOUNT_NUMBER`; they are blank by default. GCash and bank transfer instructions are also blank by default and can be customized with `GCASH_PAYMENT_INSTRUCTIONS` and `BANK_TRANSFER_PAYMENT_INSTRUCTIONS`. Cash instructions can be customized with `CASH_AT_COUNTER_INSTRUCTIONS`. Restart the server after changing `.env`. The site does not process payments. GCash and bank-transfer reservations require a 50% deposit, with the remaining balance due at the counter before food is released. Cash-at-counter reservations require full payment before food is released. Reservations stay pending until the admin records the required payment.

To text reservation access codes to customers who provide a Philippine mobile number, set `SEMAPHORE_API_KEY` in `.env`; optionally set `SEMAPHORE_SENDER_NAME` to an active Semaphore sender name. The API key stays on the server and is never sent to the browser. The app allows up to three SMS attempts per phone number and ten per IP address every 15 minutes. A missing key or SMS delivery failure does not cancel the reservation; the access code remains visible on the confirmation page. Add SMS credits to the Semaphore account and restart the server after configuring these values.

The suggested policy requires a 50% non-refundable deposit to secure reservations paid by GCash or bank transfer, with the remaining balance due at the counter before food is released. Cash-at-counter reservations require full payment before food is released. Review the policy for your business and local requirements before publishing.

## Hosting

The local address is only accessible from this computer. To let customers use the app online, deploy the Node.js server and its SQLite data directory to a host with persistent disk storage. Configure `ADMIN_PASSWORD` as a private environment variable, use HTTPS, and set `NODE_ENV=production` so secure cookies are enabled. Do not expose the SQLite file publicly or commit it.

## Verify

```powershell
npm test
```
