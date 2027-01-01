import http from 'http';
import type { AddressInfo } from 'net';
import { httpClient } from '@/utils/http-client';

describe('httpClient (タイムアウト)', () => {
  it.each([
    ['応答が無い場合', (): void => undefined],
    ['本文の途中で止まった場合', (res: http.ServerResponse): void => { res.write('partial'); }],
  ])('%sは、15秒の制限時間で打ち切る', async (_name, respond) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(200));
    const server = http.createServer((_req, res) => respond(res)).listen(0, '127.0.0.1');
    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      await expect(httpClient.get(url)).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(spy).toHaveBeenCalledWith(15000);
    } finally {
      spy.mockRestore();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
