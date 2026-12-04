import { assets } from "./assets.ts"
import { config, toolchainKeepDocs, type Env } from "./config.ts"
import { sha256 } from "./util.ts"

/** Bump to rebuild every install's disks when the script below changes meaning. */
const VERSION = "5"
/**
 * On every machine before a job starts. The second line is what jobs most often install themselves: a C toolchain
 * for native modules, Python, and `eatmydata`, which lets the runner turn fsync into nothing (runner fastdisk.ts).
 * Installing `build-essential` in a job took about 10 s, most of it unpacking.
 */
const APT = [
  "git", "zstd", "ca-certificates", "curl", "unzip", "xz-utils", "procps", "jq", "e2fsprogs",
  "build-essential", "pkg-config", "python3", "eatmydata",
]

export const toolchainDigest = (env?: Pick<Env, "TOOLCHAIN_KEEP_DOCS">): Promise<string> => {
  const tc = config().toolchain
  // Keep the digest identical to prior versions when keepDocs is unset or false; only change when true.
  const spec = toolchainKeepDocs(env, tc) ? { apt: tc.apt, run: tc.run, keepDocs: true } : { apt: tc.apt, run: tc.run }
  return sha256(JSON.stringify([VERSION, APT, spec, assets.homeDigest]))
}

const NODOC_SETUP = `# What CI images usually set: no docs, man pages or translations unpacked, no man-db rebuild after each install,
# no translated package descriptions fetched. Measured: dpkg's configure step is most of a small apt install.
cat > /etc/dpkg/dpkg.cfg.d/01-cf-ci-nodoc <<'CFCI'
path-exclude=/usr/share/doc/*
path-include=/usr/share/doc/*/copyright
path-exclude=/usr/share/man/*
path-exclude=/usr/share/info/*
path-exclude=/usr/share/locale/*
path-include=/usr/share/locale/locale.alias
CFCI
echo 'Acquire::Languages "none";' > /etc/apt/apt.conf.d/99-cf-ci
rm -f /var/lib/man-db/auto-update
`

/** Runs once on Cloudflare's managed Debian image. No Docker and no image push is needed to install cf-ci. */
export const toolchainScript = (publicUrl: string, env?: Pick<Env, "TOOLCHAIN_KEEP_DOCS">): string => `set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
${toolchainKeepDocs(env) ? "" : NODOC_SETUP}apt-get update -qq
apt-get install -y -qq --no-install-recommends ${[...APT, ...config().toolchain.apt].map((p) => `'${p.replaceAll("'", "")}'`).join(" ")} >/dev/null
rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb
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
