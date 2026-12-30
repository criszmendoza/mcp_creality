import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";

/**
 * Global semaphore limiting concurrent CrealityPrint.exe child processes across
 * ALL concurrent MCP calls, preventing CPU/RAM exhaustion and server crashes.
 */
class ConcurrencySemaphore {
  private active = 0;
  private queue: Array<() => void> = [];
  private readonly maxConcurrent: number;

  constructor(maxConcurrent: number) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
  }

  get stats() {
    return {
      active: this.active,
      queued: this.queue.length,
      maxConcurrent: this.maxConcurrent,
    };
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new Error("Operation aborted before acquiring slicer slot.");
    }
    if (this.active < this.maxConcurrent) {
      this.active++;
      return;
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.queue.indexOf(grant);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(new Error("Operation aborted while waiting for slicer slot."));
      };
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        this.active++;
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(grant);
    });
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next();
  }
}

const maxGlobalSlicers = Number(process.env.CREALITY_MCP_MAX_CONCURRENCY) || 4;
export const slicerSemaphore = new ConcurrencySemaphore(maxGlobalSlicers);

/**
 * Heavy-mesh semaphore (default 1) ensures at most one large STL orientation
 * optimization holds high-poly mesh buffers in Node's heap at a time, preventing OOM.
 */
const maxHeavyMeshJobs = Number(process.env.CREALITY_MCP_MAX_HEAVY_JOBS) || 1;
export const heavyMeshSemaphore = new ConcurrencySemaphore(maxHeavyMeshJobs);

// Track all active child processes so we can clean them up on cancel or server exit
const activeChildren = new Set<ChildProcess>();

export function trackChildProcess(child: ChildProcess): void {
  activeChildren.add(child);
  const cleanup = () => activeChildren.delete(child);
  child.once("exit", cleanup);
  child.once("close", cleanup);
  child.once("error", cleanup);
}

export function killAllTrackedChildren(): number {
  let killed = 0;
  for (const child of activeChildren) {
    try {
      child.kill("SIGTERM");
      killed++;
    } catch {
      // ignore already exited
    }
  }
  activeChildren.clear();
  return killed;
}

export type JobStatus = "running" | "completed" | "failed" | "cancelled";

export interface AsyncJobRecord {
  id: string;
  job_id: string;
  tool: string;
  label: string;
  status: JobStatus;
  stage: string;
  progressPct: number;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  elapsedMs: number;
  result?: unknown;
  error?: string;
}

interface InternalJob extends AsyncJobRecord {
  startedAtMs: number;
  controller: AbortController;
}

export interface JobContext {
  signal: AbortSignal;
  updateProgress: (stage: string, progressPct?: number) => void;
}

const jobs = new Map<string, InternalJob>();
const MAX_STORED_JOBS = 50;
const JOBS_STATE_PATH = path.join(os.tmpdir(), "creality_mcp_jobs_state.json");

function persistJobsState(): void {
  try {
    const records = [...jobs.values()]
      .sort((a, b) => b.startedAtMs - a.startedAtMs)
      .slice(0, MAX_STORED_JOBS)
      .map(toPublicRecord);
    fs.writeFileSync(JOBS_STATE_PATH, JSON.stringify(records, null, 2), "utf8");
  } catch {
    // non-fatal
  }
}

