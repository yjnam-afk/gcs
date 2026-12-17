import { watchAirspace } from './cesium/airspaceLayer';
import type { NationalZone } from './core/airspace';
import './styles/main.css';
import { mountRenderPanel } from './panels/RenderPanel';
import { mountTwinPanel } from './panels/TwinPanel';
import { Session } from './app/session';
import { unlockSoundOnFirstGesture } from './app/sound';
import { TerrainService } from './cesium/terrain';
import { Store } from './core/store';
import { mountLayout, resolveLayout } from './layout/LayoutManager';
import { mountAlertLayer } from './panels/AlertLayer';
import { createAttitudePanel } from './panels/AttitudePanel';
import { createCommandPanel } from './panels/CommandPanel';
import { createDroneView } from './panels/DroneView';
import { createMapView } from './panels/MapView';
import { emit, type PanelContext, type PanelFactory } from './panels/Panel';
import { mountSimPanel } from './panels/SimPanel';
import { mountAirspacePanel } from './panels/AirspacePanel';
import { mountSafetyPanel } from './panels/SafetyPanel';
import { mountSetupPanel } from './panels/SetupPanel';
import { mountLinksPanel } from './panels/LinksPanel';
import { mountSettingsMenu } from './panels/SettingsMenu';
import { mountDock } from './panels/Dock';
import { mountPalette } from './panels/Palette';
import { mountManualControl } from './panels/ManualControl';
import { createInstrumentPanel } from './panels/InstrumentPanel';
import { createMessagePanel } from './panels/MessagePanel';
import { createTopBar } from './panels/TopBar';
import { mountReplayBar } from './panels/ReplayBar';
import { BridgeTelemetrySource } from './telemetry/BridgeTelemetrySource';
import { ReplayTelemetrySource } from './telemetry/ReplayTelemetrySource';

const registry: Record<string, PanelFactory> = {
  MapView: createMapView,
  DroneView: createDroneView,
  TopBar: createTopBar,
  AttitudePanel: createAttitudePanel,
  InstrumentPanel: createInstrumentPanel,
  MessagePanel: createMessagePanel,
  CommandPanel: createCommandPanel,
};

const root = document.getElementById('app') as HTMLElement;
const { preset, windowId, note } = resolveLayout(window.location.search);
document.title = `GCS Twin · ${preset.name}${Object.keys(preset.windows).length > 1 ? ` · 창 ${windowId}` : ''}`;

const store = new Store();
// ?replay=이름.tlog 로 열면 지난 비행을 다시 본다 (기체로는 아무것도 나가지 않는다)
const replayName = new URLSearchParams(window.location.search).get('replay');
const replay = replayName ? new ReplayTelemetrySource(replayName) : null;
if (replay) document.title = `재생 · ${replayName}`;
const session = new Session(store, replay ?? new BridgeTelemetrySource(), new TerrainService(), !!replay);
const ctx: PanelContext = { store, session, bus: new EventTarget(), layoutName: preset.name, windowId };

const layout = preset.windows[String(windowId)];
mountLayout(root, layout, ctx, registry);
// 경고는 어느 창에서든 보여야 한다. 메시지 창(⑤)이 없는 창에는 화면 위에 겹쳐 띄운다
if (!layout.right?.some((ref) => ref.panel === 'MessagePanel')) mountAlertLayer(ctx, document.body);
mountSimPanel(ctx, document.body);
// 공역 창은 지도가 있는 창에만 (지점을 지도에서 찍어야 한다)
if (layout.main.panel === 'MapView' || layout.pip?.panel === 'MapView') {
  mountAirspacePanel(ctx, document.body);
  mountSafetyPanel(ctx, document.body);
  mountSetupPanel(ctx, document.body);
  if (!replay) mountLinksPanel(document.body); // 지난 기록을 보는 창에서 지금의 연결을 건드리지 않게
  mountRenderPanel(ctx, document.body);
  mountTwinPanel(ctx, document.body);
  mountManualControl(ctx, document.body);
}
// 한 번 맞춰 두는 것들은 「설정」 하나 뒤로 모은다 (위의 창들이 자기 단추를 만든 뒤에 불러야 한다)
mountSettingsMenu(document.body);
// 지도만 보이는 화면: 아래 한 줄에서 조작한다 (명령 창이 있는 주 창에서만)
if (layout.main.panel === 'MapView' && layout.right?.some((ref) => ref.panel === 'CommandPanel')) {
  mountDock(ctx, document.body);
  window.addEventListener('gcs-national', (e) => ctx.store.update((st) => { const d = (e as CustomEvent<{ zones: NationalZone[]; cells: string[] }>).detail; st.national = d.zones; st.nationalCells = d.cells; }));
  // 공역은 화면이 보는 곳만이 아니라 기체·이륙 지점·임무가 지나는 곳의 것이 있어야 한다
  watchAirspace(() => {
    const { vehicles, draftMission, fleetDraft } = ctx.store.state;
    const missions = [draftMission, ...(fleetDraft ?? []).map((x) => x.mission), ...Object.values(vehicles).map((v) => v.mission)];
    return [
      ...Object.values(vehicles).flatMap((v) => [v.frame, v.info.home]),
      ...missions.flatMap((m) => m?.items.filter((it) => it.latDeg || it.lonDeg) ?? []),
    ].filter((p) => !!p);
  });
  mountPalette(ctx, document.body);
}

if (replay) {
  replay.onSeek = () => { session.resetHistory(); emit(ctx.bus, 'trails-clear'); };
  mountReplayBar(ctx, replay, document.body);
}
unlockSoundOnFirstGesture();
session.start();
if (note) session.log('warning', null, note);
