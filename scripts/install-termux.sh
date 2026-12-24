#!/data/data/com.termux/files/usr/bin/bash
# 时序册安装脚本：适用于 Android Termux、Linux、macOS 上自行运行 SillyTavern 的情况。
# 用法：
#   cd calendar-chronicle
#   bash scripts/install-termux.sh "$HOME/SillyTavern" default-user
# 第二个参数是酒馆的用户名目录；单用户默认就是 default-user。

set -euo pipefail

ST_DIR="${1:-$HOME/SillyTavern}"
USER_NAME="${2:-default-user}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

if [ ! -f "$ST_DIR/server.js" ]; then
    echo "找不到 $ST_DIR/server.js" >&2
    echo "请把酒馆根目录作为第一个参数，例如：" >&2
    echo "  bash scripts/install-termux.sh \"\$HOME/SillyTavern\" default-user" >&2
    exit 1
fi

USER_DIR="$ST_DIR/data/$USER_NAME"
if [ ! -d "$USER_DIR" ]; then
    echo "找不到用户数据目录：$USER_DIR" >&2
    echo "如果你用的是别的酒馆用户名，请把它作为第二个参数。" >&2
    exit 1
fi

EXT_DIR="$USER_DIR/extensions/calendar-chronicle"
WORLD_DIR="$USER_DIR/worlds"
mkdir -p "$EXT_DIR/src" "$EXT_DIR/docs" "$WORLD_DIR"

for file in manifest.json index.js package.json settings.html style.css README.md THIRD_PARTY_NOTICES.md; do
    cp "$PACKAGE_DIR/$file" "$EXT_DIR/$file"
done
cp -R "$PACKAGE_DIR/src/." "$EXT_DIR/src/"
cp -R "$PACKAGE_DIR/docs/." "$EXT_DIR/docs/"
cp "$PACKAGE_DIR/worldbook/时序册.json" "$WORLD_DIR/时序册.json"

echo "已安装到："
echo "  扩展：$EXT_DIR"
echo "  世界书：$WORLD_DIR/时序册.json"
echo
echo "接下来："
echo "  1. 重启酒馆（在酒馆目录运行 ./start.sh 或 bash start.sh）。"
echo "  2. 手机浏览器打开酒馆页面并强制刷新。"
echo "  3. 打开任意一张角色卡；时序册会自动把《时序册》附加为这张卡的附加世界书。"
echo "  4. 每张角色卡第一次打开时默认从当天 08:00 开始，可在右上角“时序册 → 设置 → 当前角色卡时钟”分别修改。"
