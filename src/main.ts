import './styles/main.css';
import { mountRenderPanel } from './panels/RenderPanel';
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
import type { PanelContext, PanelFactory } from './panels/Panel';
import { mountSimPanel } from './panels/SimPanel';
import { mountAirspacePanel } from './panels/AirspacePanel';
import { mountSafetyPanel } from './panels/SafetyPanel';
import { mountManualControl } from './panels/ManualControl';
import { createInstrumentPanel } from './panels/InstrumentPanel';
import { createMessagePanel } from './panels/MessagePanel';
import { createTopBar } from './panels/TopBar';
import { BridgeTelemetrySource } from './telemetry/BridgeTelemetrySource';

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
const session = new Session(store, new BridgeTelemetrySource(), new TerrainService());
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
  mountRenderPanel(ctx, document.body);
  mountManualControl(ctx, document.body);
}

unlockSoundOnFirstGesture();
session.start();
if (note) session.log('warning', null, note);
