import { injectable } from '@theia/core/shared/inversify';
import { BaseWidget, codicon } from '@theia/core/lib/browser/widgets/widget';

@injectable()
export class FlutterPreviewWidget extends BaseWidget {
    static readonly ID = 'flutter-preview-widget';
    static readonly LABEL = 'Flutter Preview';
    private static readonly HOST_ID = 'flutter-preview-sandbox-host';

    private readonly statusBar: HTMLDivElement;
    private readonly sandboxHost: HTMLDivElement;

    constructor() {
        super();
        this.id = FlutterPreviewWidget.ID;
        this.title.label = FlutterPreviewWidget.LABEL;
        this.title.caption = FlutterPreviewWidget.LABEL;
        this.title.iconClass = codicon('device-mobile');
        this.title.closable = true;

        this.node.style.display = 'flex';
        this.node.style.flexDirection = 'column';
        this.node.style.height = '100%';
        this.node.style.width = '100%';
        this.node.style.minWidth = '0';
        this.node.style.minHeight = '0';
        this.node.style.overflow = 'hidden';

        const styleEl = document.createElement('style');
        styleEl.textContent = `
            #${FlutterPreviewWidget.HOST_ID} > iframe {
                width: 100% !important;
                height: 100% !important;
                border: 0 !important;
                display: block !important;
            }
        `;

        this.statusBar = document.createElement('div');
        this.statusBar.style.padding = '6px 10px';
        this.statusBar.style.fontSize = '12px';
        this.statusBar.style.flexShrink = '0';
        this.statusBar.style.borderBottom = '1px solid var(--theia-panel-border)';
        this.statusBar.style.background = 'var(--theia-editorWidget-background)';
        this.statusBar.style.color = 'var(--theia-foreground)';
        this.statusBar.textContent = 'Ready — click Run to compile Flutter Web.';

        this.sandboxHost = document.createElement('div');
        this.sandboxHost.id = FlutterPreviewWidget.HOST_ID;
        this.sandboxHost.style.flex = '1';
        this.sandboxHost.style.width = '100%';
        this.sandboxHost.style.minWidth = '0';
        this.sandboxHost.style.minHeight = '0';
        this.sandboxHost.style.overflow = 'hidden';
        this.sandboxHost.style.background = '#ffffff';
        this.sandboxHost.style.position = 'relative';

        this.node.appendChild(styleEl);
        this.node.appendChild(this.statusBar);
        this.node.appendChild(this.sandboxHost);
    }

    getSandboxContainer(): HTMLElement {
        return this.sandboxHost;
    }

    fitMountedIframe(): void {
        const iframe = this.sandboxHost.querySelector('iframe');
        if (iframe) {
            iframe.style.width = '100%';
            iframe.style.height = '100%';
            iframe.style.border = '0';
            iframe.style.display = 'block';
        }
    }

    setStatus(text: string, isError = false): void {
        this.statusBar.textContent = text;
        this.statusBar.style.color = isError
            ? 'var(--theia-errorForeground, #f48771)'
            : 'var(--theia-foreground)';
    }

    clearPreview(): void {
        this.sandboxHost.textContent = '';
        this.setStatus('Stopped.');
    }
}
