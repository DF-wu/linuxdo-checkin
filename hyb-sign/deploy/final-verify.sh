#!/usr/bin/env bash
# 最終驗證：主世界 18 項自檢 + 對齊 daemon
set -euo pipefail
export AXPW=0
export SSH_ASKPASS2=z
export SSH_ASKPASS=/tmp/askpass.sh 2>/dev/null || true
export SSH_ASKPASS=/tmp/askpass.sh
export SSH_ASKPASS_REQUIRE=force
export DISPLAY=:0
SSHOPT="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/tmp/kh -o ConnectTimeout=15"
ssh $SSHOPT df@axolotl.newhome "mkdir -p ~/hyb-sign/artifacts && docker run --rm --network container:gluetun-jp -v \$HOME/hyb-sign/data:/app/data -v \$HOME/hyb-sign/logs:/app/logs -v \$HOME/hyb-sign/artifacts:/app/artifacts hyb-sign:latest run --audit 2>&1 | grep -E 'AUDIT|^[✓✗]' | head -22"
ssh $SSHOPT df@axolotl.newhome 'cd ~/hyb-sign && bash deploy/watchdog.sh; sleep 2; docker ps --filter name=hyb-checkin --format "{{.Names}} {{.Status}}"; docker logs --tail 2 hyb-checkin 2>&1'