# 代码检索质量评测台

对一组**冻结的查询**跑真实检索，量 `R@k` / `MRR@10`，并能与上一次结果逐条对比出「好几条 / 差几条」。

存在的理由很直接：改检索（分块、打分、embedding 模型）**改完不知道是变好还是变坏**。没有这个台子，「优化了检索」这句话是不可证伪的。

## 用法

```bash
mvn package                                         # 生成目标 JAR
bash scripts/rag-eval/run-eval.sh --save-baseline    # 改动前保存基线
# 修改实现后重新打包，分块或模型有变化时重建索引
bash scripts/rag-eval/run-eval.sh --vs-baseline      # 逐条对比

# 可选的 Java 方法题。基线和最新报告保存在 target/rag-eval/extended/。
bash scripts/rag-eval/run-eval.sh --extended --save-baseline
bash scripts/rag-eval/run-eval.sh --extended --vs-baseline
```

`--extended` 放在模式参数前。省略它仍会使用原来的 24 题和原输出目录。两套题分别保留自己的基线，避免相互覆盖。

### 在 Windows PowerShell 运行方法题

从仓库根目录运行，保持索引对应的工作目录不变。首次运行前按下方前提配置模型并建立索引。

```powershell
$jar = 'target/wraith-1.0-SNAPSHOT.jar'
$questions = 'scripts/rag-eval/extended.jsonl'
$reports = 'target/rag-eval/extended'
New-Item -ItemType Directory -Force -Path $reports | Out-Null
node scripts/rag-eval/eval.mjs $jar $questions --out "$reports/baseline.json"

# 调整实现、重新打包并按需重建索引后运行
node scripts/rag-eval/eval.mjs $jar $questions --baseline "$reports/baseline.json" --out "$reports/latest.json"
```

### 前提（缺一个就量不了，脚本会明确失败，不会静默给 0 分）

1. `target/wraith-1.0-SNAPSHOT.jar` 存在。
2. embedding 后端可用（走 `~/.wraith/config.json`；本机 ollama 或云端都行）。
3. **当前仓库已建过索引**，且索引的模型与当前配置一致。脚本会先调用 `rag.status`，遇到空索引或读取失败会在请求 embedding 前退出。索引信息随结果写入 `index` 字段，方便核对模型、维度和索引范围。更换同维度的模型后也请重建索引。

运行 `node --test scripts/rag-eval/app-server.test.mjs` 前把环境变量 `WRAITH_EVAL_TEST_JAR` 设为打包得到的 JAR 路径，即可在临时工作区验证空索引和完整评测链路。未指定时跳过这两项集成测试。

第二项测试启动仅监听本机的固定向量服务，用真实的 `rag.index` 为含重载的 Java 类建索引，再由另一个进程检索并核对结果。它验证进程、数据库、方法匹配和分组统计能一起工作。评估真实模型的检索质量还需要另跑基准。

### 隔离（只读，但想完全不碰真实环境时）

`WRAITH_EVAL_TIMEOUT` 控制单次 RPC 的超时秒数，默认 600。可用 0.001 至 2147483.647 之间的值，避免超出 Node.js 定时器的毫秒范围而触发立即超时。离线列出分组无需此配置。

`rag.search` 不写索引也不写 config。要彻底隔离：

```bash
WRAITH_EVAL_HOME=/tmp/eval-home    scripts/rag-eval/run-eval.sh   # 另一份 ~/.wraith(config + 索引)
WRAITH_EVAL_RAGDIR=/tmp/eval-rag   scripts/rag-eval/run-eval.sh   # 只换索引库,config 用真实的
```

## 它测的是真实实现，不是复刻

`eval.mjs` 走 app-server 的 `rag.search` RPC —— 也就是真实的 `CodeRetriever.hybridSearch` + 真实的 `RagQueryTokenizer`（jieba）+ 真实的打分。**刻意不做本地复刻。**

这条不是洁癖。2026-08-04 探索打分方案时用过一个 Python 复刻，它能逐位重现当前算法在几条抽查上的输出，但在完整的 24 条查询集上**与真实实现差了 2 条**：

| | R@10 | MRR@10 | 未命中 |
|---|---|---|---|
| 真实 Java | 58.3% | 0.2730 | 10/24 |
| Python 复刻 | 54.2% | 0.2693 | 11/24 |

差异出在「RPC 方法名怎么分发」（真实第 10 / 复刻未命中）与「桌宠 macOS 不激活」（真实第 10 / 复刻第 9）—— 大概率是并列分数的破平顺序（Java 的 `LinkedHashMap` 插入序 vs Python dict）。**复刻可以用来快速筛方案，但结论必须回到真实实现上复测。**

## 指标怎么读

三个指标只依赖一个数：**正确答案排在第几名**。

评测默认取前 10 条。`--topk` 至少为 10，增大后仍保留原始名次用于诊断，MRR、未命中数和逐题升降统一截止到第 10 名。

