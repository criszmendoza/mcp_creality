import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PrinterTarget {
  ip: string;
  moonrakerPort: number;
  wsPort: number;
}

async function moonrakerFetch<T = unknown>(
  target: PrinterTarget,
  endpoint: string,
  init?: RequestInit,
  timeoutMs = 10_000
): Promise<T> {
  const url = `http://${target.ip}:${target.moonrakerPort}${endpoint}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Moonraker HTTP ${res.status} (${endpoint}): ${text.slice(0, 500)}`);
    }
    return JSON.parse(text) as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function getCrealityWsSnapshot(
  target: PrinterTarget,
  timeoutMs = 4_000
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: Record<string, unknown> | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore
      }
      resolve(val);
    };

    const ws = new WebSocket(`ws://${target.ip}:${target.wsPort}`);
    const timer = setTimeout(() => finish(null), timeoutMs);

    ws.onmessage = (ev) => {
      try {
        const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        // First big telemetry packet has keys like nozzleTemp / bedTemp0 / state / curPosition
        if (Object.keys(parsed).length > 5) {
          finish(parsed);
        }
      } catch {
        // ignore non-JSON frame
      }
    };

    ws.onerror = () => finish(null);
  });
}

export async function getPrinterStatus(target: PrinterTarget): Promise<Record<string, unknown>> {
  const [infoRes, objectsRes, wsData] = await Promise.all([
    moonrakerFetch<{ result: Record<string, unknown> }>(target, "/printer/info").catch(
      (e: unknown) => ({ error: String(e) })
    ),
    moonrakerFetch<{ result: { status: Record<string, unknown> } }>(
      target,
      "/printer/objects/query?print_stats&extruder&heater_bed&virtual_sdcard&display_status&gcode_move&fan"
    ).catch((e: unknown) => ({ error: String(e) })),
    getCrealityWsSnapshot(target).catch(() => null),
  ]);

  const moonrakerStatus =
    "result" in objectsRes ? objectsRes.result.status : undefined;

  return {
    target,
    klipperInfo: "result" in infoRes ? infoRes.result : infoRes,
    moonraker: moonrakerStatus ?? objectsRes,
    crealityTelemetry: wsData
      ? {
          state: wsData.state,
          printFileName: wsData.printFileName,
          printProgress: wsData.printProgress,
          printJobTime: wsData.printJobTime,
          printLeftTime: wsData.printLeftTime,
          layer: wsData.layer,
          totalLayer: wsData.TotalLayer,
          nozzleTemp: wsData.nozzleTemp,
          targetNozzleTemp: wsData.targetNozzleTemp,
          bedTemp0: wsData.bedTemp0,
          targetBedTemp0: wsData.targetBedTemp0,
          boxTemp: wsData.boxTemp,
          curPosition: wsData.curPosition,
          curFeedratePct: wsData.curFeedratePct,
          curFlowratePct: wsData.curFlowratePct,
          modelFanPct: wsData.modelFanPct,
          auxiliaryFanPct: wsData.auxiliaryFanPct,
          caseFanPct: wsData.caseFanPct,
          bedSize: {
            x: wsData.bedSize_x,
            y: wsData.bedSize_y,
            z: wsData.bedSize_z,
          },
          aiDetection: wsData.aiDetection,
          cfsConnect: wsData.cfsConnect,
        }
      : null,
  };
}

export async function listPrinterFiles(
  target: PrinterTarget,
  limit = 50
): Promise<Array<{ path: string; size: number; modified: number }>> {
  const res = await moonrakerFetch<{
    result: Array<{ path: string; size: number; modified: number }>;
  }>(target, "/server/files/list?root=gcodes");

  return res.result
    .slice()
    .sort((a, b) => b.modified - a.modified)
    .slice(0, limit);
}

