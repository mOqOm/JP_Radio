import type { PlaybackPosition } from '@/models/playback-position-model';
import type { TimeFreeQuery } from '@/models/time-free-query-model';
import { readJsonFile, writeJsonFile } from '@/utils/json-file';
import { addDaysToDateOnly, formatTimeString, getCurrentRadioDate, getTimeSpan, parseRadioTime } from '@/utils/radio-time';

/** 覚えておく番組の数。超えた分は、最後に聴いたのが古いものから捨てる。 */
const MAX_ENTRIES = 20;
/** 放送からこの日数を過ぎた番組は、タイムフリーで聴けないため捨てる。 */
const MAX_AGE_DAYS = 30;
/** 番組の終わりまでの残りがこの秒数以下なら、聴き終えたとみなす。 */
const END_MARGIN_SEC = 30;
/** 再生中に保存する間隔(ミリ秒)。SDカードへの書き込みを減らすため、毎回は保存しない。 */
const SAVE_INTERVAL_MSEC = 60 * 1000;

function isPlaybackPosition(value: any): value is PlaybackPosition {
  return typeof value?.station === 'string' && /^\d{14}$/.test(value.ft) === true && /^\d{14}$/.test(value.to) === true
    && Number.isFinite(value.positionSec) === true;
}

/**
 * 途中まで聴いたタイムフリー番組の再生位置を覚えておくModel層。再起動しても残るよう、ファイルに保存する。
 */
export default class PlaybackHistoryService {
  /** 最後に聴いたものが先頭。 */
  private entries: PlaybackPosition[] = [];
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * @param filePath 保存先の絶対パス。nullならメモリ上だけに保持する。
   * @param onSaveError 保存に失敗した時の通知先。
   */
  constructor(private readonly filePath: string | null, private readonly onSaveError: (error: any) => void) {
    const saved = filePath !== null ? readJsonFile(filePath) : undefined;
    if (Array.isArray(saved) === true) {
      this.entries = (saved as unknown[]).filter(isPlaybackPosition).slice(0, MAX_ENTRIES);
    }
  }

  /**
   * 続きから聴ける番組を、最後に聴いた順に返す。
   */
  list(): PlaybackPosition[] {
    const oldestDate = addDaysToDateOnly(getCurrentRadioDate(), -MAX_AGE_DAYS);
    return this.entries.filter((entry) => parseRadioTime(entry.ft).date >= oldestDate);
  }

  /**
   * 指定した番組を途中から再生する位置(番組の頭からの秒数)を返す。続きが無ければ0。
   */
  findPosition(station: string, query: TimeFreeQuery): number {
    return this.entries.find((entry) => this.#isSameProgram(entry, station, query))?.positionSec ?? 0;
  }

  /**
   * 再生位置を記録する。終わり近くまで聴いた番組は、続きが無いため取り除く。
   */
  record(position: PlaybackPosition): void {
    if (position.positionSec <= 0) {
      return;
    }
    this.entries = this.entries.filter((entry) => this.#isSameProgram(entry, position.station, position) === false);
    const length = getTimeSpan(formatTimeString(position.ft), formatTimeString(position.to));
    if (position.positionSec < length - END_MARGIN_SEC) {
      this.entries = [{ ...position }, ...this.entries].slice(0, MAX_ENTRIES);
    }
    this.saveTimer ??= setTimeout(() => this.flush(), SAVE_INTERVAL_MSEC);
  }

  /**
   * まだ保存していない変更があれば、すぐに保存する。
   */
  flush(): void {
    if (this.saveTimer === null) {
      return;
    }
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.filePath === null) {
      return;
    }
    try {
      writeJsonFile(this.filePath, this.list());
    } catch (error: any) {
      this.onSaveError(error);
    }
  }

  #isSameProgram(entry: PlaybackPosition, station: string, query: TimeFreeQuery): boolean {
    return entry.station === station && entry.ft === query.ft && entry.to === query.to;
  }
}
