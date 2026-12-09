#!/usr/bin/env bash
# 檢查 systemd --user timer 與看門狗單元是否啟用
set -euo pipefail
export AXPW=0
export SSH_ASKPASS=/tmp/askpass.sh 2>/dev/null || true
export SSH_ASKPASS_REQUIRE=force
export DISPLAY=:0
SSHOPT="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/tmp/kh -o ConnectTimeout=15"
ssh $SSHOPT df@axolotl.newhome 'export XDG_RUNTIME_DIR=/run/user/$(id -u); systemctl --user list-timers --all 2>/dev/null | grep -E "hyb|NEXT" ; systemctl --user is-enabled hyb-checkin-watchdog.timer 2>/dev/null; ls ~/hyb-sign/deploy/systemd/'