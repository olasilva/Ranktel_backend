# Ranktel – Backend (Node.js + Express)

    cp .env.example .env     # set ADMIN_KEY, CLIENT_ORIGIN, PAYSTACK_SECRET_KEY
    npm install
    npm run dev              # http://localhost:5000

Apply all SQL files in `supabase/migrations` to the connected Supabase project.
If the project already had a `products` table, apply `003_products_data_compatibility.sql`
as well; `CREATE TABLE IF NOT EXISTS` does not add columns to an existing table.

## API
- GET  /api/config                      shipping fee, free-delivery threshold, Paystack on/off, pickup location, international shipping availability
- GET  /api/home                        new arrivals for the home page
- GET  /api/updates                     latest customer-facing updates
- GET  /api/catalog?category=clothing|shoes|bags|accessories|sale&sub=&inStock=1&sort=newest|price-asc|price-desc&page=1&limit=8
- GET  /api/products/:slug              product (any catalogue slug), reviews + related (Baggi only has reviews), config
- POST /api/newsletter                  { email } (stores the subscriber; sending the 10% code/email is not wired yet)
- POST /api/reviews                     { name, location?, size?, rating, title, body }  (held until approved)
- POST /api/orders                      { items:[{slug,color,size,qty}], customer:{name,phone,email,address?,city?}, delivery:"pickup"|"ship", payment:"paystack"|"store" }
- POST /api/auth/register                { name, email, phone?, password }
- POST /api/auth/login                   { email, password }
- POST /api/auth/refresh                 { refreshToken } (exchanges a refresh token for a fresh session)
- POST /api/auth/forgot-password         { email } (sends a Supabase recovery email linking to `/account/reset-password`)
- POST /api/auth/reset-password          { token, password } (verifies recovery `token_hash` or recovery `access_token` JWT, updates password, revokes sessions)
- GET  /api/auth/me                      current signed-in customer
- GET  /api/orders/mine                  signed-in customer's orders and tracking details
- GET  /api/orders/verify/:reference    confirms a Paystack payment and marks the order paid
- GET  /api/orders/track/:trackingId    authenticated live-tracking snapshot for the buyer
- GET  /api/orders/track/:trackingId/stream authenticated SSE stream for tracking updates
- POST /api/webhooks/paystack           set this URL in the Paystack dashboard (signature verified)
- Admin (admin Supabase bearer token or header x-admin-key): GET/POST /api/admin/products, PATCH/DELETE /api/admin/products/:slug, POST /api/admin/uploads, GET/POST /api/admin/updates, PATCH/DELETE /api/admin/updates/:id, GET /api/admin/orders, POST /api/admin/orders/:orderNo/status, POST /api/admin/orders/:orderNo/confirm, GET /api/admin/reviews, POST /api/admin/reviews/:id/approve

Latest updates accept `title`, `body`, and an optional `image_url` when created or edited.
The public endpoint returns them newest-first; apply `supabase/migrations/004_latest_updates.sql`
when using Supabase. `/api/config` returns `pickupMapUrl` for the store address; set
`PICKUP_MAP_URL` to the exact Google Maps place URL to replace the default Kurudu search link.
The storefront should render the updates returned by `/api/updates` and link its address to
`pickupMapUrl`.

Admin product creation and updates accept `name`, `category`, `price`, optional `compareAt`, `stock`
(`in`, `low`, `out`), `kicker`, `spec`, `blurb`, `colors`, `sizeType`, shoe-size range, and
`image_url`. Deletion archives a product, preserving order history while removing it from the store.
To upload a local image, POST the image file to `/api/admin/uploads` as multipart form data
(or send its raw binary contents with `Content-Type: image/jpeg`, `image/png`, or
`image/webp`) and admin authentication; uploads are limited to 5 MB. Use the returned
`image_url` when creating or updating a product. New uploads are stored in the public
Supabase Storage bucket `ranktel-images` (override with `SUPABASE_STORAGE_BUCKET`).
Create that bucket in the Supabase dashboard before uploading, or apply
`supabase/migrations/005_ranktel_image_bucket.sql`. The bucket allows JPEG, PNG, and WebP
up to 5 MB. The backend service-role key performs uploads; storefronts read the returned
public URLs.
Existing images stored under `data/uploads` remain available from `/uploads` while that
directory exists; migrate them to the bucket before removing any existing persistent disk.
Admin status updates accept `status`, and optionally `location: { label }`, `eta` (ISO date), and `note`.
Use Paystack verification to confirm online payments; `/api/admin/orders/:orderNo/confirm` is only
for in-store payments awaiting confirmation. Fulfillment status changes are rejected until payment
is confirmed. Staff status updates accept the tracking fields. The customer dashboard polls order state every
30 seconds while an order is active; location is an operator-entered label, not live GPS.
Allowed tracking statuses are `paid`, `processing`, `ready_for_pickup`, `shipped`, `in_transit`,
`out_for_delivery`, `completed`, and `cancelled`. Buyers receive the current state and history
through the snapshot endpoint and immediately receive changes over Server-Sent Events.

Shipping charges are calculated by the API. Shipping is free at or above the configured
`freeDeliveryThreshold` returned by `/api/config`; the checkout UI uses that same value.
International checkout remains disabled until destination rates, delivery estimates, and customs terms are configured.

## Paystack setup

The backend creates hosted Paystack checkout sessions, verifies transactions server-side,
and handles signed `charge.success` webhooks. Start with a Paystack **test secret key**
(`sk_test_...`) in the backend's local environment. For deployment, set `PAYSTACK_SECRET_KEY`
in the Render service environment and redeploy; never put a secret key in Vercel or frontend
code. Online checkout is enabled only when this value is a Paystack test or live secret key.

Configure the Paystack webhook URL as
`https://ranktel-backend.onrender.com/api/webhooks/paystack` and subscribe to `charge.success`.
After setting the test key, `/api/config` should return `"paystack": true`; run test-mode
transactions before replacing it with a live (`sk_live_...`) key after Paystack account approval.

## Admin and staff inventory

Set `ADMIN_EMAIL` to the Supabase email used for the admin dashboard. That account
must have `role: "admin"` in its Supabase user metadata (the email is also accepted
as the admin fallback). Staff accounts are created from the dashboard and receive
`role: "staff"` automatically. Set the Vercel frontend variable `VITE_API_URL`
to the deployed Render API origin, without a trailing slash.
Set the backend's `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`
to the matching values from the same Supabase project. Password sign-in uses an isolated
auth client; admin and database operations continue to use the service-role client.

Admin and staff use `/api/products` for shared inventory. Products created by an
admin are stored in Supabase and are added to the customer storefront catalogue.
Incoming customer orders are available at `/api/orders/incoming`; staff can update
their processing status at `/api/orders/:orderNo/status`.

Prices and stock are read from src/products.js on the server; the browser cannot change them.
Orders and reviews are saved in data/*.json (swap src/store.js for a real database in production).
The catalogue lives in src/products.js (add a product by adding one line). Pay at Store orders are held for 48 hours (holdUntil on the order).
Policy text, care text and the size chart in src/products.js are placeholders: replace them with Ranktel's real ones.
