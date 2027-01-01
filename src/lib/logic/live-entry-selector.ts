import { toArray } from '@/utils/xml';

/**
 * 局ごとのstream XMLから得られる配信エントリ一覧(単一オブジェクト/配列/未定義のいずれか)から、
 * 指定した種別(ライブ/タイムフリー)かつ聴ける範囲に応じたareafreeを優先して1件選択する。
 * 該当がなければその種別の対象の先頭を返す。
 * @param rawEntries stream XMLをパースして得た配信エントリ(単一オブジェクト/配列/未定義のいずれか)。
 * @param canUseAllAreas 自分のエリア以外の局も聴ける会員かどうか。
 * @param timeFree 選びたいエントリの種別。`'0'`はライブ配信、`'1'`はタイムフリー配信。
 * @returns 選択された配信エントリ。対象が1件もなければundefined。
 */
export function selectLiveEntry(rawEntries: any, canUseAllAreas: boolean, timeFree: '0' | '1' = '0'): any | undefined {
  const entries = toArray(rawEntries);
  const targetEntries = entries.filter((entry) => String(entry['@timefree']) === timeFree);

  let preferAreaFree: string;
  if (canUseAllAreas === true) {
    preferAreaFree = '1';
  } else {
    preferAreaFree = '0';
  }

  let chosen = targetEntries.find((entry) => String(entry['@areafree']) === preferAreaFree);
  if (chosen === undefined) {
    chosen = targetEntries[0];
  }
  return chosen;
}
