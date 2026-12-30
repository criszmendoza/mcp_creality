import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { type CrealityEnvironment, resolveProfilePath } from "./config.js";
import {
  computeBounds,
  dropToZ0AndCenter,
  readStl,
  rotateTriangles,
  type Triangle,
} from "./geometry.js";

export interface PlateModelSpec {
  stlPath: string;
  name?: string;
  plate?: number; // 1-based plate index (defaults to 1 or auto-increment if onePerPlate)
  extruder?: number; // 1-based filament slot
  rxDeg?: number;
  ryDeg?: number;
  rzDeg?: number;
  offsetX?: number; // offset relative to plate center in mm
  offsetY?: number;
}

export interface Create3mfOptions {
  outputPath: string;
  models: PlateModelSpec[];
  onePerPlate?: boolean; // default true: each model gets its own plate unless plate is specified
  bedSize?: { x: number; y: number; z: number };
  machineProfile?: string;
  processProfile?: string;
  filamentProfile?: string;
  processOverrides?: Record<string, string | number | boolean>;
  projectTitle?: string;
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function makeUuid(): string {
  return crypto.randomUUID();
}

/**
 * Resolve inheritance chain of a Creality Print / OrcaSlicer JSON profile so
 * Metadata/project_settings.config has concrete settings.
 */
function loadFlattenedProfile(
  env: CrealityEnvironment,
  category: "machine" | "process" | "filament",
  nameOrPath: string,
  visited = new Set<string>()
): Record<string, unknown> {
  const resolved = resolveProfilePath(env, category, nameOrPath);
  if (!resolved || visited.has(resolved)) return {};
  visited.add(resolved);
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(fs.readFileSync(resolved, "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
  const inherits = typeof json.inherits === "string" ? json.inherits.trim() : "";
  if (inherits) {
    const parent = loadFlattenedProfile(env, category, inherits, visited);
    return { ...parent, ...json };
  }
  return json;
}

/**
 * Build a deduplicated 3MF mesh XML for a single STL object file.
 * Deduplicating vertices reduces XML size by ~5-6x for typical high-poly STLs.
 */
function buildObjectModelXml(objectId: number, triangles: Triangle[]): string {
  const vertMap = new Map<string, number>();
  const vertChunks: string[] = [];
  const triChunks: string[] = [];
  let nextVertId = 0;

  const getVertId = (x: number, y: number, z: number): number => {
    // Round to 4 decimals (0.1 micron) for fast exact deduplication
    const rx = Math.round(x * 10000);
    const ry = Math.round(y * 10000);
    const rz = Math.round(z * 10000);
    const key = `${rx},${ry},${rz}`;
    const existing = vertMap.get(key);
    if (existing !== undefined) return existing;
    const id = nextVertId++;
    vertMap.set(key, id);
    vertChunks.push(
      `     <vertex x="${(rx / 10000).toString()}" y="${(ry / 10000).toString()}" z="${(rz / 10000).toString()}"/>`
    );
    return id;
  };

  for (let i = 0; i < triangles.length; i++) {
    const [a, b, c] = triangles[i];
    const v1 = getVertId(a[0], a[1], a[2]);
    const v2 = getVertId(b[0], b[1], b[2]);
    const v3 = getVertId(c[0], c[1], c[2]);
    if (v1 === v2 || v2 === v3 || v1 === v3) continue;
    triChunks.push(`     <triangle v1="${v1}" v2="${v2}" v3="${v3}"/>`);
  }

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">`,
    ` <resources>`,
    `  <object id="${objectId}" p:UUID="${makeUuid()}" type="model">`,
    `   <mesh>`,
    `    <vertices>`,
    vertChunks.join("\n"),
    `    </vertices>`,
    `    <triangles>`,
    triChunks.join("\n"),
    `    </triangles>`,
    `   </mesh>`,
    `  </object>`,
    ` </resources>`,
    `</model>`,
  ].join("\n");
}

export function create3mfProject(
  env: CrealityEnvironment,
  options: Create3mfOptions
): {
  outputPath: string;
  sizeBytes: number;
  plateCount: number;
  plates: Array<{
    plateId: number;
    objects: Array<{
      name: string;
      sourceStl: string;
      triangleCount: number;
      sizeMm: { x: number; y: number; z: number };
      centerMm: { x: number; y: number; z: number };
    }>;
  }>;
  profilesEmbedded: {
    machine?: string;
    process?: string;
    filament?: string;
  };
} {
  if (!options.models || options.models.length === 0) {
    throw new Error("At least one model must be provided to create_3mf_project.");
  }

  const outPath = path.resolve(options.outputPath);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const bedSize = options.bedSize ?? { x: 260, y: 260, z: 260 };
  const onePerPlate = options.onePerPlate ?? true;
  const plateStrideX = Math.round(bedSize.x * 1.2); // Creality Print / OrcaSlicer 2-column plate grid (1.2x bed)
  const plateStrideY = Math.round(bedSize.y * 1.2);

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "creality_mcp_3mf_"));
  try {
    fs.mkdirSync(path.join(stageDir, "_rels"), { recursive: true });
    fs.mkdirSync(path.join(stageDir, "3D", "_rels"), { recursive: true });
    fs.mkdirSync(path.join(stageDir, "3D", "Objects"), { recursive: true });
    fs.mkdirSync(path.join(stageDir, "Metadata"), { recursive: true });

    // Prepare each model object
    interface PreparedObj {
      wrapperId: number;
      meshId: number;
      identifyId: number;
      plateId: number;
      extruder: number;
      name: string;
      sourceStl: string;
      objFileRel: string; // /3D/Objects/object_N.model
      triangleCount: number;
      sizeMm: { x: number; y: number; z: number };
      placeX: number;
      placeY: number;
      placeZ: number;
    }

    const prepared: PreparedObj[] = [];
    let nextId = 1;

    for (let i = 0; i < options.models.length; i++) {
      const spec = options.models[i];
      const absStl = path.resolve(spec.stlPath);
      if (!fs.existsSync(absStl)) {
        throw new Error(`STL file not found: ${absStl}`);
      }
      let { triangles } = readStl(absStl);
      if (spec.rxDeg || spec.ryDeg || spec.rzDeg) {
        triangles = rotateTriangles(triangles, spec.rxDeg ?? 0, spec.ryDeg ?? 0, spec.rzDeg ?? 0);
      }
      // Center around (0,0) in XY and center Z around 0 for component mesh, so build transform places bottom at Z=0
      const centeredZ0 = dropToZ0AndCenter(triangles, true);
      const b = computeBounds(centeredZ0);
      const halfZ = b.size.z / 2;
      // Shift mesh Z by -halfZ so local mesh is centered around (0,0,0) (Bambu/Creality convention)
      const localTris: Triangle[] = centeredZ0.map(([v1, v2, v3]) => [
        [v1[0], v1[1], v1[2] - halfZ],
        [v2[0], v2[1], v2[2] - halfZ],
        [v3[0], v3[1], v3[2] - halfZ],
      ]);

      const meshId = nextId++;
      const wrapperId = nextId++;
      const plateId = spec.plate ?? (onePerPlate ? i + 1 : 1);
      const name = spec.name || path.parse(absStl).name;
      const objRel = `/3D/Objects/object_${meshId}.model`;

      // Write object mesh file
      const objXml = buildObjectModelXml(meshId, localTris);
      fs.writeFileSync(path.join(stageDir, "3D", "Objects", `object_${meshId}.model`), objXml, "utf8");

      // Compute plate grid placement (Creality Print 7 arranges plates in a 2-column grid growing toward -Y)
      const plateIdx = Math.max(0, plateId - 1);
      const col = plateIdx % 2;
      const row = Math.floor(plateIdx / 2);
      const placeX = bedSize.x / 2 + col * plateStrideX + (spec.offsetX ?? 0);
      const placeY = bedSize.y / 2 - row * plateStrideY + (spec.offsetY ?? 0);
      const placeZ = halfZ;

      prepared.push({
        wrapperId,
        meshId,
        identifyId: 100 + i * 10,
        plateId,
        extruder: spec.extruder ?? 1,
        name,
        sourceStl: absStl,
        objFileRel: objRel,
        triangleCount: localTris.length,
        sizeMm: b.size,
        placeX: Math.round(placeX * 1000) / 1000,
        placeY: Math.round(placeY * 1000) / 1000,
        placeZ: Math.round(placeZ * 1000) / 1000,
      });
    }

    // 1. [Content_Types].xml
    fs.writeFileSync(
      path.join(stageDir, "[Content_Types].xml"),
      [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`,
        ` <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`,
        ` <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>`,
        ` <Default Extension="png" ContentType="image/png"/>`,
        ` <Default Extension="gcode" ContentType="text/x.gcode"/>`,
        `</Types>`,
      ].join("\n"),
      "utf8"
    );

    // 2. _rels/.rels
    fs.writeFileSync(
      path.join(stageDir, "_rels", ".rels"),
      [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
        ` <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>`,
        `</Relationships>`,
      ].join("\n"),
      "utf8"
    );

    // 3. 3D/_rels/3dmodel.model.rels
    const objRels = prepared.map(
      (p, idx) =>
        ` <Relationship Target="${p.objFileRel}" Id="rel-${idx + 1}" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>`
    );
    fs.writeFileSync(
      path.join(stageDir, "3D", "_rels", "3dmodel.model.rels"),
      [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
        ...objRels,
        `</Relationships>`,
      ].join("\n"),
      "utf8"
    );

    // 4. 3D/3dmodel.model
    const resourcesXml = prepared
      .map(
        (p) =>
          [
            `  <object id="${p.wrapperId}" p:UUID="${makeUuid()}" type="model">`,
            `   <components>`,
            `    <component p:path="${p.objFileRel}" objectid="${p.meshId}" p:UUID="${makeUuid()}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>`,
            `   </components>`,
            `  </object>`,
          ].join("\n")
      )
      .join("\n");

    const buildXml = prepared
      .map(
        (p) =>
          `  <item objectid="${p.wrapperId}" p:UUID="${makeUuid()}" transform="1 0 0 0 1 0 0 0 1 ${p.placeX} ${p.placeY} ${p.placeZ}" printable="1"/>`
      )
      .join("\n");

    const today = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(
      path.join(stageDir, "3D", "3dmodel.model"),
      [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021">`,
        ` <metadata name="Application">Creality_Print V${env.configVersion || "7.3.3.6461"}</metadata>`,
        ` <metadata name="BambuStudio:3mfVersion">1</metadata>`,
        ` <metadata name="CreationDate">${today}</metadata>`,
        ` <metadata name="Title">${xmlEscape(options.projectTitle || path.parse(outPath).name)}</metadata>`,
        ` <resources>`,
        resourcesXml,
        ` </resources>`,
        ` <build p:UUID="${makeUuid()}">`,
        buildXml,
        ` </build>`,
        `</model>`,
      ].join("\n"),
      "utf8"
    );

    // 5. Metadata/model_settings.config (plates + object names + extruders)
    const platesMap = new Map<number, PreparedObj[]>();
    for (const p of prepared) {
      const list = platesMap.get(p.plateId) ?? [];
      list.push(p);
      platesMap.set(p.plateId, list);
    }
    const sortedPlateIds = [...platesMap.keys()].sort((a, b) => a - b);

    const objectMetaXml = prepared
      .map(
        (p, idx) =>
          [
            `  <object id="${p.wrapperId}">`,
            `    <metadata key="name" value="${xmlEscape(p.name)}"/>`,
            `    <metadata key="extruder" value="${p.extruder}"/>`,
            `    <metadata face_count="${p.triangleCount}"/>`,
            `    <part id="${p.meshId}" subtype="normal_part">`,
            `      <metadata key="name" value="${xmlEscape(p.name)}"/>`,
            `      <metadata key="matrix" value="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>`,
            `      <metadata key="source_object_id" value="${idx}"/>`,
            `      <metadata key="source_volume_id" value="0"/>`,
            `      <mesh_stat face_count="${p.triangleCount}" edges_fixed="0" degenerate_facets="0" facets_removed="0" facets_reversed="0" backwards_edges="0"/>`,
            `    </part>`,
            `  </object>`,
          ].join("\n")
      )
      .join("\n");

    const platesMetaXml = sortedPlateIds
      .map((plateId) => {
        const objs = platesMap.get(plateId)!;
        const plateName = objs.length === 1 ? objs[0].name : `Plate ${plateId}`;
        const instances = objs
          .map(
            (o) =>
              [
                `    <model_instance>`,
                `      <metadata key="object_id" value="${o.wrapperId}"/>`,
                `      <metadata key="instance_id" value="0"/>`,
                `      <metadata key="identify_id" value="${o.identifyId}"/>`,
                `    </model_instance>`,
              ].join("\n")
          )
          .join("\n");
        return [
          `  <plate>`,
          `    <metadata key="plater_id" value="${plateId}"/>`,
          `    <metadata key="plater_name" value="${xmlEscape(plateName)}"/>`,
          `    <metadata key="locked" value="false"/>`,
          instances,
          `  </plate>`,
        ].join("\n");
      })
      .join("\n");

    const assembleItemsXml = prepared
      .map(
        (p) =>
          `   <assemble_item object_id="${p.wrapperId}" instance_id="0" transform="1 0 0 0 1 0 0 0 1 ${p.placeX} ${p.placeY} ${p.placeZ}" offset="0 0 0"/>`
      )
      .join("\n");

    fs.writeFileSync(
      path.join(stageDir, "Metadata", "model_settings.config"),
      [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<config>`,
        objectMetaXml,
        platesMetaXml,
        `  <assemble>`,
        assembleItemsXml,
        `  </assemble>`,
        `</config>`,
      ].join("\n"),
      "utf8"
    );

    // 6. Metadata/project_settings.config (embed machine + process + filament + overrides)
    const machineName = options.machineProfile || env.activePresets.machine;
    const processName = options.processProfile || env.activePresets.process;
    const filamentName = options.filamentProfile || env.activePresets.filaments?.[0];

    const mergedSettings: Record<string, unknown> = {};
    if (machineName) {
      Object.assign(mergedSettings, loadFlattenedProfile(env, "machine", machineName));
    }
    if (filamentName) {
      Object.assign(mergedSettings, loadFlattenedProfile(env, "filament", filamentName));
    }
    if (processName) {
      Object.assign(mergedSettings, loadFlattenedProfile(env, "process", processName));
    }
    if (options.processOverrides) {
      for (const [k, v] of Object.entries(options.processOverrides)) {
        mergedSettings[k] = typeof v === "boolean" ? (v ? "1" : "0") : String(v);
      }
    }
    // Remove metadata-only fields from profile JSONs and set preset IDs
    delete mergedSettings.type;
    delete mergedSettings.from;
    delete mergedSettings.instantiation;
    delete mergedSettings.name;
    delete mergedSettings.inherits;
    if (machineName) mergedSettings.printer_settings_id = machineName;
    if (processName) mergedSettings.print_settings_id = processName;
    if (filamentName) mergedSettings.filament_settings_id = [filamentName];

    fs.writeFileSync(
      path.join(stageDir, "Metadata", "project_settings.config"),
      JSON.stringify(mergedSettings, null, 4),
      "utf8"
    );

    // 7. Zip stageDir into .3mf using .NET ZipFile (fast, native, forward-slash ZIP paths)
    if (fs.existsSync(outPath)) {
      fs.unlinkSync(outPath);
    }
    const psZip = `
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$src = '${stageDir.replace(/'/g, "''")}'
$dst = '${outPath.replace(/'/g, "''")}'
$zip = [System.IO.Compression.ZipFile]::Open($dst, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  Get-ChildItem -Path $src -Recurse -File | ForEach-Object {
    $entryName = $_.FullName.Substring($src.Length + 1).Replace('\\', '/')
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $entryName, [System.IO.Compression.CompressionLevel]::Fastest) | Out-Null
  }
} finally {
  $zip.Dispose()
}
`;
    const zipRes = spawnSync("powershell", ["-NoProfile", "-Command", psZip], {
      encoding: "utf8",
      timeout: 120_000,
      windowsHide: true,
    });
    if (zipRes.status !== 0 || !fs.existsSync(outPath)) {
      throw new Error(`Failed to package .3mf archive: ${zipRes.stderr || zipRes.stdout}`);
    }

    const sizeBytes = fs.statSync(outPath).size;
    return {
      outputPath: outPath,
      sizeBytes,
      plateCount: sortedPlateIds.length,
      plates: sortedPlateIds.map((plateId) => ({
        plateId,
        objects: platesMap.get(plateId)!.map((o) => ({
          name: o.name,
          sourceStl: o.sourceStl,
          triangleCount: o.triangleCount,
          sizeMm: o.sizeMm,
          centerMm: { x: o.placeX, y: o.placeY, z: o.placeZ },
        })),
      })),
      profilesEmbedded: {
        machine: machineName,
        process: processName,
        filament: filamentName,
      },
    };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}
