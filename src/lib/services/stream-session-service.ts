import type { ServerResponse } from 'http';
import type { ChildProcess } from 'child_process';
import RadikoService from './radiko-service';
import type { TimeFreeQuery } from '@/models/time-free-query-model';
import { sendBody } from '@/utils/http-router';
import type { LoggerEx } from '@/utils/logger';

/** ffmpeg終了後の再接続までの待ち時間(ミリ秒)。連続失敗のたびに倍にする。 */
const RECONNECT_BASE_DELAY_MS = 500;
/** 連続失敗時の再接続待ち時間の上限(ミリ秒)。 */
const RECONNECT_MAX_DELAY_MS = 30000;
/** ライブの再接続を諦めて再生終了とする連続失敗回数。 */
const MAX_RECONNECT_FAILURES = 10;
/** ffmpegがこの時間(ミリ秒)以上動いていれば正常に再生できていたとみなし、連続失敗回数を0に戻す。 */
const STABLE_RUN_MS = 10000;

/**
 * 1回分の再生リクエストに対するffmpegプロセスのライフサイクルを管理する。
 * ライブ配信は、Radiko側のライブHLSプレイリスト更新の都合でffmpegが数十秒おきに正常終了(code=0)
 * してしまうことがあるため、クライアント(MPD)が接続を切っていない限り同じ局へ自動的に繋ぎ直す。
 * タイムフリー(`timeFreeQuery`指定時)は有限のクリップなので、ffmpegが終了したらそこで再生終了とし、
 * ライブのような自動再接続は行わない。
 * ライブの再接続に連続で失敗した場合(起動直後にffmpegが落ちる場合も含む)は間隔を延ばしながら再試行し、
 * `MAX_RECONNECT_FAILURES`回に達したら再生終了とする。
 */
export default class StreamSession {
  private stopped = false;
  private currentFfmpeg: ChildProcess | null = null;
  private firstAttempt = true;
  private failureCount = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;

  /**
   * @param radikoService ストリーム起動に使うModel層。
   * @param station 局ID。
   * @param logger ログ出力先。
   * @param onFirstStreamStarted 最初のffmpegプロセスが起動できた直後に1回だけ呼ばれる。
   * @param onStopped セッションが終了した(クライアント切断/タイムフリー再生終了/再接続の断念)時に1回だけ呼ばれる。
   *   `completed`は、タイムフリーの配信を最後まで受信し終えた場合だけtrue(MPDはバッファ分をまだ再生中のことがある)。
   * @param timeFreeQuery 指定するとタイムフリー再生を、指定しなければライブ再生を行う。
   * @param tempo タイムフリー再生の速度倍率。
   * @param resumeSeek 指定すると、タイムフリー再生をこの実時刻(`'yyyyMMddHHmmss'`)から開始する(途中再開用)。
   */
  constructor(
    private readonly radikoService: RadikoService,
    private readonly station: string,
    private readonly logger: LoggerEx,
    private readonly onFirstStreamStarted: () => void,
    private readonly onStopped: (completed: boolean) => void,
    private readonly timeFreeQuery?: TimeFreeQuery,
    private readonly tempo?: number,
    private readonly resumeSeek?: string,
  ) { }

  /**
   * レスポンスの切断監視を仕込み、最初のffmpegプロセスを起動する。
   * @param res ストリームをパイプする先のレスポンス。
   */
  start(res: ServerResponse): void {
    res.on('close', () => this.#handleClose());
    res.on('error', (error: any) => {
      this.logger.error('SES_E001', error.message);
    });

    this.#spawnFfmpeg(res);
  }

  /**
   * クライアント切断時に自動再接続を止め、実行中のffmpegプロセスグループへSIGTERMを送る。
   */
  #handleClose(): void {
    this.#stop();
    this.logger.info('SES_I001');
    this.#killFfmpeg(this.currentFfmpeg);
  }

