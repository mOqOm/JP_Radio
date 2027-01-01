import fs from 'fs';

/** 設定1件分。`type`は値の型('string'/'boolean'/'number'。それ以外は変換しない)。 */
interface ConfigEntry {
  type: string;
  value: unknown;
}

/**
 * 設定画面の値を保存するクラス。Volumioの標準ライブラリ`v-conf`と同じ形式のファイルを読み書きするため、
 * 以前のバージョンで保存した設定をそのまま引き継げる。キーは`'radikoAreas.JP13'`のように`.`で階層を指定する。
 */
export default class PluginConfig {
  private readonly data: Record<string, any>;
  private saveScheduled = false;

  /**
   * 設定ファイルを読み込む。ファイルが無い、または壊れている場合は空の設定として扱う。
   * @param filePath 設定ファイルの絶対パス。
   * @param onSaveError 保存に失敗した時の通知先。
   */
  constructor(private readonly filePath: string, private readonly onSaveError: (error: any) => void) {
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      data = undefined;
    }
    this.data = typeof data === 'object' && data !== null ? data : {};
  }

  /**
   * 設定値を返す。キーが無ければundefined。
   */
  get(key: string): any {
    let node: any = this.data;
    for (const name of key.split('.')) {
      node = node?.[name];
    }
    return node?.value === undefined ? undefined : this.#convert(node.type, node.value);
  }

  /**
   * 設定値を変更し、ファイルへ保存する。続けて変更した分は1回にまとめて書き込む。
   */
  set(key: string, value: string | number | boolean): void {
    let node: any = this.data;
    for (const name of key.split('.')) {
      node[name] ??= {};
      node = node[name];
    }
    const entry: ConfigEntry = node;
    entry.type ??= typeof value;
    entry.value = this.#convert(entry.type, value);

    if (this.saveScheduled === false) {
      this.saveScheduled = true;
      setImmediate(() => this.#save());
    }
  }

  #convert(type: string, value: unknown): unknown {
    switch (type) {
      case 'string':
        return String(value);
      case 'boolean':
        return Boolean(value);
      case 'number':
        return Number(value);
      default:
        return value;
    }
  }

  /**
   * 書き込み中に電源が切れても設定が壊れないよう、別ファイルに書いてから置き換える。
   */
  #save(): void {
    this.saveScheduled = false;
    const tempPath = `${this.filePath}.tmp`;
    try {
      // Radikoのパスワードを含むため、元のファイルより緩い権限にしない
      const mode = fs.existsSync(this.filePath) === true ? fs.statSync(this.filePath).mode & 0o777 : 0o600;
      fs.rmSync(tempPath, { force: true });
      const fd = fs.openSync(tempPath, 'w', mode);
      try {
        fs.writeFileSync(fd, JSON.stringify(this.data));
        // 置き換える前に、内容を確実にディスクへ書き出す
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tempPath, this.filePath);
    } catch (error: any) {
      this.onSaveError(error);
    }
  }
}