function loadPersistedJobsState(): void {
  try {
    if (!fs.existsSync(JOBS_STATE_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(JOBS_STATE_PATH, "utf8")) as AsyncJobRecord[];
    if (!Array.isArray(raw)) return;
    for (const rec of raw) {
      if (!rec?.id) continue;
      const wasRunning = rec.status === "running";
      const internal: InternalJob = {
        ...rec,
        job_id: rec.id,
        status: wasRunning ? "failed" : rec.status,
        stage: wasRunning ? "Interrupted by server restart" : rec.stage,
        error: wasRunning ? "Server restarted while this job was running." : rec.error,
        finishedAt: wasRunning ? new Date().toISOString() : rec.finishedAt,
        startedAtMs: new Date(rec.createdAt).getTime() || Date.now(),
        controller: new AbortController(),
      };
      jobs.set(rec.id, internal);
    }
  } catch {
    // ignore corrupt state file
  }
}

loadPersistedJobsState();

function pruneOldJobs(): void {
  if (jobs.size <= MAX_STORED_JOBS) return;
  const finished = [...jobs.values()]
    .filter((j) => j.status !== "running")
    .sort((a, b) => a.startedAtMs - b.startedAtMs);
  while (jobs.size > MAX_STORED_JOBS && finished.length > 0) {
    const oldest = finished.shift()!;
    jobs.delete(oldest.id);
  }
}

function toPublicRecord(j: InternalJob): AsyncJobRecord {
  const now = j.finishedAt ? new Date(j.finishedAt).getTime() : Date.now();
  return {
    id: j.id,
    job_id: j.id,
    tool: j.tool,
    label: j.label,
    status: j.status,
    stage: j.stage,
    progressPct: j.progressPct,
    createdAt: j.createdAt,
    updatedAt: j.updatedAt,
    finishedAt: j.finishedAt,
    elapsedMs: Math.max(0, now - j.startedAtMs),
    result: j.result,
    error: j.error,
  };
}

export function startAsyncJob<T>(
  tool: string,
  label: string,
  runner: (ctx: JobContext) => Promise<T>
): AsyncJobRecord {
  pruneOldJobs();
  const id = `job_${crypto.randomBytes(6).toString("hex")}`;
  const nowIso = new Date().toISOString();
  const controller = new AbortController();

  const internal: InternalJob = {
    id,
    job_id: id,
    tool,
    label,
    status: "running",
    stage: "Queued",
    progressPct: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
    elapsedMs: 0,
    startedAtMs: Date.now(),
    controller,
  };
  jobs.set(id, internal);
  persistJobsState();

  const ctx: JobContext = {
    signal: controller.signal,
    updateProgress: (stage: string, progressPct?: number) => {
      if (internal.status !== "running") return;
      internal.stage = stage;
      if (progressPct !== undefined) {
        internal.progressPct = Math.max(0, Math.min(100, Math.round(progressPct)));
      }
      internal.updatedAt = new Date().toISOString();
      persistJobsState();
    },
  };

  // Run asynchronously without blocking the MCP response
  Promise.resolve()
    .then(() => runner(ctx))
    .then((result) => {
      if (internal.status === "cancelled") return;
      internal.status = "completed";
      internal.stage = "Completed";
      internal.progressPct = 100;
      internal.result = result;
      internal.finishedAt = new Date().toISOString();
      internal.updatedAt = internal.finishedAt;
      persistJobsState();
    })
    .catch((err: unknown) => {
      if (internal.status === "cancelled" || controller.signal.aborted) {
        internal.status = "cancelled";
        internal.stage = "Cancelled";
      } else {
        internal.status = "failed";
        internal.stage = "Failed";
        internal.error = err instanceof Error ? err.message : String(err);
      }
      internal.finishedAt = new Date().toISOString();
      internal.updatedAt = internal.finishedAt;
      persistJobsState();
    });

  return toPublicRecord(internal);
}

export function getJobStatus(jobId: string): AsyncJobRecord {
  const j = jobs.get(jobId);
  if (!j) {
    throw new Error(`Job not found: ${jobId}`);
  }
  return toPublicRecord(j);
}

export function listJobs(limit = 20): {
  slicerSlots: { active: number; queued: number; maxConcurrent: number };
  heavyMeshSlots: { active: number; queued: number; maxConcurrent: number };
  jobs: AsyncJobRecord[];
} {
  const all = [...jobs.values()]
    .sort((a, b) => b.startedAtMs - a.startedAtMs)
    .slice(0, limit)
    .map(toPublicRecord);
  return {
    slicerSlots: slicerSemaphore.stats,
    heavyMeshSlots: heavyMeshSemaphore.stats,
    jobs: all,
  };
}

export function cancelJob(jobId: string): AsyncJobRecord {
  const j = jobs.get(jobId);
  if (!j) {
    throw new Error(`Job not found: ${jobId}`);
  }
  if (j.status === "running") {
    j.status = "cancelled";
    j.stage = "Cancelled by user";
    j.finishedAt = new Date().toISOString();
    j.updatedAt = j.finishedAt;
    j.controller.abort();
    persistJobsState();
  }
  return toPublicRecord(j);
}
