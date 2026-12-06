import { mock } from 'node:test';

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
  showErrorMessage: mock.fn<(text: string) => void>(),
  showQuickPick: async (_items: { id: string; label: string; description: string }[], _options: { title: string; canPickMany?: boolean }): Promise<unknown> => undefined,
  showWarningMessage: async (_text: string, _options: { modal: boolean; detail: string }, _action: string): Promise<string | undefined> => undefined,
  showInformationMessage: (_text: string) => {},
};
export const workspace = {
  isTrusted: false,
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
export const StatusBarAlignment = { Left: 1 };
export const CodeActionKind = { RefactorRewrite: 'refactor.rewrite' };
