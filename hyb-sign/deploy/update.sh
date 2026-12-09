#!/bin/sh
# 從開發機推送 + 重建 + 重建容器（在 axolotl 上執行）
set -e
cd "$HOME/hyb-sign"
docker build -t hyb-sign:latest .
docker rm -f hyb-checkin >/dev/null 2>&1 || true
./deploy/watchdog.sh
echo updated
