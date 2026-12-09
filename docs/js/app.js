/**
 * JobFinder Web App Main Controller
 * ==================================
 * - Public Multi-User Job Board (`#/`)
 * - Private PIN-Protected Applied Tracker (`#/private`)
 * - On-Demand Fetch Modal via GitHub Actions `workflow_dispatch`
 * - Settings Modal for Firebase & GitHub Configuration
 */

import {
  isFirebaseConfigured,
  getFirebaseConfig,
  saveFirebaseOverride,
  clearFirebaseOverride,
  fetchLatestJobBoard,
} from "./firebase-service.js";
import {
  detectRepoDefaults,
  saveGitHubConfig,
  getSavedGitHubPat,
  saveGitHubPat,
  clearGitHubSettings,
  triggerFetchWorkflow,
  startRunMonitor,
} from "./github-actions.js";
import { PrivateVaultController } from "./private-page.js";
import {
  escapeHtml,
  normalizeAppliedKey,
  formatTimestamp,
  formatCountdown,
  getAtsBadgeClass,
  showToast,
  downloadFile,
  exportJobsCsv,
} from "./utils.js";

const LOCAL_MARKS_KEY = "jf_public_local_marks_v1";
const PAGE_SIZE = 100;

const state = {
  route: "public",
  companiesConfig: [],
  meta: null,
  allJobs: [],
  isExpired: false,
  filteredJobs: [],
  viewMode: "merged", // 'merged' | 'grouped'
  hideApplied: false,
  sortBy: "date", // 'company' | 'title' | 'location' | 'date'
  sortDir: "asc", // 'asc' | 'desc'
  page: 1,
  collapsedSlugs: new Set(),
  selectedLocations: null, // null = all selected, Set<string> otherwise
  localMarks: new Map(), // key -> { company, job_id, role, applied_at }
  stopRunMonitor: null,
};

// Elements
const els = {
  viewPublic: document.getElementById("view-public"),
  viewPrivate: document.getElementById("view-private"),
  navPublic: document.getElementById("nav-tab-public"),
  navPrivate: document.getElementById("nav-tab-private"),
  lockDot: document.getElementById("private-lock-dot"),
  topBanners: document.getElementById("top-banners"),
  boardContent: document.getElementById("board-content"),
  badgeTrigger: document.getElementById("badge-trigger"),
  badgeTtl: document.getElementById("badge-ttl"),
  runTimestamp: document.getElementById("run-timestamp-text"),
  runFilterChips: document.getElementById("run-filters-chips"),
  statCompanies: document.getElementById("stat-total-companies"),
  statTotalJobs: document.getElementById("stat-total-jobs"),
  statVisibleJobs: document.getElementById("stat-visible-jobs"),
  statAppliedCount: document.getElementById("stat-applied-count"),
  statAppliedLabel: document.getElementById("stat-applied-label"),
  filterCompany: document.getElementById("filter-company"),
  filterAts: document.getElementById("filter-ats"),
  filterDomain: document.getElementById("filter-domain"),
  filterPosted: document.getElementById("filter-posted"),
  filterRemote: document.getElementById("filter-remote"),
  filterSort: document.getElementById("filter-sort"),
  filterRole: document.getElementById("filter-role"),
  locTrigger: document.getElementById("location-trigger"),
  locMenu: document.getElementById("location-menu"),
  locLabel: document.getElementById("location-selected-label"),
  locSearch: document.getElementById("loc-search"),
  locOptionsList: document.getElementById("loc-options-list"),
  resultsCounter: document.getElementById("results-counter"),
  btnViewMerged: document.getElementById("btn-view-merged"),
  btnViewGrouped: document.getElementById("btn-view-grouped"),
  btnCollapseAll: document.getElementById("btn-toggle-collapse-all"),
  btnHideApplied: document.getElementById("btn-hide-applied"),
};

// Private Vault Controller
const privateVault = new PrivateVaultController({
  containerEl: els.viewPrivate,
  onVaultStateChange: (unlocked) => {
    els.lockDot.classList.toggle("unlocked", unlocked);
    updateAppliedHeaderStats();
    applyFiltersAndRender();
  },
  onOpenSettings: () => openSettingsModal(),
});

// ---------------------------------------------------------------------------
// Local Guest Marks (for multi-user browser persistence when PIN is locked)
// ---------------------------------------------------------------------------

function loadLocalMarks() {
  state.localMarks.clear();
  try {
    const raw = localStorage.getItem(LOCAL_MARKS_KEY);
    if (!raw) return;
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (item?.company && item?.job_id) {
          state.localMarks.set(normalizeAppliedKey(item.company, item.job_id), item);
        }
      }
    }
  } catch {
    // ignore corrupt localStorage
  }
}

function saveLocalMarks() {
  localStorage.setItem(LOCAL_MARKS_KEY, JSON.stringify(Array.from(state.localMarks.values())));
}

function getJobAppliedStatus(job) {
  if (privateVault.unlocked) {
    const entry = privateVault.findAppliedEntry(job.company, job.job_id, job.job_id_full);
    if (entry) {
      return { applied: true, source: "vault", status: entry.status || "Applied" };
    }
    return { applied: false, source: "vault" };
  }
  const k1 = normalizeAppliedKey(job.company, job.job_id);
  const k2 = job.job_id_full ? normalizeAppliedKey(job.company, job.job_id_full) : null;
  if (state.localMarks.has(k1) || (k2 && state.localMarks.has(k2))) {
    return { applied: true, source: "local", status: "Marked" };
  }
  return { applied: false, source: "local" };
}

