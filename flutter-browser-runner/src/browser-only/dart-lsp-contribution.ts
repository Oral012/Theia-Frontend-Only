import { inject, injectable } from '@theia/core/shared/inversify';
import { CommandContribution, CommandRegistry, URI } from '@theia/core/lib/common';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { EditorManager } from '@theia/editor/lib/browser';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { ProblemManager } from '@theia/markers/lib/browser';
import { Diagnostic as ProtocolDiagnostic } from '@theia/core/shared/vscode-languageserver-protocol';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import * as monaco from '@theia/monaco-editor-core';
import { DartPadBridge, DartPadBridgeService } from './dartpad-bridge-service';
import { STARTER_PUBSPEC } from './starter-project-contribution';

const EXECUTE_LSP_COMMAND_ID = 'dart.lsp.executeCommand';

interface JsonRpcMessage {
    jsonrpc: string;
    id?: number;
    method?: string;
    params?: unknown;
    result?: unknown;
    error?: { code: number; message: string };
}

interface LspRange {
    start: { line: number; character: number };
    end: { line: number; character: number };
}

interface LspDiagnostic {
    range: LspRange;
    severity?: number;
    message: string;
    source?: string;
    code?: string | number;
}

interface LspCompletionItem {
    label: string;
    kind?: number;
    detail?: string;
    documentation?: string | { kind: string; value: string };
    insertText?: string;
    insertTextFormat?: number;
    sortText?: string;
    filterText?: string;
    textEdit?: {
        range?: LspRange;
        insert?: LspRange;
        replace?: LspRange;
        newText: string;
    };
}

interface LspTextEdit {
    range: LspRange;
    newText: string;
}

interface LspWorkspaceEdit {
    changes?: Record<string, LspTextEdit[]>;
    documentChanges?: Array<{
        kind?: string;
        textDocument?: { uri: string };
        edits?: LspTextEdit[];
    }>;
}

interface LspCommand {
    title: string;
    command: string;
    arguments?: unknown[];
}

interface LspCodeAction {
    title: string;
    kind?: string;
    isPreferred?: boolean;
    disabled?: { reason: string };
    edit?: LspWorkspaceEdit;
    command?: LspCommand | string;
    arguments?: unknown[];
    data?: unknown;
}

@injectable()
export class DartLspContribution implements FrontendApplicationContribution, CommandContribution {
    @inject(DartPadBridgeService)
    protected readonly bridgeService!: DartPadBridgeService;

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(WorkspaceService)
    protected readonly workspaceService!: WorkspaceService;

    @inject(EditorManager)
    protected readonly editorManager!: EditorManager;

    @inject(ProblemManager)
    protected readonly problemManager!: ProblemManager;

