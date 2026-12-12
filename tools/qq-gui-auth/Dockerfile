ARG NAPCAT_IMAGE=mlikiowa/napcat-docker:v4.18.42
FROM ${NAPCAT_IMAGE}

ENV DEBIAN_FRONTEND=noninteractive

# 仅增量安装按需启动的轻量 VNC / noVNC 与中文字体，与正式 NapCat 使用完全一致的 /opt/QQ 二进制与运行库。
RUN apt-get update -qq \
  && apt-get install -y -qq --no-install-recommends \
    x11vnc \
    openbox \
    novnc \
    websockify \
    fonts-wqy-zenhei \
  && rm -rf /var/lib/apt/lists/*

COPY entrypoint.sh /usr/local/bin/qq-gui-entrypoint.sh
RUN chmod 0755 /usr/local/bin/qq-gui-entrypoint.sh

ENTRYPOINT ["/usr/local/bin/qq-gui-entrypoint.sh"]
