/**
 * Shared UI, formatting, and export utilities for JobFinder Web App.
 */

export function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function normalizeAppliedKey(company, jobId) {
  return `${String(company || "").trim().toLowerCase()}:::${String(jobId || "").trim().toLowerCase()}`;
}

export function formatTimestamp(isoStr) {
  if (!isoStr) return "Unknown";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr;
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatCountdown(expiresIso) {
  if (!expiresIso) return { expired: false, label: "" };
  const exp = new Date(expiresIso).getTime();
  if (Number.isNaN(exp)) return { expired: false, label: "" };
  const diffMs = exp - Date.now();
  if (diffMs <= 0) {
    return { expired: true, label: "Expired (>24h old)" };
  }
  const hrs = Math.floor(diffMs / 3600000);
  const mins = Math.floor((diffMs % 3600000) / 60000);
  return { expired: false, label: `Refreshes / expires in ${hrs}h ${mins}m` };
}

export function getAtsBadgeClass(ats) {
  const s = String(ats || "").toLowerCase();
  const known = [
    "workday", "eightfold", "greenhouse", "icims", "rippling",
    "ashby", "lever", "google", "meta", "apple", "amazon", "oracle"
  ];
  for (const key of known) {
    if (s.includes(key)) return `badge-ats-${key}`;
  }
  return "badge-ats-default";
}

export function showToast(message, type = "info") {
  const container = document.getElementById("toast-container");
  if (!container) return;
  const el = document.createElement("div");
  el.className = `toast toast-${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(8px)";
    el.style.transition = "all 0.2s ease";
    setTimeout(() => el.remove(), 220);
  }, 3600);
}

export function downloadFile(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function exportJobsCsv(jobs, filename = "jobfinder_jobs.csv") {
  const headers = ["Company", "Title", "Job ID", "Location", "ATS", "Domain", "Posted Date", "Days Ago", "Remote Type", "URL"];
  const escapeCsv = (val) => {
    const s = String(val ?? "").replace(/"/g, '""');
    return `"${s}"`;
  };
  const lines = [headers.map(escapeCsv).join(",")];
  for (const j of jobs) {
    lines.push([
      j.company,
      j.title,
      j.job_id,
      j.location,
      j.source_ats,
      j.domain,
      j.posted_on,
      j.posted_days_ago ?? "",
      j.remote_type,
      j.url,
    ].map(escapeCsv).join(","));
  }
  downloadFile(lines.join("\n"), filename, "text/csv;charset=utf-8;");
}
