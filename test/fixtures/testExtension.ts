import * as fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Disposable, ExtensionContext } from 'vscode';
import * as host from './activationHost';

// Load the packaged entry point with the editor API replaced for this test process.
const hostUrl = pathToFileURL(require.resolve('./activationHost')).href;
const hooks = registerHooks({ resolve(specifier, context, next) {
  return specifier === 'vscode' ? { url: hostUrl, shortCircuit: true } : next(specifier, context);
} });
export const { activate, deactivate } = require('../../src/extension') as typeof import('../../src/extension');
hooks.deregister();

beforeEach(() => {
  host.channels.length = 0;
  host.resources.length = 0;
  host.window.showErrorMessage.mock.resetCalls();
});

export async function profile(t: TestContext) {
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'eureka-activation-'));
  const state = new Map<string, unknown>();
  const subscriptions: Disposable[] = [];
  const keys = new Map<string, string>();
  const secrets = {
    onDidChange: host.resource,
    store: async (name: string, value: string) => { keys.set(name, value); },
    delete: async (name: string) => { keys.delete(name); },
  };
  const context = {
    subscriptions,
    globalStorageUri: { fsPath: storage },
    extensionUri: host.Uri.file(storage),
    globalState: {
      get: (key: string, fallback: unknown) => state.get(key) ?? fallback,
      update: async (key: string, value: unknown) => { state.set(key, value); },
    },
    secrets,
  } as unknown as ExtensionContext;
  t.after(async () => {
    try { await deactivate(); } finally { await fs.rm(storage, { recursive: true, force: true }); }
  });
  return { context, storage, state, subscriptions, secrets, keys };
}
