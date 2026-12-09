/**
 * Private PIN-Protected Applied Jobs Workspace (`#/private`)
 * ==========================================================
 * End-to-end encrypted using PBKDF2 + AES-256-GCM in the browser and synced
 * to Firebase Cloud Firestore (`private_vaults/{vaultId}`).
 */

import {
  isFirebaseConfigured,
  openPrivateVault,
  savePrivateVault,
  rekeyPrivateVault,
} from "./firebase-service.js";
import {
  escapeHtml,
  normalizeAppliedKey,
  showToast,
  downloadFile,
} from "./utils.js";

const SESSION_PIN_KEY = "jf_private_session_pin";

const STATUS_OPTIONS = [
  "Applied",
  "Screening",
  "Interviewing",
  "Offer",
  "Rejected",
  "Withdrawn",
];

function getStatusClass(status) {
  const s = String(status || "Applied").toLowerCase();
  if (s === "screening") return "status-screening";
  if (s === "interviewing") return "status-interviewing";
  if (s === "offer") return "status-offer";
  if (s === "rejected") return "status-rejected";
  if (s === "withdrawn") return "status-withdrawn";
  return "status-applied";
}

export class PrivateVaultController {
  constructor({ containerEl, onVaultStateChange, onOpenSettings }) {
    this.containerEl = containerEl;
    this.onVaultStateChange = onVaultStateChange;
    this.onOpenSettings = onOpenSettings;

    this.unlocked = false;
    this.vaultId = null;
    this.aesKey = null;
    this.vaultData = { applied_jobs: [] };
    this.searchQuery = "";
    this.statusFilter = "all";
    this.isSaving = false;
  }

  async tryAutoUnlockFromSession() {
    const pin = sessionStorage.getItem(SESSION_PIN_KEY);
    if (!pin || !isFirebaseConfigured()) return false;
    try {
      await this.unlockWithPin(pin, true, true);
      return true;
    } catch {
      sessionStorage.removeItem(SESSION_PIN_KEY);
      return false;
    }
  }

  async unlockWithPin(pin, rememberSession = true, silent = false) {
    const res = await openPrivateVault(pin);
    this.unlocked = true;
    this.vaultId = res.vaultId;
    this.aesKey = res.aesKey;
    this.vaultData = res.data;

    if (rememberSession) {
      sessionStorage.setItem(SESSION_PIN_KEY, pin);
    }

    if (!res.exists) {
      // Initialize empty vault document immediately so future unlocks verify cleanly
      await savePrivateVault(this.vaultId, this.aesKey, this.vaultData);
      if (!silent) showToast("New encrypted private vault created in Firebase!", "success");
    } else if (!silent) {
      showToast(`Private vault unlocked (${this.vaultData.applied_jobs.length} saved jobs).`, "success");
    }

    this.onVaultStateChange?.(true);
    this.render();
  }

  lockVault() {
    this.unlocked = false;
    this.vaultId = null;
    this.aesKey = null;
    this.vaultData = { applied_jobs: [] };
    sessionStorage.removeItem(SESSION_PIN_KEY);
    this.onVaultStateChange?.(false);
    this.render();
    showToast("Private vault locked.", "info");
  }

  getAppliedMap() {
    const map = new Map();
    for (const item of this.vaultData.applied_jobs || []) {
      const k1 = normalizeAppliedKey(item.company, item.job_id);
      map.set(k1, item);
      if (item.job_id_full) {
        map.set(normalizeAppliedKey(item.company, item.job_id_full), item);
      }
    }
    return map;
  }

  findAppliedEntry(company, jobId, jobIdFull) {
    const map = this.getAppliedMap();
    return (
      map.get(normalizeAppliedKey(company, jobId)) ||
      (jobIdFull ? map.get(normalizeAppliedKey(company, jobIdFull)) : null) ||
      null
    );
  }

