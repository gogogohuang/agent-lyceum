// next-skill.mjs
const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const KEYWORDS = new Set(['patch', 'minor', 'major']);

function parse(value, label) {
  const match = typeof value === 'string' ? STABLE.exec(value) : null;
  if (!match) {
    throw new TypeError(`${label} must be a stable semver (X.Y.Z), got ${JSON.stringify(value)}`);
  }
  const parts = match.slice(1).map(Number);
  if (!parts.every(Number.isSafeInteger)) {
    throw new RangeError(`${label} has a component beyond the safe integer range: ${value}`);
  }
  return parts;
}

function compare(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function increment([major, minor, patch], keyword) {
  const next =
    keyword === 'major' ? [major + 1, 0, 0]
    : keyword === 'minor' ? [major, minor + 1, 0]
    : [major, minor, patch + 1];
  if (!next.every(Number.isSafeInteger)) {
    throw new RangeError(`${keyword} bump exceeds the safe integer range`);
  }
  return next;
}

/**
 * Compute the version to stamp into the packed artifact. Never modifies source.
 *
 * @param {string} current Checked-in VERSION.
 * @param {string|null} latest Highest stable skill-v* tag, prefix stripped; null if none.
 * @param {string} bump "patch", "minor", "major", or an explicit stable semver.
 * @returns {string} Version to release.
 */
export function nextSkill(current, latest, bump) {
  const source = parse(current, 'current');
  const released = latest === null ? null : parse(latest, 'latest');
  const isKeyword = KEYWORDS.has(bump);
  const explicit = isKeyword ? null : parse(bump, 'bump');

  // First release: the checked-in version is the release, whatever the keyword.
  if (released === null) {
    if (explicit && compare(explicit, source) !== 0) {
      throw new Error(`first release must match checked-in VERSION ${current}, got ${bump}`);
    }
    return current;
  }

  const target = explicit ?? increment(released, bump);
  const version = target.join('.');

  if (compare(target, released) <= 0) {
    throw new Error(`target ${version} must be greater than latest release ${latest}`);
  }

  // Source staged ahead of the latest release: it must be exactly the target.
  if (compare(source, released) > 0 && compare(source, target) !== 0) {
    throw new Error(
      `ambiguous release: VERSION is staged at ${current}, but ${bump} from ${latest} gives ${version}`,
    );
  }

  return version;
}