function updateAppliedHeaderStats() {
  if (privateVault.unlocked) {
    const count = state.allJobs.filter((j) =>
      Boolean(privateVault.findAppliedEntry(j.company, j.job_id, j.job_id_full))
    ).length;
    els.statAppliedCount.textContent = String(count);
    els.statAppliedLabel.textContent = "Applied (Vault)";
  } else {
    const count = state.allJobs.filter((j) => getJobAppliedStatus(j).applied).length;
    els.statAppliedCount.textContent = String(count);
    els.statAppliedLabel.textContent = "Marked (Local)";
  }
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

function syncRouteFromHash() {
  const hash = window.location.hash || "#/";
  const nextRoute = hash.startsWith("#/private") ? "private" : "public";
  state.route = nextRoute;

  const isPrivate = nextRoute === "private";
  els.viewPublic.style.display = isPrivate ? "none" : "block";
  els.viewPrivate.style.display = isPrivate ? "block" : "none";
  els.navPublic.classList.toggle("active", !isPrivate);
  els.navPrivate.classList.toggle("active", isPrivate);

  if (isPrivate) {
    privateVault.render();
  }
}

function navigateTo(route) {
  window.location.hash = route === "private" ? "#/private" : "#/";
}

// ---------------------------------------------------------------------------
// Companies Config & Board Data Loading
// ---------------------------------------------------------------------------

async function loadCompaniesConfig() {
  try {
    const res = await fetch("companies.json", { cache: "no-store" });
    if (res.ok) {
      state.companiesConfig = await res.json();
    }
  } catch (err) {
    console.warn("Could not load companies.json:", err);
    state.companiesConfig = [];
  }
  populateFetchModalCompanies();
}

function renderTopBanners() {
  const banners = [];
  if (!isFirebaseConfigured()) {
    banners.push(`
      <div class="banner banner-warning">
        <div>
          <strong>Firebase Setup Needed:</strong> Add your Firebase Web App config to <code>docs/firebase-config.js</code> (for all users) or click <strong>Settings</strong> to test it in your browser.
        </div>
        <button type="button" class="btn btn-sm btn-primary" id="banner-open-settings">Configure Firebase</button>
      </div>
    `);
  } else if (state.isExpired) {
    banners.push(`
      <div class="banner banner-warning">
        <div>
          <strong>Snapshot Expired (&gt;24 hours old):</strong> The stored job data is older than 24 hours. Wait for the daily 05:00 PM IST cron or trigger a fresh fetch now.
        </div>
        <button type="button" class="btn btn-sm btn-primary" id="banner-fetch-now">Fetch Fresh Jobs</button>
      </div>
    `);
  }

  els.topBanners.innerHTML = banners.join("");
  document.getElementById("banner-open-settings")?.addEventListener("click", openSettingsModal);
  document.getElementById("banner-fetch-now")?.addEventListener("click", openFetchModal);
}

async function loadJobBoard() {
  renderTopBanners();

  if (!isFirebaseConfigured()) {
    els.badgeTrigger.textContent = "Not Configured";
    els.badgeTtl.textContent = "";
    els.runTimestamp.textContent = "Configure Firebase to load job data.";
    els.boardContent.innerHTML = `
      <div class="empty-card">
        <h3>Welcome to JobFinder Web</h3>
        <p style="margin-bottom: 16px;">Connect your Firebase Firestore database to display daily job snapshots and your private PIN tracker.</p>
        <button type="button" class="btn btn-primary" id="empty-open-settings">Open Firebase &amp; GitHub Settings</button>
      </div>
    `;
    document.getElementById("empty-open-settings")?.addEventListener("click", openSettingsModal);
    return;
  }

  els.boardContent.innerHTML = `
    <div class="empty-card">
      <div class="spinner" style="margin-bottom: 12px;"></div>
      <h3>Loading latest jobs from Firebase...</h3>
      <p>Reading latest snapshot metadata and chunks.</p>
    </div>
  `;

  try {
    const res = await fetchLatestJobBoard();
    state.meta = res.meta;
    state.allJobs = res.jobs || [];
    state.isExpired = res.isExpired;

    renderTopBanners();
    renderSummaryHeader();
    populateFilterDropdowns();
    updateAppliedHeaderStats();
    applyFiltersAndRender();
  } catch (err) {
    console.error("Failed to load job board:", err);
    els.boardContent.innerHTML = `
      <div class="empty-card">
        <h3>Failed to load from Firebase</h3>
        <p style="color: var(--danger); margin-bottom: 14px;">${escapeHtml(err.message)}</p>
        <button type="button" class="btn btn-primary" id="btn-retry-load">Retry</button>
      </div>
    `;
    document.getElementById("btn-retry-load")?.addEventListener("click", loadJobBoard);
  }
}

function renderSummaryHeader() {
  const meta = state.meta;
  if (!meta) {
    els.badgeTrigger.textContent = "No Runs Yet";
    els.badgeTtl.textContent = "";
    els.runTimestamp.textContent = "No job snapshot found in Firebase. Click 'Fetch Jobs Now' to run your first fetch.";
    els.statCompanies.textContent = "0";
    els.statTotalJobs.textContent = "0";
    els.statVisibleJobs.textContent = "0";
    els.runFilterChips.innerHTML = `<span class="filter-label">Fetch Filters:</span><span class="chip">None</span>`;
    return;
  }

  const trig = meta.trigger === "cron" ? "Daily Cron (5:00 PM IST)" : meta.trigger === "cleanup" ? "24h Expired Cleanup" : "Manual Fetch";
  els.badgeTrigger.textContent = trig;

  const ttl = formatCountdown(meta.expires_at);
  els.badgeTtl.textContent = ttl.label;
  els.badgeTtl.className = `chip ${ttl.expired ? "chip-expired" : "chip-ttl"}`;

  els.runTimestamp.textContent = `Last updated: ${formatTimestamp(meta.run_completed_at || meta.run_started_at)} (${meta.successful_companies ?? 0}/${meta.total_companies ?? 0} companies succeeded)`;

  els.statCompanies.textContent = String(meta.total_companies ?? 0);
  els.statTotalJobs.textContent = String(state.allJobs.length);

  const filters = meta.filters || {};
  const entries = Object.entries(filters).filter(([, v]) => v !== "" && v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0));
  if (entries.length === 0) {
    els.runFilterChips.innerHTML = `<span class="filter-label">Fetch Filters:</span><span class="chip">Global / All Active</span>`;
  } else {
    const chips = entries.map(([k, v]) => {
      const label = k.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
      const val = Array.isArray(v) ? v.join(", ") : String(v);
      return `<span class="chip"><strong>${escapeHtml(label)}:</strong> ${escapeHtml(val)}</span>`;
    });
    els.runFilterChips.innerHTML = `<span class="filter-label">Fetch Filters:</span>${chips.join("")}`;
  }
}

