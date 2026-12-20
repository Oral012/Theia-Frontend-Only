import { injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';

export interface DartPadBridge {
    isReady(): boolean;
    getWorkspaceFolder(): string;
    init(assetBase?: string): Promise<boolean>;
    writeFiles(files: Record<string, string>): Promise<boolean>;
    pubGet(): Promise<boolean>;
    mountSandbox(
        container: HTMLElement,
        onConsole?: (level: string, message: string) => void
    ): Promise<boolean>;
    run(files: Record<string, string>, entrypoint?: string): Promise<boolean>;
    hotReload(files?: Record<string, string>): Promise<boolean>;
    hotRestart(files?: Record<string, string>): Promise<boolean>;
    startLsp(onMessage: (jsonMessage: string) => void): Promise<string>;
    sendLsp(jsonMessage: string): void;
}

declare global {
    interface Window {
        dartPadBridge?: DartPadBridge;
    }
}

@injectable()
export class DartPadBridgeService implements FrontendApplicationContribution {
    private loadPromise: Promise<DartPadBridge> | undefined;

    onStart(): void {
        // Preload dartpad_bridge.js in the background without blocking shell startup.
        this.ensureLoaded().catch(err => {
            console.error('Failed to preload dartpad_bridge.js:', err);
        });
    }

    ensureLoaded(): Promise<DartPadBridge> {
        if (window.dartPadBridge) {
            return Promise.resolve(window.dartPadBridge);
        }
        if (this.loadPromise) {
            return this.loadPromise;
        }

        this.loadPromise = new Promise<DartPadBridge>((resolve, reject) => {
            const script = document.createElement('script');
            script.src = './dartpad_bridge.js';
            script.async = true;
            script.onload = () => {
                if (window.dartPadBridge) {
                    resolve(window.dartPadBridge);
                } else {
                    this.loadPromise = undefined;
                    reject(new Error('dartpad_bridge.js loaded but window.dartPadBridge is undefined'));
                }
            };
            script.onerror = () => {
                this.loadPromise = undefined;
                reject(new Error('Failed to load ./dartpad_bridge.js'));
            };
            document.head.appendChild(script);
        });

        return this.loadPromise;
    }
}
