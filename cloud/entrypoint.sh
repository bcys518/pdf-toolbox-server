#!/bin/sh
# 容器入口：unoconvert 模式下先把 unoserver 拉起来，再起业务服务。
# 用 sh 而不是 bash：debian-slim 里没有 bash 的保证，sh 一定在。
set -e

if [ "$CONVERT_MODE" = "unoconvert" ]; then
  echo "[entrypoint] starting unoserver on 127.0.0.1:2003"
  unoserver --port 2003 --interface 127.0.0.1 &

  i=0
  while [ "$i" -lt 20 ]; do
    if python3 -c "import socket,sys; s=socket.socket(); s.settimeout(0.5); sys.exit(0 if s.connect_ex(('127.0.0.1',2003))==0 else 1)"; then
      echo "[entrypoint] unoserver ready after ${i}s"
      break
    fi
    i=$((i + 1))
    sleep 1
  done

  if [ "$i" -ge 20 ]; then
    echo "[entrypoint] WARN unoserver 20 秒内没起来，退回 soffice 模式"
    export CONVERT_MODE=soffice
  fi
fi

echo "[entrypoint] mode=$CONVERT_MODE port=$PORT"

# 字体自检：缺中文字体会让每份文档变成方框，而 LibreOffice 不会报错。
# 缺字体 → 直接拒绝启动（云托管会标记不健康，比静默产出坏 PDF 好）；
# 只是别名没生效 → 告警后继续（可用 FONT_STRICT=1 升级为拒绝启动）。
sh ./healthcheck-fonts.sh

exec node server.js
