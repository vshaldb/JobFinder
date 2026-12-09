"""
Firebase Cloud Firestore Sync for JobFinder
===========================================
Pushes fetched job postings into Cloud Firestore using a chunked schema
optimized for low read quotas (~5 reads per user page load) and replaces
previous run data on every fetch with a 24-hour TTL.
"""

import json
import logging
import os
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from jobfinder.report import get_location_tags

logger = logging.getLogger(__name__)

# Firestore document max size is 1 MiB (1,048,576 bytes).
# Keep each chunk comfortably under 600 KB to account for Firestore field/protobuf overhead.
MAX_CHUNK_BYTES = 600_000
MAX_JOBS_PER_CHUNK = 1200
TTL_HOURS = 24

JOB_BOARD_COLLECTION = "job_board"
JOB_META_DOC_ID = "meta"
JOB_CHUNKS_COLLECTION = "job_chunks"


def init_firestore(
    service_account_json: Optional[str] = None,
    service_account_path: Optional[str] = None,
):
    """Initialize firebase_admin and return a Firestore client."""
    import firebase_admin
    from firebase_admin import credentials, firestore

    if not firebase_admin._apps:
        cred = None
        raw_json = service_account_json or os.environ.get("FIREBASE_SERVICE_ACCOUNT_JSON", "").strip()
        cred_path = service_account_path or os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", "").strip()

        if raw_json:
            info = json.loads(raw_json)
            cred = credentials.Certificate(info)
        elif cred_path and Path(cred_path).exists():
            cred = credentials.Certificate(cred_path)

        if cred is not None:
            firebase_admin.initialize_app(cred)
        else:
            firebase_admin.initialize_app()

    return firestore.client()


def _parse_posted_days(job: dict, now_utc: datetime) -> Optional[int]:
    """Ensure posted_days_ago is populated when posted_on is available."""
    days = job.get("posted_days_ago")
    if days is not None:
        try:
            return max(0, int(days))
        except (TypeError, ValueError):
            pass

    posted_on = str(job.get("posted_on") or "").strip()
    if posted_on:
        try:
            dt = datetime.strptime(posted_on[:10], "%Y-%m-%d").replace(tzinfo=timezone.utc)
            return max(0, (now_utc - dt).days)
        except Exception:
            pass
    return None


