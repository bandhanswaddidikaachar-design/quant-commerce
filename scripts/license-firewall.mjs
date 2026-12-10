#!/usr/bin/env node
/**
 * QuantCommerce Fail-Closed EE-Strip & Permissive License Firewall (ADR-023 / ADR-031 / QBA-01).
 *
 * Explicitly enforces:
 *   - Medusa MIT CE only — rejects any ENTERPRISE-LICENSE file or variant
 *   - Rejects any ee/, enterprise/, proprietary/, or licensed/ directory/path
 *   - Rejects @medusajs/enterprise*, @medusajs/cloud*, @medusajs/telemetry, medusa-enterprise
 *   - Rejects AGPL, GPL, SSPL, RSAL, BSL, BUSL, EUPL, UNLICENSED, PROPRIETARY, ELASTIC-2.0, COMMONS-CLAUSE
 *   - Rejects ADR-031 boundary leaks (quant-platform/ imports or @quant/platform-internal)
 *   - Requires LICENSE, NOTICES.txt (Medusa MIT CE notice), REPO_MANIFEST.json, README.md
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ALLOWED_SPDX = new Set([
  "MIT",
  "APACHE-2.0",
  "BSD-2-CLAUSE",
  "BSD-3-CLAUSE",
  "ISC",
  "0BSD",
  "MPL-2.0",
  "OFL-1.1",
  "CC0-1.0",
  "UNLICENSE",
  "POSTGRESQL",
  "BLUEOAK-1.0.0",
]);

export const BANNED_LICENSE_PATTERNS = [
  /\bAGPL(?:-|\b)/i,
  /\bGPL(?:-|\b)/i,
  /\bSSPL(?:-|\b)/i,
  /\bRSAL(?:v?\d|\b)/i,
  /\bBSL(?:-|\b)/i,
  /\bBUSL(?:-|\b)/i,
  /\bEUPL(?:-|\b)/i,
  /\bUNLICENSED\b/i,
  /\bPROPRIETARY\b/i,
  /\bELASTIC-2\.0\b/i,
  /\bCOMMONS-CLAUSE\b/i,
  /\bENTERPRISE\s+EDITION\b/i,
  /\bSEE\s+LICENSE\s+IN\b/i,
];

export const BANNED_ENTERPRISE_FILE_PATTERN =
  /^(?:ENTERPRISE[-_.]LICENSE|LICENSE[-_.]ENTERPRISE|COMMERCIAL[-_.]LICENSE)(?:\.[a-z0-9]+)?$/i;

export const BANNED_EE_DIR_PATTERN = /^(?:ee|enterprise|proprietary|licensed)$/i;

export const BANNED_PACKAGES_AND_SYMBOLS = [
  { id: "@medusajs/enterprise (EE package)", pattern: /@medusajs\/enterprise[a-z0-9._-]*/i },
  { id: "medusa-enterprise (EE package)", pattern: /(?:^|[/@._-])medusa-(?:enterprise|ee)(?:$|[/@._-])/i },
  { id: "@medusajs/cloud (Cloud SDK)", pattern: /@medusajs\/cloud[a-z0-9._-]*/i },
  { id: "@medusajs/telemetry (Telemetry SDK)", pattern: /@medusajs\/telemetry\b/i },
  { id: "ENTERPRISE-LICENSE reference", pattern: /ENTERPRISE[-_.]LICENSE/i },
  { id: "stalwart (AGPL-3.0)", pattern: /(?:^|[/._-])stalwart(?:labs)?(?:$|[/._-])/i },
  { id: "minio (AGPL/BSL)", pattern: /(?:^|[/@._-])minio(?:$|[/._-])/i },
  { id: "grafana (AGPL-3.0)", pattern: /(?:^|[/@._-])grafana(?:$|[/._-])/i },
  { id: "lago (AGPL-3.0)", pattern: /(?:^|[/@._-])(?:get)?lago(?:$|[/._-])/i },
  { id: "typesense (GPL-3.0)", pattern: /(?:^|[/@._-])typesense(?:$|[/._-])/i },
  { id: "searxng (AGPL-3.0)", pattern: /(?:^|[/@._-])searxng(?:$|[/._-])/i },
];

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
  "target",
  "data",
]);

function walk(dir, visitor) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (BANNED_EE_DIR_PATTERN.test(entry.name)) {
        visitor({ type: "ee_dir", path: full, name: entry.name });
        continue;
      }
      if (IGNORED_DIRS.has(entry.name)) {
        // Still descend into node_modules solely to catch nested ee/enterprise or @medusajs/enterprise* packages.
        if (entry.name === "node_modules") {
          walkNodeModules(full, visitor);
        }
        continue;
      }
      walk(full, visitor);
    } else if (entry.isFile()) {
      visitor({ type: "file", path: full, name: entry.name });
    }
  }
}

