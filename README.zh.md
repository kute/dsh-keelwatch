# dsh-keelwatch

<!-- Keep these links. Translations will automatically update with the README. -->
[Deutsch](https://zdoc.app/de/kute/dsh-keelwatch) | 
[Español](https://zdoc.app/es/kute/dsh-keelwatch) | 
[Français](https://zdoc.app/fr/kute/dsh-keelwatch) | 
[日本語](https://zdoc.app/ja/kute/dsh-keelwatch) | 
[한국어](https://zdoc.app/ko/kute/dsh-keelwatch) | 
[Português](https://zdoc.app/pt/kute/dsh-keelwatch) | 
[Русский](https://zdoc.app/ru/kute/dsh-keelwatch) | 
[中文](https://zdoc.app/zh/kute/dsh-keelwatch)

升级 DeepSeek Harness（DSH）前，怎样确认旧会话用过的工具还能用？Keelwatch 2.0 会记录成功调用过的工具，对比最新请求中的工具清单和参数结构。你也可以在独立环境里启动目标版本，先跑一次升级预演。

![dashboard](https://kute.github.io/dsh-keelwatch/images/dashboard.png)

> 上图是`/keelwatch/dashboard` 的示例数据模式（`?demo=1`），用于展示布局；真实页面显示你自己的会话数据。

运行中可以查看插件加载状态、故障时间线、Token 来源和工具耗时，按会话限制连续失败的工具。DSH 无法启动时，仍可用本地 CLI 检查配置和依赖、比较检查点、恢复 Keelwatch 配置。

快速入口：[安装](#六安装) · [本地 CLI](#本地-cli升级前后怎么检查) · [验证与回滚](VERIFY.md)

---

## 一、先搞清楚几个词（30 秒）

| 词 | 是什么 | 类比 |
|:---|:---|:---|
| **profile** | 一套插件组合及其配置，放在 `~/.dsh/profiles/<名字>/`。你日常启动的 GUI 用的是 `web` profile | 一份"已经装好并调好的软件清单" |
| **bundle（组合包）** | DSH 插件的分发单位 = **一个 npm 包 + 一份配置补丁**（`cordis.patch.yml`）。安装一个 bundle，它会往 profile 里插入若干"插件行"并给默认配置 | 一个"安装包"，里面可能带好几个零件 |
| **插件行 / row** | 配置里的一行：`- id: keelwatch` + 用哪个包 + 什么配置 | 清单上的一行，可以单独开关 |
| **工具 / tool** | 模型能调用的动作，比如 `bash`、`read`、`web_search` | 模型的手 |
| **上下文 / token** | 每次请求都要把历史消息和插件注入的内容重新发给模型，这些内容按 token 计费 | 每次开会都要把全部资料再念一遍，念得越多越贵 |

**为什么要懂 bundle**：装一个插件其实是装了一个包，包里可能包含多个插件行。所以"插件坏了"可能坏在包（加载失败）或行（配置不对）。keelwatch 的"插件包健康"检查的是**包这一层**，报告里 `bundles: 29 tracked` 说的就是包的数量。

---

## 二、它到底解决什么问题

### 问题 1：某天 DSH 打不开，或者某个能力突然没了

**现象**：昨天还好好的，今天启动报错；或者界面能开但某个功能不见了。

**原因**：某个 bundle 声明的版本范围（`engines.dsh` / 依赖版本）在你升级 DSH 或重装插件后不再成立。DSH 会把这一行**跳过**——它不会大喊大叫，只是那个能力悄悄消失。

**keelwatch 做什么**：

- 启动时读一遍 profile 里所有 bundle 的清单，**哪个包没加载成功，直接报出来**（含错误码）；
- 检查 `engines.dsh` 和可解析的 peer 依赖，提示需要核对的版本。扫描本身只读；
- 定期比对"包声明的依赖范围"和"上游 registry 上的最新版本"，判断上游跑了多远：
  - `major` / `minor` / `patch` 标记上游最新版本超出声明范围的程度。实际安装版本还取决于依赖声明和锁文件。
- 报告里能给出**确切的包名**，并支持用工具把它一键关掉（关掉需重启才彻底生效，报告会如实说明）。

一句话：**把"悄悄消失的能力"变成"一条带包名的告警"**。

### 问题 2：一个工具坏了，模型一次次重试，越试越慢越贵

**现象**：某个命令老是失败，模型换个参数再试、再试，一轮对话烧掉几万 token，还卡很久。

**原因**：DSH 已经保证"工具报错不会终止对话"，但没保证"模型不会一直重试"。官方有单次超时（`tool-call-timeout-policy`），也有"同参数重复调用提醒"（`repeat-tool-reminder`），但**连续失败后的刹车**没有人做。

**keelwatch 做什么**：按会话和工具分别计数。宿主未提供会话标识时按工具名计数。

- 刹车默认关闭。开启后默认只记录（`action: log`），方便先看哪些工具会触发；
- 你确认安全后改成 `brake`：连续失败 N 次后，这个工具进入冷却 T 分钟，期间调用直接被拒，模型会收到一句明确的话：

  > `keelwatch: bash reached its failure threshold and is cooling down for 5 minute(s). Do not retry the same call; …`

- 冷却结束后放行**一次**探测：成功恢复正常，失败重新冷却。可配置滑动窗口失败率、单工具阈值和退避倍数。用户取消和刹车自身的拒绝不会计入失败。

拦截时除了说明原因，还会给出**下一步建议**（按最后一次错误码：路径不存在就提示先确认路径、超时就提示缩小范围或换更快的工具……），而不是只回一句"不许调用"。它不杀正在跑的调用、不改参数、不影响其他工具和会话本身；**你自己取消的调用不算失败**，不会误伤健康工具。

### 问题 3：Token 花得快、对话变慢，不知道是谁干的

**现象**：装了十来个插件，聊几轮就花了十几万 token；或者某个操作特别慢但看不出是哪一步。

**原因**：插件会往上下文里注入内容（记忆、检索结果、提示词、目录清单……），每条都要重复计费；工具调用耗时也没有分项统计。

**keelwatch 做什么**：

- 记下消息来源（`user` / `model` / `tool` / `plugin:xxx`），结合官方 `tokenMeter` **按来源统计 Token**，并列出最贵的单条消息。内容预览默认关闭；
- 分开展示服务商返回的输入、输出、缓存读写、重试用量和压缩次数。工具声明携带量按字节估计，不能直接当成计费 Token；
- 在工具执行层计时，按工具名给出调用次数、错误数、累计耗时、p95。

一句话：**把"总量"拆成"谁贡献的"**。

---

## 三、装好之后怎么用

### 配置页（Web GUI）

![配置页：三组配置（漂移雷达 / 失败刹车 / 成本归因）](https://kute.github.io/dsh-keelwatch/images/config-form.png)

![配置页：仪表盘开关、入口链接与保存](https://kute.github.io/dsh-keelwatch/images/config-dashboard.png)

> 配置页截图来自早期版本，已裁掉侧栏并把本机路径脱敏为 `~`。2.0 新增滑动窗口、退避、预览和运行记录开关。



侧栏 **插件** → `@kutebai/dsh-keelwatch` → 详情页里的**配置区**。改完点保存即可，会：

1. 校验并将数值限制在允许范围；
2. 备份已有的 `cordis.patch.yml`（`.bak-<时间戳>`）；
3. 更新 `~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `keelwatch` 行（`config` 整体替换为单行 JSON）。手写的多行 YAML 配置只读，请继续手工维护；
4. 交给 Loader 重载该行，新配置生效（没生效就重启一次）。

### 让模型调用报告工具

```
keelwatch_report              # 默认，输出状态报告
keelwatch_report action=capabilities           # 工具清单、归属、异常行
keelwatch_report action=sessions               # 最近会话里的工具变化
keelwatch_report action=incidents              # 最近的异常及前后事件
keelwatch_report action=impact bundle=<包名>    # 可能受影响的行、预设和会话
keelwatch_report action=disable bundle=<包名>   # 关掉加载失败的包
```

状态报告提供中英文解读和结论。`disable` 会修改配置，需明确指定包名；其余动作只读。

### 本地 CLI：升级前后怎么检查

在源码目录里，把下文的 `keelwatch` 换成 `node lib/cli.js`；如果作为 npm 依赖安装，可用 `./node_modules/.bin/keelwatch`。默认 profile 为 `web`，以下示例都显式指定独立的 `keelwatch-verify`。结果以 JSON 输出，`--out 文件名` 只创建新文件。

**1. 做静态检查。** DSH 无法启动时也能用。`doctor`（别名 `inspect`）读取本地清单、补丁和已有观测；`preflight` 指定目标版本，`--candidate` 可选，指向本地插件目录。检查过程不会加载候选代码。

```sh
keelwatch doctor --profile keelwatch-verify
keelwatch preflight --profile keelwatch-verify --target 0.4.0-rc.1 --candidate ./my-bundle
```

`preflight` 退出码：`0` 静态检查未发现问题；`1` 有明确阻断项；`2` 需复核、证据不足或命令无效。`doctor` 遇到非阻断项仍返回 `0`，请看 `verdict` 和 `findings`。

**2. 保存升级前的基线。** 在目标 profile 调用一次 `keelwatch_report` 和关心的工具，等记录写入后执行：

```sh
keelwatch sessions --profile keelwatch-verify
keelwatch incidents --profile keelwatch-verify
keelwatch impact --profile keelwatch-verify --bundle my-bundle
keelwatch simulate --profile keelwatch-verify --threshold 3
keelwatch checkpoint --profile keelwatch-verify
keelwatch scenario --profile keelwatch-verify --tool read --out read.json
```

- `sessions` 以历史成功直接调用为基线，对比请求头或当前 agent 可见的工具。`missing` 表示缺少工具，`changed` 表示参数结构等有变化，`unknown` 表示没有足够的当前证据。加 `--from-profile 旧名称` 可按会话代号跨 profile 对比。
- `impact` 依赖预设清单和 `toolToBundle` 的显式映射。`simulate` 用默认策略和给定连续失败阈值（2–100）回放，`successes` 是原本成功却可能被拦截的调用数。
- `checkpoint` 需要活动插件行和本次启动后的成功直接调用。每个 profile 保留一个检查点，重新创建会覆盖旧的。`scenario` 把观测到的工具要求保存为验证条件。

**3. 可选：启动真实宿主预演。** 两个变量分别指向可信 DSH 安装目录中的 `lib/bin.js`。`--with` 指向已装好依赖的本地插件目录，可重复传入。

```sh
keelwatch rehearse --allow-exec --bin "$OLD_DSH_BIN" --repeat 2 --out before.json
keelwatch rehearse --allow-exec --bin "$NEW_DSH_BIN" --baseline before.json --with ./my-bundle
keelwatch isolate --allow-exec --bin "$NEW_DSH_BIN" --with ./bundle-a --with ./bundle-b
```

预演使用临时 headless profile 和本地模拟模型，只请求 `keelwatch_report` 状态，不重放历史参数。`--tool` 检查声明，`--profile` 对比历史需求与 headless 工具清单；不同预设可能有预期差异。`isolate` 需要空白基线通过、候选组合稳定失败，按依赖关系缩小复现范围。**临时目录没有操作系统沙箱能力，务必只执行可信代码。**

**4. 升级后重新调用工具，再验证或预览恢复。**

```sh
keelwatch verify --profile keelwatch-verify --scenario read.json
keelwatch diff --profile keelwatch-verify
keelwatch recover --profile keelwatch-verify --dry-run
```

`verify` 默认检查最近会话，可用 `--session 会话代号` 指定会话。它检查工具声明和本次启动后的直接调用结果，缺少证据或失败返回 `1`。核对预览中的 `configChanges` 和 `canRestoreRow` 后，确需恢复时执行 `keelwatch recover --profile keelwatch-verify --confirm <当前 patch 值>`。恢复仅写回 Keelwatch 托管的 `config`，保留其他行和已安装的包版本。之后重启并再次验证。

---

## 三点五、网页仪表盘（可选，默认关闭）

配置页最下面有 **「网页仪表盘（Dashboard）」** 开关，或直接改 YAML：

```yaml
dashboard:
  enabled: true      # 默认 false
  refreshSeconds: 30 # 页面自动刷新间隔（10–600）
```

从配置页「打开仪表盘 ↗」进入，或在同一 DSH 地址下访问：

```
/keelwatch/dashboard
```

顶部有八个标签：能力关系、会话连续性、调用链、用量、故障、变更、保护、升级与恢复。支持按工具、会话或插件筛选，导出事件摘要（时间、次数、事件类型、错误码和耗时）。下方显示插件包健康、依赖漂移、刹车状态、工具耗时、Token 来源、最贵消息、近 7 天趋势和最近检测记录。

`?demo=1` 显示合成示例数据，`?lang=en` 以英语打开。关闭仪表盘会取消注册页面和状态接口，配置和历史接口仍由 Web 插件提供。

**访问控制**：建议只监听本机回环地址。宿主公开 GUI token 时，页面和接口会校验它；否则检查请求的 `Origin` 所带主机和端口是否与 `Host` 一致。此时无 `Origin` 的请求可通过，请勿将接口直接暴露到公网。

## 三点六、它是怎么工作的（检测频率 / 通知 / 历史）

### 检测跑在什么节奏上

| 检测 | 什么时候跑 | 依据 |
|:---|:---|:---|
| **插件包健康**（有没有包加载失败） | 启动后 5 秒跑一次（等 Loader 稳定），之后每「扫描间隔」跑一次 | `driftRadar.checkIntervalHours` |
| **依赖漂移**（上游版本/Range） | 启动时一次，之后每「扫描间隔」一次 | `driftRadar.checkIntervalHours` |
| **失败刹车** | 实时，每次工具调用后计数、调用前判断 | 每次 `tools/execute` |
| **Token / 耗时** | 实时累积，报告时汇总 | 每次请求 / 每次工具调用 |

**扫描间隔**默认 24 小时，`0` 关闭周期扫描。报告和仪表盘共享短期缓存，缓存过期后读取时可以触发扫描。刹车与成本统计实时运行。

### 发现问题怎么通知你

三层，从"一定会写"到"你自己查"：

1. **日志**：加载失败等严重问题除了宿主日志，还会写 `stderr`，直接进 `~/Library/Logs/dsh-web.err.log`（macOS）。这是你排障时最可靠的一层。
2. **配置页**：插件详情页里有**最近检测记录**（见下），中英对照，带时间与级别。
3. **对话**：让模型调 `keelwatch_report`，拿完整报告 + 结论。

**刻意不做的事**：不往你的会话里插话。监控信息混进对话会污染上下文、也会出现在历史里；需要时用工具取，比每条都推送更干净。

### 历史报告在哪看

| 位置 | 内容 |
|:---|:---|
| **配置页 → 最近检测记录** | 最近 20 条，时间 / 级别（正常·提示·注意·故障）/ 中文摘要 + 英文一行 |
| **网页仪表盘**（需开启） | `/keelwatch/dashboard`，默认 30 秒自动刷新 |
| `$DSH_HOME/keelwatch/profiles/<profile>/history.jsonl` | 原始记录，一行一条 JSON（`kind`/`level`/`en`/`zh`/`detail`/`at`） |
| `GET /keelwatch/history?limit=50` | 同上的 HTTP 形式 |

`DSH_HOME` 默认为 `~/.dsh`。2.0 按 profile 分目录保存，旧版共享历史和刹车文件不会自动导入。历史按 `retentionDays`（默认 7 天）过滤，压缩后最多 500 条。同目录下 `runtime.json` 最多记录 64 个会话、512 条事件，和 `brake.json` 一样每 30 秒及正常卸载时写入。手工创建的 `checkpoint.json` 保留到覆盖或删除。

运行快照保留会话和调用代号、工具名称、参数结构指纹、计数和结果状态，省略提示词、工具参数和返回正文。关闭 `captureRuntime` 可停止写入新快照，已有文件保留。检查点、备份和导出文件请妥善保管。

## 四、配置项逐个解释

### 漂移雷达（Drift Radar）— 依赖兼容性

| 键 | 默认 | 意思 |
|:---|:---|:---|
| `enabled` | `true` | 总开关 |
| `checkIntervalHours` | `24` | 多久扫一次；`0` = 只在启动时扫 |
| `alertLevel` | `major` | `major` 只报大版本越界；`minor` 加小版本；`all` 全报。**想看全貌就填 `all`** |
| `whitelist` | `[]` | 不想被扫的包名（支持 `*`） |
| `registryUrl` | `''` | 空 = `https://registry.npmjs.org`；可指定镜像 |
| `requestTimeoutMs` | `8000` | 查 registry 的超时 |

### 失败刹车（Failure Brake）

| 键 | 默认 | 意思 |
|:---|:---|:---|
| `enabled` | `false` | 总开关，默认不干扰 |
| `action` | `log` | `log` 只记录；`brake` 冷却期内拒绝调用 |
| `maxConsecutiveErrors` | `5` | 连续失败几次触发（2–100） |
| `thresholds` | `{}` | 按工具覆盖连续失败阈值，如 `{read: 3}` |
| `windowSize` | `0` | `0` 关闭；开启后统计最近 5–200 次结果 |
| `failurePercent` | `80` | 窗口填满后触发的失败百分比（10–100） |
| `maxBackoff` | `1` | 探测失败后冷却时长翻倍的上限（1–32 倍，1 为固定时长） |
| `cooldownMinutes` | `10` | 冷却多久（1–1440） |
| `tools` | `[]` | 只对这些工具生效（空 = 全部） |
| `exclude` | `[]` | 排除的工具名（支持 `*`） |
| `neverBrake` | `["ask_user_question"]` | 永不拦截（人工交互工具） |

### 成本归因（Cost Attribution）

| 键 | 默认 | 意思 |
|:---|:---|:---|
| `enabled` | `true` | 是否记录耗时与 Token 归因 |
| `captureRuntime` | `true` | 记录会话能力和事件时间线。仅关闭成本统计时，雷达或仪表盘仍可启用运行记录 |
| `previews` | `false` | 开启后在内存保留最多 100 字的消息片段，可显示在实时报告和仪表盘 |
| `retentionDays` | `7` | 本地记录保留天数 |
| `topN` | `10` | 报告每张表显示几条 |
| `toolToBundle` | `{}` | 工具名 → 包名的人工映射（推断"哪个插件的工具"用） |

### 网页仪表盘（Dashboard）

| 键 | 默认 | 意思 |
|:---|:---|:---|
| `enabled` | `false` | 是否注册 `/keelwatch/dashboard` 与 `/keelwatch/status` 两个路由 |
| `refreshSeconds` | `30` | 页面自动刷新间隔（钳制 10–600） |

---

## 五、报告怎么读

```
keelwatch status report · keelwatch 状态报告
============================================

[1] Bundles 插件包
    29 bundle(s) tracked, no load errors 个插件包，无加载失败
    EN: No bundle load errors reported. Check session visibility separately.
    ZH: 未报告包加载错误。请另查会话中的工具可见性。

[2] Dependency drift 依赖漂移
    19 package(s) scanned, 2 finding(s) 个包，2 处发现
    alertLevel=all · 告警级别
      - [minor] dsh-context-compression-improved pins @deepseek-ai/schemastery "3.18.4" but upstream latest is 3.19.0 (minor)
    EN: A newer release falls outside the declared range. Check the resolved version before upgrading.
    ZH: 上游新版本超出声明范围。升级前请核对实际安装的依赖版本。

[3] Failure brake 失败刹车
    disabled in configuration · 配置中未启用
    EN: Repeating failures are neither counted nor blocked; every retry still reaches the tool.
    ZH: 未启用：连续失败既不统计也不拦截，模型每次重试都会真正打到工具。

[4] Tool time 工具耗时
    keelwatch: tool time (top 2)
      bash: 1 call(s), 0 error(s), total 254ms, p95 254ms
    EN: Slowest total time: bash (254ms across 1 call(s), p95 254ms).
    ZH: 累计耗时最高的是 bash（1 次共 254ms，p95 254ms）。

[5] Tokens 上下文成本
    12ab…: 273713 surface / 387278 total over 636 node(s) — model 2208, tool 398, user 39, unattributed 269427
    EN: The current context surface contains 273713 tokens; 269427 lack a recorded source.
    ZH: 当前表层 273713 token；其中 269427 缺少来源记录。实际请求用量请查看服务商返回的数据。

[6] Conclusion 结论
    minor or patch drift · 小版本或补丁版本漂移
    EN: Review the affected dependencies before the next upgrade.
    ZH: 下次升级前请检查受影响的依赖。

Runtime 运行诊断 · keelwatch-verify · 0.4.0-rc.1
pending/failed 行: 0 · 会话差异/未知: 1 · 近期异常组: 1
```

**每段的判断依据**：

| 段 | 数字从哪来 | 怎么用 |
|:---|:---|:---|
| Bundles | 插件管理服务的 bundle 清单 + 每条的 `error` | 有失败项 → 优先处理，可一键 disable |
| Drift | 每个已装包的 `engines.dsh` / 依赖范围 vs registry 最新版 | `major` 要动手；只有 `minor` 记一笔 |
| Brake | 内存状态机（落盘在 `$DSH_HOME/keelwatch/profiles/<profile>/brake.json`） | 显示"正在刹车"时，说明有工具在冷却 |
| Tool time | 工具执行层计时 | `p95` 高而次数少 = 会卡；`calls` 多 = 用得多 |
| Tokens | 官方 `ctx.tokenMeter` + 消息来源 | `surface` 表示当前上下文表层 Token，用量以服务商返回值为准 |
| Conclusion | 以上五段的汇总判断 | 只看这一段也能决定动不动手 |

**关于 `unattributed`**：没有来源记录的节点归到这一项，包括插件启动前的历史、未声明来源的节点和已超出内存保留上限的记录。

---

## 六、安装

```sh
# 以下方式任选一种。首次验证使用独立 profile。
dsh plugin --profile keelwatch-verify add @kutebai/dsh-keelwatch

# 使用 npm pack 或 GitHub Release 提供的压缩包
dsh plugin --profile keelwatch-verify add ./kutebai-dsh-keelwatch-2.0.0.tgz

# 2) 从仓库直装（产物已入库，安装时不跑构建脚本、无需授权）
dsh plugin --profile keelwatch-verify add github:kute/dsh-keelwatch

# 3) 本地开发（目录直链，改代码后 pnpm build + 重启即可）
pnpm install --frozen-lockfile
pnpm build
dsh plugin --profile keelwatch-verify add "$PWD"
```

**在 DSH 插件市场里发现它**：DSH 没有中心市场，索引是托管在静态站的 JSON。打开 **插件 → 发现 → 添加索引源**，填入：

```
https://kute.github.io/dsh-keelwatch/index.json
```

之后就能在「发现」里看到 Keelwatch，并安装索引指定的版本。

支持 DSH `>=0.3.0-rc.2 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`。插件要求 Node `>=22.19`，本项目 CI 使用的 DSH 启动器要求 Node `^24.22.3 || >=26.13.1`。DSH 0.2.x 用户请继续使用 Keelwatch 0.4.3。

## 七、它不做什么

- **不做超时**：官方 `dsh-tool-call-timeout-policy` 已按工具声明的 `timeoutMs` 处理；
- **不做重复调用提醒**：官方 `dsh-repeat-tool-reminder` 已有；
- **不杀正在运行的调用**：DSH 的取消是协作式的，硬杀不存在；
- **不改插件源码、不替换工具执行器**；
- **不打健康分**。未观测到的结果会标记为未知。

## 八、归因精度（别当账单用）

| 维度 | 精度 |
|:---|:---|
| 会话总量、上下文压力 | 精确（官方 `ctx.tokenMeter`） |
| 按消息来源 kind 的 Token | 精确（surface 节点价格 + `MessageSource.kind`），但只覆盖 keelwatch 启动后的事件 |
| 按工具的耗时与失败率 | 统计能匹配执行和最终结果的调用；p95 取每个工具最近 200 个样本 |
| 按 npm 包归属 | 取决于工具映射和插件声明的消息来源 |

## 九、开发

```sh
pnpm install --frozen-lockfile
pnpm build      # tsc -> lib/ + 浏览器半侧 src/client/index.js -> lib/client.js
pnpm typecheck
pnpm test
pnpm market:check
pnpm verify:host "$OLD_DSH_BIN" "$NEW_DSH_BIN"
pnpm verify:web "$NEW_DSH_BIN"  # 需要 Google Chrome
pnpm measure                    # 模拟 tools/result 事件，测量观察器耗时
```

测试分三层，其中一层是真实框架：

| 层 | 内容 |
|:---|:---|
| 纯函数 | semver 判定、刹车状态机、历史分桶、配置钳制 |
| 集成（mock host） | 路由鉴权、配置写入、报告渲染、工具注册 |
| **e2e（真实 Cordis）** | `test/e2e-cordis.test.mjs`：让框架解析 `inject = ['tools']`、挂载插件、派发 `tools/*`，验证连续失败拦截、取消不计入和计时 |

开发环境使用 pnpm 11。`tools` 是唯一静态注入的服务，定时器按顺序查找 `std:timer`、旧版 `timer`，都不可用时使用随插件卸载清理的 Node 定时器。

验证与回滚手册见 [VERIFY.md](VERIFY.md)，回滚脚本见 [scripts/rollback.sh](scripts/rollback.sh)。

## 十、协议

MIT
