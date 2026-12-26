import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import chalk from "chalk";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_ROOT = path.resolve(__dirname, "../..");
const CACHE_DIR = path.join(os.homedir(), ".jexxxus");
const CACHE_FILE = path.join(CACHE_DIR, "update-check.json");
const PENDING_UPDATE_FILE = path.join(CACHE_DIR, "pending-update.json");

const REPO_SLUG = "blxckbooklabs/jexxx.us-cli";
const NPM_PACKAGE = "@jexxxus/cli";
const CHECK_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const FETCH_TIMEOUT_MS = 3_000;

export type InstallMethod = "git-clone" | "homebrew" | "npm-global";

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string;
  installMethod: InstallMethod;
  checkedAt: number;
}

export function getCurrentVersion(): string {
  try {
    const pkgPath = path.join(PACKAGE_ROOT, "package.json");
    const raw = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return raw.version?.trim() || "1.0.0";
  } catch {
    return "1.0.0";
  }
}

export function detectInstallMethod(): InstallMethod {
  try {
    if (
      PACKAGE_ROOT.includes("/opt/homebrew/") ||
      PACKAGE_ROOT.includes("/usr/local/Cellar/") ||
      PACKAGE_ROOT.includes("/home/linuxbrew/")
    ) {
      return "homebrew";
    }
    if (fs.existsSync(path.join(PACKAGE_ROOT, ".git"))) {
      return "git-clone";
    }
  } catch {
    // ignore
  }
  return "npm-global";
}

function parseSemver(version: string): [number, number, number] {
  const clean = version.trim().replace(/^v/i, "").split("-")[0] ?? "0.0.0";
  const parts = clean.split(".").map((n) => parseInt(n, 10) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

export function isNewerVersion(latest: string, current: string): boolean {
  const [lMaj, lMin, lPat] = parseSemver(latest);
  const [cMaj, cMin, cPat] = parseSemver(current);
  if (lMaj !== cMaj) return lMaj > cMaj;
  if (lMin !== cMin) return lMin > cMin;
  return lPat > cPat;
}

function readCache(): UpdateCheckResult | null {
  try {
    if (!fs.existsSync(CACHE_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")) as UpdateCheckResult;
    if (!parsed || typeof parsed.checkedAt !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeCache(result: UpdateCheckResult): void {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(result, null, 2), "utf8");
  } catch {
    // non-fatal
  }
}

export function clearUpdateCache(): void {
  try {
    if (fs.existsSync(CACHE_FILE)) fs.unlinkSync(CACHE_FILE);
  } catch {
    // ignore
  }
}

export interface PendingUpdateRecord {
  version: string;
  detectedAt: number;
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function recordPendingUpdate(version: string): void {
  const clean = version.trim();
  if (!SEMVER_RE.test(clean)) return;
  try {
    fs.mkdirSync(CACHE_DIR, { mode: 0o700, recursive: true });
    const record: PendingUpdateRecord = { version: clean, detectedAt: Date.now() };
    fs.writeFileSync(PENDING_UPDATE_FILE, JSON.stringify(record, null, 2), { mode: 0o600 });
  } catch {
    // non-fatal
  }
}

export function getPendingUpdate(): PendingUpdateRecord | null {
  try {
    if (!fs.existsSync(PENDING_UPDATE_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(PENDING_UPDATE_FILE, "utf8")) as PendingUpdateRecord;
    if (!parsed?.version || typeof parsed.version !== "string" || !SEMVER_RE.test(parsed.version.trim())) {
      clearPendingUpdate();
      return null;
    }
    return { version: parsed.version.trim(), detectedAt: Number(parsed.detectedAt) || 0 };
  } catch {
    return null;
  }
}

export function clearPendingUpdate(): void {
  try {
    if (fs.existsSync(PENDING_UPDATE_FILE)) fs.unlinkSync(PENDING_UPDATE_FILE);
  } catch {
    // ignore
  }
}

async function fetchNpmLatest(): Promise<{ version: string; releaseUrl: string } | null> {
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(NPM_PACKAGE)}/latest`, {
      headers: { Accept: "application/json", "User-Agent": "jexxxus-cli-updater" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { version?: string };
    if (!data.version) return null;
    return {
      version: data.version.trim(),
      releaseUrl: `https://npmjs.com/package/${NPM_PACKAGE}`,
    };
  } catch {
    return null;
  }
}

async function fetchGithubLatest(): Promise<{ version: string; releaseUrl: string } | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO_SLUG}/releases/latest`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "jexxxus-cli-updater",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { tag_name?: string; html_url?: string };
    if (!data.tag_name) return null;
    return {
      version: data.tag_name.replace(/^v/i, ""),
      releaseUrl: data.html_url || `https://github.com/${REPO_SLUG}/releases`,
    };
  } catch {
    return null;
  }
}

