import type { CourseInfo } from './index';

export const BRIDGE_PROTOCOL_VERSION = 1 as const;
export const DEFAULT_BRIDGE_PORT = 24680;
export const BRIDGE_WS_PATH = '/bridge';
export const BRIDGE_HEARTBEAT_INTERVAL_MS = 20_000;
export const BRIDGE_REQUEST_TIMEOUT_MS = 15_000;
export const BRIDGE_AUTH_TIMEOUT_MS = 5_000;
export const BRIDGE_MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const BRIDGE_STORAGE_KEY = 'ykt-ddl:bridge-config';
export const BRIDGE_TAB_PORT_NAME = 'ykt-bridge-tab';

export type BridgeAction = 'list_courses';

export type BridgeErrorCode =
  | 'bridge-offline'
  | 'bridge-auth-failed'
  | 'bridge-timeout'
  | 'bridge-unsupported-action'
  | 'yuketang-tab-not-open'
  | 'unauthorized'
  | 'network-error'
  | 'http-error'
  | 'invalid-response';

export interface BridgePairingState {
  version: typeof BRIDGE_PROTOCOL_VERSION;
  port: number;
  token: string;
  pairedExtensionOrigin?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ExtensionBridgeConfig {
  enabled: boolean;
  port: number;
  token: string;
}

export interface ExtensionBridgeStatus {
  paired: boolean;
  enabled: boolean;
  connected: boolean;
  port?: number;
  activeTabs: number;
  activeOrigins: string[];
  lastConnectedAt?: string;
  lastError?: BridgeErrorCode;
}

export interface BridgeListCoursesResult {
  origin: string;
  sourcePlatform: string;
  courses: CourseInfo[];
}

export type BridgeClientMessage =
  | {
      type: 'auth';
      version: typeof BRIDGE_PROTOCOL_VERSION;
      token: string;
      extensionVersion?: string;
    }
  | {
      type: 'pong';
      ts: number;
    }
  | {
      type: 'response';
      id: string;
      ok: true;
      action: 'list_courses';
      origin: string;
      sourcePlatform: string;
      courses: CourseInfo[];
    }
  | {
      type: 'response';
      id: string;
      ok: false;
      action: BridgeAction;
      errorCode: BridgeErrorCode;
    };

export type BridgeServerMessage =
  | {
      type: 'auth_ok';
      version: typeof BRIDGE_PROTOCOL_VERSION;
    }
  | {
      type: 'auth_error';
      errorCode: 'bridge-auth-failed';
    }
  | {
      type: 'ping';
      ts: number;
    }
  | {
      type: 'request';
      id: string;
      action: 'list_courses';
      origin?: string;
    };

export type BridgeTabClientMessage =
  | {
      type: 'TAB_HELLO';
      origin: string;
    }
  | {
      type: 'TAB_RESPONSE';
      id: string;
      ok: true;
      action: 'list_courses';
      origin: string;
      sourcePlatform: string;
      courses: CourseInfo[];
    }
  | {
      type: 'TAB_RESPONSE';
      id: string;
      ok: false;
      action: BridgeAction;
      errorCode: BridgeErrorCode;
    };

export type BridgeTabServerMessage = {
  type: 'TAB_REQUEST';
  id: string;
  action: 'list_courses';
};