function populateFilterDropdowns() {
  // Company select
  const compCounts = new Map();
  const atsSet = new Set();
  const domainSet = new Set();
  const locCounts = new Map();

  for (const j of state.allJobs) {
    compCounts.set(j.company, (compCounts.get(j.company) || 0) + 1);
    if (j.source_ats) atsSet.add(j.source_ats);
    if (j.domain) domainSet.add(j.domain);
    const tags = Array.isArray(j.loc_tags) && j.loc_tags.length ? j.loc_tags : [j.location || "Unspecified"];
    for (const t of tags) {
      locCounts.set(t, (locCounts.get(t) || 0) + 1);
    }
  }

  const prevComp = els.filterCompany.value;
  const sortedComps = Array.from(compCounts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  els.filterCompany.innerHTML =
    `<option value="all">All Companies (${state.allJobs.length})</option>` +
    sortedComps.map(([c, cnt]) => `<option value="${escapeHtml(c)}">${escapeHtml(c)} (${cnt})</option>`).join("");
  if (compCounts.has(prevComp)) els.filterCompany.value = prevComp;

  // ATS select
  const prevAts = els.filterAts.value;
  els.filterAts.innerHTML =
    `<option value="all">All Platforms</option>` +
    Array.from(atsSet).sort().map((a) => `<option value="${escapeHtml(a)}">${escapeHtml(a.toUpperCase())}</option>`).join("");
  if (atsSet.has(prevAts)) els.filterAts.value = prevAts;

  // Domain select
  const prevDom = els.filterDomain.value;
  els.filterDomain.innerHTML =
    `<option value="all">All Domains</option>` +
    Array.from(domainSet).sort().map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join("");
  if (domainSet.has(prevDom)) els.filterDomain.value = prevDom;

  // Locations multiselect
  const sortedLocs = Array.from(locCounts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  state.selectedLocations = new Set(sortedLocs.map(([t]) => t));
  els.locOptionsList.innerHTML = sortedLocs
    .map(
      ([tag, cnt]) => `
      <label class="multiselect-option" data-loc-name="${escapeHtml(tag.toLowerCase())}">
        <input type="checkbox" class="loc-checkbox" value="${escapeHtml(tag)}" checked>
        <span class="option-label">${escapeHtml(tag)}</span>
        <span class="option-count">${cnt}</span>
      </label>
    `
    )
    .join("");
  updateLocationTriggerLabel();
}

function updateLocationTriggerLabel() {
  const checkboxes = Array.from(els.locOptionsList.querySelectorAll(".loc-checkbox"));
  const checked = checkboxes.filter((cb) => cb.checked);
  if (checkboxes.length === 0 || checked.length === checkboxes.length) {
    els.locLabel.textContent = "All Locations";
  } else if (checked.length === 0) {
    els.locLabel.textContent = "No Location Selected";
  } else if (checked.length === 1) {
    els.locLabel.textContent = checked[0].value;
  } else {
    els.locLabel.textContent = `${checked.length} locations selected`;
  }
}

// ---------------------------------------------------------------------------
// Filtering, Sorting & Rendering
// ---------------------------------------------------------------------------

function applyFiltersAndRender() {
  const compVal = els.filterCompany.value;
  const atsVal = els.filterAts.value;
  const domVal = els.filterDomain.value;
  const postedVal = els.filterPosted.value;
  const remoteVal = els.filterRemote.value;
  const rawRole = els.filterRole.value.trim().toLowerCase();
  const terms = rawRole
    ? rawRole.split(",").map((t) => t.trim()).filter(Boolean)
    : [];

  const totalLocOptions = els.locOptionsList.querySelectorAll(".loc-checkbox").length;
  const allLocsSelected = state.selectedLocations && state.selectedLocations.size === totalLocOptions;

  let filtered = state.allJobs.filter((j) => {
    if (compVal !== "all" && j.company !== compVal) return false;
    if (atsVal !== "all" && (j.source_ats || "").toLowerCase() !== atsVal.toLowerCase()) return false;
    if (domVal !== "all" && (j.domain || "").toLowerCase() !== domVal.toLowerCase()) return false;

    if (postedVal !== "all") {
      const maxDays = Number(postedVal);
      if (j.posted_days_ago === null || j.posted_days_ago === undefined || Number(j.posted_days_ago) > maxDays) {
        return false;
      }
    }

    if (remoteVal !== "all") {
      const modeStr = `${j.remote_type || ""} ${j.location || ""}`.toLowerCase();
      const isRemote = /\bremote\b|\bvirtual\b|work from home|\bwfh\b/.test(modeStr);
      const isHybrid = /\bhybrid\b/.test(modeStr);
      if (remoteVal === "remote" && !isRemote) return false;
      if (remoteVal === "hybrid" && !isHybrid) return false;
      if (remoteVal === "onsite" && (isRemote || isHybrid)) return false;
    }

    if (!allLocsSelected && state.selectedLocations) {
      const tags = Array.isArray(j.loc_tags) && j.loc_tags.length ? j.loc_tags : [j.location || "Unspecified"];
      if (!tags.some((t) => state.selectedLocations.has(t))) return false;
    }

    if (state.hideApplied && getJobAppliedStatus(j).applied) {
      return false;
    }

    if (terms.length > 0) {
      const hay = `${j.title} ${j.job_id} ${j.company} ${j.location} ${j.employment_type}`.toLowerCase();
      if (!terms.some((t) => hay.includes(t))) return false;
    }

    return true;
  });

  // Sort
  const dir = state.sortDir === "desc" ? -1 : 1;
  filtered.sort((a, b) => {
    if (state.sortBy === "company") {
      return dir * (a.company || "").localeCompare(b.company || "");
    }
    if (state.sortBy === "title") {
      return dir * (a.title || "").localeCompare(b.title || "");
    }
    if (state.sortBy === "location") {
      return dir * (a.location || "").localeCompare(b.location || "");
    }
    // default: posted_days_ago (smallest first in asc)
    const da = a.posted_days_ago ?? 999999;
    const db = b.posted_days_ago ?? 999999;
    if (da !== db) return dir * (da - db);
    return (a.company || "").localeCompare(b.company || "");
  });

  state.filteredJobs = filtered;
  els.statVisibleJobs.textContent = String(filtered.length);
  els.resultsCounter.innerHTML = `Showing <strong>${filtered.length}</strong> of ${state.allJobs.length} jobs`;

  renderBoardResults();
}

function renderJobRowHtml(job, rowIndex, includeCompanyCol) {
  const statusInfo = getJobAppliedStatus(job);
  const rowCls = statusInfo.applied ? "row-applied" : "";
  const postedOn = job.posted_on || "";
  const daysAgo = job.posted_days_ago;
  let postedHtml = `<span style="color: var(--text-light);">N/A</span>`;
  if (postedOn) {
    const rel = daysAgo !== null && daysAgo !== undefined ? (daysAgo === 0 ? "Today" : `${daysAgo}d ago`) : "";
    postedHtml = `<span>${escapeHtml(postedOn)}</span>${rel ? ` <span class="posted-relative">(${escapeHtml(rel)})</span>` : ""}`;
  }

  const applyLink = job.url
    ? `<a href="${escapeHtml(job.url)}" target="_blank" rel="noopener noreferrer" class="btn-apply">Apply ↗</a>`
    : "";

  const encodedKey = encodeURIComponent(JSON.stringify({
    company: job.company,
    job_id: job.job_id,
    job_id_full: job.job_id_full || "",
    title: job.title,
    location: job.location,
    url: job.url,
  }));

  let markHtml = "";
  if (statusInfo.applied) {
    const badgeCls = statusInfo.source === "vault" ? "badge-applied" : "badge-applied badge-local-mark";
    const label = statusInfo.source === "vault" ? `✓ ${statusInfo.status}` : "✓ Marked";
    markHtml = `
      <span class="${badgeCls}">${escapeHtml(label)}</span>
      <button type="button" class="btn btn-sm btn-unmark-job" data-job="${encodedKey}" title="Unmark applied">&times;</button>
    `;
  } else {
    markHtml = `
      <button type="button" class="btn-mark btn-mark-job" data-job="${encodedKey}" title="${privateVault.unlocked ? "Save to Private Vault" : "Mark locally (Unlock PIN to sync to Firebase)"}">
        + Mark
      </button>
    `;
  }

  const companyCol = includeCompanyCol
    ? `<td>
         <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
           <strong>${escapeHtml(job.company)}</strong>
           <span class="badge ${getAtsBadgeClass(job.source_ats)}">${escapeHtml((job.source_ats || "").toUpperCase())}</span>
         </div>
       </td>`
    : "";

  return `
    <tr class="${rowCls}">
      <td class="col-sno">${rowIndex}</td>
      ${companyCol}
      <td>
        <div class="role-name">${escapeHtml(job.title)}</div>
        <div class="role-meta">
          ${job.remote_type ? `<span class="mini-pill">${escapeHtml(job.remote_type)}</span>` : ""}
          ${job.employment_type ? `<span class="mini-pill">${escapeHtml(job.employment_type)}</span>` : ""}
        </div>
      </td>
      <td><code>${escapeHtml(job.job_id)}</code></td>
      <td>${escapeHtml(job.location || "Not specified")}</td>
      <td>${postedHtml}</td>
      <td style="text-align:center;">
        <div class="apply-action-group">
          ${applyLink}
          ${markHtml}
        </div>
      </td>
    </tr>
  `;
}

function renderBoardResults() {
  if (!state.meta && state.allJobs.length === 0) {
    return;
  }

  if (state.filteredJobs.length === 0) {
    els.boardContent.innerHTML = `
      <div class="empty-card">
        <h3>No matching jobs found</h3>
        <p>Try widening your keyword, location, posted-date, or company filters.</p>
      </div>
    `;
    return;
  }

  if (state.viewMode === "merged") {
    renderMergedView();
  } else {
    renderGroupedView();
  }

  bindJobActionButtons();
}

function renderMergedView() {
  const total = state.filteredJobs.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (state.page > totalPages) state.page = totalPages;
  const start = (state.page - 1) * PAGE_SIZE;
  const slice = state.filteredJobs.slice(start, start + PAGE_SIZE);

  const sortArrow = (col) => {
    if (state.sortBy !== col) return "⇅";
    return state.sortDir === "asc" ? "↑" : "↓";
  };

  const rowsHtml = slice.map((j, idx) => renderJobRowHtml(j, start + idx + 1, true)).join("");

  els.boardContent.innerHTML = `
    <div class="company-card">
      <div class="company-header" style="cursor: default;">
        <div class="company-title-area">
          <h2 class="company-name">Unified Job Board</h2>
          <span class="badge badge-count">${total} matching jobs</span>
        </div>
        <div style="font-size: 12.5px; color: var(--text-muted);">
          Page ${state.page} of ${totalPages}
        </div>
      </div>
      <div class="table-responsive">
        <table class="jobs-table">
          <thead>
            <tr>
              <th class="col-sno">#</th>
              <th><button type="button" class="th-sort" data-sort="company">Company ${sortArrow("company")}</button></th>
              <th><button type="button" class="th-sort" data-sort="title">Role Name ${sortArrow("title")}</button></th>
              <th>Job ID</th>
              <th><button type="button" class="th-sort" data-sort="location">Location ${sortArrow("location")}</button></th>
              <th><button type="button" class="th-sort" data-sort="date">Posted Date ${sortArrow("date")}</button></th>
              <th style="text-align: center;">Action</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
      </div>
      ${totalPages > 1 ? `
        <div class="pagination-bar">
          <div>Showing ${start + 1}–${Math.min(start + PAGE_SIZE, total)} of ${total}</div>
          <div class="actions-group">
            <button type="button" class="btn btn-sm" id="pg-prev" ${state.page <= 1 ? "disabled" : ""}>← Previous</button>
            <button type="button" class="btn btn-sm" id="pg-next" ${state.page >= totalPages ? "disabled" : ""}>Next →</button>
          </div>
        </div>
      ` : ""}
    </div>
  `;

  els.boardContent.querySelectorAll(".th-sort").forEach((btn) => {
    btn.addEventListener("click", () => {
      const col = btn.dataset.sort;
      if (state.sortBy === col) {
        state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
      } else {
        state.sortBy = col;
        state.sortDir = "asc";
      }
      const sortKey = `${state.sortBy}:${state.sortDir}`;
      if (els.filterSort && Array.from(els.filterSort.options).some((o) => o.value === sortKey)) {
        els.filterSort.value = sortKey;
      }
      state.page = 1;
      applyFiltersAndRender();
    });
  });

  document.getElementById("pg-prev")?.addEventListener("click", () => {
    if (state.page > 1) {
      state.page--;
      renderBoardResults();
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  });
  document.getElementById("pg-next")?.addEventListener("click", () => {
    if (state.page < totalPages) {
      state.page++;
      renderBoardResults();
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  });
}

function renderGroupedView() {
  const byCompany = new Map();
  for (const j of state.filteredJobs) {
    if (!byCompany.has(j.company)) byCompany.set(j.company, []);
    byCompany.get(j.company).push(j);
  }

  const sortedEntries = Array.from(byCompany.entries()).sort((a, b) => a[0].localeCompare(b[0]));

  els.boardContent.innerHTML = sortedEntries
    .map(([compName, jobs]) => {
      const slug = compName.toLowerCase().replace(/[^a-z0-9]+/g, "_");
      const isCollapsed = state.collapsedSlugs.has(slug);
      const ats = jobs[0]?.source_ats || "careers";

      const rowsHtml = isCollapsed
        ? ""
        : jobs.map((j, idx) => renderJobRowHtml(j, idx + 1, false)).join("");

      return `
        <section class="company-card ${isCollapsed ? "is-collapsed" : ""}" data-slug="${escapeHtml(slug)}">
          <div class="company-header" data-toggle-company="${escapeHtml(slug)}">
            <div class="company-title-area">
              <button type="button" class="company-collapse-btn" aria-expanded="${!isCollapsed}">
                <svg class="chevron-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"></polyline></svg>
              </button>
              <h2 class="company-name">${escapeHtml(compName)}</h2>
              <span class="badge ${getAtsBadgeClass(ats)}">${escapeHtml(ats.toUpperCase())}</span>
              <span class="badge badge-count">${jobs.length} jobs</span>
            </div>
          </div>
          ${isCollapsed ? "" : `
            <div class="table-responsive">
              <table class="jobs-table">
                <thead>
                  <tr>
                    <th class="col-sno">#</th>
                    <th>Role Name</th>
                    <th>Job ID</th>
                    <th>Location</th>
                    <th>Posted Date</th>
                    <th style="text-align: center;">Action</th>
                  </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
              </table>
            </div>
          `}
        </section>
      `;
    })
    .join("");

  els.boardContent.querySelectorAll("[data-toggle-company]").forEach((hdr) => {
    hdr.addEventListener("click", () => {
      const slug = hdr.dataset.toggleCompany;
      if (state.collapsedSlugs.has(slug)) {
        state.collapsedSlugs.delete(slug);
      } else {
        state.collapsedSlugs.add(slug);
      }
      renderGroupedView();
      bindJobActionButtons();
    });
  });
}

function bindJobActionButtons() {
  els.boardContent.querySelectorAll(".btn-mark-job").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const payload = JSON.parse(decodeURIComponent(e.currentTarget.dataset.job));
      if (privateVault.unlocked) {
        try {
          await privateVault.markJobApplied(payload);
          showToast(`Saved "${payload.title}" to your encrypted Private Vault.`, "success");
          updateAppliedHeaderStats();
          applyFiltersAndRender();
        } catch (err) {
          showToast(`Failed to save: ${err.message}`, "error");
        }
      } else {
        const key = normalizeAppliedKey(payload.company, payload.job_id);
        state.localMarks.set(key, {
          company: payload.company,
          job_id: payload.job_id,
          role: payload.title,
          applied_at: new Date().toISOString().replace("T", " ").slice(0, 19),
        });
        saveLocalMarks();
        showToast("Marked locally in this browser. Unlock Private PIN to sync to Firebase.", "info");
        updateAppliedHeaderStats();
        applyFiltersAndRender();
      }
    });
  });

  els.boardContent.querySelectorAll(".btn-unmark-job").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const payload = JSON.parse(decodeURIComponent(e.currentTarget.dataset.job));
      if (privateVault.unlocked) {
        try {
          await privateVault.unmarkJobApplied(payload.company, payload.job_id, payload.job_id_full);
          showToast("Removed from Private Vault.", "info");
          updateAppliedHeaderStats();
          applyFiltersAndRender();
        } catch (err) {
          showToast(`Failed to unmark: ${err.message}`, "error");
        }
      } else {
        state.localMarks.delete(normalizeAppliedKey(payload.company, payload.job_id));
        if (payload.job_id_full) {
          state.localMarks.delete(normalizeAppliedKey(payload.company, payload.job_id_full));
        }
        saveLocalMarks();
        updateAppliedHeaderStats();
        applyFiltersAndRender();
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Fetch Jobs Modal (Eliminates CLI)
// ---------------------------------------------------------------------------

function populateFetchModalCompanies() {
  const domainSel = document.getElementById("fetch-domain");
  const grid = document.getElementById("fetch-company-grid");
  if (!domainSel || !grid) return;

  const enabledComps = state.companiesConfig.filter((c) => c.enabled !== false);
  const domains = Array.from(new Set(enabledComps.map((c) => c.domain).filter(Boolean))).sort();
  domainSel.innerHTML = `<option value="">All Domains</option>` + domains.map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join("");

  grid.innerHTML = enabledComps
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(
      (c) => `
      <label class="company-check-item" data-name="${escapeHtml(c.name.toLowerCase())}" data-ats="${escapeHtml((c.ats || "").toLowerCase())}" data-domain="${escapeHtml((c.domain || "").toLowerCase())}">
        <input type="checkbox" class="fetch-comp-cb" value="${escapeHtml(c.name)}">
        <span>${escapeHtml(c.name)}</span>
      </label>
    `
    )
    .join("");

  const updateCount = () => {
    const cnt = grid.querySelectorAll(".fetch-comp-cb:checked").length;
    document.getElementById("fetch-comp-count").textContent =
      cnt > 0 ? `${cnt} selected` : "0 selected (all enabled)";
  };

  grid.addEventListener("change", updateCount);
  document.getElementById("fetch-company-search")?.addEventListener("input", filterFetchCompanyPicker);
  document.getElementById("btn-fetch-comp-all")?.addEventListener("click", () => {
    grid.querySelectorAll(".company-check-item").forEach((el) => {
      if (el.style.display !== "none") {
        el.querySelector(".fetch-comp-cb").checked = true;
      }
    });
    updateCount();
  });
  document.getElementById("btn-fetch-comp-clear")?.addEventListener("click", () => {
    grid.querySelectorAll(".fetch-comp-cb").forEach((cb) => (cb.checked = false));
    updateCount();
  });
}

function filterFetchCompanyPicker() {
  const q = (document.getElementById("fetch-company-search")?.value || "").trim().toLowerCase();
  document.querySelectorAll("#fetch-company-grid .company-check-item").forEach((el) => {
    const match = !q || el.dataset.name.includes(q) || el.dataset.ats.includes(q) || el.dataset.domain.includes(q);
    el.style.display = match ? "flex" : "none";
  });
}

function openFetchModal() {
  const pat = getSavedGitHubPat();
  const patInput = document.getElementById("fetch-pat");
  if (patInput && pat) patInput.value = pat;
  document.getElementById("modal-fetch").classList.add("open");
}

function setupFetchModalEvents() {
  const noLocCb = document.getElementById("fetch-no-location");
  const locInput = document.getElementById("fetch-location");
  noLocCb?.addEventListener("change", () => {
    locInput.disabled = noLocCb.checked;
  });

  document.getElementById("form-fetch-jobs")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submitBtn = document.getElementById("btn-submit-fetch");
    const statusBox = document.getElementById("fetch-live-status");

    const pat = document.getElementById("fetch-pat").value.trim();
    const rememberPat = document.getElementById("fetch-save-pat").checked;
    saveGitHubPat(pat, rememberPat);

    const selectedCompanies = Array.from(document.querySelectorAll(".fetch-comp-cb:checked")).map((cb) => cb.value);
    const noLocation = document.getElementById("fetch-no-location").checked;
    const rawLoc = document.getElementById("fetch-location").value.trim();

    const inputs = {
      keyword: document.getElementById("fetch-keyword").value.trim(),
      location: noLocation ? "ALL" : (rawLoc || "India"),
      posted_within_days: document.getElementById("fetch-posted-within").value.trim(),
      companies: selectedCompanies.join(","),
      ats: document.getElementById("fetch-ats").value,
      domain: document.getElementById("fetch-domain").value,
      job_family: document.getElementById("fetch-job-family").value.trim(),
      time_type: document.getElementById("fetch-time-type").value,
      max_jobs: document.getElementById("fetch-max-jobs").value.trim() || "0",
      workers: document.getElementById("fetch-workers").value.trim() || "8",
    };

    submitBtn.disabled = true;
    submitBtn.textContent = "Dispatching...";
    statusBox.style.display = "block";
    statusBox.innerHTML = `<div class="banner banner-info"><span>Triggering GitHub Actions workflow...</span></div>`;

    try {
      const dispatch = await triggerFetchWorkflow(inputs, pat);
      showToast("GitHub Actions fetch workflow triggered!", "success");

      if (state.stopRunMonitor) state.stopRunMonitor();
      state.stopRunMonitor = startRunMonitor({
        dispatchedAt: dispatch.dispatchedAt,
        pat,
        onProgress: ({ status, runUrl, elapsedSec }) => {
          const link = runUrl
            ? `<a href="${escapeHtml(runUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-sm">View Logs ↗</a>`
            : `<a href="${escapeHtml(dispatch.actionsUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-sm">Actions Tab ↗</a>`;
          statusBox.innerHTML = `
            <div class="banner banner-info">
              <div style="display:flex; align-items:center; gap:10px;">
                <span class="spinner" style="width:18px; height:18px; border-width:2px;"></span>
                <span><strong>Running fetch (${escapeHtml(status)})</strong> &middot; ${elapsedSec}s elapsed. Firebase will auto-reload when complete.</span>
              </div>
              ${link}
            </div>
          `;
        },
        onComplete: async ({ conclusion, runUrl, elapsedSec }) => {
          submitBtn.disabled = false;
          submitBtn.textContent = "Start Fetch Run";
          if (conclusion === "success") {
            statusBox.innerHTML = `
              <div class="banner banner-success">
                <span><strong>Fetch completed in ${elapsedSec}s!</strong> Reloading latest jobs from Firebase...</span>
                <a href="${escapeHtml(runUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-sm">Logs ↗</a>
              </div>
            `;
            showToast("Fresh job data ready! Reloading board...", "success");
            await loadJobBoard();
          } else {
            statusBox.innerHTML = `
              <div class="banner banner-danger">
                <span><strong>Workflow finished with status: ${escapeHtml(conclusion)}</strong></span>
                <a href="${escapeHtml(runUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-sm">Inspect Logs ↗</a>
              </div>
            `;
          }
        },
        onError: (err) => {
          console.warn("Polling error:", err);
        },
      });
    } catch (err) {
      submitBtn.disabled = false;
      submitBtn.textContent = "Start Fetch Run";
      statusBox.innerHTML = `<div class="banner banner-danger"><span>${escapeHtml(err.message)}</span></div>`;
      showToast(err.message, "error");
    }
  });
}

