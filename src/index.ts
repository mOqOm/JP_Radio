import fs from 'fs';
import path from 'path';
import libQ from 'kew';
import RadioController from '@/controllers/radio-controller';
import { BrowseResult } from '@/models/browse-result-model';
import { buildProgInfoModal } from '@/views/prog-info-view';
import { createLoginAccount } from '@/logic/login-account';
import { messageCatalog } from '@/utils/message-catalog';
import PluginConfig from '@/utils/plugin-config';
import SecretStore from '@/utils/secret-store';
import { I18N_DIR, UI_CONFIG_PATH, ASSETS_IMAGES_DIR } from '@/utils/plugin-paths';
import type { TimeFreeQuery } from '@/models/time-free-query-model';
import type { ProgInfoData } from '@/models/prog-info-model';
import { AREA_KANJI, AREA_REGIONS } from '@/consts/area-name';
import { LoggerEx } from '@/utils/logger';
import { getCurrentRadioTime, getCurrentRadioDate, getProgramTimeStatus, parseRadioTime, setRadioDelay } from '@/utils/radio-time';

export = ControllerJpRadio;

/** 内部サーバーのポート番号の初期値。 */
const DEFAULT_SERVICE_PORT = 9000;
/** 設定できるポート番号の範囲(UIConfig.jsonの`servicePort`と揃える)。 */
const SERVICE_PORT_RANGE = { min: 1024, max: 65535 };
/** 設定できるネットワーク遅延補正値(秒)の範囲(UIConfig.jsonの`networkDelay`と揃える)。 */
const NETWORK_DELAY_RANGE = { min: 0, max: 300 };

/**
 * 非同期の処理を実行し、結果をkewのPromiseで返す。Volumioは、呼び出したメソッドがkewのPromiseを返すことを前提にしているため、
 * Volumioから呼ばれるメソッドは`async`にせずこれで包む。
 */
function toKewPromise<T>(task: () => Promise<T>): Promise<T> {
  const defer = libQ.defer();
  task().then((value) => defer.resolve(value), (error: any) => defer.reject(error));
  return defer.promise;
}

/**
 * Volumio4のmusic_serviceプラグインとして登録されるコントローラ。
 * Volumioのコア(CoreCommandRouter/CorePlayQueue)から各ライフサイクルメソッドを呼び出され、
 * 実際のRadikoストリーミング処理は{@link RadioController}(内部HTTPサーバ)に委譲する。
 *
 * Volumioは一部のメソッドの戻り値に対して`.fail()`(kewのAPI)を呼び出すため、
 * それらのメソッドはネイティブPromiseではなくkew(`libQ`)ベースで実装する必要がある。
 */
class ControllerJpRadio {
  private context: any;
  private commandRouter: any;
  private logger: LoggerEx;
  private configManager: any;
  private config: PluginConfig | null = null;
  /** パスワードの暗号化に使う。{@link config}と同時に用意する。 */
  private secretStore: SecretStore | null = null;
  /** 途中まで聴いた番組の再生位置の保存先(設定ファイルと同じ場所)。 */
  private historyPath: string | null = null;
  private readonly serviceName = 'jp_radio';
  private appRadio: RadioController | null = null;
  private mpdPlugin: any;

  /**
   * @param context Volumioコアから渡されるプラグインコンテキスト(coreCommand/logger/configManagerを含む)。
   */
  constructor(context: any) {
    this.context = context;
    this.commandRouter = context.coreCommand;
    this.logger = new LoggerEx(context.logger);
    this.configManager = context.configManager;
  }

  /**
   * onStop→onStartの順に実行してプラグインを起動し直す。ポートの競合で起動に失敗した後、ポートを変更した時に使う。
   */
  async restartPlugin(): Promise<void> {
    this.logger.info('IDX_I027');
    try {
      await this.onStop();
      await this.onStart();
    } catch {
      this.commandRouter.pushToastMessage(
        'error',
        messageCatalog.get('RESTART_FAILED_TITLE'),
        messageCatalog.get('RESTART_FAILED_MESSAGE'),
      );
    }
  }

  /**
   * 再起動不要で即時反映される設定を保存した際に表示する軽量なトースト通知。
   */
  private pushSettingsSavedToast(): void {
    this.commandRouter.pushToastMessage('success', messageCatalog.get('APP_TITLE'), messageCatalog.get('SETTINGS_SAVED'));
  }

  /**
   * UIConfig.jsonのselect要素(`content.value`/`content.options`)に現在値を反映する。
   * `content.options[].label`はこの時点で既に`i18nJson`によって翻訳済みの文字列になっている。
   * @param content UIConfig.jsonのselect要素(`value`/`options`を持つオブジェクト)。
   * @param currentValue 現在の設定値。
   */
  private populateSelectValue(content: any, currentValue: string): void {
    content.value.value = currentValue;
    for (const option of content.options) {
      if (option.value === currentValue) {
        content.value.label = option.label;
        break;
      }
    }
  }

  /**
   * config.jsonから数値設定を取得する。旧バージョンからのアップグレードで永続化済み設定ファイルに
   * まだキーが存在しない場合、`config.get()`は`undefined`を返し`Number(undefined)`は`NaN`になってしまう
   * (例: node-cronのパターン文字列に混入してクラッシュする)ため、`NaN`ならデフォルト値にフォールバックする。
   * @param key 設定キー。
   * @param defaultValue キーが未設定または不正な場合に使うデフォルト値。
   */
  private getConfigNumber(key: string, defaultValue: number): number {
    const num = Number(this.config?.get(key));
    return isNaN(num) ? defaultValue : num;
  }

  /**
   * 設定画面の数値入力を検証する。空欄は`Number('')`で0になってしまうため、明示的に不正とする。
   * @param input 入力値。
   * @param range 許可する範囲(両端を含む)。
   * @returns 範囲内の整数ならその値、それ以外はnull。
   */
  private parseIntegerInput(input: unknown, range: { min: number; max: number }): number | null {
    const text = String(input ?? '').trim();
    const num = Number(text);
    if (text === '' || Number.isInteger(num) === false || num < range.min || num > range.max) {
      return null;
    }
    return num;
  }

  /**
   * 設定画面(`radikoAreas.<areaId>`、`AREA_REGIONS`に含まれる全エリアID。都道府県の`JP1`~`JP47`に
   * 加え、全国ネット局用の`NATIONWIDE_AREA_ID`も含む)で選択済みのエリアIDの一覧を返す。
   * 何も選択されていなければ空配列(→全国47エリアを取得するデフォルト動作)。
   */
  private getRadikoAreaIds(): string[] {
    if (this.config === null) {
      return [];
    }
    const areaIds: string[] = [];
    for (const region of AREA_REGIONS) {
      for (const areaId of region.areaIds) {
        if (this.config.get(`radikoAreas.${areaId}`) === true) {
          areaIds.push(areaId);
        }
      }
    }
    return areaIds;
  }

