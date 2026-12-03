# Google Cloud Setup Guide (Gmail API & Cloud Storage)

This guide covers setting up Google Gmail API (OAuth 2.0) and Google Cloud Storage (Service Account) for the **FreightBrokerCMR** backend on **Render**.

---

## Part 1: Gmail API Setup (`EMAIL_PROVIDER=gmail`)

### 1. Create a Google Cloud Project & Enable Gmail API
1. Open [Google Cloud Console](https://console.cloud.google.com/).
2. Create a new project (e.g., `freightbrokercmr-prod`) or select your existing project.
3. Navigate to **APIs & Services → Library**, search for **Gmail API**, and click **Enable**.

### 2. Configure the OAuth Consent Screen
1. Go to **APIs & Services → OAuth consent screen**.
2. Choose **External** (for a regular `@gmail.com` account) and click **Create**.
3. Fill in the app name (`FreightBrokerCMR`), support email, and developer contact email.
4. Under **Scopes**, add `https://www.googleapis.com/auth/gmail.send`.
5. **Testing vs. Production Publishing:**
   - **Testing mode:** Add your dedicated Gmail sender address under **Test users**. Note that OAuth refresh tokens issued in *Testing* mode expire every **7 days**.
   - **Production (Published):** Submit/publish the app (or use an Internal Google Workspace app) so refresh tokens do not expire after 7 days.
   - **Quotas:** Standard Gmail accounts have a daily sending limit (~500 emails/day; Google Workspace ~2,000/day) and Gmail API quota of 250 quota units/user/second (`messages.send` uses 100 units).

### 3. Create OAuth 2.0 Client Credentials
1. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**.
2. Application type: **Web application**.
3. Under **Authorized redirect URIs**, add:
   `https://developers.google.com/oauthplayground`
4. Save and copy the **Client ID** and **Client Secret**.

### 4. Generate a Refresh Token
1. Open [Google OAuth 2.0 Playground](https://developers.google.com/oauthplayground/).
2. Click the gear icon (⚙) in the top right:
   - Check **Use your own OAuth credentials**.
   - Paste your **OAuth Client ID** and **OAuth Client secret**.
3. In Step 1 (Select & authorize APIs), enter:
   `https://www.googleapis.com/auth/gmail.send`
   and click **Authorize APIs**.
4. Sign in with the dedicated FreightBrokerCMR Gmail account and grant permission.
5. In Step 2, click **Exchange authorization code for tokens** and copy the **Refresh token**.

### 5. Configure Gmail Environment Variables in Render
Set these in **Render Dashboard → Environment**:
```env
EMAIL_PROVIDER=gmail
EMAIL_FROM=your-dedicated-account@gmail.com
GMAIL_USER=your-dedicated-account@gmail.com
GMAIL_CLIENT_ID=<your-oauth-client-id>
GMAIL_CLIENT_SECRET=<your-oauth-client-secret>
GMAIL_REDIRECT_URI=https://developers.google.com/oauthplayground
GMAIL_REFRESH_TOKEN=<your-oauth-refresh-token>
```

---

## Part 2: Google Cloud Storage Setup (`STORAGE_PROVIDER=gcs`)

### 1. Create a Private Cloud Storage Bucket
1. In Google Cloud Console, go to **Cloud Storage → Buckets → Create**.
2. Choose a globally unique bucket name (e.g., `freightbrokercmr-docs-prod`).
3. Choose a region close to your Render service (e.g., `us-east1` or `us-central1`).
4. **Access control:** Keep **Enforce public access prevention on this bucket** enabled and **Uniform** bucket-level access selected. **Never make the bucket public.**

### 2. Create a Dedicated Service Account
1. Go to **IAM & Admin → Service Accounts → Create Service Account**.
2. Name it `freightbroker-storage` (no project-wide Editor/Owner role).
3. On your **Bucket → Permissions → Grant Access**:
   - Add the service account principal (`freightbroker-storage@<project-id>.iam.gserviceaccount.com`).
   - Assign **Storage Object Admin** (`roles/storage.objectAdmin`) **scoped only to that bucket** (and **Storage Legacy Bucket Reader** if `bucket.exists()` health checks are used, or `roles/storage.admin` scoped strictly to the bucket).

### 3. Generate Service Account Credentials Securely
1. Open the service account → **Keys → Add Key → Create new key → JSON**.
2. Extract `project_id`, `client_email`, and `private_key` from the downloaded JSON file.
3. **Delete the downloaded JSON file** after copying the values into Render; never commit it to Git.

### 4. Configure GCS Environment Variables in Render
Set these in **Render Dashboard → Environment**:
```env
STORAGE_PROVIDER=gcs
GCS_PROJECT_ID=<your-gcp-project-id>
GCS_BUCKET=<your-private-bucket-name>
GCS_CLIENT_EMAIL=<service-account-email>
GCS_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
```
*(Both literal newlines and `\n`-escaped single-line strings are supported automatically by `services/gcsStorage.js`.)*
