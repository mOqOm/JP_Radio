import fs from 'fs';
import os from 'os';
import path from 'path';
import PluginConfig from '@/utils/plugin-config';

describe('PluginConfig', () => {
  const onSaveError = jest.fn();
  let dir: string;
  let filePath: string;

  beforeEach(() => {
    onSaveError.mockReset();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-radio-config-'));
    filePath = path.join(dir, 'config.json');
    fs.writeFileSync(filePath, JSON.stringify({
      servicePort: { type: 'int', value: 9000 },
      radikoUser: { type: 'string', value: '' },
      radikoAreas: Object.fromEntries([['JP13', { type: 'boolean', value: true }]]),
      unknownKey: { type: 'string', value: '旧バージョンの設定' },
    }));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true });
  });

  const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  it('保存済みの値を読み、無いキーはundefinedを返す', () => {
    const config = new PluginConfig(filePath, onSaveError);
    expect(config.get('servicePort')).toBe(9000);
    expect(config.get('radikoAreas.JP13')).toBe(true);
    for (const key of ['tempo', 'radikoAreas', 'radikoAreas.JP1', 'missing.JP1']) {
      expect(config.get(key)).toBeUndefined();
    }
  });

  it('変更を1回にまとめて保存し、読み直しても同じ値になる。触っていない設定は残す', async () => {
    const write = jest.spyOn(fs, 'writeFileSync');
    const config = new PluginConfig(filePath, onSaveError);
    config.set('servicePort', 9100);
    config.set('radikoUser', 'user@example.com');
    config.set('radikoAreas.JP13', false);
    config.set('radikoAreas.JP27', true);
    await flush();
    expect(write).toHaveBeenCalledTimes(1);
    write.mockRestore();

    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual({
      servicePort: { type: 'int', value: 9100 },
      radikoUser: { type: 'string', value: 'user@example.com' },
      radikoAreas: Object.fromEntries([['JP13', { type: 'boolean', value: false }], ['JP27', { type: 'boolean', value: true }]]),
      unknownKey: { type: 'string', value: '旧バージョンの設定' },
    });
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it.each([['壊れている', '{"servicePort":'], ['空', ''], ['オブジェクトでない', 'null']])('ファイルが%s場合は空の設定として扱い、保存もできる', async (_name, content) => {
    fs.writeFileSync(filePath, content);
    const config = new PluginConfig(filePath, onSaveError);
    expect(config.get('servicePort')).toBeUndefined();
    config.set('servicePort', 9000);
    await flush();
    expect(new PluginConfig(filePath, onSaveError).get('servicePort')).toBe(9000);
  });

  it('保存できない場合は例外にせず通知する', async () => {
    const config = new PluginConfig(path.join(dir, 'missing', 'config.json'), onSaveError);
    config.set('servicePort', 9000);
    await flush();
    expect(onSaveError).toHaveBeenCalledTimes(1);
  });
});
