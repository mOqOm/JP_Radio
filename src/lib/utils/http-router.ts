import http from 'http';

/** 受け付けたリクエストのうち、ルートの処理に必要な部分。 */
export interface RouteRequest {
  /** リクエストされたパス(クエリを含む)。 */
  url: string;
  /** パスの`:name`の部分に入っていた値(デコード済み)。 */
  params: Record<string, string>;
  query: URLSearchParams;
}

export type RouteHandler = (req: RouteRequest, res: http.ServerResponse) => void | Promise<void>;

interface Route {
  segments: string[];
  handler: RouteHandler;
}

/**
 * 本文を1度に返してレスポンスを終える。
 */
export function sendBody(res: http.ServerResponse, statusCode: number, body: string | Buffer, contentType = 'text/plain; charset=utf-8'): void {
  res.writeHead(statusCode, { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function splitPath(pathname: string): string[] {
  return pathname.split('/').filter((segment) => segment !== '');
}

/**
 * 同じ機器内のmpd/ffmpegからのGETだけを受け付ける、最小限のHTTPサーバー。
 * 数本のルートに必要な範囲に限定し、Expressのようなミドルウェアの仕組みは持たない。
 */
export default class HttpRouter {
  private readonly routes: Route[] = [];

  /**
   * @param onError ルートの処理中に起きた例外の通知先。
   */
  constructor(private readonly onError: (error: any) => void) { }

  /**
   * GETのルートを登録する。
   * @param path パス。`:name`の部分は任意の値に一致し、`params.name`で受け取れる。
   */
  get(path: string, handler: RouteHandler): void {
    this.routes.push({ segments: splitPath(path), handler });
  }

  /**
   * 待ち受けを開始する。
   * @param onListening 待ち受けを開始できた時に呼ばれる。
   */
  listen(port: number, host: string, onListening?: () => void): http.Server {
    return http.createServer((req, res) => { void this.#handle(req, res); }).listen(port, host, onListening);
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = req.url ?? '/';
      const queryIndex = url.indexOf('?');
      const pathname = queryIndex < 0 ? url : url.slice(0, queryIndex);
      const query = new URLSearchParams(queryIndex < 0 ? '' : url.slice(queryIndex + 1));
      let segments: string[];
      try {
        segments = splitPath(pathname).map(decodeURIComponent);
      } catch {
        sendBody(res, 400, 'Bad Request');
        return;
      }

      for (const route of this.routes) {
        const params = this.#match(route.segments, segments);
        if (params !== null && (req.method === 'GET' || req.method === 'HEAD')) {
          await route.handler({ url, params, query }, res);
          return;
        }
      }
      sendBody(res, 404, 'Not Found');
    } catch (error: any) {
      this.onError(error);
      if (res.headersSent === false) {
        sendBody(res, 500, 'Internal Server Error');
      } else {
        res.end();
      }
    }
  }

  #match(routeSegments: string[], segments: string[]): Record<string, string> | null {
    if (routeSegments.length !== segments.length) {
      return null;
    }
    const params: Record<string, string> = {};
    for (const [index, routeSegment] of routeSegments.entries()) {
      if (routeSegment.startsWith(':') === true) {
        params[routeSegment.slice(1)] = segments[index];
      } else if (routeSegment !== segments[index]) {
        return null;
      }
    }
    return params;
  }
}
