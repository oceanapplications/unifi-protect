import { EventEmitter } from 'node:events';

/** Process-wide pub/sub for pushing state changes to connected UIs. */
export type HubMessage =
  | { type: 'camera'; camera: unknown }
  | { type: 'camera-removed'; id: string }
  | { type: 'event'; event: unknown }
  | { type: 'motion'; cameraId: string; score: number };

class Hub extends EventEmitter {
  publish(msg: HubMessage) {
    this.emit('message', msg);
  }
}

export const hub = new Hub();
hub.setMaxListeners(0);
