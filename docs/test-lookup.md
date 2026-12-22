# 从故障描述查找回归测试

在仓库根目录用 Node.js 20 或更新版本运行。检索不联网，无需安装桌面依赖或启动 Wraith。

```sh
node scripts/test-lookup/find.mjs "短期记忆 压缩" --platform java --limit 1
node scripts/test-lookup/find.mjs "输入框 发送 空文本" --platform desktop
node scripts/test-lookup/find.mjs ExecutionPlanTest --json
```

第一条会找到 `MemoryManagerTest`，对应“短期记忆快满时，会先压缩内容再淘汰旧条目吗？”。
输出包含源码位置、测试名和可以复制执行的命令。脚本只读取源码，不会自行运行测试。

```sh
mvn test "-Dtest=com.lyhn.wraith.memory.MemoryManagerTest#shouldCompressBeforeShortTermMemoryEvictsOldEntries" -DskipTests=false
npm --prefix desktop test -- test/useChatSubmission.test.tsx
```

Java 命令选择单个测试方法。桌面命令运行所在文件内的全部测试，避免把用例标题当作正则表达式。运行它们需要各自的开发环境，见[开发指南](development.md)。

## 根据源码改动挑选回归测试

如果已经知道改了哪些文件，在仓库根目录传入相对路径即可。多个文件可以一起查。

```sh
node scripts/test-lookup/affected.mjs src/main/java/com/lyhn/wraith/plan/ExecutionPlan.java src/main/java/com/lyhn/wraith/plan/Task.java
node scripts/test-lookup/affected.mjs --json desktop/src/renderer/components/TaskPanel.tsx
```

第一条命令会推荐 `ExecutionPlanTest`、`PlanProgressWiringTest` 和 `EventStreamPlanListenerTest`。两个文件共同关联的 `ExecutionPlanTest` 只列一次，下面分别显示每个源文件的检查要点。Java 命令运行整个测试类，桌面端运行整个测试文件。

也可以把 Git 列出的路径交给工具。在支持二进制管道的终端中，`-z` 可以保留带换行或非 ASCII 字符的文件名。

```sh
# 暂存区与工作区相对 HEAD 的改动，不含未跟踪文件
git diff --name-only -z HEAD | node scripts/test-lookup/affected.mjs --stdin
# 只看暂存区，输出 JSON
git diff --cached --name-only -z | node scripts/test-lookup/affected.mjs --stdin --json
```

若终端只传文本，可用 `git -c core.quotePath=false diff --name-only HEAD` 按行传入常规路径。`--stdin` 支持换行和 NUL 分隔，不与位置参数混用。按行输入时允许文件开头带 UTF-8 BOM。查询识别 Windows 和 Unix 路径分隔符，按仓库相对路径精确匹配。

如果改动列表里包含 `cases.jsonl` 已收录的测试文件，工具会直接推荐运行该文件。若同一个测试还由源码变更触发，命令会合并，各条理由都会保留。

### 在自动化脚本中检查遗漏

```sh
git diff --cached --name-only -z | node scripts/test-lookup/affected.mjs --stdin --strict --json
```

加上 `--strict` 后，只要有一个未收录文件，命令就会在输出完整结果后返回 2。调用方可以检查 `unmapped` 再决定是否扩展回归范围。文档等未收录的路径同样会触发此状态。空输入返回 0。

- JSON 的 `suites` 数组列出测试路径 `path`、可复制命令 `command` 和推荐理由 `reasons`。每个理由保留源文件 `source` 和检查要点 `focus`。
- `unmapped` 列出没有推荐记录的输入。默认模式下无匹配也返回 0，不能据此跳过测试。参数错误返回 64，目录损坏或推荐的测试文件缺失返回 1。
- [impact.jsonl](../scripts/test-lookup/impact.jsonl) 维护源码和相关测试的人工映射。每行一个源文件，`tests` 按推荐顺序列出已在 `cases.jsonl` 中收录的同平台测试文件。新增或调整映射时，请核对测试断言并更新 `focus`。
- 检查要点描述一组测试合起来需要关注的行为。工具不会计算传递依赖，也不判断哪些分支实际执行过。涉及共享协议、跨端交互或大范围重构时，还需补充集成测试或全量回归。

```sh
node scripts/test-lookup/affected.mjs --check
node --test scripts/test-lookup/impact.test.mjs scripts/test-lookup/affected.test.mjs
```

## 关键词查询的选项和结果

| 参数 | 用途 |
| --- | --- |
| `--platform java` 或 `--platform desktop` | 只查指定平台，默认两个平台都查 |
| `--limit N` | 返回 1 到 50 条，默认最多 5 条 |
| `--json` | 输出数组，每项包含问题 `q`、路径 `path`、测试名 `test`、从 1 开始的行号 `line` 和命令 `command` |
| `--check` | 独立使用，逐条检查目录格式以及源码中的测试声明 |
| `--help` | 独立查看帮助 |

命令正常结束时返回 0，没有匹配的 JSON 结果为 `[]`。参数错误返回 64，文件读取或目录校验失败返回 1。

目录收录了一部分已有测试。检索按相邻汉字组合、英文标识符和驼峰单词匹配，精确问题、路径和测试名优先。若未找到匹配，可以换用短关键词或类名，也可以直接搜索 `src/test/java` 和 `desktop/test`。

## 维护目录

在 [cases.jsonl](../scripts/test-lookup/cases.jsonl) 中每行写一个 JSON 对象。例如

```json
{"path":"src/test/java/com/lyhn/wraith/memory/MemoryManagerTest.java","test":"shouldCompressBeforeShortTermMemoryEvictsOldEntries","q":"短期记忆快满时，会先压缩内容再淘汰旧条目吗？"}
```

- 问题应反映测试实际断言。问题文本和“文件路径 + 测试名”组合都要唯一。
- 使用仓库相对路径。Java 填方法名，桌面端填 `it` 或 `test` 的固定标题。行号从当前源码计算。
- 查找器按行识别常见的 `void 方法名(` 和 `it('标题'` 等声明。跨行标题、动态生成的测试和嵌套类可能需要手工核实。静态校验不能证明测试通过。
- 移动或重命名测试时，同步更新目录并运行下列检查。

```sh
node scripts/test-lookup/find.mjs --check
node --test scripts/test-lookup/catalog.test.mjs scripts/test-lookup/search.test.mjs scripts/test-lookup/find.test.mjs scripts/test-lookup/examples.test.mjs
```
