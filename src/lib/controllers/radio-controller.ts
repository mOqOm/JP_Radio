import type { Server, ServerResponse } from 'http';
import cron from 'node-cron';
import pLimit from 'p-limit';
import ProgramService from '@/services/program-service';
import RadikoService from '@/services/radiko-service';
import BrowseView from '@/views/browse-view';
import type { ProgramEntry, StationEntry } from '@/views/browse-view';
import PlaybackHistoryService from '@/services/playback-history-service';
import StreamSession from '@/services/stream-session-service';
import type { BrowseList, BrowseResult } from '@/models/browse-result-model';
import type { StationInfo } from '@/models/station-model';
import type { LoginAccount } from '@/models/auth-model';
import type { RadikoProgramData } from '@/models/radiko-program-model';
import type { TrackMeta } from '@/models/track-meta-model';
import type { TimeFreeQuery } from '@/models/time-free-query-model';
import type { PlaybackPosition } from '@/models/playback-position-model';
import type { ProgInfoData } from '@/models/prog-info-model';

import {
  getRadioDelay, getCurrentHourMinute, getCurrentRadioTime, getCurrentRadioDate, formatTimeString,
  getTimeSpan, fromRadioTime, addSecondsToTimeString, parseRadioTime, addDaysToDateOnly,
} from '@/utils/radio-time';
import HttpRouter, { sendBody } from '@/utils/http-router';
import { resolveAreaIds, resolveAreaFilter } from '@/logic/area-resolver';
import { NATIONWIDE_AREA_ID } from '@/consts/area-name';
import { messageCatalog } from '@/utils/message-catalog';
import type { LoggerEx } from '@/utils/logger';

/** 起動時の初期化に失敗した際の再試行間隔(msec)。初回の値から倍々に延ばし、上限に達したら以降はその間隔で続ける。 */
const INIT_RETRY_BASE_MSEC = 5 * 1000;
const INIT_RETRY_MAX_MSEC = 5 * 60 * 1000;
/** 番組表の取得に失敗したエリアの再試行間隔(msec)。延ばし方は上と同じ。 */
const PROGRAM_RETRY_BASE_MSEC = 60 * 1000;
const PROGRAM_RETRY_MAX_MSEC = 30 * 60 * 1000;
/** 番組表を定期更新する時刻(日本時間、HHmm)。 */
const PROGRAM_UPDATE_TIMES = ['0500', '1100', '1700', '2300'];
/** 再生開始から曲情報をVolumioへ反映するまでの待ち時間(msec)。 */
const FIRST_STATE_PUSH_DELAY_MSEC = 3000;

/** 会員種別の表示名を返す。知らない種別なら、radikoが返した名前をそのまま使う。 */
function getMemberLabel(memberType: string): string {
  switch (memberType.toLowerCase()) {
    case 'free':
      return messageCatalog.get('ACCOUNT_MEMBER_FREE');
    case 'areafree':
      return messageCatalog.get('ACCOUNT_MEMBER_AREAFREE');
    default:
      return memberType;
  }
}

/**
 * RadikoストリーミングのためのExpress HTTPサーバ兼コントローラ。
 * {@link RadikoService}(Model)から局一覧・番組データを取得してVolumioのBrowse/再生用データに変換し、
 * `/radiko/play/:stationID`へのリクエストごとに{@link StreamSession}でffmpegストリームを開始する。
 */
export default class RadioController {
  private readonly app: HttpRouter;
  private server: Server | null = null;
  /** ポート変更前のサーバー。受信中のffmpegが使い終えるまで残す(キーはポート番号)。 */
  private readonly drainingServers = new Map<number, Server>();
  /** 再生中(ffmpegからMPDへ中継中)のレスポンス。 */
  private readonly activeStreams = new Set<ServerResponse>();
  private readonly programUpdateTask: ReturnType<typeof cron.schedule>;
  private liveStateUpdateTask: ReturnType<typeof cron.schedule>;
  private port: number;
  private readonly logger: LoggerEx;
  private loginAccount: LoginAccount | null;
  private readonly commandRouter: any;
  private programService: ProgramService | null = null;
  private radikoService: RadikoService | null = null;
  private currentStationId: string = '';
  private liveStateRefreshCountdown: number = 0;
  /**
   * ライブ再生中として最後に反映した番組(局・開始時刻・長さ)。Volumioの`stateMachine`側は`consumeUpdateService('mpd')`により
   * mpd自身の生ストリームポーリングで不定期に上書きされ信頼できないため、`seek()`での過去/未来判定は
   * こちらから都度計算した位置({@link getLiveSeekMsec})を参照する(v3.1.xの`playing.lastpos`相当)。
   * `startedAtMsec`は`Date.now()`基準の番組開始時刻(配信遅延込み)。
   */
  private liveProgram: { station: string; startedAtMsec: number; durationMsec: number } | null = null;
  private initRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** ライブの曲情報を定期更新しているかどうか。 */
  private liveTracking = false;
  /** アカウントの切り替えの通し番号。途中で別のアカウントに変更された場合に、古い切り替えを打ち切るために使う。 */
  private accountSwitchId = 0;
  /** アカウントの切り替え中(再試行の待ち時間を含む)かどうか。 */
  private accountSwitching = false;
  private accountRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private programRetryTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly serviceName: string;
  /** 表示データの組み立て。 */
  private readonly browseView: BrowseView;
  // 以下は設定画面から再起動無しで変更を反映できるよう、あえてreadonlyにしていない
  // (詳細は末尾のupdate*系メソッド群を参照)。
  private radikoAreaIds: string[];
  private tempo: number;
  /** タイムフリー番組表のページングのデフォルト範囲(過去方向、日数)。 */
  private programPeriodFrom: number;
  /** タイムフリー番組表のページングのデフォルト範囲(未来方向、日数)。 */
  private programPeriodTo: number;

  /** タイムフリー再生の途中再開用の進捗(局・番組・再生位置)。同じ番組を選び直した時だけ使う。 */
  private timeFreeProgress: PlaybackPosition | null = null;
  private readonly playbackHistory: PlaybackHistoryService;
  private timeFreeProgressTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * 再生中のタイムフリーの速度倍率。Volumioの再生位置・長さは実際の経過時間で扱う(mpdが1秒ごとに進めるため)ので、
   * 番組内の位置との換算に使う(例: 2.0倍なら60分番組の長さは30分、再生位置10分は番組内の20分)。
   */
  private timeFreeTempo = 1;
  /** タイムフリーの配信を受信し終え、MPDがバッファ分を再生している段階かどうか。 */
  private timeFreeStreamCompleted = false;

  /**
   * @param port `/radiko/play/...`等のURI生成に使う自身のリッスンポート番号。
   * @param logger ログ出力先。
   * @param loginAccount Radikoプレミアム会員としてログインする場合のアカウント情報。未指定ならログインしない。
   * @param commandRouter Volumioコアのコマンドルータ。
   * @param serviceName BrowseItemの`service`に設定するサービス名。
   * @param liveBrowseMode ライブ局選択時の動作('type1'=直接再生、'type2'=番組情報モーダル)。
   * @param timeFreeBrowseMode タイムフリー番組選択時の動作('type1'=直接再生、'type2'=番組情報モーダル)。
   * @param radikoAreaIds エリアフリー会員が設定画面で選択した、番組表取得対象のエリアID一覧。
   * @param tempo タイムフリー再生の速度倍率。
   * @param programPeriodFrom タイムフリー番組表のページングのデフォルト範囲(過去方向、日数)。
   * @param programPeriodTo タイムフリー番組表のページングのデフォルト範囲(未来方向、日数)。
   * @param timeFormat 番組表示用の日時フォーマット。
   * @param albumartType アルバムアート取得方式。
   * @param historyPath 途中まで聴いた番組の再生位置の保存先。nullなら保存しない(再起動すると消える)。
   */
  constructor(port = 0, logger: LoggerEx, loginAccount: LoginAccount | null = null, commandRouter: any, serviceName: string, liveBrowseMode = 'type1', timeFreeBrowseMode = 'type1', radikoAreaIds: string[] = [], tempo = 1, programPeriodFrom = 7, programPeriodTo = 7, timeFormat = 'yyyy/MM/dd HH:mm-HH:mm', albumartType = 'type3', historyPath: string | null = null) {
    this.app = new HttpRouter((error) => this.logger.error('RCT_E010', error));
    this.port = port;
    this.logger = logger;
    this.loginAccount = loginAccount;
    this.commandRouter = commandRouter;
    this.serviceName = serviceName;
    this.browseView = new BrowseView(serviceName, port, { liveBrowseMode, timeFreeBrowseMode, timeFormat, albumartType });
    this.playbackHistory = new PlaybackHistoryService(historyPath, (error) => this.logger.error('RCT_E011', error));
    this.radikoAreaIds = radikoAreaIds;
    this.tempo = tempo;
    this.programPeriodFrom = programPeriodFrom;
    this.programPeriodTo = programPeriodTo;

    // 番組表データ更新（6h間隔）。cronは本体のタイムゾーンで動くため、30分ごとに日本時間を確認する
    this.programUpdateTask = cron.schedule('0,30 * * * *', () => {
      if (PROGRAM_UPDATE_TIMES.includes(getCurrentHourMinute()) === true) {
        void this.#updatePrograms();
      }
    }, {
      scheduled: false
    });
    this.liveStateUpdateTask = this.#createLiveStateUpdateTask();

    this.#setupRoutes();
  }