  /**
   * 保存済みのパスワードを読む。以前のバージョンが平文で保存していた場合は、暗号化して保存し直す。
   * @returns 未設定、または復号できない場合は空文字。
   */
  private loadRadikoPass(): string {
    const stored: string = this.config?.get('radikoPass') ?? '';
    if (stored === '' || this.secretStore === null) {
      return '';
    }
    try {
      const radikoPass = this.secretStore.decrypt(stored);
      if (SecretStore.isEncrypted(stored) === false) {
        this.config?.set('radikoPass', this.secretStore.encrypt(stored));
      }
      return radikoPass;
    } catch (error: any) {
      this.logger.error('IDX_E018', error);
      // 平文を読めたが暗号化し直せなかっただけなら、そのまま使う
      return SecretStore.isEncrypted(stored) === true ? '' : stored;
    }
  }

  /**
   * 開いている設定画面に、最新のログイン状態を表示し直す。
   */
  private refreshSettingsPage(): void {
    this.getUIConfig().then(
      (uiconf) => this.commandRouter.broadcastMessage('pushUiConfig', uiconf),
      () => undefined, // 失敗はgetUIConfigがログに残す
    );
  }

  /**
   * エリア選択設定(`radiko_areas`)セクションの内容を、地域ごとにグループ化して動的に構築する。
   * この時点(`i18nJson`実行後)に新規追加する項目は翻訳の対象外になるため、ラベル等は
   * ここで直接最終的な文字列を組み立てる({@link messageCatalog}を使うのはそのため)。
   * @param section UIConfig.jsonの`radiko_areas`セクションオブジェクト。
   */
  private async populateRadikoAreasSection(section: any): Promise<void> {
    if (this.appRadio === null || this.config === null) {
      return;
    }
    section.hidden = false;
    section.content = [];
    section.saveButton.data = [];

    const myAreaInfo = await this.appRadio.getMyAreaId();
    const [myAreaId] = myAreaInfo.split('/');

    for (const region of AREA_REGIONS) {
      section.content.push({ label: region.name });
      for (const areaId of region.areaIds) {
        let label = AREA_KANJI.get(areaId);
        if (label === undefined) {
          label = areaId;
        }
        if (areaId === myAreaId) {
          label += messageCatalog.get('RADIKO_MY_AREA');
        }
        let value = this.config.get(`radikoAreas.${areaId}`);
        if (value !== true) {
          value = false;
        }
        section.content.push({
          id: areaId,
          element: 'switch',
          label,
          value,
          description: this.appRadio.getAreaStations(areaId).join(', '),
        });
        section.saveButton.data.push(areaId);
      }
      section.content.push({ label: '' });
    }
  }

  /**
   * UI設定画面で入力されたサービスポート番号・ネットワーク遅延補正値を保存し、再起動無しで反映する。
   * どちらかが空欄や範囲外の場合と、新しいポートが使用中の場合は、何も保存せずにトースト通知する。
   * @param data 保存ボタンから渡される入力値。
   */
  saveNetworkSetting(data: { servicePort: string; networkDelay: string }): Promise<void> {
    return toKewPromise(async () => {
      this.logger.info('IDX_I028');
      if (this.config === null) {
        return;
      }
      const newPort = this.parseIntegerInput(data.servicePort, SERVICE_PORT_RANGE);
      const newDelay = this.parseIntegerInput(data.networkDelay, NETWORK_DELAY_RANGE);
      if (newPort === null || newDelay === null) {
        this.commandRouter.pushToastMessage('error', messageCatalog.get('APP_TITLE'), messageCatalog.get(
          'ERROR_INVALID_NETWORK_SETTING',
          SERVICE_PORT_RANGE.min, SERVICE_PORT_RANGE.max, NETWORK_DELAY_RANGE.min, NETWORK_DELAY_RANGE.max,
        ));
        return;
      }
      const portChanged = this.config.get('servicePort') !== newPort;
      const delayChanged = this.config.get('networkDelay') !== newDelay;
      if (portChanged === false && delayChanged === false) {
        return;
      }
      // ポートの競合で起動に失敗している場合は、切り替えではなく起動し直す
      const needsStart = portChanged === true && this.appRadio !== null && this.appRadio.isListening === false;
      if (portChanged === true && needsStart === false) {
        try {
          await this.appRadio?.changePort(newPort);
        } catch (error: any) {
          this.logger.error('IDX_E017', error);
          this.commandRouter.pushToastMessage('error', messageCatalog.get('APP_TITLE'), messageCatalog.get('ERROR_PORT_CHANGE_FAILED', newPort));
          return;
        }
      }

      if (portChanged === true) {
        this.config.set('servicePort', newPort);
      }
      if (delayChanged === true) {
        this.config.set('networkDelay', newDelay);
        setRadioDelay(newDelay);
        this.appRadio?.updateNetworkDelay();
      }
      if (needsStart === true) {
        await this.restartPlugin();
        return;
      }
      if (portChanged === true && this.appRadio !== null) {
        this.updateQueueUris();
        await this.migrateFavourites().catch((error: any) => this.logger.error('IDX_E015', error));
      }
      this.pushSettingsSavedToast();
    });
  }

  /**
   * 再生キューにあるこのプラグインの項目のURIを、現在のポートのものに書き換える。
   */
  private updateQueueUris(): void {
    const { playQueue } = this.commandRouter.stateMachine;
    let changed = false;
    for (const item of playQueue.arrayQueue) {
      const uri = item.service === this.serviceName ? this.appRadio?.toPlayUri(item.uri) ?? item.uri : item.uri;
      if (uri !== item.uri) {
        item.uri = uri;
        changed = true;
      }
    }
    if (changed === true) {
      playQueue.saveQueue();
      this.commandRouter.volumioPushQueue(playQueue.arrayQueue);
    }
  }

  /**
   * UI設定画面で入力されたRadikoプレミアム会員のアカウント情報を保存し、変更があれば再起動無しでログインし直す。
   * ログインには時間がかかるため完了を待たず、結果はトースト通知で知らせる。
   * @param data 保存ボタンから渡される入力値。
   */
  saveRadikoAccount(data: { radikoUser: string; radikoPass: string }): Promise<void> {
    return toKewPromise(async () => {
      this.logger.info('IDX_I029');
      if (this.config === null) {
        return;
      }
      const savedUser = this.config.get('radikoUser') ?? '';
      const savedPass = this.loadRadikoPass();
      const radikoUser = (data.radikoUser ?? '').trim();
      let radikoPass = radikoUser === '' ? '' : data.radikoPass ?? '';
      if (radikoUser !== '' && radikoPass === '') {
        // 保存済みのパスワードは画面に表示しないため、空欄なら変更なしとして扱う
        if (radikoUser !== savedUser || savedPass === '') {
          this.commandRouter.pushToastMessage('error', messageCatalog.get('APP_TITLE'), messageCatalog.get('ACCOUNT_PASSWORD_REQUIRED'));
          return;
        }
        radikoPass = savedPass;
      }
      if (radikoUser === savedUser && radikoPass === savedPass) {
        return;
      }
      let storedPass = '';
      if (radikoPass !== '') {
        try {
          storedPass = this.secretStore!.encrypt(radikoPass);
        } catch (error: any) {
          // 平文では保存しない
          this.logger.error('IDX_E018', error);
          this.commandRouter.pushToastMessage('error', messageCatalog.get('APP_TITLE'), messageCatalog.get('ERROR_GENERIC'));
          return;
        }
      }
      this.config.set('radikoUser', radikoUser);
      this.config.set('radikoPass', storedPass);
      if (this.appRadio === null || this.appRadio.isListening === false) {
        this.pushSettingsSavedToast();
        return;
      }
      this.commandRouter.pushToastMessage('info', messageCatalog.get('APP_TITLE'), messageCatalog.get('ACCOUNT_CHECKING'));
      void this.appRadio.updateLoginAccount(createLoginAccount(radikoUser, radikoPass)).then(() => this.refreshSettingsPage());
    });
  }

