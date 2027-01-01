import fs from 'fs';
import path from 'path';
import { MessageCatalog, messageCatalog } from '@/utils/message-catalog';

describe('i18nの文言', () => {
  const root = path.join(__dirname, '..', '..', '..');

  it.each(['ja', 'en'])('コードで使うメッセージIDが、%sの文言にすべてある', (lang) => {
    const catalog = new MessageCatalog(lang);
    const sources = (fs.readdirSync(path.join(root, 'src'), { recursive: true }) as string[])
      .filter((file) => file.endsWith('.ts'))
      .map((file) => fs.readFileSync(path.join(root, 'src', file), 'utf8'));
    const ids = sources.flatMap((source) => Array.from(
      source.matchAll(/'([A-Z]{3}_[IWE]\d{3}|(?:BROWSE|PROGINFO|ERROR|WARNING|FAVOURITE|PLAYBACK|RESTART)_[A-Z_]+)'/g), (match) => match[1],
    ));
    expect(ids.length).toBeGreaterThan(50);
    expect(ids.filter((id) => catalog.get(id).startsWith('[Unknown') === true)).toEqual([]);
  });

  it.each([
    ['IDX', 'index.ts'],
    ['RCT', 'lib/controllers/radio-controller.ts'],
    ['RDK', 'lib/services/radiko-service.ts'],
    ['PRG', 'lib/services/program-service.ts'],
    ['SES', 'lib/services/stream-session-service.ts'],
  ])('ログのID(%s_)は、命名規則どおり%sだけで使い、レベルが出力メソッドと一致する', (prefix, expectedFile) => {
    const levels: Record<string, string> = { info: 'I', warn: 'W', error: 'E' };
    for (const file of fs.readdirSync(path.join(root, 'src'), { recursive: true }) as string[]) {
      if (file.endsWith('.ts') === false) {
        continue;
      }
      const source = fs.readFileSync(path.join(root, 'src', file), 'utf8');
      const used = Array.from(source.matchAll(/logger\.(info|warn|error)\('([A-Z]{3})_([IWE])\d{3}'/g));
      expect(used.filter(([, method, , level]) => levels[method] !== level).map(([call]) => call)).toEqual([]);
      if (file.split(path.sep).join('/') !== expectedFile) {
        expect(used.filter(([, , usedPrefix]) => usedPrefix === prefix).map(([call]) => `${file}: ${call}`)).toEqual([]);
      }
    }
  });
});

describe('messageCatalog', () => {
  it('プレースホルダの無いメッセージをそのまま返す', () => {
    expect(messageCatalog.get('APP_TITLE')).toBe('JP Radio');
  });

  it('push_messages.ja.iniの{0}形式プレースホルダを置換する', () => {
    expect(messageCatalog.get('ERROR_PORT_IN_USE', 3000)).toBe(
      'ポート 3000 はすでに使用中です。JP Radio を開始できません。',
    );
  });

  it('複数箇所のプレースホルダも1つの引数で置換できる', () => {
    expect(messageCatalog.get('PROGRAM_DATA_DONE', 1234)).toBe('番組データ：取得完了！ 1234ms');
  });

  it('browse_texts.ja.iniのキーも読み込める', () => {
    expect(messageCatalog.get('BROWSE_LABEL_LIVE')).toBe('ライブ');
  });

  it('未知のメッセージIDは[Unknown message ID: ...]を返す', () => {
    expect(messageCatalog.get('NO_SUCH_KEY')).toBe('[Unknown message ID: NO_SUCH_KEY]');
  });

  it('プレースホルダに対応する引数が無ければ{n}のまま残す', () => {
    expect(messageCatalog.get('ERROR_PORT_IN_USE')).toBe('ポート {0} はすでに使用中です。JP Radio を開始できません。');
  });
});