  /**
   * セッションを終了状態にし、再接続待ちを解除して`onStopped`を呼ぶ。既に終了済みなら何もしない。
   * @param completed タイムフリーの配信を最後まで受信し終えたかどうか。
   */
  #stop(completed = false): void {
    if (this.stopped === true) {
      return;
    }
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.onStopped(completed);
  }

  /**
   * ffmpegのプロセスグループへSIGTERMを送る。
   * @param ffmpeg 対象のffmpegプロセス。nullまたは起動できていない場合は何もしない。
   */
  #killFfmpeg(ffmpeg: ChildProcess | null): void {
    if (ffmpeg?.pid !== undefined) {
      try {
        process.kill(-ffmpeg.pid, 'SIGTERM');
        this.logger.info('SES_I002', ffmpeg.pid);
      } catch (error: any) {
        let reason: string;
        if (error.code === 'ESRCH') {
          reason = 'Already exited';
        } else {
          reason = error.message;
        }
        this.logger.warn('SES_W001', reason);
      }
    }
  }

  /**
   * ffmpegを起動できなかった場合の後始末。初回は500を返し、ライブの2回目以降は再試行する。
   * @param res ストリームをパイプする先のレスポンス。
   * @param message 初回失敗時にクライアントへ返すメッセージ。
   */
  #handleStartFailure(res: ServerResponse, message: string): void {
    if (this.stopped === true) {
      return;
    }
    if (this.firstAttempt === true) {
      if (res.headersSent === false) {
        sendBody(res, 500, message);
      } else {
        res.end();
      }
      return;
    }
    this.failureCount++;
    this.#scheduleReconnect(res);
  }

  /**
   * 連続失敗回数に応じた間隔を空けてライブの再接続を予約する。上限回数に達していれば再生終了とする。
   * @param res ストリームをパイプする先のレスポンス。
   */
  #scheduleReconnect(res: ServerResponse): void {
    if (this.failureCount >= MAX_RECONNECT_FAILURES) {
      this.logger.error('SES_E004', `reconnect failed ${this.failureCount} times in a row`);
      this.#stop();
      res.end();
      return;
    }
    this.logger.info('SES_I005');
    const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** this.failureCount, RECONNECT_MAX_DELAY_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.#spawnFfmpeg(res);
    }, delay);
  }

  /**
   * ffmpegを起動してstdoutをレスポンスへパイプする。切断されていない状態でffmpegが終了した場合、
   * 同じ{@link ServerResponse}へ`{ end: false }`でパイプし続けることでクライアントに途切れを見せずに再接続する。
   * @param res ストリームをパイプする先のレスポンス。
   */
  async #spawnFfmpeg(res: ServerResponse): Promise<void> {
    try {
      const ffmpeg = await this.radikoService.play(this.station, this.timeFreeQuery, this.tempo, this.resumeSeek);

      // play()の待機中にクライアントが切断していた場合、#handleCloseではkillできていないのでここで終了させる
      if (this.stopped === true) {
        this.#killFfmpeg(ffmpeg);
        return;
      }

      if (ffmpeg === null || ffmpeg.stdout === null) {
        this.logger.error('SES_E002');
        this.#killFfmpeg(ffmpeg);
        this.#handleStartFailure(res, 'Stream start error');
        return;
      }

      this.currentFfmpeg = ffmpeg;
      const startedAt = performance.now();

      const handleExit = (code: number | null, signal: string | null): void => {
        this.logger.info('SES_I003', String(ffmpeg.pid), String(code), String(signal));
        this.currentFfmpeg = null;
        if (this.stopped === true) {
          return;
        }
        if (this.timeFreeQuery !== undefined) {
          // タイムフリーは有限のクリップなので、ffmpeg終了=再生終了として扱い、ライブのような再接続はしない
          this.logger.info('SES_I004');
          this.#stop(code === 0);
          res.end();
          return;
        }
        // 起動できただけでは成功とみなさない(起動直後に落ち続けるループを上限回数で止めるため)
        if (performance.now() - startedAt >= STABLE_RUN_MS) {
          this.failureCount = 0;
        } else {
          this.failureCount++;
        }
        this.#scheduleReconnect(res);
      };
      ffmpeg.on('exit', handleExit);
      // リスナーが無いと未捕捉例外になりVolumioごと落ちるため、必ず受け取る
      ffmpeg.on('error', (error: any) => {
        this.logger.error('SES_E004', error);
        if (ffmpeg.pid === undefined) {
          // 起動できなかった場合(ffmpegが見つからない等)は'exit'が来ないため、ここで終了扱いにする
          handleExit(null, null);
        }
      });
      ffmpeg.stderr?.on('data', (chunk: Buffer) => {
        this.logger.error('SES_E003', chunk.toString().trim());
      });
      ffmpeg.stdout.pipe(res, { end: false });
      this.logger.info('SES_I006', String(ffmpeg.pid));

      if (this.firstAttempt === true) {
        this.firstAttempt = false;
        this.onFirstStreamStarted();
        this.logger.info('SES_I007');
      }
    } catch (error: any) {
      this.logger.error('SES_E004', error);
      // ffmpegの起動後(コールバック等)の例外なら配信は続いているので、再接続はしない
      if (this.currentFfmpeg === null) {
        this.#handleStartFailure(res, 'Internal server error');
      }
    }
  }
}
