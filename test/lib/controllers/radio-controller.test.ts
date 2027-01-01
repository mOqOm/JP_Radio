import cron from 'node-cron';
import RadioController from '@/controllers/radio-controller';
import ProgramService from '@/services/program-service';
import { AUTH1_URL, AUTH2_URL, CHECK_URL, LOGIN_URL } from '@/consts/radiko-api';
import { httpClient, HttpError } from '@/utils/http-client';
import { LoggerEx } from '@/utils/logger';
import { setRadioDelay } from '@/utils/radio-time';
import type { LoginAccount } from '@/models/auth-model';

jest.mock('node-cron', () => ({
  schedule: jest.fn(() => ({ start: jest.fn(), stop: jest.fn() })),
}));
jest.mock('@/utils/http-client', () => ({
  ...jest.requireActual('@/utils/http-client'),
  httpClient: { get: jest.fn(), post: jest.fn() },
}));

const mockGet = httpClient.get as jest.Mock;
const mockPost = httpClient.post as jest.Mock;
const mockSchedule = cron.schedule as unknown as jest.Mock;

const FULL_XML = `<region><stations region_name="関東" region_id="1" ascii_name="KANTO">
  <station><id>TBS</id><name>TBSラジオ</name><area_id>JP13</area_id></station>
  <station><id>QRR</id><name>文化放送</name><area_id>JP13</area_id></station>
</stations><stations region_name="近畿" region_id="5" ascii_name="KINKI">
  <station><id>MBS</id><name>MBSラジオ</name><area_id>JP27</area_id></station>
  <station><id>ABC</id><name>ABCラジオ</name><area_id>JP27</area_id></station>
</stations></region>`;
const AREA_XML = '<stations area_name="TOKYO JAPAN"><station><id>TBS</id></station><station><id>QRR</id></station></stations>';
const PROGRAM_XML = '<radiko></radiko>';
const MINUTE = 60 * 1000;

/** 正常時のRadikoの応答。 */
async function respond(url: string): Promise<any> {
  if (url === AUTH1_URL) {
    return { body: '', headers: { 'x-radiko-authtoken': 'token', 'x-radiko-keyoffset': '0', 'x-radiko-keylength': '8' } };
  }
  if (url === AUTH2_URL) {
    return { body: 'JP13,東京都,tokyo Japan', headers: {} };
  }
  if (url.includes('region/full.xml') === true) {
    return { body: FULL_XML, headers: {} };
  }
  if (url.includes('/station/list/') === true) {
    return { body: AREA_XML, headers: {} };
  }
  return { body: PROGRAM_XML, headers: {} };
}

const createdLoggers: jest.Mock[] = [];

function createRadio(loginAccount: LoginAccount | null = null): { radio: RadioController; commandRouter: any; state: any } {
  const state: any = { position: 0, duration: 0, seek: 0 };
  const commandRouter = {
    pushToastMessage: jest.fn(),
    servicePushState: jest.fn(),
    volumioPushQueue: jest.fn(),
    stateMachine: {
      getState: (): any => state,
      playQueue: { arrayQueue: [{}] },
    },
  };
  const error = jest.fn();
  createdLoggers.push(error);
  const logger = new LoggerEx({ info: jest.fn(), warn: jest.fn(), error } as unknown as Console);
  const radio = new RadioController(9000, logger, loginAccount, commandRouter, 'jp_radio');
  // 実際にポートを開かず、即座に待ち受け開始したことにする
  const server = { on: jest.fn(() => server), close: jest.fn() } as any;
  (radio as any).app.listen = jest.fn((_port: number, _host: string, callback: () => void) => {
    callback();
    return server;
  });
  return { radio, commandRouter, state };
}

