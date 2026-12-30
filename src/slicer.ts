import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  type CrealityEnvironment,
  resolveBaselineProcessProfile,
  resolveProfilePath,
  saveUserProfile,
  suggestProfiles,
} from "./config.js";
import {
  type BoundingBox,
  autoSplitForBed,
  computeBounds,
  dropToZ0AndCenter,
  evaluateOrientation,
  findBestZRotation,
  inspectStl,
  readStl,
  rotateTriangles,
  suggestSlicerSettings,
  writeBinaryStl,
} from "./geometry.js";
import { create3mfProject } from "./project3mf.js";
import { heavyMeshSemaphore, slicerSemaphore, trackChildProcess } from "./jobs.js";

export async function spawnAsync(
  cmd: string,
  args: string[],
  timeoutMs = 120_000,
  signal?: AbortSignal
): Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean; aborted?: boolean }> {
  await slicerSemaphore.acquire(signal);
  try {
    return await new Promise((resolve) => {
      if (signal?.aborted) {
        resolve({ status: -1, stdout: "", stderr: "Aborted", timedOut: false, aborted: true });
        return;
      }

      const child = spawn(cmd, args, { windowsHide: true });
      trackChildProcess(child);
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let aborted = false;
      let settled = false;

      const onAbort = () => {
        aborted = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish(-1);
      };

      const finish = (status: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve({ status, stdout, stderr, timedOut, aborted });
      };

      signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (stdout.length > 32768) stdout = stdout.slice(-16384);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        if (stderr.length > 32768) stderr = stderr.slice(-16384);
      });
      child.on("error", (err) => {
        stderr += `\n${String(err)}`;
        finish(-1);
      });
      child.on("close", (code) => {
        finish(code);
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish(-1);
      }, timeoutMs);
    });
  } finally {
    slicerSemaphore.release();
  }
}

export interface GcodeSummary {
  filePath: string;
  sizeBytes: number;
  estimatedTime?: string;
  filamentUsedMm?: string;
  filamentUsedGrams?: string;
  totalLayers?: number;
  layerHeight?: string;
  nozzleTemp?: string;
  bedTemp?: string;
}

export interface SliceOptions {
  inputFile: string;
  outputDir?: string;
  machineProfile?: string;
  processProfile?: string;
  useSystemDefaultProcess?: boolean;
  filamentProfile?: string;
  processOverrides?: Record<string, string | number | boolean>;
  plate?: number;
  timeoutMs?: number;
}

export interface SliceResult {
  success: boolean;
  exitCode: number | null;
  outputDir: string;
  generatedFiles: string[];
  gcodeSummary?: GcodeSummary;
  gcodeSummaries?: GcodeSummary[];
  profilesUsed: {
    machine: string;
    process: string;
    filament: string;
  };
  stdout: string;
  stderr: string;
}

export function parseGcodeSummary(gcodePath: string): GcodeSummary {
  const stat = fs.statSync(gcodePath);
  const summary: GcodeSummary = {
    filePath: gcodePath,
    sizeBytes: stat.size,
  };

  const fd = fs.openSync(gcodePath, "r");
  try {
    const headSize = Math.min(stat.size, 16384);
    const headBuf = Buffer.alloc(headSize);
    fs.readSync(fd, headBuf, 0, headSize, 0);

    const tailSize = Math.min(stat.size, 32768);
    const tailBuf = Buffer.alloc(tailSize);
    fs.readSync(fd, tailBuf, 0, tailSize, Math.max(0, stat.size - tailSize));

    const text = headBuf.toString("utf8") + "\n" + tailBuf.toString("utf8");

    const matchFirst = (patterns: RegExp[]): string | undefined => {
      for (const re of patterns) {
        const m = text.match(re);
        if (m?.[1]) return m[1].trim();
      }
      return undefined;
    };

    summary.estimatedTime = matchFirst([
      /;\s*estimated printing time \(normal mode\)\s*=\s*(.+)/i,
      /;\s*total estimated time:\s*(.+)/i,
      /;\s*TIME:(\d+)/i,
    ]);
    summary.filamentUsedMm = matchFirst([
      /;\s*filament used \[mm\]\s*=\s*(.+)/i,
      /;\s*total filament length \[mm\]\s*:\s*(.+)/i,
    ]);
    summary.filamentUsedGrams = matchFirst([
      /;\s*filament used \[g\]\s*=\s*(.+)/i,
      /;\s*total filament weight \[g\]\s*:\s*(.+)/i,
    ]);
    const layersStr = matchFirst([
      /;\s*total layer number:\s*(\d+)/i,
      /;\s*LAYER_COUNT:(\d+)/i,
    ]);
    if (layersStr) summary.totalLayers = Number.parseInt(layersStr, 10);

    summary.layerHeight = matchFirst([/;\s*layer_height\s*=\s*(.+)/i]);
    summary.nozzleTemp = matchFirst([/;\s*nozzle_temperature\s*=\s*(.+)/i]);
    summary.bedTemp = matchFirst([
      /;\s*hot_plate_temp\s*=\s*(.+)/i,
      /;\s*textured_plate_temp\s*=\s*(.+)/i,
    ]);
  } finally {
    fs.closeSync(fd);
  }

  return summary;
}

