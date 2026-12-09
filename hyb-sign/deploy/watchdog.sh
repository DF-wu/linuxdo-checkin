#!/bin/sh
# 看門狗：gluetun 重啟會換 netns/IP，導致 checkin 容器斷線；偵測後重建。
set -e
NAME=hyb-checkin
VPN="${VPN_CONTAINER:-gluetun-romania}"
VPN_ID=$(docker inspect -f '{{.Id}}' "$VPN" 2>/dev/null || true)
[ -z "$VPN_ID" ] && { echo "vpn-missing"; exit 0; }
CUR=$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$NAME" 2>/dev/null || true)
RUN=$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null || true)
CUR_IMG=$(docker inspect -f '{{.Image}}' "$NAME" 2>/dev/null || true)
LATEST_IMG=$(docker inspect -f '{{.Id}}' hyb-sign:latest 2>/dev/null || true)
if [ "$CUR" = "container:$VPN_ID" ] && [ "$RUN" = "true" ] && [ "$CUR_IMG" = "$LATEST_IMG" ]; then exit 0; fi
echo "rebuild: cur=$CUR vpn=$VPN_ID run=$RUN img=$CUR_IMG latest=$LATEST_IMG"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --restart unless-stopped \
  --network container:$VPN \
  -v "$HOME/hyb-sign/data:/app/data" -v "$HOME/hyb-sign/logs:/app/logs" \
  -v "$HOME/hyb-sign/config:/app/config:ro" \
  -v "$HOME/hyb-sign/artifacts:/app/artifacts" \
  -e TZ=Asia/Taipei --shm-size=512m \
  hyb-sign:latest daemon
