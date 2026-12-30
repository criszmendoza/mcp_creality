import fs from "node:fs";
import path from "node:path";

export type ProfileCategory = "machine" | "process" | "filament";

export interface RegisteredPrinter {
  group: string;
  address: string;
  model: string;
  name: string;
  mac: string;
  connectType: number;
  moonrakerPort: number;
  fluiddPort: number;
  videoPort: number;
}

export interface ActivePresets {
  machine?: string;
  process?: string;
  filaments?: string[];
}

export interface CrealityEnvironment {
  installDir: string | null;
  exePath: string | null;
  stlThumbPath: string | null;
  dataDir: string | null;
  configVersion: string | null;
  presetFolder: string | null;
  activePresets: ActivePresets;
  printers: RegisteredPrinter[];
  defaultPrinterIp: string | null;
  moonrakerPort: number;
  wsPort: number;
}

export interface ProfileEntry {
  name: string;
  category: ProfileCategory;
  source: "user" | "system";
  vendor: string;
  path: string;
}

function compareSemverLike(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

export function findCrealityInstallDir(): string | null {
  if (process.env.CREALITY_PRINT_EXE) {
    const dir = path.dirname(process.env.CREALITY_PRINT_EXE);
    if (fs.existsSync(process.env.CREALITY_PRINT_EXE)) return dir;
  }

  const programFiles = [
    process.env.ProgramFiles || "C:\\Program Files",
    process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
  ];

  const candidates: { dir: string; version: string }[] = [];

  for (const base of programFiles) {
    const crealityRoot = path.join(base, "Creality");
    if (!fs.existsSync(crealityRoot)) continue;
    for (const entry of fs.readdirSync(crealityRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(crealityRoot, entry.name);
      const exe = path.join(full, "CrealityPrint.exe");
      if (fs.existsSync(exe)) {
        const match = entry.name.match(/(\d+(?:\.\d+)*)/);
        candidates.push({ dir: full, version: match ? match[1] : "0" });
      }
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => compareSemverLike(b.version, a.version));
  return candidates[0].dir;
}

export function findCrealityDataDir(): string | null {
  if (process.env.CREALITY_DATA_DIR && fs.existsSync(process.env.CREALITY_DATA_DIR)) {
    return process.env.CREALITY_DATA_DIR;
  }

  const appData = process.env.APPDATA;
  if (!appData) return null;

  const root = path.join(appData, "Creality", "Creality Print");
  if (!fs.existsSync(root)) return null;

  const versions = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d+(?:\.\d+)*$/.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => compareSemverLike(b, a));

  if (versions.length === 0) return null;
  return path.join(root, versions[0]);
}

export function parseCrealityConf(dataDir: string): Record<string, unknown> | null {
  const confPath = path.join(dataDir, "Creality.conf");
  if (!fs.existsSync(confPath)) return null;
  try {
    const raw = fs.readFileSync(confPath, "utf8");
    const cleaned = raw.replace(/\r?\n# MD5 checksum.*$/s, "").trim();
    return JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseDeviceInfo(dataDir: string): RegisteredPrinter[] {
  const infoPath = path.join(dataDir, "deviceInfo.json");
  if (!fs.existsSync(infoPath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(infoPath, "utf8")) as {
      groups?: Array<{
        group?: string;
        list?: Array<Record<string, unknown>>;
      }>;
    };
    const printers: RegisteredPrinter[] = [];
    for (const group of raw.groups ?? []) {
      for (const item of group.list ?? []) {
        const address = String(item.address ?? "").trim();
        if (!address) continue;
        printers.push({
          group: group.group ?? "Default",
          address,
          model: String(item.model ?? ""),
          name: String(item.name ?? ""),
          mac: String(item.mac ?? ""),
          connectType: Number(item.connectType ?? 0),
          moonrakerPort: Number(item.moonrakerPort || 7125),
          fluiddPort: Number(item.fluiddPort || 4408),
          videoPort: Number(item.videoPort || 8000),
        });
      }
    }
    return printers;
  } catch {
    return [];
  }
}

export function detectCrealityEnvironment(): CrealityEnvironment {
  const installDir = findCrealityInstallDir();
  const exePath =
    process.env.CREALITY_PRINT_EXE && fs.existsSync(process.env.CREALITY_PRINT_EXE)
      ? process.env.CREALITY_PRINT_EXE
      : installDir
        ? path.join(installDir, "CrealityPrint.exe")
        : null;

  const stlThumbCandidate = installDir ? path.join(installDir, "stl-thumb.exe") : null;
  const stlThumbPath =
    stlThumbCandidate && fs.existsSync(stlThumbCandidate) ? stlThumbCandidate : null;

  const dataDir = findCrealityDataDir();
  const conf = dataDir ? parseCrealityConf(dataDir) : null;
  const appSection = (conf?.app ?? {}) as Record<string, unknown>;
  const presetsSection = (conf?.presets ?? {}) as Record<string, unknown>;

  const activePresets: ActivePresets = {
    machine: typeof presetsSection.machine === "string" ? presetsSection.machine : undefined,
    process: typeof presetsSection.process === "string" ? presetsSection.process : undefined,
    filaments: Array.isArray(presetsSection.filaments)
      ? presetsSection.filaments.filter((x): x is string => typeof x === "string")
      : undefined,
  };

  const printers = dataDir ? parseDeviceInfo(dataDir) : [];
  const defaultPrinterIp =
    process.env.CREALITY_PRINTER_IP?.trim() || printers[0]?.address || null;

  const moonrakerPort = Number(process.env.CREALITY_MOONRAKER_PORT) || 7125;
  const wsPort = Number(process.env.CREALITY_WS_PORT) || 9999;

  return {
    installDir,
    exePath: exePath && fs.existsSync(exePath) ? exePath : null,
    stlThumbPath,
    dataDir,
    configVersion: typeof appSection.version === "string" ? appSection.version : null,
    presetFolder: typeof appSection.preset_folder === "string" ? appSection.preset_folder : null,
    activePresets,
    printers,
    defaultPrinterIp,
    moonrakerPort,
    wsPort,
  };
}

export function getDefaultBedSize(env: CrealityEnvironment): { x: number; y: number; z: number } {
  const fallback = { x: 260, y: 260, z: 255 };
  const machineName = env.activePresets.machine;
  if (!machineName) return fallback;

  const readWithInherits = (nameOrPath: string, depth = 0): Record<string, unknown> => {
    if (depth > 5) return {};
    const p = resolveProfilePath(env, "machine", nameOrPath);
    if (!p || !fs.existsSync(p)) return {};
    try {
      const json = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
      const inh = typeof json.inherits === "string" ? json.inherits.trim() : "";
      if (inh) {
        return { ...readWithInherits(inh, depth + 1), ...json };
      }
      return json;
    } catch {
      return {};
    }
  };

  const json = readWithInherits(machineName);
  const pa = Array.isArray(json.printable_area)
    ? json.printable_area.join(",")
    : typeof json.printable_area === "string"
      ? json.printable_area
      : "";
  const coords = [...pa.matchAll(/(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)/g)];
  let x = fallback.x;
  let y = fallback.y;
  if (coords.length > 0) {
    x = Math.max(...coords.map((c) => parseFloat(c[1]))) || fallback.x;
    y = Math.max(...coords.map((c) => parseFloat(c[2]))) || fallback.y;
  }
  const z = Number(json.printable_height) || fallback.z;
  return { x, y, z };
}

export function listProfiles(
  env: CrealityEnvironment,
  options?: {
    category?: ProfileCategory;
    source?: "user" | "system" | "all";
    search?: string;
    printer?: string;
    limit?: number;
  }
): ProfileEntry[] {
  const categories: ProfileCategory[] = options?.category
    ? [options.category]
    : ["machine", "process", "filament"];
  const sourceFilter = options?.source ?? "all";
  const searchLower = options?.search?.trim().toLowerCase();
  const printerLower = options?.printer?.trim().toLowerCase();
  const results: ProfileEntry[] = [];

  const matchesPrinter = (name: string, filePath: string): boolean => {
    if (!printerLower) return true;
    const nameLower = name.toLowerCase();
    // If profile explicitly targets a specific printer via "@PrinterName", require it to match
    const atIdx = nameLower.indexOf("@");
    if (atIdx !== -1) {
      const targetPart = nameLower.slice(atIdx + 1);
      if (targetPart.includes(printerLower)) return true;
      // Reject profiles explicitly scoped to another printer
      return false;
    }
    if (nameLower.includes(printerLower)) return true;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
      const cp = parsed.compatible_printers;
      if (Array.isArray(cp)) {
        return cp.some((v) => String(v).toLowerCase().includes(printerLower));
      }
      if (typeof cp === "string") {
        return cp.toLowerCase().includes(printerLower);
      }
      return false;
    } catch {
      return false;
    }
  };

  const scanDir = (
    dir: string,
    category: ProfileCategory,
    source: "user" | "system",
    vendor: string
  ) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const name = entry.name.slice(0, -5);
      if (searchLower && !name.toLowerCase().includes(searchLower)) continue;
      const fullPath = path.join(dir, entry.name);
      if (printerLower && !matchesPrinter(name, fullPath)) continue;
      results.push({
        name,
        category,
        source,
        vendor,
        path: fullPath,
      });
    }
  };

  if (env.dataDir && (sourceFilter === "all" || sourceFilter === "user")) {
    const userRoot = path.join(env.dataDir, "user");
    if (fs.existsSync(userRoot)) {
      const userFolders = env.presetFolder
        ? [env.presetFolder, "default"]
        : fs
            .readdirSync(userRoot, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => d.name);

      const seen = new Set<string>();
      for (const folder of userFolders) {
        if (seen.has(folder)) continue;
        seen.add(folder);
        for (const cat of categories) {
          scanDir(path.join(userRoot, folder, cat), cat, "user", folder);
        }
      }
    }
  }

  if (sourceFilter === "all" || sourceFilter === "system") {
    const systemRoots: string[] = [];
    if (env.dataDir) systemRoots.push(path.join(env.dataDir, "system"));
    if (env.installDir) systemRoots.push(path.join(env.installDir, "resources", "profiles"));

    const seenKey = new Set<string>();
    for (const sysRoot of systemRoots) {
      if (!fs.existsSync(sysRoot)) continue;
      for (const vendorEntry of fs.readdirSync(sysRoot, { withFileTypes: true })) {
        if (!vendorEntry.isDirectory()) continue;
        for (const cat of categories) {
          const catDir = path.join(sysRoot, vendorEntry.name, cat);
          if (!fs.existsSync(catDir)) continue;
          for (const entry of fs.readdirSync(catDir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
            const name = entry.name.slice(0, -5);
            const dedupKey = `${cat}:${vendorEntry.name}:${name}`;
            if (seenKey.has(dedupKey)) continue;
            seenKey.add(dedupKey);
            if (searchLower && !name.toLowerCase().includes(searchLower)) continue;
            const fullPath = path.join(catDir, entry.name);
            if (printerLower && !matchesPrinter(name, fullPath)) continue;
            results.push({
              name,
              category: cat,
              source: "system",
              vendor: vendorEntry.name,
              path: fullPath,
            });
          }
        }
      }
    }
  }

  results.sort((a, b) => {
    if (a.source !== b.source) return a.source === "user" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  if (options?.limit && options.limit > 0) {
    return results.slice(0, options.limit);
  }
  return results;
}

function tokenizeProfileName(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .filter((t) => t.length > 0);
}

function scoreProfileMatch(candidateName: string, query: string): number {
  const cLower = candidateName.toLowerCase();
  const qLower = query.toLowerCase().trim();
  if (!qLower) return 0;
  if (cLower === qLower) return 1000;
  if (cLower.includes(qLower)) return 500 + (qLower.length / cLower.length) * 100;

  const qTokens = tokenizeProfileName(qLower);
  const cTokens = tokenizeProfileName(cLower);
  if (qTokens.length === 0 || cTokens.length === 0) return 0;

  let matched = 0;
  let exactTokenMatches = 0;
  for (const qt of qTokens) {
    if (cTokens.includes(qt)) {
      matched += 1;
      exactTokenMatches += 1;
    } else if (cTokens.some((ct) => ct.includes(qt) || qt.includes(ct))) {
      matched += 0.7;
    }
  }
  const recall = matched / qTokens.length;
  const precision = exactTokenMatches / cTokens.length;
  if (recall < 0.65) return 0;

  // Penalize mismatched nozzle variants (e.g. "0.2 nozzle") if query didn't ask for them
  let nozzlePenalty = 0;
  for (const nz of ["0.2", "0.6", "0.8"]) {
    if (cTokens.includes(nz) && !qTokens.includes(nz)) {
      nozzlePenalty += 40;
    }
  }
  const extraTokensPenalty = Math.max(0, cTokens.length - exactTokenMatches) * 3;
  return recall * 300 + precision * 120 - nozzlePenalty - extraTokensPenalty;
}

export function suggestProfiles(
  env: CrealityEnvironment,
  category: ProfileCategory,
  query: string,
  topN = 5
): string[] {
  const all = listProfiles(env, { category });
  const qTokens = tokenizeProfileName(query);
  const scored = all
    .map((p) => {
      let score = scoreProfileMatch(p.name, query);
      if (score === 0 && qTokens.length > 0) {
        const cTokens = tokenizeProfileName(p.name);
        const hits = qTokens.filter((qt) => cTokens.some((ct) => ct.includes(qt))).length;
        score = (hits / qTokens.length) * 100;
      }
      return { name: p.name, source: p.source, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || (a.source === "user" ? -1 : 1));
  return scored.slice(0, topN).map((s) => s.name);
}

export function resolveProfilePath(
  env: CrealityEnvironment,
  category: ProfileCategory,
  nameOrPath: string
): string | null {
  if (fs.existsSync(nameOrPath)) {
    return path.resolve(nameOrPath);
  }

  const all = listProfiles(env, { category });
  const exact = all.find((p) => p.name.toLowerCase() === nameOrPath.toLowerCase());
  if (exact) return exact.path;

  const partial = all.find((p) => p.name.toLowerCase().includes(nameOrPath.toLowerCase()));
  if (partial) return partial.path;

  // Token-based fuzzy match (handles minor naming differences like "Creality Hyper PLA @SPARKX i7" vs "Hyper PLA")
  let best: { path: string; score: number; source: string } | null = null;
  for (const p of all) {
    const score = scoreProfileMatch(p.name, nameOrPath);
    if (score > 0) {
      const tieBreak = p.source === "user" ? 1 : 0;
      if (!best || score + tieBreak > best.score) {
        best = { path: p.path, score: score + tieBreak, source: p.source };
      }
    }
  }
  return best ? best.path : null;
}

/**
 * Resolves the clean system baseline process profile (e.g. "0.20mm Standard @SPARKX i7 0.4 nozzle")
 * for the active or specified printer. Avoids chaining onto previously saved user profiles
 * when Creality Print GUI updates Creality.conf after opening a project .3mf.
 */
export function resolveBaselineProcessProfile(
  env: CrealityEnvironment,
  machineProfile?: string
): string | undefined {
  const systemProcesses = listProfiles(env, { category: "process", source: "system", limit: 500 });
  const isSystem = (name: string) =>
    systemProcesses.some((p) => p.name.toLowerCase() === name.toLowerCase());

  const activeProcess = env.activePresets.process;
  if (activeProcess) {
    if (isSystem(activeProcess)) {
      return activeProcess;
    }
    // Walk up `inherits` chain from user profile to reach the underlying system profile
    let cursor: string | undefined = activeProcess;
    const seen = new Set<string>();
    for (let depth = 0; depth < 6 && cursor && !seen.has(cursor.toLowerCase()); depth++) {
      seen.add(cursor.toLowerCase());
      const p = resolveProfilePath(env, "process", cursor);
      if (!p || !fs.existsSync(p)) break;
      try {
        const json = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
        const inh = typeof json.inherits === "string" ? json.inherits.trim() : "";
        if (!inh) break;
        if (isSystem(inh)) return inh;
        cursor = inh;
      } catch {
        break;
      }
    }
  }

  // Fallback: look for "0.20mm Standard" matching the active/target printer
  const targetMachine = machineProfile || env.activePresets.machine;
  const printerFiltered = targetMachine
    ? listProfiles(env, { category: "process", source: "system", printer: targetMachine, limit: 200 })
    : systemProcesses;

  const pool = printerFiltered.length > 0 ? printerFiltered : systemProcesses;
  const std020 = pool.find((p) => /0\.20mm\s+standard/i.test(p.name));
  if (std020) return std020.name;
  const anyStd = pool.find((p) => /standard/i.test(p.name));
  if (anyStd) return anyStd.name;
  return activeProcess;
}

export function resolvePrinterTarget(overrideIp?: string): {
  ip: string;
  moonrakerPort: number;
  wsPort: number;
} {
  const env = detectCrealityEnvironment();
  const ip = overrideIp?.trim() || env.defaultPrinterIp;
  if (!ip) {
    throw new Error(
      "No se encontró ninguna impresora configurada. Pasa `printer_ip` o configura `CREALITY_PRINTER_IP`."
    );
  }
  return {
    ip,
    moonrakerPort: env.moonrakerPort,
    wsPort: env.wsPort,
  };
}

// ============================================================================
// Block 3: User Profile CRUD (saveUserProfile & diffProfiles)
// ============================================================================

export function saveUserProfile(
  env: CrealityEnvironment,
  options: {
    category: ProfileCategory;
    name: string;
    baseProfile?: string;
    settings: Record<string, unknown>;
  }
): { jsonPath: string; infoPath: string; inherits: string | null } {
  if (!env.dataDir) {
    throw new Error("Creality Print dataDir not found.");
  }
  const folder = env.presetFolder || "default";
  const targetDir = path.join(env.dataDir, "user", folder, options.category);
  fs.mkdirSync(targetDir, { recursive: true });

  let baseJson: Record<string, unknown> = {};
  let inherits: string | null = null;
  if (options.baseProfile) {
    const basePath = resolveProfilePath(env, options.category, options.baseProfile);
    if (!basePath) {
      throw new Error(`Base profile not found (${options.category}): ${options.baseProfile}`);
    }
    baseJson = JSON.parse(fs.readFileSync(basePath, "utf8")) as Record<string, unknown>;
    inherits = typeof baseJson.name === "string" ? baseJson.name : options.baseProfile;
  }

  const finalJson: Record<string, unknown> = {
    ...baseJson,
    ...options.settings,
    name: options.name,
    type: options.category,
    from: "User",
    instantiation: "true",
    ...(inherits ? { inherits } : {}),
  };

  const safeFile = options.name.replace(/[<>:"/\\|?*]/g, "_");
  const jsonPath = path.join(targetDir, `${safeFile}.json`);
  const infoPath = path.join(targetDir, `${safeFile}.info`);

  fs.writeFileSync(jsonPath, JSON.stringify(finalJson, null, 4), "utf8");
  fs.writeFileSync(
    infoPath,
    `sync_info = create\nuser_id = ${folder}\nsetting_id = \nbase_id = \nupdated_time = ${Math.floor(Date.now() / 1000)}\n`,
    "utf8"
  );

  return { jsonPath, infoPath, inherits };
}

export function diffProfiles(
  env: CrealityEnvironment,
  category: ProfileCategory,
  profileA: string,
  profileB: string
): {
  profileA: string;
  profileB: string;
  addedInB: Record<string, unknown>;
  removedInB: Record<string, unknown>;
  changed: Record<string, { a: unknown; b: unknown }>;
  totalDifferences: number;
} {
  const pathA = resolveProfilePath(env, category, profileA);
  const pathB = resolveProfilePath(env, category, profileB);
  if (!pathA) throw new Error(`Profile A not found (${category}): ${profileA}`);
  if (!pathB) throw new Error(`Profile B not found (${category}): ${profileB}`);

  const a = JSON.parse(fs.readFileSync(pathA, "utf8")) as Record<string, unknown>;
  const b = JSON.parse(fs.readFileSync(pathB, "utf8")) as Record<string, unknown>;

  const addedInB: Record<string, unknown> = {};
  const removedInB: Record<string, unknown> = {};
  const changed: Record<string, { a: unknown; b: unknown }> = {};

  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if (!(k in a)) {
      addedInB[k] = b[k];
    } else if (!(k in b)) {
      removedInB[k] = a[k];
    } else if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
      changed[k] = { a: a[k], b: b[k] };
    }
  }

  return {
    profileA: pathA,
    profileB: pathB,
    addedInB,
    removedInB,
    changed,
    totalDifferences:
      Object.keys(addedInB).length +
      Object.keys(removedInB).length +
      Object.keys(changed).length,
  };
}
