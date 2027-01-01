#!/bin/bash
# 配布物だけをプラグインのインストール先へ配置する(npm run buildから呼ばれる)
set -euo pipefail

PLUGIN_DIR="${PLUGIN_DIR:-/data/plugins/music_service/jp_radio}"

# 必要なファイルがそろっていることを確かめてから、旧バージョンを削除する
ls dist/index.js dist/THIRD_PARTY_LICENSES.txt UIConfig.json i18n assets config.json package.json volumio-plugin.json install.sh uninstall.sh README.md README_EN.md LICENSE >/dev/null

rm -rf "$PLUGIN_DIR"
mkdir -p "$PLUGIN_DIR/dist"

cp dist/index.js dist/THIRD_PARTY_LICENSES.txt "$PLUGIN_DIR/dist/"
cp -r UIConfig.json i18n assets config.json volumio-plugin.json install.sh uninstall.sh README.md README_EN.md LICENSE "$PLUGIN_DIR/"

# 依存パッケージはdist/index.jsに含まれているため、インストール先で再度取得されないよう一覧から外す
node -e '
const { scripts, dependencies, devDependencies, ...rest } = require("./package.json");
console.log(JSON.stringify(rest, null, 2));
' >"$PLUGIN_DIR/package.json"
