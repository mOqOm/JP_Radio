import fs from 'fs';
import path from 'path';
import libQ from 'kew';
import ControllerJpRadio from '../src/index';
import { setRadioDelay } from '@/utils/radio-time';
import { messageCatalog } from '@/utils/message-catalog';
import { LoggerEx } from '@/utils/logger';
import RadioController from '@/controllers/radio-controller';

const LIVE_URI = 'http://localhost:9000/radiko/play/FMT';

/**
 * mpdPlugin/coreCommandをモックしたコントローラを生成する。
 */
function createController() {
  const sendMpdCommand = jest.fn().mockResolvedValue(undefined);
  const pushToastMessage = jest.fn();
  const setConsumeUpdateService = jest.fn();
  const controller = new ControllerJpRadio({
    coreCommand: { pushToastMessage, stateMachine: { setConsumeUpdateService } },
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    configManager: {},
  });
  // 本来はonStartでpluginManagerから取得するprivateフィールドのため、直接差し込む
  (controller as any).mpdPlugin = { sendMpdCommand };
  return { controller, sendMpdCommand, pushToastMessage, setConsumeUpdateService };
}

describe('ControllerJpRadio.clearAddPlayTrack', () => {
  beforeEach(() => {
    setRadioDelay(0);
    // 2026-07-25 12:30:00 JST
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 6, 25, 3, 30, 0));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    setRadioDelay(20);
  });

  it.each([
    ['放送中(live)の番組', `${LIVE_URI}?ft=20260725120000&to=20260725130000`],
    ['放送開始時刻ちょうどの番組', `${LIVE_URI}?ft=20260725123000&to=20260725130000`],
    ['放送終了済み(past)の番組', `${LIVE_URI}?ft=20260725110000&to=20260725120000`],
    ['クエリなしのライブ', LIVE_URI],
  ])('%sはURIを変えずにmpdへ渡し、トースト通知しない', async (_name, uri) => {
    const { controller, sendMpdCommand, pushToastMessage, setConsumeUpdateService } = createController();

    await controller.clearAddPlayTrack({ uri });

    expect(sendMpdCommand.mock.calls.map(([command]) => command)).toEqual(['stop', 'clear', `add "${uri}"`, 'play']);
    expect(setConsumeUpdateService).toHaveBeenCalledWith('mpd');
    expect(pushToastMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['配信前(future)の番組', 'ft=20260725130000&to=20260725140000', 'info', 'WARNING_SWITCH_LIVE_FUTURE'],
    ['toが無い不正パラメータ', 'ft=20260725120000', 'error', 'ERROR_INVALID_TIMEFREE_PARAMS'],
    ['ftが無い不正パラメータ', 'to=20260725130000', 'error', 'ERROR_INVALID_TIMEFREE_PARAMS'],
    ['桁数が不正なパラメータ', 'ft=202607251200&to=202607251300', 'error', 'ERROR_INVALID_TIMEFREE_PARAMS'],
  ])('%sはライブのURIにフォールバックし、トースト通知する', async (_name, query, level, messageId) => {
    const { controller, sendMpdCommand, pushToastMessage } = createController();

    await controller.clearAddPlayTrack({ uri: `${LIVE_URI}?${query}` });

    expect(sendMpdCommand.mock.calls.map(([command]) => command)).toEqual(['stop', 'clear', `add "${LIVE_URI}"`, 'play']);
    expect(pushToastMessage).toHaveBeenCalledTimes(1);
    expect(pushToastMessage).toHaveBeenCalledWith(level, messageCatalog.get('APP_TITLE'), messageCatalog.get(messageId));
  });
});

