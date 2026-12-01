import { assets } from "./assets.ts"
import { config } from "./config.ts"
import { sha256 } from "./util.ts"

/** Bump to rebuild every install's disks when the script below changes meaning. */
const VERSION = "1"
const APT = ["git", "zstd", "ca-certificates", "curl", "unzip", "xz-utils", "procps", "jq"]

export const toolchainDigest = (): Promise<string> =>
  sha256(JSON.stringify([VERSION, APT, config().toolchain, assets.homeDigest]))

/** Runs once on Cloudflare's managed Debian image. No Docker and no image push is needed to install cf-ci. */
export const toolchainScript = (publicUrl: string): string => `set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends ${[...APT, ...config().toolchain.apt].map((p) => `'${p.replaceAll("'", "")}'`).join(" ")} >/dev/null
rm -rf /var/lib/apt/lists/*
mkdir -p /opt/cf-ci /workspace
curl -fsSL '${publicUrl}/runner/${assets.homeDigest}.tgz' -o /tmp/home.tgz
echo '${assets.homeDigest}  /tmp/home.tgz' | sha256sum -c - >/dev/null
tar xzf /tmp/home.tgz -C /opt/cf-ci && rm /tmp/home.tgz
cd /opt/cf-ci && npm install --omit=dev --no-audit --no-fund --silent
git config --system advice.detachedHead false
git config --system gc.auto 0
${config().toolchain.run}
sync
`
