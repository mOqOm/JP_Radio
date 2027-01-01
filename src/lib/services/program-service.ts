import { httpClient } from '@/utils/http-client';
import { XMLParser } from 'fast-xml-parser';
import { format as utilFormat } from 'util';
import pLimit from 'p-limit';

import { PROG_DATE_AREA_URL, PROG_DAILY_STATION_URL, PROG_SEARCH_URL } from '@/consts/radiko-api';
import type { RadikoProgramData } from '@/models/radiko-program-model';
import type { RadikoSearchProgram, RadikoSearchResponse } from '@/models/radiko-search-model';
import type { RadikoXMLData } from '@/models/radiko-xml-station-model';
import type { StationInfo } from '@/models/station-model';

import { getBroadcastDate, getCurrentRadioTime, getCurrentRadioDate, toRadioTime, parseRadioTime, addDaysToDateOnly, toMinutePrecision } from '@/utils/radio-time';
import { toArray } from '@/utils/xml';
import { isStationRelevantForArea, isDuplicateAreaFreeStation } from '@/logic/station-filter';
import type { LoggerEx } from '@/utils/logger';

/** 番組検索APIが1回に返す件数の上限。 */
const SEARCH_ROW_LIMIT = 50;
/** 聴けない番組を除いた結果が足りない時に、続きを取得する回数の上限。 */
const SEARCH_MAX_PAGES = 3;
/** 番組検索にかける時間の上限(ミリ秒、全ページの合計)。Volumioは5秒で検索を打ち切るため、それより短くする。 */
const SEARCH_TIMEOUT_MS = 4000;

/**
 * 番組表データを管理するModel層。取得したXMLをパースし、メモリ上に保存・検索する。
 * 現在放送中の番組を高速に引けるよう、直近の検索結果を`cachedProgram`にキャッシュする。
 */
export default class ProgramService {
  private readonly logger: LoggerEx;
  /** 局ID → 番組ID → 番組。 */
  private readonly programs = new Map<string, Map<string, RadikoProgramData>>();
  private readonly xmlParser = new XMLParser({
    attributeNamePrefix: '@',
    ignoreAttributes: false,
    allowBooleanAttributes: true,
  });

  private lastStation = '';
  private lastTime = '';
  private cachedProgram: RadikoProgramData | undefined;

  /**
   * @param logger ログ出力先。
   */
  constructor(logger: LoggerEx) {
    this.logger = logger;
  }

  /**
   * 指定局の現在放送中の番組を返す。直前と同じ局・同じ分であればキャッシュを返す。
   * @param station 局ID。
   */
  async getCurProgram(station: string): Promise<RadikoProgramData | undefined> {
    const currentTime = toMinutePrecision(getCurrentRadioTime());

    if (station !== this.lastStation || currentTime !== this.lastTime) {
      // TODO: TBS,YFM,MBS,NORTHWAVE,etcでヒットしない問題
      //       (常にってわけじゃなく時々なのが非常に厄介)
      const time = currentTime + '01';
      this.cachedProgram = this.#find(station, (program) => program.ft < time && program.tt > time)[0];
      if (this.cachedProgram === undefined) {
        this.logger.warn('PRG_W001', station, currentTime);
      }
      this.lastStation = station;
      this.lastTime = currentTime;
    }
    return this.cachedProgram;
  }

  /**
   * 指定局・指定放送開始時刻(`ft`)に一致する番組をDBから検索する。
   * タイムフリー再生時に、URIで指定された`ft`から番組のタイトル等を引くために使う。
   * @param station 局ID。
   * @param ft 放送開始時刻(ラジオ時間、`'yyyyMMddHHmmss'`)。
   */
  async findProgram(station: string, ft: string): Promise<RadikoProgramData | undefined> {
    return this.#find(station, (program) => program.ft === ft)[0];
  }

