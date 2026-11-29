import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, "..");
const modules = path.join(root, "node_modules");
const binDir = path.join(modules, ".bin");
const packuments = new Map();

function cmp(a, b) {
  const pa = String(a).split(".");
  const pb = String(b).split(".");
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i += 1) {
    const da = Number(pa[i] ?? 0);
    const db = Number(pb[i] ?? 0);
    if (Number.isNaN(da) || Number.isNaN(db)) {
      const diff = String(pa[i] ?? "").localeCompare(String(pb[i] ?? ""));
      if (diff) return diff;
    } else if (da !== db) return da - db;
  }
  return 0;
}

function satisfies(version, range) {
  const parts = String(range).split(/\s*\|\|\s*/);
  return parts.some((part) => satisfiesOne(version, part.trim()));
}

function satisfiesOne(version, range) {
  if (!range || range === "*" || range === "latest" || range === "x") return true;
  const match = range.match(/^(>=|<=|>|<|\^|~|=)?\s*v?(\d+(?:\.\d+){0,2})(?:\.\*)?$/);
  if (!match) return range === version;
  const op = match[1] || "=";
  const base = match[2];
  const [major, minor = "0"] = base.split(".");
  if (op === "^") {
    if (cmp(version, base) < 0) return false;
    return cmp(version, `${Number(major) + 1}.0.0`) < 0;
  }
  if (op === "~") {
    if (cmp(version, base) < 0) return false;
    return cmp(version, `${major}.${Number(minor) + 1}.0`) < 0;
  }
  if (op === ">=") return cmp(version, base) >= 0;
  if (op === ">") return cmp(version, base) > 0;
  if (op === "<=") return cmp(version, base) <= 0;
  if (op === "<") return cmp(version, base) < 0;
  return cmp(version, base) === 0;
}

function optionalPlatformOk(name) {
  const lower = name.toLowerCase();
  const platforms = ["win32", "windows", "darwin", "macos", "linux", "android", "freebsd", "openbsd", "sunos", "aix", "openharmony"];
  const arches = ["x64", "amd64", "arm64", "aarch64", "ia32", "ppc64", "s390x", "riscv64", "loong64"];
  const mentionsPlatform = platforms.some((item) => lower.includes(item));
  const mentionsArch = arches.some((item) => lower.includes(item));
  if (!mentionsPlatform && !mentionsArch) return true;
  const platformOk = process.platform === "win32" ? ["win32", "windows"] : [process.platform];
  const archOk = process.arch === "x64" ? ["x64", "amd64"] : [process.arch];
  if (mentionsPlatform && !platformOk.some((item) => lower.includes(item))) return false;
  if (mentionsArch && !archOk.some((item) => lower.includes(item))) return false;
  if (process.platform === "win32" && (lower.includes("gnu") || lower.includes("musl"))) return false;
  return true;
}

function allows(list, value) {
  if (!list || list.length === 0) return true;
  const denied = list.filter((item) => item.startsWith("!")).map((item) => item.slice(1));
  const allowed = list.filter((item) => !item.startsWith("!"));
  if (denied.includes(value)) return false;
  if (allowed.length > 0 && !allowed.includes(value)) return false;
  return true;
}

async function fetchJson(url) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { accept: "application/vnd.npm.install-v1+json" },
        signal: AbortSignal.timeout(40000),
      });
      if (!response.ok) throw new Error(`${response.status} ${url}`);
      return await response.json();
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function getPackument(name) {
  if (packuments.has(name)) return packuments.get(name);
  const encoded = name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
  const data = await fetchJson(`https://registry.npmjs.org/${encoded}`);
  packuments.set(name, data);
  return data;
}

function choose(pack, range) {
  if (pack.versions[range]) return range;
  const cleaned = range.replace(/-[\w.]+/g, "");
  const stable = Object.keys(pack.versions)
    .filter((version) => !version.includes("-") && satisfies(version, cleaned))
    .sort(cmp);
  if (stable.length) return stable.at(-1);
  const all = Object.keys(pack.versions)
    .filter((version) => satisfies(version.split("-")[0], cleaned))
    .sort((a, b) => cmp(a.split("-")[0], b.split("-")[0]) || a.localeCompare(b));
  return all.at(-1) || null;
}

