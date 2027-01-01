// SPDX-License-Identifier: MIT
import { compareSemver, parseSemver } from "@/lib/semver";
import { config } from "./config";

export const REPO_URL = "https://github.com/DMing623/PicGalleryServer";
export const RELEASES_URL = `${REPO_URL}/releases`;
export const LATEST_RELEASE_URL = `${REPO_URL}/releases/latest`;
export const GHCR_IMAGE = "ghcr.io/dming623/picgalleryserver:latest";

const GHCR_REPO = "dming623/picgalleryserver";
const RAW_VERSION_URL = "https://raw.githubusercontent.com/DMing623/PicGalleryServer/main/VERSION";
const CACHE_TTL_MS = 30 * 60 * 1000;
const ERROR_TTL_MS = 2 * 60 * 1000;
const FORCE_COOLDOWN_MS = 15 * 1000;
const FETCH_TIMEOUT_MS = 8000;

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  source: "ghcr" | "github" | null;
  imageTag: string;
  imageDigest: string | null;
  imageCreatedAt: string | null;
  revision: string | null;
  releaseUrl: string;
  checkedAt: string;
  error: string | null;
}

interface UpdateCache {
  at: number;
  result: UpdateCheckResult | null;
  inflight: Promise<UpdateCheckResult> | null;
}

const holder = globalThis as typeof globalThis & { __pgsUpdateCheck?: UpdateCache };

function getCache(): UpdateCache {
  if (!holder.__pgsUpdateCheck) {
    holder.__pgsUpdateCheck = { at: 0, result: null, inflight: null };
  }
  return holder.__pgsUpdateCheck;
}

export { compareSemver, parseSemver };

