# leadly-backend

The API behind [Leadly](https://github.com/candrews809/leadly-saas), a lead-generation SaaS for local-service businesses. One Node.js service handles accounts, the lead pipeline, contact-email discovery, Stripe billing and conversion tracking.

## Stack

- **Runtime:** Node.js (ES modules), built-in `http` server, no framework
- **Database:** MongoDB (official driver)
- **Integrations:** Google Places API, Stripe, Resend

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/signup` | Create an account |
| POST | `/login` | Sign in |
| POST | `/update-profile` | Update account details |
| POST | `/register-business` | Register the business being prospected for |
| GET | `/dashboard` | Account data and saved leads |
| GET | `/search-places` | Search businesses by type and location (Google Places) |
| GET | `/place-details` | Details for one business |
| POST | `/leads` | Save a lead |
| DELETE | `/leads/:id` | Remove a lead |
| POST | `/leads/:id/find-email` | Find a contact email on the lead's website |
| POST | `/settings/webhook` | Register a webhook URL that receives new leads |
| POST | `/checkout` | Start a Stripe checkout session |
| POST | `/stripe-webhook` | Receive Stripe payment events (signature verified) |
| POST | `/api/conversion-pixel` | Record a conversion |
| GET | `/api/conversions/metrics` | Conversion metrics |
| GET | `/signup-page`, `/onboarding-page`, `/dashboard-page`, `/integrations-page`, `/page/*` | Serve the web pages |
| GET | `/health` | Health check |

## Design notes

- **Plan limits are enforced on the server**, not the client, so a user cannot exceed their tier.
- **Stripe events are trusted only after signature verification** with the webhook secret.
- **The email finder blocks private and internal hosts** before fetching a site, so the service cannot be pointed at internal addresses.
- **No secrets in code.** Every key is read from an environment variable.

## Run it locally

```bash
cp .env.example .env   # fill in your own values
npm install
npm start
```

Requires Node.js 18+ and a MongoDB connection string.

## Configuration

| Variable | Used for |
|---|---|
| `MONGODB_URI` | MongoDB connection |
| `GOOGLE_PLACES_API_KEY` | Business search and details |
| `STRIPE_SECRET_KEY` | Checkout sessions |
| `STRIPE_WEBHOOK_SECRET` | Verifying Stripe webhook signatures |
| `RESEND_API_KEY` | Notification email |
| `NOTIFY_EMAIL` | Where notifications are sent |
| `PORT` | HTTP port |

## Author

[Cole Andrews](https://github.com/candrews809)