  /**
   * UI設定画面で選択されたブラウズ動作(ライブ/タイムフリー選択時に直接再生するか、
   * 番組情報モーダルを表示するか)を保存する。ブラウズ時に都度参照される設定のため、
   * {@link RadioController.updateBrowseMode}で即座に反映でき、再起動は不要。
   * @param data 保存ボタンから渡される選択値。
   */
  saveBrowseModeSetting(data: { browseMode1: { value: string }; browseMode2: { value: string } }): Promise<void> {
    return toKewPromise(async () => {
      this.logger.info('IDX_I030');
      if (this.config === null) {
        return;
      }
      let updated = false;
      if (this.config.get('browseMode1') !== data.browseMode1.value) {
        updated = true;
      }
      if (this.config.get('browseMode2') !== data.browseMode2.value) {
        updated = true;
      }
      if (updated === true) {
        this.config.set('browseMode1', data.browseMode1.value);
        this.config.set('browseMode2', data.browseMode2.value);
        this.appRadio?.updateBrowseMode(data.browseMode1.value, data.browseMode2.value);
        this.pushSettingsSavedToast();
      }
    });
  }

  /**
   * UI設定画面で選択されたタイムフリー再生速度を保存する。再生開始時に都度参照される設定のため、
   * {@link RadioController.updateTempo}で即座に反映でき、再起動は不要。
   * @param data 保存ボタンから渡される選択値。
   */
  saveTempoSetting(data: { tempo: { value: string } }): Promise<void> {
    return toKewPromise(async () => {
      this.logger.info('IDX_I031');
      if (this.config === null) {
        return;
      }
      if (this.config.get('tempo') !== data.tempo.value) {
        this.config.set('tempo', data.tempo.value);
        this.appRadio?.updateTempo(Number(data.tempo.value));
        this.pushSettingsSavedToast();
      }
    });
  }

  /**
   * UI設定画面で選択されたアルバムアート取得方式を保存する。表示時に都度参照される設定のため、
   * {@link RadioController.updateAlbumartType}で即座に反映でき、再起動は不要。
   * @param data 保存ボタンから渡される選択値。
   */
  saveAlbumartSetting(data: { albumartType: { value: string } }): Promise<void> {
    return toKewPromise(async () => {
      this.logger.info('IDX_I032');
      if (this.config === null) {
        return;
      }
      if (this.config.get('albumartType') !== data.albumartType.value) {
        this.config.set('albumartType', data.albumartType.value);
        this.appRadio?.updateAlbumartType(data.albumartType.value);
        this.pushSettingsSavedToast();
      }
    });
  }

  /**
   * UI設定画面の「局ロゴキャッシュのクリア」ボタンから呼ばれる。ローカルにキャッシュした局ロゴ画像
   * (`assets/images/*_logo.png`)を削除し、radikoから取得し直す。
   */
  clearStationLogoCache(): Promise<void> {
    return toKewPromise(async () => {
      this.logger.info('IDX_I021');
      try {
        const files: string[] = await fs.promises.readdir(ASSETS_IMAGES_DIR).catch(() => [] as string[]);
        const logoFiles = files.filter((file: string) => file.endsWith('_logo.png'));
        await Promise.all(logoFiles.map((file: string) => fs.promises.unlink(path.join(ASSETS_IMAGES_DIR, file))));
        this.commandRouter.pushToastMessage('success', messageCatalog.get('APP_TITLE'), messageCatalog.get('STATION_LOGO_CLEAR'));
        this.appRadio?.refreshStationLogos();
      } catch (error: any) {
        this.logger.error('IDX_E012', error);
        this.commandRouter.pushToastMessage('error', messageCatalog.get('APP_TITLE'), messageCatalog.get('ERROR_GENERIC'));
      }
    });
  }

  /**
   * UI設定画面で入力/選択された番組表のデフォルト表示期間・日時表示書式を保存する。番組表表示時に
   * 都度参照される設定のため、{@link RadioController.updateTimetableDisplay}で即座に反映でき、再起動は不要。
   * @param data 保存ボタンから渡される入力値。
   */
  saveTimetableDisplaySetting(data: {
    programPeriodFrom: string;
    programPeriodTo: string;
    timeFormat: { value: string };
  }): Promise<void> {
    return toKewPromise(async () => {
      this.logger.info('IDX_I033');
      if (this.config === null) {
        return;
      }
      const newFrom = Number(data.programPeriodFrom);
      const newTo = Number(data.programPeriodTo);
      let updated = false;
      if (isNaN(newFrom) === false && this.config.get('programPeriodFrom') !== newFrom) {
        this.config.set('programPeriodFrom', newFrom);
        updated = true;
      }
      if (isNaN(newTo) === false && this.config.get('programPeriodTo') !== newTo) {
        this.config.set('programPeriodTo', newTo);
        updated = true;
      }
      if (this.config.get('timeFormat') !== data.timeFormat.value) {
        this.config.set('timeFormat', data.timeFormat.value);
        updated = true;
      }
      if (updated === true) {
        this.appRadio?.updateTimetableDisplay(
          this.getConfigNumber('programPeriodFrom', 7),
          this.getConfigNumber('programPeriodTo', 0),
          this.config.get('timeFormat') || 'yyyy/MM/dd HH:mm-HH:mm',
        );
        this.pushSettingsSavedToast();
      }
    });
  }

  /**
   * UI設定画面で選択されたエリア選択(`radikoAreas.<areaId>`)を保存する。ブラウズ時に都度参照される
   * 設定のため、{@link RadioController.updateRadikoAreaIds}で即座に反映でき、再起動は不要。
   * @param data キーがエリアID(例: 'JP13')、値がそのエリアを取得対象にするかどうかの真偽値。
   */
  saveRadikoAreasSetting(data: Record<string, boolean>): Promise<void> {
    return toKewPromise(async () => {
      this.logger.info('IDX_I034');
      if (this.config === null) {
        return;
      }
      let updated = false;
      for (const [areaId, value] of Object.entries(data)) {
        const key = `radikoAreas.${areaId}`;
        if (this.config.get(key) !== value) {
          updated = true;
          this.config.set(key, value);
        }
      }
      if (updated === true) {
        this.appRadio?.updateRadikoAreaIds(this.getRadikoAreaIds());
        this.pushSettingsSavedToast();
      }
    });
  }