  async persistVault() {
    if (!this.unlocked || !this.vaultId || !this.aesKey) {
      throw new Error("Vault is locked.");
    }
    this.isSaving = true;
    try {
      await savePrivateVault(this.vaultId, this.aesKey, this.vaultData);
    } finally {
      this.isSaving = false;
    }
  }

  async markJobApplied(job) {
    if (!this.unlocked) {
      throw new Error("Unlock your Private Vault PIN first.");
    }
    const existing = this.findAppliedEntry(job.company, job.job_id, job.job_id_full);
    if (existing) {
      return { added: false, entry: existing };
    }

    const nowStr = new Date().toISOString().replace("T", " ").slice(0, 19);
    const entry = {
      company: String(job.company || "").trim(),
      job_id: String(job.job_id || "").trim(),
      role: String(job.title || job.role || "").trim(),
      location: String(job.location || "").trim(),
      url: String(job.url || "").trim(),
      status: job.status || "Applied",
      notes: job.notes || "",
      referral: job.referral || "",
      applied_at: job.applied_at || nowStr,
    };
    if (job.job_id_full && String(job.job_id_full) !== String(job.job_id)) {
      entry.job_id_full = String(job.job_id_full).trim();
    }

    this.vaultData.applied_jobs.unshift(entry);
    await this.persistVault();
    this.onVaultStateChange?.(true);
    if (this.containerEl.style.display !== "none") this.render();
    return { added: true, entry };
  }

  async unmarkJobApplied(company, jobId, jobIdFull) {
    if (!this.unlocked) {
      throw new Error("Unlock your Private Vault PIN first.");
    }
    const target1 = normalizeAppliedKey(company, jobId);
    const target2 = jobIdFull ? normalizeAppliedKey(company, jobIdFull) : null;
    const before = this.vaultData.applied_jobs.length;

    this.vaultData.applied_jobs = this.vaultData.applied_jobs.filter((item) => {
      const k1 = normalizeAppliedKey(item.company, item.job_id);
      const k2 = item.job_id_full ? normalizeAppliedKey(item.company, item.job_id_full) : null;
      if (k1 === target1 || (target2 && k1 === target2)) return false;
      if (k2 && (k2 === target1 || (target2 && k2 === target2))) return false;
      return true;
    });

    if (this.vaultData.applied_jobs.length !== before) {
      await this.persistVault();
      this.onVaultStateChange?.(true);
      if (this.containerEl.style.display !== "none") this.render();
      return true;
    }
    return false;
  }

  async updateJobEntry(indexInArray, patch) {
    const item = this.vaultData.applied_jobs[indexInArray];
    if (!item) return;
    Object.assign(item, patch);
    await this.persistVault();
    this.onVaultStateChange?.(true);
    this.render();
  }

  async importAppliedJson(jsonList) {
    if (!Array.isArray(jsonList)) {
      throw new Error("Expected a JSON array of applied job objects.");
    }
    let added = 0;
    for (const raw of jsonList) {
      if (!raw || !raw.company || !raw.job_id) continue;
      const existing = this.findAppliedEntry(raw.company, raw.job_id, raw.job_id_full);
      if (existing) continue;
      this.vaultData.applied_jobs.push({
        company: String(raw.company).trim(),
        job_id: String(raw.job_id).trim(),
        ...(raw.job_id_full ? { job_id_full: String(raw.job_id_full).trim() } : {}),
        role: String(raw.role || raw.title || "").trim(),
        location: String(raw.location || "").trim(),
        url: String(raw.url || "").trim(),
        status: raw.status || "Applied",
        notes: raw.notes || "",
        referral: raw.referral || "",
        applied_at: raw.applied_at || new Date().toISOString().replace("T", " ").slice(0, 19),
      });
      added++;
    }
    if (added > 0) {
      await this.persistVault();
      this.onVaultStateChange?.(true);
      this.render();
    }
    return added;
  }

