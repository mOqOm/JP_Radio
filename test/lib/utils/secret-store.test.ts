import fs from 'fs';
import os from 'os';
import path from 'path';
import SecretStore from '@/utils/secret-store';

describe('SecretStore', () => {
  let dir: string;
  let keyPath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-radio-secret-'));
    keyPath = path.join(dir, 'secret.key');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true });
  });

  it('暗号化した値には元の文字列が含まれず、別のインスタンスでも元に戻せる', () => {
    const encrypted = new SecretStore(keyPath).encrypt('p@ss パスワード');
    expect(encrypted).not.toContain('p@ss');
    expect(SecretStore.isEncrypted(encrypted)).toBe(true);
    expect(new SecretStore(keyPath).decrypt(encrypted)).toBe('p@ss パスワード');
  });

  it('同じ値でも毎回違う結果になる', () => {
    const store = new SecretStore(keyPath);
    expect(store.encrypt('a')).not.toBe(store.encrypt('a'));
  });

  it('以前のバージョンが平文で保存した値は、そのまま返す', () => {
    expect(new SecretStore(keyPath).decrypt('plain')).toBe('plain');
  });

  it('鍵が違う、または値が書き換えられていれば例外になる', () => {
    const store = new SecretStore(keyPath);
    const encrypted = store.encrypt('secret');
    const other = new SecretStore(path.join(dir, 'other.key'));
    other.encrypt('x');
    expect(() => other.decrypt(encrypted)).toThrow();
    expect(() => store.decrypt(`${encrypted.slice(0, -4)}AAAA`)).toThrow();
  });
});