  /**
   * Volumio起動時に最初に呼ばれるライフサイクルメソッド。config.jsonを読み込む。
   * また、この時点で初めてVolumioの`language_code`が分かるため、messageCatalogの表示言語も
   * ここで確定させる(ブラウズラベル・トースト通知・ログメッセージがVolumioのUI言語に追従するように)。
   * 以降、設定画面で言語が変更された場合もVolumio再起動なしに追従できるよう、
   * `sharedVars`の`language_code`変更コールバックも登録する(Volumioコア自身が
   * `appearance`プラグインの言語切り替え時に使っているのと同じ仕組み)。
   */
  onVolumioStart(): Promise<void> {
    this.logger.info('IDX_I035');
    const defer = libQ.defer();
    try {
      const langCode = this.commandRouter.sharedVars.get('language_code') || 'en';
      messageCatalog.setLanguage(langCode);
      this.commandRouter.sharedVars.registerCallback('language_code', (newLangCode: string) => {
        messageCatalog.setLanguage(newLangCode || 'en');
      });

      const configFile = this.commandRouter.pluginManager.getConfigurationFile(this.context, 'config.json');
      this.historyPath = path.join(path.dirname(configFile), 'history.json');
      this.secretStore = new SecretStore(path.join(path.dirname(configFile), 'secret.key'));
      this.config = new PluginConfig(configFile, (error) => this.logger.error('IDX_E016', error));
      defer.resolve();
    } catch (error: any) {
      defer.reject(error);
    }
    return defer.promise;
  }

  /**
   * Volumioのシステムシャットダウン時に呼ばれるライフサイクルメソッド。
   * `onStop`はプラグインを無効化した時にしか自動で呼ばれないため、システム終了時にも内部サーバー・
   * cronタスクを確実に停止させ、再生キューの掃除も行うようここから明示的に呼び出す。
   */
  onVolumioShutdown(): Promise<void> {
    this.logger.info('IDX_I038');
    const defer = libQ.defer();
    this.onStop().then(() => defer.resolve(), (error: any) => defer.reject(error));
    return defer.promise;
  }

  /**
   * Volumioのシステム再起動時に呼ばれるライフサイクルメソッド。{@link onVolumioShutdown}と同様の理由で
   * `onStop`を明示的に呼び出す。
   */
  onVolumioReboot(): Promise<void> {
    this.logger.info('IDX_I039');
    const defer = libQ.defer();
    this.onStop().then(() => defer.resolve(), (error: any) => defer.reject(error));
    return defer.promise;
  }

  /**
   * プラグイン有効化時に呼ばれるライフサイクルメソッド。
   * 設定値からアカウント情報とサービスポートを取り出し、{@link RadioController}を起動してブラウズソースに登録する。
   */
  onStart(): Promise<void> {
    this.logger.info('IDX_I001');
    const defer = libQ.defer();

    if (this.config === null) {
      this.logger.error('IDX_E001');
      defer.reject(new Error('Config not initialized'));
      return defer.promise;
    }

    // 同期的な初期化処理(設定読み込み・RadioControllerの構築)で例外が起きた場合にプラグイン全体が
    // ハングしたりVolumioをクラッシュさせたりしないよう、try/catchで確実にdeferを解決する。
    try {
      this.mpdPlugin = this.commandRouter.pluginManager.getPlugin('music_service', 'mpd');

      const radikoUser = this.config.get('radikoUser');
      const radikoPass = this.loadRadikoPass();
      // 以前のバージョンで空欄を保存すると0になっていたため、範囲外なら初期値で起動する
      const servicePort = this.parseIntegerInput(this.config.get('servicePort'), SERVICE_PORT_RANGE) ?? DEFAULT_SERVICE_PORT;
      const liveBrowseMode = this.config.get('browseMode1');
      const timeFreeBrowseMode = this.config.get('browseMode2');
      const radikoAreaIds = this.getRadikoAreaIds();
      const tempo = this.getConfigNumber('tempo', 1);
      const programPeriodFrom = this.getConfigNumber('programPeriodFrom', 7);
      const programPeriodTo = this.getConfigNumber('programPeriodTo', 0);
      const timeFormat = this.config.get('timeFormat') || 'yyyy/MM/dd HH:mm-HH:mm';
      const albumartType = this.config.get('albumartType') || 'type3';
      const networkDelay = this.getConfigNumber('networkDelay', 20);
      const account = createLoginAccount(radikoUser, radikoPass);

      setRadioDelay(networkDelay);

      this.appRadio = new RadioController(
        servicePort, this.logger, account, this.commandRouter, this.serviceName,
        liveBrowseMode, timeFreeBrowseMode, radikoAreaIds, tempo,
        programPeriodFrom, programPeriodTo, timeFormat, albumartType, this.historyPath,
      );
    } catch (error: any) {
      this.logger.error('IDX_E002', error);
      this.commandRouter.pushToastMessage(
        'error',
        messageCatalog.get('ERROR_BOOT_TITLE'),
        error?.message || messageCatalog.get('ERROR_UNKNOWN'),
      );
      defer.reject(error);
      return defer.promise;
    }

    this.appRadio.start()
      .then(() => {
        this.addToBrowseSources();
        this.migrateFavourites().catch((error: any) => this.logger.error('IDX_E015', error));
        defer.resolve();
        this.logger.info('IDX_I002');
      })
      .catch((error: any) => {
        this.logger.error('IDX_E002', error);
        if (error.code === 'EADDRINUSE') {
          const message = messageCatalog.get('ERROR_PORT_IN_USE', this.config!.get('servicePort'));
          this.logger.error('IDX_E003', message);
          this.commandRouter.pushToastMessage('error', messageCatalog.get('ERROR_BOOT_TITLE'), message);
        } else {
          this.commandRouter.pushToastMessage(
            'error',
            messageCatalog.get('ERROR_BOOT_TITLE'),
            error.message || messageCatalog.get('ERROR_UNKNOWN'),
          );
        }
        defer.reject(error);
      });
    this.logger.info('IDX_I003');
    return defer.promise;
  }

  /**
   * プラグイン無効化時に呼ばれるライフサイクルメソッド。RadioControllerを停止し、ブラウズソースから除去する。
   * アンインストール時もVolumioは無効化(停止)を経由してから削除するため、ここが両方をカバーする。
   */
  onStop(): Promise<void> {
    this.logger.info('IDX_I004');
    this.removeOwnQueueItems();
    const defer = libQ.defer();
    const stopPromise = this.appRadio !== null ? this.appRadio.stop() : Promise.resolve();
    stopPromise
      .catch((error: any) => {
        this.logger.error('IDX_E004', error);
      })
      .then(() => {
        this.commandRouter.volumioRemoveToBrowseSources('RADIKO');
        defer.resolve();
      });
    return defer.promise;
  }

