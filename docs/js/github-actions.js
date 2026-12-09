/**
 * GitHub Actions `workflow_dispatch` & Run Polling Service
 * =======================================================
 * Enables triggering the existing Python wrappers on GitHub Actions
 * directly from the browser and polling run completion to auto-refresh Firebase.
 */

const GH_CFG_KEY = "jf_github_cfg";
const GH_PAT_KEY = "jf_github_pat";

export function detectRepoDefaults() {
  const base = (window.JOBFINDER_CONFIG && window.JOBFINDER_CONFIG.github) || {};
  let owner = base.owner || "";
  let repo = base.repo || "";

  // Auto-detect from <owner>.github.io/<repo>/
  const host = window.location.hostname || "";
  if (host.endsWith(".github.io")) {
    const hostOwner = host.replace(/\.github\.io$/, "");
    const segs = window.location.pathname.split("/").filter(Boolean);
    if (!owner) owner = hostOwner;
    if (!repo && segs.length > 0) repo = segs[0];
  }

  let saved = {};
  try {
    const raw = localStorage.getItem(GH_CFG_KEY);
    if (raw) saved = JSON.parse(raw);
  } catch {
    saved = {};
  }

  return {
    owner: saved.owner || owner || "vshaldb",
    repo: saved.repo || repo || "JobFinder",
    workflowFile: saved.workflowFile || base.workflowFile || "fetch-jobs.yml",
    branch: saved.branch || base.branch || "main",
  };
}

export function saveGitHubConfig(cfg) {
  localStorage.setItem(GH_CFG_KEY, JSON.stringify(cfg));
}

export function getSavedGitHubPat() {
  return localStorage.getItem(GH_PAT_KEY) || "";
}

export function saveGitHubPat(pat, persist = true) {
  if (persist && pat) {
    localStorage.setItem(GH_PAT_KEY, pat);
  } else if (!persist) {
    localStorage.removeItem(GH_PAT_KEY);
  }
}

export function clearGitHubSettings() {
  localStorage.removeItem(GH_CFG_KEY);
  localStorage.removeItem(GH_PAT_KEY);
}

export async function triggerFetchWorkflow(inputs, pat) {
  const cfg = detectRepoDefaults();
  if (!cfg.owner || !cfg.repo) {
    throw new Error("GitHub owner/repo is not configured in Settings.");
  }
  if (!pat) {
    throw new Error("A GitHub Personal Access Token (Actions: write) is required.");
  }

  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/workflows/${encodeURIComponent(cfg.workflowFile)}/dispatches`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${pat}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ref: cfg.branch || "main",
      inputs,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    let msg = `GitHub API error (${res.status})`;
    try {
      const parsed = JSON.parse(text);
      if (parsed.message) msg += `: ${parsed.message}`;
    } catch {
      if (text) msg += `: ${text}`;
    }
    throw new Error(msg);
  }

  return {
    dispatchedAt: Date.now(),
    actionsUrl: `https://github.com/${cfg.owner}/${cfg.repo}/actions/workflows/${cfg.workflowFile}`,
    cfg,
  };
}

export async function fetchWorkflowRuns(pat, limit = 5) {
  const cfg = detectRepoDefaults();
  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/workflows/${encodeURIComponent(cfg.workflowFile)}/runs?per_page=${limit}`;
  const headers = { Accept: "application/vnd.github+json" };
  if (pat) headers.Authorization = `Bearer ${pat}`;

  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`Failed to check workflow runs (${res.status})`);
  }
  const data = await res.json();
  return data.workflow_runs || [];
}

/**
 * Poll GitHub Actions until the newly triggered run finishes.
 * Calls `onProgress({ phase, status, conclusion, runUrl, elapsedSec })`.
 */
export function startRunMonitor({ dispatchedAt, pat, onProgress, onComplete, onError }) {
  let stopped = false;
  let trackedRunId = null;

  const tick = async () => {
    if (stopped) return;
    const elapsedSec = Math.floor((Date.now() - dispatchedAt) / 1000);

    try {
      const runs = await fetchWorkflowRuns(pat, 6);
      if (!trackedRunId) {
        // Find the newest workflow_dispatch run created near/after dispatchedAt
        const candidate = runs.find((r) => {
          const created = new Date(r.created_at).getTime();
          return r.event === "workflow_dispatch" && created >= dispatchedAt - 30_000;
        });
        if (candidate) trackedRunId = candidate.id;
      }

      const run = trackedRunId ? runs.find((r) => r.id === trackedRunId) : null;
      if (!run) {
        onProgress({
          phase: "dispatching",
          status: "queued",
          conclusion: null,
          runUrl: null,
          elapsedSec,
        });
      } else {
        onProgress({
          phase: run.status,
          status: run.status,
          conclusion: run.conclusion,
          runUrl: run.html_url,
          elapsedSec,
        });

        if (run.status === "completed") {
          stopped = true;
          onComplete({
            conclusion: run.conclusion,
            runUrl: run.html_url,
            elapsedSec,
          });
          return;
        }
      }
    } catch (err) {
      onError(err);
    }

    if (!stopped && elapsedSec < 1500) {
      setTimeout(tick, 6000);
    }
  };

  setTimeout(tick, 3500);
  return () => {
    stopped = true;
  };
}
