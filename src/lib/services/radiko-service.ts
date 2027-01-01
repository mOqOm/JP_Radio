import fs from 'fs';
import path from 'path';
import { format } from 'util';
import { randomBytes } from 'crypto';
import { httpClient } from '@/utils/http-client';
import { spawn, ChildProcess } from 'child_process';
import * as tough from 'tough-cookie';
import { CookieJar } from 'tough-cookie';
import { XMLParser } from 'fast-xml-parser';
import pLimit from 'p-limit';

import type { StationInfo, RegionData } from '@/models/station-model';
import type { LoginAccount, LoginState } from '@/models/auth-model';
import {
  LOGIN_URL, CHECK_URL, AUTH1_URL, AUTH2_URL,
  STATION_AREA_URL, STATION_FULL_URL,
  STATION_STREAM_XML_URL, PLAY_LIVE_QUERY, PLAY_TIME_FREE_QUERY,
  AUTH_KEY, MAX_RETRY_COUNT,
  RADIKO_APP_HEADERS
} from '@/consts/radiko-api';

import { AREA_KANJI } from '@/consts/area-name';
import { selectLiveEntry } from '@/logic/live-entry-selector';
import { fromRadioTime } from '@/utils/radio-time';
import { ASSETS_IMAGES_DIR } from '@/utils/plugin-paths';
import type { TimeFreeQuery } from '@/models/time-free-query-model';
import type { LoggerEx } from '@/utils/logger';

const xmlParser = new XMLParser({
  attributeNamePrefix: '@',
  ignoreAttributes: false,
  removeNSPrefix: true,
  allowBooleanAttributes: true,
});

/** 中継を許可するプレイリストURLの保持件数。超えた分は古いものから捨てる。 */
const MAX_ISSUED_MEDIALIST_URLS = 20;
/**
 * {@link RadikoService.play}が取得したプレイリストURL。medialist-proxyが任意のURLを中継しないよう、ここにあるものだけを許可する。
 * プラグインの再起動をまたいで再生が続く場合があるため、インスタンスではなくモジュール単位で保持する。
 */
const issuedMedialistUrls = new Set<string>();

/**
 * Radiko APIとのやり取りを担うModel層。
 * 認証(auth1/auth2)・局一覧取得・ライブ配信プレイリスト解決・ffmpegによるストリーム起動を提供する。
 */
export default class RadikoService {
  private token: string | null = null;
  private areaId: string | null = null;
  private cookieJar: CookieJar = new tough.CookieJar();
  private loginState: LoginState | null = null;
  /** サーバーにログインを拒否された(アカウント誤り等)かどうか。trueなら{@link init}を呼び直してもログインを再試行しない。 */
  private loginRejected = false;
  /** 現在の局一覧がログイン状態で取得したものかどうか。後からログインできた場合に取り直すために使う。 */
  private stationsFetchedWithLogin = false;

  public stations: Map<string, StationInfo> = new Map();
  public stationData: RegionData[] = [];
  public areaData: Map<string, { areaName: string; stations: string[] }> = new Map();

  /**
   * @param logger ログ出力先。
   * @param port medialist-proxyへの中継URL生成に使う自身のリッスンポート番号。
   */
  constructor(private logger: LoggerEx, private port: number) { }

