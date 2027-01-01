import type { ProgInfoData } from '@/models/prog-info-model';
import { messageCatalog } from '@/utils/message-catalog';
import { addDaysToDateOnly, getProgramTimeStatus, parseRadioTime } from '@/utils/radio-time';

/** お気に入りに登録できる、配信前の番組の上限(日数)。 */
const FAVOURITE_MAX_DAYS_AHEAD = 7;

/**
 * 番組情報モーダルの表示データを組み立てる。再生系のボタンは`callMethod`でプラグインのメソッドを呼び出し、
 * `data`(explodeUriと同形式)をそのまま渡す。タイムフリー番組では、放送状態に応じてボタンを出し分ける。
 * @param data 表示する番組情報。
 * @param serviceName ボタンの呼び出し先のサービス名。
 * @param closeLabel 閉じるボタンの文言(Volumio側の翻訳を使う)。
 * @param currentRadioTime 現在のラジオ時間。
 */
export function buildProgInfoModal(data: ProgInfoData, serviceName: string, closeLabel: string, currentRadioTime: string) {
  let message = `<div>${data.artist}</div>`;
  if (data.album !== '') {
    message += `<div>${messageCatalog.get('PROGINFO_PERFORMER')}${data.album}</div>`;
  }
  message += data.info;

  const buildButton = (labelId: string, method: string) => ({
    name: messageCatalog.get(labelId),
    class: 'btn btn-info',
    emit: 'callMethod',
    payload: { endpoint: `music_service/${serviceName}`, method, data },
  });
  const { canPlay, canAddToFavourites } = resolveAvailableActions(data.uri, currentRadioTime);
  return {
    title: messageCatalog.get('PROGINFO_PROG_INFO') + data.title,
    message,
    size: 'lg',
    buttons: [
      ...(canPlay === true ? [
        buildButton('PROGINFO_PLAY', 'playFromProgInfoModal'),
        buildButton('PROGINFO_ADD_TO_QUEUE', 'addQueueFromProgInfoModal'),
      ] : []),
      ...(canAddToFavourites === true ? [buildButton('PROGINFO_ADD_TO_FAVOURITES', 'addFavouriteFromProgInfoModal')] : []),
      { name: closeLabel, class: 'btn btn-warning', emit: 'closeModals', payload: '' },
    ],
  };
}

/**
 * 番組に対してできる操作を判定する。ライブと、放送中(追っかけ再生)・放送終了後の番組は再生できる。
 * 配信前の番組は再生できず、{@link FAVOURITE_MAX_DAYS_AHEAD}日より先ならお気に入りにも登録できない。
 */
function resolveAvailableActions(uri: string, currentRadioTime: string): { canPlay: boolean; canAddToFavourites: boolean } {
  const params = new URLSearchParams(uri.split('?')[1]);
  const ft = params.get('ft');
  const to = params.get('to');
  if (ft === null || to === null || getProgramTimeStatus(ft, to, currentRadioTime) !== 'future') {
    return { canPlay: true, canAddToFavourites: true };
  }
  const lastDate = addDaysToDateOnly(parseRadioTime(currentRadioTime).date, FAVOURITE_MAX_DAYS_AHEAD);
  return { canPlay: false, canAddToFavourites: parseRadioTime(ft).date <= lastDate };
}
