import { injectable } from '@theia/core/shared/inversify';
import { LanguageGrammarDefinitionContribution, TextmateRegistry } from '@theia/monaco/lib/browser/textmate';
import * as monaco from '@theia/monaco-editor-core';
import dartGrammar from '../data/dart.json';

@injectable()
export class DartGrammarContribution implements LanguageGrammarDefinitionContribution {
    readonly id = 'dart';
    readonly scopeName = 'source.dart';

    registerTextmateLanguage(registry: TextmateRegistry): void {
        monaco.languages.register({
            id: this.id,
            extensions: ['.dart'],
            aliases: ['Dart', 'dart'],
        });

        monaco.languages.setLanguageConfiguration(this.id, {
            comments: {
                lineComment: '//',
                blockComment: ['/*', '*/'],
            },
            brackets: [
                ['{', '}'],
                ['[', ']'],
                ['(', ')'],
            ],
            autoClosingPairs: [
                { open: '{', close: '}' },
                { open: '[', close: ']' },
                { open: '(', close: ')' },
                { open: "'", close: "'", notIn: ['string', 'comment'] },
                { open: '"', close: '"', notIn: ['string'] },
                { open: '`', close: '`', notIn: ['string', 'comment'] },
            ],
            surroundingPairs: [
                { open: '{', close: '}' },
                { open: '[', close: ']' },
                { open: '(', close: ')' },
                { open: '<', close: '>' },
                { open: "'", close: "'" },
                { open: '"', close: '"' },
                { open: '`', close: '`' },
            ],
        });

        registry.registerTextmateGrammarScope(this.scopeName, {
            async getGrammarDefinition() {
                return {
                    format: 'json',
                    content: dartGrammar as unknown as string,
                };
            },
        });

        registry.mapLanguageIdToTextmateGrammar(this.id, this.scopeName);
    }
}