  /**
   * プレミアム会員としてのログイン(指定時)と、エリア判定トークンの取得・局一覧の取得を行う。
   * 通信失敗等で例外になった場合は、そのまま呼び直せば未完了の処理だけをやり直す
   * (ログイン済み、またはログインを拒否された後は、ログインを繰り返さない)。
   * @param loginAccount 指定するとRadikoプレミアム会員としてログインを試みる。
   * @param forceGetStations trueの場合、エリアIDが既に取得済みでも局一覧を再取得する。
   */
  async init(loginAccount: LoginAccount | null = null, forceGetStations = false): Promise<void> {
    if (loginAccount !== null && this.loginState === null && this.loginRejected === false) {
      this.logger.info('RDK_I001');
      try {
        let loginOK = await this.checkLogin();
        if (loginOK === null) {
          this.cookieJar = await this.login(loginAccount);
          loginOK = await this.checkLogin(true);
        }
        this.loginState = loginOK;
      } catch (error: any) {
        // アカウント情報の誤り等でログインに失敗しても、局一覧取得以降の処理まで止めてしまうと
        // プラグイン全体が使えなくなる(起動のたびに再試行して繰り返し失敗し続ける)ため、
        // 未ログイン状態として処理を継続する。
        this.logger.error('RDK_E011', error);
        this.loginState = null;
        if (error?.statusCode >= 400 && error.statusCode < 500) {
          this.loginRejected = true;
        }
      }
    }

    // areaIdは局一覧の取得前に確定するため、局一覧だけ取得に失敗した後の呼び直しも対象に含める。
    // 未ログインで取得した後にログインできた場合も、視聴できる局が変わるため取り直す
    if (forceGetStations === true || this.areaId === null || this.stationData.length === 0 || this.stationsFetchedWithLogin !== (this.loginState !== null)) {
      const [token, areaId] = await this.getToken();
      this.token = token;
      this.areaId = areaId;
      await this.getStations();
      this.stationsFetchedWithLogin = this.loginState !== null;
    }
  }

  /**
   * 通信失敗でログイン(またはログイン後の局一覧の取得)が完了しておらず、{@link init}を呼び直す必要があるかどうか。
   * アカウントを拒否された場合は、やり直しても結果が変わらないためfalseを返す。
   * @param loginAccount ログインに使うアカウント情報。
   */
  needsLoginRetry(loginAccount: LoginAccount | null): boolean {
    return loginAccount !== null && this.loginRejected === false && this.stationsFetchedWithLogin === false;
  }

  /** ログイン中の会員種別(例: `Free`、`AreaFree`)。未ログインならnull。 */
  get memberType(): string | null {
    return this.loginState?.member_type.type ?? null;
  }

  /** アカウントを拒否されたかどうか。 */
  get isLoginRejected(): boolean {
    return this.loginRejected;
  }

  /**
   * 自分のエリア以外の局も聴けるかどうか。無料会員は、ログインしていても未ログインと同じく自分のエリアの局しか聴けない。
   * それ以外の種別は、聴ける局を誤って隠さないよう、聴けるものとして扱う。
   */
  get canUseAllAreas(): boolean {
    return this.memberType !== null && this.memberType.toLowerCase() !== 'free';
  }

  /**
   * 内部サーバーのポート変更を、以降に起動するffmpegへ反映する。
   */
  updatePort(port: number): void {
    this.port = port;
  }

  /**
   * 自身のエリアID(例: `JP13`)と会員種別(`AreaFree`など)を`/`区切りで返す。
   * 自分のエリアの局しか聴けない場合(未ログイン、無料会員)は、会員種別を空にする。
   */
  async getMyAreaId(): Promise<string> {
    let memberType: string;
    if (this.loginState !== null && this.canUseAllAreas === true) {
      memberType = this.loginState.member_type.type;
    } else {
      memberType = '';
    }
    return this.areaId + '/' + memberType;
  }

  /**
   * メールアドレス/パスワードでRadikoにログインし、認証済みCookieJarを返す。
   * @param loginAccount ログインに使うアカウント情報。
   */
  private async login(loginAccount: LoginAccount): Promise<CookieJar> {
    this.logger.info('RDK_I002');
    const jar = new tough.CookieJar();
    try {
      await httpClient.post(LOGIN_URL, {
        cookieJar: jar,
        form: { mail: loginAccount.mail, pass: loginAccount.pass },
      });
      return jar;
    } catch (error: any) {
      if (error.statusCode === 302) {
        return jar;
      }
      this.logger.error('RDK_E001', error);
      throw error;
    }
  }

  /**
   * 現在のCookieJarでログイン状態(会員種別)を確認する。未ログイン/失敗時はnullを返す。
   * @param afterLogin ログイン処理の直後ならtrue。それでも未ログインならアカウントを拒否されたとみなす。
   */
  private async checkLogin(afterLogin = false): Promise<LoginState | null> {
    this.logger.info('RDK_I003');
    try {
      const response = await httpClient.get(CHECK_URL, {
        cookieJar: this.cookieJar,
        responseType: 'json',
      });
      const body = response.body as LoginState;

      this.logger.info('RDK_I004', body.member_type.type);
      return body;

    } catch (error: any) {
      const statusCode = error?.response?.statusCode;

      if (statusCode === 400) {
        this.logger.info('RDK_I005');
        if (afterLogin === true) {
          this.loginRejected = true;
        }
        return null;
      }

      this.logger.error('RDK_E002', error);
      return null;
    }
  }

