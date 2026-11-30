#!/bin/bash
# QA #60：构建「真实 jar」测试件（Spark 应用主类）。
# 用法：bash qa/qa060-evidence/scripts/build-jar.sh <输出 jar 路径>
# 产物不进 git（jar 是二进制构建物），源码在 qa/qa060-evidence/jar-src/。
set -euo pipefail

OUT="${1:?用法: build-jar.sh <输出 jar 路径>}"
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/../jar-src"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# 目标字节码 Java 8（Spark 3.5 支持 8u201+/11/17）。JDK 8 的 javac 不认 --release，
# 故先探测 --release 支持，不支持时退回 -source/-target 1.8。
if javac --release 8 -version >/dev/null 2>&1; then
  mkdir -p "$WORK/classes"
  javac --release 8 -d "$WORK/classes" "$SRC/qa60/SparkProbe.java"
else
  mkdir -p "$WORK/classes"
  javac -source 1.8 -target 1.8 -d "$WORK/classes" "$SRC/qa60/SparkProbe.java"
fi
jar cfe "$OUT" qa60.SparkProbe -C "$WORK/classes" .

echo "built: $OUT"
ls -l "$OUT"
unzip -l "$OUT"

# 本地自检（无 Spark 时走回退分支，但必须正常退出）
java -cp "$OUT" qa60.SparkProbe
