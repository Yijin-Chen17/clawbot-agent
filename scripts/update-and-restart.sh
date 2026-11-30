#!/usr/bin/env bash
# ==============================================================================
# Clawbot Agent - 公共自动化拉取更新与重启服务脚本
# 适用场景: calcury 本人、其他普通用户 (如 yijin) 或 root (sudo) 登录执行
# ==============================================================================

set -euo pipefail

# 1. 确保统一的 umask，保证同组权限（可读写）
umask 0002

APP_DIR="/home/calcury/app/clawbot-agent"
SERVICE_USER="calcury"
SERVICE_NAME="clawbot-agent"

# 2. 整个部署过程必须使用服务账号，包括访问其私有的 PM2 socket。
# 目录可写并不代表其他用户有权连接 rpc.sock。
if [ "$(id -un)" != "${SERVICE_USER}" ]; then
    SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
    echo "========================================================"
    echo "⚙️ 切换为 ${SERVICE_USER} 身份执行部署..."
    echo "========================================================"
    if [ "$(id -u)" -eq 0 ] && command -v runuser >/dev/null 2>&1; then
        exec runuser -u "${SERVICE_USER}" -- env HOME="/home/${SERVICE_USER}" bash "${SCRIPT_PATH}" "$@"
    elif command -v sudo >/dev/null 2>&1; then
        exec sudo -H -u "${SERVICE_USER}" -- bash "${SCRIPT_PATH}" "$@"
    else
        echo "❌ 无法切换到 ${SERVICE_USER}。请以该用户运行，或配置 sudo 后重试。" >&2
        exit 1
    fi
fi

CURRENT_USER="$(whoami)"
echo "========================================================"
echo "🚀 开始更新与重启 Clawbot Agent 服务"
echo "👤 执行账号: ${CURRENT_USER} (UID: $(id -u))"
echo "📅 执行时间: $(date '+%Y-%m-%d %H:%M:%S')"
echo "========================================================"

# 3. 环境变量准备（补全 nodejs / pnpm / pm2 路径，指向公共 pm2 运行实例）
export PATH="/home/calcury/nodejs/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
export PM2_HOME="/home/calcury/.pm2"
export GIT_TERMINAL_PROMPT=0

# 4. 服务账号无权写入时直接报错，避免反复切换用户。
if [ ! -w "${APP_DIR}" ] || { [ -e "${PM2_HOME}" ] && [ ! -w "${PM2_HOME}" ]; }; then
    echo "❌ 权限检查失败: ${CURRENT_USER} 无法写入应用目录或 PM2 目录。请检查目录所有权和权限。" >&2
    exit 1
fi

# 5. 进入应用目录并设置 git 安全目录
cd "${APP_DIR}"
git config --global --add safe.directory "${APP_DIR}" 2>/dev/null || true

# 6. 从 GitHub main 拉取最新代码（带重试与超时控制，避免卡死）
echo ""
echo "📥 [1/4] 正在拉取 GitHub origin/main 最新代码..."
FETCH_OK=0
for i in 1 2 3; do
    if git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=15 fetch origin main; then
        FETCH_OK=1
        break
    else
        echo "⚠️ 访问 GitHub 超时或失败，第 $i/3 次重试..."
        sleep 2
    fi
done

if [ "$FETCH_OK" -eq 1 ]; then
    git checkout main
    git merge --ff-only origin/main || git pull origin main --ff-only
    LATEST_COMMIT="$(git log -1 --format='%h - %s (%cr) <%an>')"
    echo "✅ 已同步至最新提交: ${LATEST_COMMIT}"
else
    echo "⚠️ 无法连接至 GitHub，将使用本地最新代码继续执行构建与启动流程。"
fi

# 7. 安装依赖
echo ""
echo "📦 [2/4] 检查并安装项目依赖 (pnpm install)..."
pnpm install

# 8. 编译构建前端
echo ""
echo "🔨 [3/4] 编译前端项目 (pnpm run build)..."
mkdir -p "${APP_DIR}/client/dist"
chmod 2775 "${APP_DIR}/client/dist" 2>/dev/null || true
pnpm run build
chmod -R g+rwX "${APP_DIR}/client/dist" 2>/dev/null || true
find "${APP_DIR}/client/dist" -type d -exec chmod g+s {} + 2>/dev/null || true

# 9. 重启或启动 PM2 服务
echo ""
echo "🔄 [4/4] 重启后台服务 (${SERVICE_NAME})..."
pm2 startOrRestart ecosystem.config.cjs --only "${SERVICE_NAME}"

echo ""
echo "========================================================"
echo "🎉 部署完成！当前 PM2 服务状态:"
echo "========================================================"
pm2 status "${SERVICE_NAME}"

echo ""
echo "📋 最新运行日志预览:"
echo "--------------------------------------------------------"
pm2 logs "${SERVICE_NAME}" --lines 15 --nostream
echo "--------------------------------------------------------"
echo "✅ Clawbot Agent 更新并启动成功！"
