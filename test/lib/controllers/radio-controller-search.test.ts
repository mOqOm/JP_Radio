import RadioController from '@/controllers/radio-controller';
import ProgramService from '@/services/program-service';
import { PROG_SEARCH_URL } from '@/consts/radiko-api';
import { httpClient } from '@/utils/http-client';
import { LoggerEx } from '@/utils/logger';
import { setRadioDelay } from '@/utils/radio-time';

jest.mock('@/utils/http-client', () => ({ httpClient: { get: jest.fn(), post: jest.fn() } }));

const mockGet = httpClient.get as jest.Mock;
const PLAY_URL = 'http://localhost:9000/radiko/play';

/** 番組検索APIの1件分。 */
function row(station: string, date: string, start: string, end: string, title: string, unavailable = 0): object {
  return Object.fromEntries([
    ['station_id', station], ['program_date', date], ['start_time', start], ['end_time', end], ['title', title],
    ['performer', '出演者'], ['img', 'img.png'], ['ts_in_ng', unavailable], ['ts_out_ng', unavailable],
  ]);
}

describe('RadioController (番組検索・お気に入りの最新回)', () => {
  const error = jest.fn();
  let radio: any;
  let favourites: Array<{ uri: string }>;
  let responses: Record<string, object[][]>;

  beforeEach(() => {
    // JST 2026-07-26 12:00:20
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-07-26T12:00:20+09:00'));
    setRadioDelay(20);
    error.mockReset();
    favourites = [];
    responses = { past: [], future: [] };
    mockGet.mockReset().mockImplementation(async (url: string) => {
      if (url.startsWith(PROG_SEARCH_URL) === false) {
        return { body: '<radiko></radiko>' };
      }
      const params = new URL(url).searchParams;
      return { body: { data: responses[params.get('filter')!][Number(params.get('page_idx'))] ?? [] } };
    });
    const logger = new LoggerEx({ info: jest.fn(), warn: jest.fn(), error } as unknown as Console);
    radio = new RadioController(9000, logger, null, {
      playListManager: { getRadioFavouritesContent: async () => favourites },
    }, 'jp_radio');
    const station = (name: string, areaId: string): object => ({ name, asciiName: name, areaId, regionName: '', bannerUrl: '', logoUrl: '' });
    radio.radikoService = {
      stations: new Map([['TBS', station('TBSラジオ', 'JP13')], ['MBS', station('MBSラジオ', 'JP27')]]),
      getMyAreaId: async () => 'JP13/AreaFree',
    };
    radio.programService = new ProgramService(logger);
  });

  afterEach(() => jest.restoreAllMocks());

  const searchUrls = (): URL[] => mockGet.mock.calls.map(([url]) => new URL(url)).filter((url) => url.href.startsWith(PROG_SEARCH_URL));

  it('局・放送中とこれからの番組・タイムフリーの番組を返し、深夜番組は前日の24時以降として扱う', async () => {
    responses.future = [[row('TBS', '20260726', '2026-07-26 11:00:00', '2026-07-26 13:00:00', '放送中')]];
    responses.past = [[row('MBS', '20260725', '2026-07-26 01:00:00', '2026-07-26 03:00:00', '深夜')]];
    const lists = await radio.search('ラジオ');

    expect(lists.map((list: any) => [list.title, list.items.length])).toEqual([
      ['ライブ', 2], ['放送中・これからの番組', 1], ['タイムフリーの番組', 1],
    ]);
    expect(lists[1].items[0]).toMatchObject({ title: '★ 7/26 11:00-13:00 放送中', artist: 'TBSラジオ', duration: 7200 });
    expect(lists[2].items[0]).toMatchObject({
      title: '▷ 7/25 25:00-27:00 深夜', album: '出演者', uri: `${PLAY_URL}/MBS?ft=20260725250000&to=20260725270000`,
    });
  });

  it('「エリア選択」で表示対象の局だけを検索する', async () => {
    radio.radikoAreaIds = ['JP27'];
    await radio.search('A&B 番組');
    expect(searchUrls()).toHaveLength(2);
    for (const url of searchUrls()) {
      expect(url.searchParams.getAll('station_id')).toEqual(['MBS']);
      expect(url.searchParams.get('key')).toBe('A&B 番組');
    }
  });

  it('タイムフリーで聴けない番組を除き、足りない分は続きを取得する', async () => {
    const page = (unavailable: number): object[] => Array.from({ length: 50 }, (_, i) =>
      row('TBS', '20260725', '2026-07-25 12:00:00', '2026-07-25 13:00:00', `番組${i}`, i < 30 ? unavailable : 0));
    responses.past = [page(2), page(2), page(2), page(2)];
    const lists = await radio.search('番組');
    expect(lists[0].items).toHaveLength(50);
    expect(searchUrls().filter((url) => url.searchParams.get('filter') === 'past')).toHaveLength(3);
  });

  it('番組検索に失敗しても、局の検索結果は返す', async () => {
    mockGet.mockRejectedValue(new Error('timeout'));
    expect((await radio.search('tbs')).map((list: any) => list.title)).toEqual(['ライブ']);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('お気に入りの番組に新しい放送回があれば、最新の1回だけを一覧に加える', async () => {
    const program = (ft: string, tt: string): object => ({ station: 'TBS', id: ft, ft, tt, title: '毎日の番組', pfm: '', img: '', info: '' });
    radio.programService.putProgram(program('20260720120000', '20260720130000'));
    radio.programService.putProgram(program('20260721120000', '20260721130000'));
    favourites = [
      { uri: `${PLAY_URL}/TBS?ft=20260720120000&to=20260720130000` },
      { uri: `${PLAY_URL}/TBS?ft=20260721120000&to=20260721130000` },
    ];
    const episode = (day: string, title = '毎日の番組'): object => row('TBS', `202607${day}`, `2026-07-${day} 12:00:00`, `2026-07-${day} 13:00:00`, title);
    responses.past = [[episode('25', '毎日の番組 特別編'), episode('24'), episode('23'), episode('21')]];

    let { lists } = (await radio.radioFavouriteStations('timefree')).navigation;
    expect(searchUrls()).toHaveLength(1);
    expect(lists).toHaveLength(3);
    expect(lists[2].title).toBe('お気に入り番組の最新回');
    expect(lists[2].items.map((item: any) => item.uri)).toEqual([`${PLAY_URL}/TBS?ft=20260724120000&to=20260724130000`]);

    responses.past = [[episode('21'), episode('20')]];
    ({ lists } = (await radio.radioFavouriteStations('timefree')).navigation);
    expect(lists).toHaveLength(2);
  });
});
