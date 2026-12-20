import { ContainerModule } from '@theia/core/shared/inversify';
import { CommandContribution } from '@theia/core/lib/common';
import { FrontendApplicationContribution, WidgetFactory } from '@theia/core/lib/browser';
import { TabBarToolbarContribution } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { OPFSInitialization } from '@theia/filesystem/lib/browser-only/opfs-filesystem-initialization';
import { LanguageGrammarDefinitionContribution } from '@theia/monaco/lib/browser/textmate';
import { DartGrammarContribution } from './dart-grammar-contribution';
import { DartLspContribution } from './dart-lsp-contribution';
import { DartPadBridgeService } from './dartpad-bridge-service';
import { FlutterPreviewWidget } from './flutter-preview-widget';
import { FlutterRunToolbarContribution } from './flutter-run-toolbar-contribution';
import { StarterOPFSInitialization, StarterWorkspaceContribution } from './starter-project-contribution';

export default new ContainerModule((bind, _unbind, isBound, rebind) => {
    bind(DartGrammarContribution).toSelf().inSingletonScope();
    bind(LanguageGrammarDefinitionContribution).toService(DartGrammarContribution);

    bind(StarterOPFSInitialization).toSelf().inSingletonScope();
    if (isBound(OPFSInitialization)) {
        rebind(OPFSInitialization).toService(StarterOPFSInitialization);
    } else {
        bind(OPFSInitialization).toService(StarterOPFSInitialization);
    }

    bind(StarterWorkspaceContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(StarterWorkspaceContribution);

    bind(DartPadBridgeService).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(DartPadBridgeService);

    bind(DartLspContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(DartLspContribution);
    bind(CommandContribution).toService(DartLspContribution);

    bind(FlutterPreviewWidget).toSelf().inSingletonScope();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: FlutterPreviewWidget.ID,
        createWidget: () => ctx.container.get(FlutterPreviewWidget),
    })).inSingletonScope();

    bind(FlutterRunToolbarContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(FlutterRunToolbarContribution);
    bind(TabBarToolbarContribution).toService(FlutterRunToolbarContribution);
});
