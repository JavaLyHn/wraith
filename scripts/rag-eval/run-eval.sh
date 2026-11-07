#!/usr/bin/env bash
# 代码检索质量评测:跑一遍冻结查询集,输出 R@k / MRR@10。可与上一次结果对比出「好/差」。
#
# 用法:
#   scripts/rag-eval/run-eval.sh [--extended] --list-groups  # 离线列出组名和题量，无需 JAR
#   scripts/rag-eval/run-eval.sh [--extended] --group "完整组名" [--save-baseline|--vs-baseline]
#   scripts/rag-eval/run-eval.sh                      # 跑一次,存 target/rag-eval/latest.json
#   scripts/rag-eval/run-eval.sh --save-baseline      # 跑一次并存成基线 target/rag-eval/baseline.json
#   scripts/rag-eval/run-eval.sh --vs-baseline        # 跑一次并与基线逐条对比
#   scripts/rag-eval/run-eval.sh --extended [--save-baseline|--vs-baseline]  # Java 方法题，独立目录
#
# 前提(缺一个就没法量,脚本会明确报出来,不静默给 0 分):
#   1. mvn package 出过 target/wraith-1.0-SNAPSHOT.jar
#   2. embedding 后端可用(本机 ollama 或云端;走 ~/.wraith/config.json 的配置)
#   3. **当前仓库已建过索引**,且索引的 embedding 模型与当前配置一致
#      —— 不一致时 rag.search 会抛维度错误,脚本直接失败(这是对的:那种情况下的分数没有意义)
#
# 只读:rag.search 不写索引也不写 config。要完全隔离可设:
#   WRAITH_EVAL_HOME=/tmp/eval-home     另一份 ~/.wraith(config + 索引)
#   WRAITH_EVAL_RAGDIR=/tmp/eval-rag    只换索引库,config 仍用真实的
set -u
cd "$(dirname "$0")/../.." || exit 1
ROOT="$(pwd)"
JAR="$ROOT/target/wraith-1.0-SNAPSHOT.jar"
QS="$ROOT/scripts/rag-eval/queryset.json"
OUTDIR="$ROOT/target/rag-eval"
if [[ "${1:-}" == "--extended" ]]; then
  QS="$ROOT/scripts/rag-eval/extended.jsonl"
  OUTDIR="$OUTDIR/extended"
  shift
fi
GROUP=""
if [[ "${1:-}" == "--group" ]]; then
  if [[ -z "${2:-}" || "$2" == --* ]]; then
    echo "--group 需要一个完整组名，请先用 --list-groups 查看" >&2
    exit 64
  fi
  GROUP="$2"
  shift 2
fi
if (( $# > 1 )) || [[ -n "$GROUP" && "${1:-}" == "--list-groups" ]]; then
  echo "用法: run-eval.sh [--extended] [--list-groups | [--group 组名] [--save-baseline|--vs-baseline]]" >&2
  exit 64
fi

MODE="${1:-}"
case "$MODE" in
  --list-groups|--save-baseline|--vs-baseline|"") ;;
  *) echo "未知参数: $MODE" >&2; exit 64 ;;
esac
[ -f "$QS" ] || { echo "缺查询集: $QS" >&2; exit 1; }
if [[ "$MODE" == "--list-groups" ]]; then
  exec node "$ROOT/scripts/rag-eval/eval.mjs" - "$QS" --list-groups
fi
if [[ -n "$GROUP" ]]; then
  # 先核实组名，再用摘要隔离输出路径。空格、斜杠等都只作为组名内容。
  GROUP_ID=$(node --input-type=module -e '
    import { createHash } from "node:crypto"
    import { readFileSync } from "node:fs"
    import { parseQueries } from "./scripts/rag-eval/queries.mjs"
    const file = process.argv[1]
    const group = process.argv[2].trim()
    const rows = parseQueries(readFileSync(file, "utf8"), file)
    if (!rows.some(row => (row.group || "未分组") === group)) {
      console.error("--group 需要一个完整组名，请先用 --list-groups 查看")
      process.exit(64)
    }
    console.log(createHash("sha256").update(group).digest("hex"))
  ' "$QS" "$GROUP") || exit $?
  OUTDIR="$OUTDIR/groups/$GROUP_ID"
fi
[ -f "$JAR" ] || { echo "缺 jar: $JAR   先跑 mvn package" >&2; exit 1; }

case "$MODE" in
  --save-baseline) OUT="$OUTDIR/baseline.json"; EXTRA=() ;;
  --vs-baseline)
     [ -f "$OUTDIR/baseline.json" ] || { echo "找不到 $OUTDIR/baseline.json。请先为当前查询集执行 --save-baseline"; exit 1; }
     OUT="$OUTDIR/latest.json"; EXTRA=(--baseline "$OUTDIR/baseline.json") ;;
  "") OUT="$OUTDIR/latest.json"; EXTRA=() ;;
esac

if [[ -n "$GROUP" ]]; then
  EXTRA+=(--group "$GROUP")
fi
mkdir -p "$OUTDIR" || exit 1
exec node "$ROOT/scripts/rag-eval/eval.mjs" "$JAR" "$QS" --out "$OUT" "${EXTRA[@]+"${EXTRA[@]}"}"
