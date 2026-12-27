#!/usr/bin/env bash
# keelwatch 回滚 / 急救工具
#
# 设计前提：永远不要把这个插件装进正在使用的主 profile（web）。验证一律用独立
# profile。但即使真的装错了，这个脚本也能在 DSH 完全启动不了的情况下工作——它
# 只用 bash + python3，不依赖 dsh 命令行能否跑起来。
#
# 用法：
#   ./scripts/rollback.sh status  [profile]   查看该 profile 是否挂了 keelwatch
#   ./scripts/rollback.sh disable [profile]   在 profile patch 里禁用 keelwatch 行（可逆、最快）
#   ./scripts/rollback.sh remove  [profile]   卸载包（走 dsh plugin remove，失败则直接改清单）
#   ./scripts/rollback.sh purge   [profile]   删除整个验证 profile 目录（仅限 keelwatch-*）
#
# profile 省略时默认 keelwatch-verify。

set -euo pipefail

PKG="@kutebai/dsh-keelwatch"
ROW_ID="keelwatch"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
ACTION="${1:-status}"
PROFILE="${2:-keelwatch-verify}"
PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"

die() { printf 'rollback: %s\n' "$*" >&2; exit 1; }
info() { printf 'rollback: %s\n' "$*"; }

[[ "$PROFILE" =~ ^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$ ]] || die "无效的 profile 名称"
[ -d "$PROFILE_DIR" ] && [ ! -L "$PROFILE_DIR" ] || die "profile 目录不存在或为符号链接：$PROFILE_DIR"
[ -f "$PROFILE_DIR/package.json" ] || die "profile 清单缺失：$PROFILE_DIR/package.json"

case "$ACTION" in
  status|disable)
    python3 - "$PROFILE_DIR" "$PKG" "$ROW_ID" "$ACTION" <<'PY'
import json, sys, pathlib, re, tempfile, time
profile_dir, pkg, row_id, action = pathlib.Path(sys.argv[1]), *sys.argv[2:]
manifest = json.loads((profile_dir / 'package.json').read_text())
deps = manifest.get('dependencies', {})
bundles = (manifest.get('dsh', {}).get('profile', {}) or {}).get('bundles', [])
patch = profile_dir / 'cordis.patch.yml'
if patch.is_symlink():
    sys.exit('rollback: 请手工检查符号链接')
original = patch.read_bytes() if patch.exists() else None
text = (original or b'').decode('utf-8')
newline = '\r\n' if '\r\n' in text else '\n'
lines = text.splitlines(keepends=True)
# Only the standard top-level patch syntax is safe to edit without a YAML library.
starts = [i for i, line in enumerate(lines) if re.match(r'^-\s', line)]
matches = [i for i in starts if re.fullmatch(r"""-\s+id:\s*(['"]?)keelwatch\1\s*(?:#.*)?""", lines[i].rstrip())]
selected = matches[0] if len(matches) == 1 else None
flags = []
if selected is not None:
    end = next((i for i in starts if i > selected), len(lines))
    flags = [i for i in range(selected + 1, end) if re.match(r"""^  ['"]?disabled['"]?\s*:""", lines[i])]
disabled = len(flags) == 1 and re.fullmatch(r'  disabled:\s*true\s*(?:#.*)?', lines[flags[0]].rstrip())
if action == 'status':
    print(f"profile       : {profile_dir.name}")
    print(f"dependency    : {deps.get(pkg, '(absent)')}")
    print(f"in bundles    : {pkg in bundles}")
    print(f"row disabled  : {'yes' if disabled else 'no/unknown'}")
    sys.exit(0)
if len(matches) > 1 or len(flags) > 1:
    sys.exit('disable: 配置行重复，请手工检查')
if disabled:
    print(f"disable: {row_id} 已经是 disabled 状态")
    sys.exit(0)
if flags:
    idx = flags[0]
    if not re.fullmatch(r'  disabled:\s*false\s*(?:#.*)?', lines[idx].rstrip()):
        sys.exit('disable: 无法识别 disabled 的值，请手工检查')
    lines[idx] = lines[idx].replace('false', 'true', 1)
elif selected is not None:
    if not lines[selected].endswith('\n'):
        lines[selected] += newline
    lines.insert(selected + 1, '  disabled: true' + newline)
else:
    body = [line for line in lines if line.strip() and not line.lstrip().startswith('#')]
    if len(body) == 1 and body[0].strip() == '[]':
        lines.remove(body[0])
    elif body and (not body[0].startswith('- ') or any(row_id in line for line in body)):
        sys.exit('disable: 无法确认行位置，请手工检查')
    if lines and not lines[-1].endswith('\n'):
        lines.append(newline)
    lines.extend([f'- id: {row_id}{newline}', '  disabled: true' + newline])
with tempfile.NamedTemporaryFile(dir=profile_dir, delete=False) as out:
    tmp = pathlib.Path(out.name)
    out.write(''.join(lines).encode('utf-8'))
try:
    if (patch.read_bytes() if patch.exists() else None) != original:
        sys.exit('disable: 配置已变化，请重试')
    if original is not None:
        backup = patch.with_name(f'{patch.name}.bak-{time.time_ns()}')
        with backup.open('xb') as out:
            backup.chmod(0o600)
            out.write(original)
    tmp.replace(patch)
finally:
    tmp.unlink(missing_ok=True)
print(f"disable: 已在 {patch} 关闭 {row_id} 行（重启 DSH 生效）")
PY
    ;;

  remove)
    if dsh plugin --profile "$PROFILE" remove "$PKG" >/dev/null 2>&1; then
      info "已通过 dsh plugin remove 卸载 $PKG"
    else
      info "dsh 不可用或移除失败，改为直接编辑 profile 清单"
      python3 - "$PROFILE_DIR" "$PKG" <<'PY'
import json, pathlib, sys
profile_dir, pkg = pathlib.Path(sys.argv[1]), sys.argv[2]
manifest_path = profile_dir / 'package.json'
manifest = json.loads(manifest_path.read_text())
manifest.get('dependencies', {}).pop(pkg, None)
profile = manifest.get('dsh', {}).get('profile', {})
bundles = [b for b in profile.get('bundles', []) if b != pkg]
profile['bundles'] = bundles
manifest_path.write_text(json.dumps(manifest, indent=2) + '\n')
print(f"remove: 已从 {manifest_path} 摘除 {pkg}")
PY
      info "依赖目录可能残留，可执行 purge 或手工删除 $PROFILE_DIR/node_modules"
    fi
    ;;

  purge)
    case "$PROFILE" in
      keelwatch-*) ;;
      *) die "refuse: 只允许 purge keelwatch-* 验证 profile；请改用 disable" ;;
    esac
    python3 - "$PROFILE_DIR" <<'PY'
import pathlib, shutil, sys
target = pathlib.Path(sys.argv[1])
shutil.rmtree(target)
print(f"purge: 已删除 {target}")
PY
    ;;

  *)
    die "未知动作：$ACTION（可用：status | disable | remove | purge）"
    ;;
esac