  render() {
    if (!isFirebaseConfigured()) {
      this.containerEl.innerHTML = `
        <div class="pin-gate-wrapper">
          <div class="pin-icon">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </div>
          <h2>Firebase Configuration Required</h2>
          <p>Configure your Firebase project in <code>docs/firebase-config.js</code> or open Settings to connect your Private PIN Vault.</p>
          <button type="button" class="btn btn-primary" id="btn-pv-open-settings">Open Settings</button>
        </div>
      `;
      this.containerEl.querySelector("#btn-pv-open-settings")?.addEventListener("click", () => {
        this.onOpenSettings?.();
      });
      return;
    }

    if (!this.unlocked) {
      this.renderPinGate();
      return;
    }

    this.renderDashboard();
  }

  renderPinGate() {
    this.containerEl.innerHTML = `
      <div class="pin-gate-wrapper">
        <div class="pin-icon">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
            <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
          </svg>
        </div>
        <h2>Private Applied Jobs Vault</h2>
        <p>
          Enter your personal PIN (4+ characters) to unlock or create your encrypted Firebase workspace.
          Your data is AES-256 encrypted in your browser before syncing across devices.
        </p>
        <form id="form-pin-unlock">
          <input
            type="password"
            id="pin-unlock-input"
            class="pin-input"
            placeholder="••••••"
            minlength="4"
            required
            autocomplete="current-password"
          >
          <label class="checkbox-inline" style="justify-content: center; margin-bottom: 16px;">
            <input type="checkbox" id="pin-remember-session" checked>
            <span>Keep unlocked until this browser tab closes</span>
          </label>
          <button type="submit" class="btn btn-primary" id="btn-pin-unlock-submit" style="width: 100%; padding: 10px;">
            Unlock Private Vault
          </button>
        </form>
        <div id="pin-error-msg" style="color: var(--danger); font-size: 13px; margin-top: 12px;"></div>
      </div>
    `;

    const form = this.containerEl.querySelector("#form-pin-unlock");
    const input = this.containerEl.querySelector("#pin-unlock-input");
    const remember = this.containerEl.querySelector("#pin-remember-session");
    const errEl = this.containerEl.querySelector("#pin-error-msg");
    const submitBtn = this.containerEl.querySelector("#btn-pin-unlock-submit");

    setTimeout(() => input?.focus(), 30);

    form?.addEventListener("submit", async (e) => {
      e.preventDefault();
      errEl.textContent = "";
      submitBtn.disabled = true;
      submitBtn.textContent = "Decrypting...";
      try {
        await this.unlockWithPin(input.value, remember.checked, false);
      } catch (err) {
        errEl.textContent = err.message || "Failed to unlock vault.";
        submitBtn.disabled = false;
        submitBtn.textContent = "Unlock Private Vault";
      }
    });
  }

