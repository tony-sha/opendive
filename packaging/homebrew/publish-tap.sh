#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_CASK="${SCRIPT_DIR}/opendive.rb"
DEFAULT_TAP_REPO="${HOMEBREW_TAP_REPO:-tony-sha/homebrew-tap}"
DEFAULT_CASK_RELPATH="Casks/opendive.rb"
DEFAULT_BRANCH="main"

DRY_RUN=0
SYNC_LOCAL=0
VERSION_OVERRIDE=""
SHA256_OVERRIDE=""
DMG_PATH=""
TAP_REPO="${DEFAULT_TAP_REPO}"
TAP_DIR=""
CASK_RELPATH="${DEFAULT_CASK_RELPATH}"
BRANCH="${DEFAULT_BRANCH}"

WORK_DIR=""
ASKPASS_SCRIPT=""

cleanup() {
  if [[ -n "${ASKPASS_SCRIPT}" && -f "${ASKPASS_SCRIPT}" ]]; then
    rm -f "${ASKPASS_SCRIPT}"
  fi
  if [[ -n "${WORK_DIR}" && -d "${WORK_DIR}" ]]; then
    rm -rf "${WORK_DIR}"
  fi
}
trap cleanup EXIT INT TERM

usage() {
  cat <<'EOF'
Usage: publish-tap.sh [options]

Reads packaging/homebrew/opendive.rb and idempotently publishes the Cask formula
to the Homebrew tap repository (default: tony-sha/homebrew-tap, Casks/opendive.rb).

Options:
  --dry-run              Validate and preview the rendered Cask without pushing
  --version <ver>        Override cask version (leading 'v' is stripped)
  --sha256 <hex>         Override cask sha256 checksum (64 hex chars)
  --dmg <path>           Compute sha256 from a local .dmg file
  --tap-repo <owner/repo> Target GitHub tap repository (default: tony-sha/homebrew-tap)
  --tap-dir <path>       Use an existing local clone of the tap repository
  --cask-relpath <path>  Relative path inside tap repo (default: Casks/opendive.rb)
  --branch <name>        Target branch inside tap repo (default: main)
  --sync-local           Also update packaging/homebrew/opendive.rb when overrides are given
  -h, --help             Show this help message

Environment:
  HOMEBREW_TAP_TOKEN     Optional GitHub token used via GIT_ASKPASS when pushing
  GITHUB_TOKEN           Fallback GitHub token if HOMEBREW_TAP_TOKEN is unset
  HOMEBREW_TAP_REPO      Default tap repository override
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --sync-local)
      SYNC_LOCAL=1
      shift
      ;;
    --version)
      [[ $# -ge 2 ]] || { echo "Error: --version requires an argument" >&2; exit 1; }
      VERSION_OVERRIDE="$2"
      shift 2
      ;;
    --sha256)
      [[ $# -ge 2 ]] || { echo "Error: --sha256 requires an argument" >&2; exit 1; }
      SHA256_OVERRIDE="$2"
      shift 2
      ;;
    --dmg)
      [[ $# -ge 2 ]] || { echo "Error: --dmg requires an argument" >&2; exit 1; }
      DMG_PATH="$2"
      shift 2
      ;;
    --tap-repo)
      [[ $# -ge 2 ]] || { echo "Error: --tap-repo requires an argument" >&2; exit 1; }
      TAP_REPO="$2"
      shift 2
      ;;
    --tap-dir)
      [[ $# -ge 2 ]] || { echo "Error: --tap-dir requires an argument" >&2; exit 1; }
      TAP_DIR="$2"
      shift 2
      ;;
    --cask-relpath)
      [[ $# -ge 2 ]] || { echo "Error: --cask-relpath requires an argument" >&2; exit 1; }
      CASK_RELPATH="$2"
      shift 2
      ;;
    --branch)
      [[ $# -ge 2 ]] || { echo "Error: --branch requires an argument" >&2; exit 1; }
      BRANCH="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ ! -f "${SOURCE_CASK}" ]]; then
  echo "Error: Source cask not found at ${SOURCE_CASK}" >&2
  exit 1
fi

if ! grep -q '^cask "opendive" do' "${SOURCE_CASK}"; then
  echo "Error: ${SOURCE_CASK} does not look like a valid OpenDive Homebrew Cask" >&2
  exit 1
fi

if [[ "${CASK_RELPATH}" == /* || "${CASK_RELPATH}" == *".."* ]]; then
  echo "Error: Unsafe --cask-relpath: ${CASK_RELPATH}" >&2
  exit 1
fi

if [[ -n "${TAP_REPO}" && ! "${TAP_REPO}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "Error: Invalid --tap-repo format (expected owner/repo): ${TAP_REPO}" >&2
  exit 1
fi

SOURCE_VERSION="$(awk '/^[[:space:]]*version[[:space:]]+"/{gsub(/"/,"",$2); print $2; exit}' "${SOURCE_CASK}")"
SOURCE_SHA256="$(awk '/^[[:space:]]*sha256[[:space:]]+"/{gsub(/"/,"",$2); print $2; exit}' "${SOURCE_CASK}")"

VERSION="${VERSION_OVERRIDE:-${SOURCE_VERSION}}"
VERSION="${VERSION#v}"

if [[ ! "${VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$ ]]; then
  echo "Error: Invalid semver version '${VERSION}'" >&2
  exit 1
fi

if [[ -n "${DMG_PATH}" ]]; then
  if [[ ! -f "${DMG_PATH}" ]]; then
    echo "Error: DMG file not found: ${DMG_PATH}" >&2
    exit 1
  fi
  SHA256="$(shasum -a 256 "${DMG_PATH}" | awk '{print $1}')"
elif [[ -n "${SHA256_OVERRIDE}" ]]; then
  SHA256="${SHA256_OVERRIDE}"
else
  SHA256="${SOURCE_SHA256}"
fi

SHA256="$(printf '%s' "${SHA256}" | tr '[:upper:]' '[:lower:]')"
if [[ ! "${SHA256}" =~ ^[0-9a-f]{64}$ ]]; then
  echo "Error: Invalid sha256 checksum (expected 64 hex chars): '${SHA256}'" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/opendive-tap-publish.XXXXXX")"
RENDERED_CASK="${WORK_DIR}/opendive.rb"

awk -v ver="${VERSION}" -v sum="${SHA256}" '
  BEGIN { replaced_ver = 0; replaced_sha = 0 }
  /^[[:space:]]*version[[:space:]]+"[^"]+"/ && !replaced_ver {
    sub(/"[^"]+"/, "\"" ver "\"")
    replaced_ver = 1
  }
  /^[[:space:]]*sha256[[:space:]]+"[^"]+"/ && !replaced_sha {
    sub(/"[^"]+"/, "\"" sum "\"")
    replaced_sha = 1
  }
  { print }
  END {
    if (!replaced_ver || !replaced_sha) {
      exit 2
    }
  }
' "${SOURCE_CASK}" > "${RENDERED_CASK}"

if command -v ruby >/dev/null 2>&1; then
  ruby -c "${RENDERED_CASK}" >/dev/null
fi

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "[dry-run] Tap repo      : ${TAP_REPO} (branch: ${BRANCH})"
  echo "[dry-run] Target file   : ${CASK_RELPATH}"
  echo "[dry-run] Version       : ${VERSION}"
  echo "[dry-run] SHA-256       : ${SHA256}"
  echo "[dry-run] Install cmd   : brew install --cask ${TAP_REPO%%/*}/tap/opendive"
  if [[ -n "${TAP_DIR}" && -f "${TAP_DIR}/${CASK_RELPATH}" ]]; then
    if cmp -s "${RENDERED_CASK}" "${TAP_DIR}/${CASK_RELPATH}"; then
      echo "[dry-run] Status        : already up-to-date (no changes)"
    else
      echo "[dry-run] Diff vs ${TAP_DIR}/${CASK_RELPATH}:"
      diff -u "${TAP_DIR}/${CASK_RELPATH}" "${RENDERED_CASK}" || true
    fi
  else
    echo "[dry-run] Rendered Cask :"
    cat "${RENDERED_CASK}"
  fi
  exit 0
fi

if [[ "${SYNC_LOCAL}" -eq 1 ]]; then
  if ! cmp -s "${RENDERED_CASK}" "${SOURCE_CASK}"; then
    cp "${RENDERED_CASK}" "${SOURCE_CASK}"
    echo "Updated local source cask: ${SOURCE_CASK}"
  fi
fi

REPO_CHECKOUT="${TAP_DIR}"
IS_TEMP_CLONE=0

AUTH_TOKEN="${HOMEBREW_TAP_TOKEN:-${GITHUB_TOKEN:-}}"
if [[ -n "${AUTH_TOKEN}" ]]; then
  ASKPASS_SCRIPT="${WORK_DIR}/git-askpass.sh"
  cat > "${ASKPASS_SCRIPT}" <<'ASKPASS'
#!/usr/bin/env bash
case "$1" in
  *Username*) printf '%s\n' "x-access-token" ;;
  *) printf '%s\n' "${OPENDIVE_GIT_TOKEN}" ;;
esac
ASKPASS
  chmod 700 "${ASKPASS_SCRIPT}"
  export GIT_ASKPASS="${ASKPASS_SCRIPT}"
  export GIT_TERMINAL_PROMPT=0
  export OPENDIVE_GIT_TOKEN="${AUTH_TOKEN}"
fi

if [[ -z "${REPO_CHECKOUT}" ]]; then
  REPO_CHECKOUT="${WORK_DIR}/tap-repo"
  IS_TEMP_CLONE=1
  REMOTE_URL="https://github.com/${TAP_REPO}.git"
  echo "Cloning ${TAP_REPO} (branch: ${BRANCH})..."
  git clone --depth 1 --branch "${BRANCH}" "${REMOTE_URL}" "${REPO_CHECKOUT}"
else
  if [[ ! -d "${REPO_CHECKOUT}/.git" ]]; then
    echo "Error: --tap-dir is not a git repository: ${REPO_CHECKOUT}" >&2
    exit 1
  fi
fi

TARGET_CASK_PATH="${REPO_CHECKOUT}/${CASK_RELPATH}"
mkdir -p "$(dirname "${TARGET_CASK_PATH}")"

if [[ -f "${TARGET_CASK_PATH}" ]] && cmp -s "${RENDERED_CASK}" "${TARGET_CASK_PATH}"; then
  echo "Already up-to-date: ${TAP_REPO}/${CASK_RELPATH} (v${VERSION}, sha256=${SHA256})"
  exit 0
fi

cp "${RENDERED_CASK}" "${TARGET_CASK_PATH}"

pushd "${REPO_CHECKOUT}" >/dev/null
if [[ -z "$(git status --porcelain -- "${CASK_RELPATH}")" ]]; then
  echo "Already up-to-date: ${CASK_RELPATH} (no git diff)"
  popd >/dev/null
  exit 0
fi

if ! git config user.name >/dev/null 2>&1; then
  git config user.name "opendive-release-bot"
fi
if ! git config user.email >/dev/null 2>&1; then
  git config user.email "opendive-release-bot@users.noreply.github.com"
fi

git add -- "${CASK_RELPATH}"
git commit -m "chore(cask): update opendive to v${VERSION}"
git push origin "${BRANCH}"
popd >/dev/null

echo "✓ Published ${CASK_RELPATH} (v${VERSION}) to ${TAP_REPO} (${BRANCH})"
if [[ "${IS_TEMP_CLONE}" -eq 1 ]]; then
  echo "  Install with: brew install --cask ${TAP_REPO%%/*}/tap/opendive"
fi
