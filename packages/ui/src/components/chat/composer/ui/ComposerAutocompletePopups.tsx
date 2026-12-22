/**
 * The composer's autocomplete popups.
 *
 * Three pickers, one at a time: the command palette, the snippet picker
 * and the file mention picker. Slash autocomplete opens only for a leading
 * `/`; a `/` anywhere else never opens a picker. Which picker is open is
 * decided by the prompt language, not here.
 *
 * Each anchors itself to the composer's edge, which its own styles handle.
 */

import React from 'react';

import { CommandAutocomplete, type CommandAutocompleteHandle, type CommandComboboxState, type CommandInfo } from '../../CommandAutocomplete';
import { FileMentionAutocomplete, type FileMentionHandle } from '../../FileMentionAutocomplete';
import { SnippetAutocomplete, type SnippetAutocompleteHandle } from '../../SnippetAutocomplete';
import type { AutocompleteKind } from '../language/triggers';

export interface ComposerAutocompletePopupsProps {
    /** Which picker is open, if any. */
    open: AutocompleteKind | null;
    query: string;
    commandRef: React.RefObject<CommandAutocompleteHandle | null>;
    snippetRef: React.RefObject<SnippetAutocompleteHandle | null>;
    mentionRef: React.RefObject<FileMentionHandle | null>;
    onCommandSelect: (command: CommandInfo) => void;
    onSnippetSelect: (snippet: unknown, trigger: string) => void;
    onFileSelect: (file: { name: string; path: string; relativePath?: string }) => void;
    onClose: () => void;
    onCommandComboboxStateChange?: (state: CommandComboboxState) => void;
}

export function ComposerAutocompletePopups(props: ComposerAutocompletePopupsProps) {
    const { open, query, onClose } = props;
    if (!open) return null;

    switch (open) {
        case 'command':
            return (
                <CommandAutocomplete
                    ref={props.commandRef}
                    searchQuery={query}
                    onCommandSelect={props.onCommandSelect}
                    onClose={onClose}
                    onComboboxStateChange={props.onCommandComboboxStateChange}
                />
            );
        case 'snippet':
            return (
                <SnippetAutocomplete
                    ref={props.snippetRef}
                    searchQuery={query}
                    onSnippetSelect={props.onSnippetSelect}
                    onClose={onClose}
                />
            );
        case 'mention':
            return (
                <FileMentionAutocomplete
                    ref={props.mentionRef}
                    searchQuery={query}
                    onFileSelect={props.onFileSelect}
                    onClose={onClose}
                />
            );
    }
}
