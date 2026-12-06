import { mock } from 'node:test';
import type { InputBoxOptions } from 'vscode';

export const resources: { dispose: ReturnType<typeof mock.fn<() => void>> }[] = [];
export const handlers = new Map<string, (...args: unknown[]) => unknown>();
export const channels: { name: string; lines: string[] }[] = [];
export const resource = () => {
  const item = { dispose: mock.fn<() => void>() };
  resources.push(item);
  return item;
};

export const window = {
  createStatusBarItem: () => ({ ...resource(), show() {}, hide() {} }),
  createOutputChannel: (name: string) => {
    const lines: string[] = [];
    channels.push({ name, lines });
    return { ...resource(), appendLine: (line: string) => lines.push(line) };
  },
  registerWebviewViewProvider: resource,
  onDidChangeActiveTextEditor: resource,
  onDidChangeTextEditorSelection: resource,
  showInputBox: async (_options: InputBoxOptions): Promise<string | undefined> => undefined,
  showErrorMessage: mock.fn<(text: string) => void>(),
  showQuickPick: async (_items: { id: string; label: string; description: string }[], _options: { title: string; canPickMany?: boolean }): Promise<unknown> => undefined,
  showWarningMessage: async (_text: string, _options: { modal: boolean; detail: string }, _action: string): Promise<string | undefined> => undefined,
  showInformationMessage: (_text: string) => {},
};
export const workspace = {
  isTrusted: false,
  getConfiguration: (_section: string) => ({
    get: (_key: string, fallback?: unknown): unknown => fallback,
    update: async (_key: string, _value: unknown, _target: number) => {},
  }),
  onDidCloseTextDocument: resource,
  registerTextDocumentContentProvider: resource,
};
export const languages = {
  createDiagnosticCollection: resource,
  registerCodeActionsProvider: resource,
  registerCodeLensProvider: resource,
};
export const commands = {
  executeCommand: async (_name: string) => {},
  registerCommand(name: string, handler: (...args: unknown[]) => unknown) {
    if (handlers.has(name)) throw new Error('Command already registered: ' + name);
    handlers.set(name, handler);
    const registration = resource();
    registration.dispose.mock.mockImplementation(() => { handlers.delete(name); });
    return registration;
  },
};
export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };
export const StatusBarAlignment = { Left: 1 };
export const CodeActionKind = { RefactorRewrite: 'refactor.rewrite' };