export async function sliceModel(
  env: CrealityEnvironment,
  options: SliceOptions
): Promise<SliceResult> {
  if (!env.exePath) {
    throw new Error(
      "CrealityPrint.exe was not found. Set CREALITY_PRINT_EXE or install Creality Print."
    );
  }

  const inputPath = path.resolve(options.inputFile);
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Input model file not found: ${inputPath}`);
  }

  const is3mfProject = inputPath.toLowerCase().endsWith(".3mf");
  const hasExplicitOverrides =
    Boolean(options.processOverrides && Object.keys(options.processOverrides).length > 0);

  const outDir = options.outputDir
    ? path.resolve(options.outputDir)
    : path.join(path.dirname(inputPath), `${path.parse(inputPath).name}_sliced`);
  fs.mkdirSync(outDir, { recursive: true });

  // CrealityPrint --cli rejects --load-settings/--load-filaments on embedded .3mf project files
  if (is3mfProject && !hasExplicitOverrides) {
    const args = [
      "--cli",
      "--slice",
      String(options.plate ?? 0),
      "--need-gcode-file",
      "--outputdir",
      outDir,
      inputPath,
    ];
    const res = await spawnAsync(env.exePath, args, options.timeoutMs ?? 240_000);
    const generatedFiles = fs.existsSync(outDir)
      ? fs.readdirSync(outDir).map((f) => path.join(outDir, f)).sort()
      : [];
    const gcodeFiles = generatedFiles.filter((f) => f.toLowerCase().endsWith(".gcode"));
    const gcodeSummaries = gcodeFiles.map((f) => parseGcodeSummary(f));
    return {
      success: res.status === 0 && gcodeFiles.length > 0,
      exitCode: res.status,
      outputDir: outDir,
      generatedFiles,
      gcodeSummary: gcodeSummaries[0],
      gcodeSummaries,
      profilesUsed: {
        machine: "(embedded in .3mf)",
        process: "(embedded in .3mf)",
        filament: "(embedded in .3mf)",
      },
      stdout: (res.stdout || "").slice(-4000),
      stderr: (res.stderr || "").slice(-4000),
    };
  }

  const machineName = options.machineProfile || env.activePresets.machine;
  const processName =
    options.processProfile ||
    (options.useSystemDefaultProcess
      ? resolveBaselineProcessProfile(env, machineName)
      : undefined) ||
    env.activePresets.process;
  const filamentName = options.filamentProfile || env.activePresets.filaments?.[0];

  if (!machineName || !processName || !filamentName) {
    throw new Error(
      "Could not determine machine, process, or filament profile. Pass them explicitly or configure active presets in Creality Print."
    );
  }

  const machinePath = resolveProfilePath(env, "machine", machineName);
  const processPath = resolveProfilePath(env, "process", processName);
  const filamentPath = resolveProfilePath(env, "filament", filamentName);

  if (!machinePath) {
    const sug = suggestProfiles(env, "machine", machineName);
    throw new Error(
      `Machine profile not found: ${machineName}` +
        (sug.length ? `. Similar: ${sug.join(", ")}` : "")
    );
  }
  if (!processPath) {
    const sug = suggestProfiles(env, "process", processName);
    throw new Error(
      `Process profile not found: ${processName}` +
        (sug.length ? `. Similar: ${sug.join(", ")}` : "")
    );
  }
  if (!filamentPath) {
    const sug = suggestProfiles(env, "filament", filamentName);
    throw new Error(
      `Filament profile not found: ${filamentName}` +
        (sug.length ? `. Similar: ${sug.join(", ")}` : "")
    );
  }

  let effectiveProcessPath = processPath;
  let tempOverrideDir: string | null = null;

  if (options.processOverrides && Object.keys(options.processOverrides).length > 0) {
    tempOverrideDir = fs.mkdtempSync(path.join(os.tmpdir(), "creality_mcp_override_"));
    const baseProcess = JSON.parse(fs.readFileSync(processPath, "utf8")) as Record<
      string,
      unknown
    >;
    const merged: Record<string, unknown> = { ...baseProcess };
    for (const [k, v] of Object.entries(options.processOverrides)) {
      merged[k] = typeof v === "boolean" ? (v ? "1" : "0") : String(v);
    }
    effectiveProcessPath = path.join(tempOverrideDir, "override_process.json");
    fs.writeFileSync(effectiveProcessPath, JSON.stringify(merged, null, 2), "utf8");
  }

  try {
    const args = [
      "--cli",
      "--load-settings",
      `${machinePath};${effectiveProcessPath}`,
      "--load-filaments",
      filamentPath,
      "--slice",
      String(options.plate ?? 0),
      "--need-gcode-file",
      "--outputdir",
      outDir,
      inputPath,
    ];

    let res = await spawnAsync(env.exePath, args, options.timeoutMs ?? 180_000);

    // If a standalone STL fails with -50 (uint32 4294967246 on Windows), wrap it in a centered
    // temporary .3mf on the exact machine bed center so CrealityPrint CLI places it cleanly inside the volume.
    const outOfVol =
      res.status !== 0 &&
      inputPath.toLowerCase().endsWith(".stl") &&
      (res.status === -50 ||
        res.status === 4294967246 ||
        /error code -50|inside the print volume/i.test(`${res.stdout}\n${res.stderr}`));
    if (outOfVol) {
      const tmp3mfDir = fs.mkdtempSync(path.join(os.tmpdir(), "creality_mcp_center_"));
      try {
        // Parse bed size from machine profile printable_area if available
        let bedX = 260, bedY = 260, bedZ = 260;
        try {
          const mJson = JSON.parse(fs.readFileSync(machinePath, "utf8")) as Record<string, unknown>;
          const pa = Array.isArray(mJson.printable_area)
            ? mJson.printable_area.join(",")
            : typeof mJson.printable_area === "string"
              ? mJson.printable_area
              : "";
          const coords = [...pa.matchAll(/(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)/g)];
          if (coords.length > 0) {
            bedX = Math.max(...coords.map((c) => parseFloat(c[1])));
            bedY = Math.max(...coords.map((c) => parseFloat(c[2])));
          }
          if (mJson.printable_height) bedZ = Number(mJson.printable_height) || bedZ;
        } catch {
          // keep defaults
        }
        const tmp3mfPath = path.join(tmp3mfDir, "centered.3mf");
        create3mfProject(env, {
          outputPath: tmp3mfPath,
          models: [{ stlPath: inputPath }],
          bedSize: { x: bedX, y: bedY, z: bedZ },
          machineProfile: machinePath,
          processProfile: effectiveProcessPath,
          filamentProfile: filamentPath,
        });
        res = await spawnAsync(
          env.exePath,
          [
            "--cli",
            "--slice",
            String(options.plate ?? 0),
            "--need-gcode-file",
            "--outputdir",
            outDir,
            tmp3mfPath,
          ],
          options.timeoutMs ?? 180_000
        );
      } finally {
        fs.rmSync(tmp3mfDir, { recursive: true, force: true });
      }
    }

    const generatedFiles = fs.existsSync(outDir)
      ? fs.readdirSync(outDir).map((f) => path.join(outDir, f)).sort()
      : [];

    const gcodeFiles = generatedFiles.filter((f) => f.toLowerCase().endsWith(".gcode"));
    const gcodeSummaries = gcodeFiles.map((f) => parseGcodeSummary(f));

    return {
      success: res.status === 0 && generatedFiles.length > 0,
      exitCode: res.status,
      outputDir: outDir,
      generatedFiles,
      gcodeSummary: gcodeSummaries[0],
      gcodeSummaries: gcodeSummaries.length > 0 ? gcodeSummaries : undefined,
      profilesUsed: {
        machine: machinePath,
        process: processPath,
        filament: filamentPath,
      },
      stdout: (res.stdout || "").slice(-4000),
      stderr: (res.stderr || "").slice(-4000),
    };
  } finally {
    if (tempOverrideDir) {
      fs.rmSync(tempOverrideDir, { recursive: true, force: true });
    }
  }
}

export function openInCrealityPrint(env: CrealityEnvironment, filePath: string): void {
  if (!env.exePath) {
    throw new Error("CrealityPrint.exe was not found.");
  }
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`File not found: ${absPath}`);
  }
  const child = spawn(env.exePath, [absPath], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

export function renderStlThumbnail(
  env: CrealityEnvironment,
  stlPath: string,
  outputPngPath?: string,
  size = 512
): { outputPath: string; sizeBytes: number } {
  if (!env.stlThumbPath) {
    throw new Error("stl-thumb.exe was not found in the Creality Print directory.");
  }
  const absInput = path.resolve(stlPath);
  if (!fs.existsSync(absInput)) {
    throw new Error(`STL file not found: ${absInput}`);
  }

  const outPath = outputPngPath
    ? path.resolve(outputPngPath)
    : path.join(
        path.dirname(absInput),
        `${path.parse(absInput).name}_thumb.png`
      );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const res = spawnSync(
    env.stlThumbPath,
    ["-s", String(size), absInput, outPath],
    {
      timeout: 30_000,
      encoding: "utf8",
      windowsHide: true,
    }
  );

  if (res.status !== 0 || !fs.existsSync(outPath)) {
    throw new Error(
      `stl-thumb failed (exit ${res.status}): ${res.stderr || res.stdout}`
    );
  }

  return {
    outputPath: outPath,
    sizeBytes: fs.statSync(outPath).size,
  };
}

// ============================================================================
// Block 2: Multi-Model / Multi-Filament Slicing & 3MF Inspection
// ============================================================================

export function sliceMultiModels(
  env: CrealityEnvironment,
  options: {
    inputFiles: string[];
    outputDir?: string;
    machineProfile?: string;
    processProfile?: string;
    filamentProfiles?: string[];
    filamentIds?: number[];
    allowMulticolorOnePlate?: boolean;
    processOverrides?: Record<string, string | number | boolean>;
    plate?: number;
    timeoutMs?: number;
  }
): SliceResult {
  if (!env.exePath) {
    throw new Error("CrealityPrint.exe was not found.");
  }
  const absInputs = options.inputFiles.map((f) => {
    const p = path.resolve(f);
    if (!fs.existsSync(p)) throw new Error(`Input file not found: ${p}`);
    return p;
  });

  const machineName = options.machineProfile || env.activePresets.machine;
  const processName = options.processProfile || env.activePresets.process;
  const filamentNames =
    options.filamentProfiles && options.filamentProfiles.length > 0
      ? options.filamentProfiles
      : env.activePresets.filaments?.length
        ? [env.activePresets.filaments[0]]
        : [];

  if (!machineName || !processName || filamentNames.length === 0) {
    throw new Error("Missing machine, process, or filament profile.");
  }

  const machinePath = resolveProfilePath(env, "machine", machineName);
  const processPath = resolveProfilePath(env, "process", processName);
  const filamentPaths = filamentNames.map((fn) => {
    const fp = resolveProfilePath(env, "filament", fn);
    if (!fp) throw new Error(`Filament profile not found: ${fn}`);
    return fp;
  });

  if (!machinePath) throw new Error(`Machine profile not found: ${machineName}`);
  if (!processPath) throw new Error(`Process profile not found: ${processName}`);

  const outDir = options.outputDir
    ? path.resolve(options.outputDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), "creality_mcp_multi_"));
  fs.mkdirSync(outDir, { recursive: true });

  let effectiveProcessPath = processPath;
  let tempOverrideDir: string | null = null;
  if (options.processOverrides && Object.keys(options.processOverrides).length > 0) {
    tempOverrideDir = fs.mkdtempSync(path.join(os.tmpdir(), "creality_mcp_override_"));
    const baseProcess = JSON.parse(fs.readFileSync(processPath, "utf8")) as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...baseProcess };
    for (const [k, v] of Object.entries(options.processOverrides)) {
      merged[k] = typeof v === "boolean" ? (v ? "1" : "0") : String(v);
    }
    effectiveProcessPath = path.join(tempOverrideDir, "override_process.json");
    fs.writeFileSync(effectiveProcessPath, JSON.stringify(merged, null, 2), "utf8");
  }

  try {
    const args = [
      "--cli",
      "--load-settings",
      `${machinePath};${effectiveProcessPath}`,
      "--load-filaments",
      filamentPaths.join(";"),
    ];
    if (options.filamentIds && options.filamentIds.length > 0) {
      args.push("--load-filament-ids", options.filamentIds.join(","));
    }
    if (options.allowMulticolorOnePlate) {
      args.push("--allow-multicolor-oneplate");
    }
    args.push(
      "--slice",
      String(options.plate ?? 0),
      "--need-gcode-file",
      "--outputdir",
      outDir,
      ...absInputs
    );

    const res = spawnSync(env.exePath, args, {
      timeout: options.timeoutMs ?? 180_000,
      encoding: "utf8",
      windowsHide: true,
    });

    const generatedFiles = fs.existsSync(outDir)
      ? fs.readdirSync(outDir).map((f) => path.join(outDir, f))
      : [];
    const firstGcode = generatedFiles.find((f) => f.toLowerCase().endsWith(".gcode"));
    const gcodeSummary = firstGcode ? parseGcodeSummary(firstGcode) : undefined;

    return {
      success: res.status === 0 && generatedFiles.length > 0,
      exitCode: res.status,
      outputDir: outDir,
      generatedFiles,
      gcodeSummary,
      profilesUsed: {
        machine: machinePath,
        process: processPath,
        filament: filamentPaths.join(";"),
      },
      stdout: (res.stdout || "").slice(-4000),
      stderr: (res.stderr || "").slice(-4000),
    };
  } finally {
    if (tempOverrideDir) {
      fs.rmSync(tempOverrideDir, { recursive: true, force: true });
    }
  }
}

export function inspect3mf(filePath: string): Record<string, unknown> {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`3MF file not found: ${absPath}`);
  }
  const psScript = `
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead('${absPath.replace(/'/g, "''")}')
try {
  $entries = @()
  $meta = @{}
  foreach ($e in $zip.Entries) {
    $entries += @{ name = $e.FullName; size = $e.Length }
    if ($e.FullName -in @('Metadata/project_settings.config', 'Metadata/slice_info.config', 'Metadata/model_settings.config')) {
      $sr = New-Object System.IO.StreamReader($e.Open())
      $txt = $sr.ReadToEnd()
      $sr.Close()
      if ($txt.Length -gt 8000) { $txt = $txt.Substring(0, 8000) + '...(truncated)' }
      $meta[$e.FullName] = $txt
    }
  }
  @{ file = '${absPath.replace(/'/g, "''")}'; entryCount = $entries.Count; entries = $entries; metadata = $meta } | ConvertTo-Json -Depth 5
} finally {
  $zip.Dispose()
}
`;
  const res = spawnSync("powershell", ["-NoProfile", "-Command", psScript], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`Failed to inspect 3MF: ${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout) as Record<string, unknown>;
}

// ============================================================================
// Block 4: Deep G-code Inspection & Pause Insertion
// ============================================================================

export function parseDurationToSeconds(duration?: string): number {
  if (!duration) return 0;
  const trimmed = duration.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.round(parseFloat(trimmed));
  }
  let total = 0;
  const d = trimmed.match(/(\d+)\s*d/i);
  const h = trimmed.match(/(\d+)\s*h/i);
  const m = trimmed.match(/(\d+)\s*m(?!s)/i);
  const s = trimmed.match(/(\d+)\s*s/i);
  if (d) total += parseInt(d[1], 10) * 86400;
  if (h) total += parseInt(h[1], 10) * 3600;
  if (m) total += parseInt(m[1], 10) * 60;
  if (s) total += parseInt(s[1], 10);
  return total;
}

export function formatDurationSeconds(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const days = Math.floor(s / 86400);
  const hrs = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hrs > 0 || days > 0) parts.push(`${hrs}h`);
  if (mins > 0 || hrs > 0 || days > 0) parts.push(`${mins}m`);
  parts.push(`${secs}s`);
  return parts.join(" ");
}

export interface ExtrusionBreakdown {
  byTypeGrams: Record<string, number>;
  modelGrams: number;
  supportGrams: number;
  adhesionGrams: number;
  supportWastePct: number;
  adhesionWastePct: number;
  totalComputedGrams: number;
}