  renderDashboard() {
    const items = this.vaultData.applied_jobs || [];
    const counts = {
      total: items.length,
      screening: items.filter((x) => (x.status || "Applied") === "Screening").length,
      interviewing: items.filter((x) => (x.status || "Applied") === "Interviewing").length,
      offer: items.filter((x) => (x.status || "Applied") === "Offer").length,
    };

    const q = this.searchQuery.trim().toLowerCase();
    const filtered = items
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => {
        if (this.statusFilter !== "all" && (item.status || "Applied") !== this.statusFilter) {
          return false;
        }
        if (q) {
          const hay = `${item.company} ${item.role} ${item.job_id} ${item.location} ${item.notes} ${item.referral}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

    const rowsHtml = filtered.length
      ? filtered
          .map(({ item, idx }, displayNo) => {
            const statusVal = item.status || "Applied";
            const statusOptionsHtml = STATUS_OPTIONS.map(
              (st) => `<option value="${st}" ${st === statusVal ? "selected" : ""}>${st}</option>`
            ).join("");

            const linkHtml = item.url
              ? `<a href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer" class="btn btn-sm">Open ↗</a>`
              : "";

            return `
              <tr>
                <td class="col-sno">${displayNo + 1}</td>
                <td><strong>${escapeHtml(item.company)}</strong></td>
                <td>
                  <div class="role-name">${escapeHtml(item.role || "—")}</div>
                  ${item.location ? `<div class="role-meta"><span class="mini-pill">${escapeHtml(item.location)}</span></div>` : ""}
                </td>
                <td><code>${escapeHtml(item.job_id)}</code></td>
                <td>
                  <select class="pv-status-select ${getStatusClass(statusVal)}" data-idx="${idx}" style="padding: 4px 8px; font-size: 12px; font-weight: 600; width: auto;">
                    ${statusOptionsHtml}
                  </select>
                </td>
                <td>${escapeHtml(item.applied_at || "—")}</td>
                <td style="max-width: 240px;">
                  <div style="font-size: 12.5px; color: var(--text-muted); white-space: pre-wrap; max-height: 54px; overflow: hidden;">${escapeHtml(item.notes || "—")}</div>
                  ${item.referral ? `<div class="role-meta"><span class="mini-pill">Ref: ${escapeHtml(item.referral)}</span></div>` : ""}
                </td>
                <td>
                  <div class="apply-action-group">
                    ${linkHtml}
                    <button type="button" class="btn btn-sm pv-btn-edit" data-idx="${idx}">Edit</button>
                    <button type="button" class="btn btn-sm btn-danger pv-btn-del" data-idx="${idx}">Remove</button>
                  </div>
                </td>
              </tr>
            `;
          })
          .join("")
      : `<tr><td colspan="8" style="text-align:center; padding: 36px; color: var(--text-muted);">No applied jobs recorded yet. Mark jobs on the Public Job Board or click <strong>+ Add Applied Job</strong>.</td></tr>`;

    this.containerEl.innerHTML = `
      <div class="summary-card">
        <div class="summary-top">
          <div class="summary-meta">
            <h2>
              <span>My Private Applied Tracker</span>
              <span class="chip chip-ttl">AES-256 Encrypted &amp; Synced</span>
            </h2>
            <p>Private PIN-protected workspace synced with Firebase Firestore. Only you can decrypt these records.</p>
          </div>
          <div class="header-stats">
            <div class="stat-badge">
              <div class="stat-value">${counts.total}</div>
              <div class="stat-label">Total Applied</div>
            </div>
            <div class="stat-badge">
              <div class="stat-value">${counts.screening}</div>
              <div class="stat-label">Screening</div>
            </div>
            <div class="stat-badge">
              <div class="stat-value">${counts.interviewing}</div>
              <div class="stat-label">Interviewing</div>
            </div>
            <div class="stat-badge stat-applied">
              <div class="stat-value">${counts.offer}</div>
              <div class="stat-label">Offers</div>
            </div>
          </div>
        </div>
        <div class="filters-summary" style="justify-content: space-between;">
          <div class="actions-group">
            <button type="button" class="btn btn-primary btn-sm" id="pv-btn-add">+ Add Applied Job</button>
            <button type="button" class="btn btn-sm" id="pv-btn-import">Import applied_jobs.json</button>
            <input type="file" id="pv-import-file" accept=".json,application/json" style="display: none;">
            <button type="button" class="btn btn-sm" id="pv-btn-export-json">Export JSON</button>
            <button type="button" class="btn btn-sm" id="pv-btn-export-csv">Export CSV</button>
          </div>
          <div class="actions-group">
            <button type="button" class="btn btn-sm" id="pv-btn-change-pin">Change PIN</button>
            <button type="button" class="btn btn-sm btn-danger" id="pv-btn-lock">Lock Vault</button>
          </div>
        </div>
      </div>

      <div class="controls-bar controls-grid">
        <div class="control-item col-span-8">
          <label for="pv-search">Search Applied Jobs</label>
          <input type="text" id="pv-search" value="${escapeHtml(this.searchQuery)}" placeholder="Search company, role, job ID, notes, referral...">
        </div>
        <div class="control-item col-span-4">
          <label for="pv-status-filter">Application Status</label>
          <select id="pv-status-filter">
            <option value="all" ${this.statusFilter === "all" ? "selected" : ""}>All Statuses</option>
            ${STATUS_OPTIONS.map((s) => `<option value="${s}" ${this.statusFilter === s ? "selected" : ""}>${s}</option>`).join("")}
          </select>
        </div>
      </div>

      <div class="company-card">
        <div class="table-responsive">
          <table class="jobs-table">
            <thead>
              <tr>
                <th class="col-sno">#</th>
                <th>Company</th>
                <th>Role &amp; Location</th>
                <th>Job ID</th>
                <th>Status</th>
                <th>Applied At</th>
                <th>Notes / Referral</th>
                <th style="text-align: center;">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml}
            </tbody>
          </table>
        </div>
      </div>

      <!-- Inline Edit / Add Modal -->
      <div class="modal-backdrop" id="pv-modal-entry">
        <div class="modal modal-sm">
          <div class="modal-header">
            <h3 id="pv-modal-title">Add Applied Job</h3>
            <button type="button" class="modal-close" id="pv-modal-close">&times;</button>
          </div>
          <form id="pv-form-entry">
            <div class="modal-body">
              <input type="hidden" id="pv-edit-idx" value="-1">
              <div class="form-grid">
                <div class="form-group">
                  <label for="pv-f-company">Company *</label>
                  <input type="text" id="pv-f-company" required placeholder="e.g. NVIDIA">
                </div>
                <div class="form-group">
                  <label for="pv-f-jobid">Job ID *</label>
                  <input type="text" id="pv-f-jobid" required placeholder="e.g. JR198234">
                </div>
                <div class="form-group full">
                  <label for="pv-f-role">Role Title</label>
                  <input type="text" id="pv-f-role" placeholder="e.g. Senior Verification Engineer">
                </div>
                <div class="form-group">
                  <label for="pv-f-location">Location</label>
                  <input type="text" id="pv-f-location" placeholder="e.g. Bengaluru, India">
                </div>
                <div class="form-group">
                  <label for="pv-f-status">Status</label>
                  <select id="pv-f-status">
                    ${STATUS_OPTIONS.map((s) => `<option value="${s}">${s}</option>`).join("")}
                  </select>
                </div>
                <div class="form-group">
                  <label for="pv-f-applied-at">Applied Date/Time</label>
                  <input type="text" id="pv-f-applied-at" placeholder="YYYY-MM-DD HH:MM:SS">
                </div>
                <div class="form-group">
                  <label for="pv-f-referral">Referral / Resume Used</label>
                  <input type="text" id="pv-f-referral" placeholder="Optional">
                </div>
                <div class="form-group full">
                  <label for="pv-f-url">Job Posting URL</label>
                  <input type="url" id="pv-f-url" placeholder="https://...">
                </div>
                <div class="form-group full">
                  <label for="pv-f-notes">Private Notes</label>
                  <textarea id="pv-f-notes" rows="3" placeholder="Recruiter contact, interview dates, compensation notes..."></textarea>
                </div>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn" id="pv-modal-cancel">Cancel</button>
              <button type="submit" class="btn btn-primary" id="pv-modal-save">Save to Vault</button>
            </div>
          </form>
        </div>
      </div>

      <!-- Change PIN Modal -->
      <div class="modal-backdrop" id="pv-modal-pin">
        <div class="modal modal-sm">
          <div class="modal-header">
            <h3>Change Vault PIN</h3>
            <button type="button" class="modal-close" id="pv-pin-close">&times;</button>
          </div>
          <form id="pv-form-change-pin">
            <div class="modal-body">
              <p class="form-hint">Re-encrypts all your saved applied jobs under a new PIN and removes the old vault document.</p>
              <div class="form-group">
                <label for="pv-new-pin">New PIN (4+ characters)</label>
                <input type="password" id="pv-new-pin" minlength="4" required>
              </div>
              <div class="form-group">
                <label for="pv-confirm-pin">Confirm New PIN</label>
                <input type="password" id="pv-confirm-pin" minlength="4" required>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn" id="pv-pin-cancel">Cancel</button>
              <button type="submit" class="btn btn-primary">Update PIN</button>
            </div>
          </form>
        </div>
      </div>
    `;

    this.bindDashboardEvents();
  }