  /**
   * auth1/auth2の一連の認証フローを実行し、`[token, areaId]`を返す。
   */
  private async getToken(): Promise<[string, string]> {
    this.logger.info('RDK_I006');
    const auth1Headers = await this.auth1();
    const [partialKey, token] = this.getPartialKey(auth1Headers);
    const result = await this.auth2(token, partialKey);
    const [areaId] = result.trim().split(',');
    this.logger.info('RDK_I007', areaId);
    return [token, areaId];
  }

  /**
   * 認証第1段階。レスポンスヘッダーにトークンとパーシャルキー算出用のオフセット/長さが含まれる。
   */
  private async auth1(): Promise<Record<string, string>> {
    this.logger.info('RDK_I008');
    const res = await httpClient.get(AUTH1_URL, {
      cookieJar: this.cookieJar,
      headers: RADIKO_APP_HEADERS,
    });
    return res.headers;
  }

  /**
   * auth1のレスポンスヘッダーから、auth2に必要なパーシャルキー(base64)とトークンを算出する。
   * @param headers auth1のレスポンスヘッダー。
   * @returns `[partialKey, token]`。
   */
  private getPartialKey(headers: Record<string, string>): [string, string] {
    this.logger.info('RDK_I009');
    const token = headers['x-radiko-authtoken'];
    const offset = parseInt(headers['x-radiko-keyoffset'], 10);
    const length = parseInt(headers['x-radiko-keylength'], 10);
    const partialKey = Buffer.from(AUTH_KEY.slice(offset, offset + length)).toString('base64');
    return [partialKey, token];
  }

  /**
   * 認証第2段階。成功するとレスポンスボディに`areaId,areaName,...`形式の文字列が返る。
   * @param token auth1で取得したトークン。
   * @param partialKey {@link getPartialKey}で算出したパーシャルキー。
   */
  private async auth2(token: string, partialKey: string): Promise<string> {
    this.logger.info('RDK_I010');
    const res = await httpClient.get(AUTH2_URL, {
      cookieJar: this.cookieJar,
      headers: {
        'X-Radiko-AuthToken': token,
        'X-Radiko-Partialkey': partialKey,
        'X-Radiko-User': 'dummy_user',
        'X-Radiko-Device': 'pc',
      },
    });
    return res.body;
  }

