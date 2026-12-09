#!/usr/bin/env bash
# 對齊 daemon 容器與最新映像/網路（可重複執行）
set -euo pipefail
export AXPW=0
export SSH_ASKPASS2=y
export SSH_ASKPASS=/tmp/askpass.sh
export SSH_ASKPASS_REQUIRE=force
export DISPLAY=:0
SSHOPT="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/tmp/kh -o ConnectTimeout=15"
ssh $SSHOPT df@axolotl.newhome 'cd ~/hyb-sign && bash deploy/watchdog.sh; sleep 2; docker ps --filter name=hyb-checkin --format "{{.Names}} {{.Status}} image={{.Image}}"; docker logs --tail 4 hyb-checkin 2>&1'