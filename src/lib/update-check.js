// The release check: what GitHub published, and whether it is newer than the
// running extension.
//
// Nothing that comes back from the network is trusted. The tag has to be a
// strict version, the release has to be a real release (no draft, no
// prerelease), and the address of the release page is rebuilt from the
// version instead of being taken from the answer. The values that are kept are
// plain text: they are shown in the panel, never written into the page as
// markup.

export const RELEASE_REPO = 'lolotam/Postora_Browser_Agent';
export const RELEASE_API = 'https://api.github.com';
export const LATEST_RELEASE_URL = `${RELEASE_API}/repos/${RELEASE_REPO}/releases/latest`;
// The tag of a release is "v" and three numbers, and nothing else.
const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
// A strict version: no leading zeros, no prerelease, no build metadata.
const STRICT_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** The parts of a strict version, or null when the text is not one. */
export function parseSemver(value) {
  const match = STRICT_VERSION.exec(String(value ?? '').trim());
  if (!match) return null;
  const [major, minor, patch] = match.slice(1).map(Number);
  if (![major, minor, patch].every((part) => Number.isSafeInteger(part))) return null;
  return { major, minor, patch };
}

/**
 * Compares two versions: 1 when the first is newer, -1 when it is older, 0
 * when they are the same, and null when one of them is not a strict version.
 * A version that cannot be read is never newer than anything.
 */
export function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return null;
  for (const part of ['major', 'minor', 'patch']) {
    if (a[part] > b[part]) return 1;
    if (a[part] < b[part]) return -1;
  }
  return 0;
}

/** True only for a strict version that is strictly newer than the current one. */
export function isNewerVersion(candidate, current) {
  const result = compareSemver(candidate, current);
  return result !== null && result > 0;
}

/** The page of a release, built here and never taken from an answer. */
export function releasePageUrl(version) {
  return `https://github.com/${RELEASE_REPO}/releases/tag/v${version}`;
}

/**
 * The address of the release page, when the answer names the release of this
 * repository on github.com. Anything else is replaced by the address this
 * module builds, so a hostile answer cannot point the panel somewhere else.
 */
function safeHtmlUrl(value, version) {
  const fallback = releasePageUrl(version);
  if (typeof value !== 'string' || !value) return fallback;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return fallback;
    if (url.hostname !== 'github.com') return fallback;
    if (!url.pathname.startsWith(`/${RELEASE_REPO}/releases/`)) return fallback;
    return url.toString();
  } catch {
    return fallback;
  }
}

/** A date the answer may carry, as an ISO string, or null. */
function safeDate(value) {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  return new Date(time).toISOString();
}

/**
 * What the latest release means for this extension: null when there is nothing
 * to install (no release, a draft, a prerelease, the same version, an older
 * version, or a tag that is not a version).
 */
export function readReleaseInfo(payload, { currentVersion, now = Date.now() } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.draft === true || payload.prerelease === true) return null;
  const tag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : '';
  const match = RELEASE_TAG.exec(tag);
  if (!match) return null;
  const version = `${match[1]}.${match[2]}.${match[3]}`;
  if (!isNewerVersion(version, currentVersion)) return null;
  return {
    version,
    htmlUrl: safeHtmlUrl(payload.html_url, version),
    publishedAt: safeDate(payload.published_at),
    checkedAt: now,
  };
}

/**
 * Asks GitHub for the latest release. No token is sent and no cookie is
 * carried: the answer is public, and a signed-in request would say more than
 * the check needs to say.
 *
 * A 304 means the release did not change since the last check, so the caller
 * keeps what it already knows.
 */
export async function fetchLatestRelease({ fetchImpl = globalThis.fetch, etag = null, timeoutMs = 20000 } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('no-fetch');
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
  if (etag) headers['if-none-match'] = etag;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(LATEST_RELEASE_URL, {
      headers,
      signal: controller.signal,
      credentials: 'omit',
      cache: 'no-cache',
    });
    const nextEtag = typeof response.headers?.get === 'function' ? response.headers.get('etag') : null;
    if (response.status === 304) return { notModified: true, etag: nextEtag ?? etag ?? null, payload: null };
    if (!response.ok) throw new Error(`release-http-${response.status}`);
    const payload = await response.json();
    return { notModified: false, etag: nextEtag ?? null, payload };
  } finally {
    clearTimeout(timer);
  }
}
