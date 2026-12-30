#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  detectCrealityEnvironment,
  diffProfiles,
  getDefaultBedSize,
  listProfiles,
  resolveBaselineProcessProfile,
  resolveProfilePath,
  saveUserProfile,
} from "./config.js";
import {
  analyzePrintability,
  arrangePlate,
  autoOrientStl,
  autoSplitForBed,
  cutStl,
  inspectStl,
  mergeStls,
  mirrorStl,
  rotateStl,
  scaleStl,
  suggestSlicerSettings,
} from "./geometry.js";
import {
  cancelJob,
  getJobStatus,
  killAllTrackedChildren,
  listJobs,
  startAsyncJob,
} from "./jobs.js";
import { create3mfProject } from "./project3mf.js";
import {
  batchSliceModels,
  cleanupTempArtifacts,
  compareSliceConfigs,
  estimatePrintCost,
  insertPauseAtLayer,
  inspect3mf,
  inspectGcode,
  openInCrealityPrint,
  optimizeOrientationByCost,
  optimizeProjectPipeline,
  renderStlThumbnail,
  sliceModel,
  sliceMultiModels,
} from "./slicer.js";
import {
  batchUploadGcodes,
  controlPrint,
  emergencyStop,
  getPrintHistory,
  getPrinterSnapshot,
  getPrinterStatus,
  listPrinterFiles,
  type PrinterTarget,
  sendGcode,
  setTemperatures,
  uploadGcodeFile,
} from "./printer.js";

function resolveTarget(printerIp?: string): PrinterTarget {
  const env = detectCrealityEnvironment();
  const ip = printerIp?.trim() || env.defaultPrinterIp;
  if (!ip) {
    throw new Error(
      "No Creality printer IP detected. Pass printer_ip or set CREALITY_PRINTER_IP."
    );
  }
  return {
    ip,
    moonrakerPort: env.moonrakerPort,
    wsPort: env.wsPort,
  };
}