  /** 再生画面を更新するタスクを作る（60s間隔;getCurrentRadioTimeに対して1sずらし）。 */
  #createLiveStateUpdateTask(): ReturnType<typeof cron.schedule> {
    return cron.schedule(`${(getRadioDelay() + 1) % 60} * * * * *`, this.#pushSongState.bind(this), {
      scheduled: false
    });
  }

  /**
   * ネットワーク遅延の変更を、再生画面の更新タイミングに再起動無しで反映する。
   */
  updateNetworkDelay(): void {
    this.liveStateUpdateTask.stop();
    this.liveStateUpdateTask = this.#createLiveStateUpdateTask();
    if (this.liveTracking === true) {
      this.liveStateUpdateTask.start();
    }
  }

  /** 内部サーバーが待ち受けているかどうか。ポートの競合で起動に失敗した場合はfalse。 */
  get isListening(): boolean {
    return this.server?.listening === true;
  }

  /**
   * サービスポートを再起動無しで変更する。新しいポートで待ち受けできてから切り替えるため、失敗しても今のポートで動き続ける。
   * 再生中のffmpegは元のポートからプレイリストを取得し続けるので、元のポートは再生が終わってから閉じる。
   * @param port 新しいポート番号。使用中で待ち受けできない場合や、待つ間に停止された場合は例外になる。
   */
  async changePort(port: number): Promise<void> {
    const oldServer = this.server;
    const oldPort = this.port;
    if (oldServer === null || port === oldPort) {
      return;
    }
    let newServer = this.drainingServers.get(port);
    if (newServer === undefined) {
      newServer = await this.#listen(port);
      if (this.server !== oldServer) {
        newServer.close();
        throw new Error('Stopped or changed while waiting');
      }
    }
    this.drainingServers.delete(port);
    this.server = newServer;
    this.port = port;
    this.browseView.updatePort(port);
    this.radikoService?.updatePort(port);
    this.logger.info('RCT_I010', port);

    this.drainingServers.set(oldPort, oldServer);
    this.#closeDrainedServers();
  }

  /** 再生中のものが無ければ、ポート変更前のサーバーを閉じる。 */
  #closeDrainedServers(): void {
    if (this.activeStreams.size === 0) {
      this.drainingServers.forEach((server) => server.close());
      this.drainingServers.clear();
    }
  }

  async #listen(port: number): Promise<Server> {
    let server!: Server;
    await new Promise<void>((resolve, reject) => {
      server = this.app.listen(port, '127.0.0.1', resolve);
      server.on('error', reject);
    });
    return server;
  }

  /**
   * ラジコのアカウントを再起動無しで変更し、結果を通知する。新しいアカウントで局一覧を取得できるまでは、
   * 今のアカウントと局一覧のまま動き続ける。通信に失敗した場合は、間隔を延ばしながら再試行する。
   * @param loginAccount 新しいアカウント。nullなら未ログインにする。
   */
  async updateLoginAccount(loginAccount: LoginAccount | null): Promise<void> {
    this.#cancelAccountSwitch();
    this.accountSwitching = true;
    await this.#switchAccount(loginAccount, this.accountSwitchId, 0);
  }

  async #switchAccount(loginAccount: LoginAccount | null, switchId: number, retryCount: number): Promise<void> {
    const radikoService = new RadikoService(this.logger, this.port);
    let failed = false;
    try {
      await radikoService.init(loginAccount);
      failed = radikoService.needsLoginRetry(loginAccount);
    } catch (error: any) {
      this.logger.error('RCT_E012', error);
      failed = true;
    }
    if (switchId !== this.accountSwitchId) {
      return;
    }
    const notify = (type: string, messageId: string, ...args: string[]): void =>
      this.commandRouter.pushToastMessage(type, messageCatalog.get('APP_TITLE'), messageCatalog.get(messageId, ...args));
    if (failed === true) {
      if (retryCount === 0) {
        notify('error', 'ACCOUNT_RETRYING');
      }
      this.accountRetryTimer = setTimeout(() => {
        this.accountRetryTimer = null;
        void this.#switchAccount(loginAccount, switchId, retryCount + 1);
      }, Math.min(INIT_RETRY_BASE_MSEC * 2 ** retryCount, INIT_RETRY_MAX_MSEC));
      return;
    }

    this.#clearInitRetry();
    this.accountSwitching = false;
    this.loginAccount = loginAccount;
    radikoService.updatePort(this.port);
    this.radikoService = radikoService;
    if (loginAccount === null) {
      notify('success', 'ACCOUNT_CLEARED');
    } else if (radikoService.memberType !== null) {
      notify('success', 'ACCOUNT_LOGGED_IN', getMemberLabel(radikoService.memberType));
    } else {
      notify('error', 'ACCOUNT_REJECTED');
    }
    void this.#updatePrograms();
  }

  /** 自分のエリア以外の局も聴ける会員としてログインしているかどうか。 */
  get canUseAllAreas(): boolean {
    return this.radikoService?.canUseAllAreas === true;
  }

  /**
   * 設定画面に表示するログイン状態の文言を返す。
   * @param mail 設定画面で保存されているアカウントのメールアドレス。
   */
  getLoginStatusText(mail: string): string {
    const memberType = this.radikoService?.memberType ?? null;
    if (this.accountSwitching === false) {
      if (this.loginAccount === null) {
        return messageCatalog.get('ACCOUNT_STATUS_NONE');
      }
      if (memberType !== null) {
        return messageCatalog.get('ACCOUNT_STATUS_LOGGED_IN', mail, getMemberLabel(memberType));
      }
      if (this.radikoService?.isLoginRejected === true) {
        return messageCatalog.get('ACCOUNT_STATUS_REJECTED', mail);
      }
    }
    return messageCatalog.get('ACCOUNT_STATUS_CHECKING', mail);
  }

  #cancelAccountSwitch(): void {
    this.accountSwitchId++;
    this.accountSwitching = false;
    if (this.accountRetryTimer !== null) {
      clearTimeout(this.accountRetryTimer);
      this.accountRetryTimer = null;
    }
  }

  #clearInitRetry(): void {
    if (this.initRetryTimer !== null) {
      clearTimeout(this.initRetryTimer);
      this.initRetryTimer = null;
    }
  }

  /**
   * 局ロゴを取得し直す(キャッシュを削除した後に使う)。完了は待たない。
   */
  refreshStationLogos(): void {
    void this.radikoService?.cacheStationLogos();
  }

  /**
   * ブラウズ動作(ライブ/タイムフリー選択時の挙動)を再起動無しで更新する。
   * @param liveBrowseMode ライブ局選択時の動作('type1'=直接再生、'type2'=番組情報モーダル)。
   * @param timeFreeBrowseMode タイムフリー番組選択時の動作。
   */
  updateBrowseMode(liveBrowseMode: string, timeFreeBrowseMode: string): void {
    this.browseView.updateSettings({ liveBrowseMode, timeFreeBrowseMode });
  }

  /**
   * 「エリア選択」設定を再起動無しで更新する。番組表取得対象エリアが変わりうるため、
   * 反映と合わせてバックグラウンドで番組表を再取得する(完了を待たずに返る)。
   * @param radikoAreaIds 設定画面で選択されたエリアIDの一覧。
   */
  updateRadikoAreaIds(radikoAreaIds: string[]): void {
    this.radikoAreaIds = radikoAreaIds;
    void this.#updatePrograms();
  }

  /**
   * タイムフリー再生速度を再起動無しで更新する。
   * @param tempo タイムフリー再生の速度倍率。
   */
  updateTempo(tempo: number): void {
    this.tempo = tempo;
  }

  /**
   * アルバムアート取得方式を再起動無しで更新する。
   * @param albumartType アルバムアート取得方式。
   */
  updateAlbumartType(albumartType: string): void {
    this.browseView.updateSettings({ albumartType });
  }

  /**
   * タイムフリー番組表のデフォルト表示期間・日時表示書式を再起動無しで更新する。
   * @param programPeriodFrom 表示期間(過去方向、日数)。
   * @param programPeriodTo 表示期間(未来方向、日数)。
   * @param timeFormat 番組表示用の日時フォーマット。
   */
  updateTimetableDisplay(programPeriodFrom: number, programPeriodTo: number, timeFormat: string): void {
    this.programPeriodFrom = programPeriodFrom;
    this.programPeriodTo = programPeriodTo;
    this.browseView.updateSettings({ timeFormat });
  }

  /**
   * 内部サーバーに局一覧取得・プレイリストプロキシ・再生ストリーム配信の各ルートを登録する。
   */
  #setupRoutes(): void {
    this.logger.info('RCT_I001');

    this.app.get('/radiko/all/stations', (_req, res) => {
      sendBody(res, 200, JSON.stringify(this.programService?.allData() ?? []), 'application/json; charset=utf-8');
    });

    // ffmpegのHLSデマルチプレクサはプレイリストのreload時に-headersを引き継がないため、
    // プレイリスト取得はここを経由させ、Radiko(Model)側で毎回正しいヘッダーを付けて中継する
    this.app.get('/radiko/medialist-proxy', async (req, res) => {
      if (this.radikoService === null) {
        sendBody(res, 500, 'JP_Radio::Radiko instance not initialized');
        return;
      }
      const upstreamUrl = req.query.get('url') ?? '';
      const token = req.query.get('token') ?? '';
      const startedAt = Date.now();
      try {
        const { contentType, body } = await this.radikoService.fetchMedialist(upstreamUrl, token);
        // ローカルプロキシは応答が速すぎてffmpegのリロード間隔計算を狂わせるため、最低待機時間を設ける
        // (5sだと体感の遅延が大きいため2sに短縮)
        const minDurationMs = 2000;
        const elapsed = Date.now() - startedAt;
        if (elapsed < minDurationMs) {
          await new Promise(resolve => setTimeout(resolve, minDurationMs - elapsed));
        }
        sendBody(res, 200, body, contentType);
      } catch (error: any) {
        this.logger.error('RCT_E001', error?.message || error);
        sendBody(res, 502, 'proxy error');
      }
    });

    this.app.get('/radiko/play/:stationID', (req, res) => {
      // FM802対策
      this.currentStationId = req.params['stationID'];
      this.logger.info('RCT_I002', req.url);

      if (this.radikoService === null || this.radikoService.stations?.has(this.currentStationId) === false) {
        let msg: string;
        if (this.radikoService === null) {
          msg = 'JP_Radio::Radiko instance not initialized';
          this.logger.error('RCT_E002');
        } else {
          msg = `JP_Radio::${this.currentStationId} not in available stations`;
          this.logger.error('RCT_E003', this.currentStationId);
        }
        sendBody(res, 500, msg);
        return;
      }

      const ft = req.query.get('ft');
      const to = req.query.get('to');
      let timeFreeQuery: TimeFreeQuery | undefined;
      if (ft !== null && to !== null) {
        timeFreeQuery = { ft, to };
      } else {
        timeFreeQuery = undefined;
      }

      let resumeSeek: string | undefined;
      let resumePositionSec = 0;
      if (timeFreeQuery !== undefined) {
        const seekParam = req.query.get('seek');
        if (seekParam !== null && seekParam !== '') {
          // 明示的なシーク指定(index.tsのseek()から)。#resolveResumeによる自動再開より優先する。
          resumePositionSec = Number(seekParam);
          resumeSeek = addSecondsToTimeString(fromRadioTime(timeFreeQuery.ft), resumePositionSec);
          // timeFreeProgressを即座に同期しておく。ストリーム開始直後はmpdのduration/seek報告が
          // 安定するまで数秒かかることがあり、その間に#startTimeFreeProgressTrackingの自己修復が
          // 発火すると、ここを更新しないままだと古い(シーク前の)位置にタイムバーが巻き戻ってしまう。
          this.timeFreeProgress = { station: this.currentStationId, ft: timeFreeQuery.ft, to: timeFreeQuery.to, positionSec: resumePositionSec };
        } else {
          const resume = this.#resolveResume(this.currentStationId, timeFreeQuery);
          resumeSeek = resume.seek;
          resumePositionSec = resume.positionSec;
        }
      }

      const tempo = this.tempo;
      let firstPushTimer: ReturnType<typeof setTimeout> | undefined;
      const session = new StreamSession(
        this.radikoService,
        this.currentStationId,
        this.logger,
        () => {
          if (timeFreeQuery === undefined) {
            // max60sも待ちたくないのですぐ呼ぶ
            firstPushTimer = setTimeout(() => {
              this.#pushSongState().catch((error: any) => this.logger.error('RCT_E007', error));
            }, FIRST_STATE_PUSH_DELAY_MSEC);
            this.#stopTimeFreeProgressTracking();
            this.#startLiveTracking();
          } else {
            const query = timeFreeQuery;
            this.timeFreeTempo = tempo;
            firstPushTimer = setTimeout(() => {
              this.#pushTimeFreeState(query, resumePositionSec).catch((error: any) => this.logger.error('RCT_E007', error));
            }, FIRST_STATE_PUSH_DELAY_MSEC);
            this.#startTimeFreeProgressTracking();
          }
        },
        (completed) => {
          if (completed === true) {
            // MPDがバッファ分を再生し終えるまで、曲情報の反映と進捗の記録を続ける
            this.timeFreeStreamCompleted = true;
            return;
          }
          clearTimeout(firstPushTimer);
          if (timeFreeQuery === undefined) {
            this.stopLiveTracking();
          } else {
            this.#stopTimeFreeProgressTracking();
          }
        },
        timeFreeQuery,
        tempo,
        resumeSeek,
      );
      this.activeStreams.add(res);
      res.on('close', () => {
        this.activeStreams.delete(res);
        this.#closeDrainedServers();
      });
      session.start(res);
    });

    this.app.get('/radiko/', (_req, res) => {
      sendBody(res, 200, "Hello, world. You're at the radiko_app index.");
    });
  }

  /**
   * 現在の番組情報を取得し、Volumioのステートマシンへ曲名・アーティスト・再生位置を反映する。
   * @param forceUpdate trueの場合、通常の更新条件(番組切り替わり/10分間隔)を無視して強制的に更新する
   *   (ライブ再生中にシーク操作された際にタイムバーを元に戻すため、{@link forcePushSongState}から使う)。
   */
  async #pushSongState(forceUpdate = false): Promise<void> {
    const state = this.commandRouter.stateMachine.getState();
    // mpd自身の周期ポーリングでdurationが不正な値(0/undefined)に上書きされることがあり、
    // 10分間隔の強制更新を待たずにここで検知して毎回自己修復する(v3.1.x同様)。
    // 番組の切り替わりでも更新
    if (state.duration === undefined || state.duration <= 0 || state.seek >= state.duration * 1000 || --this.liveStateRefreshCountdown <= 0 || forceUpdate === true) {
      // 念のため10分間隔で強制更新
      this.liveStateRefreshCountdown = 10;
      // 番組情報の取得を待つ間に局が切り替わっても、前の局の番組を新しい局のものとして記録しないよう控えておく
      const station = this.currentStationId;
      const stationInfo = this.radikoService?.stations.get(station);
      const progData = await this.programService?.getCurProgram(station);
      if (progData !== undefined) {
        const t0 = formatTimeString(progData.ft);
        const t1 = formatTimeString(progData.tt);
        const now = formatTimeString(getCurrentRadioTime());
        const meta = this.browseView.liveTrackMeta(stationInfo?.name ?? '', stationInfo, progData);
        this.logger.info('RCT_I003', t0, t1);
        this.logger.info('RCT_I004', meta.artist, now);

        state.title = meta.title;
        state.artist = meta.artist;
        state.album = meta.album;
        state.albumart = meta.albumart;
        // sec
        state.duration = getTimeSpan(t0, t1);
        // msec
        state.seek = getTimeSpan(t0, now) * 1000;
        this.liveProgram = {
          station,
          startedAtMsec: Math.floor(Date.now() / 1000) * 1000 - state.seek,
          durationMsec: state.duration * 1000,
        };

        // workaround to allow state to be pushed when not in a volatile state
        const queueItem = this.commandRouter.stateMachine.playQueue.arrayQueue[state.position];
        if (queueItem === undefined) {
          // 反映するまでの間にキューが空にされた
          return;
        }
        queueItem.name = state.title;
        queueItem.artist = state.artist;
        queueItem.album = state.album;
        queueItem.albumart = state.albumart;
        queueItem.duration = state.duration;

        // reset volumio internal timer
        this.commandRouter.stateMachine.currentSeek = state.seek;
        this.commandRouter.stateMachine.currentSongDuration = state.duration;

        // volumio push state
        this.commandRouter.servicePushState(state, 'mpd');
      }

      await this.#updateQueueInfo();
    }
  }

  /**
   * ライブ再生中に過去方向へシークして追っかけ再生(タイムフリー相当)へ切り替える際、
   * `index.ts`の`seek()`から呼ばれる。旧セッションの終了(mpdの接続close)を待って
   * `liveStateUpdateTask.stop()`が呼ばれるのを待つと、その間に#pushSongState(ライブ用)のcronが1回発火して
   * 新セッションのduration/曲情報を上書きしてしまうことがあるため、切替と同時に即座に停止する。
   */
  stopLiveTracking(): void {
    this.liveTracking = false;
    this.liveStateUpdateTask.stop();
  }

  #startLiveTracking(): void {
    this.liveTracking = true;
    this.liveStateUpdateTask.start();
  }

  /**
   * ライブ再生中にシーク操作(非対応)された場合に、Volumio側のタイムバーを正しい位置へ戻すため、
   * 通常の更新条件を無視して強制的に再生状態を再送信する。
   */
  async forcePushSongState(): Promise<void> {
    await this.#pushSongState(true);
  }

  /**
   * 再生キュー内の未再生ライブ局アイテム(タイムフリーの`?`付きURIは対象外)の番組情報を、
   * 現在再生中かどうかに関わらず最新の内容に更新する。番組の切り替わりをキュー表示にも反映するため。
   */
  async #updateQueueInfo(): Promise<void> {
    const arrayQueue = this.commandRouter.stateMachine.playQueue.arrayQueue;
    let changed = false;

    for (const queueItem of arrayQueue) {
      if (typeof queueItem.uri !== 'string' || queueItem.uri.includes('?') === true) {
        continue;
      }
      const stationId = queueItem.uri.split('/').pop();
      if (stationId === undefined) {
        continue;
      }
      const progData = await this.programService?.getCurProgram(stationId);
      if (progData === undefined) {
        continue;
      }
      const stationInfo = this.radikoService?.stations.get(stationId);
      const meta = this.browseView.liveTrackMeta(stationInfo?.name ?? stationId, stationInfo, progData);

      if (queueItem.artist !== meta.artist) {
        queueItem.name = meta.title;
        queueItem.album = meta.album;
        queueItem.artist = meta.artist;
        queueItem.albumart = meta.albumart;
        changed = true;
      }
    }

    if (changed === true) {
      this.commandRouter.stateMachine.playQueue.arrayQueue = arrayQueue;
      this.commandRouter.volumioPushQueue(arrayQueue);
    }
  }

  /**
   * タイムフリー再生の途中再開位置を解決する。途中まで聴いた番組なら、続きからの再生に必要な`seek`(実時刻)を返す。
   * @param station 局ID。
   * @param query 再生しようとしている番組の放送区間。
   * @returns `seek`は再開先の実時刻(途中再開しない場合はundefined)、`positionSec`は再開位置(秒、0なら先頭から)。
   */
  #resolveResume(station: string, query: TimeFreeQuery): { seek?: string; positionSec: number } {
    const positionSec = this.playbackHistory.findPosition(station, query);
    this.timeFreeProgress = { station, ft: query.ft, to: query.to, positionSec };
    const seek = positionSec > 0 ? addSecondsToTimeString(fromRadioTime(query.ft), positionSec) : undefined;
    return { seek, positionSec };
  }

  /**
   * タイムフリー再生開始直後に1回だけ、番組の長さ・再生位置(途中再開時のみ0以外)・曲情報をVolumioへ反映する。
   * ライブ再生中に過去方向へシークして追っかけ再生(=内部的にはタイムフリー)へ切り替わった場合、
   * `queueItem`はライブ再生時のまま更新されていない(mpdへ直接add/deleteするだけでexplodeUriを経由しない)ため、
   * ここで改めて番組情報を取得してタイトル・アーティスト・アルバムアートを反映する。
   * @param query 再生中の番組の放送区間。
   * @param resumePositionSec 途中再開の場合の再生位置(秒)。先頭からの場合は0。
   */
  async #pushTimeFreeState(query: TimeFreeQuery, resumePositionSec: number): Promise<void> {
    const station = this.currentStationId;
    const state = this.commandRouter.stateMachine.getState();
    const t0 = formatTimeString(query.ft);
    const t1 = formatTimeString(query.to);
    state.duration = Math.round(getTimeSpan(t0, t1) / this.timeFreeTempo);
    state.seek = Math.round(resumePositionSec / this.timeFreeTempo) * 1000;

    const stationInfo = this.radikoService?.stations.get(station);
    const queueItem = this.commandRouter.stateMachine.playQueue.arrayQueue[state.position];
    if (stationInfo !== undefined) {
      const meta = this.browseView.timeFreeTrackMeta(stationInfo, query, await this.#findTimeFreeProgram(station, query.ft));
      // 番組情報を取得できなかった場合は、キューに入れた時のタイトルを残す
      state.title = meta.title || queueItem?.name || '';
      state.artist = meta.artist;
      state.album = meta.album;
      state.albumart = meta.albumart;
    }

    // 番組情報の取得を待つ間に、キューが空にされたり別の局に切り替わったりした場合は反映しない
    if (queueItem === undefined || this.commandRouter.stateMachine.playQueue.arrayQueue.includes(queueItem) === false || this.currentStationId !== station) {
      return;
    }
    queueItem.duration = state.duration;
    queueItem.name = state.title;
    queueItem.artist = state.artist;
    queueItem.album = state.album;
    queueItem.albumart = state.albumart;

    this.commandRouter.stateMachine.currentSeek = state.seek;
    this.commandRouter.stateMachine.currentSongDuration = state.duration;
    this.commandRouter.servicePushState(state, 'mpd');
  }

  /**
   * タイムフリー再生中、`this.timeFreeProgress.positionSec`を定期的に更新する(次に同じ番組を選んだ時の
   * 途中再開に使う)のに加え、タイトル・アーティスト・アルバムアートも定期的に再送信する。
   * mpd自身の周期的なステータス更新でこれらの情報がリセットされてしまうことがあるため、
   * ライブ再生の`#pushSongState`と同様、継続的に上書きし直して情報が消えないようにしている。
   * durationについても同様で、`#pushTimeFreeState`は再生開始直後に1回しか呼ばれないため、その後mpdに
   * 不正な値(0/undefined)で上書きされるとシークバーが機能しなくなる。ここで毎回検知して補正する。
   */
  #startTimeFreeProgressTracking(): void {
    this.#stopTimeFreeProgressTracking();
    this.timeFreeStreamCompleted = false;
    this.timeFreeProgressTimer = setInterval(() => {
      if (this.timeFreeProgress === null) {
        return;
      }
      const state = this.commandRouter.stateMachine.getState();
      const queueItem = this.commandRouter.stateMachine.playQueue.arrayQueue[state.position];
      if (this.timeFreeStreamCompleted === true && this.#isTimeFreeProgressTrack(state, queueItem) === false) {
        // 受信後に残っていたバッファ分の再生も終わった(または別の曲に切り替わった)
        this.#stopTimeFreeProgressTracking();
        return;
      }
      if (typeof state.duration !== 'number' || state.duration <= 0) {
        const t0 = formatTimeString(this.timeFreeProgress.ft);
        const t1 = formatTimeString(this.timeFreeProgress.to);
        state.duration = Math.round(getTimeSpan(t0, t1) / this.timeFreeTempo);
        state.seek = Math.round(this.timeFreeProgress.positionSec / this.timeFreeTempo) * 1000;
        this.commandRouter.stateMachine.currentSeek = state.seek;
        this.commandRouter.stateMachine.currentSongDuration = state.duration;
      } else if (typeof state.seek === 'number') {
        this.timeFreeProgress.positionSec = this.toTimeFreePositionSec(state.seek);
        this.playbackHistory.record(this.timeFreeProgress);
      }

      if (queueItem !== undefined) {
        state.title = queueItem.name;
        state.artist = queueItem.artist;
        state.album = queueItem.album;
        state.albumart = queueItem.albumart;
        this.commandRouter.servicePushState(state, 'mpd');
      }
    }, 5000);
  }

  /**
   * タイムフリー再生中のVolumio側の再生位置を、番組内の位置に換算する({@link timeFreeTempo}参照)。
   * @param seekMsec Volumio側の再生位置(ミリ秒)。
   * @returns 番組内の位置(秒)。
   */
  toTimeFreePositionSec(seekMsec: number): number {
    return Math.floor(seekMsec / 1000 * this.timeFreeTempo);
  }

  /**
   * Volumioが今も、進捗を記録中のタイムフリー番組を再生(または一時停止)しているかどうかを判定する。
   * @param state Volumioの再生状態。
   * @param queueItem 再生位置にあるキューの項目。
   */
  #isTimeFreeProgressTrack(state: any, queueItem: any): boolean {
    if (this.timeFreeProgress === null || state.status === 'stop' || typeof queueItem?.uri !== 'string') {
      return false;
    }
    const { station, ft } = this.timeFreeProgress;
    return queueItem.uri.includes(`/radiko/play/${station}?`) === true && queueItem.uri.includes(`ft=${ft}`) === true;
  }

  /**
   * タイムフリー再生の進捗更新タイマーを止める(進捗の値自体は次回の途中再開のために残す)。
   */
  #stopTimeFreeProgressTracking(): void {
    if (this.timeFreeProgressTimer !== null) {
      clearInterval(this.timeFreeProgressTimer);
      this.timeFreeProgressTimer = null;
      this.playbackHistory.flush();
    }
  }

  /**
   * ルートメニューを返す。
   */
  async rootMenu(): Promise<BrowseResult> {
    return this.browseView.rootMenu();
  }

  /**
   * ライブの局一覧を返す。
   */
  async radioStations(): Promise<BrowseResult> {
    this.logger.info('RCT_I005');
    const stations = await this.#getVisibleStations();
    return this.browseView.liveStations(stations !== null ? await this.#withCurrentProgram(stations) : null);
  }

  /**
   * 局と番組を検索し、Volumioの検索結果画面用データを返す。「エリア選択」設定で表示対象の局だけを探す。
   * @param keyword 検索キーワード(前後の空白を除いたもの)。
   */
  async search(keyword: string): Promise<BrowseList[]> {
    const stationIds = (await this.#getVisibleStations() ?? []).map(({ stationId }) => stationId);
    const [stationLists, upcoming, past] = await Promise.all([
      this.searchStations(keyword),
      this.programService?.searchPrograms(keyword, stationIds, 'future') ?? [],
      this.programService?.searchPrograms(keyword, stationIds, 'past') ?? [],
    ]);
    return [
      ...stationLists,
      ...this.browseView.programSearchResult(this.#toProgramEntries(upcoming), this.#toProgramEntries(past), getCurrentRadioTime()),
    ];
  }

  /**
   * 局名・ローマ字局名にキーワードを含む局を検索し、Volumioの検索結果画面用データを返す。
   * @param keyword 検索キーワード(前後の空白を除いたもの)。
   */
  async searchStations(keyword: string): Promise<BrowseList[]> {
    this.logger.info('RCT_I015', keyword);
    const lowerKeyword = keyword.toLowerCase();
    const matchedStations = (await this.#getVisibleStations() ?? []).filter(({ stationInfo }) =>
      stationInfo.name.toLowerCase().includes(lowerKeyword) || stationInfo.asciiName.toLowerCase().includes(lowerKeyword)
    );
    return this.browseView.searchResult(await this.#withCurrentProgram(matchedStations));
  }

  /**
   * 「エリア選択」設定で表示対象になっている局を返す。局一覧を未取得ならnull。
   */
  async #getVisibleStations(): Promise<StationEntry[] | null> {
    const stations = this.radikoService?.stations;
    if (stations === undefined) {
      return null;
    }
    const areaFilter = await this.#getSelectedAreaFilter();
    return Array.from(stations, ([stationId, stationInfo]) => ({ stationId, stationInfo }))
      .filter(({ stationInfo }) => this.#isStationInAreaFilter(stationInfo, areaFilter));
  }

  /**
   * 各局に放送中の番組を付ける。
   */
  async #withCurrentProgram(stations: StationEntry[]): Promise<StationEntry[]> {
    return Promise.all(stations.map(async (station) => ({
      ...station, program: await this.programService?.getCurProgram(station.stationId),
    })));
  }

  /**
   * お気に入り登録済みの局・番組を返す。Volumioのお気に入りプレイリストを、局(`?ft=&to=`無し)と
   * タイムフリー番組(`?ft=&to=`付き)に分類する。
   * @param mode `'live'`ならお気に入りのライブ局一覧、`'timefree'`ならお気に入りの局(番組表への入口)+
   *   お気に入り登録済みの個別番組の一覧。
   */
  async radioFavouriteStations(mode: 'live' | 'timefree'): Promise<BrowseResult> {
    this.logger.info('RCT_I014', mode);
    const currentRadioTime = getCurrentRadioTime();
    const favourites: any[] = await this.commandRouter.playListManager.getRadioFavouritesContent() ?? [];

    const stations: StationEntry[] = [];
    const programs: ProgramEntry[] = [];
    for (const { uri } of favourites) {
      if (typeof uri !== 'string' || uri.includes('/radiko/play/') === false) {
        continue;
      }
      const [liveUri, queryStr] = uri.split('?');
      const stationId = liveUri.split('/').pop() ?? '';
      const stationInfo = this.radikoService?.stations.get(stationId);
      if (stationInfo === undefined) {
        continue;
      }
      if (queryStr === undefined) {
        stations.push({ stationId, stationInfo });
        continue;
      }
      const params = new URLSearchParams(queryStr);
      const ft = params.get('ft');
      const to = params.get('to');
      if (ft !== null && to !== null) {
        programs.push({ stationId, stationInfo, query: { ft, to } });
      }
    }

    if (mode === 'live') {
      return this.browseView.liveFavourites(await this.#withCurrentProgram(stations));
    }
    const programsWithInfo = await Promise.all(programs.map(async (entry) => ({
      ...entry, program: await this.#findTimeFreeProgram(entry.stationId, entry.query.ft),
    })));
    return this.browseView.timeFreeFavourites(
      stations, programsWithInfo, await this.#findLatestEpisodes(programsWithInfo), currentRadioTime,
    );
  }

  /**
   * お気に入りの番組ごとに、登録した回より新しい放送回を探す。同じ番組を複数回登録していれば、最も新しい回を基準にする。
   */
  async #findLatestEpisodes(favourites: ProgramEntry[]): Promise<ProgramEntry[]> {
    const newestByTitle = new Map<string, ProgramEntry & { program: RadikoProgramData }>();
    for (const { program, ...entry } of favourites) {
      if (program === undefined) {
        continue;
      }
      const key = `${entry.stationId}/${program.title}`;
      const newest = newestByTitle.get(key);
      if (newest === undefined || newest.program.ft < program.ft) {
        newestByTitle.set(key, { ...entry, program });
      }
    }
    const limit = pLimit(5);
    const latest = await Promise.all(Array.from(newestByTitle.values(), ({ program }) => limit(
      async () => this.programService?.findLatestEpisode(program)
    )));
    return this.#toProgramEntries(latest.filter((program): program is RadikoProgramData => program !== undefined));
  }

  /**
   * 番組に局情報を付ける。局一覧に無い局の番組は除く。
   */
  #toProgramEntries(programs: RadikoProgramData[]): ProgramEntry[] {
    return programs.flatMap((program) => {
      const stationInfo = this.radikoService?.stations.get(program.station);
      return stationInfo !== undefined
        ? [{ stationId: program.station, stationInfo, program, query: { ft: program.ft, to: program.tt } }]
        : [];
    });
  }

  /**
   * 途中まで聴いたタイムフリー番組の一覧を返す。
   */
  async resumePrograms(): Promise<BrowseResult> {
    this.logger.info('RCT_I016');
    const entries = this.playbackHistory.list().flatMap(({ station, ft, to, positionSec }) => {
      const stationInfo = this.radikoService?.stations.get(station);
      return stationInfo !== undefined ? [{ stationId: station, stationInfo, query: { ft, to }, positionSec }] : [];
    });
    const limit = pLimit(5);
    const programs = await Promise.all(entries.map((entry) => limit(async () => ({
      ...entry, program: await this.#findTimeFreeProgram(entry.stationId, entry.query.ft),
    }))));
    return this.browseView.resumePrograms(programs, getCurrentRadioTime());
  }

  /**
   * タイムフリーの局一覧を返す。選択すると{@link stationTimetable}に遷移する。
   * @param mode `'today'`なら、遷移先を当日分だけの番組表にする。
   */
  async timeFreeStations(mode: 'normal' | 'today' = 'normal'): Promise<BrowseResult> {
    this.logger.info('RCT_I006');
    return this.browseView.timeFreeStations(await this.#getVisibleStations(), mode);
  }

  /**
   * 指定局のタイムフリー番組表を返す。
   * @param stationId 局ID。
   * @param opts `isToday`指定時は当日分のみ、`ft`/`to`(`'yyyyMMdd'`)指定時はその範囲、
   *   いずれも未指定なら`programPeriodFrom`/`programPeriodTo`設定から算出した範囲を表示する。
   */
  async stationTimetable(stationId: string, opts?: { isToday?: boolean; ft?: string; to?: string }): Promise<BrowseResult> {
    this.logger.info('RCT_I007', stationId);

    const stationInfo = this.radikoService?.stations.get(stationId);

    const today = getCurrentRadioDate();
    let fromDateOnly: string;
    let toDateOnly: string;
    if (opts?.isToday === true) {
      fromDateOnly = today;
      toDateOnly = today;
    } else if (opts?.ft !== undefined && opts?.to !== undefined) {
      fromDateOnly = opts.ft;
      toDateOnly = opts.to;
    } else {
      fromDateOnly = addDaysToDateOnly(today, -this.programPeriodFrom);
      toDateOnly = addDaysToDateOnly(today, this.programPeriodTo);
    }

    // まずDBキャッシュを検索し、サーバーへは足りない日付分だけ問い合わせる(v3.1.x同様、
    // 表示のたびに毎回サーバーへ問い合わせていた挙動(表示が遅い原因)を避ける)。
    const programs = await this.programService?.findProgramsInRange(stationId, fromDateOnly, toDateOnly) ?? [];

    // DBにない日付(未取得、またはGitHub issue #21関連の30日超過分)を日別APIで個別に補う。
    // 「今日」はclearOldProgram(6h間隔)により終了済みの番組が随時削除され、DBの内容が
    // 部分的(未来分の番組しか残っていない等)になり得るため、1件でも見つかれば「取得済み」と
    // みなす通常の判定では過去分の欠落を検知できない。今日については常に再取得して補う。
    const coveredDates = new Set(programs.map((program) => parseRadioTime(program.ft).date));
    const missingDates: string[] = [];
    for (let dateOnly = fromDateOnly; dateOnly <= toDateOnly; dateOnly = addDaysToDateOnly(dateOnly, 1)) {
      if (coveredDates.has(dateOnly) === false || dateOnly === today) {
        missingDates.push(dateOnly);
      }
    }
    if (missingDates.length > 0) {
      const extraPrograms = await this.programService?.getStationProgramsForDates(stationId, missingDates) ?? [];
      const programById = new Map(programs.map((program) => [program.id, program]));
      for (const program of extraPrograms) {
        programById.set(program.id, program);
      }
      programs.length = 0;
      programs.push(...programById.values());
    }

    return this.browseView.timetable({
      stationId, stationInfo, programs, fromDate: fromDateOnly, toDate: toDateOnly, today, currentRadioTime: getCurrentRadioTime(),
    });
  }

  /**
   * 指定局IDの現在のトラック情報を返す(explodeUriから呼ばれる)。
   * URIには局IDのみを載せ、タイトルやアルバムアートなどの表示用メタデータは
   * 再生選択のたびにここで最新の状態を取得し直す(長い日本語テキストをURIに含めないため)。
   * @param stationId 局ID。
   * @param timeFreeQuery 指定するとタイムフリー再生時の番組情報を、指定しなければ現在放送中の情報を返す。
   * @returns 局が存在しない場合はnull。
   */
  async getTrackMeta(stationId: string, timeFreeQuery?: TimeFreeQuery): Promise<TrackMeta | null> {
    const stationInfo = this.radikoService?.stations.get(stationId);
    if (stationInfo === undefined) {
      return null;
    }
    if (timeFreeQuery !== undefined) {
      return this.browseView.timeFreeTrackMeta(stationInfo, timeFreeQuery, await this.#findTimeFreeProgram(stationId, timeFreeQuery.ft));
    }
    return this.browseView.liveTrackMeta(stationInfo.name, stationInfo, await this.programService?.getCurProgram(stationId));
  }

  /**
   * 番組情報モーダル表示用のデータを組み立てる(`handleBrowseUri`の`radiko/proginfo/<stationId>`から呼ばれる)。
   * `explodeUri`の返却値と同じ形にして返すことで、モーダルの「再生」「キューに追加」ボタンから
   * このデータをそのままVolumioの再生キューへ渡せるようにする。
   * @param stationId 局ID。
   * @param timeFreeQuery 指定するとタイムフリー番組の情報を、指定しなければ現在放送中の情報を組み立てる。
   * @returns 局が存在しない場合はnull。
   */
  async progInfo(stationId: string, timeFreeQuery?: TimeFreeQuery): Promise<ProgInfoData | null> {
    const meta = await this.getTrackMeta(stationId, timeFreeQuery);
    if (meta === null) {
      return null;
    }
    // 番組詳細(HTML)はBrowse一覧等では使わない大きめのデータのため、TrackMetaには含めず
    // モーダル表示用にここだけで個別に取得する。
    let info = '';
    if (timeFreeQuery !== undefined) {
      const program = await this.#findTimeFreeProgram(stationId, timeFreeQuery.ft);
      info = program?.info ?? '';
    } else {
      const progData = await this.programService?.getCurProgram(stationId);
      info = progData?.info ?? '';
    }
    return {
      service: this.serviceName,
      type: 'song',
      title: meta.title,
      name: meta.title,
      album: meta.album,
      artist: meta.artist,
      albumart: meta.albumart,
      uri: this.browseView.buildPlayUri(stationId, timeFreeQuery),
      info,
    };
  }

  /**
   * このプラグインのURIを再生用URI(`http://localhost:<port>/radiko/play/<局ID>`)に変換する。Browse画面の項目は、
   * 番組情報モーダル(`radiko/proginfo/...`)や番組表(`radiko/timetable/...`)へ遷移するURIを持つことがあり、
   * そのままではお気に入りの登録・解除や再生キューへの追加に使えないため。
   * 再生用URIも、サービスポートの変更前に保存されたものがあるため、ポートを現在の値に揃える。
   * @param uri 変換元のURI。
   * @returns 局を特定できないURI(ルートメニュー等)の場合はnull。
   */
  toPlayUri(uri: string): string | null {
    if (uri.includes('/radiko/play/') === true) {
      return uri.replace(/^http:\/\/localhost:\d+(?=\/radiko\/play\/)/, `http://localhost:${this.port}`);
    }
    const [path, queryStr] = uri.split('?');
    const [root, page, stationId] = path.split('/');
    if (root !== 'radiko' || stationId === undefined || ['proginfo', 'timetable', 'timetable_today'].includes(page) === false) {
      return null;
    }
    const playUri = this.browseView.buildPlayUri(stationId);
    // 番組表のft/toは表示期間(日付のみ)で番組の放送区間ではないため、番組情報のものだけを引き継ぐ
    return page === 'proginfo' && queryStr !== undefined ? `${playUri}?${queryStr}` : playUri;
  }

  /**
   * 指定局の現在放送中の番組の放送区間(ft/tt)を返す。ライブ再生中に過去方向へシークされた際、
   * 「追っかけ再生」(現在放送中の番組をタイムフリー相当でその時点から再生)に切り替えるためのURIを
   * 組み立てるのに使う(`index.ts`の`seek()`から呼ばれる)。
   * @param stationId 局ID。
   * @returns 番組情報が取得できない場合はnull。
   */
  async getCurrentProgramWindow(stationId: string): Promise<{ ft: string; tt: string } | null> {
    const progData = await this.programService?.getCurProgram(stationId);
    if (progData === undefined) {
      return null;
    }
    return { ft: progData.ft, tt: progData.tt };
  }

  /**
   * ライブ再生の現在の再生位置(番組開始からのmsec)を返す。`index.ts`の`seek()`が過去/未来方向を判定する際、
   * 信頼できない`stateMachine`側の値の代わりに参照する({@link liveProgram}参照)。
   * 局の切り替え直後や番組の終了後など、現在の番組がまだ反映されていない間は0を返す
   * (=過去方向とは判定されず、`seek()`側の{@link forcePushSongState}で最新の番組に更新される)。
   */
  getLiveSeekMsec(): number {
    if (this.liveProgram === null || this.liveProgram.station !== this.currentStationId) {
      return 0;
    }
    const seekMsec = Date.now() - this.liveProgram.startedAtMsec;
    if (seekMsec < 0 || seekMsec >= this.liveProgram.durationMsec) {
      return 0;
    }
    return seekMsec;
  }

  /**
   * 自身のエリアID・会員種別を`'JP13/premium'`形式で返す(`RadikoService.getMyAreaId()`のパススルー)。
   * エリア選択設定画面で「自分のエリア」を示すために使う。
   */
  async getMyAreaId(): Promise<string> {
    if (this.radikoService === null) {
      return '';
    }
    return this.radikoService.getMyAreaId();
  }

  /**
   * 指定エリアIDを選択した場合にBrowse局一覧へ実際に表示される局名の一覧を返す
   * (エリア選択設定画面の説明表示に使う)。`areaData`(Radikoの受信可能局一覧、県域局に加えて
   * 受信できる広域局・全国ネット局も含む)をそのまま使うと、Browse側の絞り込み
   * ({@link #isStationInAreaFilter}、自局のareaIdが一致、または全国ネット局は`NATIONWIDE_AREA_ID`
   * 選択時のみ表示)と食い違い、設定画面の説明とBrowseの表示局が一致しなくなるため、同じ基準で揃える。
   * `NATIONWIDE_AREA_ID`指定時は全国ネット局(regionName === '全国')の一覧を返す。
   * @param areaId エリアID(例: 'JP13')、または{@link NATIONWIDE_AREA_ID}。
   */
  getAreaStations(areaId: string): string[] {
    if (this.radikoService === null) {
      return [];
    }
    const stations = Array.from(this.radikoService.stations.values());
    if (areaId === NATIONWIDE_AREA_ID) {
      return stations.filter((stationInfo) => stationInfo.regionName === '全国').map((stationInfo) => stationInfo.name);
    }
    return stations.filter((stationInfo) => stationInfo.areaId === areaId).map((stationInfo) => stationInfo.name);
  }

  /**
   * タイムフリー番組を検索する。再起動後や放送終了後の番組はDBに無いことがあるため、その場合はサーバーから補う。
   * @param stationId 局ID。
   * @param ft 番組の放送開始時刻(ラジオ時間表記)。
   */
  async #findTimeFreeProgram(stationId: string, ft: string): Promise<RadikoProgramData | undefined> {
    const program = await this.programService?.findProgram(stationId, ft);
    if (program !== undefined) {
      return program;
    }
    const programs = await this.programService?.getStationProgramsForDate(stationId, parseRadioTime(ft).date);
    return programs?.find((candidate) => candidate.ft === ft);
  }

  /**
   * HTTPサーバを起動し、局データ・番組表の初期取得と番組表定期更新タスクを開始する。
   */
  async start(): Promise<void> {
    this.logger.info('RCT_I008');
    if (this.server !== null) {
      this.logger.info('RCT_I009');
      this.commandRouter.pushToastMessage('info', messageCatalog.get('APP_TITLE'), messageCatalog.get('ALREADY_STARTED'));
      return;
    }

    this.programService = new ProgramService(this.logger);
    this.radikoService = new RadikoService(this.logger, this.port);
    // ここで時間かかり過ぎて，
    //   Plugin music_service jp_radio failed to complete 'onStart' in a timely fashion
    // って怒られるので，awaitを外してみた。
    // BOOTは早くなるし問題なさそうなのでこれでいいんじゃない？
    //await this.#init();
    // catchを付けないと、内部で例外(誤ったRadikoアカウント情報でのログイン失敗等)が起きた際に
    // 未処理のPromise rejectionとなり、Node.jsのデフォルト挙動でVolumioプロセス全体がクラッシュする。
    // 誤ったアカウント情報は設定に保存されたままのため、次回起動時も同じ場所でクラッシュを繰り返し、
    // 最悪の場合OS再インストールが必要になるレベルの被害に繋がるため、必ず捕捉する。
    this.#initWithRetry();

    return new Promise((resolve, reject) => {
      this.server = this.app
        // 接続元は同じ機器内のmpd/ffmpegだけなので、LAN側からは接続できないようにする
        .listen(this.port, '127.0.0.1', () => {
          this.logger.info('RCT_I010', this.port);
          this.commandRouter.pushToastMessage('success', messageCatalog.get('APP_TITLE'), messageCatalog.get('BOOT_COMPLETED'));
          this.commandRouter.servicePushState({
            status: 'play',
            service: this.serviceName,
            title: messageCatalog.get('BOOTING'),
            uri: ''
          });
          this.programUpdateTask.start();
          resolve();
        })
        .on('error', (error: any) => {
          this.logger.error('RCT_E005', error);
          this.commandRouter.pushToastMessage(
            'error',
            messageCatalog.get('ERROR_START_FAILED_TITLE'),
            error.message || messageCatalog.get('ERROR_GENERIC'),
          );
          reject(error);
        });
    });
  }

  /**
   * 定期更新タスクとHTTPサーバを停止し、Model層(Radiko/ProgramService)の参照を破棄する。
   */
  async stop(): Promise<void> {
    if (this.server !== null) {
      this.programUpdateTask.stop();
      this.stopLiveTracking();
      this.#stopTimeFreeProgressTracking();
      this.#clearInitRetry();
      this.#cancelAccountSwitch();
      this.#clearProgramRetry();
      this.server.close();
      this.drainingServers.forEach((server) => server.close());
      this.drainingServers.clear();
      // サーバーを閉じても再生中の接続は残るため、切断してffmpegも終了させる
      this.activeStreams.forEach((res) => res.destroy());
      this.server = null;

      // 進行中の#init()は、参照が破棄されたことで停止を検知する
      this.programService = null;
      this.radikoService = null;

      this.commandRouter.pushToastMessage('info', messageCatalog.get('APP_TITLE'), messageCatalog.get('STOPPED'));
    }
  }

  /**
   * 「エリア選択」設定による局一覧の絞り込み対象エリアID集合を返す({@link resolveAreaFilter}参照)。
   * 未ログイン時(局一覧自体が自エリアの局のみに制限され、選択エリアと無関係に自エリアの局しか
   * 存在しない)は、自エリアの局まで隠れてしまわないよう自エリアのIDを絞り込み対象に加える。
   * ログイン済み(会員種別を問わず)の場合は、選択したエリアだけに厳密に絞り込む
   * (自エリアを強制的には含めない)。
   */
  async #getSelectedAreaFilter(): Promise<Set<string> | null> {
    const areaFilter = resolveAreaFilter(this.radikoAreaIds);
    if (areaFilter === null) {
      return null;
    }
    const [myArea, memberType] = (await this.radikoService?.getMyAreaId())?.split('/') ?? [];
    if (memberType === '' && myArea !== undefined) {
      areaFilter.add(myArea);
    }
    return areaFilter;
  }

  /**
   * 指定局を、現在の「エリア選択」絞り込みの表示対象に含めるべきかを判定する。
   * 絞り込みなし(null)、選択エリアに一致のいずれかならtrue。全国ネット局(regionName === '全国'、
   * JOAK-FM/RN1/RN2など)は、他の局と同様に扱い、`NATIONWIDE_AREA_ID`が選択されている場合のみ対象に含める
   * (エリア選択設定画面の局一覧表示と一致させるため、無条件には表示しない)。
   * @param stationInfo 判定対象の局情報。
   * @param areaFilter {@link #getSelectedAreaFilter}が返す絞り込み対象エリアID集合。
   */
  #isStationInAreaFilter(stationInfo: StationInfo, areaFilter: Set<string> | null): boolean {
    if (areaFilter === null) {
      return true;
    }
    if (stationInfo.regionName === '全国') {
      return areaFilter.has(NATIONWIDE_AREA_ID);
    }
    return areaFilter.has(stationInfo.areaId);
  }

  /**
   * {@link #init}を実行し、失敗した場合(起動直後のネットワーク未接続等)は間隔を延ばしながら
   * 成功するまで再試行する。完了は待たない。{@link stop}後は再試行しない。
   * @param retryCount これまでの再試行回数。エラートーストは初回(0)の失敗時だけ出す。
   */
  #initWithRetry(retryCount = 0): void {
    const radikoService = this.radikoService;
    this.#init().then(() => {
      if (this.radikoService === radikoService && radikoService?.needsLoginRetry(this.loginAccount) === true) {
        this.#scheduleLoginRetry();
      }
    }).catch((error: any) => {
      if (this.radikoService !== radikoService) {
        // 実行中に停止(または停止後に再起動)された
        return;
      }
      this.logger.error('RCT_E006', error);
      if (retryCount === 0) {
        this.commandRouter.pushToastMessage(
          'error',
          messageCatalog.get('APP_TITLE'),
          error?.message || messageCatalog.get('ERROR_GENERIC'),
        );
      }
      this.initRetryTimer = setTimeout(() => {
        this.initRetryTimer = null;
        this.#initWithRetry(retryCount + 1);
      }, Math.min(INIT_RETRY_BASE_MSEC * 2 ** retryCount, INIT_RETRY_MAX_MSEC));
    });
  }

  /**
   * 通信失敗でログインだけできず未ログインのまま起動した場合に、間隔を延ばしながらログインし直す。
   * ログインできたら、視聴できる局が増えるため番組表も更新する。
   * @param retryCount これまでの再試行回数。
   */
  #scheduleLoginRetry(retryCount = 0): void {
    const radikoService = this.radikoService;
    this.initRetryTimer = setTimeout(async () => {
      this.initRetryTimer = null;
      try {
        await radikoService?.init(this.loginAccount);
      } catch (error: any) {
        this.logger.error('RCT_E006', error);
      }
      if (this.radikoService !== radikoService || radikoService === null) {
        return;
      }
      if (radikoService.needsLoginRetry(this.loginAccount) === true) {
        this.#scheduleLoginRetry(retryCount + 1);
      } else {
        void this.#updatePrograms();
      }
    }, Math.min(INIT_RETRY_BASE_MSEC * 2 ** retryCount, INIT_RETRY_MAX_MSEC));
  }

  /**
   * 番組表の取得に失敗したエリアだけを、間隔を延ばしながら再試行するよう予約する。予約済みのものは置き換える。
   * @param programService 予約時点の番組表サービス(停止・再起動されたら再試行しない)。
   * @param failedAreaIds 取得に失敗したエリアID。空なら何も予約しない。
   * @param retryCount これまでの再試行回数。
   */
  #scheduleProgramRetry(programService: ProgramService, failedAreaIds: string[], retryCount = 0): void {
    this.#clearProgramRetry();
    if (failedAreaIds.length === 0) {
      return;
    }
    this.programRetryTimer = setTimeout(async () => {
      this.programRetryTimer = null;
      const stationsMap = this.radikoService?.stations ?? new Map<string, StationInfo>();
      const stillFailedAreaIds = await programService.updatePrograms(failedAreaIds, stationsMap, false);
      // 待っている間に停止されたか、定期更新などで新しい再試行が予約された場合は何もしない
      if (this.programService === programService && this.programRetryTimer === null) {
        this.#scheduleProgramRetry(programService, stillFailedAreaIds, retryCount + 1);
      }
    }, Math.min(PROGRAM_RETRY_BASE_MSEC * 2 ** retryCount, PROGRAM_RETRY_MAX_MSEC));
  }

  #clearProgramRetry(): void {
    if (this.programRetryTimer !== null) {
      clearTimeout(this.programRetryTimer);
      this.programRetryTimer = null;
    }
  }

  /**
   * 起動直後にRadikoへログイン・局一覧を取得し、番組表を初回更新する。
   */
  async #init(): Promise<void> {
    this.logger.info('RCT_I011');
    const radikoService = this.radikoService;
    if (radikoService !== null) {
      await radikoService.init(this.loginAccount);
    }
    if (this.radikoService === radikoService) {
      await this.#updatePrograms(true);
    }
  }

  /**
   * 番組表を最新化する。「エリア選択」設定で1つ以上選択している場合は、会員種別によらずその
   * エリア(+全国ネット局分の'JP13')分だけを対象にする(選択エリア以外はBrowse表示からも
   * 絞り込まれ表示されないため)。未選択の場合、エリアフリーでない会員も局一覧に実際に含まれる
   * 全エリア分を対象にすることで、隣接エリア局(BAYFM78/NACK5/YFMなど)の番組情報が
   * 欠落しないようにしている({@link resolveAreaIds}参照)。
   * @param whenBoot trueの場合は起動時呼び出しとしてトースト通知を出す。
   */
  async #updatePrograms(whenBoot = false): Promise<void> {
    // 更新中にstop()されるとthis.programServiceがnullになるため、参照を控えておく
    const programService = this.programService;
    if (programService !== null) {
      this.logger.info('RCT_I012');
      if (whenBoot === true) {
        this.commandRouter.pushToastMessage('info', messageCatalog.get('APP_TITLE'), messageCatalog.get('PROGRAM_DATA_GETTING'));
      }

      // JP**/AreaFree
      const myAreaId = await this.radikoService?.getMyAreaId();
      let stationsMap = this.radikoService?.stations;
      if (stationsMap === undefined) {
        stationsMap = new Map<string, StationInfo>();
      }

      // エリアフリーでない場合も、局一覧(関東圏の他エリア局など)に実際に含まれる全エリアの番組表を取得する
      // (自分のエリアだけだとBAYFM78/NACK5/YFMのような他エリアの局の番組情報が取れないため)
      const stationAreaIds = Array.from(new Set(Array.from(stationsMap.values()).map((s) => s.areaId)));
      const areaIds = resolveAreaIds(myAreaId, stationAreaIds, this.radikoAreaIds);

      const updateStartTime = new Date();
      const failedAreaIds = await programService.updatePrograms(areaIds, stationsMap, whenBoot);
      programService.clearOldProgram();
      if (this.programService !== programService) {
        return;
      }
      this.#scheduleProgramRetry(programService, failedAreaIds);
      const updateEndTime = new Date();
      const processingTime = updateEndTime.getTime() - updateStartTime.getTime();

      if (whenBoot === true) {
        this.commandRouter.pushToastMessage(
          'success',
          messageCatalog.get('APP_TITLE'),
          messageCatalog.get('PROGRAM_DATA_DONE', processingTime),
        );
      }

      this.logger.info('RCT_I013', processingTime);
    }
  }
}
