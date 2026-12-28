#!/bin/bash
# Run only while baking a clean, disposable Linux x64 private disk.
set -euo pipefail
[[ ${1:-} == --bake-private-disk && $(id -u) == 0 && $(uname -sm) == 'Linux x86_64' ]]
[[ ! -e /opt/factory && ! -e /workspace ]] && ! id runner >/dev/null 2>&1 || exit 1
for tool in node npm git runuser flock setpriv prlimit timeout python3; do command -v "$tool" >/dev/null; done
if getent passwd 65532 || getent group 65532; then echo 'Reserve UID and GID 65532 for tests' >&2; exit 1; fi
/usr/bin/python3 -I -c 'import ctypes; ctypes.CDLL("libseccomp.so.2")'
node -e 'if (Number(process.versions.node.split(".")[0]) !== 24) process.exit(1)'
base="$(dirname "$0")/../packages/sandbox/provision/base.sh"
install -d -m 0755 /opt/factory /workspace
python3 -I - "$base" <<'PY'
from pathlib import Path
import json, sys
source = Path(sys.argv[1]).read_text()
packages = json.JSONDecoder().raw_decode(source.split("<<'LOCK'\n", 1)[1])[0]["packages"]
roots = {n: packages["node_modules/"+n]["version"] for n in (
    "@agentclientprotocol/codex-acp", "@agentclientprotocol/claude-agent-acp", "@agentclientprotocol/sdk", "@oven/bun-linux-x64", "zod"
)}
keep = {"": {"dependencies": roots}}
def add(name, parent=""):
    top = "node_modules/"+name
    local = parent+"/"+top
    key = local if local in packages else top
    if key not in packages or key in keep:
        return
    entry = packages[key]
    if not (entry["resolved"].startswith("https://registry.npmjs.org/") and entry["integrity"].startswith("sha512-")):
        raise ValueError("untrusted dependency")
    keep[key] = entry
    for field in ("dependencies", "optionalDependencies", "peerDependencies"):
        for dep in entry.get(field, {}):
            add(dep, key)
for name in roots:
    add(name)
if "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64" not in keep:
    raise ValueError("missing Claude Code runtime")
target = Path("/opt/factory")
(target/"package.json").write_text(json.dumps({"private":True,"type":"module","dependencies":roots}))
(target/"package-lock.json").write_text(json.dumps({"lockfileVersion":3,"requires":True,"packages":keep}))
PY
cd /opt/factory
npm ci --ignore-scripts --no-audit --no-fund --include=optional
for tool in codex codex-acp; do
    test -x "/opt/factory/node_modules/.bin/$tool"
    ln -s "/opt/factory/node_modules/.bin/$tool" "/usr/local/bin/$tool"
done
test -d /opt/factory/node_modules/@openai/codex-linux-x64
ln -s /opt/factory/node_modules/.bin/claude-agent-acp /usr/local/bin/claude-agent-acp
ln -s /opt/factory/node_modules/@oven/bun-linux-x64/bin/bun /usr/local/bin/bun
chown -R root:root /opt/factory
chmod -R a+rX,go-w /opt/factory
useradd --create-home --user-group --shell /bin/bash runner
runuser -u runner -- test -x /usr/local/bin/claude-agent-acp
runuser -u runner -- bun --version
for path in /opt/factory /workspace /usr/local/bin; do
  if runuser -u runner -- test -w "$path"; then exit 1; fi
done
if command -v sudo >/dev/null && runuser -u runner -- sudo -n true; then exit 1; fi

# Keep the platform-specific CLI and its license together. Verify before unpacking.
archive=$(mktemp -d)
trap 'rm -rf "$archive"' EXIT
cd "$archive"
npm pack --ignore-scripts @github/copilot-linux-x64@1.0.129 >/dev/null
python3 -I - <<'PY'
import base64, hashlib, pathlib
with pathlib.Path("github-copilot-linux-x64-1.0.129.tgz").open("rb") as package:
    digest = base64.b64encode(hashlib.file_digest(package, "sha512").digest()).decode()
if digest != "1LcDFLzfkcIRhGK4nyaPLaASjb28THwld+Q1ZLLihVL1ok1AjRk0y7BRzvVvaefQnd1nDTAybAuq/6/XGqw8Rw==":
    raise SystemExit("Unexpected Copilot CLI package")
PY
tar -xzf github-copilot-linux-x64-1.0.129.tgz --no-same-owner
mv package /opt/copilot
chmod -R a+rX,go-w /opt/copilot
ln -s /opt/copilot/copilot /usr/local/bin/copilot
runuser -u runner -- test -x /usr/local/bin/copilot
