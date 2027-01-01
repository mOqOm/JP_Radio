import http from 'http';
import type { AddressInfo } from 'net';
import HttpRouter, { sendBody } from '@/utils/http-router';

describe('HttpRouter', () => {
  const onError = jest.fn();
  let server: http.Server;

  beforeEach(async () => {
    onError.mockReset();
    const router = new HttpRouter(onError);
    router.get('/radiko/', (_req, res) => sendBody(res, 200, 'index'));
    router.get('/radiko/play/:stationID', (req, res) => sendBody(res, 200, JSON.stringify([req.params, [...req.query], req.url])));
    router.get('/error', async () => { throw new Error('失敗'); });
    router.get('/error-after-start', async (_req, res) => {
      res.write('途中まで');
      throw new Error('失敗');
    });
    server = router.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  function request(path: string, method = 'GET'): Promise<[number | undefined, string]> {
    return new Promise((resolve, reject) => {
      http.request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path, method, agent: false }, (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve([res.statusCode, text]));
      }).on('error', reject).end();
    });
  }

  it('パスの値とクエリをデコードして渡す', async () => {
    const path = '/radiko/play/%E5%B1%80?ft=1&url=http%3A%2F%2Fa%2F%3Fb%3Dc';
    const [status, body] = await request(path);
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual([{ stationID: '局' }, [['ft', '1'], ['url', 'http://a/?b=c']], path]);
  });

  it.each(['/radiko', '/radiko/'])('末尾の/の有無を区別しない(%s)', async (path) => {
    expect(await request(path)).toEqual([200, 'index']);
  });

  it.each([
    ['/radiko/play', 'GET', 404],
    ['/radiko/play/TBS/extra', 'GET', 404],
    ['/radiko/play/TBS', 'POST', 404],
    ['/radiko/play/%', 'GET', 400],
  ])('%s(%s)は%dを返す', async (path, method, expected) => {
    expect((await request(path, method))[0]).toBe(expected);
  });

  it('処理中の例外は通知し、レスポンスを必ず終える', async () => {
    expect((await request('/error'))[0]).toBe(500);
    expect(await request('/error-after-start')).toEqual([200, '途中まで']);
    expect(onError).toHaveBeenCalledTimes(2);
  });
});
