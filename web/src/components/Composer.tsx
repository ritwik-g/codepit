import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AcpSession, AgentDescriptor, FileAttachment, SlashCommandItem } from '../types';
import { api } from '../api';
import { useEscapeLayer } from '../hooks';
import { Button, Icon, IconButton, Kbd } from '../ui';
import { VendorIcon } from './VendorLogos';
import { getModelMeta } from './AgentModelPicker';
import { advertisedModelLabel } from '../effort';
import { ApprovalPicker, EffortPicker } from './ComposerPickers';
import { getSlashCommandsForAgent, filterSlashCommands, findSlashToken } from '../slashCommands';
import { SlashMenu, type SlashCategory } from './SlashMenu';
import { ModelSwitcher } from './ModelSwitcher';
import { QueuedPrompts } from './QueuedPrompts';
import { AutoCompactControl, isCompacting } from './CompactionCard';
import { cx, formatBytes } from './sessionMeta';
import { MOD_KEY } from './Sidebar';
import { Menu } from './Menu';
import { useComposerLayout } from '../composerLayout';
import { draftAttachments, saveDraftAttachments } from '../drafts';

// The textarea grows with its content up to this share of the viewport.
const MAX_GROW = 0.4;

export const Composer: React.FC<{
  session: AcpSession;
  agents: AgentDescriptor[];
  promptText: string;
  setPromptText: (text: string) => void;
  inputRef: React.RefObject<HTMLTextAreaElement>;
  showModelPicker: boolean;
  setShowModelPicker: (open: boolean | ((prev: boolean) => boolean)) => void;
  /** Runs a command the terminal handles itself (/compact, /undo…). Resolves true if it did. */
  runLocalCommand: (command: string) => Promise<boolean>;
  onCancelPrompt: () => void;
  onRefresh: () => void;
  onOpenSwitchModal: () => void;
  /** Rendered above the composer card, inside the same column (e.g. the approval banner). */
  above?: React.ReactNode;
}> = ({
  session,
  agents,
  promptText,
  setPromptText,
  inputRef,
  showModelPicker,
  setShowModelPicker,
  runLocalCommand,
  onCancelPrompt,
  onRefresh,
  onOpenSwitchModal,
  above,
}) => {
  const [layout, setLayout] = useComposerLayout();
  const [sending, setSending] = useState(false);
  const [focused, setFocused] = useState(false);
  const [attachments, setAttachments] = useState<FileAttachment[]>(() => draftAttachments(session.id));
  // The session the attachments above belong to: on a switch they are the old session's until replaced
  const attachmentsOf = useRef(session.id);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  // Where the caret is, so the menu follows the word being typed rather than the start of the message
  const [caret, setCaret] = useState(0);
  // The start of a /word the menu was closed on (Esc, a click away); it stays closed for that word
  const [dismissedSlashAt, setDismissedSlashAt] = useState<number | null>(null);
  const [slashFilterCategory, setSlashFilterCategory] = useState<SlashCategory>('all');
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Where to put the caret once a text change made here has rendered
  const pendingCaretRef = useRef<number | null>(null);
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);

  useEscapeLayer(showModelPicker, () => setShowModelPicker(false));
  // ----------------------------------------------------------- Slash menu
  const slashToken = useMemo(() => findSlashToken(promptText, caret), [promptText, caret]);
  const showSlashMenu = slashToken !== null && slashToken.start !== dismissedSlashAt;
  const closeSlashMenu = () => {
    if (slashToken) setDismissedSlashAt(slashToken.start);
  };

  useEscapeLayer(showSlashMenu, closeSlashMenu);

  // A new /word (or none) forgets the dismissal
  useEffect(() => {
    if (slashToken?.start !== dismissedSlashAt) setDismissedSlashAt(null);
  }, [slashToken?.start]);

  // Unsent attachments stay with the session's draft, like its text
  useEffect(() => {
    if (attachmentsOf.current === session.id) saveDraftAttachments(session.id, attachments);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attachments]);

  useEffect(() => {
    attachmentsOf.current = session.id;
    setAttachments(draftAttachments(session.id));
    setDismissedSlashAt(null);
    setSelectedSlashIndex(0);
  }, [session.id]);

  // ---------------------------------------------------------------- Autogrow
  useLayoutEffect(() => {
    const ta = inputRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, Math.round(window.innerHeight * MAX_GROW))}px`;
  }, [promptText, inputRef]);

  useLayoutEffect(() => {
    const selection = pendingSelectionRef.current;
    if (selection) {
      pendingSelectionRef.current = null;
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(selection.start, selection.end);
      return;
    }
    const pos = pendingCaretRef.current;
    if (pos === null) return;
    pendingCaretRef.current = null;
    inputRef.current?.focus();
    inputRef.current?.setSelectionRange(pos, pos);
  }, [promptText, inputRef]);

  /** Replace the message and put the caret at `pos`, before any further typing lands. */
  const setPromptAndCaret = (next: string, pos: number) => {
    pendingCaretRef.current = pos;
    setPromptText(next);
    setCaret(pos);
  };

  /** Add Markdown around the current selection, or select a useful placeholder. */
  const formatSelection = (before: string, after: string, placeholder: string) => {
    const ta = inputRef.current;
    const start = ta?.selectionStart ?? caret;
    const end = ta?.selectionEnd ?? caret;
    const selected = promptText.slice(start, end) || placeholder;
    const next = promptText.slice(0, start) + before + selected + after + promptText.slice(end);
    const selection = { start: start + before.length, end: start + before.length + selected.length };
    pendingSelectionRef.current = selection;
    setPromptText(next);
    setCaret(selection.end);
  };

  const availableSlashCommands = useMemo(
    () => getSlashCommandsForAgent(session.agentId, session.agentCommands),
    [session.agentId, session.agentCommands]
  );
  const slashQuery = slashToken?.query ?? '';
  const filteredSlashCommands = useMemo(() => {
    let list = filterSlashCommands(availableSlashCommands, slashQuery);
    // Mid-message a "/" is as likely a path as a command, so only names that start with what was typed
    if (slashToken && slashToken.start > 0) {
      const q = slashQuery.toLowerCase();
      list = list.filter((c) => c.command.toLowerCase().startsWith(`/${q}`));
    }
    if (slashFilterCategory !== 'all') list = list.filter((c) => c.category === slashFilterCategory);
    return list;
  }, [availableSlashCommands, slashQuery, slashFilterCategory, slashToken?.start]);

  useEffect(() => {
    if (selectedSlashIndex >= filteredSlashCommands.length) {
      setSelectedSlashIndex(Math.max(0, filteredSlashCommands.length - 1));
    }
  }, [filteredSlashCommands.length, selectedSlashIndex]);

  useEffect(() => {
    if (!showSlashMenu) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (slashMenuRef.current && !slashMenuRef.current.contains(t) && inputRef.current && !inputRef.current.contains(t)) {
        closeSlashMenu();
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [showSlashMenu, slashToken?.start, inputRef]);

  useEffect(() => {
    if (!showModelPicker) return;
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) setShowModelPicker(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
    };
  }, [showModelPicker, setShowModelPicker]);

  /** Put the command in place of the /word being typed, keeping the rest of the message. */
  const handleSelectSlashCommand = async (cmd: SlashCommandItem) => {
    const token = slashToken ?? { start: caret, end: caret };
    const before = promptText.slice(0, token.start);
    const after = promptText.slice(token.end);
    // Commands CodePit runs itself (/compact, /model…) replace the message, so only when it holds nothing else
    if (!before.trim() && !after.trim() && (await runLocalCommand(cmd.command))) return;
    const inserted = /^\s/.test(after) ? cmd.command : cmd.command + ' ';
    const next = before + inserted + after;
    const pos = before.length + inserted.length + (inserted === cmd.command ? 1 : 0);
    setPromptAndCaret(next, pos);
  };

  // ---------------------------------------------------------- Attachments
  const processFiles = (files: File[]) => {
    if (!files || files.length === 0) return;
    for (const file of files) {
      const isImg = file.type.startsWith('image/');
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = reader.result as string;
        setAttachments((prev) => [
          ...prev,
          {
            id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            name: file.name || (isImg ? `screenshot-${Date.now()}.png` : `file-${Date.now()}`),
            size: file.size,
            mimeType: file.type || (isImg ? 'image/png' : 'application/octet-stream'),
            data: dataUrl,
            isImage: isImg,
          },
        ]);
      };
      reader.readAsDataURL(file);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === 'file') {
        const file = items[i].getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) processFiles(files);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(true);
  };
  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Moving over a child fires dragleave on the parent; only clear when leaving the card.
    if (e.currentTarget.contains(e.relatedTarget as Node)) return;
    setIsDraggingOver(false);
  };
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);
    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) processFiles(Array.from(e.dataTransfer.files));
  };

  // ----------------------------------------------------------------- Send
  const handleSendPrompt = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const text = promptText.trim();
    if ((!text && attachments.length === 0) || sending) return;

    if (text.startsWith('/') && !text.includes(' ') && (await runLocalCommand(text))) return;

    // While a turn runs this queues behind it; each queued message can still be sent now from the list
    const outgoing = [...attachments];
    setPromptText('');
    setAttachments([]);
    setSending(true);
    try {
      await api.queuePrompt(session.id, text, outgoing.length > 0 ? outgoing : undefined);
    } catch (err: any) {
      alert(`Error sending prompt: ${err.message}`);
      setPromptText(text);
      setAttachments(outgoing);
    } finally {
      setSending(false);
      onRefresh();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Cmd/Ctrl+Enter always sends what is typed, menu or not
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSendPrompt();
      return;
    }
    // Cmd/Ctrl+B and Cmd/Ctrl+I wrap the selection in Markdown bold or italic
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && ['b', 'i'].includes(e.key.toLowerCase())) {
      e.preventDefault();
      if (e.key.toLowerCase() === 'b') formatSelection('**', '**', 'bold text');
      else formatSelection('*', '*', 'italic text');
      return;
    }
    if (showSlashMenu && filteredSlashCommands.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedSlashIndex((prev) => (prev + 1) % filteredSlashCommands.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedSlashIndex((prev) => (prev - 1 + filteredSlashCommands.length) % filteredSlashCommands.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const selected = filteredSlashCommands[selectedSlashIndex];
        if (selected) {
          handleSelectSlashCommand(selected);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeSlashMenu();
        return;
      }
    }
    if (e.key === 'Tab' && !promptText && session.promptSuggestion) {
      e.preventDefault();
      setPromptText(session.promptSuggestion);
      return;
    }
    // Plain and Shift+Enter fall through to the textarea as a new line; only Cmd/Ctrl+Enter sends
  };

  const currentModelMeta = getModelMeta(session.model || 'sonnet');
  const modelName = advertisedModelLabel(session) || currentModelMeta.label || session.model || session.agentName;
  const compacting = isCompacting(session);
  // A compaction holds the session like a turn: messages queue behind it and Stop ends it
  const working = session.state === 'working' || compacting;
  const agentShort = session.agentName.replace(/ \(ACP\)$/, '');
  // Phones get a shorter placeholder so it fits on one line.
  const narrow = typeof window !== 'undefined' && window.matchMedia?.('(max-width: 768px)').matches;
  const canSend = (promptText.trim().length > 0 || attachments.length > 0) && !sending;
  const compact =
    layout.compactWhenIdle && !focused && !promptText && attachments.length === 0 && !showSlashMenu && !showModelPicker && !isDraggingOver;

  return (
    // noValidate: the question card above checks its own fields, and a bad answer there must not block Send
    <form
      className={cx('ws-composer-dock', compact && 'is-compact')}
      onSubmit={handleSendPrompt}
      noValidate
      // Only the message box opens it: a click on a queued message's button must not reflow
      // the dock under the pointer, which would lose the click
      onFocus={(e) => {
        if ((e.target as Element).closest('.ws-composer')) setFocused(true);
      }}
      onBlur={(e) => {
        // Moving between the textarea and the toolbar keeps it open
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      <div className="ws-composer-column">
        {above}
        {session.queuedPrompts && session.queuedPrompts.length > 0 && (
          <QueuedPrompts session={session} onRefresh={onRefresh} />
        )}
        {showSlashMenu && (
          <SlashMenu
            ref={slashMenuRef}
            agentId={session.agentId}
            agentName={session.agentName}
            query={slashQuery}
            commands={filteredSlashCommands}
            totalCount={availableSlashCommands.length}
            category={slashFilterCategory}
            onCategoryChange={(c) => {
              setSlashFilterCategory(c);
              setSelectedSlashIndex(0);
              inputRef.current?.focus();
            }}
            selectedIndex={selectedSlashIndex}
            onHover={setSelectedSlashIndex}
            onSelect={handleSelectSlashCommand}
            onClose={() => {
              closeSlashMenu();
              inputRef.current?.focus();
            }}
          />
        )}

        <div
          className={cx('ws-composer', isDraggingOver && 'is-dragging')}
          // A compact box opens on a click anywhere on it, not only on the one line of text
          onClick={compact ? () => inputRef.current?.focus() : undefined}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {isDraggingOver && (
            <div className="ws-drop-overlay" aria-hidden>
              <Icon name="paperclip" size={18} />
              Drop images or files to attach
            </div>
          )}

          {attachments.length > 0 && (
            <div className="ws-attachments">
              {attachments.map((att) => (
                <div key={att.id} className="ws-attachment">
                  {att.isImage ? (
                    <img src={att.data} alt="" className="ws-attachment-thumb" />
                  ) : (
                    <span className="ws-attachment-thumb is-file">
                      <Icon name="file" size={15} />
                    </span>
                  )}
                  <span className="ws-attachment-text">
                    <span className="ws-attachment-name" title={att.name}>
                      {att.name}
                    </span>
                    <span className="ws-attachment-size">{formatBytes(att.size)}</span>
                  </span>
                  <IconButton
                    icon="x"
                    size="sm"
                    label={`Remove ${att.name}`}
                    className="ws-attachment-remove"
                    onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                  />
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={inputRef}
            className="ws-textarea"
            rows={1}
            placeholder={
              session.promptSuggestion
                ? `${session.promptSuggestion}  (Tab to use it)`
                : attachments.length > 0
                ? `Add a message, or press ${MOD_KEY} Enter to send the attachments`
                : compacting
                ? 'Queue a message for when compaction finishes'
                : working
                ? 'Queue a message for when the agent finishes'
                : narrow
                ? `Message ${agentShort}`
                : `Message ${agentShort}, or type / for commands`
            }
            value={promptText}
            onChange={(e) => {
              setPromptText(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            disabled={sending}
            aria-label="Message"
          />

          <div className="ws-composer-toolbar">
            <div className="ws-composer-tools">
              <div className="ws-model-anchor" ref={pickerRef}>
                <button
                  type="button"
                  className={cx('ws-model-pill', showModelPicker && 'is-open')}
                  onClick={() => setShowModelPicker((prev) => !prev)}
                  aria-haspopup="dialog"
                  aria-expanded={showModelPicker}
                  title="Switch model for your next messages"
                >
                  <VendorIcon agentId={session.agentId} size={14} />
                  <span className="ws-model-pill-name">{modelName}</span>
                  <Icon name="chevronDown" size={12} className="ws-model-pill-chevron" />
                </button>
                {showModelPicker && (
                  <>
                    <div className="ws-sheet-backdrop" onClick={() => setShowModelPicker(false)} aria-hidden />
                    <ModelSwitcher
                      session={session}
                      agents={agents}
                      onClose={() => setShowModelPicker(false)}
                      onRefresh={onRefresh}
                      onOpenSwitchModal={onOpenSwitchModal}
                    />
                  </>
                )}
              </div>
              <EffortPicker session={session} agents={agents} onChanged={onRefresh} />
              <ApprovalPicker session={session} agents={agents} onChanged={onRefresh} />
              <IconButton
                icon="paperclip"
                label="Attach files"
                title="Attach pictures or files (or paste or drop them here)"
                onClick={() => fileInputRef.current?.click()}
              />
              <button
                type="button"
                className={cx('ui-iconbtn ui-iconbtn-ghost ui-iconbtn-md ws-slash-btn', showSlashMenu && 'is-active')}
                aria-label="Commands"
                aria-expanded={showSlashMenu}
                title={`Browse slash commands for ${agentShort} (or type /)`}
                onClick={() => {
                  if (showSlashMenu) {
                    closeSlashMenu();
                    inputRef.current?.focus();
                    return;
                  }
                  // Start a /word at the caret, after a space if it would otherwise join the word before it
                  const before = promptText.slice(0, caret);
                  const slash = before && !/\s$/.test(before) ? ' /' : '/';
                  const next = before + slash + promptText.slice(caret);
                  const pos = before.length + slash.length;
                  setPromptAndCaret(next, pos);
                }}
              >
                /
              </button>
              <AutoCompactControl session={session} onChanged={onRefresh} />
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="ws-hidden"
                tabIndex={-1}
                aria-hidden
                onChange={(e) => {
                  if (e.target.files) {
                    processFiles(Array.from(e.target.files));
                    e.target.value = '';
                  }
                }}
              />
            </div>
            <div className="ws-composer-send">
              <span className="ws-composer-hint">
                <Kbd>{MOD_KEY} Enter</Kbd> send <Kbd>Enter</Kbd> new line
              </span>
              <Menu
                label="Message box layout"
                triggerIcon="settings"
                size="sm"
                triggerClassName="ws-layout-btn"
                items={[
                  // Phones always keep the box at the bottom, so only desktop offers the position
                  ...(narrow
                    ? []
                    : [
                        { label: 'Box at the top', icon: layout.position === 'top' ? ('check' as const) : undefined, onSelect: () => setLayout({ position: 'top' }) },
                        { label: 'Box at the bottom', icon: layout.position === 'bottom' ? ('check' as const) : undefined, onSelect: () => setLayout({ position: 'bottom' }) },
                        'divider' as const,
                      ]),
                  {
                    label: 'Shrink when not typing',
                    icon: layout.compactWhenIdle ? 'check' : undefined,
                    onSelect: () => setLayout({ compactWhenIdle: !layout.compactWhenIdle }),
                  },
                ]}
              />
              {working && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon="stop"
                  onClick={onCancelPrompt}
                  title={compacting ? 'Stop compacting; the context stays as it was' : 'Stop the current turn'}
                >
                  Stop
                </Button>
              )}
              <IconButton
                type="submit"
                icon="arrowUp"
                label={working ? `Queue for after this turn (${MOD_KEY} Enter)` : `Send (${MOD_KEY} Enter)`}
                className={cx('ws-send', sending && 'is-sending')}
                disabled={!canSend}
                aria-busy={sending || undefined}
              />
            </div>
          </div>
        </div>
      </div>
    </form>
  );
};