// ---------------------------------------------------------------------------
// Settings & Company Health Modals
// ---------------------------------------------------------------------------

function openSettingsModal() {
  const gh = detectRepoDefaults();
  document.getElementById("cfg-gh-owner").value = gh.owner;
  document.getElementById("cfg-gh-repo").value = gh.repo;
  document.getElementById("cfg-gh-workflow").value = gh.workflowFile;
  document.getElementById("cfg-gh-branch").value = gh.branch;
  document.getElementById("cfg-gh-pat").value = getSavedGitHubPat();

  const fb = getFirebaseConfig();
  document.getElementById("cfg-firebase-json").value = fb.apiKey ? JSON.stringify(fb, null, 2) : "";
  document.getElementById("modal-settings").classList.add("open");
}

function setupSettingsModalEvents() {
  document.getElementById("form-settings")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    saveGitHubConfig({
      owner: document.getElementById("cfg-gh-owner").value.trim(),
      repo: document.getElementById("cfg-gh-repo").value.trim(),
      workflowFile: document.getElementById("cfg-gh-workflow").value.trim() || "fetch-jobs.yml",
      branch: document.getElementById("cfg-gh-branch").value.trim() || "main",
    });

    const pat = document.getElementById("cfg-gh-pat").value.trim();
    if (pat) saveGitHubPat(pat, true);

    const fbRaw = document.getElementById("cfg-firebase-json").value.trim();
    if (fbRaw) {
      try {
        const parsed = JSON.parse(fbRaw);
        if (!parsed.apiKey || !parsed.projectId) {
          throw new Error("Firebase config JSON must include apiKey and projectId.");
        }
        saveFirebaseOverride(parsed);
      } catch (err) {
        showToast(`Invalid Firebase JSON: ${err.message}`, "error");
        return;
      }
    }

    document.getElementById("modal-settings").classList.remove("open");
    showToast("Settings saved!", "success");
    await loadJobBoard();
  });

  document.getElementById("btn-clear-local-settings")?.addEventListener("click", async () => {
    clearFirebaseOverride();
    clearGitHubSettings();
    document.getElementById("modal-settings").classList.remove("open");
    showToast("Cleared browser overrides.", "info");
    await loadJobBoard();
  });
}