export async function uploadGcodeFile(
  target: PrinterTarget,
  localFilePath: string,
  options?: { remoteFilename?: string; startPrint?: boolean }
): Promise<Record<string, unknown>> {
  const absPath = path.resolve(localFilePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Local file not found: ${absPath}`);
  }

  const fileBytes = fs.readFileSync(absPath);
  const filename = options?.remoteFilename || path.basename(absPath);

  const form = new FormData();
  form.append("file", new Blob([fileBytes]), filename);
  form.append("root", "gcodes");
  if (options?.startPrint) {
    form.append("print", "true");
  }

  const url = `http://${target.ip}:${target.moonrakerPort}/server/files/upload`;
  const res = await fetch(url, {
    method: "POST",
    body: form,
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Upload failed (HTTP ${res.status}): ${text.slice(0, 500)}`);
  }
  return JSON.parse(text) as Record<string, unknown>;
}

export async function controlPrint(
  target: PrinterTarget,
  action: "start" | "pause" | "resume" | "cancel",
  filename?: string
): Promise<Record<string, unknown>> {
  if (action === "start") {
    if (!filename) {
      throw new Error("filename is required when action is 'start'.");
    }
    return moonrakerFetch<Record<string, unknown>>(
      target,
      `/printer/print/start?filename=${encodeURIComponent(filename)}`,
      { method: "POST" }
    );
  }

  return moonrakerFetch<Record<string, unknown>>(
    target,
    `/printer/print/${action}`,
    { method: "POST" }
  );
}

export async function sendGcode(
  target: PrinterTarget,
  script: string
): Promise<Record<string, unknown>> {
  return moonrakerFetch<Record<string, unknown>>(
    target,
    `/printer/gcode/script?script=${encodeURIComponent(script)}`,
    { method: "POST" },
    30_000
  );
}

export async function setTemperatures(
  target: PrinterTarget,
  nozzleTemp?: number,
  bedTemp?: number
): Promise<Record<string, unknown>> {
  const commands: string[] = [];
  if (nozzleTemp !== undefined) {
    if (nozzleTemp < 0 || nozzleTemp > 300) {
      throw new Error("nozzle_temp must be between 0 and 300 °C.");
    }
    commands.push(`M104 S${Math.round(nozzleTemp)}`);
  }
  if (bedTemp !== undefined) {
    if (bedTemp < 0 || bedTemp > 120) {
      throw new Error("bed_temp must be between 0 and 120 °C.");
    }
    commands.push(`M140 S${Math.round(bedTemp)}`);
  }
  if (commands.length === 0) {
    throw new Error("Provide at least nozzle_temp or bed_temp.");
  }

  const script = commands.join("\n");
  const result = await sendGcode(target, script);
  return { commands, result };
}

export async function getPrintHistory(
  target: PrinterTarget,
  limit = 20
): Promise<Record<string, unknown>> {
  return moonrakerFetch<Record<string, unknown>>(
    target,
    `/server/history/list?limit=${limit}&order=desc`
  );
}

export async function emergencyStop(
  target: PrinterTarget
): Promise<Record<string, unknown>> {
  return moonrakerFetch<Record<string, unknown>>(
    target,
    "/printer/emergency_stop",
    { method: "POST" }
  );
}

function findHeadlessBrowser(): string | null {
  const candidates = [
    process.env.CREALITY_MCP_BROWSER,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ].filter((p): p is string => Boolean(p));
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

async function captureWebRtcSnapshot(
  url: string,
  timeoutMs = 15_000
): Promise<{ jpegBuffer: Buffer; width: number; height: number }> {
  const browser = findHeadlessBrowser();
  if (!browser) {
    throw new Error(
      "WebRTC camera stream detected, but no Chromium/Edge browser was found for frame capture."
    );
  }

  const port = 9300 + Math.floor(Math.random() * 600);
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "creality_mcp_cam_"));
  const proc = spawn(
    browser,
    [
      "--headless=new",
      "--autoplay-policy=no-user-gesture-required",
      "--window-size=1280,720",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDir}`,
      "--no-first-run",
      "--disable-extensions",
      url,
    ],
    { stdio: "ignore", windowsHide: true }
  );

  const deadline = Date.now() + timeoutMs;
  try {
    let targetWs: string | null = null;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json`);
        const list = (await res.json()) as Array<{
          type?: string;
          webSocketDebuggerUrl?: string;
        }>;
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) {
          targetWs = page.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // wait until CDP port listens
      }
    }
    if (!targetWs) {
      throw new Error("Timed out waiting for headless browser DevTools endpoint.");
    }

    const ws = new WebSocket(targetWs);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (e) => reject(new Error(`CDP WebSocket error: ${String(e)}`));
    });

    let msgId = 1;
    const cdp = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = msgId++;
        const timer = setTimeout(() => {
          ws.removeEventListener("message", onMsg);
          reject(new Error(`CDP ${method} timed out`));
        }, 6_000);
        const onMsg = (ev: MessageEvent) => {
          const data = JSON.parse(String(ev.data)) as {
            id?: number;
            result?: Record<string, unknown>;
            error?: { message?: string };
          };
          if (data.id === id) {
            clearTimeout(timer);
            ws.removeEventListener("message", onMsg);
            if (data.error) reject(new Error(data.error.message || "CDP error"));
            else resolve(data.result ?? {});
          }
        };
        ws.addEventListener("message", onMsg);
        ws.send(JSON.stringify({ id, method, params }));
      });

    try {
      let videoState: { readyState: number; w: number; h: number } | null = null;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 300));
        const ev = await cdp("Runtime.evaluate", {
          expression:
            "(() => { const v = document.querySelector('video'); if (!v) return null; return { readyState: v.readyState, w: v.videoWidth, h: v.videoHeight }; })()",
          returnByValue: true,
        });
        const val = (ev.result as { value?: { readyState: number; w: number; h: number } } | undefined)
          ?.value;
        if (val && val.w > 0 && val.h > 0) {
          videoState = val;
          break;
        }
      }

      if (!videoState) {
        throw new Error(`No active video frame received from WebRTC camera at ${url}`);
      }

      // Brief settle for clean decoded keyframe
      await new Promise((r) => setTimeout(r, 250));
      const snap = await cdp("Runtime.evaluate", {
        expression:
          "(() => { const v = document.querySelector('video'); const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0); return c.toDataURL('image/jpeg', 0.92).split(',')[1]; })()",
        returnByValue: true,
      });
      const b64 = (snap.result as { value?: string } | undefined)?.value;
      if (!b64) {
        throw new Error("Failed to extract JPEG frame from WebRTC <video> element.");
      }
      return {
        jpegBuffer: Buffer.from(b64, "base64"),
        width: videoState.w,
        height: videoState.h,
      };
    } finally {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  } finally {
    try {
      proc.kill();
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        fs.rmSync(userDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }, 600);
  }
}

export async function getPrinterSnapshot(
  target: PrinterTarget,
  options?: { outputPath?: string; timeoutMs?: number }
): Promise<{
  outputPath: string;
  mimeType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  sourceUrl: string;
  method: "http-image" | "mjpeg-frame" | "webrtc-headless";
  base64: string;
}> {
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const candidateUrls: string[] = [];

  // 1. Discover webcam URLs via Moonraker (rewriting stale DHCP host to target.ip)
  try {
    const cams = await moonrakerFetch<{
      result?: {
        webcams?: Array<{ snapshot_url?: string; stream_url?: string }>;
      };
    }>(target, "/server/webcams/list", undefined, 3_000);
    for (const cam of cams.result?.webcams ?? []) {
      for (const raw of [cam.snapshot_url, cam.stream_url]) {
        if (!raw) continue;
        try {
          const parsed = new URL(raw, `http://${target.ip}`);
          parsed.hostname = target.ip;
          candidateUrls.push(parsed.toString());
        } catch {
          // ignore malformed URL
        }
      }
    }
  } catch {
    // ignore if webcams plugin is unavailable
  }

  // 2. Common Creality / Klipper / Fluidd fallback endpoints
  for (const fallback of [
    `http://${target.ip}:8080/?action=snapshot`,
    `http://${target.ip}:4408/webcam/?action=snapshot`,
    `http://${target.ip}:8000/`,
  ]) {
    if (!candidateUrls.includes(fallback)) candidateUrls.push(fallback);
  }

  let webrtcCandidate: string | null = null;

  for (const url of candidateUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_500);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) continue;
      const ct = (res.headers.get("content-type") || "").toLowerCase();

      if (ct.includes("image/jpeg") || ct.includes("image/png")) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 500) {
          const ext = ct.includes("png") ? ".png" : ".jpg";
          const outPath = options?.outputPath
            ? path.resolve(options.outputPath)
            : path.join(os.tmpdir(), `creality_snapshot_${Date.now()}${ext}`);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, buf);
          return {
            outputPath: outPath,
            mimeType: ct.includes("png") ? "image/png" : "image/jpeg",
            sizeBytes: buf.length,
            sourceUrl: url,
            method: "http-image",
            base64: buf.toString("base64"),
          };
        }
      } else if (ct.includes("multipart/x-mixed-replace") && res.body) {
        // Read until we extract one complete JPEG frame (0xFFD8 .. 0xFFD9)
        const reader = res.body.getReader();
        const chunks: Buffer[] = [];
        let total = 0;
        while (total < 2 * 1024 * 1024) {
          const { value, done } = await reader.read();
          if (done || !value) break;
          chunks.push(Buffer.from(value));
          total += value.length;
          const combined = Buffer.concat(chunks);
          const start = combined.indexOf(Buffer.from([0xff, 0xd8]));
          if (start >= 0) {
            const end = combined.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
            if (end >= 0) {
              controller.abort();
              const jpeg = combined.subarray(start, end + 2);
              const outPath = options?.outputPath
                ? path.resolve(options.outputPath)
                : path.join(os.tmpdir(), `creality_snapshot_${Date.now()}.jpg`);
              fs.mkdirSync(path.dirname(outPath), { recursive: true });
              fs.writeFileSync(outPath, jpeg);
              return {
                outputPath: outPath,
                mimeType: "image/jpeg",
                sizeBytes: jpeg.length,
                sourceUrl: url,
                method: "mjpeg-frame",
                base64: jpeg.toString("base64"),
              };
            }
          }
        }
      } else if (ct.includes("text/html")) {
        const html = await res.text();
        if (!webrtcCandidate && /RTCPeerConnection|webrtc/i.test(html)) {
          webrtcCandidate = url;
        }
      }
    } catch {
      // try next URL
    } finally {
      clearTimeout(timer);
    }
  }

  if (webrtcCandidate) {
    const { jpegBuffer, width, height } = await captureWebRtcSnapshot(
      webrtcCandidate,
      timeoutMs
    );
    const outPath = options?.outputPath
      ? path.resolve(options.outputPath)
      : path.join(os.tmpdir(), `creality_snapshot_${Date.now()}.jpg`);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, jpegBuffer);
    return {
      outputPath: outPath,
      mimeType: "image/jpeg",
      sizeBytes: jpegBuffer.length,
      width,
      height,
      sourceUrl: webrtcCandidate,
      method: "webrtc-headless",
      base64: jpegBuffer.toString("base64"),
    };
  }

  throw new Error(
    `Could not capture camera snapshot from printer ${target.ip}. Tried: ${candidateUrls.join(", ")}`
  );
}

