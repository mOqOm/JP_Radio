import type { TimeFreeQuery } from '@/models/time-free-query-model';

/**
 * タイムフリー番組の再生位置。
 */
export interface PlaybackPosition extends TimeFreeQuery {
  // 局ID
  station: string;
  // 番組の頭からの位置(秒)
  positionSec: number;
}
