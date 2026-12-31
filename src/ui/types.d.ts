export interface WerkModContext {
  workspaceId?: string;
  workspacePath?: string;
  projectId?: string;
  threadId?: string;
  branch?: string;
  params?: Record<string, unknown>;
}

export interface WerkModBridge {
  context?: WerkModContext;
  rpc<T = any>(method: string, payload?: unknown): Promise<T>;
  onEvent(listener: (event: string, data?: any) => void): () => void;
  openBrowserTab?(url: string): Promise<void>;
  icon?(name: string, options?: {size?: number}): string;
}

declare global {
  interface Window {
    n8nWerkMod?: WerkModBridge;
    n8nLoopMod?: WerkModBridge;
  }
}

declare module 'three/addons/loaders/GLTFLoader.js' {
  export {GLTFLoader, type GLTF} from 'three/examples/jsm/loaders/GLTFLoader.js';
}

declare module 'three/addons/controls/OrbitControls.js' {
  export {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';
}