export async function batchUploadGcodes(
  target: PrinterTarget,
  options: {
    paths: string[];
    remoteSubdir?: string;
    startFirst?: boolean;
  }
): Promise<{
  target: PrinterTarget;
  uploadedCount: number;
  failedCount: number;
  totalBytes: number;
  results: Array<{
    localPath: string;
    remoteFilename: string;
    sizeBytes: number;
    success: boolean;
    error?: string;
  }>;
}> {
  // Expand any directories into sorted .gcode files
  const resolvedFiles: string[] = [];
  for (const p of options.paths) {
    const abs = path.resolve(p);
    if (!fs.existsSync(abs)) {
      throw new Error(`Path not found: ${abs}`);
    }
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      const entries = fs
        .readdirSync(abs)
        .filter((f) => f.toLowerCase().endsWith(".gcode"))
        .sort();
      for (const f of entries) {
        resolvedFiles.push(path.join(abs, f));
      }
    } else {
      resolvedFiles.push(abs);
    }
  }

  if (resolvedFiles.length === 0) {
    throw new Error("No .gcode files found in the provided paths.");
  }

  const subdir = options.remoteSubdir
    ? options.remoteSubdir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    : "";

  const results: Array<{
    localPath: string;
    remoteFilename: string;
    sizeBytes: number;
    success: boolean;
    error?: string;
  }> = [];

  let uploadedCount = 0;
  let failedCount = 0;
  let totalBytes = 0;

  for (let i = 0; i < resolvedFiles.length; i++) {
    const localPath = resolvedFiles[i];
    const base = path.basename(localPath);
    const remoteFilename = subdir ? `${subdir}/${base}` : base;
    const sizeBytes = fs.statSync(localPath).size;
    try {
      await uploadGcodeFile(target, localPath, {
        remoteFilename,
        startPrint: Boolean(options.startFirst && i === 0),
      });
      uploadedCount++;
      totalBytes += sizeBytes;
      results.push({ localPath, remoteFilename, sizeBytes, success: true });
    } catch (err) {
      failedCount++;
      results.push({
        localPath,
        remoteFilename,
        sizeBytes,
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    target,
    uploadedCount,
    failedCount,
    totalBytes,
    results,
  };
}