describe('ControllerJpRadio (Browse画面の項目のURI)', () => {
  const query = 'ft=20260725120000&to=20260725130000';

  function createWithRadio() {
    const commonAddToPlaylist = jest.fn();
    const commonRemoveFromPlaylist = jest.fn();
    const controller = new ControllerJpRadio({
      coreCommand: { playListManager: { commonAddToPlaylist, commonRemoveFromPlaylist } },
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
    const radio = new RadioController(9000, new LoggerEx({ info: jest.fn() } as unknown as Console), null, {}, 'jp_radio');
    const getTrackMeta = jest.spyOn(radio, 'getTrackMeta').mockResolvedValue({ title: '番組', artist: '局', album: '', albumart: '' });
    (controller as any).appRadio = radio;
    return { controller, getTrackMeta, commonAddToPlaylist, commonRemoveFromPlaylist };
  }

  it.each([
    [`radiko/proginfo/FMT?${query}`, `${LIVE_URI}?${query}`],
    ['radiko/proginfo/FMT', LIVE_URI],
    ['radiko/timetable/FMT?ft=20260725&to=20260725', LIVE_URI],
    ['radiko/timetable_today/FMT', LIVE_URI],
    [`${LIVE_URI}?${query}`, `${LIVE_URI}?${query}`],
  ])('%sは、お気に入りの登録・解除でもキューへの追加でも再生用URIになる', async (uri, expected) => {
    const { controller, commonAddToPlaylist, commonRemoveFromPlaylist } = createWithRadio();
    controller.addToFavourites({ uri, title: '番組' });
    controller.removeFromFavourites({ uri });
    expect(commonAddToPlaylist.mock.calls[0][3]).toBe(expected);
    expect(commonRemoveFromPlaylist.mock.calls[0][3]).toBe(expected);
    expect(await controller.explodeUri(uri)).toMatchObject({ uri: expected, title: '番組', service: 'jp_radio' });
  });

  it('局を特定できないURIは、例外にせず何も追加しない', async () => {
    const { controller, getTrackMeta } = createWithRadio();
    for (const uri of ['radiko', 'radiko/live', 'radiko/timefree/favourites', 'invalid']) {
      expect(await controller.explodeUri(uri)).toBeUndefined();
    }
    expect(getTrackMeta).not.toHaveBeenCalled();
  });
});

describe('ControllerJpRadio.saveNetworkSetting', () => {
  async function save(servicePort: string, networkDelay: string) {
    const pushToastMessage = jest.fn();
    const controller = new ControllerJpRadio({
      coreCommand: { pushToastMessage, broadcastMessage: jest.fn(), getI18nString: (key: string) => key },
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
    const set = jest.fn();
    (controller as any).config = { get: (key: string) => (key === 'servicePort' ? 9000 : 20), set };
    await controller.saveNetworkSetting({ servicePort, networkDelay });
    return { set, pushToastMessage };
  }

  afterEach(() => setRadioDelay(20));

  it.each([['', '20'], ['9000', ''], ['80', '20'], ['65536', '20'], ['abc', '20'], ['9000.5', '20'], ['9001', '301'], ['9001', '-1']])(
    'ポート「%s」・遅延「%s」は何も保存せず、エラーを通知する', async (port, delay) => {
      const { set, pushToastMessage } = await save(port, delay);
      expect(set).not.toHaveBeenCalled();
      expect(pushToastMessage).toHaveBeenCalledWith('error', expect.any(String), expect.stringContaining('1024'));
    });

  it('範囲内の値は、変更されたものだけを保存する', async () => {
    expect((await save('9001', '20')).set.mock.calls).toEqual([['servicePort', 9001]]);
    expect((await save('9000', '0')).set.mock.calls).toEqual([['networkDelay', 0]]);
  });
});

describe('MPDへ渡すURI', () => {
  it('引用符とバックスラッシュをエスケープする', async () => {
    const sendMpdCommand = jest.fn(async () => undefined);
    const controller: any = new ControllerJpRadio({
      coreCommand: { stateMachine: { setConsumeUpdateService: jest.fn() } }, logger: { info: jest.fn() },
    });
    controller.mpdPlugin = { sendMpdCommand };
    await controller.clearAddPlayTrack({ uri: 'a\\"b' });
    expect(sendMpdCommand).toHaveBeenCalledWith('add "a\\\\\\"b"', []);
  });
});

describe('Volumioへの戻り値', () => {
  const create = (): any => new ControllerJpRadio({
    coreCommand: { pushToastMessage: jest.fn() }, logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  });

  it.each(['saveNetworkSetting', 'saveRadikoAccount', 'saveBrowseModeSetting', 'saveTempoSetting', 'saveAlbumartSetting',
    'saveTimetableDisplaySetting', 'saveRadikoAreasSetting'])('%sはkewのPromiseを返す', async (method) => {
    const result = create()[method]({});
    expect(typeof result.fail).toBe('function');
    await result;
  });

  it('clearAddPlayTrackはkewのPromiseを返し、失敗も伝える', async () => {
    const controller = create();
    controller.mpdPlugin = { sendMpdCommand: async () => { throw new Error('mpd'); } };
    const result = controller.clearAddPlayTrack({ uri: 'x' });
    expect(typeof result.fail).toBe('function');
    await expect(Promise.resolve(result)).rejects.toThrow('mpd');
  });

  it('検索に失敗しても、空の結果を返す', async () => {
    const controller = create();
    controller.appRadio = { search: async () => { throw new Error('offline'); } };
    expect(await controller.search({ value: 'a' })).toEqual([]);
  });
});

describe('設定の再起動無しの反映', () => {
  function create(appRadio: unknown) {
    const commandRouter = {
      pushToastMessage: jest.fn(), volumioPushQueue: jest.fn(), getI18nString: (key: string) => key,
      playListManager: { getRadioFavouritesContent: async () => [], saveJSONFile: jest.fn(), favouritesPlaylistFolder: '/' },
      stateMachine: { playQueue: { saveQueue: jest.fn(), arrayQueue: [
        { service: 'jp_radio', uri: 'http://localhost:9000/radiko/play/TBS' },
        { service: 'webradio', uri: 'http://localhost:9000/radiko/play/TBS' },
      ] } },
    };
    const controller = new ControllerJpRadio({ coreCommand: commandRouter, logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } });
    const set = jest.fn();
    const values: Record<string, unknown> = { servicePort: 9000, networkDelay: 20, radikoUser: 'a', radikoPass: 'b' };
    (controller as any).config = { get: (key: string) => values[key], set };
    (controller as any).appRadio = appRadio;
    return { controller, commandRouter, set };
  }

  afterEach(() => setRadioDelay(20));

  it('ポートと遅延を同時に変更すると両方反映し、キューのURIも書き換える', async () => {
    const appRadio = {
      isListening: true, changePort: jest.fn(async () => undefined), updateNetworkDelay: jest.fn(),
      toPlayUri: (uri: string) => uri.replace('9000', '9001'),
    };
    const { controller, commandRouter, set } = create(appRadio);
    await controller.saveNetworkSetting({ servicePort: '9001', networkDelay: '5' });
    expect(appRadio.changePort).toHaveBeenCalledWith(9001);
    expect(appRadio.updateNetworkDelay).toHaveBeenCalledTimes(1);
    expect(set.mock.calls).toEqual([['servicePort', 9001], ['networkDelay', 5]]);
    expect(commandRouter.stateMachine.playQueue.arrayQueue.map((item) => item.uri)).toEqual([
      'http://localhost:9001/radiko/play/TBS', 'http://localhost:9000/radiko/play/TBS',
    ]);
  });

  it('新しいポートが使えなければ、何も保存せずに通知する', async () => {
    const { controller, commandRouter, set } = create({ isListening: true, changePort: jest.fn().mockRejectedValue(new Error('EADDRINUSE')) });
    await controller.saveNetworkSetting({ servicePort: '9001', networkDelay: '5' });
    expect(set).not.toHaveBeenCalled();
    expect(commandRouter.pushToastMessage).toHaveBeenCalledWith('error', expect.any(String), expect.stringContaining('9001'));
  });

  it('ポートの競合で起動できていなければ、起動し直す', async () => {
    const changePort = jest.fn();
    const { controller, set } = create({ isListening: false, changePort });
    const restart = jest.spyOn(controller, 'restartPlugin').mockResolvedValue(undefined);
    await controller.saveNetworkSetting({ servicePort: '9001', networkDelay: '20' });
    expect(set).toHaveBeenCalledWith('servicePort', 9001);
    expect(restart).toHaveBeenCalledTimes(1);
    expect(changePort).not.toHaveBeenCalled();
  });

  it('アカウントは変更された時だけ切り替え、空欄なら未ログインにする', async () => {
    const updateLoginAccount = jest.fn(async () => undefined);
    const { controller, set } = create({ isListening: true, updateLoginAccount });
    jest.spyOn(controller as any, 'refreshSettingsPage').mockReturnValue(undefined);
    (controller as any).secretStore = { decrypt: (value: string) => value, encrypt: (value: string) => `enc:v1:${value}` };
    set.mockClear();
    await controller.saveRadikoAccount({ radikoUser: 'a', radikoPass: 'b' });
    // 画面にはパスワードを渡していないため、空欄は変更なし
    await controller.saveRadikoAccount({ radikoUser: 'a', radikoPass: '' });
    // 別のアカウントにするには、パスワードが必要
    await controller.saveRadikoAccount({ radikoUser: 'c', radikoPass: '' });
    expect(updateLoginAccount).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalledWith('radikoUser', expect.anything());
    await controller.saveRadikoAccount({ radikoUser: 'c', radikoPass: 'd' });
    expect(set.mock.calls.slice(-2)).toEqual([['radikoUser', 'c'], ['radikoPass', 'enc:v1:d']]);
    expect(updateLoginAccount).toHaveBeenLastCalledWith({ mail: 'c', pass: 'd' });
    await controller.saveRadikoAccount({ radikoUser: '', radikoPass: '' });
    expect(updateLoginAccount).toHaveBeenCalledWith(null);
  });
});

describe('ControllerJpRadio.migrateFavourites', () => {
  async function migrate(favourites: unknown) {
    const saveJSONFile = jest.fn();
    const controller = new ControllerJpRadio({
      coreCommand: { playListManager: { getRadioFavouritesContent: async () => favourites, saveJSONFile, favouritesPlaylistFolder: '/data/favourites/' } },
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
    (controller as any).appRadio = new RadioController(9100, new LoggerEx({ info: jest.fn() } as unknown as Console), null, {}, 'jp_radio');
    await (controller as any).migrateFavourites();
    return saveJSONFile;
  }
  const other = { service: 'webradio', uri: 'http://example.com:9000/radiko/play/FMT', title: '他のラジオ' };
  const current = { service: 'webradio', uri: 'http://localhost:9100/radiko/play/TBS', title: '局' };

  it('古いポートとBrowse画面用のURIだけを書き換え、他の項目・並び順・タイトルは保つ', async () => {
    const saveJSONFile = await migrate([
      other,
      { service: 'webradio', uri: 'http://localhost:9000/radiko/play/FMT?ft=1&to=2', title: '番組', albumart: 'a.png' },
      current,
      { service: 'webradio', uri: 'radiko/proginfo/QRR?ft=3&to=4', title: '番組2' },
    ]);
    expect(saveJSONFile.mock.calls).toEqual([['/data/favourites/', 'radio-favourites', [
      other,
      { service: 'webradio', uri: 'http://localhost:9100/radiko/play/FMT?ft=1&to=2', title: '番組', albumart: 'a.png' },
      current,
      { service: 'webradio', uri: 'http://localhost:9100/radiko/play/QRR?ft=3&to=4', title: '番組2' },
    ]]]);
  });

  it.each([[[other, current]], [[]], [undefined]])('書き換えるものが無ければ保存しない', async (favourites) => {
    expect(await migrate(favourites)).not.toHaveBeenCalled();
  });
});

describe('ControllerJpRadio.getUIConfig', () => {
  const settings: Record<string, unknown> = {
    servicePort: 9100, networkDelay: 25, radikoUser: '', radikoPass: '', browseMode1: 'type2', browseMode2: 'type1',
    tempo: '1.5', albumartType: 'type2', programPeriodFrom: 3, programPeriodTo: 2, timeFormat: 'yyyy/MM/dd HH:mm-HH:mm',
  };

  async function load(reorder: boolean) {
    const uiconf = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'UIConfig.json'), 'utf8'));
    if (reorder === true) {
      uiconf.sections.reverse();
      uiconf.sections.forEach((section: any) => section.content?.reverse());
    }
    const controller = new ControllerJpRadio({
      coreCommand: { sharedVars: { get: () => 'ja' }, i18nJson: () => libQ.resolve(uiconf) },
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
    (controller as any).config = { get: (key: string) => settings[key] };
    const result = await controller.getUIConfig();
    const values: Record<string, unknown> = {};
    for (const section of result.sections) {
      for (const content of section.content ?? []) {
        values[content.id] = content.value?.value ?? content.value;
      }
    }
    return values;
  }

  it('保存済みのパスワードは画面に渡さない', async () => {
    settings.radikoPass = 'enc:v1:secret';
    expect((await load(false)).radikoPass).toBe('');
    settings.radikoPass = '';
  });

  it.each([['UIConfig.jsonの並び順のまま', false], ['並び順を逆にしても', true]])('%s、保存済みの値が各項目に入る', async (_name, reorder) => {
    expect(await load(reorder)).toMatchObject(settings);
  });
});
