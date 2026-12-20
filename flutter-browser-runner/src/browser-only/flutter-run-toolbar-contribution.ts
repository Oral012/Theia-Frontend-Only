import { inject, injectable } from '@theia/core/shared/inversify';
import { CommandContribution, CommandRegistry, URI } from '@theia/core/lib/common';
import { ApplicationShell, WidgetManager } from '@theia/core/lib/browser';
import { codicon, Widget } from '@theia/core/lib/browser/widgets/widget';
import { NAVIGATION, TabBarToolbarContribution, TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { EditorManager, EditorWidget } from '@theia/editor/lib/browser';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { OutputChannel, OutputChannelManager, OutputChannelSeverity } from '@theia/output/lib/browser/output-channel';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { DartPadBridgeService } from './dartpad-bridge-service';
import { FlutterPreviewWidget } from './flutter-preview-widget';
import { STARTER_PUBSPEC } from './starter-project-contribution';

export const RUN_FLUTTER_COMMAND = {
    id: 'flutter.browser.run',
    label: 'Run Flutter',
    iconClass: codicon('play'),
};

export const HOT_RELOAD_FLUTTER_COMMAND = {
    id: 'flutter.browser.hotReload',
    label: 'Hot Reload',
    iconClass: codicon('zap'),
};

export const HOT_RESTART_FLUTTER_COMMAND = {
    id: 'flutter.browser.hotRestart',
    label: 'Hot Restart',
    iconClass: codicon('debug-restart'),
};

export const STOP_FLUTTER_COMMAND = {
    id: 'flutter.browser.stop',
    label: 'Stop Flutter',
    iconClass: codicon('debug-stop'),
};

@injectable()
export class FlutterRunToolbarContribution implements CommandContribution, TabBarToolbarContribution {
    @inject(DartPadBridgeService)
    protected readonly bridgeService!: DartPadBridgeService;

    @inject(OutputChannelManager)
    protected readonly outputChannelManager!: OutputChannelManager;

    @inject(EditorManager)
    protected readonly editorManager!: EditorManager;

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(WorkspaceService)
    protected readonly workspaceService!: WorkspaceService;

    @inject(WidgetManager)
    protected readonly widgetManager!: WidgetManager;

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    private isRunning = false;
    private isBusy = false;
    private sandboxMounted = false;
    private outputChannel: OutputChannel | undefined;

    protected getOutputChannel(): OutputChannel {
        if (!this.outputChannel) {
            this.outputChannel = this.outputChannelManager.getChannel('Flutter');
        }
        return this.outputChannel;
    }

    protected log(message: string, severity: OutputChannelSeverity = OutputChannelSeverity.Info): void {
        this.getOutputChannel().appendLine(message, severity);
    }

    protected async getOrOpenPreview(): Promise<FlutterPreviewWidget> {
        const widget = await this.widgetManager.getOrCreateWidget<FlutterPreviewWidget>(FlutterPreviewWidget.ID);
        if (!widget.isAttached) {
            await this.shell.addWidget(widget, { area: 'right' });
        }
        await this.shell.activateWidget(widget.id);
        return widget;
    }

    protected toRelativePath(rootUri: URI, fileUri: URI): string | undefined {
        const rel = rootUri.relative(fileUri);
        if (!rel) {
            return undefined;
        }
        return rel.toString().replace(/^\/+/, '');
    }

    protected async collectWorkspaceFiles(): Promise<Record<string, string>> {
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
                    const rel = this.toRelativePath(rootUri, child.resource);
                    if (rel) {
                        const content = await this.fileService.read(child.resource);
                        files[rel] = content.value;
                    }
                }
            }
        };

        try {
            await walk(rootUri);
        } catch (err) {
            console.warn('Workspace walk fallback:', err);
        }

        // Overlay unsaved buffers from all open editors
        for (const widget of this.editorManager.all) {
            const uri = widget.editor.uri;
            if (uri.path.ext === '.dart' || uri.path.base === 'pubspec.yaml') {
                const rel = this.toRelativePath(rootUri, uri);
                if (rel) {
                    files[rel] = widget.editor.document.getText();
                }
            }
        }

        if (!files['pubspec.yaml']) {
            files['pubspec.yaml'] = STARTER_PUBSPEC;
        }
        if (!files['lib/main.dart']) {
            const activeCode = this.editorManager.currentEditor?.editor.document.getText();
            if (activeCode !== undefined) {
                files['lib/main.dart'] = activeCode;
            }
        }
        return files;
    }

    protected async executeRun(): Promise<void> {
        if (this.isBusy) {
            return;
        }
        this.isBusy = true;
        const channel = this.getOutputChannel();
        channel.show({ preserveFocus: true });

        const preview = await this.getOrOpenPreview();

        try {
            preview.setStatus('Loading DartPad worker...');
            this.log('Initializing DartPad worker...');
            const bridge = await this.bridgeService.ensureLoaded();
            await bridge.init();

            if (this.isRunning) {
                preview.setStatus('Hot restarting...');
                this.log('Already running — performing hot restart...');
                const files = await this.collectWorkspaceFiles();
                await bridge.hotRestart(files);
                preview.setStatus('Running');
                this.log('Flutter app restarted.');
                return;
            }

            if (!this.sandboxMounted) {
                preview.setStatus('Mounting Flutter sandbox...');
                await bridge.mountSandbox(preview.getSandboxContainer(), (level, msg) => {
                    const sev =
                        level === 'error'
                            ? OutputChannelSeverity.Error
                            : level === 'warning'
                              ? OutputChannelSeverity.Warning
                              : OutputChannelSeverity.Info;
                    this.log(`[${level}] ${msg}`, sev);
                });
                preview.fitMountedIframe();
                this.sandboxMounted = true;
            }

            preview.setStatus('Compiling Flutter Web...');
            this.log('Compiling lib/main.dart...');
            const files = await this.collectWorkspaceFiles();
            await bridge.run(files, 'lib/main.dart');

            this.isRunning = true;
            preview.setStatus('Running');
            this.log('Flutter app running.');
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            preview.setStatus(`Error: ${msg}`, true);
            this.log(`Compile/Run error: ${msg}`, OutputChannelSeverity.Error);
        } finally {
            this.isBusy = false;
        }
    }

    protected async executeHotReload(): Promise<void> {
        if (this.isBusy || !this.isRunning) {
            return;
        }
        this.isBusy = true;
        const preview = await this.getOrOpenPreview();
        try {
            preview.setStatus('Hot reloading...');
            const bridge = await this.bridgeService.ensureLoaded();
            const files = await this.collectWorkspaceFiles();
            await bridge.hotReload(files);
            preview.setStatus('Running (hot reloaded)');
            this.log('Hot reload complete.');
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            preview.setStatus(`Hot reload error: ${msg}`, true);
            this.log(`Hot reload error: ${msg}`, OutputChannelSeverity.Error);
        } finally {
            this.isBusy = false;
        }
    }

    protected async executeHotRestart(): Promise<void> {
        if (this.isBusy || !this.isRunning) {
            return;
        }
        this.isBusy = true;
        const preview = await this.getOrOpenPreview();
        try {
            preview.setStatus('Hot restarting...');
            const bridge = await this.bridgeService.ensureLoaded();
            const files = await this.collectWorkspaceFiles();
            await bridge.hotRestart(files);
            preview.setStatus('Running (hot restarted)');
            this.log('Hot restart complete.');
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            preview.setStatus(`Hot restart error: ${msg}`, true);
            this.log(`Hot restart error: ${msg}`, OutputChannelSeverity.Error);
        } finally {
            this.isBusy = false;
        }
    }

    protected async executeStop(): Promise<void> {
        const widget = await this.widgetManager.getOrCreateWidget<FlutterPreviewWidget>(FlutterPreviewWidget.ID);
        widget.clearPreview();
        this.isRunning = false;
        this.sandboxMounted = false;
        this.log('Stopped Flutter preview.');
    }

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(RUN_FLUTTER_COMMAND, {
            isEnabled: () => !this.isBusy,
            execute: () => this.executeRun(),
        });
        commands.registerCommand(HOT_RELOAD_FLUTTER_COMMAND, {
            isEnabled: () => !this.isBusy && this.isRunning,
            execute: () => this.executeHotReload(),
        });
        commands.registerCommand(HOT_RESTART_FLUTTER_COMMAND, {
            isEnabled: () => !this.isBusy && this.isRunning,
            execute: () => this.executeHotRestart(),
        });
        commands.registerCommand(STOP_FLUTTER_COMMAND, {
            isEnabled: () => this.isRunning || this.sandboxMounted,
            execute: () => this.executeStop(),
        });
    }

    registerToolbarItems(registry: TabBarToolbarRegistry): void {
        const isDartEditor = (widget?: Widget): boolean =>
            widget instanceof EditorWidget && widget.editor.uri.path.ext === '.dart';

        registry.registerItem({
            id: RUN_FLUTTER_COMMAND.id,
            command: RUN_FLUTTER_COMMAND.id,
            tooltip: 'Run Flutter',
            group: NAVIGATION,
            priority: 10,
            isVisible: isDartEditor,
        });
        registry.registerItem({
            id: HOT_RELOAD_FLUTTER_COMMAND.id,
            command: HOT_RELOAD_FLUTTER_COMMAND.id,
            tooltip: 'Hot Reload',
            group: NAVIGATION,
            priority: 11,
            isVisible: isDartEditor,
        });
        registry.registerItem({
            id: HOT_RESTART_FLUTTER_COMMAND.id,
            command: HOT_RESTART_FLUTTER_COMMAND.id,
            tooltip: 'Hot Restart',
            group: NAVIGATION,
            priority: 12,
            isVisible: isDartEditor,
        });
        registry.registerItem({
            id: STOP_FLUTTER_COMMAND.id,
            command: STOP_FLUTTER_COMMAND.id,
            tooltip: 'Stop Flutter',
            group: NAVIGATION,
            priority: 13,
            isVisible: isDartEditor,
        });
    }
}
