import RadikoService from '@/services/radiko-service';
import { AUTH1_URL, AUTH2_URL, CHECK_URL } from '@/consts/radiko-api';
import { httpClient, HttpError } from '@/utils/http-client';
import { LoggerEx } from '@/utils/logger';

jest.mock('@/utils/http-client', () => ({
  ...jest.requireActual('@/utils/http-client'),
  httpClient: { get: jest.fn(), post: jest.fn() },
}));

const mockGet = httpClient.get as jest.Mock;
const mockPost = httpClient.post as jest.Mock;

/**
 * `STATION_FULL_URL`(region/full.xml)相当のレスポンス。
 * FM802は`<id>FM802</id>`という英数字表記のため、fast-xml-parserは文字列のまま解釈する。
 */
const FULL_STATIONS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<region>
  <stations region_name="関東" region_id="1" ascii_name="TOKYO">
    <station>
      <id>TBS</id>
      <name>TBSラジオ</name>
      <ascii_name>TBS RADIO</ascii_name>
      <areafree>0</areafree>
      <timefree>1</timefree>
      <area_id>JP13</area_id>
    </station>
    <station>
      <id>QRR</id>
      <name>文化放送</name>
      <ascii_name>bunka housou</ascii_name>
      <areafree>0</areafree>
      <timefree>1</timefree>
      <area_id>JP13</area_id>
    </station>
  </stations>
  <stations region_name="近畿" region_id="5" ascii_name="OSAKA">
    <station>
      <id>FM802</id>
      <name>FM802</name>
      <ascii_name>FM802</ascii_name>
      <areafree>0</areafree>
      <timefree>0</timefree>
      <area_id>JP27</area_id>
    </station>
    <station>
      <id>MBS</id>
      <name>MBSラジオ</name>
      <ascii_name>MBS RADIO</ascii_name>
      <areafree>0</areafree>
      <timefree>1</timefree>
      <area_id>JP27</area_id>
    </station>
  </stations>
