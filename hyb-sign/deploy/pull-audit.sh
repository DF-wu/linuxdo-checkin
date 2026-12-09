#!/usr/bin/env bash
# 拉回最新 audit 產物（本地除錯用）
set -euo pipefail
export AXPW=0
export SSH_ASKPASS=/tmp/askpass.sh
export SSH_ASKPASS_REQUIRE=force
export DISPLAY=:0
SSHOPT="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/tmp/kh -o ConnectTimeout=15"
REMOTE=$(ssh $SSHOPT df@axolotl.newhome "ls -t ~/hyb-sign/artifacts/audit-*.json | head -1")
echo "remote=$REMOTE"
scp $SSHOPT "df@axolotl.newhome:$REMOTE" /workspace/hyb-sign/artifacts/audit-final.json
python3 - <<'PY'
import json
d=json.load(open('/workspace/hyb-sign/artifacts/audit-final.json'))
print(d['passed'], '/', d['total'], d.get('url'))
PY