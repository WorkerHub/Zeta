#!/bin/bash
# QA #60：生成全部测试件（真实 jar ×3 + 超限文件）。
# 用法：bash qa/qa060-evidence/scripts/make-fixtures.sh <输出目录>
# 说明：三个 jar 内容各不相同 → SHA-256 各不相同，互不触发「同哈希复用」。
set -euo pipefail

OUT_DIR="${1:?用法: make-fixtures.sh <输出目录>}"
HERE="$(cd "$(dirname "$0")" && pwd)"

mkdir -p "$OUT_DIR"

MAIN="$OUT_DIR/qa60-spark-probe-v2.jar"
OTHER="$OUT_DIR/qa60-other-user.jar"
PROBE="$OUT_DIR/qa60-browser-upload-probe.jar"
BIG="$OUT_DIR/qa60-over-limit-101m.jar"

# 1) 主 jar：可运行的 Spark 应用主类
bash "$HERE/build-jar.sh" "$MAIN" >/dev/null

# 2) 第二个账号用的 jar（内容不同 → 哈希不同）
cp "$MAIN" "$OTHER"
TMPW="$(mktemp -d)"
echo "qa060 other-user payload" > "$TMPW/qa60-other.txt"
(cd "$TMPW" && jar uf "$OTHER" qa60-other.txt)

# 3) 浏览器上传链路专用的 jar（哈希全新，保证 POST /uploads 返回 reused=false）
cp "$MAIN" "$PROBE"
echo "qa060 browser upload probe payload" > "$TMPW/qa60-probe.txt"
(cd "$TMPW" && jar uf "$PROBE" qa60-probe.txt)
rm -rf "$TMPW"

# 4) 超限文件：101MB > 100MB 上限
dd if=/dev/zero of="$BIG" bs=1m count=101 2>/dev/null

shasum -a 256 "$MAIN" "$OTHER" "$PROBE"
ls -l "$MAIN" "$OTHER" "$PROBE" "$BIG"
