const repository = "sonREvenge/Alyp";
const hour = 60 * 60 * 1000;

function versionParts(tag) {
  if (typeof tag !== "string" || !/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)(\.(0|[1-9]\d*))?$/.test(tag)) return null;
  const [major, minor, patch = 0] = tag.replace(/^v/, "").split(".").map(Number);
  const parts = [major, minor, patch];
  return parts.every(Number.isSafeInteger) ? parts : null;
}

function newerRelease(release, installed) {
  if (!release || release.draft !== false || release.prerelease !== false) return null;
  const candidate = versionParts(release.tag_name);
  const current = versionParts(installed);
  if (!candidate || !current) return null;
  const difference = candidate.findIndex((value, i) => value !== current[i]);
  return difference >= 0 && candidate[difference] > current[difference] ? release.tag_name : null;
}

function releaseNotice(installed, fetchRelease) {
  let latest = null;
  let nextCheck = 0;
  let pending;
  async function check() {
    try {
      const response = await fetchRelease(`https://api.github.com/repos/${repository}/releases/latest`, {
        headers: { Accept: "application/vnd.github+json" },
        credentials: "omit",
        signal: AbortSignal.timeout(8000),
      });
      if (response.status === 404) latest = null;
      else {
        if (!response.ok) throw Error("Release check failed");
        latest = newerRelease(await response.json(), installed);
      }
      nextCheck = Date.now() + hour;
    } catch {
      nextCheck = Date.now() + 5 * 60 * 1000;
    } finally {
      pending = null;
    }
    return latest;
  }
  return {
    check() {
      if (Date.now() < nextCheck) return latest;
      return pending ??= check();
    },
    url() {
      return latest && `https://github.com/${repository}/releases/tag/${latest}`;
    },
  };
}

module.exports = { releaseNotice };
