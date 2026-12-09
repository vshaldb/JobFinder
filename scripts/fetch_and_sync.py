#!/usr/bin/env python3
"""
JobFinder Cloud Fetcher & Firebase Sync Runner
==============================================
Reuses all existing ATS wrappers in `jobfinder/` to fetch job postings with
full filter support and replaces the latest snapshot in Firebase Cloud Firestore.

Designed for:
1. Daily GitHub Actions cron runs (default: 05:00 PM IST, Location=India, all enabled companies).
2. On-demand GitHub Actions workflow_dispatch runs triggered from the web UI.
3. Local manual testing (`--dry-run` skips Firebase upload).
"""

import argparse
import json
import logging
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional

import requests

# Ensure project root is importable when invoked as `python scripts/fetch_and_sync.py`
PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from jobfinder.config import filter_companies, load_companies  # noqa: E402
from jobfinder.fetcher import fetch_jobs_for_company  # noqa: E402
from jobfinder.firebase_sync import (  # noqa: E402
    cleanup_if_expired,
    init_firestore,
    prepare_jobs_payload,
    upload_jobs_to_firestore,
)

logger = logging.getLogger("fetch_and_sync")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Fetch jobs using JobFinder wrappers and sync to Firebase Firestore."
    )
    parser.add_argument("--keyword", default="", help="Search keyword.")
    parser.add_argument(
        "--location",
        default="India",
        help="Location filter (default: 'India'). Pass '' or '__ALL__' / 'ALL' for global.",
    )
    parser.add_argument(
        "--no-location",
        action="store_true",
        default=False,
        help="Disable location filtering and fetch globally.",
    )
    parser.add_argument(
        "--posted-within",
        type=str,
        default="",
        help="Only include jobs posted within N days (empty = unlimited).",
    )
    parser.add_argument(
        "--company",
        default="",
        help="Comma-separated company names (empty = all enabled companies).",
    )
    parser.add_argument(
        "--ats",
        default="all",
        help="ATS provider filter (default: 'all').",
    )
    parser.add_argument(
        "--domain",
        default="",
        help="Domain tag filter (e.g., semiconductor, tech, consumer).",
    )
    parser.add_argument(
        "--job-family",
        default="",
        help="Job family / department filter.",
    )
    parser.add_argument(
        "--time-type",
        default="",
        help="Employment time type filter (e.g., Full_Time, Part_Time).",
    )
    parser.add_argument(
        "--max-jobs",
        type=str,
        default="0",
        help="Max jobs per company (0 = unlimited).",
    )
    parser.add_argument(
        "--workers",
        type=str,
        default="8",
        help="Number of parallel worker threads (default: 8).",
    )
    parser.add_argument(
        "--include-disabled",
        action="store_true",
        default=False,
        help="Include disabled companies from companies.json.",
    )
    parser.add_argument(
        "--trigger",
        default="manual",
        help="Trigger label stored in Firestore metadata ('cron' or 'manual').",
    )
    parser.add_argument(
        "--companies-file",
        default=None,
        help="Optional path to companies.json.",
    )
    parser.add_argument(
        "--firebase-credentials",
        default=None,
        help="Optional path to Firebase service account JSON file.",
    )
    parser.add_argument(
        "--cleanup-only",
        action="store_true",
        default=False,
        help="Only check/delete expired (>24h) job data in Firebase and exit.",
    )
    parser.add_argument(
        "--force-cleanup",
        action="store_true",
        default=False,
        help="Force delete all job data in Firebase and exit.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        default=False,
        help="Fetch jobs without uploading to Firebase.",
    )
    parser.add_argument(
        "--output-json",
        default=None,
        help="Optional path to write the prepared summary/jobs JSON locally.",
    )
    parser.add_argument(
        "--verbose", "-v",
        action="store_true",
        default=False,
        help="Enable debug logging.",
    )
    return parser.parse_args()


def _parse_optional_int(val: str, default: Optional[int] = None) -> Optional[int]:
    s = (val or "").strip()
    if not s:
        return default
    try:
        return int(s)
    except ValueError:
        return default