  /**
   * 再生キューからこのプラグイン(`jp_radio`)が追加した項目を全て取り除く。プラグインを停止・アンインストール
   * すると局を再生できなくなるため、キューに再生不能な項目を残さないようにする({@link onStop}から呼ばれる)。
   */
  private removeOwnQueueItems(): void {
    const arrayQueue = this.commandRouter.stateMachine.playQueue.arrayQueue;
    const filteredQueue = arrayQueue.filter((item: any) => item.service !== this.serviceName);
    if (filteredQueue.length === arrayQueue.length) {
      return;
    }
    this.logger.info('IDX_I026', arrayQueue.length - filteredQueue.length);
    this.commandRouter.stateMachine.playQueue.arrayQueue = filteredQueue;
    this.commandRouter.stateMachine.playQueue.saveQueue();
    this.commandRouter.volumioPushQueue(filteredQueue);
  }

  /**
   * UI設定画面(UIConfig.json)を多言語化しつつ、現在の設定値を埋め込んで返す。
   */
  getUIConfig(): Promise<any> {
    this.logger.info('IDX_I005');
    const defer = libQ.defer();

    if (this.config === null) {
      const error = new Error('Config not initialized');
      this.logger.error('IDX_E005', error);
      defer.reject(error);
      return defer.promise;
    }

    const langCode = this.commandRouter.sharedVars.get('language_code') || 'en';

    this.commandRouter.i18nJson(
      path.join(I18N_DIR, `strings_${langCode}.json`),
      path.join(I18N_DIR, 'strings_en.json'),
      UI_CONFIG_PATH
    )
      .then(async (uiconf: any) => {
        const radikoUser = this.config!.get('radikoUser');
        // UIConfig.jsonの並び順に依存しないよう、idで項目を探す
        const findSection = (sectionId: string): any => uiconf.sections?.find((section: any) => section.id === sectionId);
        const updateContent = (sectionId: string, contentId: string, update: (content: any) => void): void => {
          const content = findSection(sectionId)?.content?.find((item: any) => item.id === contentId);
          if (content !== undefined) {
            update(content);
          }
        };
        const setValue = (sectionId: string, contentId: string, value: unknown): void =>
          updateContent(sectionId, contentId, (content) => { content.value = value; });
        const setSelect = (sectionId: string, contentId: string, value: string): void =>
          updateContent(sectionId, contentId, (content) => this.populateSelectValue(content, value));

        setValue('network', 'servicePort', this.config!.get('servicePort'));
        setValue('network', 'networkDelay', this.getConfigNumber('networkDelay', 20));
        setValue('radiko_account', 'radikoUser', radikoUser);
        // パスワードは、画面を開いた人に読み取られないよう渡さない
        setValue('radiko_account', 'radikoPass', '');
        const accountSection = findSection('radiko_account');
        if (accountSection !== undefined && this.appRadio?.isListening === true) {
          accountSection.description = this.appRadio.getLoginStatusText(radikoUser);
        }
        setSelect('browse_mode', 'browseMode1', this.config!.get('browseMode1'));
        setSelect('browse_mode', 'browseMode2', this.config!.get('browseMode2'));
        setSelect('time_free_playback', 'tempo', this.config!.get('tempo'));
        setSelect('albumart', 'albumartType', this.config!.get('albumartType') || 'type3');
        setValue('timetable_display', 'programPeriodFrom', this.getConfigNumber('programPeriodFrom', 7));
        setValue('timetable_display', 'programPeriodTo', this.getConfigNumber('programPeriodTo', 0));
        setSelect('timetable_display', 'timeFormat', this.config!.get('timeFormat') || 'yyyy/MM/dd HH:mm-HH:mm');

        const areasSection = findSection('radiko_areas');
        if (areasSection !== undefined && this.appRadio?.canUseAllAreas === true) {
          await this.populateRadikoAreasSection(areasSection);
        }

        defer.resolve(uiconf);
      })
      .fail((error: any) => {
        this.logger.error('IDX_E005', error);
        defer.reject(error);
      });

    return defer.promise;
  }

  /**
   * このプラグインが使用する設定ファイル名の一覧をVolumioに伝える。
   */
  getConfigurationFiles(): string[] {
    this.logger.info('IDX_I036');
    return ['config.json'];
  }

  /**
   * VolumioのBrowseメニューに「RADIKO」ソースを追加する。選択時はカテゴリ選択のルートメニュー
   * ({@link RadioController.rootMenu})を表示する。
   */
  addToBrowseSources(): void {
    this.logger.info('IDX_I006', this.serviceName);
    this.commandRouter.volumioAddToBrowseSources({
      name: 'RADIKO',
      uri: 'radiko',
      plugin_type: 'music_service',
      plugin_name: this.serviceName,
      albumart: '/albumart?sourceicon=music_service/jp_radio/assets/images/app_radiko.png'
    });
  }

