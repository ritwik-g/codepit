import { useEffect, useState } from 'react';
import type { FileAttachment } from './types';

/**
 * What you typed into a session's message box and have not sent, kept when you move to another
 * session, the way Slack keeps a draft per channel. The text is kept per device in localStorage,
 * so it survives a reload; attachments are kept in memory only, as their data can be large.
 */

const STORAGE_KEY = 'codepit_drafts';
const CHANGE_EVENT = 'codepit-drafts-change';
/** A draft not touched for this long is dropped, so the store does not grow forever. */
const MAX_AGE_MS = 30 * 24 * 60 * 60_000;

interface StoredDraft {
  text: string;
  at: number;
}

const NO_ATTACHMENTS: FileAttachment[] = [];
const attachmentDrafts = new Map<string, FileAttachment[]>();
let texts: Record<string, StoredDraft> | null = null;

function loadTexts(): Record<string, StoredDraft> {
  if (texts) return texts;
  texts = {};
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    const now = Date.now();
    for (const [id, d] of Object.entries(raw ?? {})) {
      const draft = d as StoredDraft;
      if (typeof draft?.text === 'string' && draft.text && now - (draft.at || 0) < MAX_AGE_MS) texts[id] = draft;
    }
  } catch {
    // Unreadable or blocked storage: start with no drafts
  }
  return texts;
}

function persist(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(loadTexts()));
  } catch {
    // Storage blocked or full: the draft still lasts until reload
  }
}

function announce(sessionId: string): void {
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: sessionId }));
}

export function draftText(sessionId: string): string {
  return loadTexts()[sessionId]?.text ?? '';
}

export function draftAttachments(sessionId: string): FileAttachment[] {
  return attachmentDrafts.get(sessionId) ?? NO_ATTACHMENTS;
}

export function saveDraftText(sessionId: string, text: string): void {
  const all = loadTexts();
  const had = Boolean(all[sessionId]?.text);
  // Only whitespace is nothing to keep
  if (text.trim()) all[sessionId] = { text, at: Date.now() };
  else if (had) delete all[sessionId];
  else return;
  persist();
  announce(sessionId);
}

export function saveDraftAttachments(sessionId: string, attachments: FileAttachment[]): void {
  const had = attachmentDrafts.has(sessionId);
  if (attachments.length > 0) attachmentDrafts.set(sessionId, attachments);
  else if (had) attachmentDrafts.delete(sessionId);
  else return;
  announce(sessionId);
}

/** The session's unsent draft, for showing it elsewhere (the sidebar); updates as it changes. */
export function useDraft(sessionId: string): { text: string; attachments: number } {
  const read = () => ({ text: draftText(sessionId), attachments: draftAttachments(sessionId).length });
  const [draft, setDraft] = useState(read);
  useEffect(() => {
    setDraft(read());
    const onChange = (e: Event) => {
      if ((e as CustomEvent<string>).detail === sessionId) setDraft(read());
    };
    window.addEventListener(CHANGE_EVENT, onChange);
    return () => window.removeEventListener(CHANGE_EVENT, onChange);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);
  return draft;
}