- **`R@k`**：正确答案进前 k 名的**题目占比**。严格说这里是命中率（hit rate）而不是召回率 —— 每条题只认一个目标。`R@3` 最有参考价值：`search_code` 默认返回 5 条，而模型基本只细看前几条。
- **`MRR@10`**：每条取 `1/名次`（第 10 名之外记 0），对全部题目求平均。**对头部极度敏感** —— 第 2 升第 1 贡献 +0.5，第 9 升第 8 只贡献 +0.014。这正好符合检索的价值分布，代价是「掉出前 10」会被重罚（直接归 0）。
- **好 / 差 计数**：`--vs-baseline` 给出。**样本小的时候它比百分比可靠** —— n=24 时一条题就是 4.2 个百分点。

## 查询集

`queryset.json`。每条：

```json
{ "q": "自然语言查询", "path": "正确答案的路径子串", "name": "可选:块名子串", "group": "分组标签" }
```

`path` 相对仓库根，忽略大小写。评测时会将查询和返回路径的反斜杠统一为 `/`，以兼容 Windows 索引。`name` 为 `null` 时只看路径。旧版在 Windows 可能误报未命中，跨版本比较前请先重跑基线。

需要定位到具体 Java 重载时，用 `method` 代替 `name`，填写 CodeChunker 输出的方法签名（含参数类型，不含返回类型）。只接受 `method` 类型的块，文件必须按完整路径段后缀匹配，签名区分大小写。

方法题可使用独立的 `.jsonl` 文件，一行一题，必填 `group`、`q`、`path` 和 `method`。空行会跳过，重复问题和不完整的条目会在启动 JVM 前报错。

两种题库都会去掉组名两端的空白，保留中间的空格。旧版 JSON 可省略 `method` 和 `name`，也可传 `null`。提供这些字段时请填写非空字符串，以免方法题被误当成只检查文件路径的题。

`extended.jsonl` 使用相对 `src/main/java/com/lyhn/wraith/` 的路径。用 `mvn test -Dtest=RagEvalTargetsTest -DskipTests=false` 检查目标是否还在。测试使用真实 `CodeChunker`，每个目标必须恰好对应一个方法块。它不能证明检索会命中目标。

### 方法题的适用范围

题库从首版的 288 题扩展到 500 题，分为 29 组，覆盖 156 个 Java 文件。新增场景包括终端排版、桌面回合、消息网关、结果投递和网页正文提取。题目由 Codex 根据 Wraith 源码编写，适合检查某次改动是否让特定模块更难检索。每题只指定一个目标，同样有帮助的其他实现不会计分。桌面题目仅覆盖 Java 后端。题量分布不能代表用户的实际提问频率。

例如排查“任务为什么没运行”，等待依赖、用户取消和工具超时是不同问题。先看分组的未命中数，再读具体问题及目标方法，最后用相同的模型、索引范围和 topK 对比两份报告。索引器目前跳过 `.jsonl`，若以后扩大文件类型范围，请继续排除题库，以免题目及答案进入候选结果。

### 按模块评测

在 Bash 中可直接运行 `bash scripts/rag-eval/run-eval.sh --extended --list-groups`，不需要 JAR、索引或 embedding 服务。省略 `--extended` 可查看默认题库的分组。

```bash
bash scripts/rag-eval/run-eval.sh --extended --group "桌面会话" --save-baseline
bash scripts/rag-eval/run-eval.sh --extended --group "桌面会话" --vs-baseline
```

分组报告独立保存在对应题库输出目录的 `groups/<组名摘要>/` 下，运行结束时会显示文件路径。目录名使用去掉两端空白后的 UTF-8 组名的 SHA-256，避免路径分隔符干扰目录结构。比较只读取所选分组的基线。

完整方法题会发起 500 次检索。只改动某一模块时，可先离线查看组名和题数，再单独运行该组，减少向量服务调用。第一条命令可直接执行。第二条需要打包产物、现有索引和可用的嵌入模型。

```bash
node scripts/rag-eval/eval.mjs - scripts/rag-eval/extended.jsonl --list-groups
node scripts/rag-eval/eval.mjs target/wraith-1.0-SNAPSHOT.jar scripts/rag-eval/extended.jsonl --group "桌面会话" --out target/desktop-sessions.json
```

`--list-groups` 单独使用，结果为组名到题数的 JSON 对象。`--group` 只接受一个完整组名，拼写错误时会在启动 Java 前退出。报告的 `selectedGroup` 记录选中的分组，全量运行时为 `null`。单组基线只对这组题目计算摘要，向其他组追加题目不会影响它。请给各组报告使用不同文件名。

### 离线查看未命中题目

```bash
node scripts/rag-eval/misses.mjs target/rag-eval/extended/latest.json --group "桌面会话"
```

省略 `--group` 可扫描所有组。文件名用 `-` 时从标准输入读取。输出是按原顺序排列的 JSON 数组，保留未命中或排名在第 10 之后的题目、目标和名次。全部命中时输出 `[]`，分组不存在或名次损坏时返回退出码 64。整个过程不需要 Java、索引或模型。

