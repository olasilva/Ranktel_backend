# Ranktel – Backend (Node.js + Express)

    cp .env.example .env     # set ADMIN_KEY, CLIENT_ORIGIN, PAYSTACK_SECRET_KEY
    npm install
    npm run dev              # http://localhost:5000

Apply all SQL files in `supabase/migrations` to the connected Supabase project.
If the project already had a `products` table, apply `003_products_data_compatibility.sql`
as well; `CREATE TABLE IF NOT EXISTS` does not add columns to an existing table.

## API
- GET  /api/config                      shipping fee, free-delivery threshold, Paystack on/off, pickup location
- GET  /api/home                        new arrivals for the home page
- GET  /api/catalog?category=clothing|shoes|bags|accessories|sale&sub=&inStock=1&sort=newest|price-asc|price-desc&page=1&limit=8
- GET  /api/products/:slug              product (any catalogue slug), reviews + related (Baggi only has reviews), config
- POST /api/newsletter                  { email } (stores the subscriber; sending the 10% code/email is not wired yet)
- POST /api/reviews                     { name, location?, size?, rating, title, body }  (held until approved)
- POST /api/orders                      { items:[{slug,color,size,qty}], customer:{name,phone,email,address?,city?}, delivery:"pickup"|"ship", payment:"paystack"|"store" }
- POST /api/auth/register                { name, email, phone?, password }
- POST /api/auth/login                   { email, password }
- GET  /api/auth/me                      current signed-in customer
- GET  /api/orders/mine                  signed-in customer's orders and tracking details
- GET  /api/orders/verify/:reference    confirms a Paystack payment and marks the order paid
- GET  /api/orders/track/:trackingId    authenticated live-tracking snapshot for the buyer
- GET  /api/orders/track/:trackingId/stream authenticated SSE stream for tracking updates
- POST /api/webhooks/paystack           set this URL in the Paystack dashboard (signature verified)
- Admin (header x-admin-key): GET/POST /api/admin/products, PATCH/DELETE /api/admin/products/:slug, GET /api/admin/orders, POST /api/admin/orders/:orderNo/status, POST /api/admin/orders/:orderNo/confirm, GET /api/admin/reviews, POST /api/admin/reviews/:id/approve

Admin product creation and updates accept `name`, `category`, `price`, optional `compareAt`, `stock`
(`in`, `low`, `out`), `kicker`, `spec`, `blurb`, `colors`, `sizeType`, shoe-size range, and
`image_url`. Deletion archives a product, preserving order history while removing it from the store.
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

Admin and staff use `/api/products` for shared inventory. Products created by an
admin are stored in Supabase and are added to the customer storefront catalogue.
Incoming customer orders are available at `/api/orders/incoming`; staff can update
their processing status at `/api/orders/:orderNo/status`.

Prices and stock are read from src/products.js on the server; the browser cannot change them.
Orders and reviews are saved in data/*.json (swap src/store.js for a real database in production).
The catalogue lives in src/products.js (add a product by adding one line). Pay at Store orders are held for 48 hours (holdUntil on the order).
Policy text, care text and the size chart in src/products.js are placeholders: replace them with Ranktel's real ones.
