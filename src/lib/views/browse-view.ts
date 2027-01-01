import type { BrowseItem, BrowseList, BrowseResult } from '@/models/browse-result-model';
import type { RadikoProgramData } from '@/models/radiko-program-model';
import type { StationInfo } from '@/models/station-model';
import type { TimeFreeQuery } from '@/models/time-free-query-model';
import type { TrackMeta } from '@/models/track-meta-model';
import { messageCatalog } from '@/utils/message-catalog';
import {
  formatTimeString, formatHourMinute, getTimeSpan, parseRadioTime, getProgramTimeStatus, formatDateOnly, addDaysToDateOnly,
  formatRadioTimeRange, formatRadioTimeRangeTimeOnly,
} from '@/utils/radio-time';

const DEFAULT_ALBUMART = '/albumart?sourceicon=music_service/jp_radio/assets/images/app_radiko.svg';
/** 全国ネット局(JOAK-FM/RN1/RN2など)の地域名。radikoの局一覧の値。 */
const NATIONWIDE_REGION_NAME = '全国';

/** 表示内容を左右する、設定画面の値。 */
export interface BrowseViewSettings {
  /** ライブ局選択時の動作('type1'=直接再生、'type2'=番組情報モーダル)。 */
  liveBrowseMode: string;
  /** タイムフリー番組選択時の動作(値は同上)。 */
  timeFreeBrowseMode: string;
  /** 番組表示用の日時フォーマット(`'<日付書式> <開始時刻書式>-<終了時刻書式>'`)。 */
  timeFormat: string;
  /** アルバムアート取得方式('type1'=バナー, 'type2'=局ロゴ, 'type3'=番組画像)。 */
  albumartType: string;
}

/** 一覧に表示する局。`program`は放送中の番組(不明ならundefined)。 */
export interface StationEntry {
  stationId: string;
  stationInfo: StationInfo;
  program?: RadikoProgramData;
}

/** 一覧に表示するタイムフリー番組。`program`は番組情報(取得できなければundefined)。 */
export interface ProgramEntry extends StationEntry {
  query: TimeFreeQuery;
}

/** 途中まで聴いたタイムフリー番組。 */
export interface ResumeEntry extends ProgramEntry {
  /** 番組の頭からの再生位置(秒)。 */
  positionSec: number;
}

/** 番組表の表示対象。日付は`'yyyyMMdd'`。 */
export interface TimetableData {
  stationId: string;
  stationInfo: StationInfo | undefined;
  programs: RadikoProgramData[];
  fromDate: string;
  toDate: string;
  today: string;
  currentRadioTime: string;
}

/**
 * Volumioに渡すBrowse画面・再生画面の表示データを組み立てるView。
 * 渡されたデータを整形するだけで、番組情報の取得や再生の制御は行わない。
 */
export default class BrowseView {
  /**
   * @param serviceName 各項目の`service`に設定するサービス名。
   * @param port 再生用URIに使う内部サーバーのポート番号。
   * @param settings 設定画面の値。
   */
  constructor(private readonly serviceName: string, private port: number, private settings: BrowseViewSettings) { }

  /**
   * 内部サーバーのポート変更を、以降に組み立てるURIへ反映する。
   */
  updatePort(port: number): void {
    this.port = port;
  }

  /**
   * 設定画面の変更を再起動無しで反映する。
   * @param changed 変更された設定だけを含むオブジェクト。
   */
  updateSettings(changed: Partial<BrowseViewSettings>): void {
    this.settings = { ...this.settings, ...changed };
  }

  /**
   * 再生用URIを組み立てる。
   * @param stationId 局ID。
   * @param query 指定するとタイムフリー、指定しなければライブのURIになる。
   */
  buildPlayUri(stationId: string, query?: TimeFreeQuery): string {
    const liveUri = `http://localhost:${this.port}/radiko/play/${stationId}`;
    return query !== undefined ? `${liveUri}?ft=${query.ft}&to=${query.to}` : liveUri;
  }