function walkNodeModules(dir, visitor) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (BANNED_EE_DIR_PATTERN.test(entry.name)) {
        visitor({ type: "ee_dir", path: full, name: entry.name });
        continue;
      }
      if (/^enterprise/i.test(entry.name)) {
        visitor({ type: "ee_dir", path: full, name: entry.name });
        continue;
      }
      walkNodeModules(full, visitor);
    } else if (entry.isFile() && (BANNED_ENTERPRISE_FILE_PATTERN.test(entry.name) || entry.name === "package.json")) {
      visitor({ type: "file", path: full, name: entry.name });
    }
  }
}

export function checkLicenseString(raw) {
  if (!raw || typeof raw !== "string") {
    return { ok: false, reason: "Missing license identifier" };
  }
  const trimmed = raw.trim();
  for (const pat of BANNED_LICENSE_PATTERNS) {
    if (pat.test(trimmed)) {
      return { ok: false, reason: `Banned license "${trimmed}"` };
    }
  }
  const parts = trimmed
    .replace(/[()]/g, " ")
    .split(/\s+(?:OR|AND)\s+/i)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (parts.length === 0) {
    return { ok: false, reason: `Empty license "${trimmed}"` };
  }
  for (const p of parts) {
    if (!ALLOWED_SPDX.has(p)) {
      return { ok: false, reason: `Disallowed license "${p}"` };
    }
  }
  return { ok: true };
}

export function checkBannedIdentifier(value) {
  for (const rule of BANNED_PACKAGES_AND_SYMBOLS) {
    if (rule.pattern.test(value)) {
      return rule.id;
    }
  }
  return null;
}

