import { mock } from 'node:test';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { InputBoxOptions } from 'vscode';

export const resources: { dispose: ReturnType<typeof mock.fn<() => void>> }[] = [];
export const handlers = new Map<string, (...args: unknown[]) => unknown>();
export const channels: { name: string; lines: string[] }[] = [];
export const resource = () => {
  const item = { dispose: mock.fn<() => void>() };
  resources.push(item);
  return item;
};

const file = (fsPath: string) => ({ scheme: 'file', fsPath, toString: () => pathToFileURL(fsPath).href });
export const Uri = { file, from: (value: { scheme: string; path: string }) => ({
  scheme: value.scheme, fsPath: value.path, toString: () => value.scheme + ':' + value.path,
}), joinPath: (root: ReturnType<typeof file>, ...parts: string[]) => file(path.join(root.fsPath, ...parts)) };
export const ProgressLocation = { Notification: 15, Window: 10 };
export const ViewColumn = { Beside: -2 };
export class Range {
  constructor(readonly start: number, readonly end: number, readonly endLine?: number, readonly endCharacter?: number) {}
}
export class Selection {
  constructor(readonly start: {line: number; character: number}, readonly end: {line: number; character: number}) {}
  get isEmpty() { return this.start.line === this.end.line && this.start.character === this.end.character; }
}
export class CodeAction {
  constructor(readonly title: string, readonly kind: string) {}
}
export class CodeLens {
  constructor(readonly range: Range, readonly command: object) {}
}
export const SymbolKind = { Function: 11, Method: 5, Constant: 13 };
export const DiagnosticSeverity = { Error: 0, Warning: 1 };
export class Diagnostic {
  source?: string;
  constructor(readonly range: Range, readonly message: string, readonly severity: number) {}
}
export class Position {
  constructor(readonly line: number, readonly character: number) {}
}
export class WorkspaceEdit {
  creations: { uri: ReturnType<typeof file>; options: { overwrite: boolean } }[] = [];
  insertions: { uri: ReturnType<typeof file>; position: Position; text: string }[] = [];
  deletions: ReturnType<typeof file>[] = [];
  createFile(uri: ReturnType<typeof file>, options: { overwrite: boolean }) { this.creations.push({ uri, options }); }
  insert(uri: ReturnType<typeof file>, position: Position, text: string) { this.insertions.push({ uri, position, text }); }
  deleteFile(uri: ReturnType<typeof file>) { this.deletions.push(uri); }
  replacements: { uri: ReturnType<typeof file>; range: Range; text: string }[] = [];
  get size() { return this.creations.length + this.insertions.length + this.replacements.length + this.deletions.length; }
  replace(uri: ReturnType<typeof file>, range: Range, text: string) { this.replacements.push({ uri, range, text }); }
}

export const window = {
  withProgress: async <T>(_options: { title: string }, task: (progress: object, token: {
    onCancellationRequested: (listener: () => void) => ReturnType<typeof resource>;
  }) => Promise<T>) => task({}, { onCancellationRequested: () => resource() }),
  createWebviewPanel: () => ({
    visible: true, dispose() {}, reveal() {}, onDidDispose: resource,
    webview: { html: '', cspSource: 'webview', asWebviewUri: (uri: ReturnType<typeof file>) => uri,
      onDidReceiveMessage: (_listener: (message: unknown) => void) => resource(), postMessage: async (_message: unknown) => true },
  }),
  createStatusBarItem: () => ({ ...resource(), show() {}, hide() {} }),
  createOutputChannel: (name: string) => {
    const lines: string[] = [];
    channels.push({ name, lines });
    return { ...resource(), appendLine: (line: string) => lines.push(line) };
  },
  registerWebviewViewProvider: resource,
  onDidChangeActiveTextEditor: resource,
  onDidChangeTextEditorSelection: resource,
  showTextDocument: async (uri: ReturnType<typeof file>) => ({ document: { uri, fileName: uri.fsPath } }),
  showOpenDialog: async (): Promise<ReturnType<typeof file>[] | undefined> => undefined,
  showInputBox: async (_options: InputBoxOptions): Promise<string | undefined> => undefined,
  showErrorMessage: mock.fn<(text: string) => void>(),
  showQuickPick: async (_items: { id: string; label: string; description: string }[], _options: { title: string; canPickMany?: boolean }): Promise<unknown> => undefined,
  showWarningMessage: async (_text: string, _options: { modal: boolean; detail: string }, _action: string): Promise<string | undefined> => undefined,
  showInformationMessage: async (_text: string) => {},
};
export const workspace = {
  workspaceFolders: [] as { uri: ReturnType<typeof file> }[],
  isTrusted: false,
  textDocuments: [] as {uri: ReturnType<typeof file>; getText(): string; isDirty: boolean}[],
  findFiles: async () => [],
  getWorkspaceFolder: (_uri: ReturnType<typeof file>): {uri: ReturnType<typeof file>} | undefined => undefined,
  openTextDocument: async (_uri: ReturnType<typeof file>): Promise<unknown> => undefined,
  applyEdit: async (_edit: WorkspaceEdit) => false,
  getConfiguration: (_section: string) => ({
    get: (_key: string, fallback?: unknown): unknown => fallback,
    update: async (_key: string, _value: unknown, _target: number) => {},
  }),
  onDidCloseTextDocument: (_listener: (doc: { uri: ReturnType<typeof file> }) => void) => resource(),
  registerTextDocumentContentProvider: (_scheme: string, _provider: { provideTextDocumentContent(uri: ReturnType<typeof file>): string }) => resource(),
};
export const languages = {
  createDiagnosticCollection: () => ({ ...resource(), clear() {}, set(_uri: ReturnType<typeof file>, _diagnostics: Diagnostic[]) {} }),
  setTextDocumentLanguage: async (_document: unknown, _language: string) => {},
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
export const TaskScope = { Global: 1 };
export const TaskRevealKind = { Always: 1 };
export const TaskPanelKind = { Dedicated: 1 };
export class ProcessExecution {
  constructor(readonly executable: string, readonly args: string[], readonly options?: { env: Record<string, string> }) {}
}
export class Task {
  constructor(readonly definition: { id: string }, readonly scope: number, readonly name: string,
              readonly source: string, readonly execution: ProcessExecution) {}
}
export type TaskResult = { execution: { task: Task }; exitCode?: number };
export const tasks = {
  onDidStartTaskProcess: (_callback: (event: TaskResult) => void) => resource(),
  onDidEndTaskProcess: (_callback: (event: TaskResult) => void) => resource(),
  onDidEndTask: (_callback: (event: TaskResult) => void) => resource(),
  executeTask: async (_task: Task) => {},
};
export const StatusBarAlignment = { Left: 1 };
export const CodeActionKind = { RefactorRewrite: 'refactor.rewrite' };
