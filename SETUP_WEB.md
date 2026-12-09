# JobFinder Web App — GitHub Pages + Firebase + GitHub Actions Setup

This guide explains how to deploy the **JobFinder Web App** on **GitHub Pages** with **Firebase Cloud Firestore** storage, a **daily 05:00 PM IST cron fetch**, **on-demand browser fetching**, and your **PIN-protected private applied-jobs vault**.

---

## Architecture Overview

- **Static Web App (`docs/`)**: Hosted free on GitHub Pages.
  - **Public Job Board (`#/`)**: Multi-user board reading the latest job snapshot from Cloud Firestore (~5 document reads per page load). Includes unified & grouped table views, location multi-select, ATS/domain/posted-date filters, CSV/JSON export, and browser-local marks for guests.
  - **Private Tracker (`#/private`)**: Locked behind your personal PIN. Uses Web Crypto **PBKDF2 + AES-256-GCM** in the browser so your applied-jobs list, statuses, notes, and referrals are encrypted end-to-end before saving to Firestore (`private_vaults/{vaultId}`). Supports importing your existing `applied_jobs.json`.
  - **Fetch Jobs Now Modal**: Replaces `cli.py fetch` by dispatching the GitHub Actions workflow directly from the browser with all CLI filters and polling live until completion.
- **GitHub Actions (`.github/workflows/fetch-jobs.yml`)**:
  - **Daily Cron**: Runs every day at **05:00 PM IST (`11:30 UTC`)** with default filters (`Location: India`, all enabled companies, no posted-days limit).
  - **On-Demand Dispatch**: Accepts all 10 filter parameters from the browser or GitHub Actions UI.
  - **24-Hour Replacement**: Every fetch deletes all previous `job_chunks/*` documents and overwrites `job_board/meta` with a 24-hour `expires_at` timestamp, retaining only the latest data.

---

## Step 1: Create & Configure Firebase (Free Spark Plan)

1. Go to [Firebase Console](https://console.firebase.google.com/) and create (or select) a project.
2. **Enable Cloud Firestore**:
   - In the left sidebar: **Build → Firestore Database → Create database**.
   - Choose a region (e.g. `asia-south1` Mumbai or `us-central1`) and start in **Production mode**.
3. **Publish Firestore Security Rules**:
   - Open the **Rules** tab in Firestore Database.
   - Copy the contents of [`firestore.rules`](./firestore.rules) from this repository and click **Publish**.
4. **Add a Web App & Copy Public Config**:
   - Go to **Project Settings (gear icon) → General → Your apps → Web (`</>`)**.
   - Register an app (e.g. `JobFinder Web`) and copy the `firebaseConfig` object (`apiKey`, `authDomain`, `projectId`, `storageBucket`, `messagingSenderId`, `appId`).
   - Paste those values into [`docs/firebase-config.js`](./docs/firebase-config.js) and commit/push so all users visiting your GitHub Pages URL connect automatically.
5. **Generate a Service Account Key (for GitHub Actions)**:
   - Go to **Project Settings → Service accounts → Generate new private key**.
   - Download the JSON file (keep it secret — never commit it to Git!).

---

## Step 2: Add GitHub Repository Secret

1. Open your GitHub repository → **Settings → Secrets and variables → Actions**.
2. Click **New repository secret**:
   - **Name**: `FIREBASE_SERVICE_ACCOUNT_JSON`
   - **Value**: Paste the full contents of the Firebase Service Account JSON file downloaded in Step 1.5.

---

## Step 3: Enable GitHub Pages

1. Open your GitHub repository → **Settings → Pages**.
2. Under **Build and deployment**:
   - **Source**: `Deploy from a branch`
   - **Branch**: `main`
   - **Folder**: `/docs`
3. Click **Save**. Your web app will be live at `https://<username>.github.io/<repo>/`.

---

## Step 4: Using On-Demand Fetch from the Browser

Because corporate career portals block browser CORS requests and require Python (`requests` + session/CSRF handling), clicking **Fetch Jobs Now** in the web app triggers the `fetch-jobs.yml` GitHub Actions workflow:

1. Create a GitHub **Fine-Grained Personal Access Token**:
   - GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
   - Restrict it to **Only select repositories → `JobFinder`**.
   - Under **Repository permissions**, set **Actions: Read and write** (and **Metadata: Read-only**).
2. In the web app, click **Fetch Jobs Now** (or **Settings**), paste the token once (optionally saved in your browser's `localStorage`), select any combination of filters (keyword, location or global, posted within days, domain, ATS, specific companies, job family, time type, max jobs, workers), and click **Start Fetch Run**.
3. The UI polls GitHub Actions until completion and automatically reloads the fresh job data from Firebase.

---

## Step 5: Import Your Existing `applied_jobs.json`

1. Open the **Private Tracker (PIN)** tab in the web app.
2. Enter your chosen PIN (4+ characters) to create your encrypted vault.
3. Click **Import `applied_jobs.json`** and select your local `applied_jobs.json` file to migrate your tracked applications into Firebase.

---

## Local Testing Commands

```bash
# Install updated dependencies (includes firebase-admin)
pip install -r requirements.txt

# Dry-run the new runner without Firebase credentials
python scripts/fetch_and_sync.py --company "Tenstorrent,Astera Labs" --location "India" --dry-run --output-json /tmp/test_sync.json

# Run full sync locally with a Firebase service account file
python scripts/fetch_and_sync.py --location "India" --firebase-credentials /path/to/serviceAccountKey.json

# Serve the static web app locally for UI testing
python -m http.server 8080 --directory docs
```