  bindDashboardEvents() {
    const root = this.containerEl;
    const modalEntry = root.querySelector("#pv-modal-entry");
    const modalPin = root.querySelector("#pv-modal-pin");

    root.querySelector("#pv-search")?.addEventListener("input", (e) => {
      this.searchQuery = e.target.value;
      this.renderDashboard();
      const input = this.containerEl.querySelector("#pv-search");
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    });

    root.querySelector("#pv-status-filter")?.addEventListener("change", (e) => {
      this.statusFilter = e.target.value;
      this.renderDashboard();
    });

    root.querySelector("#pv-btn-lock")?.addEventListener("click", () => this.lockVault());

    root.querySelector("#pv-btn-export-json")?.addEventListener("click", () => {
      downloadFile(
        JSON.stringify(this.vaultData.applied_jobs || [], null, 2),
        "applied_jobs.json",
        "application/json"
      );
      showToast("Exported applied_jobs.json", "success");
    });

    root.querySelector("#pv-btn-export-csv")?.addEventListener("click", () => {
      const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const header = ["Company", "Job ID", "Role", "Location", "Status", "Applied At", "Referral", "URL", "Notes"].map(esc).join(",");
      const rows = (this.vaultData.applied_jobs || []).map((x) =>
        [x.company, x.job_id, x.role, x.location, x.status || "Applied", x.applied_at, x.referral, x.url, x.notes].map(esc).join(",")
      );
      downloadFile([header, ...rows].join("\n"), "applied_jobs.csv", "text/csv;charset=utf-8;");
      showToast("Exported applied_jobs.csv", "success");
    });

    const fileInput = root.querySelector("#pv-import-file");
    root.querySelector("#pv-btn-import")?.addEventListener("click", () => fileInput?.click());
    fileInput?.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const added = await this.importAppliedJson(parsed);
        showToast(`Imported ${added} new applied job(s) into Firebase vault.`, "success");
      } catch (err) {
        showToast(`Import failed: ${err.message}`, "error");
      }
      fileInput.value = "";
    });

    // Inline status change
    root.querySelectorAll(".pv-status-select").forEach((sel) => {
      sel.addEventListener("change", async (e) => {
        const idx = Number(e.target.dataset.idx);
        try {
          await this.updateJobEntry(idx, { status: e.target.value });
          showToast("Status updated & encrypted in Firebase.", "success");
        } catch (err) {
          showToast(`Failed to update status: ${err.message}`, "error");
        }
      });
    });

    // Delete entry
    root.querySelectorAll(".pv-btn-del").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        const idx = Number(e.currentTarget.dataset.idx);
        const item = this.vaultData.applied_jobs[idx];
        if (!item) return;
        if (!confirm(`Remove ${item.company} — ${item.role || item.job_id} from your private tracker?`)) return;
        this.vaultData.applied_jobs.splice(idx, 1);
        try {
          await this.persistVault();
          this.onVaultStateChange?.(true);
          this.render();
          showToast("Removed from private vault.", "info");
        } catch (err) {
          showToast(`Failed to remove: ${err.message}`, "error");
        }
      });
    });

    // Open Add / Edit Modal
    const openModal = (idx = -1) => {
      const titleEl = root.querySelector("#pv-modal-title");
      const editIdxEl = root.querySelector("#pv-edit-idx");
      const fComp = root.querySelector("#pv-f-company");
      const fJid = root.querySelector("#pv-f-jobid");
      const fRole = root.querySelector("#pv-f-role");
      const fLoc = root.querySelector("#pv-f-location");
      const fStatus = root.querySelector("#pv-f-status");
      const fAt = root.querySelector("#pv-f-applied-at");
      const fRef = root.querySelector("#pv-f-referral");
      const fUrl = root.querySelector("#pv-f-url");
      const fNotes = root.querySelector("#pv-f-notes");

      editIdxEl.value = String(idx);
      if (idx >= 0 && this.vaultData.applied_jobs[idx]) {
        const item = this.vaultData.applied_jobs[idx];
        titleEl.textContent = "Edit Applied Job";
        fComp.value = item.company || "";
        fJid.value = item.job_id || "";
        fRole.value = item.role || "";
        fLoc.value = item.location || "";
        fStatus.value = item.status || "Applied";
        fAt.value = item.applied_at || "";
        fRef.value = item.referral || "";
        fUrl.value = item.url || "";
        fNotes.value = item.notes || "";
      } else {
        titleEl.textContent = "Add Applied Job";
        fComp.value = "";
        fJid.value = "";
        fRole.value = "";
        fLoc.value = "";
        fStatus.value = "Applied";
        fAt.value = new Date().toISOString().replace("T", " ").slice(0, 19);
        fRef.value = "";
        fUrl.value = "";
        fNotes.value = "";
      }
      modalEntry.classList.add("open");
    };

    root.querySelector("#pv-btn-add")?.addEventListener("click", () => openModal(-1));
    root.querySelectorAll(".pv-btn-edit").forEach((btn) => {
      btn.addEventListener("click", (e) => openModal(Number(e.currentTarget.dataset.idx)));
    });
    root.querySelector("#pv-modal-close")?.addEventListener("click", () => modalEntry.classList.remove("open"));
    root.querySelector("#pv-modal-cancel")?.addEventListener("click", () => modalEntry.classList.remove("open"));

    root.querySelector("#pv-form-entry")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const idx = Number(root.querySelector("#pv-edit-idx").value);
      const payload = {
        company: root.querySelector("#pv-f-company").value.trim(),
        job_id: root.querySelector("#pv-f-jobid").value.trim(),
        role: root.querySelector("#pv-f-role").value.trim(),
        location: root.querySelector("#pv-f-location").value.trim(),
        status: root.querySelector("#pv-f-status").value,
        applied_at: root.querySelector("#pv-f-applied-at").value.trim(),
        referral: root.querySelector("#pv-f-referral").value.trim(),
        url: root.querySelector("#pv-f-url").value.trim(),
        notes: root.querySelector("#pv-f-notes").value.trim(),
      };

      const saveBtn = root.querySelector("#pv-modal-save");
      saveBtn.disabled = true;
      try {
        if (idx >= 0) {
          await this.updateJobEntry(idx, payload);
          showToast("Entry updated in private vault.", "success");
        } else {
          await this.markJobApplied(payload);
          showToast("Added to private vault.", "success");
        }
        modalEntry.classList.remove("open");
      } catch (err) {
        showToast(`Save failed: ${err.message}`, "error");
      } finally {
        saveBtn.disabled = false;
      }
    });

    // Change PIN modal
    root.querySelector("#pv-btn-change-pin")?.addEventListener("click", () => modalPin.classList.add("open"));
    root.querySelector("#pv-pin-close")?.addEventListener("click", () => modalPin.classList.remove("open"));
    root.querySelector("#pv-pin-cancel")?.addEventListener("click", () => modalPin.classList.remove("open"));

    root.querySelector("#pv-form-change-pin")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const p1 = root.querySelector("#pv-new-pin").value;
      const p2 = root.querySelector("#pv-confirm-pin").value;
      if (p1 !== p2) {
        showToast("PINs do not match.", "error");
        return;
      }
      try {
        const res = await rekeyPrivateVault(this.vaultId, p1, this.vaultData);
        this.vaultId = res.vaultId;
        this.aesKey = res.aesKey;
        if (sessionStorage.getItem(SESSION_PIN_KEY)) {
          sessionStorage.setItem(SESSION_PIN_KEY, p1);
        }
        modalPin.classList.remove("open");
        showToast("PIN updated and vault re-encrypted!", "success");
      } catch (err) {
        showToast(`Failed to change PIN: ${err.message}`, "error");
      }
    });
  }
}
