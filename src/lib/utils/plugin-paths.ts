import fs from 'fs';
import path from 'path';

/**
 * 指定ディレクトリから親へたどり、`UIConfig.json`があるディレクトリを返す。
 * 配布物は`dist/index.js`の1ファイル、テスト時は`src/lib/utils/`と、このコードの置かれる深さが異なるため。
 */
function findPluginRoot(startDir: string): string {
  let dir = startDir;
  while (fs.existsSync(path.join(dir, 'UIConfig.json')) === false) {
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`UIConfig.json not found above ${startDir}`);
    }
    dir = parent;
  }
  return dir;
}

/** プラグインのインストールルート(`i18n/`, `UIConfig.json`, `assets/`が配置される場所)。 */
export const PLUGIN_ROOT = findPluginRoot(__dirname);

/** `i18n/`ディレクトリへの絶対パス。 */
export const I18N_DIR = path.join(PLUGIN_ROOT, 'i18n');

/** `UIConfig.json`への絶対パス。 */
export const UI_CONFIG_PATH = path.join(PLUGIN_ROOT, 'UIConfig.json');

/** 局ロゴのローカルキャッシュ等を保存する`assets/images/`ディレクトリへの絶対パス。 */
export const ASSETS_IMAGES_DIR = path.join(PLUGIN_ROOT, 'assets', 'images');