async function download(url, file) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
      if (!response.ok) throw new Error(`${response.status} ${url}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      await fs.writeFile(file, bytes);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function linkBins(pkg, pkgDir) {
  if (!pkg.bin) return;
  const bins = typeof pkg.bin === "string" ? { [pkg.name.split("/").pop()]: pkg.bin } : pkg.bin;
  for (const [name, relative] of Object.entries(bins)) {
    const target = path.resolve(pkgDir, relative);
    const cmd = `@ECHO off\r\n"${process.execPath}" "${target}" %*\r\n`;
    const sh = `#!/bin/sh\nexec "${process.execPath}" "${target}" "$@"\n`;
    await fs.writeFile(path.join(binDir, `${name}.cmd`), cmd);
    await fs.writeFile(path.join(binDir, name), sh);
  }
}

const installed = new Map();
const queue = [];
let active = 0;
let failed = null;

function enqueue(name, range, optional) {
  queue.push({ name, range, optional });
}

async function worker() {
  while (queue.length && !failed) {
    const job = queue.shift();
    const key = `${job.name}@${job.range}`;
    if (installed.has(job.name)) continue;
    installed.set(job.name, "pending");
    process.stdout.write(`.. ${job.name}\n`);
    try {
      if (job.optional && !optionalPlatformOk(job.name)) {
        installed.set(job.name, "skipped");
        continue;
      }
      const destEarly = path.join(modules, ...job.name.split("/"));
      try {
        const existing = JSON.parse(await fs.readFile(path.join(destEarly, "package.json"), "utf8"));
        if (satisfies(existing.version, job.range)) {
          installed.set(job.name, existing.version);
          for (const [depName, depRange] of Object.entries(existing.dependencies || {})) enqueue(depName, depRange, false);
          for (const [depName, depRange] of Object.entries(existing.optionalDependencies || {})) enqueue(depName, depRange, true);
          await linkBins(existing, destEarly);
          console.log(`kept ${job.name}@${existing.version}`);
          continue;
        }
      } catch {
        // not installed yet
      }
      const pack = await getPackument(job.name);
      const version = choose(pack, job.range);
      if (!version) throw new Error(`No version of ${job.name} matches ${job.range}`);
      const meta = pack.versions[version];
      if (job.optional && (!allows(meta.os, process.platform) || !allows(meta.cpu, process.arch))) {
        installed.delete(job.name);
        continue;
      }
      const dest = path.join(modules, ...job.name.split("/"));
      try {
        const existing = JSON.parse(await fs.readFile(path.join(dest, "package.json"), "utf8"));
        if (existing.version === version) {
          installed.set(job.name, version);
          for (const [depName, depRange] of Object.entries(existing.dependencies || {})) enqueue(depName, depRange, false);
          for (const [depName, depRange] of Object.entries(existing.optionalDependencies || {})) enqueue(depName, depRange, true);
          await linkBins(existing, dest);
          console.log(`kept ${job.name}@${version}`);
          continue;
        }
      } catch {
        // not installed yet
      }
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "girlit-"));
      const tarball = path.join(tmp, "pkg.tgz");
      await download(meta.dist.tarball, tarball);
      await execFileAsync("tar", ["-xf", tarball, "-C", tmp]);
      const extracted = (await fs.readdir(tmp)).find((entry) => entry !== "pkg.tgz");
      if (!extracted) throw new Error(`Empty tarball for ${job.name}`);
      await fs.rm(dest, { recursive: true, force: true });
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.rename(path.join(tmp, extracted), dest);
      await fs.rm(tmp, { recursive: true, force: true });
      installed.set(job.name, version);
      const manifest = JSON.parse(await fs.readFile(path.join(dest, "package.json"), "utf8"));
      await linkBins(manifest, dest);
      const deps = { ...manifest.dependencies };
      for (const [name, range] of Object.entries(deps)) enqueue(name, range, false);
      for (const [name, range] of Object.entries(manifest.optionalDependencies || {})) enqueue(name, range, true);
      console.log(`installed ${job.name}@${version}`);
    } catch (error) {
      installed.delete(job.name);
      job.tries = (job.tries || 0) + 1;
      if (job.optional) {
        console.log(`skipped optional ${job.name}: ${error.message}`);
      } else if (job.tries < 5) {
        queue.push(job);
        console.log(`retry ${job.name} (${error.message})`);
      } else {
        failed = error;
        console.error(`failed ${key}: ${error.message}`);
      }
    }
  }
}

const rootPkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
await fs.mkdir(binDir, { recursive: true });
for (const [name, range] of Object.entries({ ...rootPkg.dependencies, ...rootPkg.devDependencies })) {
  enqueue(name, range, false);
}

await new Promise((resolve) => {
  const pump = () => {
    if (failed || (queue.length === 0 && active === 0)) {
      resolve();
      return;
    }
    while (active < 1 && queue.length && !failed) {
      active += 1;
      worker().finally(() => {
        active -= 1;
        pump();
      });
    }
  };
  pump();
});

if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`done, ${installed.size} packages`);
