// src/と、使っている依存パッケージの必要な部分だけを dist/index.js の1ファイルにまとめる
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const { metafile } = esbuild.buildSync({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  platform: 'node',
  target: 'node20',
  minify: true,
  // ログのスタックトレースを読めるように、関数名・クラス名は残す
  keepNames: true,
  // スタックトレースの位置を元のソースに戻すためのもの。配布物には含めない
  sourcemap: 'external',
  metafile: true,
  logLevel: 'info',
});

// 各パッケージのライセンスは、まとめた後も著作権表示を残すことを求めている
const packageDirs = new Set(
  Object.keys(metafile.inputs)
    .map((input) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input)?.[1])
    .filter((dir) => dir !== undefined)
);
const notices = [...packageDirs].sort().map((dir) => {
  const { name, version, license } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const licenseFile = fs.readdirSync(dir).find((file) => /^licen[sc]e/i.test(file));
  const text = licenseFile !== undefined ? fs.readFileSync(path.join(dir, licenseFile), 'utf8').trim() : '';
  return `${name} ${version} (${license})\n\n${text}\n`;
});
fs.writeFileSync('dist/THIRD_PARTY_LICENSES.txt', notices.join(`\n${'-'.repeat(80)}\n\n`));
