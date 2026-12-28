# FreightBrokerCMR Backend — Deployment Guide

## Prerequisites
- Node.js >= 20
- MongoDB >= 6 (production cluster recommended)
- A JWT_SECRET (>= 32 chars, not the demo default)

## Installation
```bash
cd backend
cp .env.example .env
# Edit .env with production values (MONGODB_URI, JWT_SECRET, CORS_ORIGIN)
npm ci
```

## Build / Start
```bash
npm start        # runs `node server.js`
# or with a process manager:
# npm i -g pm2 && pm2 start node server.js --name freightbroker-backend
```

## Environment Variables
See `.env.example` for the full list. Required in production:
- `NODE_ENV=production`
- `JWT_SECRET` (>= 32 chars, not demo default)
- `MONGODB_URI` (production cluster)
- `CORS_ORIGIN` (comma-separated frontend origins, no `*`)

## Security
- Security headers are applied on every response (`securityHeaders` middleware).
- Rate limiting is applied globally (120 req/min per IP+route) and stricter on `/api/auth` (20 req/min).
- JWT_SECRET is validated in production: must be set, not the demo default, and >= 32 chars.
- Demo accounts are disabled when `NODE_ENV=production`.

## Health Check
`GET /api/health` — returns service status.

## Notes
- This backend is a CommonJS Node/Express app.
- MongoDB indexes are created on boot via `initializeDatabaseState()`.
- Do not commit `.env`. It contains secrets.

## Google Drive document storage on Render

Use STORAGE_PROVIDER=google_drive in production. The backend exchanges an OAuth refresh token for a short-lived access token and uses Drive API v3. Never put OAuth secrets in mobile or browser environment variables.

1. Enable the Drive API in a Google Cloud project and create an OAuth web client. Configure its authorized redirect URI for your trusted OAuth consent flow.
2. Use an account dedicated to brokerage documents. Request offline access with the https://www.googleapis.com/auth/drive.file scope. Create the private destination folder with that same OAuth app or select it through Google Picker so the grant covers the folder. Restrict inherited sharing and give the account upload and read access.
3. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN and GOOGLE_DRIVE_FOLDER_ID in the Render service environment, then redeploy. The folder ID is the identifier only. Do not paste a folder URL.
4. Check /api/health/ready for storage.configured under checks. This indicates settings are present. Verify the actual authorization with a test PDF upload and download through an authorized test carrier. Missing settings return 503 for document storage. Older storage keys require separate migration. No files are automatically copied or deleted.

EMAIL_PROVIDER=disabled temporarily blocks registration, verification email requests and password reset requests. To resume, configure a verified EMAIL_FROM and RESEND_API_KEY, set EMAIL_PROVIDER=resend and redeploy. Set CORS_ORIGIN explicitly for additional trusted web origins. Otherwise the server uses the HTTPS origin of APP_BASE_URL.
