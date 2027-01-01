import { spawn } from 'child_process';
import RadikoService from '@/services/radiko-service';
import { httpClient } from '@/utils/http-client';
import { LoggerEx } from '@/utils/logger';

jest.mock('child_process', () => ({ spawn: jest.fn(() => ({})) }));
jest.mock('@/utils/http-client', () => ({
  ...jest.requireActual('@/utils/http-client'),
  httpClient: { get: jest.fn(), post: jest.fn() },
}));

const mockGet = httpClient.get as jest.Mock;
const mockSpawn = spawn as unknown as jest.Mock;

const STREAM_XML = '<urls><url timefree="0" areafree="0"><playlist_create_url>https://stream.example/create</playlist_create_url></url></urls>';
/** マスタープレイリストが返すメディアプレイリストURL。 */
let medialistUrl: string;

function createRadiko(): RadikoService {
  const logger = new LoggerEx({ info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Console);
  const radiko = new RadikoService(logger, 9000);
  (radiko as any).token = 'token';
  radiko.stations.set('TBS', {} as any);
  return radiko;
}

/** ffmpegに渡された中継URLから、中継先(`url`パラメータ)を取り出す。 */
function lastProxiedUrl(): string | null {
  const args: string[] = mockSpawn.mock.calls[mockSpawn.mock.calls.length - 1][1];
  return new URL(args[args.indexOf('-i') + 1]).searchParams.get('url');
}

describe('RadikoService.fetchMedialist (中継先の制限)', () => {
  beforeEach(() => {
    mockSpawn.mockClear();
    mockGet.mockReset().mockImplementation(async (url: string) => {
      if (url.includes('/station/stream/') === true) {
        return { body: STREAM_XML, headers: {}, statusCode: 200 };
      }
      if (url.startsWith('https://stream.example/create') === true) {
        return { body: `#EXTM3U\n${medialistUrl}\n`, headers: {}, statusCode: 200 };
      }
      return { body: Buffer.from('playlist'), headers: {}, statusCode: 200 };
    });
  });

  it('play()が取得したURLは、何度でも中継できる(プラグイン再起動後の別インスタンスでも)', async () => {
    medialistUrl = 'https://stream.example/medialist?session=a&b=1';
    await createRadiko().play('TBS');

    const url = lastProxiedUrl();
    expect(url).toBe(medialistUrl);
    const restarted = createRadiko();
    for (let i = 0; i < 2; i++) {
      expect((await restarted.fetchMedialist(url!, 'token')).body.toString()).toBe('playlist');
    }
  });

  it.each(['http://192.168.0.1/', 'http://169.254.169.254/', 'https://stream.example/other', ''])('取得していないURL(%s)は通信せずに拒否する', async (url) => {
    await expect(createRadiko().fetchMedialist(url, 'token')).rejects.toThrow('not issued');
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('保持件数を超えた古いURLは拒否する', async () => {
    const radiko = createRadiko();
    for (let i = 0; i <= 20; i++) {
      medialistUrl = `https://stream.example/medialist?session=n${i}`;
      await radiko.play('TBS');
    }
    await expect(radiko.fetchMedialist('https://stream.example/medialist?session=n0', 'token')).rejects.toThrow('not issued');
    await expect(radiko.fetchMedialist('https://stream.example/medialist?session=n1', 'token')).resolves.toBeDefined();
  });
});