function openCompaniesHealthModal() {
  const summaries = state.meta?.company_summaries || [];
  const body = document.getElementById("companies-health-body");
  if (!summaries.length) {
    body.innerHTML = `<p style="color: var(--text-muted);">No company summary available yet.</p>`;
  } else {
    const rows = summaries
      .map(
        (s) => `
      <tr>
        <td><strong>${escapeHtml(s.name)}</strong></td>
        <td><span class="badge ${getAtsBadgeClass(s.ats)}">${escapeHtml((s.ats || "").toUpperCase())}</span></td>
        <td>${s.success ? `<span class="status-pill status-offer">OK</span>` : `<span class="status-pill status-rejected">FAIL</span>`}</td>
        <td style="text-align:right;">${s.jobs_fetched ?? 0}</td>
        <td style="color: var(--danger); font-size: 12px;">${escapeHtml(s.error || "")}</td>
      </tr>
    `
      )
      .join("");
    body.innerHTML = `
      <div class="table-responsive">
        <table class="jobs-table">
          <thead>
            <tr><th>Company</th><th>ATS</th><th>Status</th><th style="text-align:right;">Fetched</th><th>Error</th></tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }
  document.getElementById("modal-companies-health").classList.add("open");
}

// ---------------------------------------------------------------------------
// Global UI Event Wiring & Init
// ---------------------------------------------------------------------------

function bindGlobalEvents() {
  window.addEventListener("hashchange", syncRouteFromHash);
  els.navPublic.addEventListener("click", () => navigateTo("public"));
  els.navPrivate.addEventListener("click", () => navigateTo("private"));
  document.getElementById("stat-applied-btn")?.addEventListener("click", () => navigateTo("private"));
  document.getElementById("stat-companies-btn")?.addEventListener("click", openCompaniesHealthModal);

  document.getElementById("btn-open-fetch-modal")?.addEventListener("click", openFetchModal);
  document.getElementById("btn-open-settings")?.addEventListener("click", openSettingsModal);
  document.getElementById("btn-reload-board")?.addEventListener("click", loadJobBoard);

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById(btn.dataset.closeModal)?.classList.remove("open");
    });
  });

  // Filters
  [els.filterCompany, els.filterAts, els.filterDomain, els.filterPosted, els.filterRemote].forEach((el) => {
    el.addEventListener("change", () => {
      state.page = 1;
      applyFiltersAndRender();
    });
  });
  els.filterSort.addEventListener("change", () => {
    const [by, dir] = (els.filterSort.value || "date:asc").split(":");
    state.sortBy = by || "date";
    state.sortDir = dir || "asc";
    state.page = 1;
    applyFiltersAndRender();
  });
  els.filterRole.addEventListener("input", () => {
    state.page = 1;
    applyFiltersAndRender();
  });

  // Location Multiselect
  els.locTrigger.addEventListener("click", (e) => {
    e.stopPropagation();
    const isOpen = els.locMenu.style.display === "block";
    els.locMenu.style.display = isOpen ? "none" : "block";
    els.locTrigger.setAttribute("aria-expanded", String(!isOpen));
  });
  document.addEventListener("click", (e) => {
    if (!document.getElementById("location-multiselect")?.contains(e.target)) {
      els.locMenu.style.display = "none";
      els.locTrigger.setAttribute("aria-expanded", "false");
    }
  });
  els.locSearch.addEventListener("input", (e) => {
    const q = e.target.value.trim().toLowerCase();
    els.locOptionsList.querySelectorAll(".multiselect-option").forEach((lbl) => {
      lbl.style.display = !q || lbl.dataset.locName.includes(q) ? "flex" : "none";
    });
  });
  els.locOptionsList.addEventListener("change", () => {
    state.selectedLocations = new Set(
      Array.from(els.locOptionsList.querySelectorAll(".loc-checkbox:checked")).map((cb) => cb.value)
    );
    updateLocationTriggerLabel();
    state.page = 1;
    applyFiltersAndRender();
  });
  document.getElementById("btn-loc-select-all")?.addEventListener("click", () => {
    const set = new Set();
    els.locOptionsList.querySelectorAll(".loc-checkbox").forEach((cb) => {
      cb.checked = true;
      set.add(cb.value);
    });
    state.selectedLocations = set;
    updateLocationTriggerLabel();
    state.page = 1;
    applyFiltersAndRender();
  });
  document.getElementById("btn-loc-clear-all")?.addEventListener("click", () => {
    els.locOptionsList.querySelectorAll(".loc-checkbox").forEach((cb) => (cb.checked = false));
    state.selectedLocations = new Set();
    updateLocationTriggerLabel();
    state.page = 1;
    applyFiltersAndRender();
  });

  // Reset filters
  document.getElementById("btn-reset-filters")?.addEventListener("click", () => {
    els.filterCompany.value = "all";
    els.filterAts.value = "all";
    els.filterDomain.value = "all";
    els.filterPosted.value = "all";
    els.filterRemote.value = "all";
    els.filterSort.value = "date:asc";
    state.sortBy = "date";
    state.sortDir = "asc";
    els.filterRole.value = "";
    state.hideApplied = false;
    els.btnHideApplied.classList.remove("active");
    const set = new Set();
    els.locOptionsList.querySelectorAll(".loc-checkbox").forEach((cb) => {
      cb.checked = true;
      set.add(cb.value);
    });
    state.selectedLocations = set;
    updateLocationTriggerLabel();
    state.page = 1;
    applyFiltersAndRender();
  });

  // View modes & hide applied
  els.btnViewMerged.addEventListener("click", () => {
    state.viewMode = "merged";
    els.btnViewMerged.classList.add("active");
    els.btnViewGrouped.classList.remove("active");
    els.btnCollapseAll.style.display = "none";
    renderBoardResults();
  });
  els.btnViewGrouped.addEventListener("click", () => {
    state.viewMode = "grouped";
    els.btnViewGrouped.classList.add("active");
    els.btnViewMerged.classList.remove("active");
    els.btnCollapseAll.style.display = "inline-flex";
    renderBoardResults();
  });
  els.btnCollapseAll.addEventListener("click", () => {
    const allSlugs = new Set(state.filteredJobs.map((j) => j.company.toLowerCase().replace(/[^a-z0-9]+/g, "_")));
    if (state.collapsedSlugs.size === allSlugs.size) {
      state.collapsedSlugs.clear();
      els.btnCollapseAll.textContent = "Collapse All";
    } else {
      state.collapsedSlugs = allSlugs;
      els.btnCollapseAll.textContent = "Expand All";
    }
    renderGroupedView();
    bindJobActionButtons();
  });
  els.btnHideApplied.addEventListener("click", () => {
    state.hideApplied = !state.hideApplied;
    els.btnHideApplied.classList.toggle("active", state.hideApplied);
    state.page = 1;
    applyFiltersAndRender();
  });

  // Exports
  document.getElementById("btn-export-csv")?.addEventListener("click", () => {
    exportJobsCsv(state.filteredJobs);
    showToast(`Exported ${state.filteredJobs.length} jobs to CSV.`, "success");
  });
  document.getElementById("btn-export-json")?.addEventListener("click", () => {
    downloadFile(JSON.stringify(state.filteredJobs, null, 2), "jobfinder_jobs.json", "application/json");
    showToast(`Exported ${state.filteredJobs.length} jobs to JSON.`, "success");
  });

  setupFetchModalEvents();
  setupSettingsModalEvents();
}

async function init() {
  loadLocalMarks();
  bindGlobalEvents();
  syncRouteFromHash();
  await loadCompaniesConfig();
  await privateVault.tryAutoUnlockFromSession();
  await loadJobBoard();
}

init();