async function fetchJson<T>(url: string, headers: Record<string, string> = {}): Promise<{ data: T; headers: Headers }> {
  const res = await fetch(url, {
    headers: { "user-agent": `PicGalleryServer/${config.version}`, ...headers },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { data: (await res.json()) as T, headers: res.headers };
}

interface OciManifestIndex {
  manifests?: Array<{
    mediaType?: string;
    digest: string;
    platform?: { architecture?: string; os?: string };
  }>;
  config?: { digest: string };
}

interface OciImageConfig {
  config?: {
    Labels?: Record<string, string>;
  };
}

/** 通过 GHCR 匿名拉取 latest(main)镜像的 OCI 标签读取最新版本与构建信息 */
async function probeGhcrMainImage(): Promise<{
  version: string;
  digest: string | null;
  createdAt: string | null;
  revision: string | null;
}> {
  const { data: tok } = await fetchJson<{ token?: string }>(
    `https://ghcr.io/token?scope=repository:${GHCR_REPO}:pull&service=ghcr.io`,
  );
  if (!tok.token) throw new Error("未取得镜像仓库访问令牌");

  const authHeaders = { authorization: `Bearer ${tok.token}` };
  const acceptIndex = [
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
  ].join(", ");

  const top = await fetchJson<OciManifestIndex>(
    `https://ghcr.io/v2/${GHCR_REPO}/manifests/latest`,
    { ...authHeaders, accept: acceptIndex },
  );

  const indexDigest = top.headers.get("docker-content-digest");
  let manifest = top.data;
  if (Array.isArray(manifest.manifests) && manifest.manifests.length > 0) {
    const preferArch = process.arch === "arm64" ? "arm64" : "amd64";
    const picked =
      manifest.manifests.find((m) => m.platform?.os === "linux" && m.platform?.architecture === preferArch) ??
      manifest.manifests.find((m) => m.platform?.os === "linux" && m.platform?.architecture && m.platform.architecture !== "unknown") ??
      manifest.manifests[0];
    const sub = await fetchJson<OciManifestIndex>(
      `https://ghcr.io/v2/${GHCR_REPO}/manifests/${picked.digest}`,
      {
        ...authHeaders,
        accept: "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
      },
    );
    manifest = sub.data;
  }

  const configDigest = manifest.config?.digest;
  if (!configDigest) throw new Error("镜像清单缺少配置摘要");

  const { data: imgCfg } = await fetchJson<OciImageConfig>(
    `https://ghcr.io/v2/${GHCR_REPO}/blobs/${configDigest}`,
    authHeaders,
  );
  const labels = imgCfg.config?.Labels ?? {};
  const rawVer = labels["org.opencontainers.image.version"] ?? "";
  const parsed = parseSemver(rawVer);
  if (!parsed) throw new Error("镜像标签缺少有效版本号");

  return {
    version: parsed.join("."),
    digest: indexDigest || configDigest,
    createdAt: labels["org.opencontainers.image.created"] ?? null,
    revision: labels["org.opencontainers.image.revision"] ?? null,
  };
}

/** 备用检测:读取 GitHub main 分支 VERSION 文件与 latest release 跳转标签(不消耗 GitHub REST API 配额) */
async function probeGithubMainFallback(): Promise<{ version: string; releaseUrl: string }> {
  const res = await fetch(RAW_VERSION_URL, {
    headers: { "user-agent": `PicGalleryServer/${config.version}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub VERSION HTTP ${res.status}`);
  const raw = (await res.text()).trim();
  const parsed = parseSemver(raw);
  if (!parsed) throw new Error("GitHub VERSION 格式无效");
  const version = parsed.join(".");

  let releaseUrl = `${REPO_URL}/releases/tag/v${version}`;
  try {
    const rel = await fetch(LATEST_RELEASE_URL, {
      method: "HEAD",
      redirect: "manual",
      headers: { "user-agent": `PicGalleryServer/${config.version}` },
      signal: AbortSignal.timeout(4000),
    });
    const loc = rel.headers.get("location");
    if (loc && /\/releases\/tag\/v?\d+\.\d+\.\d+/.test(loc)) {
      releaseUrl = loc.startsWith("http") ? loc : `https://github.com${loc}`;
    }
  } catch {
    /* 跳转探针失败时回退拼接 tag 地址 */
  }
  return { version, releaseUrl };
}

async function runCheck(): Promise<UpdateCheckResult> {
  const currentVersion = config.version;
  const checkedAt = new Date().toISOString();

  try {
    const ghcr = await probeGhcrMainImage();
    const hasUpdate = compareSemver(ghcr.version, currentVersion) > 0;
    return {
      currentVersion,
      latestVersion: ghcr.version,
      hasUpdate,
      source: "ghcr",
      imageTag: GHCR_IMAGE,
      imageDigest: ghcr.digest,
      imageCreatedAt: ghcr.createdAt,
      revision: ghcr.revision,
      releaseUrl: `${REPO_URL}/releases/tag/v${ghcr.version}`,
      checkedAt,
      error: null,
    };
  } catch (ghcrErr) {
    try {
      const gh = await probeGithubMainFallback();
      const hasUpdate = compareSemver(gh.version, currentVersion) > 0;
      return {
        currentVersion,
        latestVersion: gh.version,
        hasUpdate,
        source: "github",
        imageTag: GHCR_IMAGE,
        imageDigest: null,
        imageCreatedAt: null,
        revision: null,
        releaseUrl: gh.releaseUrl,
        checkedAt,
        error: null,
      };
    } catch (ghErr) {
      const reason = ghcrErr instanceof Error ? ghcrErr.message : String(ghcrErr);
      const fbReason = ghErr instanceof Error ? ghErr.message : String(ghErr);
      return {
        currentVersion,
        latestVersion: null,
        hasUpdate: false,
        source: null,
        imageTag: GHCR_IMAGE,
        imageDigest: null,
        imageCreatedAt: null,
        revision: null,
        releaseUrl: LATEST_RELEASE_URL,
        checkedAt,
        error: `无法获取最新版本(${reason}; ${fbReason})`,
      };
    }
  }
}

export async function checkLatestVersion(force = false): Promise<UpdateCheckResult> {
  const cache = getCache();
  const now = Date.now();
  if (cache.result) {
    const age = now - cache.at;
    const ttl = cache.result.error ? ERROR_TTL_MS : CACHE_TTL_MS;
    if ((!force && age < ttl) || (force && age < FORCE_COOLDOWN_MS)) {
      return cache.result;
    }
  }
  if (cache.inflight) return cache.inflight;

  cache.inflight = runCheck()
    .then((result) => {
      cache.result = result;
      cache.at = Date.now();
      return result;
    })
    .finally(() => {
      cache.inflight = null;
    });
  return cache.inflight;
}