def prepare_jobs_payload(
    results: List[dict],
    company_meta_map: Optional[Dict[str, dict]] = None,
) -> Dict[str, Any]:
    """
    Flatten, normalize, and summarize fetched results for Firestore storage.
    Strips bulky per-job fields like `_filters_applied`.
    """
    now_utc = datetime.now(timezone.utc)
    company_meta_map = company_meta_map or {}

    all_jobs: List[dict] = []
    company_summaries: List[dict] = []
    location_counts: Dict[str, int] = {}
    ats_counts: Dict[str, int] = {}
    domain_counts: Dict[str, int] = {}

    successful_companies = 0
    failed_companies = 0

    sorted_results = sorted(results, key=lambda r: (r.get("company") or "").lower())

    for r in sorted_results:
        comp_name = r.get("company", "Unknown")
        comp_cfg = company_meta_map.get(comp_name.lower(), {})
        ats = r.get("ats") or comp_cfg.get("ats") or "unknown"
        domain = comp_cfg.get("domain") or "other"
        success = bool(r.get("success", False))
        jobs = r.get("jobs") or []

        if success:
            successful_companies += 1
        else:
            failed_companies += 1

        company_summaries.append({
            "name": comp_name,
            "ats": ats,
            "domain": domain,
            "success": success,
            "total_available": int(r.get("total_available") or 0),
            "jobs_fetched": len(jobs),
            "error": r.get("error"),
        })

        for raw_job in jobs:
            location = str(raw_job.get("location") or "Not specified").strip()
            loc_tags = get_location_tags(location)
            for tag in loc_tags:
                location_counts[tag] = location_counts.get(tag, 0) + 1

            job_ats = str(raw_job.get("source_ats") or ats).lower()
            ats_counts[job_ats] = ats_counts.get(job_ats, 0) + 1
            domain_counts[domain] = domain_counts.get(domain, 0) + 1

            posted_days = _parse_posted_days(raw_job, now_utc)
            job_id = str(raw_job.get("job_id") or "")
            job_id_full = str(raw_job.get("job_id_full") or "")

            compact_job = {
                "company": comp_name,
                "title": str(raw_job.get("title") or "Untitled Position"),
                "job_id": job_id,
                "location": location,
                "loc_tags": loc_tags,
                "employment_type": str(raw_job.get("employment_type") or ""),
                "posted_on": str(raw_job.get("posted_on") or ""),
                "posted_days_ago": posted_days,
                "url": str(raw_job.get("url") or ""),
                "remote_type": str(raw_job.get("remote_type") or ""),
                "source_ats": job_ats,
                "domain": domain,
                "fetched_at": str(raw_job.get("fetched_at") or ""),
            }
            if job_id_full and job_id_full != job_id:
                compact_job["job_id_full"] = job_id_full

            all_jobs.append(compact_job)

    # Sort newest first, then company, then title
    all_jobs.sort(
        key=lambda j: (
            j["posted_days_ago"] if j["posted_days_ago"] is not None else 999999,
            j["company"].lower(),
            j["title"].lower(),
        )
    )

    return {
        "jobs": all_jobs,
        "company_summaries": company_summaries,
        "location_counts": location_counts,
        "ats_counts": ats_counts,
        "domain_counts": domain_counts,
        "total_companies": len(sorted_results),
        "successful_companies": successful_companies,
        "failed_companies": failed_companies,
        "total_jobs": len(all_jobs),
    }