    private bridge: DartPadBridge | undefined;
    private workspaceFolder = '';
    private nextRequestId = 1;
    private readonly pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: unknown) => void }>();
    private readonly docVersions = new Map<string, number>();
    private readonly changeTimers = new Map<string, number>();
    private readonly rawCodeActions = new WeakMap<monaco.languages.CodeAction, LspCodeAction>();
    private syncFilesTimer: number | undefined;
    private syncInFlight: Promise<void> | undefined;
    private initialized = false;
    private providersRegistered = false;

    onStart(): void {
        this.registerMonacoProviders();
        this.startLspInBackground().catch(err => {
            console.warn('Dart LSP initialization skipped/failed:', err);
        });
    }

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(
            { id: EXECUTE_LSP_COMMAND_ID, label: 'Execute Dart LSP Command' },
            {
                execute: async (command?: string, args?: unknown[]) => {
                    if (!this.initialized || !command) {
                        return;
                    }
                    await this.sendRequest('workspace/executeCommand', {
                        command,
                        arguments: args ?? [],
                    });
                },
            }
        );
    }

    protected async startLspInBackground(): Promise<void> {
        const bridge = await this.bridgeService.ensureLoaded();
        await bridge.init();
        this.bridge = bridge;

        const files = await this.collectProjectFiles();
        await bridge.writeFiles(files);

        this.workspaceFolder = await bridge.startLsp(jsonStr => this.handleIncomingLsp(jsonStr));
        const rootUri = this.toLspRootUri();

        await this.sendRequest('initialize', {
            processId: null,
            rootUri,
            capabilities: {
                workspace: {
                    applyEdit: true,
                    workspaceEdit: { documentChanges: true },
                    executeCommand: { dynamicRegistration: false },
                },
                textDocument: {
                    synchronization: { didSave: true, dynamicRegistration: false },
                    completion: {
                        completionItem: {
                            snippetSupport: true,
                            insertReplaceSupport: true,
                            documentationFormat: ['markdown', 'plaintext'],
                        },
                    },
                    hover: { contentFormat: ['markdown', 'plaintext'] },
                    definition: { linkSupport: true },
                    codeAction: {
                        dynamicRegistration: false,
                        codeActionLiteralSupport: {
                            codeActionKind: {
                                valueSet: [
                                    '',
                                    'quickfix',
                                    'refactor',
                                    'refactor.extract',
                                    'refactor.inline',
                                    'refactor.rewrite',
                                    'source',
                                    'source.organizeImports',
                                    'source.fixAll',
                                ],
                            },
                        },
                        dataSupport: true,
                        resolveSupport: {
                            properties: ['edit'],
                        },
                    },
                    formatting: { dynamicRegistration: false },
                    publishDiagnostics: { relatedInformation: true },
                },
            },
        });
        this.sendNotification('initialized', {});
        this.initialized = true;

        for (const model of monaco.editor.getModels()) {
            this.attachModel(model);
        }
        monaco.editor.onDidCreateModel(model => this.attachModel(model));

        this.fileService.onDidFilesChange(event => {
            const hasRelevantChange = event.changes.some(c => {
                const p = c.resource.path.toString();
                if (p.includes('/.theia/') || p.startsWith('/.theia')) {
                    return false;
                }
                return p.endsWith('.dart') || p.endsWith('/pubspec.yaml') || p === '/pubspec.yaml';
            });
            if (hasRelevantChange) {
                this.scheduleFileSync();
            }
        });
    }

    protected scheduleFileSync(): void {
        if (this.syncFilesTimer !== undefined) {
            window.clearTimeout(this.syncFilesTimer);
        }
        this.syncFilesTimer = window.setTimeout(() => {
            this.syncFilesTimer = undefined;
            void this.syncProjectFilesToWorker();
        }, 180);
    }

    protected async flushFileSync(): Promise<void> {
        if (this.syncFilesTimer !== undefined) {
            window.clearTimeout(this.syncFilesTimer);
            this.syncFilesTimer = undefined;
            await this.syncProjectFilesToWorker();
        } else if (this.syncInFlight) {
            await this.syncInFlight;
        }
    }

    protected async syncProjectFilesToWorker(): Promise<void> {
        if (!this.bridge || !this.initialized) {
            return;
        }
        const run = async () => {
            const files = await this.collectProjectFiles();
            await this.bridge!.writeFiles(files);
        };
        this.syncInFlight = run().catch(err => {
            console.warn('Dart LSP file sync warning:', err);
        });
        await this.syncInFlight;
        this.syncInFlight = undefined;
    }

    protected async collectProjectFiles(): Promise<Record<string, string>> {
        const rootUri = this.workspaceService.tryGetRoots()[0]?.resource ?? new URI('file:///');
        const files: Record<string, string> = {};

        const walk = async (dirUri: URI): Promise<void> => {
            const stat = await this.fileService.resolve(dirUri);
            for (const child of stat.children ?? []) {
                if (child.name.startsWith('.')) {
                    continue;
                }
                if (child.isDirectory) {
                    await walk(child.resource);
                } else if (child.name.endsWith('.dart') || child.name === 'pubspec.yaml') {
                    const rel = rootUri.relative(child.resource)?.toString().replace(/^\/+/, '');
                    if (rel) {
                        const content = await this.fileService.read(child.resource);
                        files[rel] = content.value;
                    }
                }
            }
        };

        try {
            await walk(rootUri);
        } catch {
            // ignore if workspace not yet ready
        }

        // Overlay open editor buffers so unsaved changes are also visible
        for (const widget of this.editorManager.all) {
            const uri = widget.editor.uri;
            if (uri.path.ext === '.dart' || uri.path.base === 'pubspec.yaml') {
                const rel = rootUri.relative(uri)?.toString().replace(/^\/+/, '');
                if (rel) {
                    files[rel] = widget.editor.document.getText();
                }
            }
        }

        if (!files['pubspec.yaml']) {
            files['pubspec.yaml'] = STARTER_PUBSPEC;
        }
        return files;
    }

    protected toLspRootUri(): string {
        const normalized = this.workspaceFolder.replace(/^\/+|\/+$/g, '');
        return normalized ? `file:///${normalized}` : 'file:///';
    }

    protected toLspUri(model: monaco.editor.ITextModel): string | undefined {
        if (!this.workspaceFolder) {
            return undefined;
        }
        const relPath = model.uri.path.replace(/^\/+/, '');
        if (!relPath.endsWith('.dart')) {
            return undefined;
        }
        return `${this.toLspRootUri()}/${relPath}`;
    }

    protected lspUriToRelativePath(lspUri: string): string | undefined {
        const normalizedRoot = `${this.toLspRootUri()}/`;
        if (lspUri.startsWith(normalizedRoot)) {
            return lspUri.slice(normalizedRoot.length).replace(/^\/+/, '');
        }
        const rawPrefix = `file://${this.workspaceFolder.replace(/\/+$/, '')}/`;
        if (lspUri.startsWith(rawPrefix)) {
            return lspUri.slice(rawPrefix.length).replace(/^\/+/, '');
        }
        return undefined;
    }

    protected lspUriToMonacoUri(lspUri: string): monaco.Uri | undefined {
        const relPath = this.lspUriToRelativePath(lspUri);
        if (!relPath) {
            return undefined;
        }
        const openModel = monaco.editor.getModels().find(m => m.uri.path.replace(/^\/+/, '') === relPath);
        return openModel ? openModel.uri : monaco.Uri.parse(`file:///${relPath}`);
    }

    protected toMonacoRange(range: LspRange): monaco.IRange {
        return {
            startLineNumber: range.start.line + 1,
            startColumn: range.start.character + 1,
            endLineNumber: range.end.line + 1,
            endColumn: range.end.character + 1,
        };
    }

    protected attachModel(model: monaco.editor.ITextModel): void {
        if (model.getLanguageId() !== 'dart' && !model.uri.path.endsWith('.dart')) {
            return;
        }
        const lspUri = this.toLspUri(model);
        if (!lspUri || !this.initialized) {
            return;
        }

        if (!this.docVersions.has(lspUri)) {
            this.docVersions.set(lspUri, 1);
            this.sendNotification('textDocument/didOpen', {
                textDocument: {
                    uri: lspUri,
                    languageId: 'dart',
                    version: 1,
                    text: model.getValue(),
                },
            });
            // Ensure worker disk also knows about newly opened/created files
            this.scheduleFileSync();
        }

        model.onDidChangeContent(() => {
            const existing = this.changeTimers.get(lspUri);
            if (existing !== undefined) {
                window.clearTimeout(existing);
            }
            const timer = window.setTimeout(() => {
                this.changeTimers.delete(lspUri);
                this.flushModelChange(model, lspUri);
            }, 120);
            this.changeTimers.set(lspUri, timer);
        });
    }

    protected flushModelChange(model: monaco.editor.ITextModel, lspUri: string): void {
        const pendingTimer = this.changeTimers.get(lspUri);
        if (pendingTimer !== undefined) {
            window.clearTimeout(pendingTimer);
            this.changeTimers.delete(lspUri);
        }
        const nextVersion = (this.docVersions.get(lspUri) ?? 1) + 1;
        this.docVersions.set(lspUri, nextVersion);
        this.sendNotification('textDocument/didChange', {
            textDocument: { uri: lspUri, version: nextVersion },
            contentChanges: [{ text: model.getValue() }],
        });
    }

    protected async flushBeforeRequest(model: monaco.editor.ITextModel, lspUri: string): Promise<void> {
        await this.flushFileSync();
        if (this.changeTimers.has(lspUri)) {
            this.flushModelChange(model, lspUri);
        }
    }

    protected sendRequest(method: string, params: unknown): Promise<unknown> {
        if (!this.bridge) {
            return Promise.reject(new Error('LSP bridge not ready'));
        }
        const id = this.nextRequestId++;
        const payload: JsonRpcMessage = { jsonrpc: '2.0', id, method, params };
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.bridge!.sendLsp(JSON.stringify(payload));
        });
    }

    protected sendNotification(method: string, params: unknown): void {
        if (!this.bridge) {
            return;
        }
        const payload: JsonRpcMessage = { jsonrpc: '2.0', method, params };
        this.bridge.sendLsp(JSON.stringify(payload));
    }

    protected sendResponse(id: number, result: unknown): void {
        if (!this.bridge) {
            return;
        }
        const payload: JsonRpcMessage = { jsonrpc: '2.0', id, result };
        this.bridge.sendLsp(JSON.stringify(payload));
    }

    protected handleIncomingLsp(jsonStr: string): void {
        const msg = JSON.parse(jsonStr) as JsonRpcMessage;

        if (msg.id !== undefined && msg.method === 'workspace/applyEdit') {
            const params = msg.params as { edit?: LspWorkspaceEdit } | undefined;
            const applied = params?.edit ? this.applyLspWorkspaceEditToModels(params.edit) : false;
            this.sendResponse(msg.id, { applied });
            return;
        }

        if (msg.id !== undefined && !msg.method && (msg.result !== undefined || msg.error !== undefined)) {
            const waiter = this.pending.get(msg.id);
            if (waiter) {
                this.pending.delete(msg.id);
                if (msg.error) {
                    waiter.reject(new Error(msg.error.message));
                } else {
                    waiter.resolve(msg.result);
                }
            }
            return;
        }

        if (msg.method === 'textDocument/publishDiagnostics' && msg.params) {
            const params = msg.params as { uri: string; diagnostics: LspDiagnostic[] };
            const relPath = this.lspUriToRelativePath(params.uri);
            if (!relPath) {
                return;
            }
            const rawDiagnostics = params.diagnostics ?? [];
            const model = monaco.editor.getModels().find(m => m.uri.path.replace(/^\/+/, '') === relPath);
            if (model) {
                const markers: monaco.editor.IMarkerData[] = rawDiagnostics.map(d => ({
                    severity:
                        d.severity === 1
                            ? monaco.MarkerSeverity.Error
                            : d.severity === 2
                              ? monaco.MarkerSeverity.Warning
                              : d.severity === 4
                                ? monaco.MarkerSeverity.Hint
                                : monaco.MarkerSeverity.Info,
                    message: d.message,
                    startLineNumber: d.range.start.line + 1,
                    startColumn: d.range.start.character + 1,
                    endLineNumber: d.range.end.line + 1,
                    endColumn: d.range.end.character + 1,
                    source: d.source ?? 'dart',
                    code: d.code !== undefined ? String(d.code) : undefined,
                }));
                monaco.editor.setModelMarkers(model, 'dart-lsp', markers);
            }

            const theiaUri = model ? new URI(model.uri.toString()) : new URI(`file:///${relPath}`);
            const protocolDiagnostics: ProtocolDiagnostic[] = rawDiagnostics.map(d => ({
                range: d.range,
                severity: (d.severity ?? 1) as ProtocolDiagnostic['severity'],
                message: d.message,
                source: d.source ?? 'dart',
                code: d.code,
            }));
            this.problemManager.setMarkers(theiaUri, 'dart-lsp', protocolDiagnostics);
        }
    }

    protected applyLspWorkspaceEditToModels(edit: LspWorkspaceEdit): boolean {
        const monacoEdits = this.convertLspWorkspaceEdit(edit);
        if (!monacoEdits || monacoEdits.edits.length === 0) {
            return false;
        }
        for (const entry of monacoEdits.edits) {
            if (!('textEdit' in entry)) {
                continue;
            }
            const targetModel = monaco.editor
                .getModels()
                .find(m => m.uri.toString() === entry.resource.toString());
            if (targetModel) {
                targetModel.pushEditOperations([], [{ range: entry.textEdit.range, text: entry.textEdit.text }], () => null);
            }
        }
        return true;
    }

    protected convertLspWorkspaceEdit(edit?: LspWorkspaceEdit): monaco.languages.WorkspaceEdit | undefined {
        if (!edit) {
            return undefined;
        }
        const edits: monaco.languages.IWorkspaceTextEdit[] = [];

        if (edit.changes) {
            for (const [uri, textEdits] of Object.entries(edit.changes)) {
                const targetUri = this.lspUriToMonacoUri(uri);
                if (!targetUri) {
                    continue;
                }
                for (const e of textEdits) {
                    edits.push({
                        resource: targetUri,
                        versionId: undefined,
                        textEdit: {
                            range: this.toMonacoRange(e.range),
                            text: e.newText,
                        },
                    });
                }
            }
        }

        if (edit.documentChanges) {
            for (const docChange of edit.documentChanges) {
                if (docChange.kind) {
                    continue;
                }
                const targetUri = docChange.textDocument?.uri
                    ? this.lspUriToMonacoUri(docChange.textDocument.uri)
                    : undefined;
                if (!targetUri || !docChange.edits) {
                    continue;
                }
                for (const e of docChange.edits) {
                    edits.push({
                        resource: targetUri,
                        versionId: undefined,
                        textEdit: {
                            range: this.toMonacoRange(e.range),
                            text: e.newText,
                        },
                    });
                }
            }
        }

        return edits.length > 0 ? { edits } : undefined;
    }

    protected toMonacoCommand(cmd?: LspCommand | string, args?: unknown[]): monaco.languages.Command | undefined {
        if (!cmd) {
            return undefined;
        }
        if (typeof cmd === 'string') {
            return {
                id: EXECUTE_LSP_COMMAND_ID,
                title: cmd,
                arguments: [cmd, args ?? []],
            };
        }
        return {
            id: EXECUTE_LSP_COMMAND_ID,
            title: cmd.title,
            arguments: [cmd.command, cmd.arguments ?? []],
        };
    }

    protected registerMonacoProviders(): void {
        if (this.providersRegistered) {
            return;
        }
        this.providersRegistered = true;

        monaco.languages.registerCompletionItemProvider('dart', {
            triggerCharacters: ['.', ':', '(', '$', ' ', '/', "'", '"'],
            provideCompletionItems: async (model, position) => {
                const word = model.getWordUntilPosition(position);
                const defaultRange: monaco.IRange = {
                    startLineNumber: position.lineNumber,
                    endLineNumber: position.lineNumber,
                    startColumn: word.startColumn,
                    endColumn: word.endColumn,
                };

                const fallbackSnippets: monaco.languages.CompletionItem[] = [
                    {
                        label: 'stless',
                        kind: monaco.languages.CompletionItemKind.Snippet,
                        detail: 'Flutter StatelessWidget',
                        insertText: [
                            'class ${1:MyWidget} extends StatelessWidget {',
                            '  const ${1:MyWidget}({super.key});',
                            '',
                            '  @override',
                            '  Widget build(BuildContext context) {',
                            '    return ${2:const Placeholder()};',
                            '  }',
                            '}',
                        ].join('\n'),
                        insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
                        range: defaultRange,
                    },
                    {
                        label: 'stful',
                        kind: monaco.languages.CompletionItemKind.Snippet,
                        detail: 'Flutter StatefulWidget',
                        insertText: [
                            'class ${1:MyWidget} extends StatefulWidget {',
                            '  const ${1:MyWidget}({super.key});',
                            '',
                            '  @override',
                            '  State<${1:MyWidget}> createState() => _${1:MyWidget}State();',
                            '}',
                            '',
                            'class _${1:MyWidget}State extends State<${1:MyWidget}> {',
                            '  @override',
                            '  Widget build(BuildContext context) {',
                            '    return ${2:const Placeholder()};',
                            '  }',
                            '}',
                        ].join('\n'),
                        insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
                        range: defaultRange,
                    },
                ];

                if (!this.initialized) {
                    return { suggestions: fallbackSnippets };
                }
                const lspUri = this.toLspUri(model);
                if (!lspUri) {
                    return { suggestions: [] };
                }
                try {
                    await this.flushBeforeRequest(model, lspUri);
                    const res = (await this.sendRequest('textDocument/completion', {
                        textDocument: { uri: lspUri },
                        position: { line: position.lineNumber - 1, character: position.column - 1 },
                    })) as { isIncomplete?: boolean; items?: LspCompletionItem[] } | LspCompletionItem[] | null;

                    const items = Array.isArray(res) ? res : res?.items ?? [];
                    const incomplete = !Array.isArray(res) && Boolean(res?.isIncomplete);

                    const suggestions: monaco.languages.CompletionItem[] = items.map(item => {
                        const editRange = item.textEdit?.range ?? item.textEdit?.insert;
                        return {
                            label: item.label,
                            kind: this.mapCompletionKind(item.kind),
                            detail: item.detail,
                            documentation:
                                typeof item.documentation === 'string'
                                    ? item.documentation
                                    : item.documentation?.value,
                            insertText: item.textEdit?.newText ?? item.insertText ?? item.label,
                            insertTextRules:
                                item.insertTextFormat === 2
                                    ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet
                                    : undefined,
                            sortText: item.sortText,
                            filterText: item.filterText,
                            range: editRange ? this.toMonacoRange(editRange) : defaultRange,
                        };
                    });

                    return { incomplete, suggestions };
                } catch {
                    return { suggestions: [] };
                }
            },
        });

        monaco.languages.registerDefinitionProvider('dart', {
            provideDefinition: async (model, position) => {
                if (!this.initialized) {
                    return null;
                }
                const lspUri = this.toLspUri(model);
                if (!lspUri) {
                    return null;
                }
                try {
                    await this.flushBeforeRequest(model, lspUri);
                    const res = (await this.sendRequest('textDocument/definition', {
                        textDocument: { uri: lspUri },
                        position: { line: position.lineNumber - 1, character: position.column - 1 },
                    })) as
                        | { uri: string; range: LspRange }
                        | Array<{ uri?: string; range?: LspRange; targetUri?: string; targetSelectionRange?: LspRange; targetRange?: LspRange }>
                        | null;

                    if (!res) {
                        return null;
                    }
                    const list = Array.isArray(res) ? res : [res];
                    const locations: monaco.languages.Location[] = [];
                    for (const loc of list) {
                        const targetUri = 'targetUri' in loc && loc.targetUri ? loc.targetUri : loc.uri;
                        const targetRange =
                            'targetSelectionRange' in loc && loc.targetSelectionRange
                                ? loc.targetSelectionRange
                                : 'targetRange' in loc && loc.targetRange
                                  ? loc.targetRange
                                  : loc.range;
                        if (!targetUri || !targetRange) {
                            continue;
                        }
                        const monacoUri = this.lspUriToMonacoUri(targetUri);
                        if (!monacoUri) {
                            continue;
                        }
                        locations.push({
                            uri: monacoUri,
                            range: this.toMonacoRange(targetRange),
                        });
                    }
                    return locations;
                } catch {
                    return null;
                }
            },
        });

        monaco.languages.registerHoverProvider('dart', {
            provideHover: async (model, position) => {
                if (!this.initialized) {
                    return null;
                }
                const lspUri = this.toLspUri(model);
                if (!lspUri) {
                    return null;
                }
                try {
                    await this.flushBeforeRequest(model, lspUri);
                    const res = (await this.sendRequest('textDocument/hover', {
                        textDocument: { uri: lspUri },
                        position: { line: position.lineNumber - 1, character: position.column - 1 },
                    })) as { contents?: string | { value: string } | Array<string | { value: string }>; range?: LspRange } | null;

                    if (!res || !res.contents) {
                        return null;
                    }
                    const raw = Array.isArray(res.contents) ? res.contents : [res.contents];
                    const contents = raw.map(c => ({
                        value: typeof c === 'string' ? c : c.value,
                    }));
                    return {
                        contents,
                        range: res.range ? this.toMonacoRange(res.range) : undefined,
                    };
                } catch {
                    return null;
                }
            },
        });

        monaco.languages.registerDocumentFormattingEditProvider('dart', {
            provideDocumentFormattingEdits: async (model, options) => {
                if (!this.initialized) {
                    return [];
                }
                const lspUri = this.toLspUri(model);
                if (!lspUri) {
                    return [];
                }
                try {
                    await this.flushBeforeRequest(model, lspUri);
                    const res = (await this.sendRequest('textDocument/formatting', {
                        textDocument: { uri: lspUri },
                        options: {
                            tabSize: options.tabSize,
                            insertSpaces: options.insertSpaces,
                        },
                    })) as LspTextEdit[] | null;

                    if (!res) {
                        return [];
                    }
                    return res.map(edit => ({
                        range: this.toMonacoRange(edit.range),
                        text: edit.newText,
                    }));
                } catch {
                    return [];
                }
            },
        });

        monaco.languages.registerCodeActionProvider(
            'dart',
            {
                provideCodeActions: async (model, range, context) => {
                    if (!this.initialized) {
                        return { actions: [], dispose: () => {} };
                    }
                    const lspUri = this.toLspUri(model);
                    if (!lspUri) {
                        return { actions: [], dispose: () => {} };
                    }
                    try {
                        await this.flushBeforeRequest(model, lspUri);
                        const res = (await this.sendRequest('textDocument/codeAction', {
                            textDocument: { uri: lspUri },
                            range: {
                                start: { line: range.startLineNumber - 1, character: range.startColumn - 1 },
                                end: { line: range.endLineNumber - 1, character: range.endColumn - 1 },
                            },
                            context: {
                                only: context.only ? [context.only] : undefined,
                                triggerKind: context.trigger,
                                diagnostics: context.markers.map(m => ({
                                    range: {
                                        start: { line: m.startLineNumber - 1, character: m.startColumn - 1 },
                                        end: { line: m.endLineNumber - 1, character: m.endColumn - 1 },
                                    },
                                    message: m.message,
                                    severity:
                                        m.severity === monaco.MarkerSeverity.Error
                                            ? 1
                                            : m.severity === monaco.MarkerSeverity.Warning
                                              ? 2
                                              : 3,
                                })),
                            },
                        })) as LspCodeAction[] | null;

                        if (!res) {
                            return { actions: [], dispose: () => {} };
                        }

                        const actions: monaco.languages.CodeAction[] = [];
                        for (const item of res) {
                            const edit = this.convertLspWorkspaceEdit(item.edit);
                            const command =
                                typeof item.command === 'string' || item.command
                                    ? this.toMonacoCommand(item.command, item.arguments)
                                    : undefined;

                            // Skip only if action has neither edits, command, nor data for codeAction/resolve
                            if (!edit && !command && item.data === undefined) {
                                continue;
                            }

                            const action: monaco.languages.CodeAction = {
                                title: item.title,
                                kind: item.kind,
                                isPreferred: item.isPreferred,
                                disabled: item.disabled?.reason,
                                edit,
                                command,
                            };
                            this.rawCodeActions.set(action, item);
                            actions.push(action);
                        }

                        return { actions, dispose: () => {} };
                    } catch {
                        return { actions: [], dispose: () => {} };
                    }
                },
                resolveCodeAction: async codeAction => {
                    const raw = this.rawCodeActions.get(codeAction);
                    if (!raw || !this.initialized) {
                        return codeAction;
                    }
                    try {
                        const resolved = (await this.sendRequest('codeAction/resolve', raw)) as LspCodeAction | null;
                        if (!resolved) {
                            return codeAction;
                        }
                        const resolvedEdit = this.convertLspWorkspaceEdit(resolved.edit);
                        const resolvedCommand =
                            typeof resolved.command === 'string' || resolved.command
                                ? this.toMonacoCommand(resolved.command, resolved.arguments)
                                : codeAction.command;
                        return {
                            ...codeAction,
                            edit: resolvedEdit ?? codeAction.edit,
                            command: resolvedCommand,
                        };
                    } catch {
                        return codeAction;
                    }
                },
            },
            {
                providedCodeActionKinds: ['quickfix', 'refactor', 'source'],
            }
        );
    }

    protected mapCompletionKind(kind?: number): monaco.languages.CompletionItemKind {
        switch (kind) {
            case 2:
                return monaco.languages.CompletionItemKind.Method;
            case 3:
                return monaco.languages.CompletionItemKind.Function;
            case 4:
                return monaco.languages.CompletionItemKind.Constructor;
            case 5:
                return monaco.languages.CompletionItemKind.Field;
            case 6:
                return monaco.languages.CompletionItemKind.Variable;
            case 7:
                return monaco.languages.CompletionItemKind.Class;
            case 8:
                return monaco.languages.CompletionItemKind.Interface;
            case 9:
                return monaco.languages.CompletionItemKind.Module;
            case 10:
                return monaco.languages.CompletionItemKind.Property;
            case 13:
                return monaco.languages.CompletionItemKind.Enum;
            case 14:
                return monaco.languages.CompletionItemKind.Keyword;
            case 15:
                return monaco.languages.CompletionItemKind.Snippet;
            default:
                return monaco.languages.CompletionItemKind.Text;
        }
    }
}
