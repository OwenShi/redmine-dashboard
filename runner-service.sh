#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RUNNER_SCRIPT="$SCRIPT_DIR/review-loop-runner.js"
ENV_FILE="$SCRIPT_DIR/.runner.env"
LABEL="com.shiwj.mr-review-loop-runner"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$PLIST_DIR/$LABEL.plist"
LOG_DIR="$HOME/.local/state/mr-review-loop"
STDOUT_LOG="$LOG_DIR/runner-stdout.log"
STDERR_LOG="$LOG_DIR/runner-stderr.log"
GUI_DOMAIN="gui/$(id -u)"

usage() {
  cat <<'EOF'
用法: bash runner-service.sh <install|uninstall|start|stop|restart|status|logs>

命令说明:
  install    生成 LaunchAgent plist 并注册开机自启 + 崩溃自动拉起
  uninstall  停止并卸载 LaunchAgent，删除 plist（保留 .runner.env 与日志）
  start      启动已安装的服务
  stop       停止服务（不会崩溃重启）
  restart    立即重启服务
  status     查看 launchd 加载状态、PID 与最近 20 行日志
  logs       实时跟踪标准输出与错误日志
EOF
}

resolve_node() {
  local node_bin
  node_bin=$(command -v node || true)
  if [ -z "$node_bin" ] && [ -x /opt/homebrew/bin/node ]; then
    node_bin=/opt/homebrew/bin/node
  fi
  if [ -z "$node_bin" ] && [ -x /usr/local/bin/node ]; then
    node_bin=/usr/local/bin/node
  fi
  if [ -z "$node_bin" ] || [ ! -x "$node_bin" ]; then
    echo "错误: 未找到可执行的 node，请先确认 PATH 或安装 Node.js。" >&2
    exit 1
  fi
  echo "$node_bin"
}

check_env_file() {
  if [ ! -f "$ENV_FILE" ]; then
    cat >&2 <<EOF
错误: 未找到 $ENV_FILE
请先创建该文件，例如:
  cat > "$ENV_FILE" <<'ENV'
  DASHBOARD_URL=http://172.16.3.177:7788
  REVIEW_LOOP_TOKEN=<与 177 服务端一致的 Runner 机器密钥>
  RUNNER_REPOS=/Users/shiwj/Documents/workspace/Scutech/dbackup2
  ENV
EOF
    exit 1
  fi
  if ! grep -Eq '^\s*DASHBOARD_URL=.+' "$ENV_FILE" || ! grep -Eq '^\s*(RUNNER_REPOS|WORKBENCH_REPOS)=.+' "$ENV_FILE"; then
    echo "错误: $ENV_FILE 必须配置 DASHBOARD_URL 与 RUNNER_REPOS（非空）。" >&2
    exit 1
  fi
}

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

cmd_install() {
  check_env_file
  local node_bin
  node_bin=$(resolve_node)
  mkdir -p "$PLIST_DIR" "$LOG_DIR"

  cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$(xml_escape "$LABEL")</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$node_bin")</string>
    <string>$(xml_escape "$RUNNER_SCRIPT")</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "$SCRIPT_DIR")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(xml_escape "$HOME/.local/bin:$(dirname "$node_bin"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>$(xml_escape "$STDOUT_LOG")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$STDERR_LOG")</string>
</dict>
</plist>
EOF

  launchctl bootout "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1 || true
  launchctl bootstrap "$GUI_DOMAIN" "$PLIST_PATH"
  echo "已安装并启动 LaunchAgent: $LABEL"
  echo "  Plist: $PLIST_PATH"
  echo "  Node:  $node_bin"
  echo "  日志:  $STDOUT_LOG"
}

cmd_uninstall() {
  launchctl bootout "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1 || true
  rm -f "$PLIST_PATH"
  echo "已卸载 LaunchAgent: $LABEL（已保留 .runner.env 与日志文件）"
}

cmd_start() {
  if [ ! -f "$PLIST_PATH" ]; then
    echo "服务尚未安装，请先运行: bash runner-service.sh install" >&2
    exit 1
  fi
  launchctl bootstrap "$GUI_DOMAIN" "$PLIST_PATH" >/dev/null 2>&1 || true
  launchctl kickstart -k "$GUI_DOMAIN/$LABEL"
  echo "已启动 $LABEL"
}

cmd_stop() {
  launchctl bootout "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1 || true
  echo "已停止 $LABEL"
}

cmd_restart() {
  if [ ! -f "$PLIST_PATH" ]; then
    echo "服务尚未安装，请先运行: bash runner-service.sh install" >&2
    exit 1
  fi
  launchctl kickstart -k "$GUI_DOMAIN/$LABEL"
  echo "已重启 $LABEL"
}

cmd_status() {
  echo "=== LaunchAgent ($LABEL) ==="
  if [ -f "$PLIST_PATH" ]; then
    echo "Plist: 已存在 ($PLIST_PATH)"
  else
    echo "Plist: 未安装"
  fi
  if launchctl print "$GUI_DOMAIN/$LABEL" >/tmp/rl-status.$$ 2>&1; then
    grep -E "state =|pid =|last exit code =" /tmp/rl-status.$$ || true
  else
    echo "状态: 未加载"
  fi
  rm -f /tmp/rl-status.$$
  if [ -f "$STDOUT_LOG" ]; then
    echo "--- 最近标准输出 ($STDOUT_LOG) ---"
    tail -n 20 "$STDOUT_LOG" || true
  fi
  if [ -s "$STDERR_LOG" ]; then
    echo "--- 最近错误输出 ($STDERR_LOG) ---"
    tail -n 20 "$STDERR_LOG" || true
  fi
}

cmd_logs() {
  mkdir -p "$LOG_DIR"
  touch "$STDOUT_LOG" "$STDERR_LOG"
  tail -n 50 -f "$STDOUT_LOG" "$STDERR_LOG"
}

ACTION=${1:-}
case "$ACTION" in
  install)   cmd_install ;;
  uninstall) cmd_uninstall ;;
  start)     cmd_start ;;
  stop)      cmd_stop ;;
  restart)   cmd_restart ;;
  status)    cmd_status ;;
  logs)      cmd_logs ;;
  *)
    usage
    exit 1
    ;;
esac
