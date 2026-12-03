#!/bin/sh
# Tries the latest commit on an installed hub before a release: builds it on
# this machine and swaps it in over SSH, keeping a restore point on the hub.
# Needs npm, zig and cargo-zigbuild here; the hub needs only what it has.
#
#   scripts/quick-deploy.sh [--agent] root@主机 [ssh 选项]   测试最新提交
#   scripts/quick-deploy.sh --revert [--data] root@主机 [ssh 选项]
#   scripts/quick-deploy.sh --status|--finish root@主机 [ssh 选项]
#
# Only committed work is built, from a clean checkout, after the checks CI runs
# (the browser suites aside). The build embeds the agents the hub already
# serves, so nodes see the same agent; --agent builds them from agent/ instead.
# The hub side is scripts/quick-deploy-hub.py, sent over SSH and not installed.
set -eu
die() { echo "$*" >&2; exit 1; }
ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
MODE=deploy AGENT='' DATA=''
while [ $# -gt 0 ]; do
  case $1 in
    --agent) AGENT=1 ;;
    --revert) MODE=revert ;;
    --data) DATA=--data ;;
    --status) MODE=status ;;
    --finish) MODE=finish ;;
    -*) die "未知选项：$1" ;;
    *) break ;;
  esac
  shift
done
[ $# -ge 1 ] || die '用法：scripts/quick-deploy.sh [--agent | --revert [--data] | --status | --finish] root@主机 [ssh 选项]'
HOST=$1
shift
# Runs $CMD on the hub; the ssh options are the script's remaining arguments.
run() { ssh "$@" "$HOST" "$CMD"; }
hub() { CMD="python3 -u - $*"; }

if [ "$MODE" != deploy ]; then
  hub "$MODE" $DATA
  run "$@" < "$ROOT/scripts/quick-deploy-hub.py"
  exit
fi
command -v cargo-zigbuild >/dev/null || die '缺少 cargo-zigbuild：brew install zig && cargo install cargo-zigbuild'

CMD='uname -m; test -f /opt/node-manager-hub/tools/hub-lifecycle.py &&
  systemctl show -p ExecStart --value node-manager-hub | tr " " "\n" | sed -n "/^--listen$/{n;p;}"'
probe=$(run "$@")
arch=$(echo "$probe" | sed -n 1p)
listen=$(echo "$probe" | sed -n 2p)
[ -n "$listen" ] || die "$HOST 上没有已安装的后台"
case $listen in '[::]:'* | '0.0.0.0:'*) listen=127.0.0.1:${listen##*:} ;; esac
case $arch in
  x86_64 | aarch64) TARGET=$arch-unknown-linux-musl ;;
  *) die "不支持的架构：$arch" ;;
esac

# A clean checkout of HEAD, kept between runs; builds share one target directory.
COMMIT=$(git -C "$ROOT" rev-parse HEAD)
[ -z "$(git -C "$ROOT" status --porcelain)" ] || echo '注意：未提交的修改不会部署'
WORK=${XDG_CACHE_HOME:-$HOME/.cache}/nodehelm-quick-deploy
[ -e "$WORK/.git" ] || { git -C "$ROOT" worktree prune; git -C "$ROOT" worktree add -q --detach "$WORK" "$COMMIT"; }
git -C "$WORK" checkout -q --force --detach "$COMMIT"
git -C "$WORK" clean -q -fdx -e target -e node_modules
export CARGO_TARGET_DIR="$ROOT/target/quick-deploy" NODE_OPTIONS="--experimental-strip-types --no-warnings"
cd "$WORK"
for app in web-admin web-theme; do
  [ -e "$app/node_modules" ] || ln -s "$ROOT/$app/node_modules" "$app/node_modules"
  (cd "$app" && npm run --silent lint >/dev/null && npm test >/dev/null && npm run --silent build >/dev/null) || die "$app 检查未通过"
done
echo '前端检查通过'
cargo fmt --all --check || die 'cargo fmt 未通过'
cargo clippy --quiet --all-targets --locked -- -D warnings || die 'clippy 未通过'
cargo test --quiet --locked >/dev/null || die 'cargo test 未通过'
python3 -m unittest discover -s management/tests >/dev/null 2>&1 || die '管理组件测试未通过'
cargo build --quiet --locked
python3 management/tests/integration_http.py "$CARGO_TARGET_DIR/debug/monitor-hub" >/dev/null || die '接口集成测试未通过'
echo '后台检查通过'

# A hub serves both architectures' agents, so both go into the build.
mkdir -p target/agents
for a in x86_64 aarch64; do
  out=target/agents/monitor-agent-$a-unknown-linux-musl
  if [ -n "$AGENT" ]; then
    cargo zigbuild --quiet --release --locked --manifest-path agent/Cargo.toml --target "$a-unknown-linux-musl"
    cp "$CARGO_TARGET_DIR/$a-unknown-linux-musl/release/monitor-agent" "$out"
  else
    CMD="curl -fsS http://$listen/agent/$a"
    run "$@" > "$out" || die "后台没有提供 $a 监控 Agent，改用 --agent 在本机构建"
  fi
done
NODEHELM_REQUIRE_AGENTS=1 cargo zigbuild --quiet --release --locked --target "$TARGET"

CMD='umask 077 && d=$(mktemp -d) && cat > "$d/monitor-hub" && echo "$d/monitor-hub"'
candidate=$(run "$@" < "$CARGO_TARGET_DIR/$TARGET/release/monitor-hub")
hub deploy "$candidate"
run "$@" < "$ROOT/scripts/quick-deploy-hub.py"
echo "已部署 $(git rev-parse --short HEAD)"
