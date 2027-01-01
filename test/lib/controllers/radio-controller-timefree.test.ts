import http from 'http';
import type { AddressInfo } from 'net';
import RadioController from '@/controllers/radio-controller';
import ProgramService from '@/services/program-service';
import StreamSession from '@/services/stream-session-service';
import { httpClient } from '@/utils/http-client';
import { messageCatalog } from '@/utils/message-catalog';
import { LoggerEx } from '@/utils/logger';
import { setRadioDelay } from '@/utils/radio-time';

jest.mock('node-cron', () => ({
  schedule: jest.fn(() => ({ start: jest.fn(), stop: jest.fn() })),
}));
jest.mock('@/utils/http-client', () => ({ httpClient: { get: jest.fn(), post: jest.fn() } }));
// ffmpegは起動せず、コンストラクタに渡された値とコールバックだけを使う
jest.mock('@/services/stream-session-service', () => jest.fn(() => ({ start: (res: any): void => res.end() })));

const mockGet = httpClient.get as jest.Mock;
const mockSession = StreamSession as unknown as jest.Mock;

const QUERY = 'ft=20260725130000&to=20260725140000';
const DAILY_XML = `<radiko><stations><station><progs>
  <prog id="1" ft="20260725130000" to="20260725140000"><title>昼の番組</title><pfm>出演者</pfm><info>説明</info></prog>
  <prog id="2" ft="20260725140000" to="20260725150000"><title>次の番組</title></prog>
</progs></station></stations></radiko>`;

interface StartedSession {
  tempo: number;
  resumeSeek: string | undefined;
  onStarted: () => void;
  onStopped: (completed: boolean) => void;
}