  /**
   * ライブ再生の曲情報を組み立てる。
   * @param stationName 表示する局名。
   * @param stationInfo 局情報(画像の選択に使う)。
   * @param program 放送中の番組。不明なら局名だけを表示する。
   */
  liveTrackMeta(stationName: string, stationInfo: StationInfo | undefined, program: RadikoProgramData | undefined): TrackMeta {
    const statusLabel = messageCatalog.get('PLAYBACK_STATUS_LIVE');
    return {
      title: program?.title ?? '',
      album: this.#formatPerformer(program?.pfm),
      // 放送中で日付は自明なため、時刻だけを表示する
      artist: program !== undefined
        ? `${stationName} - ${formatRadioTimeRangeTimeOnly(program.ft, program.tt, this.settings.timeFormat)} ${statusLabel}`
        : `${stationName} ${statusLabel}`,
      albumart: this.#selectAlbumart(stationInfo, program?.img),
    };
  }

  /**
   * タイムフリー再生の曲情報を組み立てる。番組情報が無くても、放送時間だけは表示できるようにする。
   * @param stationInfo 局情報。
   * @param query 番組の放送区間。
   * @param program 番組情報。取得できなければタイトル等は空になる。
   */
  timeFreeTrackMeta(stationInfo: StationInfo, query: TimeFreeQuery, program: RadikoProgramData | undefined): TrackMeta {
    const timeRange = formatRadioTimeRange(query.ft, query.to, this.settings.timeFormat);
    return {
      title: program?.title ?? '',
      album: this.#formatPerformer(program?.pfm),
      artist: `${stationInfo.name} - ${timeRange} ${messageCatalog.get('PLAYBACK_STATUS_TIMEFREE')}`,
      albumart: this.#selectAlbumart(stationInfo, program?.img),
    };
  }

