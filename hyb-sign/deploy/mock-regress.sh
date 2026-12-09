#!/usr/bin/env bash
# 容器內對本地 mock 站做端到端回歸（低風險、零外站流量）
set -euo pipefail
export AXPW=0
export SSH_ASKPASS=/tmp/askpass.sh 2>/dev/null || true
export SSH_ASKPASS=/tmp/askpass.sh
export SSH_ASKPASS_REQUIRE=force
export DISPLAY=:0
SSHOPT="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/tmp/kh -o ConnectTimeout=15"
ssh $SSHOPT df@axolotl.newhome "docker run --rm --entrypoint bash --network container:gluetun-jp hyb-sign:latest -lc '
  export DISPLAY=:99
  (Xvfb :99 -screen 0 1440x900x24 -nolisten tcp >/dev/null 2>&1 &); sleep 1.2
  node test/mock-server.mjs >/tmp/mock.log 2>&1 & sleep 1
  CONFIG=test/site.test.json BASE_URL=http://127.0.0.1:18080 ALLOW_ANY_HOST=1 EGRESS_CHECK=0 CHAIN_PROXY=http://127.0.0.1:8888 node src/index.mjs --force 2>&1 | tail -6; echo ---XVFB---; ls -l /tmp/.X11-unix 2>&1; xdpyinfo -display :99 2>&1 | head -2; echo ---MOCK---; cat /tmp/mock.log; ss -ltnp | grep 18080 || true'"