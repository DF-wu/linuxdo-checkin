#!/bin/sh
# 常用維運
case "${1:-help}" in
  probe)  shift; docker exec hyb-checkin sh -c "node src/index.mjs --probe $*" ;;
  run)    shift; docker exec hyb-checkin sh -c "node src/index.mjs $*" ;;
  logs)   docker logs --tail 40 hyb-checkin ;;
  status) docker ps --filter name=hyb-checkin --format '{{.Status}}'; cat "$HOME/hyb-sign/logs/latest.md" 2>/dev/null ;;
  cookies) shift; docker cp "$1" hyb-checkin:/tmp/c.txt; docker exec hyb-checkin node src/index.mjs --import-cookies /tmp/c.txt ;;
  *) echo "usage: ops.sh probe|run|logs|status|cookies <file>" ;;
esac