/**
 * Pick the newest version across published release channels (npm `latest` and
 * tagged GitHub Releases). Raw `main` branch package.json is intentionally
 * excluded so unreviewed/untagged commits on `main` never trigger auto-updates.
 */
async function fetchLatestVersionFromRegistry(): Promise<{ version: string; releaseUrl: string } | null> {
  const candidates = (
    await Promise.all([fetchNpmLatest(), fetchGithubLatest()])
  ).filter((c): c is { version: string; releaseUrl: string } => Boolean(c?.version));

  if (candidates.length === 0) return null;

  let best = candidates[0]!;
  for (const c of candidates.slice(1)) {
    if (isNewerVersion(c.version, best.version)) best = c;
  }
  return best;
}

export async function checkForUpdate(options?: { force?: boolean }): Promise<UpdateCheckResult> {
  const currentVersion = getCurrentVersion();
  const installMethod = detectInstallMethod();

  if (process.env.JEXXXUS_NO_UPDATE_CHECK === "1" && !options?.force) {
    return {
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: `https://github.com/${REPO_SLUG}`,
      installMethod,
      checkedAt: Date.now(),
    };
  }

  if (!options?.force) {
    const cached = readCache();
    if (cached && Date.now() - cached.checkedAt < CHECK_TTL_MS) {
      return {
        ...cached,
        currentVersion,
        updateAvailable: Boolean(cached.latestVersion && isNewerVersion(cached.latestVersion, currentVersion)),
      };
    }
  }

  const remote = await fetchLatestVersionFromRegistry();
  const result: UpdateCheckResult = {
    currentVersion,
    latestVersion: remote?.version ?? null,
    updateAvailable: Boolean(remote?.version && isNewerVersion(remote.version, currentVersion)),
    releaseUrl: remote?.releaseUrl ?? `https://github.com/${REPO_SLUG}`,
    installMethod,
    checkedAt: Date.now(),
  };

  if (remote) {
    writeCache(result);
  }
  return result;
}

/**
 * Zero-latency startup check: prints a crisp update toast immediately if a newer
 * version is already cached, and triggers a silent background refresh if stale.
 */
export function notifyAndRefreshUpdateInBackground(): void {
  if (process.env.JEXXXUS_NO_UPDATE_CHECK === "1") return;
  const currentVersion = getCurrentVersion();
  const cached = readCache();

  if (cached?.latestVersion && isNewerVersion(cached.latestVersion, currentVersion)) {
    console.log(
      chalk.hex("#FF1A8C")("  ✦ Update available: ") +
        chalk.dim(`v${currentVersion}`) +
        chalk.white(" → ") +
        chalk.green.bold(`v${cached.latestVersion}`) +
        chalk.white("  — run ") +
        chalk.cyan.bold("jexxxus update") +
        chalk.dim(" to upgrade\n"),
    );
  }

  if (!cached || Date.now() - cached.checkedAt >= CHECK_TTL_MS) {
    // Detached silent refresh — never blocks CLI exit or throws
    void checkForUpdate({ force: true }).catch(() => {});
  }
}