  /**
   * BrowseメニューでURIが選択された際に呼ばれ、対応するブラウズ結果を返す。
   * `radiko` → ルートメニュー(ライブ/タイムフリー)、`radiko/live` → {@link RadioController.radioStations}、
   * `radiko/timefree` → {@link RadioController.timeFreeStations}、
   * `radiko/timetable/<stationId>` → {@link RadioController.stationTimetable}、
   * `radiko/proginfo/<stationId>[?ft=&to=]` → 番組情報モーダルを表示(ブラウズ結果は返さず空を返す)。
   * @param curUri 選択されたURI。
   */
  handleBrowseUri(curUri: string): Promise<BrowseResult | Record<string, never>> {
    this.logger.info('IDX_I025', curUri);
    const defer = libQ.defer();
    const [baseUri, queryString] = curUri.split('?');

    const appRadio = this.appRadio;
    if (appRadio === null) {
      this.logger.error('IDX_E006');
      defer.resolve({});
      return defer.promise;
    }

    const segments = baseUri.split('/');

    if (segments[0] === 'radiko' && segments[1] === 'proginfo' && segments[2] !== undefined) {
      const stationId = segments[2];
      let timeFreeQuery: TimeFreeQuery | undefined;
      if (queryString !== undefined) {
        const params = new URLSearchParams(queryString);
        const ft = params.get('ft');
        const to = params.get('to');
        if (ft !== null && to !== null) {
          timeFreeQuery = { ft, to };
        }
      }

      libQ.resolve()
        .then(() => appRadio.progInfo(stationId, timeFreeQuery))
        .then((data: ProgInfoData | null) => {
          if (data !== null) {
            this.showProgInfoModal(data);
          }
          defer.resolve({});
        })
        .fail((error: any) => {
          this.logger.error('IDX_E007', error);
          defer.reject(error);
        });

      return defer.promise;
    }

    let task: Promise<BrowseResult> | null;
    if (baseUri === 'radiko') {
      task = appRadio.rootMenu();
    } else if (baseUri === 'radiko/live') {
      task = appRadio.radioStations();
    } else if (baseUri === 'radiko/live/favourites') {
      task = appRadio.radioFavouriteStations('live');
    } else if (baseUri === 'radiko/timefree') {
      task = appRadio.timeFreeStations();
    } else if (baseUri === 'radiko/timefree_today') {
      task = appRadio.timeFreeStations('today');
    } else if (baseUri === 'radiko/resume') {
      task = appRadio.resumePrograms();
    } else if (baseUri === 'radiko/timefree/favourites') {
      task = appRadio.radioFavouriteStations('timefree');
    } else if (segments[0] === 'radiko' && segments[1] === 'timetable_today' && segments[2] !== undefined) {
      task = appRadio.stationTimetable(segments[2], { isToday: true });
    } else if (segments[0] === 'radiko' && segments[1] === 'timetable' && segments[2] !== undefined) {
      let timetableOpts: { ft?: string; to?: string } | undefined;
      if (queryString !== undefined) {
        const params = new URLSearchParams(queryString);
        const ft = params.get('ft');
        const to = params.get('to');
        if (ft !== null && to !== null) {
          timetableOpts = { ft, to };
        }
      }
      task = appRadio.stationTimetable(segments[2], timetableOpts);
    } else {
      task = null;
    }

    if (task === null) {
      this.logger.error('IDX_E008');
      defer.resolve({});
      return defer.promise;
    }

    libQ.resolve()
      .then(() => task)
      .then((result: any) => defer.resolve(result))
      .fail((error: any) => {
        this.logger.error('IDX_E007', error);
        defer.reject(error);
      });

    return defer.promise;
  }

  /**
   * 番組情報モーダルを表示する。
   * @param data モーダルに表示する番組情報(再生キューへそのまま渡せる形式)。
   */
  private showProgInfoModal(data: ProgInfoData): void {
    const closeLabel = this.commandRouter.getI18nString('COMMON.CLOSE');
    this.commandRouter.broadcastMessage('openModal', buildProgInfoModal(data, this.serviceName, closeLabel, getCurrentRadioTime()));
  }

  /**
   * 番組情報モーダルの「再生」ボタンから呼ばれる。対象トラックを再生キューの先頭に追加して即再生する。
   * @param data {@link showProgInfoModal}のボタンから渡されるトラック情報。
   */
  playFromProgInfoModal(data: any): Promise<void> {
    this.logger.info('IDX_I007', data.uri);
    const arrayQueue = this.commandRouter.stateMachine.playQueue.arrayQueue;
    arrayQueue.unshift(data);
    this.commandRouter.stateMachine.playQueue.arrayQueue = arrayQueue;
    this.commandRouter.volumioPushQueue(arrayQueue);
    this.commandRouter.volumioPlay(0);
    return libQ.resolve();
  }

  /**
   * 番組情報モーダルの「キューに追加」ボタンから呼ばれる。対象トラックを再生キューの末尾に追加する。
   * @param data {@link showProgInfoModal}のボタンから渡されるトラック情報。
   */
  addQueueFromProgInfoModal(data: any): Promise<void> {
    this.logger.info('IDX_I008', data.uri);
    const arrayQueue = this.commandRouter.stateMachine.playQueue.arrayQueue;
    arrayQueue.push(data);
    this.commandRouter.stateMachine.playQueue.arrayQueue = arrayQueue;
    this.commandRouter.stateMachine.playQueue.saveQueue();
    this.commandRouter.volumioPushQueue(arrayQueue);
    return libQ.resolve();
  }

