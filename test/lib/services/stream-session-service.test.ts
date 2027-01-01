import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import { PassThrough, Writable } from 'stream';
import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import type { Response } from 'express';
import StreamSession from '@/services/stream-session-service';
import type RadikoService from '@/services/radiko-service';
import type { LoggerEx } from '@/utils/logger';
import type { TimeFreeQuery } from '@/models/time-free-query-model';

const TIME_FREE: TimeFreeQuery = { ft: '20260101000000', to: '20260101010000' };

/** 実プロセスを起動しないffmpegの代役。 */
class FakeFfmpeg extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();

  constructor(readonly pid: number) {
    super();
  }

  exit(code: number): void {
    this.stdout.end();
    this.emit('exit', code, null);
  }
}

/** express.Responseのうち、StreamSessionが使う部分だけを持つ代役。 */
class FakeResponse extends Writable {
  headersSent = false;
  statusCode = 200;
  readonly chunks: string[] = [];

  _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    this.headersSent = true;
    this.chunks.push(chunk.toString());
    callback();
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  send(body: string): this {
    this.end(body);
    return this;
  }
}

describe('StreamSession', () => {
  const play = jest.fn();
  const onStarted = jest.fn();
  const onStopped = jest.fn();
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  let kill: jest.SpyInstance;
  let res: FakeResponse;

  const createSession = (timeFreeQuery?: TimeFreeQuery): StreamSession => new StreamSession(
    { play } as unknown as RadikoService, 'TBS', logger as unknown as LoggerEx, onStarted, onStopped, timeFreeQuery,
  );
  const start = async (timeFreeQuery?: TimeFreeQuery): Promise<void> => {
    createSession(timeFreeQuery).start(res as unknown as Response);
    await flush();
  };
  const flush = (): Promise<void> => jest.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    jest.resetAllMocks();
    // ストリームの内部処理はnextTickに依存するため、タイマーと時計だけを差し替える
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    kill = jest.spyOn(process, 'kill').mockReturnValue(true);
    res = new FakeResponse();
  });

  afterEach(() => {
    jest.useRealTimers();
    kill.mockRestore();
  });

  /** 1本目を安定稼働させてから終了させ、次のplay()が呼ばれる直前(500ms待ち)の状態にする。 */
  const startAndExitNormally = async (): Promise<void> => {
    const first = new FakeFfmpeg(1001);
    play.mockResolvedValueOnce(first);
    await start();
    await jest.advanceTimersByTimeAsync(30000);
    first.exit(0);
    await flush();
  };

  describe('切断', () => {
    it('再生中に切断されるとプロセスグループを終了し、onStoppedを1回だけ呼ぶ', async () => {
      const ffmpeg = new FakeFfmpeg(1001);
      play.mockResolvedValueOnce(ffmpeg);
      await start();
      res.destroy();
      await flush();
      ffmpeg.exit(255);
      await jest.advanceTimersByTimeAsync(60000);

      expect(onStarted).toHaveBeenCalledTimes(1);
      expect(kill.mock.calls).toEqual([[-1001, 'SIGTERM']]);
      expect(onStopped).toHaveBeenCalledTimes(1);
      expect(play).toHaveBeenCalledTimes(1);
    });

    it('play待機中に切断されると、起動済みのffmpegを終了してpipeもコールバックもしない', async () => {
      let resolvePlay: (ffmpeg: FakeFfmpeg) => void = () => undefined;
      play.mockReturnValueOnce(new Promise((resolve) => { resolvePlay = resolve; }));
      await start();
      res.destroy();
      await flush();
      expect(kill).not.toHaveBeenCalled();

      const ffmpeg = new FakeFfmpeg(1001);
      const pipe = jest.spyOn(ffmpeg.stdout, 'pipe');
      resolvePlay(ffmpeg);
      await flush();

      expect(kill.mock.calls).toEqual([[-1001, 'SIGTERM']]);
      expect(pipe).not.toHaveBeenCalled();
      expect(onStarted).not.toHaveBeenCalled();
      expect(onStopped).toHaveBeenCalledTimes(1);
    });

    it('再接続のplay待機中に切断され、その後playが失敗しても再試行しない', async () => {
      await startAndExitNormally();
      let rejectPlay: (error: Error) => void = () => undefined;
      play.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectPlay = reject; }));
      await jest.advanceTimersByTimeAsync(500);
      res.destroy();
      await flush();
      rejectPlay(new Error('network'));
      await jest.advanceTimersByTimeAsync(60000);

      expect(play).toHaveBeenCalledTimes(2);
      expect(onStopped).toHaveBeenCalledTimes(1);
    });

    it('再接続待ちの間に切断されるとタイマーを解除し、終了済みのpidへはkillしない', async () => {
      await startAndExitNormally();
      expect(jest.getTimerCount()).toBe(1);
      res.destroy();
      await flush();

      expect(jest.getTimerCount()).toBe(0);
      expect(play).toHaveBeenCalledTimes(1);
      expect(kill).not.toHaveBeenCalled();
      expect(onStopped).toHaveBeenCalledTimes(1);
    });
  });

  describe('ライブの再接続', () => {
    it('安定稼働後の終了が上限回数を超えて続いても、毎回500ms後に再接続する', async () => {
      const ffmpegs = Array.from({ length: 15 }, (_, i) => new FakeFfmpeg(1001 + i));
      ffmpegs.forEach((ffmpeg) => play.mockResolvedValueOnce(ffmpeg));
      await start();
      for (let i = 0; i < ffmpegs.length - 1; i++) {
        await jest.advanceTimersByTimeAsync(30000);
        ffmpegs[i].exit(0);
        await jest.advanceTimersByTimeAsync(499);
        expect(play).toHaveBeenCalledTimes(i + 1);
        await jest.advanceTimersByTimeAsync(1);
        expect(play).toHaveBeenCalledTimes(i + 2);
      }

      expect(onStarted).toHaveBeenCalledTimes(1);
      expect(onStopped).not.toHaveBeenCalled();
      expect(res.writableEnded).toBe(false);
    });

    it('nullと例外のどちらでも間隔を延ばして再試行し、同じレスポンスへ復帰する', async () => {
      await startAndExitNormally();
      const recovered = new FakeFfmpeg(1002);
      play.mockResolvedValueOnce(null);
      play.mockRejectedValueOnce(new Error('network'));
      play.mockResolvedValueOnce(recovered);

      await jest.advanceTimersByTimeAsync(500);
      expect(play).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(999);
      expect(play).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(play).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(1999);
      expect(play).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(1);
      expect(play).toHaveBeenCalledTimes(4);

      recovered.stdout.write('audio');
      await new Promise((resolve) => setImmediate(resolve));
      expect(res.chunks).toEqual(['audio']);
      expect(onStarted).toHaveBeenCalledTimes(1);
      expect(onStopped).not.toHaveBeenCalled();

      // 安定稼働した後は待ち時間が元に戻る
      await jest.advanceTimersByTimeAsync(30000);
      recovered.exit(0);
      await jest.advanceTimersByTimeAsync(500);
      expect(play).toHaveBeenCalledTimes(5);
    });

    it.each([
      ['null', () => play.mockResolvedValue(null)],
      ['例外', () => play.mockRejectedValue(new Error('network'))],
    ])('再接続が%sで失敗し続けると10回で打ち切り、レスポンスを終了する', async (_name, mockFailure) => {
      await startAndExitNormally();
      mockFailure();
      // 500ms + 1+2+4+8+16+30*4秒 = 151.5秒後が10回目の失敗
      await jest.advanceTimersByTimeAsync(151499);
      expect(play).toHaveBeenCalledTimes(10);
      expect(res.writableEnded).toBe(false);
      expect(onStopped).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(play).toHaveBeenCalledTimes(11);
      expect(res.writableEnded).toBe(true);

      await jest.advanceTimersByTimeAsync(600000);
      expect(res.closed).toBe(true);
      expect(play).toHaveBeenCalledTimes(11);
      expect(onStopped).toHaveBeenCalledTimes(1);
    });

    it('起動には成功するが直後に落ち続ける場合も上限で打ち切る', async () => {
      let pid = 1001;
      play.mockImplementation(async () => {
        const ffmpeg = new FakeFfmpeg(pid++);
        setTimeout(() => ffmpeg.exit(1), 100);
        return ffmpeg;
      });
      await start();
      await jest.advanceTimersByTimeAsync(600000);

      expect(play).toHaveBeenCalledTimes(10);
      expect(res.writableEnded).toBe(true);
      expect(onStarted).toHaveBeenCalledTimes(1);
      expect(onStopped).toHaveBeenCalledTimes(1);
    });
  });

  it('タイムフリーはffmpeg終了で再生終了とし、exitとcloseの両方が来てもonStoppedは1回', async () => {
    const ffmpeg = new FakeFfmpeg(1001);
    play.mockResolvedValueOnce(ffmpeg);
    await start(TIME_FREE);
    ffmpeg.exit(0);
    await jest.advanceTimersByTimeAsync(60000);

    expect(res.writableEnded).toBe(true);
    expect(res.closed).toBe(true);
    expect(play).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
    expect(onStopped).toHaveBeenCalledTimes(1);
  });

  it.each([['ライブは再試行する', undefined, 0], ['タイムフリーは再生終了とする', TIME_FREE, 1]])('ffmpegが見つからなくても例外にならず、%s', async (_name, query, stoppedCount) => {
    play.mockImplementationOnce(async () => spawn('jp-radio-no-such-command', [], { stdio: ['ignore', 'pipe', 'pipe'] }));
    play.mockResolvedValue(new FakeFfmpeg(1002));
    await start(query);
    await new Promise((resolve) => setImmediate(resolve));
    await jest.advanceTimersByTimeAsync(1000);

    expect(logger.error).toHaveBeenCalledWith('SES_E004', expect.objectContaining({ code: 'ENOENT' }));
    expect(onStopped).toHaveBeenCalledTimes(stoppedCount);
    expect(play).toHaveBeenCalledTimes(2 - stoppedCount);
    expect(res.writableEnded).toBe(stoppedCount === 1);
    expect(kill).not.toHaveBeenCalled();
  });

  it('起動後のコールバックが例外を投げても、二重にffmpegを起動しない', async () => {
    play.mockResolvedValueOnce(new FakeFfmpeg(1001));
    onStarted.mockImplementationOnce(() => { throw new Error('callback'); });
    await start();
    await jest.advanceTimersByTimeAsync(60000);

    expect(play).toHaveBeenCalledTimes(1);
    expect(res.writableEnded).toBe(false);
  });

  // レスポンスが本当に終わることを確かめるため、ここだけは実際のexpressで検証する
  it.each([
    ['ライブでnull', undefined, () => play.mockResolvedValue(null), 'Stream start error'],
    ['ライブで例外', undefined, () => play.mockRejectedValue(new Error('network')), 'Internal server error'],
    ['タイムフリーでnull', TIME_FREE, () => play.mockResolvedValue(null), 'Stream start error'],
  ])('初回失敗(%s)は再試行せず500を返してレスポンスを終了する', async (_name, timeFreeQuery, mockFailure, expectedBody) => {
    jest.useRealTimers();
    mockFailure();
    const app = express();
    let closed: Promise<void> = Promise.resolve();
    app.get('/', (_req, response) => {
      closed = new Promise((resolve) => { response.on('close', resolve); });
      createSession(timeFreeQuery).start(response);
    });
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const port = (server.address() as AddressInfo).port;
      const [status, body] = await new Promise<[number | undefined, string]>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, agent: false }, (message) => {
          let text = '';
          message.on('data', (chunk) => { text += chunk; });
          message.on('end', () => resolve([message.statusCode, text]));
        }).on('error', reject);
      });
      await closed;

      expect(status).toBe(500);
      expect(body).toBe(expectedBody);
      expect(play).toHaveBeenCalledTimes(1);
      expect(onStarted).not.toHaveBeenCalled();
      expect(onStopped).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