</region>`;

/**
 * `STATION_AREA_URL`(station/list/{area}.xml)相当のレスポンスを組み立てる。
 * @param areaName エリア名(`@area_name`属性)。
 * @param ids 局IDの一覧。数字のみの値(例: `802`)はfast-xml-parserにより数値として解釈される
 *   ため、実際のRadikoのエリア別フィードでFM802が`802`という数値表記で返ってくる状況を再現できる。
 */
function areaStationsXml(areaName: string, ids: Array<string | number>): string {
  const stations = ids.map((id) => `<station><id>${id}</id></station>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><stations area_name="${areaName}">${stations}</stations>`;
}

describe('RadikoService.getStations (GitHub issue #21: FM802が表示されない)', () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockGet.mockImplementation(async (url: string) => {
      if (url.includes('region/full.xml')) {
        return { body: FULL_STATIONS_XML, headers: {}, statusCode: 200 };
      }
      if (url.includes('/list/JP27.xml')) {
        // 大阪エリアのエリア別フィードでは、FM802は`802`という数値表記で返ってくる
        return { body: areaStationsXml('OSAKA', [802, 'MBS']), headers: {}, statusCode: 200 };
      }
      // 他のエリアはダミー局2件(fast-xml-parserは要素が1件だと配列でなくオブジェクトにするため2件にする)
      return { body: areaStationsXml('DUMMY', ['DUMMY1', 'DUMMY2']), headers: {}, statusCode: 200 };
    });
  });

  it('非プレミアム(エリアのみ)ユーザーでも、大阪エリア(JP27)でFM802が局一覧に含まれる', async () => {
    const logger = new LoggerEx(console as unknown as Console);
    const radiko = new RadikoService(logger, 9000);
    // getToken()/auth1/auth2(実際のRadiko認証)を経由せず、エリア判定だけを直接検証する
    (radiko as any).areaId = 'JP27';

    await (radiko as any).getStations();

    // フル局データ側の'FM802'表記は、エリア別フィード側の'802'表記に合わせて正規化される
    expect(radiko.stations.has('802')).toBe(true);
    expect(radiko.stations.has('FM802')).toBe(false);
    // XMLの<areafree>0</areafree>は数値になるが、局情報では文字列で保持する
    expect(radiko.stations.get('802')?.areaFree).toBe('0');
  });
});

describe('RadikoService.init (通信失敗時の続行・やり直し)', () => {
  const acct = { mail: 'a@example.com', pass: 'pass' };
  /** 取得に失敗させるURL(部分一致)。 */
  let failingUrls: string[];
  /** ログイン確認の応答。 */
  let checkLogin: () => Promise<any>;
  let radiko: RadikoService;

  const notLoggedIn = async (): Promise<never> => {
    throw new HttpError('Response code 400', 400);
  };
  const loggedIn = async (): Promise<any> => ({ body: { member_type: { type: 'areafree' } }, headers: {}, statusCode: 200 });
  const countGet = (url: string): number => mockGet.mock.calls.filter(([calledUrl]) => calledUrl === url).length;

  beforeEach(() => {
    failingUrls = [];
    checkLogin = notLoggedIn;
    mockPost.mockReset();
    mockPost.mockResolvedValue({ body: '', headers: {}, statusCode: 200 });
    mockGet.mockReset();
    mockGet.mockImplementation(async (url: string) => {
      if (failingUrls.some((failingUrl) => url.includes(failingUrl)) === true) {
        throw new Error('fetch failed');
      }
      if (url === CHECK_URL) {
        return checkLogin();
      }
      if (url === AUTH1_URL) {
        return { body: '', headers: { 'x-radiko-authtoken': 'token', 'x-radiko-keyoffset': '0', 'x-radiko-keylength': '8' }, statusCode: 200 };
      }
      if (url === AUTH2_URL) {
        return { body: 'JP13,東京都,tokyo Japan', headers: {}, statusCode: 200 };
      }
      if (url.includes('region/full.xml') === true) {
        return { body: FULL_STATIONS_XML, headers: {}, statusCode: 200 };
      }
      if (url.includes('/list/JP13.xml') === true) {
        return { body: areaStationsXml('TOKYO', ['TBS', 'QRR']), headers: {}, statusCode: 200 };
      }
      return { body: areaStationsXml('DUMMY', ['DUMMY1', 'DUMMY2']), headers: {}, statusCode: 200 };
    });
    radiko = new RadikoService(new LoggerEx({ info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Console), 9000);
  });

  it('無料会員は、ログインしていても自エリアの局だけにする', async () => {
    checkLogin = async () => ({ body: { member_type: { type: 'Free' } }, headers: {}, statusCode: 200 });
    await radiko.init(acct);
    expect(radiko.memberType).toBe('Free');
    expect([...radiko.stations.keys()]).toEqual(['TBS', 'QRR']);
    expect(await radiko.getMyAreaId()).toBe('JP13/');
    expect(radiko.needsLoginRetry(acct)).toBe(false);
  });

  it('自エリア以外の取得に失敗しても、取れたエリアで続行する', async () => {
    failingUrls = ['/list/JP1.xml', '/list/JP27.xml'];
    await radiko.init();
    expect([...radiko.stations.keys()]).toEqual(['TBS', 'QRR']);
    expect(radiko.areaData.size).toBe(45);
  });

  it('未ログインで自エリアの取得に失敗したら例外になり、呼び直すと局一覧を取得し直す', async () => {
    failingUrls = ['/list/JP13.xml'];
    await expect(radiko.init()).rejects.toThrow('fetch failed');
    expect(radiko.stations.size).toBe(0);

    failingUrls = [];
    await radiko.init();
    expect([...radiko.stations.keys()]).toEqual(['TBS', 'QRR']);

    // 取得済みなら呼び直しても再取得しない
    await radiko.init();
    expect(countGet(AUTH1_URL)).toBe(2);
  });

  it('ログイン済みなら自エリアの取得に失敗しても全局を表示できるため続行する', async () => {
    checkLogin = loggedIn;
    failingUrls = ['/list/JP13.xml'];
    await radiko.init(acct);
    expect([...radiko.stations.keys()]).toEqual(['TBS', 'QRR', '802', 'MBS']);
  });

  it.each(['region/full.xml', '/list/JP13.xml'])('再取得が途中(%s)で失敗しても既存の局一覧を保持する', async (failingUrl) => {
    await radiko.init();
    const { stations, areaData, stationData } = radiko;

    failingUrls = [failingUrl];
    await expect(radiko.init(null, true)).rejects.toThrow('fetch failed');
    expect(radiko.stations).toBe(stations);
    expect(radiko.stations.size).toBe(2);
    expect(radiko.areaData).toBe(areaData);
    expect(radiko.stationData).toBe(stationData);
  });

  it('通信失敗でログインできなかった場合は、呼び直した時にログインもやり直す', async () => {
    failingUrls = ['http'];
    mockPost.mockRejectedValueOnce(new Error('fetch failed'));
    await expect(radiko.init(acct)).rejects.toThrow('fetch failed');

    failingUrls = [];
    mockPost.mockImplementationOnce(async () => {
      checkLogin = loggedIn;
      return { body: '', headers: {}, statusCode: 200 };
    });
    await radiko.init(acct);
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(await radiko.getMyAreaId()).toBe('JP13/areafree');
  });

  it.each([
    ['ログインAPIが4xxを返す', async (): Promise<never> => { throw new HttpError('Response code 401', 401); }],
    ['ログイン後も未ログインのまま', async (): Promise<any> => ({ body: '', headers: {}, statusCode: 200 })],
  ])('アカウントを拒否された場合(%s)は、呼び直してもログインを繰り返さない', async (_label, post) => {
    mockPost.mockImplementation(post);
    failingUrls = ['region/full.xml'];
    await expect(radiko.init(acct)).rejects.toThrow('fetch failed');
    await expect(radiko.init(acct)).rejects.toThrow('fetch failed');
    failingUrls = [];
    await radiko.init(acct);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect([...radiko.stations.keys()]).toEqual(['TBS', 'QRR']);
  });
});
