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

## 选项和结果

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