  /**
   * 全国局データ(`STATION_FULL_URL`)と全47エリアの局リスト(`STATION_AREA_URL`)を取得・突合し、
   * ログイン中またはエリア内から視聴可能な局のみを{@link RadikoService.stations}へ格納する。
   * 途中で失敗した場合に既存の局一覧を失わないよう、完成してから差し替える。
   */
  private async getStations(): Promise<void> {
    this.logger.info('RDK_I011');
    const stations: RadikoService['stations'] = new Map();
    const areaData: RadikoService['areaData'] = new Map();

    // 1. フル局データを取得・パース
    const fullRes = await httpClient.get(STATION_FULL_URL);
    const fullParsed = xmlParser.parse(fullRes.body);

    const regionData: RegionData[] = fullParsed.region.stations.map((region: any) => ({
      region_name: region['@region_name'],
      region_id: region['@region_id'],
      ascii_name: region['@ascii_name'],
      stations: region.station.map((s: any) => ({
        // FM802対策: フル局データでは id が'FM802'という英数字表記だが、エリア別フィード
        // (STATION_AREA_URL)では802という数値表記で返るため、ここで合わせておかないと
        // 非プレミアムユーザーのエリア判定(allowedStations.includes(id))が一致しなくなる
        // (GitHub issue #21)。
        id: (s.id === 'FM802' ? '802' : String(s.id)),
        name: s.name,
        ascii_name: s.ascii_name,
        areafree: s.areafree,
        timefree: s.timefree,
        banner: s.banner,
        area_id: s.area_id,
        logo_url: RadikoService.#pickLogoUrl(s.logo),
      })),
    }));

    // 2. 並列数制限付きで47エリア分の取得を並列化
    const limit = pLimit(5);
    const areaIds = Array.from({ length: 47 }, (_, i) => `JP${i + 1}`);

    await Promise.all(
      areaIds.map((areaId) =>
        limit(async () => {
          try {
            const res = await httpClient.get(format(STATION_AREA_URL, areaId));
            const parsed = xmlParser.parse(res.body);
            areaData.set(areaId, {
              areaName: parsed.stations['@area_name'],
              stations: parsed.stations.station.map((s: any) => s.id),
            });
          } catch (error: any) {
            // 未ログインや無料会員では自エリアの局しか表示できず局一覧が空になるため、全体の失敗として扱う。
            // それ以外は1エリアの失敗で全局が使えなくなるのを避け、取れたエリアだけで続行する。
            if (areaId === this.areaId && this.canUseAllAreas === false) {
              throw error;
            }
            this.logger.error('RDK_E012', areaId, error);
          }
        })
      )
    );

    let currentAreaId = this.areaId;
    if (currentAreaId === null) {
      currentAreaId = '';
    }
    let allowedStations = areaData.get(currentAreaId)?.stations.map(String);
    if (allowedStations === undefined) {
      allowedStations = [];
    }

    // 3. regionData をもとに stations を構成
    for (const region of regionData) {
      for (const station of region.stations) {
        const id = station.id;
        let areaName = areaData.get(station.area_id)?.areaName?.replace(' JAPAN', '');
        if (areaName === undefined) {
          areaName = '';
        }
        let areaKanji = AREA_KANJI.get(station.area_id);
        if (areaKanji === undefined) {
          areaKanji = areaName;
        }

        if (this.canUseAllAreas === true || allowedStations.includes(id)) {
          // 'TBS'
          const stationInfo: StationInfo = {
            // '関東'
            regionName: region.region_name,
            // 'http://radiko.jp/res/banner/radiko_banner.png'
            bannerUrl: station.banner,
            // 'JP13'
            areaId: station.area_id,
            // 'TOKYO'
            areaName: areaName,
            // '東京'
            areaKanji: areaKanji,
            // 'TBSラジオ'
            name: station.name,
            // 'TBS RADIO'
            asciiName: station.ascii_name,
            // '1'
            // XMLパーサーが数値に変換するため、判定側(station-filter.ts)に合わせて文字列に戻す
            areaFree: String(station.areafree ?? ''),
            // キャッシュ完了までの仮値(バナーで代用)
            logoUrl: station.banner,
          };
          stations.set(id, stationInfo);
        }
      }
    }

    this.stations = stations;
    this.areaData = areaData;
    this.stationData = regionData;

    // 時間がかかるため、完了を待たずに(logoUrlは仮値のまま)局一覧を使えるようにする
    void this.cacheStationLogos();
  }

  /**
   * 全局のロゴをローカルにキャッシュする。取得し終えるまで、ロゴの代わりにバナーを表示する。
   */
  async cacheStationLogos(): Promise<void> {
    const limit = pLimit(5);
    const stations = this.stations;
    // 複数の地域に含まれる局があるため、局IDで重複を除く
    const sources = new Map(this.stationData.flatMap((region) => region.stations).map((station) => [station.id, station]));
    await Promise.all(Array.from(stations, ([id, stationInfo]) => limit(async () => {
      const source = sources.get(id);
      if (source === undefined) {
        return;
      }
      stationInfo.logoUrl = source.banner;
      try {
        stationInfo.logoUrl = await this.#cacheStationLogo(id, source.logo_url || source.banner);
      } catch (error: any) {
        // 完了を待たずに呼ばれるため、ここで捕捉しないとVolumioごと落ちる
        this.logger.error('RDK_E010', id, error);
      }
    })));
  }

