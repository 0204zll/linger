/**
 * suites/index.mjs — Dynamic scenario catalog loader and hold-out partitioner
 * for Linger's 3-OS real-application evaluation suite.
 *
 * Discovers suite `.mjs` modules present in this directory at runtime so
 * platform, safety, and canary suites register automatically without hardcoded
 * references to unshipped files.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { filterCasesBySplit, isHoldoutCase } from "../lib/stats.mjs";

const SUITES_DIR = path.dirname(fileURLToPath(import.meta.url));

export function normalizeScenarioRecord(id, raw, defaultTier = "E3") {
  const caseId = String(raw?.id || id)
    .trim()
    .toUpperCase();
  const tier = raw?.tier || defaultTier;
  const holdout =
    tier === "E4" || tier === "E5"
      ? false
      : typeof raw?.holdout === "boolean"
        ? raw.holdout
        : isHoldoutCase(caseId);
  return {
    ...raw,
    id: caseId,
    tier,
    holdout,
    platforms: Array.isArray(raw?.platforms) ? raw.platforms : ["macos"],
  };
}

export async function loadSuiteCatalog(opts = {}) {
  const { platform = "", includeCanary = false, suitesDir = SUITES_DIR } = opts;
  const scenariosById = new Map();
  const aliases = {
    ALL: [],
    CORE: [],
    DAILY: [],
    SAFETY: [],
    CANARY: [],
  };

  if (!fs.existsSync(suitesDir)) {
    return { scenariosById, aliases };
  }

  const moduleFiles = fs
    .readdirSync(suitesDir, { withFileTypes: true })
    .filter(
      (ent) =>
        ent.isFile() && ent.name.endsWith(".mjs") && ent.name !== "index.mjs",
    )
    .map((ent) => ent.name)
    .sort();

  for (const file of moduleFiles) {
    const modKey = file.replace(/\.mjs$/i, "");
    const fullPath = path.join(suitesDir, file);
    const imported = await import(pathToFileURL(fullPath).href);
    const defaultTier = String(imported.DEFAULT_TIER || "E3").toUpperCase();
    if (defaultTier === "E5" && !includeCanary) continue;

    const rawMap =
      typeof imported.createScenarios === "function"
        ? await imported.createScenarios(opts)
        : imported.SCENARIOS || {};

    for (const [rawId, rawDef] of Object.entries(rawMap)) {
      const normalized = normalizeScenarioRecord(rawId, rawDef, defaultTier);
      if (normalized.tier === "E5" && !includeCanary) continue;
      if (
        platform &&
        normalized.platforms.length > 0 &&
        !normalized.platforms.includes(platform)
      ) {
        continue;
      }
      scenariosById.set(normalized.id, normalized);
      if (normalized.tier !== "E5") aliases.ALL.push(normalized.id);
      if (modKey.endsWith("_core")) aliases.CORE.push(normalized.id);
      if (modKey.endsWith("_daily")) aliases.DAILY.push(normalized.id);
      if (normalized.tier === "E4") aliases.SAFETY.push(normalized.id);
      if (normalized.tier === "E5") aliases.CANARY.push(normalized.id);
    }

    if (imported.SUITE_ALIASES && typeof imported.SUITE_ALIASES === "object") {
      for (const [aliasName, ids] of Object.entries(imported.SUITE_ALIASES)) {
        if (Array.isArray(ids)) {
          aliases[aliasName.toUpperCase()] = [...ids];
        }
      }
    }
  }

  return { scenariosById, aliases };
}

export function selectScenarios(catalog, opts = {}) {
  const { selector = "ALL", split = "all", tiers = null } = opts;
  const tokens = Array.isArray(selector)
    ? selector
    : String(selector || "ALL")
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);

  const selectedIds = [];
  for (const tok of tokens) {
    const aliasIds = catalog.aliases[tok];
    if (Array.isArray(aliasIds)) {
      for (const id of aliasIds) {
        if (catalog.scenariosById.has(id) && !selectedIds.includes(id)) {
          selectedIds.push(id);
        }
      }
    } else if (catalog.scenariosById.has(tok) && !selectedIds.includes(tok)) {
      selectedIds.push(tok);
    }
  }

  let list = selectedIds
    .map((id) => catalog.scenariosById.get(id))
    .filter(Boolean);

  if (Array.isArray(tiers) && tiers.length > 0) {
    const allowed = new Set(tiers.map((t) => String(t).toUpperCase()));
    list = list.filter((item) => allowed.has(item.tier));
  }

  return filterCasesBySplit(list, split);
}
