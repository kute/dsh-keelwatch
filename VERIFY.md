# Keelwatch 2.0：验证与回滚

从仓库根目录执行。自动验证使用临时 `HOME` 和 `DSH_HOME`；请勿将开发版本装到日常使用的 `web` 或 `desktop`。动态验证会执行本地代码，只传入可信的 DSH 启动器和插件。

## 1. 构建、测试和市场索引

使用 pnpm 11。插件测试覆盖 Node 22、24；以下真实宿主验证建议用 Node 24.22.3 或更高的 24.x。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
pnpm market:check
node lib/cli.js --help
npm pack --dry-run --ignore-scripts
git diff --check
```

判据：类型检查通过，测试无失败，市场索引与 `package.json` 的版本和宿主范围一致，包中有 `cordis.patch.yml`、`lib/index.js`、`lib/client.js` 和 `lib/cli.js`。`lib/` 随源码入库，提交前要重新构建。CI 在干净检出后还会检查重建没有产生差异，并把压缩包安装到临时项目里执行 CLI。

可选：`pnpm measure` 对 `tools/result` 观察器做预热，再输出 20,000 个合成事件的 p50、p95、p99（毫秒）。这个测量只覆盖观察器，不含模型、工具执行或落盘耗时。

## 2. 真实 DSH：headless 和 Web

以下示例适用于 bash / zsh。已有对应 npm 安装目录时可直接把 `lib/bin.js` 的绝对路径传给脚本。桌面版的 `dsh` shell 包装器不能作为 Node 入口。

```sh
hosts="$(mktemp -d)"
for v in 0.3.0-rc.2 0.3.0-rc.5 0.4.0-rc.1; do
  npm install --ignore-scripts --no-audit --no-fund --prefix "$hosts/$v" "@deepseek-ai/dsh@$v"
done
bins=("$hosts"/0.*/node_modules/@deepseek-ai/dsh/lib/bin.js)
node scripts/verify-host.mjs "${bins[@]}"
node scripts/verify-web.mjs "${bins[@]}"
```

- `verify-host` 启动独立 headless profile，使用回环地址上的模拟模型调用只读 `keelwatch_report`。检查插件行激活、宿主版本、请求头、模型侧工具声明、工具结果和运行快照。对比 `0.3.0-rc.5` 与 `0.4.0-rc.1` 时应识别 `workflow` 缺失和 `subagent_fork` 声明变化。
- `verify-web` 需要 Google Chrome。脚本在临时目录创建名为 `web` 的 profile，监听 `127.0.0.1` 随机端口，检查配置、历史、状态接口，遍历桌面与移动宽度的八个标签页，切换语言、筛选并导出示例故障，再验证一次配置写入和备份。退出时清理浏览器、子进程和临时 profile。
- 两个脚本均关闭漂移雷达，避免测试依赖外部 registry。安装 npm 包需要网络或本地缓存。动态验证使用的临时目录不能限制插件访问操作系统资源。

## 3. 用 CLI 比较两个版本

```sh
old="$hosts/0.3.0-rc.5/node_modules/@deepseek-ai/dsh/lib/bin.js"
new="$hosts/0.4.0-rc.1/node_modules/@deepseek-ai/dsh/lib/bin.js"
node lib/cli.js rehearse --allow-exec --bin "$old" --repeat 2 --out "$hosts/before.json"
node lib/cli.js rehearse --allow-exec --bin "$new" --baseline "$hosts/before.json"
```

第二条命令对这两个版本预期返回 `1`，`differences` 中列出上述两个变化。检查 `recorded`、`reportReturned`、`unverified`、`failedBundles` 区分工具差异与启动问题。`--out` 拒绝覆盖已有文件；重跑时改用新文件名。完成验证后可删除本节和上一节创建的临时目录：

```sh
rm -rf -- "${hosts:?}"
```

## 4. 运行记录与离线恢复

下列命令针对**已安装并运行过**的独立 profile。先调用 `keelwatch_report`，等待最多 30 秒或正常退出。查看 `$DSH_HOME/keelwatch/profiles/keelwatch-verify/runtime.json` 是否生成。未设置 `DSH_HOME` 时默认根目录是 `~/.dsh`。

```sh
node lib/cli.js doctor --profile keelwatch-verify
node lib/cli.js preflight --profile keelwatch-verify --target 0.4.0-rc.1
node lib/cli.js sessions --profile keelwatch-verify
node lib/cli.js checkpoint --profile keelwatch-verify
node lib/cli.js scenario --profile keelwatch-verify --tool keelwatch_report --out check-report.json
```

确认运行正常后再保存检查点。每个 profile 只有一个检查点，重复执行会替换旧基线。预检返回 `2` 时查看 `findings`，有些宿主自带插件或 peer 依赖无法从磁盘确认。预检通过仍需验证实际工具调用。

变更后重启该 profile，再调用一次 `keelwatch_report`，等待快照更新：

```sh
node lib/cli.js verify --profile keelwatch-verify --scenario check-report.json
node lib/cli.js diff --profile keelwatch-verify
node lib/cli.js recover --profile keelwatch-verify --dry-run
```

`verify` 可用 `--session` 指定 `sessions` 中的会话代号。`diff` 和恢复预览在宿主无法启动时也能读取磁盘；留意最近观测时间，已有运行快照可能早于本次改动。

需要恢复时，核对 `configChanges`、`canRestoreRow` 和当前 `patch`。将下方 `PATCH_ID` 换成预览返回的 `patch`，不要填 `previousPatch`。

```sh
node lib/cli.js recover --profile keelwatch-verify --confirm PATCH_ID
```

恢复只替换本插件托管的 `config`。已有文件会先备份为 `cordis.patch.yml.bak-<时间戳>`；补丁标识过期、配置为手写 YAML 或行有歧义时拒绝改写。包版本、其他插件行和 `disabled` 标志需单独处理。恢复后重启并重复 `verify` 和 `diff`。

## 5. 宿主无法启动时停用插件

仓库里的应急脚本依赖 bash 和 Python 3.8+，`status`、`disable` 无需 DSH 进程。先核对 `DSH_HOME` 和 profile 名称。

```sh
./scripts/rollback.sh status  keelwatch-verify
./scripts/rollback.sh disable keelwatch-verify
./scripts/rollback.sh status  keelwatch-verify
```

`disable` 备份现有补丁，在目标行设置 `disabled: true`，重启生效。遇到脚本不支持的 YAML 请手工核对该行。仍无法启动时查看 `$DSH_HOME/logs/` 最近的启动日志；必要时用 `dsh rescue --from-default-profile web` 启动临时救援环境。

`./scripts/rollback.sh remove keelwatch-verify` 尝试卸载包，失败时直接修改该 profile 的清单。`./scripts/rollback.sh purge keelwatch-verify` 会永久删除整个验证 profile，仅接受 `keelwatch-*` 名称。两者都不会自动清除独立保存的检查点和运行记录。
