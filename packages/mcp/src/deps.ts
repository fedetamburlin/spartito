import type { SongSettings } from '../../../src/core/settings';

export interface SongSummary {
  id: string;
  title: string;
  updatedAt: number;
}

export interface AppState {
  id: string;
  title: string;
  source: string;
  settings: SongSettings;
}

export interface SongPatch {
  source?: string;
  settings?: Partial<SongSettings>;
}

export interface AppBridge {
  isConnected(): boolean;
  getState(): AppState;
  updateSong(patch: SongPatch): Promise<AppState>;
  listSongs(): Promise<SongSummary[]>;
  openSong(id: string): Promise<AppState>;
}

export const APP_NOT_CONNECTED =
  'Spartito web app is not connected. Open the app and click the "MCP" button in the toolbar.';
