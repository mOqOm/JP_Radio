import fs from 'fs';

/**
 * JSONファイルを読む。ファイルが無い、または壊れている場合はundefinedを返す。
 */
export function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * JSONファイルを保存する。書き込み中に電源が切れても壊れないよう、別ファイルに書いてから置き換える。
 * パスワードや再生履歴を含むため、元のファイルより緩い権限にしない(新規作成時は所有者だけが読める)。
 */
export function writeJsonFile(filePath: string, data: unknown): void {
  const tempPath = `${filePath}.tmp`;
  const mode = fs.existsSync(filePath) === true ? fs.statSync(filePath).mode & 0o777 : 0o600;
  fs.rmSync(tempPath, { force: true });
  const fd = fs.openSync(tempPath, 'w', mode);
  try {
    fs.writeFileSync(fd, JSON.stringify(data));
    // 置き換える前に、内容を確実にディスクへ書き出す
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tempPath, filePath);
}