def main() -> int:
    args = parse_args()
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        datefmt="%H:%M:%S",
    )

    if args.cleanup_only or args.force_cleanup:
        db = init_firestore(service_account_path=args.firebase_credentials)
        cleared = cleanup_if_expired(db, force=args.force_cleanup)
        logger.info(f"Cleanup finished. Cleared={cleared}")
        return 0

    # Resolve filters
    raw_loc = (args.location or "").strip()
    if args.no_location or raw_loc.lower() in ("", "__all__", "all", "global", "none"):
        effective_location = ""
    else:
        effective_location = raw_loc

    keyword = (args.keyword or "").strip()
    posted_within_days = _parse_optional_int(args.posted_within, default=None)
    if posted_within_days is not None and posted_within_days <= 0:
        posted_within_days = None

    max_jobs = _parse_optional_int(args.max_jobs, default=0) or 0
    workers = max(1, min(20, _parse_optional_int(args.workers, default=8) or 8))

    company_list = [c.strip() for c in (args.company or "").split(",") if c.strip()]
    ats = (args.ats or "all").strip() or "all"
    domain = (args.domain or "").strip()
    job_family = (args.job_family or "").strip()
    time_type = (args.time_type or "").strip()

    filters: Dict[str, object] = {
        "keyword": keyword,
        "location": effective_location,
        "companies": company_list,
        "ats": ats,
        "domain": domain,
        "job_family": job_family,
        "time_type": time_type,
        "max_jobs_per_company": max_jobs,
        "posted_within_days": posted_within_days,
    }
    filters_clean = {
        k: v for k, v in filters.items()
        if v not in ("", [], 0, None) and not (k == "ats" and v == "all")
    }

    companies_path = Path(args.companies_file) if args.companies_file else None
    all_companies = load_companies(companies_path)
    company_meta_map = {c["name"].lower(): c for c in all_companies}

    target_companies = filter_companies(
        all_companies,
        names=company_list if company_list else None,
        enabled_only=not args.include_disabled,
        ats=ats if ats.lower() != "all" else None,
        domain=domain if domain else None,
    )

    if not target_companies:
        logger.error("No matching companies found for filters: %s", filters_clean)
        return 1

    num_workers = min(workers, len(target_companies))
    run_started_at = datetime.now(timezone.utc).isoformat()
    logger.info(
        "Starting fetch for %d companies with %d workers (filters=%s)",
        len(target_companies),
        num_workers,
        filters_clean,
    )

    results: List[Optional[dict]] = [None] * len(target_companies)

    def fetch_worker(idx: int, comp: dict):
        try:
            with requests.Session() as session:
                res = fetch_jobs_for_company(
                    company=comp,
                    filters=filters_clean,
                    session=session,
                    max_jobs=max_jobs if max_jobs > 0 else None,
                    posted_within_days=posted_within_days,
                )
            res["ats"] = comp.get("ats", "")
        except Exception as e:
            logger.exception("Unhandled error fetching %s: %s", comp.get("name"), e)
            res = {
                "company": comp.get("name", "Unknown"),
                "ats": comp.get("ats", ""),
                "success": False,
                "error": str(e),
                "total_available": 0,
                "jobs_fetched": 0,
                "jobs": [],
            }
        status = "OK" if res.get("success") else f"FAIL ({res.get('error')})"
        logger.info("[%d/%d] %s: %d jobs — %s", idx + 1, len(target_companies), comp.get("name"), res.get("jobs_fetched", 0), status)
        return idx, res

    with ThreadPoolExecutor(max_workers=num_workers) as executor:
        futures = [
            executor.submit(fetch_worker, idx, comp)
            for idx, comp in enumerate(target_companies)
        ]
        for future in as_completed(futures):
            idx, res = future.result()
            results[idx] = res

    # Second-pass retry only for a small number of transient failures so an
    # IP-wide Workday 429 block cannot stall the GitHub Actions job for 20+ mins.
    retry_indices = [
        idx for idx, res in enumerate(results)
        if res is not None and not res.get("success") and (
            "429" in str(res.get("error") or "")
            or "timeout" in str(res.get("error") or "").lower()
            or "503" in str(res.get("error") or "")
        )
    ]
    if 0 < len(retry_indices) <= 5:
        logger.info(
            "Cooling down 5s before retrying %d transient failure(s)...",
            len(retry_indices),
        )
        time.sleep(5)
        for idx in retry_indices:
            comp = target_companies[idx]
            logger.info("Retry pass for %s (%s)...", comp.get("name"), comp.get("ats"))
            _, retry_res = fetch_worker(idx, comp)
            if retry_res.get("success") or retry_res.get("jobs_fetched", 0) > results[idx].get("jobs_fetched", 0):
                results[idx] = retry_res
    elif len(retry_indices) > 5:
        logger.warning(
            "Skipping second-pass retry: %d companies hit rate limits/timeouts (likely IP-level throttling).",
            len(retry_indices),
        )

    final_results: List[dict] = [r for r in results if r is not None]
    total_fetched = sum(int(r.get("jobs_fetched") or 0) for r in final_results)
    ok_count = sum(1 for r in final_results if r.get("success"))
    logger.info(
        "Fetch complete: %d/%d companies succeeded, %d total jobs fetched.",
        ok_count,
        len(final_results),
        total_fetched,
    )

    if args.output_json:
        prepared = prepare_jobs_payload(final_results, company_meta_map=company_meta_map)
        out_path = Path(args.output_json)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(prepared, f, indent=2, ensure_ascii=False)
        logger.info("Saved local JSON snapshot to %s", out_path)

    if args.dry_run:
        logger.info("Dry-run enabled; skipping Firebase Firestore upload.")
        return 0

    db = init_firestore(service_account_path=args.firebase_credentials)
    meta = upload_jobs_to_firestore(
        db=db,
        results=final_results,
        filters=filters_clean,
        run_started_at=run_started_at,
        trigger=args.trigger,
        company_meta_map=company_meta_map,
    )
    logger.info(
        "Firebase sync complete! run_id=%s total_jobs=%d chunks=%d expires_at=%s",
        meta["run_id"],
        meta["total_jobs"],
        meta["chunk_count"],
        meta["expires_at"],
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