export function analyzeGcodeBreakdown(gcodePath: string): {
  summary: GcodeSummary;
  breakdown: ExtrusionBreakdown;
  layerChangeCount: number;
  pausesFound: Array<{ line: number; command: string }>;
  toolChanges: Array<{ line: number; command: string }>;
} {
  const absPath = path.resolve(gcodePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`G-code file not found: ${absPath}`);
  }
  const summary = parseGcodeSummary(absPath);

  let density = 1.24; // g/cm3 default PLA
  let diameter = 1.75; // mm
  let relativeExtrusion = true;
  let currentE = 0;
  let retractedMm = 0;
  let currentType = "Other";
  const mmByType: Record<string, number> = {};

  let layerChangeCount = 0;
  const pausesFound: Array<{ line: number; command: string }> = [];
  const toolChanges: Array<{ line: number; command: string }> = [];

  // Stream file in 4 MB chunks to handle 150MB+ G-codes efficiently without OOM
  const fd = fs.openSync(absPath, "r");
  const chunkBuf = Buffer.allocUnsafe(4 * 1024 * 1024);
  let leftover = "";
  let lineNum = 0;

  try {
    while (true) {
      const bytesRead = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead <= 0) break;
      const chunkText = leftover + chunkBuf.subarray(0, bytesRead).toString("utf8");
      const lines = chunkText.split(/\r?\n/);
      leftover = lines.pop() ?? "";

      for (let i = 0; i < lines.length; i++) {
        lineNum++;
        const line = lines[i];
        if (line.length === 0) continue;

        const c0 = line.charCodeAt(0);
        if (c0 === 59 /* ';' */) {
          if (line.startsWith(";TYPE:")) {
            currentType = line.slice(6).trim() || "Other";
          } else if (line === ";LAYER_CHANGE" || line.startsWith("; layer num/total_layer_count:")) {
            layerChangeCount++;
          } else if (lineNum < 100) {
            if (line.startsWith("; filament_density:")) {
              const v = parseFloat(line.slice(19));
              if (Number.isFinite(v) && v > 0) density = v;
            } else if (line.startsWith("; filament_diameter:")) {
              const v = parseFloat(line.slice(20));
              if (Number.isFinite(v) && v > 0) diameter = v;
            }
          }
          continue;
        }

        // Fast extrusion parsing for G1/G0/G2/G3
        if (c0 === 71 /* 'G' */) {
          const c1 = line.charCodeAt(1);
          if (c1 === 49 /* '1' */ || c1 === 50 /* '2' */ || c1 === 51 /* '3' */ || c1 === 48 /* '0' */) {
            const eIdx = line.indexOf(" E");
            if (eIdx !== -1) {
              const eVal = parseFloat(line.slice(eIdx + 2));
              if (Number.isFinite(eVal)) {
                let delta = 0;
                if (relativeExtrusion) {
                  delta = eVal;
                } else {
                  delta = eVal - currentE;
                  currentE = eVal;
                }
                if (delta < 0 && delta > -20) {
                  retractedMm += -delta;
                } else if (delta > 0 && delta < 500) {
                  if (retractedMm > 0) {
                    const cancel = Math.min(retractedMm, delta);
                    retractedMm -= cancel;
                    delta -= cancel;
                  }
                  if (delta > 0) {
                    mmByType[currentType] = (mmByType[currentType] ?? 0) + delta;
                  }
                }
              }
            }
          } else if (line.startsWith("G92")) {
            const eIdx = line.indexOf(" E");
            if (eIdx !== -1) {
              const eVal = parseFloat(line.slice(eIdx + 2));
              if (Number.isFinite(eVal)) currentE = eVal;
            }
          }
        } else if (c0 === 77 /* 'M' */) {
          if (line.startsWith("M83")) {
            relativeExtrusion = true;
          } else if (line.startsWith("M82")) {
            relativeExtrusion = false;
          } else if (/^(M600|M0)\b/.test(line)) {
            pausesFound.push({ line: lineNum, command: line.trim() });
          }
        } else if (c0 === 80 /* 'P' */ && /^PAUSE\b/i.test(line)) {
          pausesFound.push({ line: lineNum, command: line.trim() });
        } else if (c0 === 84 /* 'T' */ && /^T\d+\b/.test(line) && toolChanges.length < 50) {
          toolChanges.push({ line: lineNum, command: line.trim() });
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  // Convert mm to grams: volume(cm3) = (pi * (d/2)^2 * mm) / 1000, mass(g) = volume * density
  const gramsPerMm = (Math.PI * (diameter / 2) ** 2 * density) / 1000;
  const byTypeGrams: Record<string, number> = {};
  let totalComputedGrams = 0;
  let supportGrams = 0;
  let adhesionGrams = 0;

  for (const [k, mm] of Object.entries(mmByType)) {
    const g = Math.round(mm * gramsPerMm * 100) / 100;
    if (g <= 0) continue;
    byTypeGrams[k] = g;
    totalComputedGrams += g;
    const kl = k.toLowerCase();
    if (kl.includes("support")) {
      supportGrams += g;
    } else if (kl.includes("brim") || kl.includes("skirt") || kl.includes("raft")) {
      adhesionGrams += g;
    }
  }

  // Scale slightly to match slicer reported total grams if available (accounts for retractions/prime)
  const reportedGrams = summary.filamentUsedGrams ? parseFloat(summary.filamentUsedGrams) : NaN;
  if (Number.isFinite(reportedGrams) && reportedGrams > 0 && totalComputedGrams > 0) {
    const ratio = reportedGrams / totalComputedGrams;
    if (ratio > 0.8 && ratio < 1.25) {
      for (const k of Object.keys(byTypeGrams)) {
        byTypeGrams[k] = Math.round(byTypeGrams[k] * ratio * 100) / 100;
      }
      supportGrams = Math.round(supportGrams * ratio * 100) / 100;
      adhesionGrams = Math.round(adhesionGrams * ratio * 100) / 100;
      totalComputedGrams = Math.round(reportedGrams * 100) / 100;
    }
  }

  const modelGrams = Math.max(
    0,
    Math.round((totalComputedGrams - supportGrams - adhesionGrams) * 100) / 100
  );
  const supportWastePct =
    totalComputedGrams > 0 ? Math.round((supportGrams / totalComputedGrams) * 1000) / 10 : 0;
  const adhesionWastePct =
    totalComputedGrams > 0 ? Math.round((adhesionGrams / totalComputedGrams) * 1000) / 10 : 0;

  return {
    summary,
    breakdown: {
      byTypeGrams,
      modelGrams,
      supportGrams: Math.round(supportGrams * 100) / 100,
      adhesionGrams: Math.round(adhesionGrams * 100) / 100,
      supportWastePct,
      adhesionWastePct,
      totalComputedGrams: Math.round(totalComputedGrams * 100) / 100,
    },
    layerChangeCount,
    pausesFound,
    toolChanges,
  };
}

export function inspectGcode(
  gcodePath: string,
  options?: { pricePerKg?: number; currency?: string; electricityPricePerKwh?: number; printerWatts?: number }
): {
  summary: GcodeSummary;
  breakdown: ExtrusionBreakdown;
  estimatedCost?: {
    filamentCost: number;
    supportWasteCost: number;
    electricityCost: number;
    totalCost: number;
    currency: string;
    pricePerKg: number;
  };
  layerChangeCount: number;
  pausesFound: Array<{ line: number; command: string }>;
  toolChanges: Array<{ line: number; command: string }>;
} {
  const analyzed = analyzeGcodeBreakdown(gcodePath);
  const { summary, breakdown } = analyzed;

  let estimatedCost:
    | {
        filamentCost: number;
        supportWasteCost: number;
        electricityCost: number;
        totalCost: number;
        currency: string;
        pricePerKg: number;
      }
    | undefined;

  const grams = summary.filamentUsedGrams
    ? parseFloat(summary.filamentUsedGrams)
    : breakdown.totalComputedGrams;
  if (Number.isFinite(grams) && options?.pricePerKg) {
    const filamentCost = (grams / 1000) * options.pricePerKg;
    const supportWasteCost = (breakdown.supportGrams / 1000) * options.pricePerKg;
    const hours = parseDurationToSeconds(summary.estimatedTime) / 3600;
    const watts = options.printerWatts ?? 150;
    const kwhPrice = options.electricityPricePerKwh ?? 0;
    const electricityCost = hours * (watts / 1000) * kwhPrice;
    estimatedCost = {
      filamentCost: Math.round(filamentCost * 100) / 100,
      supportWasteCost: Math.round(supportWasteCost * 100) / 100,
      electricityCost: Math.round(electricityCost * 100) / 100,
      totalCost: Math.round((filamentCost + electricityCost) * 100) / 100,
      currency: options.currency || "USD",
      pricePerKg: options.pricePerKg,
    };
  }

  return {
    summary,
    breakdown,
    estimatedCost,
    layerChangeCount: analyzed.layerChangeCount,
    pausesFound: analyzed.pausesFound,
    toolChanges: analyzed.toolChanges,
  };
}

export function estimatePrintCost(
  gcodePathsOrDir: string[],
  options?: {
    filamentPricePerKg?: number;
    electricityPricePerKwh?: number;
    printerWatts?: number;
    currency?: string;
  }
): {
  currency: string;
  assumptions: {
    filamentPricePerKg: number;
    electricityPricePerKwh: number;
    printerWatts: number;
  };
  files: Array<{
    file: string;
    totalGrams: number;
    modelGrams: number;
    supportGrams: number;
    adhesionGrams: number;
    supportWastePct: number;
    estimatedTime: string;
    timeSeconds: number;
    filamentCost: number;
    supportWasteCost: number;
    electricityCost: number;
    totalCost: number;
  }>;
  totals: {
    fileCount: number;
    totalGrams: number;
    modelGrams: number;
    supportGrams: number;
    adhesionGrams: number;
    overallSupportWastePct: number;
    totalTimeSeconds: number;
    totalTimeFormatted: string;
    filamentCost: number;
    supportWasteCost: number;
    electricityCost: number;
    totalCost: number;
  };
} {
  const pricePerKg = options?.filamentPricePerKg ?? 20;
  const kwhPrice = options?.electricityPricePerKwh ?? 0.15;
  const printerWatts = options?.printerWatts ?? 150;
  const currency = options?.currency || "USD";

  // Expand any directory entries into .gcode files
  const resolvedFiles: string[] = [];
  for (const item of gcodePathsOrDir) {
    const abs = path.resolve(item);
    if (!fs.existsSync(abs)) {
      throw new Error(`Path not found: ${abs}`);
    }
    if (fs.statSync(abs).isDirectory()) {
      for (const f of fs.readdirSync(abs)) {
        if (f.toLowerCase().endsWith(".gcode")) {
          resolvedFiles.push(path.join(abs, f));
        }
      }
    } else {
      resolvedFiles.push(abs);
    }
  }
  if (resolvedFiles.length === 0) {
    throw new Error("No .gcode files found in the provided paths.");
  }

  let sumGrams = 0,
    sumModel = 0,
    sumSupport = 0,
    sumAdhesion = 0,
    sumSec = 0,
    sumFilCost = 0,
    sumSupCost = 0,
    sumElecCost = 0;

  const files = resolvedFiles.map((fp) => {
    const { summary, breakdown } = analyzeGcodeBreakdown(fp);
    const totalGrams = summary.filamentUsedGrams
      ? parseFloat(summary.filamentUsedGrams)
      : breakdown.totalComputedGrams;
    const sec = parseDurationToSeconds(summary.estimatedTime);
    const filCost = (totalGrams / 1000) * pricePerKg;
    const supCost = (breakdown.supportGrams / 1000) * pricePerKg;
    const elecCost = (sec / 3600) * (printerWatts / 1000) * kwhPrice;

    sumGrams += totalGrams;
    sumModel += breakdown.modelGrams;
    sumSupport += breakdown.supportGrams;
    sumAdhesion += breakdown.adhesionGrams;
    sumSec += sec;
    sumFilCost += filCost;
    sumSupCost += supCost;
    sumElecCost += elecCost;

    return {
      file: fp,
      totalGrams: Math.round(totalGrams * 100) / 100,
      modelGrams: breakdown.modelGrams,
      supportGrams: breakdown.supportGrams,
      adhesionGrams: breakdown.adhesionGrams,
      supportWastePct: breakdown.supportWastePct,
      estimatedTime: summary.estimatedTime ?? formatDurationSeconds(sec),
      timeSeconds: sec,
      filamentCost: Math.round(filCost * 100) / 100,
      supportWasteCost: Math.round(supCost * 100) / 100,
      electricityCost: Math.round(elecCost * 100) / 100,
      totalCost: Math.round((filCost + elecCost) * 100) / 100,
    };
  });

  return {
    currency,
    assumptions: {
      filamentPricePerKg: pricePerKg,
      electricityPricePerKwh: kwhPrice,
      printerWatts,
    },
    files,
    totals: {
      fileCount: files.length,
      totalGrams: Math.round(sumGrams * 100) / 100,
      modelGrams: Math.round(sumModel * 100) / 100,
      supportGrams: Math.round(sumSupport * 100) / 100,
      adhesionGrams: Math.round(sumAdhesion * 100) / 100,
      overallSupportWastePct:
        sumGrams > 0 ? Math.round((sumSupport / sumGrams) * 1000) / 10 : 0,
      totalTimeSeconds: sumSec,
      totalTimeFormatted: formatDurationSeconds(sumSec),
      filamentCost: Math.round(sumFilCost * 100) / 100,
      supportWasteCost: Math.round(sumSupCost * 100) / 100,
      electricityCost: Math.round(sumElecCost * 100) / 100,
      totalCost: Math.round((sumFilCost + sumElecCost) * 100) / 100,
    },
  };
}

export function insertPauseAtLayer(
  gcodePath: string,
  layerNumber: number,
  options?: { command?: string; message?: string; outputPath?: string }
): { outputPath: string; insertedAtLayer: number; insertedAtLine: number; command: string } {
  const absPath = path.resolve(gcodePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`G-code file not found: ${absPath}`);
  }
  const content = fs.readFileSync(absPath, "utf8");
  const lines = content.split(/\r?\n/);

  let currentLayer = 0;
  let targetIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === ";LAYER_CHANGE") {
      currentLayer++;
      if (currentLayer === layerNumber) {
        targetIndex = i;
        break;
      }
    }
  }

  if (targetIndex === -1) {
    throw new Error(
      `Layer ${layerNumber} not found in G-code (detected ${currentLayer} ;LAYER_CHANGE markers).`
    );
  }

  const pauseCmd = options?.command || "PAUSE";
  const injectLines = [
    `; --- MCP Inserted Pause at Layer ${layerNumber} ---`,
    ...(options?.message ? [`M117 ${options.message}`] : []),
    pauseCmd,
  ];
  lines.splice(targetIndex + 1, 0, ...injectLines);

  const parsed = path.parse(absPath);
  const outPath = options?.outputPath
    ? path.resolve(options.outputPath)
    : path.join(parsed.dir, `${parsed.name}_pause_L${layerNumber}.gcode`);
  fs.writeFileSync(outPath, lines.join("\n"), "utf8");

  return {
    outputPath: outPath,
    insertedAtLayer: layerNumber,
    insertedAtLine: targetIndex + 2,
    command: pauseCmd,
  };
}

// ============================================================================
// Block 5: Parallel Batch Slicing & Empirical Cost Orientation Optimizer
// ============================================================================

