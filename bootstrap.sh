#!/usr/bin/env bash
set -euo pipefail

# ---------------------------------------------------------------------------
# The ONE command someone actually runs on a fresh VPS:
#
#   curl -fsSL https://raw.githubusercontent.com/<owner>/<repo>/main/bootstrap.sh | sudo bash
#
# This file is NOT versioned with releases -- it lives at a fixed URL and is
# always "current", so it can safely just be "download whatever the latest
# release is, then hand off to the real installer that shipped inside it."
# Keeping this script tiny and stable means it basically never needs to
# change, even as the app and the real installer evolve.
# ---------------------------------------------------------------------------

REPO_OWNER="${NMS_REPO_OWNER:-thtnstpdby-amoron}"
REPO_NAME="${NMS_REPO_NAME:-network-management-system}"

# Everything is in a function, so that bash has read the whole script before it
# starts: with "curl | sudo bash" the script itself is standard input. Questions
# are therefore read from the terminal (/dev/tty).
main() {
    if [[ $EUID -ne 0 ]]; then
        echo "Run this as root (sudo bash, or pipe into sudo bash)." >&2
        exit 1
    fi

    # A public repo needs no token. A private one: it is asked for below, or
    # given beforehand in NMS_GITHUB_TOKEN.
    local token="${NMS_GITHUB_TOKEN:-}"
    local work_dir release_json http_code download_url release_tag
    local -a auth=()
    [[ -n "$token" ]] && auth=(-H "Authorization: Bearer ${token}")

    work_dir=$(mktemp -d)
    release_json="$work_dir/release.json"

    echo "Fetching latest release of ${REPO_OWNER}/${REPO_NAME}..."
    http_code=$(fetch_release)

    # GitHub answers 404 for a private repo, as for one that does not exist.
    if [[ -z "$token" && "$http_code" =~ ^(401|403|404)$ ]]; then
        echo "Not available without a token (HTTP ${http_code}): the repo is private, has no release yet, or its name is wrong."
        read -rsp "GitHub token with read access to the repo (empty to stop): " token < /dev/tty
        echo
        [[ -z "$token" ]] && exit 1
        auth=(-H "Authorization: Bearer ${token}")
        http_code=$(fetch_release)
    fi

    if [[ "$http_code" != "200" ]]; then
        echo "GitHub refused the request (HTTP ${http_code}). Check the repo name, the token, and that a release exists." >&2
        exit 1
    fi

    download_url=$(grep -o '"url": *"[^"]*releases/assets/[0-9]*"' "$release_json" | head -1 | sed 's/.*"\(https[^"]*\)"/\1/' || true)
    release_tag=$(grep -o '"tag_name": *"[^"]*"' "$release_json" | head -1 | sed 's/.*"tag_name": *"\([^"]*\)"/\1/' || true)

    if [[ -z "$download_url" ]]; then
        echo "The latest release has no installable file. Check that the release workflow has finished." >&2
        exit 1
    fi

    echo "Downloading ${release_tag}..."
    curl -fsSL "${auth[@]}" \
        -H "Accept: application/octet-stream" \
        -o "$work_dir/release.tar.gz" "$download_url"

    echo "Extracting release..."
    tar -xzf "$work_dir/release.tar.gz" -C "$work_dir"

    echo "Handing off to the installer..."
    export NMS_REPO_OWNER="$REPO_OWNER"
    export NMS_REPO_NAME="$REPO_NAME"
    export NMS_RELEASE_TAG="$release_tag"
    export NMS_SOURCE_DIR="$work_dir/nms"

    bash "$work_dir/nms/installer/install.sh" < /dev/tty
}

# Saves the release info and prints the HTTP status. Uses the variables of main.
fetch_release() {
    curl -sSL "${auth[@]}" \
        -H "Accept: application/vnd.github+json" \
        -o "$release_json" -w '%{http_code}' \
        "https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest"
}

main
