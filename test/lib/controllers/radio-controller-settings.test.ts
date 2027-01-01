import http from 'http';
import type { AddressInfo } from 'net';
import { PassThrough } from 'stream';
import RadioController from '@/controllers/radio-controller';
import ProgramService from '@/services/program-service';
import RadikoService from '@/services/radiko-service';
import { LoggerEx } from '@/utils/logger';
import type { LoginAccount } from '@/models/auth-model';

jest.mock('@/services/program-service');

const ACCOUNT = { mail: 'a', pass: 'b' } as unknown as LoginAccount;

async function getFreePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => { server.close(resolve); });
  return port;
}

/** 応答のステータスコードを返す。接続できなければnull。 */
function fetchStatus(port: number): Promise<number | null> {
  return new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/radiko/', agent: false }, (res) => {
      res.resume();
      resolve(res.statusCode ?? null);
    }).on('error', () => resolve(null));
  });
}

describe('RadioControllerの設定の反映', () => {
  let radio: RadioController;
  let port: number;
  let toast: jest.Mock;
  let init: jest.SpyInstance;

  beforeEach(async () => {
    init = jest.spyOn(RadikoService.prototype, 'init').mockResolvedValue(undefined);
    (ProgramService.prototype.updatePrograms as jest.Mock).mockResolvedValue([]);
    toast = jest.fn();
    port = await getFreePort();
    const logger = new LoggerEx({ info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Console);
    radio = new RadioController(port, logger, null, { pushToastMessage: toast, servicePushState: jest.fn() }, 'jp_radio');
    await radio.start();
  });

  afterEach(async () => {
    await radio.stop();
    jest.restoreAllMocks();
  });

  it('新しいポートに切り替え、再生していなければ元のポートを閉じる', async () => {
    const newPort = await getFreePort();
    await radio.changePort(newPort);
    expect(await fetchStatus(newPort)).toBe(200);
    expect(await fetchStatus(port)).toBeNull();
    expect(radio.toPlayUri(`http://localhost:${port}/radiko/play/TBS`)).toBe(`http://localhost:${newPort}/radiko/play/TBS`);
  });

  it('再生中は元のポートも使え、再生が終わると閉じる。元のポートにも戻せる', async () => {
    const stream = new PassThrough();
    const active: Set<unknown> = (radio as any).activeStreams;
    active.add(stream);
    const newPort = await getFreePort();
    await radio.changePort(newPort);
    expect([await fetchStatus(port), await fetchStatus(newPort)]).toEqual([200, 200]);
    await radio.changePort(port);
    await radio.changePort(newPort);
    expect([await fetchStatus(port), await fetchStatus(newPort)]).toEqual([200, 200]);
    active.delete(stream);
    await radio.changePort(port);
    expect([await fetchStatus(port), await fetchStatus(newPort)]).toEqual([200, null]);
  });

  it('停止すると、再生中の接続を切断する', async () => {
    const stream = new PassThrough();
    (radio as any).activeStreams.add(stream);
    await radio.stop();
    expect(stream.destroyed).toBe(true);
  });

  it('新しいポートが使用中なら例外になり、元のポートで動き続ける', async () => {
    const other = http.createServer();
    await new Promise<void>((resolve) => { other.listen(0, '127.0.0.1', resolve); });
    await expect(radio.changePort((other.address() as AddressInfo).port)).rejects.toThrow('EADDRINUSE');
    other.close();
    expect(await fetchStatus(port)).toBe(200);
  });

  it('アカウントは、局一覧を取得できてから切り替える', async () => {
    const before = (radio as any).radikoService;
    let finish!: () => void;
    init.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    jest.spyOn(RadikoService.prototype, 'needsLoginRetry').mockReturnValue(false);
    jest.spyOn(RadikoService.prototype, 'memberType', 'get').mockReturnValue('Free');
    const updating = radio.updateLoginAccount(ACCOUNT);
    expect((radio as any).radikoService).toBe(before);
    finish();
    await updating;
    expect((radio as any).radikoService).not.toBe(before);
    expect(toast).toHaveBeenLastCalledWith('success', expect.any(String), expect.stringContaining('無料会員'));
    expect(radio.getLoginStatusText('a@example.com')).toContain('a@example.com');
    expect(radio.canUseAllAreas).toBe(false);
  });

  it('通信に失敗したら元のまま再試行を予約し、停止すると取り消す', async () => {
    const before = (radio as any).radikoService;
    init.mockRejectedValue(new Error('offline'));
    await radio.updateLoginAccount(ACCOUNT);
    expect((radio as any).radikoService).toBe(before);
    expect((radio as any).accountRetryTimer).not.toBeNull();
    await radio.stop();
    expect((radio as any).accountRetryTimer).toBeNull();
  });

  it('切り替え中に別のアカウントを保存したら、後のものだけを使う', async () => {
    const finishes: (() => void)[] = [];
    init.mockImplementation(() => new Promise<void>((resolve) => { finishes.push(resolve); }));
    const first = radio.updateLoginAccount(ACCOUNT);
    const second = radio.updateLoginAccount(null);
    finishes[1]();
    await second;
    const current = (radio as any).radikoService;
    finishes[0]();
    await first;
    expect((radio as any).radikoService).toBe(current);
    expect((radio as any).loginAccount).toBeNull();
  });

  it('切り替え中に停止したら、切り替えない', async () => {
    let finish!: () => void;
    init.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const updating = radio.updateLoginAccount(null);
    await radio.stop();
    finish();
    await updating;
    expect((radio as any).radikoService).toBeNull();
  });
});
