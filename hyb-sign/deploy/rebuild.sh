#!/usr/bin/env bash
set -euo pipefail
export AXPW=0
export SSH_ASKPASS=/tmp/askpass.sh 2>/dev/null || true
export SSH_ASKPASS=/tmp/askpass.sh
export SSH_ASKPASS_REQUIRE=force
export DISPLAY=:0
SSHOPT="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/tmp/kh -o ConnectTimeout=15"
ssh $SSHOPT df@axolotl.newhome 'cd ~/hyb-sign && grep -n "COPY test" Dockerfile; docker build --no-cache -t hyb-sign:latest . 2>&1 | tail -5; docker inspect -f "created={{.Created}}" hyb-sign:latest; ls test/ | head'