  /**
   * キューのトラック選択時に呼ばれ、mpdのキューをクリアして再生対象のURIを追加・再生する。
   * タイムフリーの`?ft=&to=`が不正、または番組が配信前の場合は、ライブ再生のURIにフォールバックしてトースト通知する。
   * 放送中の番組は`?ft=&to=`付きのままmpdに渡し、番組の頭から追っかけ再生する。
   * @param track 再生キュー内のトラック情報(`uri`を含む)。
   */
  clearAddPlayTrack(track: any): Promise<any> {
    return toKewPromise(async () => {
      this.logger.info('IDX_I009', track.uri);

      let uri: string = this.appRadio?.toPlayUri(track.uri) ?? track.uri;
      if (uri.includes('/radiko/play/') === true) {
        const [liveUri, queryStr] = uri.split('?');
        if (queryStr !== undefined && queryStr !== '') {
          const params = new URLSearchParams(queryStr);
          const ft = params.get('ft');
          const to = params.get('to');
          if (ft === null || to === null || ft.length !== 14 || to.length !== 14) {
            this.logger.warn('IDX_W001', uri);
            this.commandRouter.pushToastMessage('error', messageCatalog.get('APP_TITLE'), messageCatalog.get('ERROR_INVALID_TIMEFREE_PARAMS'));
            uri = liveUri;
          } else {
            const status = getProgramTimeStatus(ft, to, getCurrentRadioTime());
            if (status === 'future') {
              this.logger.warn('IDX_W002', uri);
              this.commandRouter.pushToastMessage('info', messageCatalog.get('APP_TITLE'), messageCatalog.get('WARNING_SWITCH_LIVE_FUTURE'));
              uri = liveUri;
            }
          }
        }
      }

      const safeUri = uri.replace(/[\\"]/g, '\\$&');
      await this.mpdPlugin.sendMpdCommand('stop', []);
      await this.mpdPlugin.sendMpdCommand('clear', []);
      await this.mpdPlugin.sendMpdCommand(`add "${safeUri}"`, []);
      this.commandRouter.stateMachine.setConsumeUpdateService('mpd');
      return this.mpdPlugin.sendMpdCommand('play', []);
    });
  }

  /**
   * タイムフリー再生中はシーク位置付きの新URIに差し替える(`add`でキュー末尾に追加後、再生中だった項目を
   * `delete 0`で削除すると、mpdは残った項目の再生へ自動的に進む)。
   * ライブ再生中は、過去方向へのシークのみ現在放送中の番組の「追っかけ再生」(タイムフリー相当)に切り替える。
   * 未来方向のシークは不可能なため、{@link RadioController.forcePushSongState}でタイムバーを元の位置に戻してrejectする。
   * @param timepos シーク先の再生位置(ミリ秒)。
   */
  seek(timepos: number): Promise<any> {
    this.logger.info('IDX_I010', timepos);
    const defer = libQ.defer();

    (async () => {
      const currentSong = await this.mpdPlugin.sendMpdCommand('currentsong', []);
      if (typeof currentSong.file !== 'string' || currentSong.file.includes('/radiko/play/') === false) {
        throw new Error('Not a JP Radio track');
      }
      // 再生中にサービスポートが変更された場合も、現在のポートで再生し直す
      const uri: string = this.appRadio?.toPlayUri(currentSong.file) ?? currentSong.file;

      const [liveUri, queryStr] = uri.split('?');
      if (queryStr === undefined || queryStr === '') {
        // ライブ：過去方向のシークのみ、現在放送中の番組を追っかけ再生に切り替える
        // (stateMachine側の`seek`はconsumeUpdateService('mpd')によりmpd自身の生ストリームポーリングで
        //  不定期に上書きされ信頼できないため、代わりにプラグイン内部で保持している値を参照する)
        const currentSeekMsec = this.appRadio?.getLiveSeekMsec() ?? 0;
        const stationId = liveUri.split('/').pop();
        if (timepos < currentSeekMsec && stationId !== undefined) {
          const program = await this.appRadio?.getCurrentProgramWindow(stationId);
          if (program !== null && program !== undefined) {
            // 旧セッションのclose待ち(liveStateUpdateTask.stop()は onStop コールバック経由)だと、その間に
            // ライブ用cronが1回発火して新セッションのduration/曲情報を上書きすることがあるため、
            // 切替と同時に即座に止める
            this.appRadio?.stopLiveTracking();
            const seekSec = Math.round(timepos / 1000);
            const catchUpUri = `${liveUri}?ft=${program.ft}&to=${program.tt}&seek=${seekSec}`;
            // mpdへは直接add/deleteするだけでVolumio自身のarrayQueueは更新されないため、ここで
            // 明示的にuriを追っかけ再生用に差し替える。しないと#updateQueueInfo(ライブ局は'?'なしURIと
            // みなして定期更新する処理)がこのアイテムを"ライブ局のまま"と誤認識し、切替後もライブの
            // duration/曲情報で上書きし続けてしまう。
            const queueItem = this.commandRouter.stateMachine.playQueue.arrayQueue[this.commandRouter.stateMachine.getState().position];
            if (queueItem !== undefined) {
              queueItem.uri = catchUpUri;
            }
            await this.mpdPlugin.sendMpdCommand(`add "${catchUpUri}"`, []);
            await this.mpdPlugin.sendMpdCommand('delete 0', []);
            return;
          }
        }
        await this.appRadio?.forcePushSongState();
        throw new Error('Seek is not supported for live playback');
      }

      // 1.0倍以外の速度では、再生位置(経過時間)と番組内の位置が異なるため換算する
      const seekSec = this.appRadio?.toTimeFreePositionSec(timepos) ?? Math.round(timepos / 1000);
      const newUri = `${liveUri}?${queryStr.replace(/&?seek=\d+/, '')}&seek=${seekSec}`;
      await this.mpdPlugin.sendMpdCommand(`add "${newUri}"`, []);
      await this.mpdPlugin.sendMpdCommand('delete 0', []);
    })()
      .then(() => defer.resolve())
      .catch((error: any) => {
        this.logger.error('IDX_E010', error);
        defer.reject(error);
      });

    return defer.promise;
  }

  /**
   * mpdへ再生停止コマンドを送る。
   */
  stop(): Promise<any> {
    this.logger.info('IDX_I011');
    return this.mpdPlugin.sendMpdCommand('stop', []);
  }

  /**
   * mpdへ一時停止コマンドを送る。
   */
  pause(): Promise<any> {
    this.logger.info('IDX_I012');
    return this.mpdPlugin.sendMpdCommand('pause', []);
  }

  /**
   * Volumioコアのインターフェース要件上必要だが、本プラグインでは未使用。
   */
  getState(): void {
    this.logger.info('IDX_I013');
  }

  /**
   * Volumioコアのインターフェース要件上必要だが、本プラグインでは未使用。
   */
  parseState(_sState: any): void {
    this.logger.info('IDX_I014');
  }

  /**
   * 再生状態をVolumioコアへプッシュする。
   * @param state プッシュする再生状態。
   */
  pushState(state: any): any {
    this.logger.info('IDX_I015');
    return this.commandRouter.servicePushState(state, this.serviceName);
  }

  /**
   * キュー内のURI(`http://localhost:9000/radiko/play/{stationID}`)を
   * clearAddPlayTrackが要求するトラック情報オブジェクトに展開する。
   * タイトルやアルバムアートなどの表示用メタデータはURIに含めず、{@link RadioController.getTrackMeta}で都度取得し直す
   * (長い日本語テキストや画像URLをそのままURIに埋め込みたくないため)。
   * タイムフリー再生時は`?ft=&to=`クエリで放送区間を受け取る。
   * @param uri キュー内のURI、またはBrowse画面の項目のURI({@link RadioController.toPlayUri}で再生用URIに変換する)。
   */
  explodeUri(uri: string): Promise<any> {
    this.logger.info('IDX_I016', uri);
    const defer = libQ.defer();

    const appRadio = this.appRadio;
    const playUri = appRadio?.toPlayUri(uri) ?? null;
    if (appRadio === null || playUri === null) {
      defer.resolve();
      return defer.promise;
    }

    // playUri=http://localhost:9000/radiko/play/FMT[?ft=...&to=...]
    const parsedUri = new URL(playUri);
    const stationId = parsedUri.pathname.split('/')[3];
    const ft = parsedUri.searchParams.get('ft');
    const to = parsedUri.searchParams.get('to');

    let timeFreeQuery: TimeFreeQuery | undefined;
    if (ft !== null && to !== null) {
      timeFreeQuery = { ft, to };
    } else {
      timeFreeQuery = undefined;
    }

    libQ.resolve()
      .then(() => appRadio.getTrackMeta(stationId, timeFreeQuery))
      .then((meta: any) => {
        if (meta === null) {
          defer.resolve({});
          return;
        }
        defer.resolve({
          // clearAddPlayTrackを呼び出す先のサービス名
          service: this.serviceName,
          type: 'song',
          title: meta.title,
          name: meta.title,
          artist: meta.artist,
          album: meta.album,
          albumart: meta.albumart,
          uri: playUri,
        });
      })
      .fail((error: any) => {
        this.logger.error('IDX_E009', error);
        defer.reject(error);
      });

    return defer.promise;
  }

  /**
   * ユーザーが曲をプレイリストやお気に入りに追加した際にVolumioから呼ばれる。{@link explodeUri}と同じ
   * 情報源(局名・番組情報)を使い、アーティスト名等を含む完全なメタデータを返す
   * (`explodeUri`は単一オブジェクトを返すが、こちらは配列で返す必要がある)。
   * @param uri キュー内のURI。
   */
  getTrackInfo(uri: string): Promise<any[]> {
    this.logger.info('IDX_I040', uri);
    const defer = libQ.defer();

    libQ.resolve()
      .then(() => this.explodeUri(uri))
      .then((track: any) => defer.resolve([track]))
      .fail((error: any) => {
        this.logger.error('IDX_E014', error);
        defer.reject(error);
      });

    return defer.promise;
  }

  /**
   * Volumioの検索画面から呼ばれる。キーワードに一致する局と番組を検索結果として返す。
   * @param query `value`に検索キーワードを含むオブジェクト。
   */
  search(query: { value?: string }): Promise<any> {
    this.logger.info('IDX_I037', JSON.stringify(query));
    const defer = libQ.defer();

    const appRadio = this.appRadio;
    const keyword = query?.value?.trim();
    if (appRadio === null || keyword === undefined || keyword === '') {
      defer.resolve([]);
      return defer.promise;
    }

    libQ.resolve()
      .then(() => appRadio.search(keyword))
      .then((result: any) => defer.resolve(result))
      .fail((error: any) => {
        // 失敗を返すと他の音楽サービスの検索結果まで表示されなくなるため、空の結果を返す
        this.logger.error('IDX_E013', error);
        defer.resolve([]);
      });

    return defer.promise;
  }

  /**
   * 再生画面の「アーティストへ移動」「アルバムへ移動」から呼ばれる。対象局の番組表(タイムフリー再生中なら
   * その放送日、ライブ再生中なら当日)へブラウズ画面を遷移させる。
   * @param data `uri`(再生中トラックのURI)を含む。
   */
  goto(data: any): Promise<any> {
    this.logger.info('IDX_I017', JSON.stringify(data));
    const defer = libQ.defer();

    const appRadio = this.appRadio;
    if (typeof data?.uri !== 'string' || data.uri.includes('/radiko/play/') === false || appRadio === null) {
      defer.resolve({});
      return defer.promise;
    }

    const [liveUri, queryStr] = data.uri.split('?');
    const stationId = liveUri.split('/').pop();
    if (stationId === undefined) {
      defer.resolve({});
      return defer.promise;
    }

    let dateOnly = getCurrentRadioDate();
    if (queryStr !== undefined) {
      const ft = new URLSearchParams(queryStr).get('ft');
      if (ft !== null) {
        dateOnly = parseRadioTime(ft).date;
      }
    }

    libQ.resolve()
      .then(() => appRadio.stationTimetable(stationId, { ft: dateOnly, to: dateOnly }))
      .then((result: any) => defer.resolve(result))
      .fail((error: any) => {
        this.logger.error('IDX_E011', error);
        defer.reject(error);
      });

    return defer.promise;
  }

  /**
   * Volumioのお気に入り機能(`commonAddToPlaylist`)は`title`/`albumart`しか保存できず、アーティスト名を
   * 保存する仕組みが無い。そのため、Volumio標準の「お気に入り」画面から直接再生すると、アーティスト欄が
   * 空になりサービス名の「webradio」がそのまま表示されてしまう。この制約はVolumio側のAPI仕様上直せないため、
   * 代わりに保存する`title`自体に局名・時間帯(`artist`)を含めて、1行で情報が完結するようにする。
   * @param title 番組タイトル。
   * @param artist 局名・時間帯などの補足情報(例: `'東京 / TBSラジオ 21:00-21:30'`)。
   */
  private buildFavouriteTitle(title: string, artist?: string): string {
    if (artist === undefined || artist === '') {
      return title;
    }
    return `${title} (${artist})`;
  }

  /**
   * お気に入りに保存済みのURIを、現在のポートの再生用URIに書き換える。サービスポートの変更前に登録したものや、
   * 以前のバージョンでBrowse画面用のURI(`radiko/proginfo/...`)のまま登録されたものは、再生も解除もできないため。
   * タイトルや並び順、他のサービスのお気に入りは変更しない。書き換えるものが無ければ保存もしない。
   */
  private async migrateFavourites(): Promise<void> {
    const playListManager = this.commandRouter.playListManager;
    const favourites = await playListManager.getRadioFavouritesContent();
    if (Array.isArray(favourites) === false) {
      return;
    }
    let changedCount = 0;
    const migrated = favourites.map((item: any) => {
      // 他のWebラジオのURIは対象外(このプラグインの再生用URI・Browse画面用URIだけを変換する)
      if (typeof item?.uri !== 'string' || /^(http:\/\/localhost:\d+\/radiko\/play\/|radiko\/)/.test(item.uri) === false) {
        return item;
      }
      const uri = this.appRadio?.toPlayUri(item.uri) ?? item.uri;
      if (uri === item.uri) {
        return item;
      }
      changedCount++;
      return { ...item, uri };
    });
    if (changedCount > 0) {
      await playListManager.saveJSONFile(playListManager.favouritesPlaylistFolder, 'radio-favourites', migrated);
      this.logger.info('IDX_I041', changedCount);
    }
  }

  /**
   * 番組情報モーダルの「お気に入りに追加」ボタンから呼ばれる。Volumioコアの「radio-favourites」
   * プレイリストへ直接書き込む({@link RadioController.radioFavouriteStations}が読み出す先と同じ)。
   * @param data {@link showProgInfoModal}のボタンから渡される番組情報。
   */
  addFavouriteFromProgInfoModal(data: ProgInfoData): Promise<any> {
    this.logger.info('IDX_I018', data.uri);
    this.commandRouter.pushToastMessage(
      'success',
      messageCatalog.get('APP_TITLE'),
      messageCatalog.get('FAVOURITE_ADDED', data.title)
    );
    return this.commandRouter.playListManager.commonAddToPlaylist(
      this.commandRouter.playListManager.favouritesPlaylistFolder,
      'radio-favourites',
      'webradio',
      data.uri,
      this.buildFavouriteTitle(data.title, data.artist),
      data.albumart
    );
  }

  /**
   * Browse画面のハートアイコン(お気に入り追加)から、Volumioコアがこのプラグインのサービス名宛てに
   * 呼び出す。{@link addFavouriteFromProgInfoModal}と同じ「radio-favourites」プレイリストへ書き込む。
   * @param data `uri`/`title`/`artist`/`albumart`を含むお気に入り登録対象の情報。
   */
  addToFavourites(data: { uri: string; title?: string; artist?: string; albumart?: string }): Promise<any> {
    this.logger.info('IDX_I019', data.uri);
    return this.commandRouter.playListManager.commonAddToPlaylist(
      this.commandRouter.playListManager.favouritesPlaylistFolder,
      'radio-favourites',
      'webradio',
      this.appRadio?.toPlayUri(data.uri) ?? data.uri,
      this.buildFavouriteTitle(data.title ?? '', data.artist),
      data.albumart
    );
  }

  /**
   * Browse画面のハートアイコン(お気に入り解除)から、Volumioコアがこのプラグインのサービス名宛てに
   * 呼び出す。
   * @param data `uri`を含むお気に入り解除対象の情報。
   */
  removeFromFavourites(data: { uri: string }): Promise<any> {
    this.logger.info('IDX_I020', data.uri);
    return this.commandRouter.playListManager.commonRemoveFromPlaylist(
      this.commandRouter.playListManager.favouritesPlaylistFolder,
      'radio-favourites',
      'webradio',
      this.appRadio?.toPlayUri(data.uri) ?? data.uri
    );
  }
}