function jsonText(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function resolveBedSize(bed_x?: number, bed_y?: number, bed_z?: number) {
  const def = getDefaultBedSize(detectCrealityEnvironment());
  return {
    x: bed_x ?? def.x,
    y: bed_y ?? def.y,
    z: bed_z ?? def.z,
  };
}

function resolveModelPath(p: {
  input_file?: string;
  stl_path?: string;
  input_path?: string;
}): string {
  const resolved = p.input_file?.trim() || p.stl_path?.trim() || p.input_path?.trim();
  if (!resolved) {
    throw new Error("Missing model path: provide `input_file` (or alias `stl_path` / `input_path`).");
  }
  return resolved;
}

export function createCrealityMcpServer(): McpServer {
  const server = new McpServer({
    name: "creality-print-mcp",
    version: "1.8.0",
  });

  // ---------------------------------------------------------------------------
  // 1. Local Creality Print Environment & Profile Tools
  // ---------------------------------------------------------------------------

  server.tool(
    "get_creality_environment",
    "Detect local Creality Print installation on Windows, active slicer presets (machine, process, filaments), clean system baseline process profile, and registered LAN printers from deviceInfo.json.",
    {},
    async () => {
      const env = detectCrealityEnvironment();
      return jsonText({
        ...env,
        baselineProcessProfile: resolveBaselineProcessProfile(env),
      });
    }
  );

  server.tool(
    "list_profiles",
    "List available Creality Print machine, process, or filament JSON profiles (user and system). Supports filtering by search substring and compatible printer name.",
    {
      category: z.enum(["machine", "process", "filament"]).optional(),
      source: z.enum(["all", "user", "system"]).optional().default("all"),
      search: z.string().optional().describe("Case-insensitive substring filter on profile name."),
      query: z.string().optional().describe("Alias for search."),
      printer: z.string().optional().describe("Filter profiles compatible with a specific printer (e.g. 'SPARKX i7')."),
      limit: z.number().int().min(1).max(200).optional().default(50),
    },
    async ({ category, source, search, query, printer, limit }) => {
      const env = detectCrealityEnvironment();
      const effectiveSearch = search ?? query;
      const profiles = listProfiles(env, {
        category,
        source,
        search: effectiveSearch,
        printer,
        limit,
      });
      return jsonText({ count: profiles.length, profiles });
    }
  );

  server.tool(
    "read_profile",
    "Read the full JSON contents of a Creality Print profile by name or file path.",
    {
      category: z.enum(["machine", "process", "filament"]),
      profile: z.string(),
    },
    async ({ category, profile }) => {
      const env = detectCrealityEnvironment();
      const filePath = resolveProfilePath(env, category, profile);
      if (!filePath) {
        throw new Error(`Profile '${profile}' not found in category '${category}'.`);
      }
      const content = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
      return jsonText({ path: filePath, content });
    }
  );

  // ---------------------------------------------------------------------------
  // 2. 3D Geometry Preparation Tools (Inspect, Scale, Rotate, Cut)
  // ---------------------------------------------------------------------------

  server.tool(
    "inspect_stl",
    "Inspect an STL file (binary or ASCII): measure exact X/Y/Z dimensions in mm, volume in cm³, surface area, triangle count, check whether it fits the printer build volume (auto-detected from active machine, with optional brim margin), and suggest a Z rotation if rotating on the plate makes it fit.",
    {
      stl_path: z.string().describe("Absolute path to the .stl file."),
      bed_x: z.number().positive().optional(),
      bed_y: z.number().positive().optional(),
      bed_z: z.number().positive().optional(),
      brim_margin_mm: z
        .number()
        .min(0)
        .max(30)
        .optional()
        .default(0)
        .describe("Extra margin per side in mm reserved for brim/skirt (e.g. 5 reserves 10mm total on X and Y)."),
    },
    async ({ stl_path, bed_x, bed_y, bed_z, brim_margin_mm }) => {
      return jsonText(
        inspectStl(stl_path, resolveBedSize(bed_x, bed_y, bed_z), brim_margin_mm)
      );
    }
  );

  server.tool(
    "scale_stl",
    "Resize an STL model by uniform factor, per-axis scale, or target dimension in mm (e.g. target_x=150 keeps aspect ratio by default). Automatically drops to Z=0 and centers XY.",
    {
      stl_path: z.string().describe("Absolute path to the input .stl file."),
      scale: z.number().positive().optional().describe("Uniform scale factor (e.g. 0.5, 2.0)."),
      scale_x: z.number().positive().optional(),
      scale_y: z.number().positive().optional(),
      scale_z: z.number().positive().optional(),
      target_x: z.number().positive().optional().describe("Target X size in mm."),
      target_y: z.number().positive().optional().describe("Target Y size in mm."),
      target_z: z.number().positive().optional().describe("Target Z height in mm."),
      keep_aspect: z.boolean().optional().default(true),
      drop_to_z0: z.boolean().optional().default(true),
      center_xy: z.boolean().optional().default(true),
      output_path: z.string().optional().describe("Optional output .stl path."),
    },
    async (p) => {
      return jsonText(
        scaleStl(p.stl_path, {
          scale: p.scale,
          scaleX: p.scale_x,
          scaleY: p.scale_y,
          scaleZ: p.scale_z,
          targetX: p.target_x,
          targetY: p.target_y,
          targetZ: p.target_z,
          keepAspect: p.keep_aspect,
          dropToZ0: p.drop_to_z0,
          centerXY: p.center_xy,
          outputPath: p.output_path,
        })
      );
    }
  );

  server.tool(
    "rotate_stl",
    "Rotate an STL model in degrees around X, Y, and/or Z axes and place it flat on Z=0. Optionally auto-finds the best Z rotation to fit the build plate (auto_fit_z).",
    {
      stl_path: z.string().describe("Absolute path to the input .stl file."),
      rx_deg: z.number().optional().default(0).describe("Rotation around X axis in degrees."),
      ry_deg: z.number().optional().default(0).describe("Rotation around Y axis in degrees."),
      rz_deg: z.number().optional().default(0).describe("Rotation around Z axis in degrees."),
      auto_fit_z: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, automatically searches for a Z rotation that fits the model inside the bed (+ brim margin)."),
      bed_x: z.number().positive().optional(),
      bed_y: z.number().positive().optional(),
      bed_z: z.number().positive().optional(),
      brim_margin_mm: z.number().min(0).max(30).optional().default(0),
      drop_to_z0: z.boolean().optional().default(true),
      center_xy: z.boolean().optional().default(true),
      output_path: z.string().optional(),
    },
    async (p) => {
      return jsonText(
        rotateStl(p.stl_path, {
          rxDeg: p.rx_deg,
          ryDeg: p.ry_deg,
          rzDeg: p.rz_deg,
          autoFitZ: p.auto_fit_z,
          bedSize: resolveBedSize(p.bed_x, p.bed_y, p.bed_z),
          brimMarginMm: p.brim_margin_mm,
          dropToZ0: p.drop_to_z0,
          centerXY: p.center_xy,
          outputPath: p.output_path,
        })
      );
    }
  );

  server.tool(
    "cut_stl",
    "Split an STL model into two printable STL parts along a plane perpendicular to X, Y, or Z (by absolute mm position or 0..1 ratio, default 0.5 midpoint).",
    {
      stl_path: z.string().describe("Absolute path to the input .stl file."),
      axis: z.enum(["x", "y", "z"]).describe("Axis perpendicular to the cut plane."),
      position_mm: z.number().optional().describe("Exact cut coordinate in mm."),
      ratio: z.number().min(0.01).max(0.99).optional().default(0.5).describe("Relative cut position (0.5 = exact half)."),
      output_dir: z.string().optional().describe("Output directory for part1 and part2 .stl files."),
      drop_to_z0: z.boolean().optional().default(true),
    },
    async (p) => {
      return jsonText(
        cutStl(p.stl_path, {
          axis: p.axis,
          positionMm: p.position_mm,
          ratio: p.ratio,
          outputDir: p.output_dir,
          dropToZ0: p.drop_to_z0,
        })
      );
    }
  );

  // ---------------------------------------------------------------------------
  // 3. Slicing, Parameter Optimization & Visual Preview
  // ---------------------------------------------------------------------------

  server.tool(
    "slice_model",
    "Slice an STL, OBJ, or 3MF 3D model headlessly using CrealityPrint.exe --cli and return the generated G-code path and print statistics (time, filament, layers). Set async=true for large multi-plate .3mf or high-poly models to avoid client timeouts and poll with get_job_status.",
    {
      input_file: z.string().optional().describe("Absolute path to the input .stl, .obj, or .3mf file."),
      stl_path: z.string().optional().describe("Alias for input_file."),
      input_path: z.string().optional().describe("Alias for input_file."),
      output_dir: z.string().optional(),
      machine_profile: z.string().optional(),
      process_profile: z.string().optional(),
      use_system_default_process: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true and process_profile is omitted, uses the clean system baseline process profile (e.g. '0.20mm Standard') instead of a recently opened user profile."),
      filament_profile: z.string().optional(),
      process_overrides: z
        .record(z.union([z.string(), z.number(), z.boolean()]))
        .optional()
        .describe("Key-value overrides for the process profile (e.g. { layer_height: '0.16', sparse_infill_density: '20%', enable_support: '1' })."),
      plate: z.number().int().min(0).optional().default(0),
      async: z.boolean().optional().default(false).describe("If true, runs in background and returns a job_id immediately (poll with get_job_status)."),
    },
    async (params) => {
      const env = detectCrealityEnvironment();
      const inputFile = resolveModelPath(params);
      const run = () =>
        sliceModel(env, {
          inputFile,
          outputDir: params.output_dir,
          machineProfile: params.machine_profile,
          processProfile: params.process_profile,
          useSystemDefaultProcess: params.use_system_default_process,
          filamentProfile: params.filament_profile,
          processOverrides: params.process_overrides,
          plate: params.plate,
        });
      if (params.async) {
        return jsonText(
          startAsyncJob("slice_model", path.basename(inputFile), async (ctx) => {
            ctx.updateProgress("Slicing model...", 20);
            return run();
          })
        );
      }
      return jsonText(await run());
    }
  );

  server.tool(
    "compare_slice_configs",
    "Optimize print parameters by slicing the same model with multiple override configurations in parallel, returning a ranked side-by-side comparison with exact model vs. support breakdown, print time, and cost. Cleans up temp G-codes by default unless output_dir is given or cleanup_temp=false.",
    {
      input_file: z.string().optional().describe("Absolute path to the 3D model (.stl, .obj, .3mf)."),
      stl_path: z.string().optional().describe("Alias for input_file."),
      input_path: z.string().optional().describe("Alias for input_file."),
      machine_profile: z.string().optional(),
      process_profile: z.string().optional(),
      filament_profile: z.string().optional(),
      goal: z.enum(["balanced", "cost", "filament", "time"]).optional().default("balanced"),
      use_case: z
        .enum(["cosmetic", "functional", "prototype", "miniature"])
        .optional()
        .default("functional")
        .describe("Part category: 'cosmetic'/'miniature' automatically prioritizes surface resolution (layer height) and low support waste in balanced ranking."),
      quality_weight: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Weight (0..1) given to surface resolution & support cleanliness in balanced ranking."),
      output_dir: z.string().optional().describe("Optional persistent output folder for generated G-codes."),
      cleanup_temp: z.boolean().optional().describe("Delete temporary G-codes after analysis (defaults to true when output_dir is omitted)."),
      filament_price_per_kg: z.number().positive().optional().default(20),
      electricity_price_per_kwh: z.number().min(0).optional().default(0.15),
      printer_watts: z.number().positive().optional().default(150),
      currency: z.string().optional().default("USD"),
      async: z.boolean().optional().default(false).describe("If true, runs in background and returns a job_id immediately."),
      variants: z
        .array(
          z.object({
            name: z.string().describe("Label for this variant (e.g. 'Fast 0.24mm', 'Fine 0.16mm')."),
            process_overrides: z.record(z.union([z.string(), z.number(), z.boolean()])),
          })
        )
        .min(1)
        .max(8),
    },
    async (p) => {
      const env = detectCrealityEnvironment();
      const inputFile = resolveModelPath(p);
      const buildOpts = (signal?: AbortSignal, onProgress?: (stage: string, pct: number) => void) => ({
        inputFile,
        machineProfile: p.machine_profile,
        processProfile: p.process_profile,
        filamentProfile: p.filament_profile,
        goal: p.goal,
        useCase: p.use_case,
        qualityWeight: p.quality_weight,
        outputDir: p.output_dir,
        cleanupTemp: p.cleanup_temp,
        filamentPricePerKg: p.filament_price_per_kg,
        electricityPricePerKwh: p.electricity_price_per_kwh,
        printerWatts: p.printer_watts,
        currency: p.currency,
        signal,
        onProgress,
        variants: p.variants.map((v) => ({
          name: v.name,
          processOverrides: v.process_overrides,
        })),
      });
      if (p.async) {
        return jsonText(
          startAsyncJob("compare_slice_configs", `${path.basename(inputFile)} (${p.variants.length} variants)`, async (ctx) =>
            compareSliceConfigs(env, buildOpts(ctx.signal, ctx.updateProgress))
          )
        );
      }
      return jsonText(await compareSliceConfigs(env, buildOpts()));
    }
  );

  server.tool(
    "slice_and_print",
    "End-to-end pipeline: slice a 3D model with CrealityPrint CLI, upload the resulting .gcode to the Creality printer via Moonraker, and optionally start printing (start_print defaults to false for safety).",
    {
      input_file: z.string().optional().describe("Absolute path to the 3D model (.stl, .obj, .3mf)."),
      stl_path: z.string().optional().describe("Alias for input_file."),
      input_path: z.string().optional().describe("Alias for input_file."),
      remote_filename: z.string().optional().describe("Target .gcode filename on the printer."),
      machine_profile: z.string().optional(),
      process_profile: z.string().optional(),
      filament_profile: z.string().optional(),
      process_overrides: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
      start_print: z.boolean().optional().default(false),
      printer_ip: z.string().optional(),
    },
    async (p) => {
      const env = detectCrealityEnvironment();
      const inputFile = resolveModelPath(p);
      const sliceRes = await sliceModel(env, {
        inputFile,
        machineProfile: p.machine_profile,
        processProfile: p.process_profile,
        filamentProfile: p.filament_profile,
        processOverrides: p.process_overrides,
      });
      const gcodePath = sliceRes.generatedFiles.find((f) => f.toLowerCase().endsWith(".gcode"));
      if (!sliceRes.success || !gcodePath) {
        throw new Error(`Slicing failed: ${sliceRes.stderr || sliceRes.stdout}`);
      }
      const target = resolveTarget(p.printer_ip);
      const baseName = path.parse(inputFile).name;
      const remoteName = p.remote_filename || `${baseName}.gcode`;
      const uploadRes = await uploadGcodeFile(target, gcodePath, {
        remoteFilename: remoteName,
        startPrint: p.start_print,
      });
      return jsonText({
        printer_ip: target.ip,
        slice: sliceRes.gcodeSummary,
        upload: uploadRes,
        print_started: p.start_print,
      });
    }
  );

  server.tool(
    "open_in_creality_print",
    "Open an STL, 3MF, or G-code file in the Creality Print GUI on Windows.",
    { file_path: z.string() },
    async ({ file_path }) => {
      const env = detectCrealityEnvironment();
      openInCrealityPrint(env, file_path);
      return jsonText({ opened: true, filePath: file_path });
    }
  );

  server.tool(
    "render_stl_thumbnail",
    "Render a PNG thumbnail preview of an STL file using Creality Print's bundled stl-thumb.exe.",
    {
      stl_path: z.string(),
      output_png_path: z.string().optional(),
      size: z.number().int().min(64).max(2048).optional().default(512),
    },
    async ({ stl_path, output_png_path, size }) => {
      const env = detectCrealityEnvironment();
      return jsonText(renderStlThumbnail(env, stl_path, output_png_path, size));
    }
  );

  // ---------------------------------------------------------------------------
  // 4. Networked Creality Printer Tools (Moonraker + Creality OS WebSocket)
  // ---------------------------------------------------------------------------

  server.tool(
    "get_printer_status",
    "Get live status of the connected Creality printer: Klipper state, nozzle/bed/chamber temperatures, print progress, current layer, position, fan speeds, and active file.",
    { printer_ip: z.string().optional() },
    async ({ printer_ip }) => jsonText(await getPrinterStatus(resolveTarget(printer_ip)))
  );

  server.tool(
    "list_printer_files",
    "List G-code and 3MF files stored on the Creality printer, sorted by most recently modified.",
    {
      printer_ip: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional().default(30),
    },
    async ({ printer_ip, limit }) => {
      const files = await listPrinterFiles(resolveTarget(printer_ip), limit);
      return jsonText({ count: files.length, files });
    }
  );

  server.tool(
    "upload_gcode",
    "Upload a local .gcode or .3mf file to the Creality printer via Moonraker. Optionally start printing immediately.",
    {
      local_file_path: z.string(),
      remote_filename: z.string().optional(),
      start_print: z.boolean().optional().default(false),
      printer_ip: z.string().optional(),
    },
    async ({ local_file_path, remote_filename, start_print, printer_ip }) => {
      return jsonText(
        await uploadGcodeFile(resolveTarget(printer_ip), local_file_path, {
          remoteFilename: remote_filename,
          startPrint: start_print,
        })
      );
    }
  );

  server.tool(
    "control_print",
    "Control a print job on the Creality printer: start a file, pause, resume, or cancel the active print.",
    {
      action: z.enum(["start", "pause", "resume", "cancel"]),
      filename: z.string().optional(),
      printer_ip: z.string().optional(),
    },
    async ({ action, filename, printer_ip }) => {
      return jsonText(await controlPrint(resolveTarget(printer_ip), action, filename));
    }
  );

  server.tool(
    "set_temperatures",
    "Set target temperatures for nozzle (0-300°C) and/or heated bed (0-120°C) on the Creality printer.",
    {
      nozzle_temp: z.number().min(0).max(300).optional(),
      bed_temp: z.number().min(0).max(120).optional(),
      printer_ip: z.string().optional(),
    },
    async ({ nozzle_temp, bed_temp, printer_ip }) => {
      return jsonText(await setTemperatures(resolveTarget(printer_ip), nozzle_temp, bed_temp));
    }
  );

  server.tool(
    "send_gcode",
    "Send a raw G-code command or Klipper macro to the Creality printer (e.g. 'G28', 'M106 S128').",
    {
      script: z.string().min(1),
      printer_ip: z.string().optional(),
    },
    async ({ script, printer_ip }) => {
      return jsonText(await sendGcode(resolveTarget(printer_ip), script));
    }
  );

  server.tool(
    "get_print_history",
    "Retrieve recent print job history from the Creality printer.",
    {
      limit: z.number().int().min(1).max(100).optional().default(20),
      printer_ip: z.string().optional(),
    },
    async ({ limit, printer_ip }) => {
      return jsonText(await getPrintHistory(resolveTarget(printer_ip), limit));
    }
  );

  server.tool(
    "emergency_stop",
    "Immediately trigger Klipper emergency stop (M112) on the Creality printer. Cuts heaters and halts motion.",
    { printer_ip: z.string().optional() },
    async ({ printer_ip }) => jsonText(await emergencyStop(resolveTarget(printer_ip)))
  );

  // ---------------------------------------------------------------------------
  // 5. Block 1: DFM Printability, Auto-Orient & Parameter Recommendations
  // ---------------------------------------------------------------------------

  server.tool(
    "analyze_printability",
    "Pre-flight DFM analysis of an STL: checks bed fit (auto-detecting active machine bed size), bed contact area, overhangs >45°/>55°, height-to-base ratio, and recommends whether supports or brim are needed.",
    {
      stl_path: z.string().describe("Absolute path to the .stl file."),
      bed_x: z.number().positive().optional(),
      bed_y: z.number().positive().optional(),
      bed_z: z.number().positive().optional(),
      use_case: z
        .enum(["cosmetic", "functional", "prototype", "miniature"])
        .optional()
        .default("functional"),
    },
    async ({ stl_path, bed_x, bed_y, bed_z, use_case }) =>
      jsonText(analyzePrintability(stl_path, resolveBedSize(bed_x, bed_y, bed_z), use_case))
  );

  server.tool(
    "auto_orient_stl",
    "Automatically evaluates the 6 cardinal orientations of an STL to maximize bed contact and minimize >55° overhangs, saving the best-oriented STL resting on Z=0. Supports auto_fit_z for bed fitting.",
    {
      stl_path: z.string().describe("Absolute path to the input .stl file."),
      output_path: z.string().optional(),
      auto_fit_z: z.boolean().optional().default(true),
      bed_x: z.number().positive().optional(),
      bed_y: z.number().positive().optional(),
      bed_z: z.number().positive().optional(),
      brim_margin_mm: z.number().min(0).max(30).optional().default(0),
    },
    async ({ stl_path, output_path, auto_fit_z, bed_x, bed_y, bed_z, brim_margin_mm }) =>
      jsonText(
        autoOrientStl(stl_path, output_path, {
          autoFitZ: auto_fit_z,
          bedSize: resolveBedSize(bed_x, bed_y, bed_z),
          brimMarginMm: brim_margin_mm,
        })
      )
  );

  server.tool(
    "suggest_slicer_settings",
    "Analyzes an STL and recommends optimal Creality Print process_overrides (layer height, walls, infill, supports, brim, speeds) for a chosen goal, material, and use_case (cosmetic/functional/prototype/miniature).",
    {
      stl_path: z.string().describe("Absolute path to the .stl file."),
      goal: z.enum(["speed", "balanced", "quality", "strength"]).optional().default("balanced"),
      material: z.enum(["PLA", "PETG", "ABS", "TPU"]).optional().default("PLA"),
      use_case: z
        .enum(["cosmetic", "functional", "prototype", "miniature"])
        .optional()
        .default("functional")
        .describe("Part category: 'cosmetic' uses 3 walls + 10% lightning + tree_slim supports (ideal for helmets/props)."),
      bed_x: z.number().positive().optional(),
      bed_y: z.number().positive().optional(),
      bed_z: z.number().positive().optional(),
    },
    async ({ stl_path, goal, material, use_case, bed_x, bed_y, bed_z }) =>
      jsonText(
        suggestSlicerSettings(stl_path, {
          goal,
          material,
          useCase: use_case,
          bedSize: resolveBedSize(bed_x, bed_y, bed_z),
        })
      )
  );

  // ---------------------------------------------------------------------------
  // 6. Block 2: Multi-Model / Multi-Filament (CFS), Arrange Plate & 3MF
  // ---------------------------------------------------------------------------

  server.tool(
    "arrange_plate",
    "Packs multiple STL models onto the build plate (auto-detected from active machine, default 260x260mm) without overlaps, reporting placements and optionally exporting a combined STL.",
    {
      stl_paths: z.array(z.string()).min(1),
      bed_x: z.number().positive().optional(),
      bed_y: z.number().positive().optional(),
      spacing_mm: z.number().min(0).optional().default(6),
      output_combined_stl: z.string().optional(),
    },
    async ({ stl_paths, bed_x, bed_y, spacing_mm, output_combined_stl }) => {
      const bed = resolveBedSize(bed_x, bed_y);
      return jsonText(
        arrangePlate(stl_paths, {
          bedX: bed.x,
          bedY: bed.y,
          spacingMm: spacing_mm,
          outputCombinedStl: output_combined_stl,
        })
      );
    }
  );

  server.tool(
    "slice_multi_models",
    "Slice multiple 3D models together in a single Creality Print CLI job, with optional multi-filament (CFS) assignment via filament_profiles and filament_ids.",
    {
      input_files: z.array(z.string()).min(1),
      output_dir: z.string().optional(),
      machine_profile: z.string().optional(),
      process_profile: z.string().optional(),
      filament_profiles: z.array(z.string()).optional(),
      filament_ids: z.array(z.number().int().min(1)).optional(),
      allow_multicolor_oneplate: z.boolean().optional().default(false),
      process_overrides: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
      plate: z.number().int().min(0).optional().default(0),
    },
    async (p) => {
      const env = detectCrealityEnvironment();
      return jsonText(
        sliceMultiModels(env, {
          inputFiles: p.input_files,
          outputDir: p.output_dir,
          machineProfile: p.machine_profile,
          processProfile: p.process_profile,
          filamentProfiles: p.filament_profiles,
          filamentIds: p.filament_ids,
          allowMulticolorOnePlate: p.allow_multicolor_oneplate,
          processOverrides: p.process_overrides,
          plate: p.plate,
        })
      );
    }
  );

  server.tool(
    "inspect_3mf",
    "Inspect a .3mf project archive: list internal files, project settings, model settings, and slice metadata.",
    { file_path: z.string().describe("Absolute path to the .3mf file.") },
    async ({ file_path }) => jsonText(inspect3mf(file_path))
  );

  // ---------------------------------------------------------------------------
  // 7. Block 3: Profile CRUD (save_profile & diff_profiles)
  // ---------------------------------------------------------------------------

  server.tool(
    "save_profile",
    "Create or update a custom user profile (process, filament, or machine) directly inside Creality Print's user presets directory so it appears natively in the app.",
    {
      category: z.enum(["machine", "process", "filament"]),
      name: z.string().min(1).describe("Display name for the new/updated user profile."),
      base_profile: z
        .string()
        .optional()
        .describe("Existing profile name or path to inherit settings from."),
      settings: z
        .record(z.unknown())
        .describe("Key-value parameters to set/override in the profile JSON."),
    },
    async ({ category, name, base_profile, settings }) => {
      const env = detectCrealityEnvironment();
      return jsonText(
        saveUserProfile(env, { category, name, baseProfile: base_profile, settings })
      );
    }
  );

  server.tool(
    "diff_profiles",
    "Compare two Creality Print profiles (machine, process, or filament) and list added, removed, and changed parameters.",
    {
      category: z.enum(["machine", "process", "filament"]),
      profile_a: z.string(),
      profile_b: z.string(),
    },
    async ({ category, profile_a, profile_b }) => {
      const env = detectCrealityEnvironment();
      return jsonText(diffProfiles(env, category, profile_a, profile_b));
    }
  );

  // ---------------------------------------------------------------------------
  // 8. Block 4: Mirror/Merge STL + Deep G-code Inspection & Pause Insertion
  // ---------------------------------------------------------------------------

  server.tool(
    "mirror_stl",
    "Mirror an STL model along the X, Y, or Z axis (preserving outward normals) and place it on Z=0.",
    {
      stl_path: z.string(),
      axis: z.enum(["x", "y", "z"]),
      output_path: z.string().optional(),
    },
    async ({ stl_path, axis, output_path }) => jsonText(mirrorStl(stl_path, axis, output_path))
  );

  server.tool(
    "merge_stls",
    "Combine multiple STL files into a single STL with optional X/Y/Z offsets per model.",
    {
      items: z
        .array(
          z.object({
            path: z.string(),
            offset_x: z.number().optional().default(0),
            offset_y: z.number().optional().default(0),
            offset_z: z.number().optional().default(0),
          })
        )
        .min(2),
      output_path: z.string(),
      drop_to_z0: z.boolean().optional().default(true),
    },
    async ({ items, output_path, drop_to_z0 }) =>
      jsonText(
        mergeStls(
          items.map((i) => ({
            path: i.path,
            offsetX: i.offset_x,
            offsetY: i.offset_y,
            offsetZ: i.offset_z,
          })),
          output_path,
          drop_to_z0
        )
      )
  );

  server.tool(
    "inspect_gcode",
    "Deep-inspect a .gcode file: print time, exact model vs. support filament breakdown (by ;TYPE:), support waste %, material + electricity cost estimate, layer count, pauses, and tool changes.",
    {
      gcode_path: z.string(),
      price_per_kg: z.number().positive().optional().describe("Filament spool price per kg (e.g. 22)."),
      electricity_price_per_kwh: z.number().min(0).optional().describe("Electricity price per kWh (e.g. 0.15)."),
      printer_watts: z.number().positive().optional().default(150).describe("Average printer power draw in watts."),
      currency: z.string().optional().default("USD"),
    },
    async ({ gcode_path, price_per_kg, electricity_price_per_kwh, printer_watts, currency }) =>
      jsonText(
        inspectGcode(gcode_path, {
          pricePerKg: price_per_kg,
          electricityPricePerKwh: electricity_price_per_kwh,
          printerWatts: printer_watts,
          currency,
        })
      )
  );

  server.tool(
    "insert_pause_at_layer",
    "Insert a Klipper PAUSE (or M600) command at a specific layer number in a .gcode file (useful for embedding magnets/nuts or manual color swaps).",
    {
      gcode_path: z.string(),
      layer_number: z.number().int().min(1),
      command: z.string().optional().default("PAUSE"),
      message: z.string().optional().describe("Optional M117 display message."),
      output_path: z.string().optional(),
    },
    async ({ gcode_path, layer_number, command, message, output_path }) =>
      jsonText(
        insertPauseAtLayer(gcode_path, layer_number, {
          command,
          message,
          outputPath: output_path,
        })
      )
  );

  // ---------------------------------------------------------------------------
  // 9. Block 5: End-to-End Automation (Auto-Split, Cost Optimization, Batch, 3MF & Camera)
  // ---------------------------------------------------------------------------

  server.tool(
    "auto_split_for_bed",
    "Recursively split an oversized STL into the minimum number of cleanly capped printable STL parts that fit the build plate (auto-detected from active machine, with brim margin and automatic Z-rotation to avoid unnecessary cuts).",
    {
      stl_path: z.string().describe("Absolute path to the oversized .stl file."),
      bed_x: z.number().positive().optional(),
      bed_y: z.number().positive().optional(),
      bed_z: z.number().positive().optional(),
      brim_margin_mm: z.number().min(0).max(30).optional().default(5),
      output_dir: z.string().optional(),
      prefix: z.string().optional().describe("Filename prefix for generated parts."),
      allow_z_rotation: z.boolean().optional().default(true),
      preferred_axis_order: z.array(z.enum(["x", "y", "z"])).optional(),
      max_parts: z.number().int().min(2).max(16).optional().default(8),
    },
    async (p) =>
      jsonText(
        autoSplitForBed(p.stl_path, {
          bedSize: resolveBedSize(p.bed_x, p.bed_y, p.bed_z),
          brimMarginMm: p.brim_margin_mm,
          outputDir: p.output_dir,
          prefix: p.prefix,
          allowZRotation: p.allow_z_rotation,
          preferredAxisOrder: p.preferred_axis_order,
          maxParts: p.max_parts,
        })
      )
  );

  server.tool(
    "estimate_print_cost",
    "Analyze one or more .gcode files (or a directory of .gcode files) and compute exact model vs. support grams, support waste %, total print time, filament cost, and electricity cost.",
    {
      gcode_paths: z
        .array(z.string())
        .min(1)
        .describe("List of .gcode file paths or directories containing .gcode files."),
      filament_price_per_kg: z.number().positive().optional().default(20),
      electricity_price_per_kwh: z.number().min(0).optional().default(0.15),
      printer_watts: z.number().positive().optional().default(150),
      currency: z.string().optional().default("USD"),
    },
    async (p) =>
      jsonText(
        estimatePrintCost(p.gcode_paths, {
          filamentPricePerKg: p.filament_price_per_kg,
          electricityPricePerKwh: p.electricity_price_per_kwh,
          printerWatts: p.printer_watts,
          currency: p.currency,
        })
      )
  );

  server.tool(
    "batch_slice_models",
    "Slice multiple STL/OBJ/3MF models in parallel with CrealityPrint CLI, returning per-part G-code paths, exact model vs. support breakdown, print times, and aggregated project totals. Set async=true to avoid MCP client timeouts.",
    {
      input_files: z.array(z.string()).min(1).describe("List of 3D model paths to slice in parallel."),
      output_dir: z.string().optional(),
      machine_profile: z.string().optional(),
      process_profile: z.string().optional(),
      filament_profile: z.string().optional(),
      process_overrides: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
      concurrency: z.number().int().min(1).max(6).optional().default(4),
      filament_price_per_kg: z.number().positive().optional(),
      electricity_price_per_kwh: z.number().min(0).optional(),
      printer_watts: z.number().positive().optional().default(150),
      currency: z.string().optional().default("USD"),
      async: z.boolean().optional().default(false).describe("If true, runs in background and returns a jobId immediately (poll with get_job_status)."),
    },
    async (p) => {
      const env = detectCrealityEnvironment();
      const run = () =>
        batchSliceModels(env, {
          inputPaths: p.input_files,
          outputDir: p.output_dir,
          machineProfile: p.machine_profile,
          processProfile: p.process_profile,
          filamentProfile: p.filament_profile,
          processOverrides: p.process_overrides,
          concurrency: p.concurrency,
          filamentPricePerKg: p.filament_price_per_kg,
          electricityPricePerKwh: p.electricity_price_per_kwh,
          printerWatts: p.printer_watts,
          currency: p.currency,
        });
      if (p.async) {
        return jsonText(
          startAsyncJob("batch_slice_models", `${p.input_files.length} models`, async (ctx) => {
            ctx.updateProgress(`Batch slicing ${p.input_files.length} models...`, 15);
            return run();
          })
        );
      }
      return jsonText(await run());
    }
  );

  server.tool(
    "optimize_orientation_by_cost",
    "Find the mathematically optimal print orientation of an STL by screening cardinal + tilted angles geometrically, slicing top candidates in parallel with CrealityPrint CLI, and picking the lowest cost/filament/time orientation with exact savings vs. baseline. Recommended: set async=true for large STLs (>150k triangles) and poll with get_job_status.",
    {
      input_file: z.string().optional().describe("Absolute path to the input .stl file."),
      stl_path: z.string().optional().describe("Alias for input_file."),
      input_path: z.string().optional().describe("Alias for input_file."),
      goal: z.enum(["cost", "filament", "time", "balanced"]).optional().default("cost"),
      bed_x: z.number().positive().optional(),
      bed_y: z.number().positive().optional(),
      bed_z: z.number().positive().optional(),
      brim_margin_mm: z.number().min(0).max(30).optional().default(5),
      machine_profile: z.string().optional(),
      process_profile: z.string().optional(),
      filament_profile: z.string().optional(),
      process_overrides: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
      max_candidates: z.number().int().min(2).max(12).optional().default(4),
      concurrency: z.number().int().min(1).max(6).optional().default(4),
      output_stl_path: z.string().optional().describe("Optional path to export the winning oriented .stl."),
      output_gcode_path: z.string().optional().describe("Optional path to export the winning .gcode."),
      filament_price_per_kg: z.number().positive().optional().default(20),
      electricity_price_per_kwh: z.number().min(0).optional().default(0.15),
      printer_watts: z.number().positive().optional().default(150),
      currency: z.string().optional().default("USD"),
      async: z.boolean().optional().default(false).describe("If true, runs in background and returns a job_id immediately (poll with get_job_status)."),
    },
    async (p) => {
      const env = detectCrealityEnvironment();
      const inputFile = resolveModelPath(p);
      const bed = resolveBedSize(p.bed_x, p.bed_y, p.bed_z);
      const buildOpts = (signal?: AbortSignal, onProgress?: (stage: string, pct: number) => void) => ({
        inputFile,
        goal: p.goal,
        bedSize: bed,
        brimMarginMm: p.brim_margin_mm,
        machineProfile: p.machine_profile,
        processProfile: p.process_profile,
        filamentProfile: p.filament_profile,
        processOverrides: p.process_overrides,
        maxCandidates: p.max_candidates,
        concurrency: p.concurrency,
        outputStlPath: p.output_stl_path,
        outputGcodePath: p.output_gcode_path,
        filamentPricePerKg: p.filament_price_per_kg,
        electricityPricePerKwh: p.electricity_price_per_kwh,
        printerWatts: p.printer_watts,
        currency: p.currency,
        signal,
        onProgress,
      });
      if (p.async) {
        return jsonText(
          startAsyncJob("optimize_orientation_by_cost", path.basename(inputFile), async (ctx) =>
            optimizeOrientationByCost(env, buildOpts(ctx.signal, ctx.updateProgress))
          )
        );
      }
      return jsonText(await optimizeOrientationByCost(env, buildOpts()));
    }
  );

  server.tool(
    "create_3mf_project",
    "Package one or more STL models into a native Creality Print 7 multi-plate .3mf project file with embedded machine, process, and filament profiles so it opens ready-to-slice in Creality Print.",
    {
      output_path: z.string().describe("Absolute path for the generated .3mf project file."),
      models: z
        .array(
          z.object({
            stl_path: z.string(),
            name: z.string().optional(),
            plate: z.number().int().min(1).optional(),
            extruder: z.number().int().min(1).optional(),
            rx_deg: z.number().optional(),
            ry_deg: z.number().optional(),
            rz_deg: z.number().optional(),
            offset_x: z.number().optional(),
            offset_y: z.number().optional(),
          })
        )
        .min(1),
      one_per_plate: z.boolean().optional().default(true),
      bed_x: z.number().positive().optional(),
      bed_y: z.number().positive().optional(),
      bed_z: z.number().positive().optional(),
      machine_profile: z.string().optional(),
      process_profile: z.string().optional(),
      filament_profile: z.string().optional(),
      process_overrides: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
      project_title: z.string().optional(),
    },
    async (p) => {
      const env = detectCrealityEnvironment();
      return jsonText(
        create3mfProject(env, {
          outputPath: p.output_path,
          models: p.models.map((m) => ({
            stlPath: m.stl_path,
            name: m.name,
            plate: m.plate,
            extruder: m.extruder,
            rxDeg: m.rx_deg,
            ryDeg: m.ry_deg,
            rzDeg: m.rz_deg,
            offsetX: m.offset_x,
            offsetY: m.offset_y,
          })),
          onePerPlate: p.one_per_plate,
          bedSize: resolveBedSize(p.bed_x, p.bed_y, p.bed_z),
          machineProfile: p.machine_profile,
          processProfile: p.process_profile,
          filamentProfile: p.filament_profile,
          processOverrides: p.process_overrides,
          projectTitle: p.project_title,
        })
      );
    }
  );

  server.tool(
    "get_printer_snapshot",
    "Capture a live camera snapshot from the Creality printer (supports HTTP JPEG, MJPEG streams, and SPARKX i7 / K2 WebRTC streams), saves it to disk, and returns the image.",
    {
      output_path: z.string().optional().describe("Optional path to save the snapshot .jpg/.png."),
      printer_ip: z.string().optional(),
    },
    async ({ output_path, printer_ip }) => {
      const snap = await getPrinterSnapshot(resolveTarget(printer_ip), {
        outputPath: output_path,
      });
      const { base64, ...meta } = snap;
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(meta, null, 2) },
          { type: "image" as const, data: base64, mimeType: snap.mimeType },
        ],
      };
    }
  );

  server.tool(
    "batch_upload_gcodes",
    "Upload multiple .gcode files (or an entire folder of .gcode files) to the Creality printer via Moonraker, with optional remote subfolder and optional auto-start of the first file.",
    {
      paths: z.array(z.string()).min(1).describe("List of local .gcode files or directories containing .gcode files."),
      remote_subdir: z.string().optional().describe("Optional subfolder inside printer's gcodes/ directory (e.g. 'mecha_helmet')."),
      start_first: z.boolean().optional().default(false),
      printer_ip: z.string().optional(),
    },
    async ({ paths, remote_subdir, start_first, printer_ip }) =>
      jsonText(
        await batchUploadGcodes(resolveTarget(printer_ip), {
          paths,
          remoteSubdir: remote_subdir,
          startFirst: start_first,
        })
      )
  );

  // ---------------------------------------------------------------------------
  // 10. Block 6: Async Job Management & Temp Cleanup (v1.4.0)
  // ---------------------------------------------------------------------------

  server.tool(
    "get_job_status",
    "Poll the status, progress, elapsed time, and final result of an asynchronous MCP job started with async=true (e.g. optimize_orientation_by_cost, batch_slice_models, compare_slice_configs, slice_model).",
    {
      job_id: z.string().optional().describe("Job ID returned when starting an async tool."),
      id: z.string().optional().describe("Alias for job_id."),
    },
    async ({ job_id, id }) => {
      const targetId = job_id?.trim() || id?.trim();
      if (!targetId) throw new Error("Missing job_id.");
      return jsonText(getJobStatus(targetId));
    }
  );

  server.tool(
    "list_jobs",
    "List recent and currently running asynchronous MCP jobs along with global CrealityPrint.exe concurrency slot usage.",
    {
      limit: z.number().int().min(1).max(50).optional().default(20),
    },
    async ({ limit }) => jsonText(listJobs(limit))
  );

  server.tool(
    "cancel_job",
    "Cancel a running asynchronous MCP job and terminate its active CrealityPrint.exe child processes.",
    {
      job_id: z.string().optional().describe("Job ID to cancel."),
      id: z.string().optional().describe("Alias for job_id."),
    },
    async ({ job_id, id }) => {
      const targetId = job_id?.trim() || id?.trim();
      if (!targetId) throw new Error("Missing job_id.");
      return jsonText(cancelJob(targetId));
    }
  );

  server.tool(
    "cleanup_temp_artifacts",
    "Inspect or clean up temporary creality_mcp_* and creality_snapshot_* folders accumulated in the OS temp directory, reporting freed disk space in MB.",
    {
      older_than_minutes: z.number().min(0).optional().default(0).describe("Only delete temp folders older than N minutes (default 0 = all)."),
      dry_run: z.boolean().optional().default(false).describe("If true, lists matching temp folders and size without deleting."),
    },
    async ({ older_than_minutes, dry_run }) =>
      jsonText(
        cleanupTempArtifacts({
          olderThanMinutes: older_than_minutes,
          dryRun: dry_run,
        })
      )
  );

  server.tool(
    "optimize_project_pipeline",
    "End-to-end single-call orchestrator: inspects an STL against the active printer bed, auto-splits oversized models cleanly, empirically benchmarks & tunes process parameters (auto_tune_profile) with automatic baseline comparison vs. system default (include_baseline), optionally saves the winning profile natively in Creality Print (save_profile_name), optimizes orientation per part (memory-safe & sequential), packages a native multi-plate .3mf project, generates thumbnails, and returns full cost & support metrics. Use print_mode=quality for surface/structure, print_mode=production for minimum print time, or print_mode=both to generate calidad/ and produccion/ packages in one run. Defaults to async=true (poll with get_job_status).",
    {
      stl_path: z.string().optional().describe("Absolute path to the input .stl file."),
      input_file: z.string().optional().describe("Alias for stl_path."),
      input_path: z.string().optional().describe("Alias for stl_path."),
      output_dir: z.string().describe("Output folder for parts, oriented STLs, G-codes, thumbnails, and final .3mf."),
      use_case: z.enum(["cosmetic", "functional", "prototype", "miniature"]).optional(),
      goal: z.enum(["balanced", "cost", "filament", "time"]).optional(),
      print_mode: z
        .enum(["quality", "production", "both"])
        .optional()
        .describe("quality: prioriza acabado y estructura. production: prioriza tiempo de impresion. both: genera ambas versiones en subcarpetas calidad/ y produccion/."),
      quality_weight: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Weight (0..1) given to surface resolution & support cleanliness during auto_tune_profile."),
      material: z.enum(["PLA", "PETG", "ABS", "TPU"]).optional().default("PLA"),
      bed_x: z.number().positive().optional(),
      bed_y: z.number().positive().optional(),
      bed_z: z.number().positive().optional(),
      brim_margin_mm: z.number().min(0).max(30).optional().default(5),
      ensure_brim_mm: z
        .number()
        .min(0)
        .max(20)
        .optional()
        .describe("Force an outer brim width in mm (defaults to brim_margin_mm when > 0)."),
      machine_profile: z.string().optional(),
      process_profile: z.string().optional(),
      filament_profile: z.string().optional(),
      process_overrides: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
      auto_tune_profile: z
        .boolean()
        .optional()
        .describe("Empirically slice & rank multiple parameter variants on the lightest part before orienting all parts (defaults to true when no process_profile or process_overrides are passed)."),
      tune_variants: z
        .array(
          z.object({
            name: z.string(),
            process_overrides: z.record(z.union([z.string(), z.number(), z.boolean()])),
          })
        )
        .optional()
        .describe("Optional custom variants to benchmark when auto_tune_profile=true."),
      include_baseline: z
        .boolean()
        .optional()
        .default(true)
        .describe("Automatically slice the clean system default process profile (e.g. '0.20mm Standard') to return exact baseline grams, time, cost, and deltas vs. the winning profile."),
      save_profile_name: z
        .string()
        .optional()
        .describe("Optional display name to persist the winning tuned process profile natively inside Creality Print (e.g. 'Mecha Helmet AutoOpt @SPARKX i7') and embed it by name in the .3mf."),
      max_candidates: z.number().int().min(2).max(12).optional().default(4),
      verify_3mf: z.boolean().optional().default(false).describe("If true, also slices the generated .3mf across all plates to verify parity."),
      filament_price_per_kg: z.number().positive().optional().default(20),
      electricity_price_per_kwh: z.number().min(0).optional().default(0.15),
      printer_watts: z.number().positive().optional().default(150),
      currency: z.string().optional().default("USD"),
      async: z.boolean().optional().default(true).describe("Defaults to true so long multi-part runs never hit client timeouts; poll with get_job_status."),
    },
    async (p) => {
      const env = detectCrealityEnvironment();
      const stlPath = resolveModelPath(p);
      const bed = resolveBedSize(p.bed_x, p.bed_y, p.bed_z);
      const buildOpts = (signal?: AbortSignal, onProgress?: (stage: string, pct: number) => void) => ({
        inputFile: stlPath,
        outputDir: p.output_dir,
        bedSize: bed,
        brimMarginMm: p.brim_margin_mm,
        ensureBrimMm: p.ensure_brim_mm,
        useCase: p.use_case,
        goal: p.goal,
        qualityWeight: p.quality_weight,
        material: p.material,
        machineProfile: p.machine_profile,
        processProfile: p.process_profile,
        filamentProfile: p.filament_profile,
        processOverrides: p.process_overrides,
        autoTuneProfile: p.auto_tune_profile,
        tuneVariants: p.tune_variants?.map((v) => ({
          name: v.name,
          processOverrides: v.process_overrides,
        })),
        includeBaseline: p.include_baseline,
        printMode: p.print_mode,
        saveProfileName: p.save_profile_name,
        maxCandidates: p.max_candidates,
        verify3mf: p.verify_3mf,
        filamentPricePerKg: p.filament_price_per_kg,
        electricityPricePerKwh: p.electricity_price_per_kwh,
        printerWatts: p.printer_watts,
        currency: p.currency,
        signal,
        onProgress,
      });
      if (p.async) {
        return jsonText(
          startAsyncJob("optimize_project_pipeline", path.basename(stlPath), async (ctx) =>
            optimizeProjectPipeline(env, buildOpts(ctx.signal, ctx.updateProgress))
          )
        );
      }
      return jsonText(await optimizeProjectPipeline(env, buildOpts()));
    }
  );

  return server;
}