  /**
   * XMLからパースした`logo`要素(単一または配列)から、最も正方形に近いロゴ画像URLを選択する。
   * Radikoのロゴは448x200(2.24:1)と688x160(4.3:1)のように幅優先だと縦横比が極端なものが混ざっており、
   * albumart表示で縦伸びが目立つため、縦横比が1:1に最も近いもの(同率なら解像度が大きい方)を選ぶ。
   * @param logo `fast-xml-parser`でパースした`<logo>`要素(単一オブジェクトまたは配列)。
   */
  static #pickLogoUrl(logo: any): string {
    if (logo === undefined || logo === null) {
      return '';
    }
    const logos: any[] = Array.isArray(logo) ? logo : [logo];
    if (logos.length === 0) {
      return '';
    }
    const score = (item: any): { ratio: number; area: number } => {
      const width = Number(item?.['@width']) || 0;
      const height = Number(item?.['@height']) || 0;
      if (width <= 0 || height <= 0) {
        return { ratio: Infinity, area: 0 };
      }
      return { ratio: Math.max(width, height) / Math.min(width, height), area: width * height };
    };
    const squarest = logos.reduce((best, current) => {
      const bestScore = score(best);
      const currentScore = score(current);
      if (currentScore.ratio !== bestScore.ratio) {
        return currentScore.ratio < bestScore.ratio ? current : best;
      }
      return currentScore.area > bestScore.area ? current : best;
    });
    return squarest?.['#text'] || '';
  }

  /**
   * 局ロゴをローカルにキャッシュする。Radikoのロゴ画像は透過PNGで見栄えが悪いため、
   * ffmpegで白背景合成してから`ASSETS_IMAGES_DIR`配下に保存する。既にキャッシュ済みならそのまま使い、
   * 変換に失敗した場合はリモートURLをそのまま返す(フェイルセーフ)。
   * @param stationId 局ID。
   * @param logoUrl Radiko側のロゴ(またはバナー)画像URL。
   */
  async #cacheStationLogo(stationId: string, logoUrl: string): Promise<string> {
    if (logoUrl === undefined || logoUrl === '') {
      return '';
    }
    const logoFileName = `${stationId}_logo.png`;
    const logoPath = path.join(ASSETS_IMAGES_DIR, logoFileName);
    const sourceIconUrl = `/albumart?sourceicon=music_service/jp_radio/assets/images/${logoFileName}`;

    if (fs.existsSync(logoPath) === true) {
      return sourceIconUrl;
    }

    return new Promise((resolve) => {
      const ffmpeg = spawn('ffmpeg', [
        '-y', '-i', logoUrl, logoPath,
        '-filter_complex',
        'color=white,format=rgb24[c];[c][0]scale2ref[c][i];[c][i]overlay=format=auto:shortest=1,setsar=1',
        '-loglevel', 'error',
      ]);
      ffmpeg.on('close', (code) => {
        if (code === 0 && fs.existsSync(logoPath) === true) {
          resolve(sourceIconUrl);
        } else {
          this.logger.warn('RDK_W002', stationId, logoUrl);
          resolve(logoUrl);
        }
      });
      ffmpeg.on('error', (error: any) => {
        this.logger.error('RDK_E010', stationId, error);
        resolve(logoUrl);
      });
    });
  }

  /**
   * 指定局のライブストリームURLを解決し、ffmpegでAAC(ADTS)に変換しながらstdoutへ流すプロセスを起動する。
   * トークン取得・プレイリスト解決に失敗した場合は`MAX_RETRY_COUNT`回までトークンを取り直して再試行する。
   * @param station 局ID。
   * @returns 起動したffmpegの{@link ChildProcess}。局が存在しない/解決失敗の場合はnull。
   * @param timeFreeQuery 指定するとタイムフリー再生(過去の番組)を、指定しなければライブ再生を行う。
   * @param tempo タイムフリー再生の速度倍率(`1`以外を指定すると`atempo`フィルタを適用する)。ライブ再生には適用しない。
   * @param resumeSeek 指定すると、タイムフリー再生をこの実時刻(`'yyyyMMddHHmmss'`)から開始する(途中再開用)。
   */
  async play(station: string, timeFreeQuery?: TimeFreeQuery, tempo?: number, resumeSeek?: string): Promise<ChildProcess | null> {
    this.logger.info('RDK_I012', station);
    if (this.stations?.has(station) === false) {
      this.logger.warn('RDK_W001', station);
      return null;
    }

    let m3u8: string | null = null;
    for (let i = 0; i < MAX_RETRY_COUNT; i++) {
      if (this.token === null) {
        [this.token, this.areaId] = await this.getToken();
      }
      let playlistUrl: string | null;
      if (timeFreeQuery !== undefined) {
        playlistUrl = await this.getTimeFreePlaylistUrl(station, timeFreeQuery, resumeSeek);
      } else {
        playlistUrl = await this.getLivePlaylistUrl(station);
      }
      if (playlistUrl !== null) {
        m3u8 = await this.genTempChunkM3u8URL(playlistUrl, this.token);
      }
      if (m3u8 !== null) {
        break;
      }
      this.logger.info('RDK_I013');
      [this.token, this.areaId] = await this.getToken();
    }

    if (m3u8 === null) {
      this.logger.error('RDK_E003');
      return null;
    }

    // 再利用時も最新扱いになるよう、いったん消してから末尾に追加する
    issuedMedialistUrls.delete(m3u8);
    issuedMedialistUrls.add(m3u8);
    if (issuedMedialistUrls.size > MAX_ISSUED_MEDIALIST_URLS) {
      const [oldestUrl] = issuedMedialistUrls;
      issuedMedialistUrls.delete(oldestUrl);
    }

    // medialist/m3u8の取得にはAuthTokenだけでなくRadikoアプリ識別ヘッダー一式が必要
    const streamHeaders = [
      `X-Radiko-Authtoken:${this.token}`,
      ...Object.entries(RADIKO_APP_HEADERS).map(([key, value]) => `${key}:${value}`),
    ].join('\r\n') + '\r\n';

    // ffmpegのHLSデマルチプレクサはプレイリストのreload時に-headersを引き継がずRadikoに拒否されるため、
    // プレイリスト取得だけはローカルのプロキシ経由にしてNode側で毎回正しいヘッダーを付けて中継する
    // (セグメント本体は直接Radikoから取得できておりそちらは問題ないので対象外)
    const proxyUrl = `http://127.0.0.1:${this.port}/radiko/medialist-proxy?url=${encodeURIComponent(m3u8)}&token=${encodeURIComponent(this.token!)}`;

    // atempoフィルタで速度変更する場合は再エンコードが必要になるため、'-acodec copy'とは排他になる
    let codecArgs: string[];
    if (timeFreeQuery !== undefined && tempo !== undefined && tempo !== 1) {
      codecArgs = ['-af', `atempo=${tempo}`];
    } else {
      codecArgs = ['-acodec', 'copy'];
    }

    // ffmpegはデフォルトでRange: bytes=0-を付けてシーク可否を確認しにいくが、
    // Radiko側がこれに対して不正な短いレスポンスを返すため、-seekable 0でRangeヘッダー送信を止める
    // -reconnect_at_eofは、プロキシ経由の正常完了したプレイリスト取得までEOFとして再接続扱いしてしまうため外す
    const args = [
      '-loglevel', 'error',
      '-y', '-seekable', '0',
      '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '2',
      '-headers', streamHeaders,
      '-i', proxyUrl, ...codecArgs, '-f', 'adts', 'pipe:1'
    ];

    // ログに認証トークンをそのまま残さないよう、-headers(Authtoken)と-i(プロキシURLのtoken=)をマスクする
    const redactedArgs = args.map((arg) => {
      if (arg === streamHeaders) {
        return 'X-Radiko-Authtoken:***REDACTED***';
      }
      if (arg === proxyUrl) {
        return arg.replace(/token=[^&]+/, 'token=***REDACTED***');
      }
      return arg;
    });
    this.logger.info('RDK_I014', redactedArgs.join(' '));

    return spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], detached: true });
  }

  /**
   * ffmpegのHLSデマルチプレクサはプレイリストのreload時に-headersを引き継がないため、
   * ローカルプロキシ経由でこのメソッドを都度呼び出し、正しいRadikoヘッダーを付けて中継する。
   * @param upstreamUrl 中継先のRadiko側プレイリストURL。{@link play}が取得したもの以外は例外にする。
   * @param token 付与する`X-Radiko-AuthToken`。
   */
  async fetchMedialist(upstreamUrl: string, token: string): Promise<{ contentType: string; body: Buffer }> {
    if (issuedMedialistUrls.has(upstreamUrl) === false) {
      throw new Error('medialist URL not issued by this plugin');
    }
    const res = await httpClient.get(upstreamUrl, {
      headers: { 'X-Radiko-AuthToken': token, ...RADIKO_APP_HEADERS },
      responseType: 'buffer',
    });
    return {
      contentType: String(res.headers['content-type'] || 'application/vnd.apple.mpegurl'),
      body: res.body,
    };
  }

  /**
   * 局ごとのstream XML(`STATION_STREAM_XML_URL`)からライブ配信用`playlist_create_url`を選び、lsidを付与したURLを組み立てる。
   * @param station 局ID。
   */
  private async getLivePlaylistUrl(station: string): Promise<string | null> {
    try {
      const res = await httpClient.get(format(STATION_STREAM_XML_URL, station));
      const parsed = xmlParser.parse(res.body);
      const rawEntries = parsed?.urls?.url;
      const chosen = selectLiveEntry(rawEntries, this.canUseAllAreas);

      const createUrl = chosen?.playlist_create_url;
      if (createUrl === undefined) {
        this.logger.error('RDK_E004', station);
        return null;
      }

      const lsid = randomBytes(16).toString('hex');
      return createUrl + format(PLAY_LIVE_QUERY, station, lsid);
    } catch (error: any) {
      this.logger.error('RDK_E005', error);
      return null;
    }
  }

  /**
   * 局ごとのstream XML(`STATION_STREAM_XML_URL`)からタイムフリー配信用`playlist_create_url`を選び、
   * lsidと再生区間(`start_at`/`ft`/`end_at`/`to`)を付与したURLを組み立てる。
   * Radiko APIには実時刻表記が必要なため、ラジオ時間(24-29時表記)は{@link fromRadioTime}で実時刻に戻す。
   * @param station 局ID。
   * @param query 番組の放送区間。
   * @param resumeSeek 指定すると、Radiko側のタイムフリー再生をこの実時刻(`'yyyyMMddHHmmss'`)から開始する`seek`パラメータを付与する。
   */
  private async getTimeFreePlaylistUrl(station: string, query: TimeFreeQuery, resumeSeek?: string): Promise<string | null> {
    try {
      const res = await httpClient.get(format(STATION_STREAM_XML_URL, station));
      const parsed = xmlParser.parse(res.body);
      const rawEntries = parsed?.urls?.url;
      const chosen = selectLiveEntry(rawEntries, this.canUseAllAreas, '1');

      const createUrl = chosen?.playlist_create_url;
      if (createUrl === undefined) {
        this.logger.error('RDK_E006', station);
        return null;
      }

      const lsid = randomBytes(16).toString('hex');
      const ft = fromRadioTime(query.ft);
      const to = fromRadioTime(query.to);
      let playlistUrl = createUrl + format(PLAY_TIME_FREE_QUERY, station, ft, ft, to, to, lsid);
      if (resumeSeek !== undefined) {
        playlistUrl += `&seek=${resumeSeek}`;
      }
      return playlistUrl;
    } catch (error: any) {
      this.logger.error('RDK_E007', error);
      return null;
    }
  }

  /**
   * マスタープレイリスト(m3u8)を取得し、ffmpegに渡すメディアプレイリストURIを1行目から抽出する。
   * @param url マスタープレイリストのURL。
   * @param token 付与する`X-Radiko-AuthToken`。
   */
  private async genTempChunkM3u8URL(url: string, token: string): Promise<string | null> {
    try {
      const res = await httpClient.get(url, {
        headers: { 'X-Radiko-AuthToken': token, ...RADIKO_APP_HEADERS },
      });

      // HLSマスタープレイリストから#で始まらない最初の行(メディアプレイリストURI)を取得
      // 新方式では variant URL が「.m3u8」で終わらない(例: /medialist?session=...)ことがあるため拡張子では判定しない
      const chunkUrl = (res.body as string)
        .split('\n')
        .map((line: string) => line.trim())
        .find((line: string) => line.startsWith('http') && !line.startsWith('#'));
      if (chunkUrl === undefined) {
        this.logger.error('RDK_E008', url, String(res.statusCode), res.body.slice(0, 500));
        return null;
      }
      return chunkUrl;
    } catch (error: any) {
      let bodyOrMessage = error?.response?.body;
      if (bodyOrMessage === undefined) {
        bodyOrMessage = error?.message;
      }
      this.logger.error('RDK_E009', url, String(error?.response?.statusCode), String(bodyOrMessage));
      return null;
    }
  }
}
