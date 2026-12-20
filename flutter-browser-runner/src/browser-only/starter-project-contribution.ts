import { inject, injectable } from '@theia/core/shared/inversify';
import { URI } from '@theia/core';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { EditorManager } from '@theia/editor/lib/browser';
import { DefaultOPFSInitialization } from '@theia/filesystem/lib/browser-only/opfs-filesystem-initialization';
import { OPFSFileSystemProvider } from '@theia/filesystem/lib/browser-only/opfs-filesystem-provider';
import { WorkspaceService } from '@theia/workspace/lib/browser';

export const STARTER_PUBSPEC = `name: flutter_exam_app
environment:
  sdk: ^3.13.0
dependencies:
  flutter:
    sdk: flutter
`;

export const STARTER_MAIN_DART = `import 'package:flutter/material.dart';

void main() => runApp(const MyApp());

class MyApp extends StatelessWidget {
  const MyApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      home: Scaffold(
        appBar: AppBar(title: const Text('Flutter Exam IDE')),
        body: const Center(
          child: Text('Hello from Theia Browser-Only!'),
        ),
      ),
    );
  }
}
`;

@injectable()
export class StarterOPFSInitialization extends DefaultOPFSInitialization {
    override async initializeFS(provider: OPFSFileSystemProvider): Promise<void> {
        const encoder = new TextEncoder();

        const pubspecUri = new URI('file:///pubspec.yaml');
        if (!(await provider.exists(pubspecUri))) {
            await provider.writeFile(pubspecUri, encoder.encode(STARTER_PUBSPEC), {
                create: true,
                overwrite: false,
            });
        }

        const libUri = new URI('file:///lib');
        if (!(await provider.exists(libUri))) {
            await provider.mkdir(libUri);
        }

        const mainUri = new URI('file:///lib/main.dart');
        if (!(await provider.exists(mainUri))) {
            await provider.writeFile(mainUri, encoder.encode(STARTER_MAIN_DART), {
                create: true,
                overwrite: false,
            });
        }
    }
}

@injectable()
export class StarterWorkspaceContribution implements FrontendApplicationContribution {
    @inject(WorkspaceService)
    protected readonly workspaceService!: WorkspaceService;

    @inject(EditorManager)
    protected readonly editorManager!: EditorManager;

    async onDidInitializeLayout(): Promise<void> {
        if (!this.workspaceService.opened) {
            await this.workspaceService.open(new URI('file:///'), { preserveWindow: true });
        }

        const mainUri = new URI('file:///lib/main.dart');
        const hasOpenDart = this.editorManager.all.some(w => w.editor.uri.path.ext === '.dart');
        if (!hasOpenDart) {
            try {
                await this.editorManager.open(mainUri);
            } catch (err) {
                console.warn('Could not auto-open lib/main.dart:', err);
            }
        }
    }
}