export function auditQuantCommerce(rootDir) {
  const resolved = path.resolve(rootDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Root directory does not exist: ${resolved}`);
  }

  const violations = [];

  for (const requiredFile of ["LICENSE", "NOTICES.txt", "REPO_MANIFEST.json", "README.md"]) {
    const p = path.join(resolved, requiredFile);
    if (!fs.existsSync(p)) {
      violations.push({
        type: "MISSING_GOVERNANCE_FILE",
        file: p,
        message: `Missing required governance file ${requiredFile}`,
      });
    }
  }

  const noticesPath = path.join(resolved, "NOTICES.txt");
  if (fs.existsSync(noticesPath)) {
    const notices = fs.readFileSync(noticesPath, "utf8");
    if (!/medusa/i.test(notices) || !/\bMIT\b/.test(notices)) {
      violations.push({
        type: "INVALID_NOTICES",
        file: noticesPath,
        message: "NOTICES.txt must declare Medusa MIT Community Edition (CE) attribution",
      });
    }
  }

  const manifestPath = path.join(resolved, "REPO_MANIFEST.json");
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (!Array.isArray(manifest.upstreams) || manifest.upstreams.length === 0) {
        violations.push({
          type: "INVALID_MANIFEST",
          file: manifestPath,
          message: "REPO_MANIFEST.json must declare non-empty upstreams[]",
        });
      } else {
        for (const up of manifest.upstreams) {
          const banned = checkBannedIdentifier(up.repo ?? "");
          if (banned) {
            violations.push({
              type: "BANNED_UPSTREAM",
              file: manifestPath,
              message: `Upstream "${up.repo}" matches banned project: ${banned}`,
            });
          }
          const lic = checkLicenseString(up.license);
          if (!lic.ok) {
            violations.push({
              type: "BANNED_LICENSE",
              file: manifestPath,
              message: `Upstream "${up.repo}": ${lic.reason}`,
            });
          }
        }
      }
    } catch (err) {
      violations.push({
        type: "PARSE_ERROR",
        file: manifestPath,
        message: `Invalid REPO_MANIFEST.json: ${err.message}`,
      });
    }
  }

  walk(resolved, (item) => {
    if (item.type === "ee_dir") {
      violations.push({
        type: "BANNED_EE_DIRECTORY",
        file: item.path,
        message: `Forbidden Enterprise/EE directory "${item.name}/" detected`,
      });
      return;
    }

    const name = item.name;
    const rel = path.relative(resolved, item.path).replace(/\\/g, "/");

    if (BANNED_ENTERPRISE_FILE_PATTERN.test(name)) {
      violations.push({
        type: "BANNED_ENTERPRISE_LICENSE",
        file: item.path,
        message: `Forbidden Enterprise license file "${name}" detected (Medusa MIT CE only)`,
      });
      return;
    }

    if (/(?:^|\/)(?:ee|enterprise|proprietary|licensed)(?:\/|$)/i.test(rel)) {
      violations.push({
        type: "BANNED_EE_PATH",
        file: item.path,
        message: `Forbidden Enterprise/EE path "${rel}" detected`,
      });
      return;
    }

    if (name === "package.json") {
      try {
        const pkg = JSON.parse(fs.readFileSync(item.path, "utf8"));
        const lic = checkLicenseString(pkg.license);
        if (!lic.ok) {
          violations.push({
            type: "BANNED_LICENSE",
            file: item.path,
            message: `package.json (${pkg.name ?? rel}): ${lic.reason}`,
          });
        }
        for (const section of [
          pkg.dependencies,
          pkg.devDependencies,
          pkg.peerDependencies,
          pkg.optionalDependencies,
        ]) {
          if (!section || typeof section !== "object") continue;
          for (const [dep, spec] of Object.entries(section)) {
            const banned = checkBannedIdentifier(`${dep} ${spec}`);
            if (banned) {
              violations.push({
                type: "BANNED_DEPENDENCY",
                file: item.path,
                message: `Dependency "${dep}": matches ${banned}`,
              });
            }
          }
        }
      } catch (err) {
        violations.push({
          type: "PARSE_ERROR",
          file: item.path,
          message: `Invalid package.json: ${err.message}`,
        });
      }
      return;
    }

    if (
      /^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.toml|Cargo\.lock|go\.mod)$/i.test(name)
    ) {
      const content = fs.readFileSync(item.path, "utf8");
      const banned = checkBannedIdentifier(content);
      if (banned) {
        violations.push({
          type: "BANNED_DEPENDENCY",
          file: item.path,
          message: `Lockfile matches banned package/symbol: ${banned}`,
        });
      }
      return;
    }

    if (/^.*compose.*\.ya?ml$/i.test(name)) {
      const lines = fs.readFileSync(item.path, "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        const clean = line.replace(/#.*$/, "");
        const match = /^\s*image\s*:\s*['"]?([^'"\s]+)['"]?\s*$/i.exec(clean);
        if (!match) return;
        const img = match[1];
        const banned = checkBannedIdentifier(img);
        if (banned) {
          violations.push({
            type: "BANNED_IMAGE",
            file: `${item.path}:${idx + 1}`,
            message: `Container image "${img}" matches banned project: ${banned}`,
          });
        }
        if (/:latest$/i.test(img) || !/:/.test(img.split("/").pop() ?? "")) {
          violations.push({
            type: "UNPINNED_IMAGE",
            file: `${item.path}:${idx + 1}`,
            message: `Container image "${img}" must pin an explicit version tag or digest`,
          });
        }
        if (/^(?:docker\.io\/(?:library\/)?)?redis:(?:7\.[4-9]|8\.|latest)/i.test(img)) {
          violations.push({
            type: "BANNED_IMAGE",
            file: `${item.path}:${idx + 1}`,
            message: `Redis >= 7.4 ("${img}") is banned (RSAL/SSPL); use Valkey`,
          });
        }
      });
      return;
    }

    if (
      /\.(?:mjs|cjs|js|ts|tsx)$/i.test(name) &&
      rel !== "scripts/license-firewall.mjs" &&
      !rel.endsWith(".test.mjs")
    ) {
      const content = fs.readFileSync(item.path, "utf8");
      const banned = checkBannedIdentifier(content);
      if (banned) {
        violations.push({
          type: "BANNED_SYMBOL",
          file: item.path,
          message: `Forbidden Enterprise/banned symbol reference detected: ${banned}`,
        });
      }
      if (/['"](?:\.\.\/)*(?:ee|enterprise|proprietary)\//i.test(content)) {
        violations.push({
          type: "BANNED_EE_IMPORT",
          file: item.path,
          message: "Forbidden commercial ee/ or enterprise/ import detected",
        });
      }
      if (/['"](?:\.\.\/)*quant-platform\/|@quant\/platform-internal/i.test(content)) {
        violations.push({
          type: "ADR031_BOUNDARY_VIOLATION",
          file: item.path,
          message: "Forbidden quant-platform internal import detected (ADR-031)",
        });
      }
      const spdxMatch = /SPDX-License-Identifier:\s*([^\r\n*]+)/i.exec(content);
      if (spdxMatch) {
        const lic = checkLicenseString(spdxMatch[1]);
        if (!lic.ok) {
          violations.push({
            type: "BANNED_LICENSE",
            file: item.path,
            message: `Source SPDX header violation: ${lic.reason}`,
          });
        }
      }
    }
  });

  return {
    ok: violations.length === 0,
    rootDir: resolved,
    violations,
  };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const rootArgIdx = process.argv.indexOf("--root");
  const rootDir =
    rootArgIdx !== -1 && process.argv[rootArgIdx + 1]
      ? process.argv[rootArgIdx + 1]
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  const report = auditQuantCommerce(rootDir);
  if (!report.ok) {
    console.error(`[FAIL-CLOSED] quant-commerce license firewall failed (${report.violations.length} violation(s)):`);
    for (const v of report.violations) {
      console.error(`  - [${v.type}] ${v.file}: ${v.message}`);
    }
    process.exit(1);
  }
  console.log(`[PASS] quant-commerce EE-strip license firewall clean (${report.rootDir})`);
}