  /** 指定局の番組のうち、条件に合うものを返す。 */
  #find(station: string, predicate: (program: RadikoProgramData) => boolean): RadikoProgramData[] {
    return Array.from(this.programs.get(station)?.values() ?? []).filter(predicate);
  }

  /** 条件に合う番組をDBから削除する。 */
  #remove(station: string, predicate: (program: RadikoProgramData) => boolean): void {
    for (const program of this.#find(station, predicate)) {
      this.programs.get(station)?.delete(program.id);
    }
  }

  /**
   * 番組データを1件DBへ保存する。同じ`id`の番組があれば、変更(放送時間の延長やタイトルの差し替え)を反映する。
   * @param program 保存する番組データ。
   */
  putProgram(program: RadikoProgramData): void {
    const stationPrograms = this.programs.get(program.station) ?? new Map<string, RadikoProgramData>();
    stationPrograms.set(program.id, program);
    this.programs.set(program.station, stationPrograms);
  }

  /**
   * 取得した1局・1日分の番組表をDBへ反映する。放送時刻の変更などで番組表から無くなった番組は削除する
   * (残しておくと、変更後の番組と放送時間が重なって古い方が表示されることがあるため)。
   * @param station 局ID。
   * @param date 対象のラジオ日付(`'yyyyMMdd'`)。
   * @param programs その日の全番組。
   */
  private replaceDailyPrograms(station: string, date: string, programs: RadikoProgramData[]): void {
    const from = date + '000000';
    const to = addDaysToDateOnly(date, 1) + '000000';
    this.#remove(station, (program) => program.ft >= from && program.ft < to);
    for (const program of programs) {
      this.putProgram(program);
    }
    // 直前の検索結果のキャッシュにも変更を反映させる
    this.lastTime = '';
  }

  /**
   * 終了時刻が現在時刻より前の古い番組データをDBから削除する。
   */
  clearOldProgram(): void {
    // TODO: TBS,MBS消しすぎてない??
    const currentTime = toMinutePrecision(getCurrentRadioTime());
    for (const station of this.programs.keys()) {
      this.#remove(station, (program) => program.tt < currentTime);
    }
  }

  /**
   * 番組表XMLの`<progs>`要素(1局分)を変換し、DBへ反映する。
   * @param stationId 局ID。
   * @param progsElement パース済みの`<progs>`要素(1日分、または複数日分の配列)。
   * @returns 変換した全番組。
   */
  private parseAndStorePrograms(stationId: string, progsElement: any): RadikoProgramData[] {
    const allPrograms: RadikoProgramData[] = [];
    for (const block of toArray(progsElement)) {
      const progs = toArray(block?.prog);
      if (progs.length === 0) {
        continue;
      }
      // 1日の最初の番組の日付が、その日のラジオ日付になる
      const radioDate = parseRadioTime(progs[0]['@ft']).date;
      const programs = progs.map((prog): RadikoProgramData => {
        const ft = toRadioTime(prog['@ft'], radioDate);
        return {
          station: stationId,
          // 同一progId対策(TBS等の長時間番組は1時間ごとに区切られるが@idが同一のため、放送開始日時(yyyyMMddHHmm)を付加して一意にする)
          id: stationId + prog['@id'] + ft.slice(0, 12),
          ft,
          tt: toRadioTime(prog['@to'], radioDate),
          title: prog['title'],
          pfm: prog['pfm'] ?? '',
          img: prog['img'],
          info: prog['info'] ?? '',
        };
      });
      this.replaceDailyPrograms(stationId, radioDate, programs);
      allPrograms.push(...programs);
    }
    return allPrograms;
  }

  /**
   * 指定エリア群の番組表XML(`PROG_DATE_AREA_URL`)を並列(最大5並列)で取得し、DBへ格納する。
   * 全国広域局(RN1/RN2/JOAK-FM)は`JP13`のみで処理し、NHK地方局(JO**)はエリアフリー局と
   * 重複しないよう1度だけ処理することで、同一番組の多重登録を防いでいる。
   * @param areaIds 取得対象のエリアID一覧(例: `['JP13', 'JP14']`)。
   * @param stationsMap 局IDから{@link StationInfo}を引くためのマップ(所属エリア判定に使用)。
   * @param whenBoot trueの場合は起動時取得としてラジオ時間(`getCurrentRadioDate`)基準の日付を使う。
   * @returns 取得に失敗したエリアIDの一覧(呼び出し側の再試行用)。
   */
  async updatePrograms(areaIds: Array<string>, stationsMap: Map<string, StationInfo> , whenBoot: boolean): Promise<string[]> {
    // boot時は配信遅延込みのラジオ日付で，cron時(05:00ちょうどを含む)は遅延を含めない放送日で取得
    let currentDate: string;
    let bootOrCron: string;
    if (whenBoot === true) {
      currentDate = getCurrentRadioDate();
      bootOrCron = 'boot';
    } else {
      currentDate = getBroadcastDate();
      bootOrCron = 'cron';
    }
    this.logger.info('PRG_I001', bootOrCron, currentDate);

    const limit = pLimit(5);
    const doneAreaFree = new Set<string>();
    const failedAreaIds: string[] = [];

    const tasks = areaIds.map((areaId) =>
      limit(async () => {
        const url = utilFormat(PROG_DATE_AREA_URL, currentDate, areaId);
        try {
          const response = await httpClient.get(url);
          const xmlData: RadikoXMLData = this.xmlParser.parse(response.body);
          const stations = toArray(xmlData?.radiko?.stations?.station);

          for (const stationData of stations) {
            // FM802対策
            const stationId = String(stationData['@id']);
            // 広域局の多重処理をスキップ
            const station = stationsMap?.get(stationId);

            if (station === undefined) {
              // 情報がなければスキップ(nonAreaFreeでエリア外)
              continue;
            }

            if (isStationRelevantForArea(station, areaId) === false) {
              continue;
            }

            // NHK地方局(JO**)
            if (isDuplicateAreaFreeStation(station, stationId, doneAreaFree) === true) {
              continue;
            } else {
              doneAreaFree.add(stationId);
            }

            this.parseAndStorePrograms(stationId, stationData.progs);
          }
        } catch (error: any) {
          this.logger.error('PRG_E006', areaId, error);
          failedAreaIds.push(areaId);
        }
      })
    );

    await Promise.all(tasks);
    return failedAreaIds;
  }

  /**
   * 指定局・指定日付範囲(`'yyyyMMdd'`、両端含む)に該当する番組をDBから検索する。サーバーへは問い合わせない。
   * タイムフリー番組表の表示時、まずDBを優先して参照することで、閲覧のたびに毎回サーバーへ
   * 問い合わせるのを避けるために使う。DBにない日付は`getStationProgramsForDates`で個別に補う。
   * @param station 局ID。
   * @param fromDateOnly 範囲開始日(`'yyyyMMdd'`)。
   * @param toDateOnly 範囲終了日(`'yyyyMMdd'`、この日を含む)。
   */
  async findProgramsInRange(station: string, fromDateOnly: string, toDateOnly: string): Promise<RadikoProgramData[]> {
    const from = fromDateOnly + '000000';
    const to = addDaysToDateOnly(toDateOnly, 1) + '000000';
    return this.#find(station, (program) => program.ft >= from && program.ft < to);
  }

  /**
   * 指定局・指定日の番組表XML(`PROG_DAILY_STATION_URL`)を取得し、DBへ保存した上で配列として返す。
   * `findProgramsInRange`でDBに見つからなかった日付を個別に補うために使う。
   * @param stationId 局ID。
   * @param date 対象日(`'yyyyMMdd'`)。
   */
  async getStationProgramsForDate(stationId: string, date: string): Promise<RadikoProgramData[]> {
    const url = utilFormat(PROG_DAILY_STATION_URL, date, stationId);
    const programs: RadikoProgramData[] = [];
    try {
      const response = await httpClient.get(url);
      const xmlData: RadikoXMLData = this.xmlParser.parse(response.body);
      const stations = toArray(xmlData?.radiko?.stations?.station);

      for (const stationData of stations) {
        programs.push(...this.parseAndStorePrograms(stationId, stationData.progs));
      }
    } catch (error: any) {
      this.logger.error('PRG_E008', stationId, date, error);
    }
    return programs;
  }

  /**
   * 指定局について、複数日分の番組表(`getStationProgramsForDate`)を並列(最大5並列)で取得する。
   * @param stationId 局ID。
   * @param dates 対象日(`'yyyyMMdd'`)の配列。
   */
  async getStationProgramsForDates(stationId: string, dates: string[]): Promise<RadikoProgramData[]> {
    const limit = pLimit(5);
    const results = await Promise.all(
      dates.map((date) => limit(() => this.getStationProgramsForDate(stationId, date)))
    );
    return results.flat();
  }

  /**
   * 番組名・出演者などにキーワードを含む番組を、radikoの番組検索で探す。
   * 取得に失敗した場合は、それまでに見つかった番組だけを返す。
   * @param keyword 検索キーワード。
   * @param stationIds 対象の局ID。
   * @param period `'past'`なら放送が終わった番組を新しい順に、`'future'`なら放送中とこれからの番組を早い順に探す。
   * @returns 最大{@link SEARCH_ROW_LIMIT}件の番組。`'past'`では、タイムフリーで聴けない番組を除く。
   */
  async searchPrograms(keyword: string, stationIds: string[], period: 'past' | 'future'): Promise<RadikoProgramData[]> {
    if (stationIds.length === 0) {
      return [];
    }
    const found: RadikoSearchProgram[] = [];
    const deadline = performance.now() + SEARCH_TIMEOUT_MS;
    try {
      for (let page = 0; page < SEARCH_MAX_PAGES && found.length < SEARCH_ROW_LIMIT; page++) {
        const params = new URLSearchParams({ key: keyword, filter: period, row_limit: String(SEARCH_ROW_LIMIT), page_idx: String(page) });
        stationIds.forEach((stationId) => params.append('station_id', stationId));
        const response = await httpClient.get(`${PROG_SEARCH_URL}?${params}`, { responseType: 'json', timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())) });
        const rows = (response.body as RadikoSearchResponse).data ?? [];
        found.push(...rows.filter((row) => period === 'future' || row.ts_in_ng !== 2 || row.ts_out_ng !== 2));
        if (rows.length < SEARCH_ROW_LIMIT) {
          break;
        }
      }
    } catch (error: any) {
      this.logger.error('PRG_E009', error);
    }
    return found.slice(0, SEARCH_ROW_LIMIT).map((row) => {
      const ft = toRadioTime(row.start_time.replace(/\D/g, ''), row.program_date);
      return {
        station: row.station_id,
        id: row.station_id + ft,
        ft,
        tt: toRadioTime(row.end_time.replace(/\D/g, ''), row.program_date),
        title: row.title,
        pfm: row.performer,
        img: row.img,
        info: '',
      };
    });
  }

  /**
   * お気に入りに登録した番組について、同じ局・同じ番組名で、登録した回より新しい放送回のうち最新のものを返す。
   * @param program 登録した番組。
   */
  async findLatestEpisode(program: RadikoProgramData): Promise<RadikoProgramData | undefined> {
    const episodes = await this.searchPrograms(program.title, [program.station], 'past');
    return episodes.find((episode) => episode.title === program.title && episode.ft > program.ft);
  }

  /**
   * DB内の全番組データを返す(デバッグ/確認用エンドポイント`/radiko/all/stations`向け)。
   */
  allData(): RadikoProgramData[] {
    return Array.from(this.programs.values(), (stationPrograms) => Array.from(stationPrograms.values())).flat();
  }
}