def chunk_jobs(jobs: List[dict], max_bytes: int = MAX_CHUNK_BYTES) -> List[List[dict]]:
    """Split jobs list into size-bounded chunks safe for Firestore 1 MiB document limits."""
    if not jobs:
        return []

    chunks: List[List[dict]] = []
    current_chunk: List[dict] = []
    current_bytes = 2  # "[]"

    for job in jobs:
        encoded = json.dumps(job, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        item_bytes = len(encoded) + 1  # comma overhead

        if current_chunk and (
            current_bytes + item_bytes > max_bytes or len(current_chunk) >= MAX_JOBS_PER_CHUNK
        ):
            chunks.append(current_chunk)
            current_chunk = []
            current_bytes = 2

        current_chunk.append(job)
        current_bytes += item_bytes

    if current_chunk:
        chunks.append(current_chunk)

    return chunks


def delete_collection_docs(db, collection_name: str, batch_size: int = 400) -> int:
    """Delete all documents in a Firestore collection in batches. Returns deleted count."""
    col_ref = db.collection(collection_name)
    deleted_total = 0

    while True:
        docs = list(col_ref.limit(batch_size).stream())
        if not docs:
            break
        batch = db.batch()
        for doc in docs:
            batch.delete(doc.reference)
        batch.commit()
        deleted_total += len(docs)

    return deleted_total


def upload_jobs_to_firestore(
    db,
    results: List[dict],
    filters: dict,
    run_started_at: str,
    trigger: str = "manual",
    company_meta_map: Optional[Dict[str, dict]] = None,
    ttl_hours: int = TTL_HOURS,
) -> dict:
    """
    Replace all job data in Firestore with the latest fetch results.
    Deletes all previous chunk documents first so only the latest fetch is retained.
    """
    prepared = prepare_jobs_payload(results, company_meta_map=company_meta_map)
    chunks = chunk_jobs(prepared["jobs"])

    now_utc = datetime.now(timezone.utc)
    expires_utc = now_utc + timedelta(hours=ttl_hours)
    run_id = f"{now_utc.strftime('%Y%m%dT%H%M%SZ')}_{uuid.uuid4().hex[:8]}"

    # 1. Delete all old job chunks so stale data is completely removed
    deleted_chunks = delete_collection_docs(db, JOB_CHUNKS_COLLECTION)
    logger.info(f"Deleted {deleted_chunks} previous chunk document(s) from '{JOB_CHUNKS_COLLECTION}'.")

    # 2. Write new chunks (commit every 4 chunks to stay well under 10 MiB batch write limit)
    chunks_col = db.collection(JOB_CHUNKS_COLLECTION)
    batch = db.batch()
    batch_count = 0

    for idx, chunk in enumerate(chunks):
        doc_ref = chunks_col.document(f"chunk_{idx}")
        batch.set(doc_ref, {
            "run_id": run_id,
            "chunk_index": idx,
            "count": len(chunk),
            "jobs": chunk,
            "created_at": now_utc.isoformat(),
        })
        batch_count += 1
        if batch_count >= 4:
            batch.commit()
            batch = db.batch()
            batch_count = 0

    if batch_count > 0:
        batch.commit()

    # 3. Overwrite metadata document atomically
    meta_payload = {
        "run_id": run_id,
        "run_started_at": run_started_at,
        "run_completed_at": now_utc.isoformat(),
        "expires_at": expires_utc.isoformat(),
        "ttl_hours": ttl_hours,
        "trigger": trigger,
        "filters": filters,
        "total_companies": prepared["total_companies"],
        "successful_companies": prepared["successful_companies"],
        "failed_companies": prepared["failed_companies"],
        "total_jobs": prepared["total_jobs"],
        "chunk_count": len(chunks),
        "location_counts": prepared["location_counts"],
        "ats_counts": prepared["ats_counts"],
        "domain_counts": prepared["domain_counts"],
        "company_summaries": prepared["company_summaries"],
    }

    db.collection(JOB_BOARD_COLLECTION).document(JOB_META_DOC_ID).set(meta_payload)
    logger.info(
        f"Uploaded {prepared['total_jobs']} jobs across {len(chunks)} chunk(s) to Firestore (run_id={run_id})."
    )
    return meta_payload


def cleanup_if_expired(db, force: bool = False) -> bool:
    """
    Delete job chunks and clear metadata if the stored snapshot is older than 24 hours
    (or always if force=True). Returns True if data was cleared.
    """
    meta_ref = db.collection(JOB_BOARD_COLLECTION).document(JOB_META_DOC_ID)
    snap = meta_ref.get()

    if not snap.exists:
        deleted = delete_collection_docs(db, JOB_CHUNKS_COLLECTION)
        return deleted > 0

    data = snap.to_dict() or {}
    expires_at_str = data.get("expires_at")
    should_delete = force

    if not should_delete and expires_at_str:
        try:
            expires_dt = datetime.fromisoformat(expires_at_str.replace("Z", "+00:00"))
            if datetime.now(timezone.utc) >= expires_dt:
                should_delete = True
        except Exception:
            should_delete = False

    if not should_delete:
        return False

    deleted = delete_collection_docs(db, JOB_CHUNKS_COLLECTION)
    now_iso = datetime.now(timezone.utc).isoformat()
    meta_ref.set({
        "run_id": None,
        "run_started_at": None,
        "run_completed_at": now_iso,
        "expires_at": now_iso,
        "ttl_hours": TTL_HOURS,
        "trigger": "cleanup",
        "filters": {},
        "total_companies": 0,
        "successful_companies": 0,
        "failed_companies": 0,
        "total_jobs": 0,
        "chunk_count": 0,
        "location_counts": {},
        "ats_counts": {},
        "domain_counts": {},
        "company_summaries": [],
        "expired_cleared_at": now_iso,
    })
    logger.info(f"Cleared expired Firestore job data ({deleted} chunk(s) deleted).")
    return True
