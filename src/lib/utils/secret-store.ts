import fs from 'fs';
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

/** 暗号化した値の先頭に付ける目印。以前のバージョンが平文で保存した値と区別する。 */
const ENCRYPTED_PREFIX = 'enc:v1:';
const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

/**
 * パスワードなどを暗号化して設定ファイルに保存するためのクラス。鍵は機器ごとに作り、設定ファイルとは別のファイルに置く。
 * 設定ファイルだけが他人の手に渡っても読めないようにするもので、鍵も読める相手(本体に管理者として入れる人)には効果が無い。
 */
export default class SecretStore {
  /**
   * @param keyPath 鍵を保存するファイルの絶対パス。無ければ最初に暗号化する時に作る。
   */
  constructor(private readonly keyPath: string) { }

  static isEncrypted(value: string): boolean {
    return value.startsWith(ENCRYPTED_PREFIX);
  }

  encrypt(text: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.#loadOrCreateKey(), iv, { authTagLength: AUTH_TAG_BYTES });
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return ENCRYPTED_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }

  /**
   * 暗号化した値を元に戻す。平文で保存された値はそのまま返す。
   * 鍵が無い、または値が壊れている場合は例外になる。
   */
  decrypt(value: string): string {
    if (SecretStore.isEncrypted(value) === false) {
      return value;
    }
    const data = Buffer.from(value.slice(ENCRYPTED_PREFIX.length), 'base64');
    const decipher = createDecipheriv(ALGORITHM, fs.readFileSync(this.keyPath), data.subarray(0, IV_BYTES), { authTagLength: AUTH_TAG_BYTES });
    decipher.setAuthTag(data.subarray(IV_BYTES, IV_BYTES + AUTH_TAG_BYTES));
    return Buffer.concat([decipher.update(data.subarray(IV_BYTES + AUTH_TAG_BYTES)), decipher.final()]).toString('utf8');
  }

  #loadOrCreateKey(): Buffer {
    if (fs.existsSync(this.keyPath) === true) {
      const key = fs.readFileSync(this.keyPath);
      if (key.length === KEY_BYTES) {
        return key;
      }
    }
    const key = randomBytes(KEY_BYTES);
    fs.writeFileSync(this.keyPath, key, { mode: 0o600 });
    return key;
  }
}