### 离线验证

安装 Node.js 18.7+ 和 JDK，先在项目根目录执行 `mvn package`。指定 JAR 后两项集成测试也会运行。下列命令只用本地测试数据。

```bash
WRAITH_EVAL_TEST_JAR=target/wraith-1.0-SNAPSHOT.jar node --test scripts/rag-eval/*.test.mjs
mvn test -Dtest=RagEvalTargetsTest -DskipTests=false
```

```powershell
$env:WRAITH_EVAL_TEST_JAR = 'target/wraith-1.0-SNAPSHOT.jar'
node --test (Get-ChildItem -Path scripts/rag-eval -Filter '*.test.mjs').FullName
mvn test -Dtest=RagEvalTargetsTest -DskipTests=false
```

### 加题的规矩

对比前会先读取基线并校验 `rows`。若文件丢失、JSON 不完整或缺少问题文本，程序在启动 Java 前退出，不会消耗检索请求。

- 加题只追加对象，**不要为了让某个方案变好而修改已有题目的 `path`/`name`**。
- 改题必须在**跑之前**改。看过结果再调题目就是拿题凑答案。
- 两次检索的 topK 必须相同且都至少为 10。候选池深度发生变化时，逐题名次和总分都不可比。
- 查询集 md5 不同时跳过总分对比，仅比较问题和已知答案均未变化的行。旧报告缺少答案字段时，必须匹配同一查询集的 md5。
- 只有显式 `null` 表示未命中。旧报告中重复的问题、缺失或越界的名次记为不可比较，其他可靠的行仍可比较。基线 MRR 为零时只展示前后得分。

### 原始 24 题的已知偏差

1. **n=24，一条题 = 4.2 个百分点。** 百分比之间的小差别不要当真。
2. **出题人是 Claude，出题时它已在本仓库工作一整天** —— 措辞可能无意偏向它熟悉的文件。这是真实偏差，减轻它的唯一办法是仓库的人自己加题。**建议先加到 40+ 条再用它做参数选择**，否则在 24 条上挑冠军很难和过拟合区分。
3. 只在 wraith 这一个库、`bge-m3` 这一个模型上验过。别的库（尤其非中文、非 Java 为主）不保证同向。

## 已知的检索缺陷（这个台子量出来的）

截至 2026-08-04，基线 `R@1 16.7% / R@10 58.3% / MRR 0.2730`，未命中 10/24。已定位但**尚未修**的三处：

1. **超大方法不分块。** `CodeChunker.chunkJavaFile` 对方法没有大小上限，而 `EmbeddingClient` 的 `MAX_INPUT_CHARS=2000` 只截断**向量输入**、不截断存储。实测 `Main.startAppServer()` 是 80920 字符的一块，向量只覆盖 2.47% —— 里面全部 RPC 实现（`embeddingTest` 在第 48645 字符处）**从未进过任何向量**。这直接对应 A 组 6 条题基线 0/6 命中。
2. **关键词分会饱和到 1.05，超过语义满分 1.0。** `boostKeywordMatch` 的注释声明「最高 ~0.8，不会压过语义结果」，但漏算了双重命中 `+0.1` 与类型加分 `+0.15`。多个块同时撞顶后，组内顺序退化成插入序。
3. **`chunkLargeText` 的单行漏洞。** 判断只 flush 当前段，然后照样把超长行整个塞进新段 —— 一行几十 MB 的 minified js 就成了一个几十 MB 的块（实测某项目里有 38.91 MB 的单块），且其向量只由前 2000 字符算出，同时拖慢每一次全表检索。

模拟（Python 复刻，**未在真实实现上验证**）显示「分块修复 + 语义分保留幅度 / 关键词分只用名次倒数」这一组合可把 MRR 提到 0.48 量级，代价 1~2 条退化。落 Java 后必须用本台子 `--vs-baseline` 复测，别信模拟数。

## 输出

`--out` 不能与查询集、输入基线或 JAR 指向同一文件。若要更新基线，请使用 `--save-baseline` 或仅指定输出文件，不要让比较操作覆盖原始数据。

指定 `--out` 时会自动创建父目录。报告先完整写入同目录的临时文件，再替换目标。若 Windows 上的文件锁阻止替换，命令会报错，原报告保持不变。

- `target/rag-eval/baseline.json` / `latest.json`：含 `querysetMd5`、`metrics`、逐条 `rows`。
- 对比模式下，最新报告还保存 `comparison`。其中 `better`、`worse`、`same`、`unknown` 分别统计提升、退化、持平和不可比较的题数。`deltas` 保存发生变化的问题及前后名次，不满足总分对比条件时 `total` 为 `null`。
- 终端打印逐条名次、整体和各组指标、对比模式下的逐条升降。`groups` 按完整组名分别汇总。整体 `metrics` 按问题等权计算，样本量不同的分组不直接平均。