export async function runSelfUpdate(options?: {
  checkOnly?: boolean;
  force?: boolean;
}): Promise<void> {
  const info = await checkForUpdate({ force: true });

  console.log(
    chalk.dim(`Current version: v${info.currentVersion} (${info.installMethod})`),
  );

  if (!info.latestVersion) {
    console.log(
      chalk.yellow(
        "Could not reach GitHub to check the latest version. Check your connection or pass --force to reinstall.",
      ),
    );
    if (!options?.force) return;
  } else if (!info.updateAvailable && !options?.force) {
    console.log(chalk.green(`✓ jexxxus v${info.currentVersion} is already up to date.`));
    return;
  } else if (info.latestVersion) {
    console.log(
      chalk.hex("#FF1A8C")(
        `✦ Update available: v${info.currentVersion} → v${info.latestVersion}`,
      ),
    );
  }

  if (options?.checkOnly) {
    if (info.updateAvailable) {
      console.log(chalk.cyan("Run `jexxxus update` to install the latest version."));
    }
    return;
  }

  console.log(chalk.cyan("Updating JEXXXUS CLI..."));

  if (info.installMethod === "homebrew") {
    // Refresh tap metadata first so newly pushed Formula/jexxxus.rb versions are seen immediately
    spawnSync("brew", ["update"], { stdio: "inherit" });
    const res = spawnSync("brew", ["upgrade", "blxckbooklabs/tap/jexxxus"], {
      stdio: "inherit",
    });
    if (res.status !== 0) {
      throw new Error("Homebrew update failed. Try manually: brew update && brew upgrade blxckbooklabs/tap/jexxxus");
    }
  } else if (info.installMethod === "git-clone") {
    const steps: Array<[string, string[]]> = [
      ["git", ["pull", "--ff-only", "origin", "main"]],
      ["npm", ["install", "--no-audit", "--no-fund"]],
      ["npm", ["run", "build"]],
    ];
    for (const [cmd, args] of steps) {
      const res = spawnSync(cmd, args, {
        cwd: PACKAGE_ROOT,
        stdio: "inherit",
      });
      if (res.status !== 0) {
        throw new Error(`Command failed: ${cmd} ${args.join(" ")}`);
      }
    }
  } else {
    const pinnedTarget =
      info.latestVersion && SEMVER_RE.test(info.latestVersion)
        ? `${NPM_PACKAGE}@${info.latestVersion}`
        : `${NPM_PACKAGE}@latest`;
    const res = spawnSync("npm", ["install", "-g", pinnedTarget], {
      stdio: "inherit",
    });
    if (res.status !== 0) {
      throw new Error(`Global update failed. Try manually: npm install -g ${pinnedTarget}`);
    }
  }

  clearUpdateCache();
  clearPendingUpdate();
  const nextVersion = getCurrentVersion();
  console.log(chalk.green(`\n✓ JEXXXUS CLI updated cleanly (v${nextVersion}).`));
}

/**
 * If a previous session detected a newer version, auto-update seamlessly on
 * startup (opt-out: JEXXXUS_NO_AUTO_UPDATE=1) and re-exec the new binary in-place.
 */
export async function maybeAutoUpdateOnStartup(argv: string[]): Promise<boolean> {
  if (
    process.env.JEXXXUS_NO_AUTO_UPDATE === "1" ||
    process.env.JEXXXUS_AUTO_UPDATED === "1" ||
    !process.stdout.isTTY ||
    !process.stdin.isTTY
  ) {
    return false;
  }

  const subArgs = argv.slice(2);
  if (
    subArgs.some((a) =>
      ["update", "--version", "-V", "--help", "-h"].includes(a),
    )
  ) {
    return false;
  }

  const pending = getPendingUpdate();
  const current = getCurrentVersion();
  if (!pending || !isNewerVersion(pending.version, current)) {
    if (pending) clearPendingUpdate();
    return false;
  }

  // Never silently git-pull + npm-install + build unreviewed main code on startup.
  if (detectInstallMethod() === "git-clone") {
    clearPendingUpdate();
    console.log(
      chalk.hex("#FF1A8C")(
        `✦ JEXXXUS | CLI v${pending.version} available (current v${current}). Run \`jexxxus update\` to pull and rebuild.`,
      ),
    );
    return false;
  }

  console.log(
    chalk.hex("#FF1A8C")(
      `✦ Auto-updating JEXXXUS | CLI v${current} → v${pending.version}...`,
    ),
  );
  try {
    await runSelfUpdate({ force: true });
    clearPendingUpdate();
    const res = spawnSync("jexxxus", subArgs, {
      stdio: "inherit",
      env: { ...process.env, JEXXXUS_AUTO_UPDATED: "1" },
    });
    process.exit(res.status ?? 0);
  } catch (err) {
    clearPendingUpdate();
    console.error(
      chalk.yellow(
        `Auto-update skipped (${err instanceof Error ? err.message : String(err)}). Continuing with v${current}.`,
      ),
    );
    return false;
  }
}

/** Run self-update and immediately relaunch jexxxus in-place (--resume). */
export async function updateAndRestartInPlace(resume = true): Promise<never> {
  await runSelfUpdate({ force: true });
  clearPendingUpdate();
  const relaunchArgs = resume ? ["--resume"] : [];
  const res = spawnSync("jexxxus", relaunchArgs, {
    stdio: "inherit",
    env: { ...process.env, JEXXXUS_AUTO_UPDATED: "1" },
  });
  process.exit(res.status ?? 0);
}
