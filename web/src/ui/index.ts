export {
  InputLatencyTracker,
  STALLED_FRAME_SETTLE_DT_SECS,
  STALLED_FRAME_THRESHOLD_SECS,
  computeAnimationStepDt,
  computeInitialAnimationStepDt,
  mountEditorView,
  mountWebNvim,
  type EditorHandle,
  type MountEditorOptions,
  type WebNvimAnimationState,
  type WebNvimCursorRect,
  type WebNvimDebugApi,
  type WebNvimLatencyStats,
  type WebNvimLayerInfo,
} from './App';
export {
  SessionLifecycle,
  type SessionCoreTarget,
  type SessionHostProbes,
  type SessionLifecycleOptions,
  type SessionRuntime,
  type SessionStatus,
} from './sessionLifecycle';
export {
  ExitOverlay,
  describeSessionEnd,
  type ExitOverlayKind,
  type ExitOverlayOptions,
  type ExitOverlayState,
  type SessionEndInfo,
} from './exitOverlay';
export { LoadingOverlay } from './loadingOverlay';
export {
  DEFAULT_FONT_SIZE,
  DEFAULT_LINE_HEIGHT,
  DEVICE_SETTINGS_STORAGE_KEY,
  MAX_FONT_SIZE,
  MAX_LINE_HEIGHT,
  MIN_FONT_SIZE,
  MIN_LINE_HEIGHT,
  clampFontSize,
  clampLineHeight,
  createDefaultDeviceSettings,
  getDeviceSettings,
  loadDeviceSettings,
  resetDeviceSettings,
  sanitizeDeviceSettings,
  saveDeviceSettings,
  subscribeDeviceSettings,
  updateDeviceSettings,
  type DeviceSettings,
} from './settingsStore';
export { SettingsModal, type SettingsModalOptions } from './settingsModal';
export {
  bindUnloadGuard,
  type UnloadGuardOptions,
  type UnloadGuardTarget,
} from './unloadGuard';