describe('RadioController (タイムフリー再生・番組表)', () => {
  let radio: any;
  let state: any;
  let stateMachine: any;
  let server: http.Server;
  const error = jest.fn();

  beforeEach(async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    jest.setSystemTime(new Date('2026-07-26T12:00:20+09:00'));
    setRadioDelay(20);
    mockSession.mockClear();
    error.mockReset();
    mockGet.mockReset().mockResolvedValue({ body: DAILY_XML, headers: {}, statusCode: 200 });
    state = { status: 'play', position: 0, duration: 3600, seek: 0 };
    stateMachine = {
      getState: (): any => state,
      playQueue: { arrayQueue: [{ uri: `http://localhost:9000/radiko/play/TBS?${QUERY}`, name: 'キューのタイトル' }] },
    };
    const logger = new LoggerEx({ info: jest.fn(), warn: jest.fn(), error } as unknown as Console);
    radio = new RadioController(9000, logger, null, {
      stateMachine, servicePushState: jest.fn(), pushToastMessage: jest.fn(), volumioPushQueue: jest.fn(),
    }, 'jp_radio');
    radio.radikoService = { stations: new Map([['TBS', { name: 'TBSラジオ' }]]), getStationName: async () => 'TBSラジオ' };
    radio.programService = new ProgramService(logger);
    server = radio.app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
  });

  afterEach(async () => {
    jest.clearAllTimers();
    jest.useRealTimers();
    await new Promise((resolve) => server.close(resolve));
  });

  async function play(query = QUERY): Promise<StartedSession> {
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: `/radiko/play/TBS?${query}`, agent: false }, (res) => {
        res.resume();
        res.on('end', resolve);
      }).on('error', reject);
    });
    const args = mockSession.mock.calls[mockSession.mock.calls.length - 1];
    return { onStarted: args[3], onStopped: args[4], tempo: args[6], resumeSeek: args[7] };
  }

  /** 指定位置(Volumio側の再生位置、秒)まで再生が進んだことにする。 */
  async function playUntil(seekSec: number): Promise<void> {
    await jest.advanceTimersByTimeAsync(3000);
    state.seek = seekSec * 1000;
    await jest.advanceTimersByTimeAsync(5000);
  }

  it('途中で止めた番組は続きから、ほぼ最後まで聴いた番組は先頭から再生する', async () => {
    let session = await play();
    session.onStarted();
    await playUntil(600);
    session.onStopped(false);

    session = await play();
    expect(session.resumeSeek).toBe('20260725131000');
    session.onStarted();
    await playUntil(3590);
    session.onStopped(false);

    expect((await play()).resumeSeek).toBeUndefined();
  });

  it('別の番組を聴いた後でも続きから再生でき、「続きから聴く」に最後に聴いた順で並ぶ', async () => {
    const nextQuery = 'ft=20260725140000&to=20260725150000';
    for (const [query, seekSec] of [[QUERY, 600], [nextQuery, 1200]] as const) {
      const session = await play(query);
      session.onStarted();
      await playUntil(seekSec);
      session.onStopped(false);
    }
    const [list] = (await radio.resumePrograms()).navigation.lists;
    expect(list.items.map((item: any) => [item.title, item.artist])).toEqual([
      ['▷ 7/25 14:00-15:00 次の番組', 'TBSラジオ - 20分まで再生（全60分）'],
      ['▷ 7/25 13:00-14:00 昼の番組', 'TBSラジオ - 10分まで再生（全60分）'],
    ]);
    expect((await play()).resumeSeek).toBe('20260725131000');
  });

  it('受信完了後もMPDが再生し終えるまで位置を記録し、停止後の値では上書きしない', async () => {
    const session = await play();
    session.onStarted();
    await playUntil(3000);
    session.onStopped(true);
    await playUntil(3595);
    state = { status: 'stop', position: 0, duration: 0, seek: 0 };
    await jest.advanceTimersByTimeAsync(5000);

    expect(radio.timeFreeProgress.positionSec).toBe(3595);
    expect(radio.timeFreeProgressTimer).toBeNull();
    expect((await play()).resumeSeek).toBeUndefined();
  });

  it('1.0倍以外の速度では、番組内の位置に換算して再開する', async () => {
    radio.updateTempo(2);
    let session = await play();
    session.onStarted();
    await playUntil(600);
    // 60分番組を2倍速で再生すると30分で終わる
    expect(stateMachine.currentSongDuration).toBe(1800);
    expect(radio.toTimeFreePositionSec(600 * 1000)).toBe(1200);
    session.onStopped(false);

    session = await play();
    expect(session.resumeSeek).toBe('20260725132000');
    session.onStarted();
    await jest.advanceTimersByTimeAsync(3000);
    expect(stateMachine.currentSeek).toBe(600 * 1000);
    // 番組内の20分(再生位置10分)から始まり、さらに5分再生した
    await playUntil(600 + 300);
    session.onStopped(false);
    expect((await play()).resumeSeek).toBe('20260725133000');
  });

  it('DBに無い番組はサーバーから補い、取得できなければキューのタイトルを残す', async () => {
    expect(await radio.getTrackMeta('TBS', { ft: '20260725130000', to: '20260725140000' })).toMatchObject({ title: '昼の番組', album: '出演者' });
    expect((await radio.progInfo('TBS', { ft: '20260725140000', to: '20260725150000' })).title).toBe('次の番組');
    expect(mockGet).toHaveBeenCalledTimes(1);

    mockGet.mockRejectedValue(new Error('offline'));
    radio.programService = new ProgramService(new LoggerEx({ info: jest.fn(), warn: jest.fn(), error } as unknown as Console));
    (await play()).onStarted();
    await jest.advanceTimersByTimeAsync(3000);
    await new Promise((resolve) => setImmediate(resolve));
    await jest.advanceTimersByTimeAsync(0);
    expect(state.title).toBe('キューのタイトル');
  });

  it.each([['タイムフリー', QUERY], ['ライブ', '']])('%s: 再生開始直後にキューが空にされても例外にならない', async (_name, query) => {
    await radio.programService.putProgram({
      station: 'TBS', id: 'x', ft: '20260726110000', tt: '20260726130000', title: 't', pfm: '', img: '', info: '',
    });
    (await play(query)).onStarted();
    stateMachine.playQueue.arrayQueue = [];
    await jest.advanceTimersByTimeAsync(10000);
    await radio.forcePushSongState();
    expect(error).not.toHaveBeenCalled();
  });

  it('深夜0時～5時の「本日分」は、切り替わり前の放送日の番組表を表示する', async () => {
    jest.setSystemTime(new Date('2026-07-26T01:00:20+09:00'));
    const result = await radio.stationTimetable('TBS', { isToday: true });
    expect(mockGet.mock.calls[0][0]).toContain('/20260725/TBS.xml');
    expect(result.navigation.lists[1].title).toContain('7月25日(土)');
    messageCatalog.setLanguage('en');
    expect((await radio.stationTimetable('TBS', { isToday: true })).navigation.lists[1].title).toContain('Sat 7/25');
    messageCatalog.setLanguage('ja');
    expect(result.navigation.lists[1].items).toHaveLength(2);
  });
});
