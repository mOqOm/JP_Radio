/**
 * 番組検索APIの応答のうち、使う項目。
 */
export interface RadikoSearchResponse {
  data?: RadikoSearchProgram[];
}

export interface RadikoSearchProgram {
  station_id: string;
  // 放送日(`'yyyyMMdd'`、5時区切り)
  program_date: string;
  // 放送開始・終了の実時刻(`'yyyy-MM-dd HH:mm:ss'`)
  start_time: string;
  end_time: string;
  title: string;
  performer: string;
  img: string;
  // タイムフリーで聴けるか(エリア内・エリア外)。2なら聴けない
  ts_in_ng: number;
  ts_out_ng: number;
}