async function runPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function batchSliceModels(
  env: CrealityEnvironment,
  options: {
    inputPaths: string[];
    outputDir?: string;
    machineProfile?: string;
    processProfile?: string;
    filamentProfile?: string;
    processOverrides?: Record<string, string | number | boolean>;
    concurrency?: number;
    filamentPricePerKg?: number;
    electricityPricePerKwh?: number;
    printerWatts?: number;
    currency?: string;
    timeoutMs?: number;
  }
): Promise<{
  outputDir: string;
  concurrency: number;
  elapsedMs: number;
  items: Array<{
    inputFile: string;
    success: boolean;
    gcodePath?: string;
    totalGrams?: number;
    supportGrams?: number;
    supportWastePct?: number;
    estimatedTime?: string;
    timeSeconds?: number;
    totalLayers?: number;
    totalCost?: number;
    error?: string;
  }>;
  totals: {
    succeeded: number;
    failed: number;
    totalGrams: number;
    supportGrams: number;
    overallSupportWastePct: number;
    totalTimeSeconds: number;
    totalTimeFormatted: string;
    totalCost?: number;
    currency?: string;
  };
}> {
  const t0 = Date.now();
  const modelExts = new Set([".stl", ".obj", ".3mf", ".step", ".stp"]);
  const resolvedModels: string[] = [];
  for (const item of options.inputPaths) {
    const abs = path.resolve(item);
    if (!fs.existsSync(abs)) {
      throw new Error(`Input path not found: ${abs}`);
    }
    if (fs.statSync(abs).isDirectory()) {
      for (const f of fs.readdirSync(abs).sort()) {
        if (modelExts.has(path.extname(f).toLowerCase())) {
          resolvedModels.push(path.join(abs, f));
        }
      }
    } else {
      resolvedModels.push(abs);
    }
  }
  if (resolvedModels.length === 0) {
    throw new Error("No supported 3D model files found (.stl, .obj, .3mf, .step).");
  }

  const outRoot = options.outputDir
    ? path.resolve(options.outputDir)
    : path.join(path.dirname(resolvedModels[0]), "batch_gcodes");
  fs.mkdirSync(outRoot, { recursive: true });

  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 4));
  const pricePerKg = options.filamentPricePerKg;
  const kwhPrice = options.electricityPricePerKwh ?? 0.15;
  const watts = options.printerWatts ?? 150;

  const items = await runPool(resolvedModels, concurrency, async (modelPath) => {
    const baseName = path.parse(modelPath).name;
    const itemOutDir = path.join(outRoot, baseName);
    try {
      const res = await sliceModel(env, {
        inputFile: modelPath,
        outputDir: itemOutDir,
        machineProfile: options.machineProfile,
        processProfile: options.processProfile,
        filamentProfile: options.filamentProfile,
        processOverrides: options.processOverrides,
        timeoutMs: options.timeoutMs ?? 240_000,
      });
      const gcodePath = res.generatedFiles.find((f) => f.toLowerCase().endsWith(".gcode"));
      if (!res.success || !gcodePath) {
        return {
          inputFile: modelPath,
          success: false,
          error: (res.stderr || res.stdout || "Slicing failed").slice(-400),
        };
      }
      const analyzed = analyzeGcodeBreakdown(gcodePath);
      const grams = analyzed.summary.filamentUsedGrams
        ? parseFloat(analyzed.summary.filamentUsedGrams)
        : analyzed.breakdown.totalComputedGrams;
      const sec = parseDurationToSeconds(analyzed.summary.estimatedTime);
      let totalCost: number | undefined;
      if (pricePerKg !== undefined) {
        const filCost = (grams / 1000) * pricePerKg;
        const elecCost = (sec / 3600) * (watts / 1000) * kwhPrice;
        totalCost = Math.round((filCost + elecCost) * 100) / 100;
      }
      return {
        inputFile: modelPath,
        success: true,
        gcodePath,
        totalGrams: Math.round(grams * 100) / 100,
        supportGrams: analyzed.breakdown.supportGrams,
        supportWastePct: analyzed.breakdown.supportWastePct,
        estimatedTime: analyzed.summary.estimatedTime ?? formatDurationSeconds(sec),
        timeSeconds: sec,
        totalLayers: analyzed.summary.totalLayers,
        totalCost,
      };
    } catch (err) {
      return {
        inputFile: modelPath,
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  let succeeded = 0,
    failed = 0,
    sumGrams = 0,
    sumSupport = 0,
    sumSec = 0,
    sumCost = 0;

  for (const it of items) {
    if (it.success) {
      succeeded++;
      sumGrams += it.totalGrams ?? 0;
      sumSupport += it.supportGrams ?? 0;
      sumSec += it.timeSeconds ?? 0;
      sumCost += it.totalCost ?? 0;
    } else {
      failed++;
    }
  }

  return {
    outputDir: outRoot,
    concurrency,
    elapsedMs: Date.now() - t0,
    items,
    totals: {
      succeeded,
      failed,
      totalGrams: Math.round(sumGrams * 100) / 100,
      supportGrams: Math.round(sumSupport * 100) / 100,
      overallSupportWastePct:
        sumGrams > 0 ? Math.round((sumSupport / sumGrams) * 1000) / 10 : 0,
      totalTimeSeconds: sumSec,
      totalTimeFormatted: formatDurationSeconds(sumSec),
      ...(pricePerKg !== undefined
        ? {
            totalCost: Math.round(sumCost * 100) / 100,
            currency: options.currency || "USD",
          }
        : {}),
    },
  };
}

export async function optimizeOrientationByCost(
  env: CrealityEnvironment,
  options: {
    inputFile: string;
    goal?: "cost" | "filament" | "time" | "balanced";
    bedSize?: { x: number; y: number; z: number };
    brimMarginMm?: number;
    machineProfile?: string;
    processProfile?: string;
    filamentProfile?: string;
    processOverrides?: Record<string, string | number | boolean>;
    maxCandidates?: number;
    concurrency?: number;
    outputStlPath?: string;
    outputGcodePath?: string;
    filamentPricePerKg?: number;
    electricityPricePerKwh?: number;
    printerWatts?: number;
    currency?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    onProgress?: (stage: string, pct: number) => void;
  }
): Promise<{
  inputFile: string;
  goal: string;
  elapsedMs: number;
  baseline: {
    rotationDeg: { rx: number; ry: number; rz: number };
    totalGrams: number;
    supportGrams: number;
    timeSeconds: number;
    estimatedTime: string;
    totalCost: number;
  } | null;
  winner: {
    rotationDeg: { rx: number; ry: number; rz: number };
    boundsMm: BoundingBox;
    totalGrams: number;
    modelGrams: number;
    supportGrams: number;
    supportWastePct: number;
    timeSeconds: number;
    estimatedTime: string;
    totalLayers?: number;
    totalCost: number;
    currency: string;
    outputStlPath?: string;
    outputGcodePath?: string;
  };
  savingsVsBaseline: {
    grams: number;
    gramsPct: number;
    timeSeconds: number;
    timeFormatted: string;
    timePct: number;
    cost: number;
    currency: string;
  } | null;
  candidatesEvaluated: Array<{
    rotationDeg: { rx: number; ry: number; rz: number };
    boundsMm: { x: number; y: number; z: number };
    success: boolean;
    totalGrams?: number;
    supportGrams?: number;
    supportWastePct?: number;
    estimatedTime?: string;
    timeSeconds?: number;
    totalCost?: number;
    error?: string;
  }>;
}> {
  const t0 = Date.now();
  const absInput = path.resolve(options.inputFile);
  if (!fs.existsSync(absInput)) {
    throw new Error(`Input STL not found: ${absInput}`);
  }

  options.onProgress?.(`Waiting for heavy-mesh slot (${path.basename(absInput)})...`, 2);
  await heavyMeshSemaphore.acquire(options.signal);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "creality_mcp_opt_"));
  try {
    const goal = options.goal ?? "cost";
    const bedSize = options.bedSize ?? { x: 260, y: 260, z: 255 };
    const brimMarginMm = options.brimMarginMm ?? 5;
    const maxCandidates = Math.max(2, Math.min(12, options.maxCandidates ?? 4));
    const concurrency = Math.max(1, Math.min(6, options.concurrency ?? 4));
    const pricePerKg = options.filamentPricePerKg ?? 20;
    const kwhPrice = options.electricityPricePerKwh ?? 0.15;
    const watts = options.printerWatts ?? 150;
    const currency = options.currency || "USD";

    options.onProgress?.(`Screening 18 orientations geometrically for ${path.basename(absInput)}...`, 8);
    const { triangles } = readStl(absInput);

    // Phase 1: Fast geometric screening WITHOUT retaining 18 mesh copies in heap (prevents OOM!)
    const candidateAngles: Array<{ rx: number; ry: number; tag: string }> = [
      { rx: 0, ry: 0, tag: "baseline" },
      { rx: 180, ry: 0, tag: "flipped" },
      { rx: 90, ry: 0, tag: "side_x+" },
      { rx: -90, ry: 0, tag: "side_x-" },
      { rx: 0, ry: 90, tag: "side_y+" },
      { rx: 0, ry: -90, tag: "side_y-" },
      { rx: 20, ry: 0, tag: "tilt_x20" },
      { rx: -20, ry: 0, tag: "tilt_x-20" },
      { rx: 30, ry: 0, tag: "tilt_x30" },
      { rx: -30, ry: 0, tag: "tilt_x-30" },
      { rx: 45, ry: 0, tag: "tilt_x45" },
      { rx: -45, ry: 0, tag: "tilt_x-45" },
      { rx: 60, ry: 0, tag: "tilt_x60" },
      { rx: -60, ry: 0, tag: "tilt_x-60" },
      { rx: 135, ry: 0, tag: "tilt_x135" },
      { rx: -135, ry: 0, tag: "tilt_x-135" },
      { rx: 0, ry: 45, tag: "tilt_y45" },
      { rx: 0, ry: -45, tag: "tilt_y-45" },
    ];

    interface GeoCandidate {
      rx: number;
      ry: number;
      rz: number;
      tag: string;
      bounds: BoundingBox;
      bedContactMm2: number;
      overhang55Mm2: number;
      overhang45Mm2: number;
      geoScore: number;
    }

    const fitting: GeoCandidate[] = [];
    for (const ang of candidateAngles) {
      if (options.signal?.aborted) throw new Error("Orientation optimization cancelled.");
      let rot = ang.rx === 0 && ang.ry === 0 ? triangles : rotateTriangles(triangles, ang.rx, ang.ry, 0);
      const zFit = findBestZRotation(rot, bedSize, brimMarginMm, ang.tag !== "baseline");
      if (!zFit.fitsBed) continue;
      if (zFit.rzDeg !== 0) {
        rot = rotateTriangles(rot, 0, 0, zFit.rzDeg);
      }
      const dropped = dropToZ0AndCenter(rot, true);
      const ev = evaluateOrientation(dropped);
      const geoScore =
        ev.overhang55Mm2 * 4.0 +
        ev.overhang45Mm2 * 1.2 +
        ev.bounds.size.z * 25.0 -
        ev.bedContactMm2 * 0.4;
      fitting.push({
        rx: ang.rx,
        ry: ang.ry,
        rz: zFit.rzDeg,
        tag: ang.tag,
        bounds: ev.bounds,
        bedContactMm2: ev.bedContactMm2,
        overhang55Mm2: ev.overhang55Mm2,
        overhang45Mm2: ev.overhang45Mm2,
        geoScore,
      });
    }

    if (fitting.length === 0) {
      throw new Error(
        `No orientation of ${path.basename(absInput)} fits bed ${bedSize.x}x${bedSize.y}x${bedSize.z}mm with ${brimMarginMm}mm brim margin. Use auto_split_for_bed or scale_stl first.`
      );
    }

    const selected: GeoCandidate[] = [];
    const addUnique = (c?: GeoCandidate) => {
      if (!c) return;
      if (!selected.some((s) => s.rx === c.rx && s.ry === c.ry)) {
        selected.push(c);
      }
    };
    addUnique(fitting.find((c) => c.tag === "baseline"));
    const byBed = [...fitting].sort((a, b) => b.bedContactMm2 - a.bedContactMm2);
    addUnique(byBed[0]);
    const byOverhang = [...fitting].sort((a, b) => a.overhang55Mm2 - b.overhang55Mm2);
    addUnique(byOverhang[0]);
    const byGeo = [...fitting].sort((a, b) => a.geoScore - b.geoScore);
    for (const c of byGeo) {
      if (selected.length >= maxCandidates) break;
      addUnique(c);
    }

    // Write only the selected candidate STLs one-by-one, then release the original mesh from heap
    options.onProgress?.(`Preparing ${selected.length} candidate STLs for slicing...`, 18);
    const preparedPaths: string[] = [];
    for (let idx = 0; idx < selected.length; idx++) {
      const cand = selected[idx];
      const stlPath = path.join(tmpDir, `cand_${idx}_${cand.tag}.stl`);
      let rot = cand.rx === 0 && cand.ry === 0 ? triangles : rotateTriangles(triangles, cand.rx, cand.ry, 0);
      if (cand.rz !== 0) rot = rotateTriangles(rot, 0, 0, cand.rz);
      const dropped = dropToZ0AndCenter(rot, true);
      writeBinaryStl(stlPath, dropped);
      preparedPaths.push(stlPath);
    }
    // Release source triangles array so GC reclaims heap before launching CrealityPrint processes
    triangles.length = 0;

    // Phase 2: Real parallel slicing via CrealityPrint CLI with per-candidate progress updates
    interface SliceEval {
      cand: GeoCandidate;
      stlPath: string;
      gcodePath?: string;
      success: boolean;
      totalGrams?: number;
      modelGrams?: number;
      supportGrams?: number;
      supportWastePct?: number;
      timeSeconds?: number;
      estimatedTime?: string;
      totalLayers?: number;
      totalCost?: number;
      error?: string;
    }

    let completedCount = 0;
    const evals = await runPool<GeoCandidate, SliceEval>(selected, concurrency, async (cand, idx) => {
      if (options.signal?.aborted) {
        return { cand, stlPath: preparedPaths[idx], success: false, error: "Cancelled" };
      }
      const stlPath = preparedPaths[idx];
      const gcDir = path.join(tmpDir, `gc_${idx}`);
      try {
        let res = await sliceModel(env, {
          inputFile: stlPath,
          outputDir: gcDir,
          machineProfile: options.machineProfile,
          processProfile: options.processProfile,
          filamentProfile: options.filamentProfile,
          processOverrides: options.processOverrides,
          timeoutMs: options.timeoutMs ?? 240_000,
        });
        const isOutOfVolume =
          !res.success &&
          (res.exitCode === -50 ||
            res.exitCode === 4294967246 ||
            /error code -50|inside the print volume/i.test(`${res.stdout}\n${res.stderr}`));
        if (isOutOfVolume) {
          const { triangles: candTris } = readStl(stlPath);
          const flippedTris = dropToZ0AndCenter(rotateTriangles(candTris, 0, 0, 180), true);
          cand = {
            ...cand,
            rz: (cand.rz + 180) % 360,
            bounds: computeBounds(flippedTris),
          };
          writeBinaryStl(stlPath, flippedTris);
          fs.rmSync(gcDir, { recursive: true, force: true });
          res = await sliceModel(env, {
            inputFile: stlPath,
            outputDir: gcDir,
            machineProfile: options.machineProfile,
            processProfile: options.processProfile,
            filamentProfile: options.filamentProfile,
            processOverrides: options.processOverrides,
            timeoutMs: options.timeoutMs ?? 240_000,
          });
        }
        completedCount++;
        const pct = 20 + Math.round((completedCount / selected.length) * 75);
        options.onProgress?.(
          `Sliced candidate ${completedCount}/${selected.length} (${cand.tag}) for ${path.basename(absInput)}`,
          pct
        );
        const gcodePath = res.generatedFiles.find((f) => f.toLowerCase().endsWith(".gcode"));
        if (!res.success || !gcodePath) {
          return {
            cand,
            stlPath,
            success: false,
            error: (res.stderr || res.stdout || "Slicing failed").slice(-300),
          };
        }
        const analyzed = analyzeGcodeBreakdown(gcodePath);
        const totalGrams = analyzed.summary.filamentUsedGrams
          ? parseFloat(analyzed.summary.filamentUsedGrams)
          : analyzed.breakdown.totalComputedGrams;
        const timeSeconds = parseDurationToSeconds(analyzed.summary.estimatedTime);
        const filCost = (totalGrams / 1000) * pricePerKg;
        const elecCost = (timeSeconds / 3600) * (watts / 1000) * kwhPrice;
        const totalCost = Math.round((filCost + elecCost) * 100) / 100;

        return {
          cand,
          stlPath,
          gcodePath,
          success: true,
          totalGrams: Math.round(totalGrams * 100) / 100,
          modelGrams: analyzed.breakdown.modelGrams,
          supportGrams: analyzed.breakdown.supportGrams,
          supportWastePct: analyzed.breakdown.supportWastePct,
          timeSeconds,
          estimatedTime: analyzed.summary.estimatedTime ?? formatDurationSeconds(timeSeconds),
          totalLayers: analyzed.summary.totalLayers,
          totalCost,
        };
      } catch (err) {
        return {
          cand,
          stlPath,
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });

    const valid = evals.filter((e) => e.success && e.totalGrams !== undefined && e.timeSeconds !== undefined);
    if (valid.length === 0) {
      throw new Error(
        `All ${evals.length} candidate slices failed. Sample error: ${evals[0]?.error ?? "unknown"}`
      );
    }

    // Rank by chosen goal
    const minGrams = Math.min(...valid.map((v) => v.totalGrams!));
    const minTime = Math.min(...valid.map((v) => v.timeSeconds!));
    const scoreOf = (v: SliceEval) => {
      if (goal === "filament") return v.totalGrams!;
      if (goal === "time") return v.timeSeconds!;
      if (goal === "cost") return v.totalCost! * 1000 + v.totalGrams! * 0.01;
      // balanced: 60% normalized filament + 40% normalized time
      return 0.6 * (v.totalGrams! / Math.max(1, minGrams)) + 0.4 * (v.timeSeconds! / Math.max(1, minTime));
    };

    valid.sort((a, b) => scoreOf(a) - scoreOf(b));
    const best = valid[0];
    const base = valid.find((e) => e.cand.tag === "baseline") ?? null;

    let savedStlPath: string | undefined;
    if (options.outputStlPath) {
      savedStlPath = path.resolve(options.outputStlPath);
      fs.mkdirSync(path.dirname(savedStlPath), { recursive: true });
      fs.copyFileSync(best.stlPath, savedStlPath);
    }

    let savedGcodePath: string | undefined;
    if (options.outputGcodePath && best.gcodePath) {
      savedGcodePath = path.resolve(options.outputGcodePath);
      fs.mkdirSync(path.dirname(savedGcodePath), { recursive: true });
      fs.copyFileSync(best.gcodePath, savedGcodePath);
    }

    const savingsVsBaseline = base
      ? {
          grams: Math.round((base.totalGrams! - best.totalGrams!) * 100) / 100,
          gramsPct:
            base.totalGrams! > 0
              ? Math.round(((base.totalGrams! - best.totalGrams!) / base.totalGrams!) * 1000) / 10
              : 0,
          timeSeconds: base.timeSeconds! - best.timeSeconds!,
          timeFormatted: formatDurationSeconds(Math.abs(base.timeSeconds! - best.timeSeconds!)),
          timePct:
            base.timeSeconds! > 0
              ? Math.round(((base.timeSeconds! - best.timeSeconds!) / base.timeSeconds!) * 1000) / 10
              : 0,
          cost: Math.round((base.totalCost! - best.totalCost!) * 100) / 100,
          currency,
        }
      : null;

    return {
      inputFile: absInput,
      goal,
      elapsedMs: Date.now() - t0,
      baseline: base
        ? {
            rotationDeg: { rx: base.cand.rx, ry: base.cand.ry, rz: base.cand.rz },
            totalGrams: base.totalGrams!,
            supportGrams: base.supportGrams!,
            timeSeconds: base.timeSeconds!,
            estimatedTime: base.estimatedTime!,
            totalCost: base.totalCost!,
          }
        : null,
      winner: {
        rotationDeg: { rx: best.cand.rx, ry: best.cand.ry, rz: best.cand.rz },
        boundsMm: best.cand.bounds,
        totalGrams: best.totalGrams!,
        modelGrams: best.modelGrams!,
        supportGrams: best.supportGrams!,
        supportWastePct: best.supportWastePct!,
        timeSeconds: best.timeSeconds!,
        estimatedTime: best.estimatedTime!,
        totalLayers: best.totalLayers,
        totalCost: best.totalCost!,
        currency,
        outputStlPath: savedStlPath,
        outputGcodePath: savedGcodePath,
      },
      savingsVsBaseline,
      candidatesEvaluated: evals.map((e) => ({
        rotationDeg: { rx: e.cand.rx, ry: e.cand.ry, rz: e.cand.rz },
        boundsMm: e.cand.bounds.size,
        success: e.success,
        totalGrams: e.totalGrams,
        supportGrams: e.supportGrams,
        supportWastePct: e.supportWastePct,
        estimatedTime: e.estimatedTime,
        timeSeconds: e.timeSeconds,
        totalCost: e.totalCost,
        error: e.error,
      })),
    };
  } finally {
    heavyMeshSemaphore.release();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function compareSliceConfigs(
  env: CrealityEnvironment,
  options: {
    inputFile: string;
    machineProfile?: string;
    processProfile?: string;
    filamentProfile?: string;
    variants: Array<{
      name: string;
      processOverrides: Record<string, string | number | boolean>;
    }>;
    goal?: "balanced" | "cost" | "filament" | "time";
    useCase?: "cosmetic" | "functional" | "prototype" | "miniature";
    qualityWeight?: number;
    outputDir?: string;
    cleanupTemp?: boolean;
    filamentPricePerKg?: number;
    electricityPricePerKwh?: number;
    printerWatts?: number;
    currency?: string;
    signal?: AbortSignal;
    onProgress?: (stage: string, pct: number) => void;
  }
): Promise<{
  inputFile: string;
  goal: string;
  useCase: string;
  qualityWeight: number;
  outputRoot: string | null;
  cleanedUp: boolean;
  winner: string | null;
  comparison: Array<{
    rank?: number;
    variant: string;
    overrides: Record<string, string | number | boolean>;
    success: boolean;
    totalGrams?: number;
    modelGrams?: number;
    supportGrams?: number;
    supportWastePct?: number;
    estimatedTime?: string;
    timeSeconds?: number;
    totalLayers?: number;
    layerHeightMm?: number;
    totalCost?: number;
    currency?: string;
    gcodePath?: string;
    error?: string;
  }>;
}> {
  const goal = options.goal ?? "balanced";
  const useCase = options.useCase ?? "functional";
  const qualityWeight =
    options.qualityWeight !== undefined
      ? Math.max(0, Math.min(1, options.qualityWeight))
      : useCase === "cosmetic" || useCase === "miniature"
        ? 0.5
        : goal === "balanced"
          ? 0.15
          : 0;
  const pricePerKg = options.filamentPricePerKg ?? 20;
  const kwhPrice = options.electricityPricePerKwh ?? 0.15;
  const watts = options.printerWatts ?? 150;
  const currency = options.currency || "USD";

  const isTemp = !options.outputDir;
  const cleanupTemp = options.cleanupTemp ?? isTemp;
  const baseOut = options.outputDir
    ? path.resolve(options.outputDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), "creality_mcp_compare_"));
  fs.mkdirSync(baseOut, { recursive: true });

  try {
    let doneCount = 0;
    const totalVars = options.variants.length;
    options.onProgress?.(`Slicing 0/${totalVars} variants...`, 5);

    const rawResults = await Promise.all(
      options.variants.map(async (v, idx) => {
        if (options.signal?.aborted) {
          return { variant: v.name, overrides: v.processOverrides, success: false, error: "Cancelled" };
        }
        const safeName = v.name.replace(/[^a-zA-Z0-9_-]/g, "_") || `variant_${idx + 1}`;
        const outDir = path.join(baseOut, `${idx + 1}_${safeName}`);
        const res = await sliceModel(env, {
          inputFile: options.inputFile,
          outputDir: outDir,
          machineProfile: options.machineProfile,
          processProfile: options.processProfile,
          filamentProfile: options.filamentProfile,
          processOverrides: v.processOverrides,
        });
        doneCount++;
        options.onProgress?.(
          `Sliced variant ${doneCount}/${totalVars}: ${v.name}`,
          10 + Math.round((doneCount / totalVars) * 85)
        );
        const gcodePath = res.generatedFiles.find((f) => f.toLowerCase().endsWith(".gcode"));
        if (!res.success || !gcodePath) {
          return {
            variant: v.name,
            overrides: v.processOverrides,
            success: false,
            error: (res.stderr || res.stdout || "Slicing failed").slice(-400),
          };
        }
        const analyzed = analyzeGcodeBreakdown(gcodePath);
        const totalGrams = analyzed.summary.filamentUsedGrams
          ? parseFloat(analyzed.summary.filamentUsedGrams)
          : analyzed.breakdown.totalComputedGrams;
        const timeSeconds = parseDurationToSeconds(analyzed.summary.estimatedTime);
        const filCost = (totalGrams / 1000) * pricePerKg;
        const elecCost = (timeSeconds / 3600) * (watts / 1000) * kwhPrice;
        const totalCost = Math.round((filCost + elecCost) * 100) / 100;
        const lhRaw = v.processOverrides.layer_height ?? analyzed.summary.layerHeight;
        const layerHeightMm = lhRaw ? parseFloat(String(lhRaw)) : 0.2;

        return {
          variant: v.name,
          overrides: v.processOverrides,
          success: true,
          totalGrams: Math.round(totalGrams * 100) / 100,
          modelGrams: analyzed.breakdown.modelGrams,
          supportGrams: analyzed.breakdown.supportGrams,
          supportWastePct: analyzed.breakdown.supportWastePct,
          estimatedTime: analyzed.summary.estimatedTime ?? formatDurationSeconds(timeSeconds),
          timeSeconds,
          totalLayers: analyzed.summary.totalLayers,
          layerHeightMm: Number.isFinite(layerHeightMm) ? layerHeightMm : 0.2,
          totalCost,
          currency,
          gcodePath: cleanupTemp ? undefined : gcodePath,
        };
      })
    );

    const valid = rawResults.filter(
      (r) => r.success && r.totalGrams !== undefined && r.timeSeconds !== undefined
    );
    const minGrams = Math.min(...valid.map((v) => v.totalGrams!), 1);
    const minTime = Math.min(...valid.map((v) => v.timeSeconds!), 1);
    const minLayer =
      valid.length > 0 ? Math.min(...valid.map((v) => v.layerHeightMm ?? 0.2)) : 0.2;

    const score = (r: (typeof rawResults)[number]): number => {
      if (!r.success || r.totalGrams === undefined || r.timeSeconds === undefined) return Infinity;
      if (goal === "filament") return r.totalGrams;
      if (goal === "time") return r.timeSeconds;
      if (goal === "cost") return r.totalCost ?? Infinity;
      // Quality-aware balanced score: combines filament, time, and layer resolution + support cleanliness
      const econWeight = Math.max(0.1, 1 - qualityWeight);
      const econScore = 0.55 * (r.totalGrams / minGrams) + 0.45 * (r.timeSeconds / minTime);
      const lhPenalty = (r.layerHeightMm ?? 0.2) / minLayer;
      const supportPenalty = 1 + ((r.supportWastePct ?? 0) / 100) * 0.35;
      const qualScore = 0.7 * lhPenalty + 0.3 * supportPenalty;
      return econWeight * econScore + qualityWeight * qualScore;
    };

    const sorted = [...rawResults].sort((a, b) => score(a) - score(b));
    let rank = 1;
    const comparison = sorted.map((r) => (r.success ? { rank: rank++, ...r } : r));
    const winner = comparison.find((r) => r.success)?.variant ?? null;

    return {
      inputFile: path.resolve(options.inputFile),
      goal,
      useCase,
      qualityWeight,
      outputRoot: cleanupTemp ? null : baseOut,
      cleanedUp: cleanupTemp,
      winner,
      comparison,
    };
  } finally {
    if (cleanupTemp) {
      try {
        fs.rmSync(baseOut, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export function cleanupTempArtifacts(options?: {
  olderThanMinutes?: number;
  dryRun?: boolean;
}): {
  tempDir: string;
  dryRun: boolean;
  olderThanMinutes: number;
  matchedCount: number;
  deletedCount: number;
  freedBytes: number;
  freedMb: number;
  entries: Array<{ name: string; sizeBytes: number; ageMinutes: number; deleted: boolean }>;
} {
  const tempDir = os.tmpdir();
  const olderThanMinutes = options?.olderThanMinutes ?? 0;
  const dryRun = options?.dryRun ?? false;
  const now = Date.now();

  const dirSize = (p: string): number => {
    let total = 0;
    try {
      const stat = fs.statSync(p);
      if (!stat.isDirectory()) return stat.size;
      for (const child of fs.readdirSync(p)) {
        total += dirSize(path.join(p, child));
      }
    } catch {
      // ignore permission/race errors
    }
    return total;
  };

  const entries: Array<{ name: string; sizeBytes: number; ageMinutes: number; deleted: boolean }> = [];
  let deletedCount = 0;
  let freedBytes = 0;

  for (const name of fs.readdirSync(tempDir)) {
    if (!name.startsWith("creality_mcp_") && !name.startsWith("creality_snapshot_")) continue;
    const full = path.join(tempDir, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    const ageMinutes = Math.round(((now - stat.mtimeMs) / 60000) * 10) / 10;
    if (ageMinutes < olderThanMinutes) continue;
    const sizeBytes = dirSize(full);
    let deleted = false;
    if (!dryRun) {
      try {
        fs.rmSync(full, { recursive: true, force: true });
        deleted = true;
        deletedCount++;
        freedBytes += sizeBytes;
      } catch {
        deleted = false;
      }
    } else {
      freedBytes += sizeBytes;
    }
    entries.push({ name, sizeBytes, ageMinutes, deleted });
  }

  return {
    tempDir,
    dryRun,
    olderThanMinutes,
    matchedCount: entries.length,
    deletedCount,
    freedBytes,
    freedMb: Math.round((freedBytes / (1024 * 1024)) * 100) / 100,
    entries,
  };
}

type PrintModePreset = "quality" | "production";

type PipelineVariant = {
  name: string;
  processOverrides: Record<string, string | number | boolean>;
};

function buildPrintModeVariants(
  mode: PrintModePreset,
  brimPatch: Record<string, string>
): PipelineVariant[] {
  if (mode === "quality") {
    return [
      {
        name: "Calidad 0.20mm (3w, 15% Gyroid, sin soportes)",
        processOverrides: {
          layer_height: "0.20",
          wall_loops: "3",
          top_shell_layers: "5",
          bottom_shell_layers: "4",
          sparse_infill_density: "15%",
          sparse_infill_pattern: "gyroid",
          outer_wall_speed: "140",
          enable_support: "0",
          ...brimPatch,
        },
      },
      {
        name: "Calidad 0.16mm (3w, 15% Gyroid, sin soportes)",
        processOverrides: {
          layer_height: "0.16",
          wall_loops: "3",
          top_shell_layers: "5",
          bottom_shell_layers: "4",
          sparse_infill_density: "15%",
          sparse_infill_pattern: "gyroid",
          outer_wall_speed: "120",
          enable_support: "0",
          ...brimPatch,
        },
      },
      {
        name: "Calidad 0.20mm (3w, 15% Gyroid, tree_slim solo cama)",
        processOverrides: {
          layer_height: "0.20",
          wall_loops: "3",
          top_shell_layers: "5",
          bottom_shell_layers: "4",
          sparse_infill_density: "15%",
          sparse_infill_pattern: "gyroid",
          outer_wall_speed: "140",
          enable_support: "1",
          support_type: "tree(auto)",
          support_style: "tree_slim",
          support_on_build_plate_only: "1",
          ...brimPatch,
        },
      },
    ];
  }

  return [
    {
      name: "Produccion 0.20mm Fast (2w, 12% Grid, sin soportes)",
      processOverrides: {
        layer_height: "0.20",
        wall_loops: "2",
        sparse_infill_density: "12%",
        sparse_infill_pattern: "grid",
        outer_wall_speed: "200",
        inner_wall_speed: "300",
        sparse_infill_speed: "270",
        travel_speed: "500",
        default_acceleration: "10000",
        enable_support: "0",
        ...brimPatch,
      },
    },
    {
      name: "Produccion 0.24mm (2w, 10% Lightning, sin soportes)",
      processOverrides: {
        layer_height: "0.24",
        wall_loops: "2",
        sparse_infill_density: "10%",
        sparse_infill_pattern: "lightning",
        outer_wall_speed: "200",
        inner_wall_speed: "230",
        sparse_infill_speed: "250",
        enable_support: "0",
        ...brimPatch,
      },
    },
    {
      name: "Produccion 0.28mm Draft (2w, 8% Lightning, sin soportes)",
      processOverrides: {
        layer_height: "0.28",
        wall_loops: "2",
        sparse_infill_density: "8%",
        sparse_infill_pattern: "lightning",
        outer_wall_speed: "200",
        inner_wall_speed: "300",
        sparse_infill_speed: "270",
        travel_speed: "500",
        enable_support: "0",
        ...brimPatch,
      },
    },
  ];
}

function modeProfileName(baseName: string | undefined, mode: PrintModePreset): string | undefined {
  if (!baseName?.trim()) return undefined;
  const suffix = mode === "quality" ? " Calidad" : " Produccion";
  const trimmed = baseName.trim();
  if (trimmed.toLowerCase().endsWith(suffix.toLowerCase())) return trimmed;
  return `${trimmed}${suffix}`;
}

type PipelineOptions = Parameters<typeof runSingleOptimizeProjectPipeline>[1];
type PipelineResult = Awaited<ReturnType<typeof runSingleOptimizeProjectPipeline>>;

export async function optimizeProjectPipeline(
  env: CrealityEnvironment,
  options: PipelineOptions
): Promise<
  | PipelineResult
  | {
      printMode: "both";
      inputFile: string;
      outputDir: string;
      quality: PipelineResult;
      production: PipelineResult;
      comparison: {
        quality: { totalGrams: number; estimatedTime: string; totalCost: number };
        production: { totalGrams: number; estimatedTime: string; totalCost: number };
        timeSavedSeconds: number;
        timeSavedPct: number;
        gramsDelta: number;
        costDelta: number;
      };
      elapsedMs: number;
    }
> {
  if (options.printMode !== "both") {
    return runSingleOptimizeProjectPipeline(env, options);
  }

  const t0 = Date.now();
  const outRoot = path.resolve(options.outputDir);
  const qualityDir = path.join(outRoot, "calidad");
  const productionDir = path.join(outRoot, "produccion");

  options.onProgress?.("Modo both: generando version de calidad...", 2);
  const quality = await runSingleOptimizeProjectPipeline(env, {
    ...options,
    printMode: "quality",
    goal: undefined,
    useCase: undefined,
    qualityWeight: undefined,
    tuneVariants: undefined,
    outputDir: qualityDir,
    saveProfileName: modeProfileName(options.saveProfileName, "quality"),
    onProgress: (stage, pct) => options.onProgress?.(`Calidad: ${stage}`, Math.round(pct * 0.48)),
  });

  if (options.signal?.aborted) throw new Error("Pipeline cancelled.");

  options.onProgress?.("Modo both: generando version de produccion...", 50);
  const production = await runSingleOptimizeProjectPipeline(env, {
    ...options,
    printMode: "production",
    goal: undefined,
    useCase: undefined,
    qualityWeight: undefined,
    tuneVariants: undefined,
    outputDir: productionDir,
    saveProfileName: modeProfileName(options.saveProfileName, "production"),
    onProgress: (stage, pct) =>
      options.onProgress?.(`Produccion: ${stage}`, 50 + Math.round(pct * 0.48)),
  });

  const qualitySeconds = quality.totals.totalTimeSeconds ?? 0;
  const productionSeconds = production.totals.totalTimeSeconds ?? 0;
  const timeSavedSeconds = Math.round(qualitySeconds - productionSeconds);
  const timeSavedPct =
    qualitySeconds > 0 ? Number(((timeSavedSeconds / qualitySeconds) * 100).toFixed(1)) : 0;

  return {
    printMode: "both",
    inputFile: quality.inputFile,
    outputDir: outRoot,
    quality,
    production,
    comparison: {
      quality: {
        totalGrams: quality.totals.totalGrams,
        estimatedTime: quality.totals.totalTimeFormatted,
        totalCost: quality.totals.totalCost,
      },
      production: {
        totalGrams: production.totals.totalGrams,
        estimatedTime: production.totals.totalTimeFormatted,
        totalCost: production.totals.totalCost,
      },
      timeSavedSeconds,
      timeSavedPct,
      gramsDelta: Number((production.totals.totalGrams - quality.totals.totalGrams).toFixed(2)),
      costDelta: Number((production.totals.totalCost - quality.totals.totalCost).toFixed(2)),
    },
    elapsedMs: Date.now() - t0,
  };
}

async function runSingleOptimizeProjectPipeline(
  env: CrealityEnvironment,
  options: {
    inputFile: string;
    outputDir: string;
    bedSize: { x: number; y: number; z: number };
    brimMarginMm?: number;
    ensureBrimMm?: number;
    useCase?: "cosmetic" | "functional" | "prototype" | "miniature";
    goal?: "balanced" | "cost" | "filament" | "time";
    qualityWeight?: number;
    material?: "PLA" | "PETG" | "ABS" | "TPU";
    machineProfile?: string;
    processProfile?: string;
    filamentProfile?: string;
    processOverrides?: Record<string, string | number | boolean>;
    autoTuneProfile?: boolean;
    tuneVariants?: Array<{
      name: string;
      processOverrides: Record<string, string | number | boolean>;
    }>;
    saveProfileName?: string;
    includeBaseline?: boolean;
    printMode?: "quality" | "production" | "both";
    maxCandidates?: number;
    verify3mf?: boolean;
    filamentPricePerKg?: number;
    electricityPricePerKwh?: number;
    printerWatts?: number;
    currency?: string;
    signal?: AbortSignal;
    onProgress?: (stage: string, pct: number) => void;
  }
): Promise<{
  inputFile: string;
  outputDir: string;
  printMode?: "quality" | "production";
  wasSplit: boolean;
  partCount: number;
  appliedOverrides: Record<string, string | number | boolean>;
  savedProfile?: { name: string; path: string };
  baselineComparison?: {
    baselineProfile: string;
    testedPart: string;
    baseline: {
      totalGrams: number;
      supportGrams: number;
      supportWastePct: number;
      estimatedTime: string;
      timeSeconds: number;
      totalCost: number;
      currency: string;
    };
    optimized?: {
      variant: string;
      totalGrams: number;
      supportGrams: number;
      supportWastePct: number;
      estimatedTime: string;
      timeSeconds: number;
      totalCost: number;
      currency: string;
    };
    delta?: {
      grams: number;
      gramsPct: number;
      timeSeconds: number;
      timePct: number;
      cost: number;
      costPct: number;
    };
  };
  profileTuning?: {
    testedPart: string;
    winner: string | null;
    variants: Array<{
      rank?: number;
      variant: string;
      totalGrams?: number;
      supportGrams?: number;
      supportWastePct?: number;
      estimatedTime?: string;
      totalCost?: number;
    }>;
  };
  project3mfPath: string;
  verified3mf?: { success: boolean; platesGenerated: number; totalGrams?: number; totalTime?: string };
  parts: Array<{
    plate: number;
    name: string;
    stlPath: string;
    gcodePath: string;
    thumbnailPath?: string;
    rotationDeg: { rx: number; ry: number; rz: number };
    totalGrams: number;
    supportGrams: number;
    supportWastePct: number;
    estimatedTime: string;
    totalCost: number;
  }>;
  totals: ReturnType<typeof estimatePrintCost>["totals"];
  elapsedMs: number;
}> {
  const t0 = Date.now();
  const absInput = path.resolve(options.inputFile);
  if (!fs.existsSync(absInput)) {
    throw new Error(`Input STL not found: ${absInput}`);
  }

  const outRoot = path.resolve(options.outputDir);
  const partsDir = path.join(outRoot, "01_parts");
  const optStlDir = path.join(outRoot, "02_oriented_stls");
  const gcodeDir = path.join(outRoot, "03_gcodes");
  fs.mkdirSync(partsDir, { recursive: true });
  fs.mkdirSync(optStlDir, { recursive: true });
  fs.mkdirSync(gcodeDir, { recursive: true });

  const brimMarginMm = options.brimMarginMm ?? 5;
  const ensureBrimMm = options.ensureBrimMm ?? (brimMarginMm > 0 ? brimMarginMm : undefined);
  const printMode = options.printMode === "quality" || options.printMode === "production" ? options.printMode : undefined;
  const useCase =
    options.useCase ?? (printMode === "production" ? "prototype" : printMode === "quality" ? "functional" : "cosmetic");
  const goal = options.goal ?? (printMode === "production" ? "time" : "balanced");
  const qualityWeight =
    options.qualityWeight ?? (printMode === "quality" ? 0.65 : printMode === "production" ? 0.2 : undefined);
  const material = options.material ?? "PLA";
  const pricePerKg = options.filamentPricePerKg ?? 20;
  const kwhPrice = options.electricityPricePerKwh ?? 0.15;
  const watts = options.printerWatts ?? 150;
  const currency = options.currency || "USD";

  // 1. Inspect original STL
  options.onProgress?.("Step 1/7: Inspecting input STL...", 3);
  const insp = inspectStl(absInput, options.bedSize, brimMarginMm);

  // 2. Auto-split if oversized
  let partInputs: Array<{ index: number; label: string; path: string; triangleCount: number }>;
  let wasSplit = false;
  if (!insp.fitsBed && !insp.canFitByRotatingZ) {
    options.onProgress?.("Step 2/7: Splitting oversized STL for build plate...", 8);
    const split = autoSplitForBed(absInput, {
      bedSize: options.bedSize,
      brimMarginMm,
      outputDir: partsDir,
      prefix: path.parse(absInput).name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24),
    });
    wasSplit = true;
    partInputs = split.parts.map((p) => ({
      index: p.index,
      label: p.label,
      path: p.path,
      triangleCount: p.triangleCount,
    }));
  } else {
    partInputs = [
      { index: 1, label: "part1", path: absInput, triangleCount: insp.triangleCount },
    ];
  }

  // 3. Determine base overrides + optional empirical parameter tuning via compare_slice_configs
  const baselineProcessName =
    options.processProfile ||
    resolveBaselineProcessProfile(env, options.machineProfile) ||
    env.activePresets.process;
  const includeBaseline = options.includeBaseline ?? true;
  const fastestPart = [...partInputs].sort((a, b) => a.triangleCount - b.triangleCount)[0];

  let effectiveOverrides: Record<string, string | number | boolean> = {
    ...(options.processOverrides ?? {}),
  };
  const hasCustomOverrides = Object.keys(effectiveOverrides).length > 0;
  const shouldAutoTune =
    options.autoTuneProfile ?? (printMode ? true : !options.processProfile && !hasCustomOverrides);

  let profileTuning:
    | {
        testedPart: string;
        winner: string | null;
        variants: Array<{
          rank?: number;
          variant: string;
          totalGrams?: number;
          supportGrams?: number;
          supportWastePct?: number;
          estimatedTime?: string;
          totalCost?: number;
        }>;
      }
    | undefined;

  let winnerMetricsForBaseline:
    | {
        variant: string;
        totalGrams: number;
        supportGrams: number;
        supportWastePct: number;
        estimatedTime: string;
        timeSeconds: number;
        totalCost: number;
        currency: string;
      }
    | undefined;

  if (shouldAutoTune) {
    // Pick the lightest part (fewest triangles) so parameter comparison finishes fast
    const brimPatch: Record<string, string> =
      ensureBrimMm && ensureBrimMm > 0
        ? { brim_type: "outer_only", brim_width: String(ensureBrimMm) }
        : {};

    const modeVariants = printMode ? buildPrintModeVariants(printMode, brimPatch) : undefined;
    const defaultVariants: Array<{
      name: string;
      processOverrides: Record<string, string | number | boolean>;
    }> =
      printMode
        ? modeVariants!
        : options.tuneVariants && options.tuneVariants.length > 0
          ? options.tuneVariants
          : useCase === "cosmetic"
          ? [
              {
                name: "Cosmetic Pro 0.20mm (3w, 10% Lightning, tree_slim)",
                processOverrides: {
                  layer_height: "0.20",
                  wall_loops: "3",
                  top_shell_layers: "5",
                  bottom_shell_layers: "4",
                  sparse_infill_density: "10%",
                  sparse_infill_pattern: "lightning",
                  outer_wall_speed: "160",
                  enable_support: "1",
                  support_type: "tree(auto)",
                  support_style: "tree_slim",
                  support_on_build_plate_only: "1",
                  support_threshold_angle: "30",
                  ...brimPatch,
                },
              },
              {
                name: "Cosmetic Fast 0.24mm (3w, 10% Lightning, tree_slim)",
                processOverrides: {
                  layer_height: "0.24",
                  wall_loops: "3",
                  top_shell_layers: "4",
                  bottom_shell_layers: "4",
                  sparse_infill_density: "10%",
                  sparse_infill_pattern: "lightning",
                  outer_wall_speed: "180",
                  enable_support: "1",
                  support_type: "tree(auto)",
                  support_style: "tree_slim",
                  support_on_build_plate_only: "1",
                  support_threshold_angle: "30",
                  ...brimPatch,
                },
              },
              {
                name: "Cosmetic Rigid 0.20mm (3w, 12% Gyroid, tree_slim)",
                processOverrides: {
                  layer_height: "0.20",
                  wall_loops: "3",
                  top_shell_layers: "5",
                  bottom_shell_layers: "4",
                  sparse_infill_density: "12%",
                  sparse_infill_pattern: "gyroid",
                  outer_wall_speed: "160",
                  enable_support: "1",
                  support_type: "tree(auto)",
                  support_style: "tree_slim",
                  support_on_build_plate_only: "1",
                  support_threshold_angle: "30",
                  ...brimPatch,
                },
              },
            ]
          : useCase === "prototype"
            ? [
                {
                  name: "Proto Fast 0.24mm (2w, 10% Lightning, tree_slim)",
                  processOverrides: {
                    layer_height: "0.24",
                    wall_loops: "2",
                    sparse_infill_density: "10%",
                    sparse_infill_pattern: "lightning",
                    enable_support: "1",
                    support_type: "tree(auto)",
                    support_style: "tree_slim",
                    support_on_build_plate_only: "1",
                    ...brimPatch,
                  },
                },
                {
                  name: "Proto Std 0.20mm (2w, 10% Lightning, tree_slim)",
                  processOverrides: {
                    layer_height: "0.20",
                    wall_loops: "2",
                    sparse_infill_density: "10%",
                    sparse_infill_pattern: "lightning",
                    enable_support: "1",
                    support_type: "tree(auto)",
                    support_style: "tree_slim",
                    support_on_build_plate_only: "1",
                    ...brimPatch,
                  },
                },
              ]
            : [
                {
                  name: "Functional Balanced 0.20mm (3w, 15% Gyroid, tree_slim)",
                  processOverrides: {
                    layer_height: "0.20",
                    wall_loops: "3",
                    sparse_infill_density: "15%",
                    sparse_infill_pattern: "gyroid",
                    enable_support: "1",
                    support_type: "tree(auto)",
                    support_style: "tree_slim",
                    support_on_build_plate_only: "1",
                    ...brimPatch,
                  },
                },
                {
                  name: "Functional Strong 0.20mm (4w, 25% Gyroid, normal)",
                  processOverrides: {
                    layer_height: "0.20",
                    wall_loops: "4",
                    top_shell_layers: "5",
                    bottom_shell_layers: "5",
                    sparse_infill_density: "25%",
                    sparse_infill_pattern: "gyroid",
                    enable_support: "1",
                    support_type: "normal(auto)",
                    ...brimPatch,
                  },
                },
                {
                  name: "Functional Fast 0.24mm (3w, 15% Grid, tree_slim)",
                  processOverrides: {
                    layer_height: "0.24",
                    wall_loops: "3",
                    sparse_infill_density: "15%",
                    sparse_infill_pattern: "grid",
                    enable_support: "1",
                    support_type: "tree(auto)",
                    support_style: "tree_slim",
                    support_on_build_plate_only: "1",
                    ...brimPatch,
                  },
                },
              ];

    options.onProgress?.(
      `Step 3/7: Auto-tuning ${defaultVariants.length} parameter profiles on ${path.basename(fastestPart.path)}...`,
      12
    );
    const cmp = await compareSliceConfigs(env, {
      inputFile: fastestPart.path,
      machineProfile: options.machineProfile,
      processProfile: baselineProcessName,
      filamentProfile: options.filamentProfile,
      goal,
      useCase,
      qualityWeight,
      cleanupTemp: true,
      filamentPricePerKg: pricePerKg,
      electricityPricePerKwh: kwhPrice,
      printerWatts: watts,
      currency,
      signal: options.signal,
      variants: defaultVariants,
      onProgress: (st, pct) => {
        options.onProgress?.(`Step 3/7: ${st}`, 12 + Math.round((pct / 100) * 16));
      },
    });
    const bestVar = cmp.comparison.find((c) => c.success);
    if (bestVar) {
      effectiveOverrides = { ...bestVar.overrides, ...effectiveOverrides };
      if (
        bestVar.totalGrams !== undefined &&
        bestVar.timeSeconds !== undefined &&
        bestVar.totalCost !== undefined
      ) {
        winnerMetricsForBaseline = {
          variant: bestVar.variant,
          totalGrams: bestVar.totalGrams,
          supportGrams: bestVar.supportGrams ?? 0,
          supportWastePct: bestVar.supportWastePct ?? 0,
          estimatedTime: bestVar.estimatedTime ?? "",
          timeSeconds: bestVar.timeSeconds,
          totalCost: bestVar.totalCost,
          currency: bestVar.currency ?? currency,
        };
      }
    }
    profileTuning = {
      testedPart: path.basename(fastestPart.path),
      winner: cmp.winner,
      variants: cmp.comparison.map((c) => ({
        rank: c.rank,
        variant: c.variant,
        totalGrams: c.totalGrams,
        supportGrams: c.supportGrams,
        supportWastePct: c.supportWastePct,
        estimatedTime: c.estimatedTime,
        totalCost: c.totalCost,
      })),
    };
  } else if (!options.processProfile && !hasCustomOverrides) {
    const sug = suggestSlicerSettings(partInputs[0].path, {
      goal: goal === "time" ? "speed" : "balanced",
      material,
      useCase,
      bedSize: options.bedSize,
    });
    effectiveOverrides = { ...sug.recommendedOverrides };
  }

  if (ensureBrimMm && ensureBrimMm > 0 && !effectiveOverrides.brim_width) {
    effectiveOverrides.brim_type = "outer_only";
    effectiveOverrides.brim_width = String(ensureBrimMm);
  }

  // Optional baseline benchmark against the clean system default process profile
  let baselineComparison:
    | {
        baselineProfile: string;
        testedPart: string;
        baseline: {
          totalGrams: number;
          supportGrams: number;
          supportWastePct: number;
          estimatedTime: string;
          timeSeconds: number;
          totalCost: number;
          currency: string;
        };
        optimized?: {
          variant: string;
          totalGrams: number;
          supportGrams: number;
          supportWastePct: number;
          estimatedTime: string;
          timeSeconds: number;
          totalCost: number;
          currency: string;
        };
        delta?: {
          grams: number;
          gramsPct: number;
          timeSeconds: number;
          timePct: number;
          cost: number;
          costPct: number;
        };
      }
    | undefined;

  if (includeBaseline && baselineProcessName && !options.signal?.aborted) {
    try {
      options.onProgress?.(
        `Step 3/7: Benchmarking baseline profile (${baselineProcessName})...`,
        28
      );
      const baseCmp = await compareSliceConfigs(env, {
        inputFile: fastestPart.path,
        machineProfile: options.machineProfile,
        processProfile: baselineProcessName,
        filamentProfile: options.filamentProfile,
        goal,
        useCase,
        cleanupTemp: true,
        filamentPricePerKg: pricePerKg,
        electricityPricePerKwh: kwhPrice,
        printerWatts: watts,
        currency,
        signal: options.signal,
        variants: [{ name: `Baseline (${baselineProcessName})`, processOverrides: {} }],
      });
      const b = baseCmp.comparison[0];
      if (
        b?.success &&
        b.totalGrams !== undefined &&
        b.timeSeconds !== undefined &&
        b.totalCost !== undefined
      ) {
        const baseObj = {
          totalGrams: b.totalGrams,
          supportGrams: b.supportGrams ?? 0,
          supportWastePct: b.supportWastePct ?? 0,
          estimatedTime: b.estimatedTime ?? "",
          timeSeconds: b.timeSeconds,
          totalCost: b.totalCost,
          currency: b.currency ?? currency,
        };
        baselineComparison = {
          baselineProfile: baselineProcessName,
          testedPart: path.basename(fastestPart.path),
          baseline: baseObj,
          ...(winnerMetricsForBaseline
            ? {
                optimized: winnerMetricsForBaseline,
                delta: {
                  grams: Number((winnerMetricsForBaseline.totalGrams - baseObj.totalGrams).toFixed(2)),
                  gramsPct:
                    baseObj.totalGrams > 0
                      ? Number(
                          (
                            ((winnerMetricsForBaseline.totalGrams - baseObj.totalGrams) /
                              baseObj.totalGrams) *
                            100
                          ).toFixed(1)
                        )
                      : 0,
                  timeSeconds: Math.round(winnerMetricsForBaseline.timeSeconds - baseObj.timeSeconds),
                  timePct:
                    baseObj.timeSeconds > 0
                      ? Number(
                          (
                            ((winnerMetricsForBaseline.timeSeconds - baseObj.timeSeconds) /
                              baseObj.timeSeconds) *
                            100
                          ).toFixed(1)
                        )
                      : 0,
                  cost: Number((winnerMetricsForBaseline.totalCost - baseObj.totalCost).toFixed(2)),
                  costPct:
                    baseObj.totalCost > 0
                      ? Number(
                          (
                            ((winnerMetricsForBaseline.totalCost - baseObj.totalCost) /
                              baseObj.totalCost) *
                            100
                          ).toFixed(1)
                        )
                      : 0,
                },
              }
            : {}),
        };
      }
    } catch {
      // non-fatal if baseline slice fails
    }
  }

  // Optionally persist the winning overrides as a native Creality Print user process profile
  let activeProcessProfile = baselineProcessName;
  let savedProfile: { name: string; path: string } | undefined;
  if (options.saveProfileName && Object.keys(effectiveOverrides).length > 0) {
    const baseProfile = baselineProcessName;
    const saved = saveUserProfile(env, {
      category: "process",
      name: options.saveProfileName,
      baseProfile,
      settings: effectiveOverrides,
    });
    savedProfile = { name: options.saveProfileName, path: saved.jsonPath };
    activeProcessProfile = options.saveProfileName;
    // Overrides are now baked into the saved profile itself
    effectiveOverrides = {};
  }

  // 4. Optimize orientation sequentially per part (memory-safe via heavyMeshSemaphore)
  const partsOut: Array<{
    plate: number;
    name: string;
    stlPath: string;
    gcodePath: string;
    thumbnailPath?: string;
    rotationDeg: { rx: number; ry: number; rz: number };
    totalGrams: number;
    supportGrams: number;
    supportWastePct: number;
    estimatedTime: string;
    totalCost: number;
  }> = [];

  for (let i = 0; i < partInputs.length; i++) {
    if (options.signal?.aborted) throw new Error("Pipeline cancelled.");
    const part = partInputs[i];
    const basePct = 30 + Math.round((i / partInputs.length) * 52);
    const spanPct = Math.round(52 / partInputs.length);
    const partName = `${String(part.index).padStart(2, "0")}_${part.label}`;
    const outStl = path.join(optStlDir, `${partName}_opt.stl`);
    const outGcode = path.join(gcodeDir, `${partName}_opt.gcode`);

    const opt = await optimizeOrientationByCost(env, {
      inputFile: part.path,
      goal,
      bedSize: options.bedSize,
      brimMarginMm,
      machineProfile: options.machineProfile,
      processProfile: activeProcessProfile,
      filamentProfile: options.filamentProfile,
      processOverrides: Object.keys(effectiveOverrides).length > 0 ? effectiveOverrides : undefined,
      maxCandidates: options.maxCandidates ?? 4,
      outputStlPath: outStl,
      outputGcodePath: outGcode,
      filamentPricePerKg: pricePerKg,
      electricityPricePerKwh: kwhPrice,
      printerWatts: watts,
      currency,
      signal: options.signal,
      onProgress: (st, pct) => {
        options.onProgress?.(
          `Step 4/7: Part ${i + 1}/${partInputs.length} — ${st}`,
          basePct + Math.round((pct / 100) * spanPct)
        );
      },
    });

    let thumbPath: string | undefined;
    try {
      const thumb = renderStlThumbnail(env, outStl, path.join(outRoot, `${partName}_thumb.png`), 640);
      thumbPath = thumb.outputPath;
    } catch {
      // thumbnail optional
    }

    partsOut.push({
      plate: part.index,
      name: partName,
      stlPath: outStl,
      gcodePath: outGcode,
      thumbnailPath: thumbPath,
      rotationDeg: opt.winner.rotationDeg,
      totalGrams: opt.winner.totalGrams,
      supportGrams: opt.winner.supportGrams,
      supportWastePct: opt.winner.supportWastePct,
      estimatedTime: opt.winner.estimatedTime,
      totalCost: opt.winner.totalCost,
    });
  }

  // 5. Package multi-plate .3mf project
  options.onProgress?.("Step 5/7: Packaging multi-plate .3mf project...", 85);
  const projectBase = path.parse(absInput).name.replace(/[^a-zA-Z0-9_-]/g, "_");
  const project3mfPath = path.join(outRoot, `${projectBase}_Optimized_${partsOut.length}Plates.3mf`);
  create3mfProject(env, {
    outputPath: project3mfPath,
    models: partsOut.map((p) => ({
      stlPath: p.stlPath,
      name: p.name,
      plate: p.plate,
    })),
    onePerPlate: true,
    bedSize: options.bedSize,
    machineProfile: options.machineProfile,
    processProfile: activeProcessProfile,
    filamentProfile: options.filamentProfile,
    processOverrides: Object.keys(effectiveOverrides).length > 0 ? effectiveOverrides : undefined,
    projectTitle: `${projectBase} (${partsOut.length} plates)`,
  });

  // 6. Optional end-to-end 3MF verification slice
  let verified3mf:
    | { success: boolean; platesGenerated: number; totalGrams?: number; totalTime?: string }
    | undefined;
  if (options.verify3mf) {
    options.onProgress?.("Step 6/7: Verifying multi-plate .3mf slicing...", 90);
    const verifyDir = path.join(outRoot, "04_verify_3mf");
    const ver = await sliceModel(env, {
      inputFile: project3mfPath,
      outputDir: verifyDir,
      plate: 0,
      timeoutMs: 360_000,
    });
    if (ver.success) {
      const vCost = estimatePrintCost([verifyDir], {
        filamentPricePerKg: pricePerKg,
        electricityPricePerKwh: kwhPrice,
        printerWatts: watts,
        currency,
      });
      verified3mf = {
        success: true,
        platesGenerated: ver.gcodeSummaries?.length ?? 0,
        totalGrams: vCost.totals.totalGrams,
        totalTime: vCost.totals.totalTimeFormatted,
      };
    } else {
      verified3mf = { success: false, platesGenerated: 0 };
    }
  }

  // 7. Compute aggregated totals
  options.onProgress?.("Step 7/7: Computing project cost breakdown...", 97);
  const costSummary = estimatePrintCost([gcodeDir], {
    filamentPricePerKg: pricePerKg,
    electricityPricePerKwh: kwhPrice,
    printerWatts: watts,
    currency,
  });

  return {
    inputFile: absInput,
    outputDir: outRoot,
    printMode,
    wasSplit,
    partCount: partsOut.length,
    appliedOverrides: effectiveOverrides,
    savedProfile,
    baselineComparison,
    profileTuning,
    project3mfPath,
    verified3mf,
    parts: partsOut,
    totals: costSummary.totals,
    elapsedMs: Date.now() - t0,
  };
}
