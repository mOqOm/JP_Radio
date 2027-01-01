import fs from 'fs';
import os from 'os';
import path from 'path';
import PlaybackHistoryService from '@/services/playback-history-service';
import type { PlaybackPosition } from '@/models/playback-position-model';

describe('PlaybackHistoryService', () => {
  const onSaveError = jest.fn();
  let dir: string;
  let filePath: string;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-07-26T12:00:00+09:00'));
    onSaveError.mockReset();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-radio-history-'));
    filePath = path.join(dir, 'history.json');
  });

  afterEach(() => {
    jest.useRealTimers();
    fs.rmSync(dir, { recursive: true });
  });

  /** 2026-07-25の指定時から始まる60分番組。 */
  function position(hour: number, positionSec: number, date = '20260725'): PlaybackPosition {
    return { station: 'TBS', ft: `${date}${hour}0000`, to: `${date}${hour + 1}0000`, positionSec };
  }

  it('複数の番組の位置を最後に聴いた順に覚え、読み直しても残る', () => {
    const history = new PlaybackHistoryService(filePath, onSaveError);
    history.record(position(13, 600));
    history.record(position(14, 300));
    history.record(position(13, 700));
    history.flush();

    const reloaded = new PlaybackHistoryService(filePath, onSaveError);
    expect(reloaded.list()).toEqual([position(13, 700), position(14, 300)]);
    expect(reloaded.findPosition('TBS', position(14, 0))).toBe(300);
    expect(reloaded.findPosition('QRR', position(14, 0))).toBe(0);
  });

  it('残り30秒以内まで聴いた番組は取り除く', () => {
    const history = new PlaybackHistoryService(filePath, onSaveError);
    history.record(position(13, 3569));
    expect(history.list()).toHaveLength(1);
    history.record(position(13, 3570));
    expect(history.list()).toEqual([]);
  });

  it('再生中の保存は1分に1回にまとめる', () => {
    const history = new PlaybackHistoryService(filePath, onSaveError);
    for (let sec = 5; sec <= 55; sec += 5) {
      history.record(position(13, sec));
      jest.advanceTimersByTime(5000);
    }
    expect(fs.existsSync(filePath)).toBe(false);
    jest.advanceTimersByTime(5000);
    expect(new PlaybackHistoryService(filePath, onSaveError).list()).toEqual([position(13, 55)]);
  });

  it('20件を超えた分と、放送から30日を過ぎた番組は捨てる', () => {
    const history = new PlaybackHistoryService(null, onSaveError);
    history.record(position(12, 60, '20260625'));
    history.record(position(12, 60, '20260626'));
    expect(history.list()).toEqual([position(12, 60, '20260626')]);
    for (let day = 1; day <= 21; day++) {
      history.record(position(12, 60, `202607${String(day).padStart(2, '0')}`));
    }
    expect(history.list()).toHaveLength(20);
    expect(history.list()[19].ft).toBe('20260702120000');
  });

  it.each(['{', '{}', '[{"station":"TBS"},null,1]'])('壊れたファイル(%s)は無視する', (content) => {
    fs.writeFileSync(filePath, content);
    expect(new PlaybackHistoryService(filePath, onSaveError).list()).toEqual([]);
  });

  it('保存できない場合は例外にせず通知する', () => {
    const history = new PlaybackHistoryService(path.join(dir, 'missing', 'history.json'), onSaveError);
    history.record(position(13, 60));
    history.flush();
    expect(onSaveError).toHaveBeenCalledTimes(1);
  });
});
