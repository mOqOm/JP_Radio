import ControllerJpRadio from '../src/index';
import { setRadioDelay } from '@/utils/radio-time';
import { messageCatalog } from '@/utils/message-catalog';

const LIVE_URI = 'http://localhost:9000/radiko/play/FMT';

/**
 * mpdPlugin/coreCommandをモックしたコントローラを生成する。
 */
function createController() {
  const sendMpdCommand = jest.fn().mockResolvedValue(undefined);
  const pushToastMessage = jest.fn();
  const setConsumeUpdateService = jest.fn();
  const controller = new ControllerJpRadio({
    coreCommand: { pushToastMessage, stateMachine: { setConsumeUpdateService } },
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    configManager: {},
  });
  // 本来はonStartでpluginManagerから取得するprivateフィールドのため、直接差し込む
  (controller as any).mpdPlugin = { sendMpdCommand };
  return { controller, sendMpdCommand, pushToastMessage, setConsumeUpdateService };
}

describe('ControllerJpRadio.clearAddPlayTrack', () => {
  beforeEach(() => {
    setRadioDelay(0);
    // 2026-07-25 12:30:00 JST
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 6, 25, 3, 30, 0));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    setRadioDelay(20);
  });

  it.each([
    ['放送中(live)の番組', `${LIVE_URI}?ft=20260725120000&to=20260725130000`],
    ['放送開始時刻ちょうどの番組', `${LIVE_URI}?ft=20260725123000&to=20260725130000`],
    ['放送終了済み(past)の番組', `${LIVE_URI}?ft=20260725110000&to=20260725120000`],
    ['クエリなしのライブ', LIVE_URI],
  ])('%sはURIを変えずにmpdへ渡し、トースト通知しない', async (_name, uri) => {
    const { controller, sendMpdCommand, pushToastMessage, setConsumeUpdateService } = createController();

    await controller.clearAddPlayTrack({ uri });

    expect(sendMpdCommand.mock.calls.map(([command]) => command)).toEqual(['stop', 'clear', `add "${uri}"`, 'play']);
    expect(setConsumeUpdateService).toHaveBeenCalledWith('mpd');
    expect(pushToastMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['配信前(future)の番組', 'ft=20260725130000&to=20260725140000', 'info', 'WARNING_SWITCH_LIVE_FUTURE'],
    ['toが無い不正パラメータ', 'ft=20260725120000', 'error', 'ERROR_INVALID_TIMEFREE_PARAMS'],
    ['ftが無い不正パラメータ', 'to=20260725130000', 'error', 'ERROR_INVALID_TIMEFREE_PARAMS'],
    ['桁数が不正なパラメータ', 'ft=202607251200&to=202607251300', 'error', 'ERROR_INVALID_TIMEFREE_PARAMS'],
  ])('%sはライブのURIにフォールバックし、トースト通知する', async (_name, query, level, messageId) => {
    const { controller, sendMpdCommand, pushToastMessage } = createController();

    await controller.clearAddPlayTrack({ uri: `${LIVE_URI}?${query}` });

    expect(sendMpdCommand.mock.calls.map(([command]) => command)).toEqual(['stop', 'clear', `add "${LIVE_URI}"`, 'play']);
    expect(pushToastMessage).toHaveBeenCalledTimes(1);
    expect(pushToastMessage).toHaveBeenCalledWith(level, messageCatalog.get('APP_TITLE'), messageCatalog.get(messageId));
  });
});
