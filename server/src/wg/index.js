import { KernelBackend } from './kernel.js';
import { MockBackend } from './mock.js';

export function createBackend(config) {
  return config.wgBackend === 'mock' ? new MockBackend() : new KernelBackend({ iface: config.wgInterface, secretsDir: config.dataDir });
}