  /**
   * ルートメニュー。
   */
  rootMenu(): BrowseResult {
    const buildItem = (type: BrowseItem['type'], titleId: string, icon: string, uri: string): BrowseItem => ({
      service: this.serviceName, type, title: messageCatalog.get(titleId), icon: `fa ${icon}`, uri,
    });
    return this.#buildResult('radiko', [{
      title: messageCatalog.get('APP_TITLE'),
      availableListViews: ['grid', 'list'],
      items: [
        buildItem('radio-category', 'BROWSE_LABEL_LIVE', 'fa-microphone', 'radiko/live'),
        buildItem('radio-favourites', 'BROWSE_LABEL_LIVE_FAVOURITES', 'fa-heart', 'radiko/live/favourites'),
        buildItem('radio-category', 'BROWSE_LABEL_TIMEFREE', 'fa-clock-o', 'radiko/timefree'),
        buildItem('radio-category', 'BROWSE_LABEL_TIMEFREE_TODAY', 'fa-calendar-check-o', 'radiko/timefree_today'),
        buildItem('radio-category', 'BROWSE_LABEL_RESUME', 'fa-history', 'radiko/resume'),
        buildItem('radio-favourites', 'BROWSE_LABEL_TIMEFREE_FAVOURITES', 'fa-heartbeat', 'radiko/timefree/favourites'),
      ],
    }]);
  }

  /**
   * ライブの局一覧(地域名ごとにグループ化)。
   * @param stations 表示する局。局一覧を未取得ならnull。
   */
  liveStations(stations: StationEntry[] | null): BrowseResult {
    if (stations === null) {
      return this.#buildResult('radiko/live', [this.#buildLiveList([])]);
    }
    const lists = this.#groupByRegion(stations, (station) => this.#buildLiveItem(station));
    // 全国広域局は地域別一覧の最後に表示する
    lists.sort((a, b) => Number(a.title === NATIONWIDE_REGION_NAME) - Number(b.title === NATIONWIDE_REGION_NAME));
    return this.#buildResult('radiko/live', lists);
  }

  /**
   * 局名検索の結果。該当が無ければ空配列。
   * @param stations 検索に一致した局。
   */
  searchResult(stations: StationEntry[]): BrowseList[] {
    return stations.length > 0 ? [this.#buildLiveList(stations.map((station) => this.#buildLiveItem(station)))] : [];
  }

  /**
   * 番組検索の結果。該当が無い種類の一覧は含めない。
   * @param upcoming 放送中とこれからの番組。
   * @param past タイムフリーで聴ける番組。
   * @param currentRadioTime 現在のラジオ時間。
   */
  programSearchResult(upcoming: ProgramEntry[], past: ProgramEntry[], currentRadioTime: string): BrowseList[] {
    const buildList = (titleId: string, programs: ProgramEntry[]): BrowseList => ({
      title: messageCatalog.get(titleId),
      availableListViews: ['list'],
      items: programs.map((program) => this.#buildDatedProgramItem(program, currentRadioTime)),
    });
    return [
      buildList('BROWSE_TITLE_SEARCH_UPCOMING', upcoming),
      buildList('BROWSE_TITLE_SEARCH_TIMEFREE', past),
    ].filter((list) => list.items.length > 0);
  }

  /**
   * 途中まで聴いた番組の一覧。どこまで聴いたかを局名に添える。
   * @param programs 最後に聴いた順の番組。
   * @param currentRadioTime 現在のラジオ時間。
   */
  resumePrograms(programs: ResumeEntry[], currentRadioTime: string): BrowseResult {
    return this.#buildResult('radiko/resume', [{
      title: messageCatalog.get('BROWSE_LABEL_RESUME'),
      availableListViews: ['list'],
      items: programs.map((program) => {
        const item = this.#buildDatedProgramItem(program, currentRadioTime);
        const position = messageCatalog.get(
          'BROWSE_RESUME_POSITION', Math.floor(program.positionSec / 60), Math.round((item.duration ?? 0) / 60),
        );
        return { ...item, artist: `${item.artist} - ${position}` };
      }),
    }]);
  }

  /**
   * タイムフリーの局一覧。選択すると番組表に遷移する。
   * @param stations 表示する局。局一覧を未取得ならnull。
   * @param mode `'today'`なら、遷移先を当日分だけの番組表にする。
   */
  timeFreeStations(stations: StationEntry[] | null, mode: 'normal' | 'today'): BrowseResult {
    const uri = mode === 'today' ? 'radiko/timefree_today' : 'radiko/timefree';
    if (stations === null) {
      return this.#buildResult(uri, [{
        title: messageCatalog.get('BROWSE_LABEL_TIMEFREE'), availableListViews: ['grid', 'list'], items: [],
      }]);
    }
    const page = mode === 'today' ? 'timetable_today' : 'timetable';
    return this.#buildResult(uri, this.#groupByRegion(stations, (station) => this.#buildTimetableLinkItem(station, page)));
  }

  /**
   * ライブのお気に入り局一覧。
   * @param stations お気に入り登録された局。
   */
  liveFavourites(stations: StationEntry[]): BrowseResult {
    return this.#buildResult('radiko/live/favourites', [{
      title: messageCatalog.get('BROWSE_LABEL_LIVE_FAVOURITES'),
      availableListViews: ['grid', 'list'],
      items: this.#sortByText(stations.map((station) => ({ ...this.#buildLivePlayItem(station), favourite: true })), 'artist'),
    }]);
  }

  /**
   * タイムフリーのお気に入り一覧(局=番組表への入口と、個別の番組)。
   * @param stations お気に入り登録された局。
   * @param programs お気に入り登録された番組。
   * @param latestEpisodes 登録した番組の、登録した回より新しい放送回。
   * @param currentRadioTime 現在のラジオ時間。
   */
  timeFreeFavourites(
    stations: StationEntry[], programs: ProgramEntry[], latestEpisodes: ProgramEntry[], currentRadioTime: string,
  ): BrowseResult {
    const programItems = programs.map((program): BrowseItem => ({
      ...this.#buildDatedProgramItem(program, currentRadioTime),
      favourite: true,
    }));
    return this.#buildResult('radiko/timefree/favourites', [
      {
        title: messageCatalog.get('BROWSE_TITLE_FAVOURITES_STATION'),
        availableListViews: ['grid', 'list'],
        items: this.#sortByText(stations.map((station) => ({ ...this.#buildTimetableLinkItem(station, 'timetable'), favourite: true })), 'artist'),
      },
      {
        title: messageCatalog.get('BROWSE_TITLE_FAVOURITES_TIMEFREE'),
        availableListViews: ['list'],
        items: this.#sortByText(programItems, 'time'),
      },
      ...(latestEpisodes.length > 0 ? [{
        title: messageCatalog.get('BROWSE_TITLE_FAVOURITES_LATEST'),
        availableListViews: ['list'],
        items: this.#sortByText(latestEpisodes.map((program) => this.#buildDatedProgramItem(program, currentRadioTime)), 'time').reverse(),
      }] : []),
    ]);
  }

  /**
   * 1局分の番組表(日付ごとにグループ化し、先頭と末尾に日送りを付ける)。
   * @param data 表示対象の局・期間・番組。
   */
  timetable({ stationId, stationInfo, programs, fromDate, toDate, today, currentRadioTime }: TimetableData): BrowseResult {
    const stationName = stationInfo?.name ?? stationId;
    const dayLists: BrowseList[] = [];
    for (let date = fromDate; date <= toDate; date = addDaysToDateOnly(date, 1)) {
      const items = programs
        .filter((program) => parseRadioTime(program.ft).date === date)
        .sort((a, b) => (a.ft < b.ft ? -1 : 1))
        .map((program) => this.#buildProgramItem(
          stationId, stationInfo, stationName, { ft: program.ft, to: program.tt }, program, currentRadioTime, false,
        ));
      let title = formatDateOnly(date, messageCatalog.get('BROWSE_DATE_FORMAT'), messageCatalog.get('BROWSE_WEEKDAYS').split(','));
      if (date === today) {
        title += messageCatalog.get('BROWSE_BUTTON_TODAY');
      }
      dayLists.push({ title, availableListViews: ['list'], items });
    }

    const buildNavItem = (titleId: string, from: string, fromOffset: number, to: string, toOffset: number): BrowseItem => ({
      service: this.serviceName,
      type: 'item-no-menu',
      title: messageCatalog.get(titleId),
      uri: `radiko/timetable/${stationId}?ft=${addDaysToDateOnly(from, fromOffset)}&to=${addDaysToDateOnly(to, toOffset)}`,
    });
    return this.#buildResult(`radiko/timetable/${stationId}`, [
      {
        title: '<<',
        availableListViews: ['list'],
        items: [
          buildNavItem('BROWSE_BUTTON_PREV_WEEK', fromDate, -7, toDate, -7),
          buildNavItem('BROWSE_BUTTON_PREV_DAY', fromDate, -1, fromDate, -1),
        ],
      },
      ...dayLists,
      {
        title: '>>',
        availableListViews: ['list'],
        items: [
          buildNavItem('BROWSE_BUTTON_NEXT_DAY', toDate, 1, toDate, 1),
          buildNavItem('BROWSE_BUTTON_NEXT_WEEK', fromDate, 7, toDate, 7),
        ],
      },
    ]);
  }

  #buildResult(uri: string, lists: BrowseList[]): BrowseResult {
    return { navigation: { lists }, uri };
  }

  #buildLiveList(items: BrowseItem[]): BrowseList {
    return { title: messageCatalog.get('BROWSE_LABEL_LIVE'), availableListViews: ['grid', 'list'], items };
  }

  /**
   * 局を地域名ごとのリストにまとめる。地域の並びは最初に現れた順。
   */
  #groupByRegion(stations: StationEntry[], buildItem: (station: StationEntry) => BrowseItem): BrowseList[] {
    const grouped = new Map<string, BrowseItem[]>();
    for (const station of stations) {
      const region = station.stationInfo.regionName || messageCatalog.get('BROWSE_REGION_OTHER');
      const items = grouped.get(region) ?? [];
      items.push(buildItem(station));
      grouped.set(region, items);
    }
    return Array.from(grouped, ([title, items]) => ({ title, availableListViews: ['grid', 'list'], items }));
  }

  #sortByText(items: BrowseItem[], key: 'artist' | 'time'): BrowseItem[] {
    return items.sort((a, b) => (a[key] ?? '').localeCompare(b[key] ?? ''));
  }

  /** ライブ局の項目。設定に応じて、直接再生ではなく番組情報モーダルを経由させる。 */
  #buildLiveItem(station: StationEntry): BrowseItem {
    const item = this.#buildLivePlayItem(station);
    if (this.settings.liveBrowseMode === 'type2') {
      item.type = 'radio-category';
      item.uri = `radiko/proginfo/${station.stationId}`;
    }
    return item;
  }

  /** 選択すると直接再生するライブ局の項目。 */
  #buildLivePlayItem({ stationId, stationInfo, program }: StationEntry): BrowseItem {
    return {
      // explodeUriを呼び出す先のサービス名
      service: this.serviceName,
      type: 'song',
      ...this.liveTrackMeta(stationInfo.name, stationInfo, program),
      uri: this.buildPlayUri(stationId),
      samplerate: '',
      bitdepth: 0,
      channels: 0,
    };
  }

  /** 選択すると番組表に遷移する局の項目。 */
  #buildTimetableLinkItem({ stationId, stationInfo }: StationEntry, page: 'timetable' | 'timetable_today'): BrowseItem {
    return {
      service: this.serviceName,
      type: 'radio-category',
      title: stationInfo.name,
      artist: `${stationInfo.areaKanji || stationInfo.areaName} / ${stationInfo.name}`,
      albumart: this.#selectAlbumart(stationInfo, undefined),
      uri: `radiko/${page}/${stationId}`,
      samplerate: '',
      bitdepth: 0,
      channels: 0,
    };
  }

  /** 複数の日付や局が混在する一覧に表示する、日付付きの番組の項目。 */
  #buildDatedProgramItem({ stationId, stationInfo, program, query }: ProgramEntry, currentRadioTime: string): BrowseItem {
    return this.#buildProgramItem(stationId, stationInfo, stationInfo.name, query, program, currentRadioTime, true);
  }

  /**
   * タイムフリー番組の項目。タイトルに放送状態のアイコン(★放送中/⬜︎配信前/▷再生可能)と時刻を付ける。
   * @param showDate trueならタイトルに日付も含める(複数の日付が混在する一覧用)。
   */
  #buildProgramItem(
    stationId: string, stationInfo: StationInfo | undefined, stationName: string, query: TimeFreeQuery,
    program: RadikoProgramData | undefined, currentRadioTime: string, showDate: boolean,
  ): BrowseItem {
    const status = getProgramTimeStatus(query.ft, query.to, currentRadioTime);
    const icon = status === 'live' ? '★' : status === 'future' ? '⬜︎' : '▷';
    const dateLabel = showDate === true ? `${formatDateOnly(parseRadioTime(query.ft).date, 'M/d')} ` : '';
    const item: BrowseItem = {
      service: this.serviceName,
      type: 'song',
      title: `${icon} ${dateLabel}${formatHourMinute(query.ft)}-${formatHourMinute(query.to)} ${program?.title ?? '?'}`,
      album: this.#formatPerformer(program?.pfm),
      artist: stationName,
      albumart: this.#selectAlbumart(stationInfo, program?.img),
      uri: this.buildPlayUri(stationId, query),
      time: query.ft,
      duration: getTimeSpan(formatTimeString(query.ft), formatTimeString(query.to)),
      samplerate: '',
      bitdepth: 0,
      channels: 0,
    };
    if (this.settings.timeFreeBrowseMode === 'type2') {
      // 直接再生ではなく番組情報モーダルを経由させる
      item.type = 'radio-category';
      item.uri = `radiko/proginfo/${stationId}?ft=${query.ft}&to=${query.to}`;
    }
    return item;
  }

  /**
   * 出演者名が無い番組では半角スペースを返す。空文字列だと、その項目だけ表示行が詰まって見えるため。
   */
  #formatPerformer(pfm: string | undefined): string {
    return pfm !== undefined && pfm !== '' ? pfm : ' ';
  }

  /**
   * 設定(`albumartType`)に応じて画像を選ぶ。該当する画像が無ければ既定のアイコンを返す。
   */
  #selectAlbumart(stationInfo: StationInfo | undefined, programImage: string | undefined): string {
    let result: string | undefined;
    switch (this.settings.albumartType) {
      case 'type2':
        result = stationInfo?.logoUrl;
        break;
      case 'type3':
        result = programImage || stationInfo?.logoUrl;
        break;
      case 'type1':
      default:
        result = stationInfo?.bannerUrl;
        break;
    }
    return result || DEFAULT_ALBUMART;
  }
}