/** 進行中の非同期処理(nedbのsetImmediateを含む)を、時刻を進めずに消化する。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function advance(msec: number): Promise<void> {
  jest.advanceTimersByTime(msec);
  await flush();
}

function countGet(url: string): number {
  return mockGet.mock.calls.filter(([calledUrl]) => calledUrl === url).length;
}

function countToast(commandRouter: any, type: string): number {
  return commandRouter.pushToastMessage.mock.calls.filter(([calledType]: [string]) => calledType === type).length;
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  // JST 2026-07-25 12:00:00
  jest.setSystemTime(new Date('2026-07-25T12:00:00+09:00'));
  setRadioDelay(20);
  mockGet.mockReset().mockImplementation(respond);
  mockPost.mockReset();
  mockSchedule.mockClear();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('RadioController.start (起動時の初期化の再試行)', () => {
  it('LAN側から接続できないよう、127.0.0.1だけで待ち受ける', async () => {
    const { radio } = createRadio();
    await radio.start();
    expect((radio as any).app.listen).toHaveBeenCalledWith(9000, '127.0.0.1', expect.any(Function));
    await radio.stop();
  });

  const offline = async (): Promise<never> => {
    throw new Error('fetch failed');
  };

  it('通信失敗時は5秒・10秒と間隔を延ばして再試行し、復旧後に局一覧を取得して再試行を終える', async () => {
    mockGet.mockImplementation(offline);
    const { radio, commandRouter } = createRadio();
    // start()は初期化の失敗・完了を待たずに解決する
    await radio.start();
    await flush();
    expect(countGet(AUTH1_URL)).toBe(1);
    expect(radio.getAreaStations('JP13')).toEqual([]);

    await advance(4999);
    expect(countGet(AUTH1_URL)).toBe(1);
    await advance(1);
    expect(countGet(AUTH1_URL)).toBe(2);

    mockGet.mockImplementation(respond);
    await advance(9999);
    expect(countGet(AUTH1_URL)).toBe(2);
    await advance(1);
    expect(countGet(AUTH1_URL)).toBe(3);

    expect(radio.getAreaStations('JP13')).toEqual(['TBSラジオ', '文化放送']);
    expect(countToast(commandRouter, 'error')).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
    await radio.stop();
  });

  it('再試行の間隔は5分で頭打ちになり、その後も続く', async () => {
    mockGet.mockImplementation(offline);
    const { radio, commandRouter } = createRadio();
    await radio.start();
    await flush();
    for (const sec of [5, 10, 20, 40, 80, 160, 300, 300, 300]) {
      const before = countGet(AUTH1_URL);
      await advance(sec * 1000 - 1);
      expect(countGet(AUTH1_URL)).toBe(before);
      await advance(1);
      expect(countGet(AUTH1_URL)).toBe(before + 1);
    }
    expect(countToast(commandRouter, 'error')).toBe(1);
    await radio.stop();
  });

  it('stop()で再試行の予約が解除される', async () => {
    mockGet.mockImplementation(offline);
    const { radio } = createRadio();
    await radio.start();
    await flush();
    expect(jest.getTimerCount()).toBe(1);

    await radio.stop();
    expect(jest.getTimerCount()).toBe(0);
    await advance(600 * 1000);
    expect(countGet(AUTH1_URL)).toBe(1);
  });

  it.each([
    ['失敗', true],
    ['完了', false],
  ])('stop()後に進行中の初期化が%sしても、再試行も番組表の取得もしない', async (_label, fails) => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockGet.mockImplementation(async (url: string) => {
      await gate;
      if (fails === true) {
        throw new Error('fetch failed');
      }
      return respond(url);
    });
    const { radio, commandRouter } = createRadio();
    await radio.start();
    await flush();
    await radio.stop();
    commandRouter.pushToastMessage.mockClear();

    release();
    await flush();
    expect(jest.getTimerCount()).toBe(0);
    expect(commandRouter.pushToastMessage).not.toHaveBeenCalled();
  });

  it('番組表の取得中にstop()されても、例外や完了トーストを出さない', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockGet.mockImplementation(async (url: string) => {
      const res = await respond(url);
      if (res.body === PROGRAM_XML) {
        await gate;
      }
      return res;
    });
    const { radio, commandRouter } = createRadio();
    await radio.start();
    await flush();
    await radio.stop();
    commandRouter.pushToastMessage.mockClear();
    const logError = createdLoggers[createdLoggers.length - 1];

    release();
    await flush();
    expect(logError).not.toHaveBeenCalled();
    expect(commandRouter.pushToastMessage).not.toHaveBeenCalled();
  });

  it('アカウント誤りでは未ログインとして続行し、その後の再試行でもログインを繰り返さない', async () => {
    let fullFails = true;
    mockGet.mockImplementation(async (url: string) => {
      if (url === CHECK_URL) {
        throw new HttpError('Response code 400', 400);
      }
      if (fullFails === true && url.includes('region/full.xml') === true) {
        throw new Error('fetch failed');
      }
      return respond(url);
    });
    mockPost.mockResolvedValue({ body: '', headers: {} });
    const { radio } = createRadio({ mail: 'a@example.com', pass: 'wrong' } as LoginAccount);
    await radio.start();
    await flush();
    await advance(5000);
    fullFails = false;
    await advance(10000);

    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][0]).toBe(LOGIN_URL);
    expect(radio.getAreaStations('JP13')).toEqual(['TBSラジオ', '文化放送']);
    await radio.stop();
  });
});

describe('RadioController.getLiveSeekMsec (ライブ再生の現在位置)', () => {
  async function createLiveRadio(programs: Array<[string, string, string]>): Promise<ReturnType<typeof createRadio>> {
    const created = createRadio();
    const programService = new ProgramService(new LoggerEx({ info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Console));
    for (const [station, ft, tt] of programs) {
      await programService.putProgram({ station, id: station + ft, ft, tt, title: 't', pfm: '', img: '', info: '' });
    }
    (created.radio as any).programService = programService;
    (created.radio as any).currentStationId = 'TBS';
    return created;
  }

  it('番組情報の反映が無くても、呼ばれた時点の位置を返す', async () => {
    jest.setSystemTime(new Date('2026-07-25T12:10:20+09:00'));
    const { radio, state } = await createLiveRadio([['TBS', '20260725120000', '20260725130000']]);
    expect(radio.getLiveSeekMsec()).toBe(0);
    await radio.forcePushSongState();
    expect(radio.getLiveSeekMsec()).toBe(10 * MINUTE);

    // 60秒ごとのcronは動くが、更新条件を満たさないため番組情報は反映されない
    state.seek = 0;
    const tick = mockSchedule.mock.calls[1][1];
    for (let i = 0; i < 8; i++) {
      await jest.advanceTimersByTimeAsync(MINUTE);
      await tick();
    }
    expect(radio.getLiveSeekMsec()).toBe(18 * MINUTE);
  });

  it('深夜番組(24時以降の表記)でも正しい位置を返す', async () => {
    jest.setSystemTime(new Date('2026-07-25T23:50:20+09:00'));
    const { radio } = await createLiveRadio([['TBS', '20260725233000', '20260725253000']]);
    await radio.forcePushSongState();
    jest.setSystemTime(new Date('2026-07-26T00:40:20+09:00'));
    expect(radio.getLiveSeekMsec()).toBe(70 * MINUTE);
  });

  it('番組の終了後は、次の番組が反映されるまで0を返す', async () => {
    jest.setSystemTime(new Date('2026-07-25T12:55:20+09:00'));
    const { radio } = await createLiveRadio([
      ['TBS', '20260725120000', '20260725130000'],
      ['TBS', '20260725130000', '20260725140000'],
    ]);
    await radio.forcePushSongState();
    jest.setSystemTime(new Date('2026-07-25T13:00:19+09:00'));
    expect(radio.getLiveSeekMsec()).toBe(60 * MINUTE - 1000);
    jest.setSystemTime(new Date('2026-07-25T13:03:20+09:00'));
    expect(radio.getLiveSeekMsec()).toBe(0);

    await radio.forcePushSongState();
    expect(radio.getLiveSeekMsec()).toBe(3 * MINUTE);
  });

  it('時計が番組開始より前に戻っても負値を返さない', async () => {
    jest.setSystemTime(new Date('2026-07-25T12:10:20+09:00'));
    const { radio } = await createLiveRadio([['TBS', '20260725120000', '20260725130000']]);
    await radio.forcePushSongState();
    jest.setSystemTime(new Date('2026-07-25T11:00:00+09:00'));
    expect(radio.getLiveSeekMsec()).toBe(0);
  });

  it('局の切り替え直後は前の局の位置を返さない(反映処理の途中で切り替わった場合も含む)', async () => {
    jest.setSystemTime(new Date('2026-07-25T12:10:20+09:00'));
    const { radio } = await createLiveRadio([
      ['TBS', '20260725120000', '20260725130000'],
      ['QRR', '20260725120500', '20260725130000'],
    ]);
    await radio.forcePushSongState();
    (radio as any).currentStationId = 'QRR';
    expect(radio.getLiveSeekMsec()).toBe(0);

    (radio as any).currentStationId = 'TBS';
    const pushing = radio.forcePushSongState();
    (radio as any).currentStationId = 'QRR';
    await pushing;
    expect(radio.getLiveSeekMsec()).toBe(0);

    await radio.forcePushSongState();
    expect(radio.getLiveSeekMsec()).toBe(5 * MINUTE);
  });
});

describe('RadioController (番組表・ログインの再試行と定期更新)', () => {
  const programUrl = (areaId: string): RegExp => new RegExp(`/program/date/\\d{8}/${areaId}\\.xml$`);
  const countProgram = (areaId: string): number => mockGet.mock.calls.filter(([url]) => programUrl(areaId).test(url)).length;

  it('番組表の取得に失敗したエリアだけを、間隔を延ばしながら成功するまで再試行する', async () => {
    let failing = true;
    mockGet.mockImplementation(async (url: string) => {
      if (programUrl('JP27').test(url) === true && failing === true) {
        throw new Error('fetch failed');
      }
      return respond(url);
    });
    const { radio } = createRadio();
    radio.updateRadikoAreaIds(['JP13', 'JP27']);
    await radio.start();
    await flush();
    expect([countProgram('JP13'), countProgram('JP27')]).toEqual([1, 1]);

    await advance(MINUTE);
    expect([countProgram('JP13'), countProgram('JP27')]).toEqual([1, 2]);
    await advance(MINUTE);
    expect(countProgram('JP27')).toBe(2);
    failing = false;
    await advance(MINUTE);
    expect(countProgram('JP27')).toBe(3);
    await advance(60 * MINUTE);
    expect([countProgram('JP13'), countProgram('JP27')]).toEqual([1, 3]);
    await radio.stop();
  });

  it('停止後は番組表を再試行しない', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url.includes('/program/date/') === true) {
        throw new Error('fetch failed');
      }
      return respond(url);
    });
    const { radio } = createRadio();
    await radio.start();
    await flush();
    await radio.stop();
    mockGet.mockClear();
    await advance(60 * MINUTE);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('ログインだけ通信に失敗した場合は、後からログインし直して局一覧と番組表を取り直す', async () => {
    let online = false;
    mockGet.mockImplementation(async (url: string) => {
      if (url !== CHECK_URL) {
        return respond(url);
      }
      if (online === false) {
        throw new Error('fetch failed');
      }
      return { body: { member_type: { type: 'AreaFree' } }, headers: {} };
    });
    mockPost.mockRejectedValue(new Error('fetch failed'));
    const { radio } = createRadio({ mail: 'a@example.com', pass: 'pass' });
    await radio.start();
    await flush();
    expect(radio.getAreaStations('JP27')).toEqual([]);

    online = true;
    await advance(5000);
    expect(radio.getAreaStations('JP27')).toEqual(['MBSラジオ', 'ABCラジオ']);
    expect(await radio.getMyAreaId()).toBe('JP13/AreaFree');
    expect(countProgram('JP27')).toBe(1);
    mockGet.mockClear();
    await advance(10 * MINUTE);
    expect(mockGet).not.toHaveBeenCalled();
    await radio.stop();
  });

  it('アカウントを拒否された場合は、ログインし直さない', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === CHECK_URL) {
        throw new HttpError('Response code 400', 400);
      }
      return respond(url);
    });
    mockPost.mockResolvedValue({ body: '', headers: {} });
    const { radio } = createRadio({ mail: 'a@example.com', pass: 'wrong' });
    await radio.start();
    await flush();
    await advance(10 * MINUTE);
    expect(mockPost).toHaveBeenCalledTimes(1);
    await radio.stop();
  });

  it('定期更新は、本体のタイムゾーンによらず日本時間の5・11・17・23時だけ動く', async () => {
    const { radio } = createRadio();
    await radio.start();
    await flush();
    const tick = mockSchedule.mock.calls[0][1];
    const updatedTimes: string[] = [];
    for (let i = 0; i < 48; i++) {
      const now = new Date(Date.UTC(2026, 6, 26, 0, i * 30));
      jest.setSystemTime(now);
      const before = countProgram('JP13');
      tick();
      await flush();
      if (countProgram('JP13') > before) {
        updatedTimes.push(new Date(now.getTime() + 9 * 60 * MINUTE).toISOString().slice(11, 16));
      }
    }
    expect(updatedTimes.sort()).toEqual(['05:00', '11:00', '17:00', '23:00']);
    await radio.stop();
  });
});