async function startHttpServer(port: number) {
  const authToken = process.env.MCP_AUTH_TOKEN?.trim();

  const httpServer = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, mcp-session-id");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, server: "creality-print-mcp", transport: "streamable-http" }));
      return;
    }

    if (authToken) {
      const header = req.headers.authorization || "";
      if (header !== `Bearer ${authToken}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
    }

    if (!req.url?.startsWith("/mcp")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Use /mcp endpoint for MCP Streamable HTTP" }));
      return;
    }

    try {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // stateless mode for ChatGPT / remote connectors
      });
      const mcpServer = createCrealityMcpServer();
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
      res.on("close", () => {
        transport.close().catch(() => {});
        mcpServer.close().catch(() => {});
      });
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(err) }));
      }
    }
  });

  httpServer.listen(port, "127.0.0.1", () => {
    console.error(`creality-print-mcp Streamable HTTP listening on http://127.0.0.1:${port}/mcp`);
  });
}

async function main() {
  // Defensive process lifecycle handlers to avoid silent crashes or orphaned CrealityPrint.exe children
  process.on("uncaughtException", (err) => {
    console.error("creality-print-mcp uncaughtException:", err);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("creality-print-mcp unhandledRejection:", reason);
  });
  const shutdown = () => {
    killAllTrackedChildren();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const args = process.argv.slice(2);
  const useHttp = args.includes("--http") || process.env.MCP_TRANSPORT === "http";

  if (useHttp) {
    const portIdx = args.indexOf("--port");
    const portArg = portIdx !== -1 ? Number(args[portIdx + 1]) : undefined;
    const port = portArg || Number(process.env.MCP_PORT) || 3847;
    await startHttpServer(port);
    return;
  }

  const server = createCrealityMcpServer();
  const transport = new StdioServerTransport();
  process.stdin.on("close", () => {
    killAllTrackedChildren();
  });
  await server.connect(transport);
}

main().catch((err) => {
  console.error("creality-print-mcp fatal error:", err);
  process.exit(1);
});
