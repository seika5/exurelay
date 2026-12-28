"use client";

import { flushSync } from "react-dom";
import { useState, useMemo, useEffect, useLayoutEffect, useRef, useCallback } from "react";
import { useIdentity } from "@/context/IdentityContext";
import { useCall } from "@/context/CallContext";
import { CompactCallTile } from "@/components/CallTile";
import { InlineCallView } from "@/components/InlineCallView";
import { RemoteCallAudio } from "@/components/RemoteCallAudio";
import { CreateIdentity, JoinServer, NotEnrolled, UnlockIdentity } from "@/components/Onboarding";
import { TokenWarning } from "@/components/TokenWarning";
import { SettingsModal } from "@/components/SettingsModal";
import { InstallFirst, useInstallFirst } from "@/components/AppShell";
import { ServerSwitcher } from "@/components/ServerSwitcher";
import {
  useMessages,
  type Conversation,
  conversationId,
  messageBelongsToConversation,
} from "@/lib/useMessages";
import { activeCall, newRoomId } from "@/lib/callRoom";
import { newRoomKey } from "@/lib/callIntro";
import type { DecryptedMessage } from "@/lib/blobPayload";
import { blobSettings, notifyAllAllowed } from "@/lib/signed";
import { activeMentionQuery, encodeDraft, mentionsMe, splitMentions, EVERYONE, type PickedMention } from "@/lib/mentions";
import { sendPushes, syncPush } from "@/lib/push";
import { usePlugins } from "@/context/PluginContext";
import { PluginMessage } from "@/components/PluginMessage";
import { MentionPicker, MessageText, type MentionCandidate } from "@/components/Mentions";
import { CallControls } from "@/components/CallControls";
import { Icon, IconButton } from "@/components/icons";
import { Modal, confirmDialog } from "@/components/Modal";
import { btn, btnPrimary, field } from "@/components/ui";
import { PageLock, useVisibleViewport } from "@/lib/useVisibleViewport";
import { ChatFile } from "@/components/ChatFile";
import { AttachButton, DropOverlay, prepareFiles, useFileDrop } from "@/components/AttachMenu";
import { MicButton, RecordingBar, useVoiceRecorder } from "@/components/VoiceRecorder";
import { MessageSheet, ReactionChips, ReactionPopover, type SheetAction } from "@/components/Reactions";
import { draftFromBody, replyTarget } from "@/lib/messageActions";
import { getQuickEmoji } from "@/lib/emoji";
import { ScrollList } from "@/components/ScrollList";
import { ChatSearch } from "@/components/ChatSearch";
import { firstUnreadIndex } from "@/lib/chatView";
import { keyNoticeId, keyNoticeSeen, markKeyNoticeSeen } from "@/lib/keyNotices";
import { GroupMembers } from "@/components/GroupMembers";
import { groupFields, membershipChange, newGroupId } from "@/lib/groups";
import { Avatar, GroupIcon } from "@/components/Avatar";
import { encodeAvatar, isAvatarData } from "@/lib/avatar";
import { loadGroupInfo, nextGroupInfo, saveGroupInfo, type GroupInfo } from "@/lib/messageCache";

const GROUP_BREAK_MS = 10 * 60 * 1000;

/**
 * Messages from the same sender with < 10 min gap from the previous message
 * are visually grouped (no header repeated).
 */
function isGroupedWithPrev(
  msg: DecryptedMessage,
  prev: DecryptedMessage | undefined
): boolean {
  if (!prev) return false;
  if (msg.type === "call_event" || msg.type === "group_rename" || msg.type === "group_members") return false;
  if (prev.type === "call_event" || prev.type === "group_rename" || prev.type === "group_members") return false;
  if (msg.senderKeyHash !== prev.senderKeyHash) return false;
  return msg.sentAt - prev.sentAt < GROUP_BREAK_MS;
}

function formatMsgTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const isToday = d.toDateString() === now.toDateString();
  if (isToday) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return (
    d.toLocaleDateString([], { month: "short", day: "numeric" }) +
    " " +
    d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function conversationLabel(
  conv: Conversation,
  myKeyHash: string,
  getDisplayName: (k: string) => string | undefined,
  groupNames: Map<string, string>,
  /** Members still on the member list: removed ones aren't counted. */
  stillHere: (k: string) => boolean = () => true
): string {
  if (conv.type === "dm") {
    return getDisplayName(conv.otherKeyHash) || conv.otherKeyHash.slice(0, 8);
  }
  const n = conv.memberKeyHashes.filter(stillHere).length;
  const name = groupNames.get(conversationId(conv, myKeyHash)) || "Group Chat";
  return `${name} (${n})`;
}

// Inline styles for iOS safe area insets — keeps Tailwind classes static for JIT.
const safeTop: React.CSSProperties = {
  paddingTop: "calc(env(safe-area-inset-top, 0px) + 0.75rem)",
};
const safeBottom: React.CSSProperties = {
  paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 0.5rem)",
};

function getMimeType(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
    gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
    pdf: "application/pdf", txt: "text/plain",
    mp4: "video/mp4", mov: "video/quicktime",
    mp3: "audio/mpeg", wav: "audio/wav",
    zip: "application/zip", json: "application/json",
  };
  return map[ext] ?? "application/octet-stream";
}

/** Drop directory parts and leading dots: the filename comes from the sender and could be "../identity.bin". */
function safeFilename(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? "").replace(/^\.+/, "").trim();
  return base || "download";
}

/**
 * Save a file received as a base64 blob: an object URL clicked as a download (on iOS this opens the preview, where
 * Share saves it).
 */
async function downloadFile(base64Body: string, rawFilename: string): Promise<void> {
  const filename = safeFilename(rawFilename);
  const bin = Uint8Array.from(atob(base64Body), (c) => c.charCodeAt(0));
  const blob = new Blob([bin], { type: getMimeType(filename) });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename || "download";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Remounts the chat for each server, so no conversation or call state carries over when switching. */
export default function Home() {
  const { server } = useIdentity();
  return <Chat key={server?.url ?? ""} />;
}

function Chat() {
  const {
    identity, loading, needsSetup, lockedFile, enrolled, directory, directoryLoaded, error: identityError, server, cacheKey,
    applyDeviceSync, settingsChangedAt, justLinked, clearJustLinked,
    getDisplayName, getMyDisplayName, setDisplayName, getMember, isRemoved, isAdmin,
  } = useIdentity();
  const {
    inCall, callExpanded,
    currentCallConversation, hangUp, setCurrentCallConversation, setCallExpanded,
    startOrJoinCall, roomJoinError, dismissRoomJoinError, roomId: currentRoomId, setNotifyMember,
  } = useCall();
  // Messages need a login, which needs membership: nothing is fetched until we're enrolled on a server.
  // Wait for the cache key too, so the first sync resumes from the cached cursor instead of starting over.
  const { messages, reactions, actions, conversations, sendMessage, sendHistory, retrySend, cancelSend, storage, readMarks, markRead, cacheReady, loading: messagesLoading, error } = useMessages(
    enrolled && server && cacheKey !== undefined ? identity : null,
    useMemo(() => blobSettings(directory), [directory]),
    cacheKey ?? null,
    applyDeviceSync
  );

  // A device I just linked: once it's in my device list (so messages are sealed to it too), send it my history.
  useEffect(() => {
    if (!justLinked || !identity?.myDevices.some((d) => d.keyHash === justLinked)) return;
    clearJustLinked();
    sendHistory().catch(() => {});
  }, [justLinked, identity?.myDevices, clearJustLinked, sendHistory]);

  // My name or contact settings changed here (or a device was just linked): send them to my other devices.
  useEffect(() => {
    if (!settingsChangedAt || !identity || identity.myDevices.length < 2) return;
    sendMessage(
      {
        type: "device_sync",
        myName: identity.myName,
        contactSettings: identity.contactSettings,
        settingsAt: identity.settingsAt ?? settingsChangedAt,
      } as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">,
      []
    );
    // Only on a change here, not whenever the identity object changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsChangedAt, identity?.myDevices.length]);

  const installFirst = useInstallFirst();
  const { runtime: plugins, setSendHandler } = usePlugins();
  const [selected, setSelected] = useState<Conversation | null>(null);
  // On mobile: controls whether the sidebar or the chat panel is visible.
  // On desktop (md+) both are always visible, so this is ignored.
  const [sidebarVisible, setSidebarVisible] = useState(true);
  const [input, setInput] = useState("");
  // Mentions picked in this draft (shown as "@name", sent as tokens), and the "@…" being typed, if any.
  const [picked, setPicked] = useState<PickedMention[]>([]);
  const [mentionQuery, setMentionQuery] = useState<{ start: number; query: string } | null>(null);
  const [mentionActive, setMentionActive] = useState(0);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  // With notifications on, tell the server again which subscription is this device's (push.ts syncPush).
  useEffect(() => {
    if (identity?.deviceKeyHash) syncPush().catch(() => {});
  }, [identity?.deviceKeyHash]);
  // On a touch screen Return adds a line (send with the button); with a keyboard Enter sends and Shift+Enter adds one.
  const [touchKeyboard, setTouchKeyboard] = useState(false);
  useEffect(() => setTouchKeyboard(window.matchMedia("(pointer: coarse)").matches), []);
  // The message box grows with its text, up to about six lines, then scrolls.
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight + 2, 160)}px`;
  }, [input]);
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const [newGroupSelected, setNewGroupSelected] = useState<Set<string>>(new Set());
  const [newGroupName, setNewGroupName] = useState("");
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [displayNameModal, setDisplayNameModal] = useState<{ keyHash: string } | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const closeMembers = useCallback(() => setMembersOpen(false), []);
  const [displayNameValue, setDisplayNameValue] = useState("");
  const [displayNameSaveError, setDisplayNameSaveError] = useState<string | null>(null);
  const [displayNameSaving, setDisplayNameSaving] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [addingServer, setAddingServer] = useState(false);
  const [groupRenameModal, setGroupRenameModal] = useState<Conversation | null>(null);
  const [groupRenameValue, setGroupRenameValue] = useState("");
  // The picture in the Edit group popup: undefined unchanged, "" removed, or a new one.
  const [groupIconValue, setGroupIconValue] = useState<string | undefined>(undefined);
  const [groupIconError, setGroupIconError] = useState<string | null>(null);
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  // The chat screen is pinned to the area above the keyboard (useVisibleViewport.ts).
  const visible = useVisibleViewport();
  /**
   * Still on the member list (you always are). Removed members drop out of chats: a DM with one isn't listed, and
   * a group lists, counts and sends to the rest only (it keeps its identity, so its history stays with it).
   */
  const stillHere = useCallback(
    (k: string) => !directoryLoaded || k === identity?.keyHash || !!getMember(k),
    [directoryLoaded, identity?.keyHash, getMember]
  );
  // Reactions: the desktop picker (which message, where its button is) and the phone's press-and-hold sheet.
  // Message times say "today" by leaving the date off: redraw at midnight (and on coming back to the app), so
  // yesterday's messages get their date even if the chat stays open across it.
  const [, setDay] = useState(() => new Date().toDateString());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const check = () => setDay(new Date().toDateString());
    const schedule = () => {
      const next = new Date();
      next.setHours(24, 0, 1, 0);
      timer = setTimeout(() => {
        check();
        schedule();
      }, next.getTime() - Date.now());
    };
    schedule();
    document.addEventListener("visibilitychange", check);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, []);

  const [reactPicker, setReactPicker] = useState<{ id: string; anchor: DOMRect } | null>(null);
  const [sheetFor, setSheetFor] = useState<string | null>(null);
  // The message a finger is on (shaded, like a pressed chat in the list), until it lifts or the menu closes.
  const [pressing, setPressing] = useState<string | null>(null);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdStart = useRef({ x: 0, y: 0 });
  // Phones: a double tap reacts with your first quick reaction.
  const lastTap = useRef<{ id: string; at: number } | null>(null);
  const closePicker = useCallback(() => setReactPicker(null), []);
  const closeSheet = useCallback(() => setSheetFor(null), []);
  // The composer's reply or edit (a messageId; one at a time), and the message a quote just jumped to.
  const [replyingTo, setReplyingTo] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  // The chats the list shows: not a DM with a removed member, nor a group you're not in or that's down to just you.
  const listed = useMemo(
    () =>
      conversations.filter((c) =>
        c.type === "dm" ? stillHere(c.otherKeyHash) : c.memberKeyHashes.includes(identity?.keyHash ?? "") && c.memberKeyHashes.filter(stillHere).length >= 2
      ),
    [conversations, stillHere, identity?.keyHash]
  );

  // The open group's members change as people are added or leave: keep it current, so sends and calls go to them.
  useEffect(() => {
    if (selected?.type !== "group" || !identity) return;
    const id = conversationId(selected, identity.keyHash);
    const fresh = conversations.find((c) => c.type === "group" && conversationId(c, identity.keyHash) === id);
    if (fresh?.type === "group" && (fresh.groupId !== selected.groupId || fresh.memberKeyHashes.join() !== selected.memberKeyHashes.join())) setSelected(fresh);
  }, [conversations, selected, identity]);
  const keyboardVisible = visible.keyboard;
  const messagesListRef = useRef<HTMLUListElement>(null);
  const wasAtBottomRef = useRef(true);
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressActivated = useRef(false);

  const endLongPress = useCallback(() => {
    if (longPressTimer.current !== null) {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  }, []);

  const readFileAsBase64 = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(((r.result as string).split(",")[1]) ?? "");
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });

  const filteredMessages = useMemo(() => {
    if (!selected || !identity) return [];
    return messages.filter((m) => messageBelongsToConversation(m, selected, identity.keyHash));
  }, [messages, selected, identity?.keyHash]);

  // Every shown message by id, for reply quotes (replyTarget checks they're from the same conversation).
  const messagesById = useMemo(() => new Map(messages.map((m) => [m.messageId, m as DecryptedMessage])), [messages]);
  // A reply or edit belongs to the chat it was started in (and an edit's text isn't a draft for the next one).
  const editingRef = useRef(editingId);
  editingRef.current = editingId;
  useEffect(() => {
    if (editingRef.current) {
      setInput("");
      setPicked([]);
    }
    setReplyingTo(null);
    setEditingId(null);
  }, [selected]);

  /** The room of this conversation's ongoing call, if any (random, announced in the encrypted "started" message). */
  const ongoingCall = useMemo(() => activeCall(filteredMessages), [filteredMessages]);

  /** Display name for a member as this viewer knows them. */
  const nameFor = useCallback(
    (k: string) => (k === identity?.keyHash ? getMyDisplayName() : getDisplayName(k) || k.slice(0, 8)),
    [identity?.keyHash, getMyDisplayName, getDisplayName]
  );

  // "@…" suggestions: the conversation's other members by your names for them, and @everyone in groups.
  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (!mentionQuery || !selected || !identity) return [];
    const others = selected.type === "dm" ? [selected.otherKeyHash] : selected.memberKeyHashes.filter((k) => k !== identity.keyHash && stillHere(k));
    const all: MentionCandidate[] = others.map((k) => ({ keyHash: k, label: nameFor(k) }));
    if (selected.type === "group") all.push({ keyHash: EVERYONE, label: EVERYONE });
    const q = mentionQuery.query.toLowerCase();
    return all.filter((c) => c.label.toLowerCase().includes(q)).slice(0, 8);
  }, [mentionQuery, selected, identity, nameFor]);

  const pickMention = (c: MentionCandidate) => {
    if (!mentionQuery) return;
    const el = composerRef.current;
    const caret = el?.selectionStart ?? input.length;
    const next = `${input.slice(0, mentionQuery.start)}@${c.label} ${input.slice(caret)}`;
    setInput(next);
    setPicked((p) => [...p.filter((x) => x.keyHash !== c.keyHash), { label: c.label, keyHash: c.keyHash }]);
    setMentionQuery(null);
    const pos = mentionQuery.start + c.label.length + 2;
    requestAnimationFrame(() => el?.setSelectionRange(pos, pos));
  };

  // On a phone the open chat replaces the list; on md+ both show. A chat only counts as seen when it's on screen.
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const update = () => setWide(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  const chatOnScreen = !!selected && (wide || !sidebarVisible);
  // Rings that reached this device while the app was on screen (the service worker shows no banner then): when.
  const [rings, setRings] = useState<Record<string, number>>({});

  // Seeing a conversation (open, on screen, app in front) marks it read up to its newest message.
  useEffect(() => {
    if (!selected || !chatOnScreen) return;
    const mark = () => {
      if (document.visibilityState !== "visible") return;
      const newest = filteredMessages.reduce((n, m) => Math.max(n, m.sentAt), 0);
      if (newest) markRead(selected, newest);
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [selected, chatOnScreen, filteredMessages, markRead]);

  // The "New" line: above the first message from someone else after the read mark as it was when the chat came on
  // screen. Decided once per opening (once its messages are in), so it stays put as the mark moves on and doesn't
  // show up for messages that arrive while you watch. Worked out here, in render, so the line is already in place
  // when the opening scroll below measures it.
  // Keyed by the chat's id, not the object: the open chat is swapped for a fresh copy whenever its members change.
  const newLine = useRef<{ for: string | null; at: string | null; mark: number }>({ for: null, at: null, mark: 0 });
  const openId = selected && identity ? conversationId(selected, identity.keyHash) : null;
  if (!openId || !chatOnScreen || !identity) newLine.current = { for: null, at: null, mark: 0 };
  else if (newLine.current.for !== openId && filteredMessages.length > 0) {
    const mark = readMarks[openId] ?? 0;
    const i = firstUnreadIndex(filteredMessages, mark, identity.keyHash);
    newLine.current = { for: openId, at: i < 0 ? null : filteredMessages[i].messageId, mark };
  }
  const newLineAt = newLine.current.for === openId ? newLine.current.at : null;
  // The line goes once you've caught up: back at the bottom after being away from it (opening at the line counts as
  // away), or after sending. Leaving the chat clears it too (the next opening starts from the new read mark).
  const [newLineDone, setNewLineDone] = useState<string | null>(null);
  const awayFromBottom = useRef(false);
  const showNewLineAt = newLineDone === openId ? null : newLineAt;
  const swipeFrom = useRef<number | null>(null);
  const pushedPastBottom = () => {
    const list = messagesListRef.current;
    if (list && newLineAt && list.scrollHeight - list.clientHeight - list.scrollTop <= 8) setNewLineDone(openId);
  };
  // Reset per opening (awayFromBottom is set by the opening scroll below, which runs first).
  useEffect(() => setNewLineDone(null), [openId, chatOnScreen]);

  // The search bar.
  const [searchOpen, setSearchOpen] = useState(false);
  // Where the chat was (distance from the bottom) when search opened, to go back to if no match was shown.
  const beforeSearch = useRef<number | null>(null);
  const openSearch = () => {
    const list = messagesListRef.current;
    beforeSearch.current = list ? list.scrollHeight - list.clientHeight - list.scrollTop : null;
    // Rendered now, then focused inside this tap (iPhone only brings the keyboard up for that), without scrolling.
    flushSync(() => setSearchOpen(true));
    document.getElementById("chat-search")?.focus({ preventScroll: true });
  };
  const closeSearch = useCallback((at: string | null = null) => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    setSearchOpen(false);
    const from = beforeSearch.current;
    beforeSearch.current = null;
    // After the bar goes and the keyboard is down: back where you were, or the match you were looking at.
    for (const delay of [0, 150, 400]) {
      setTimeout(() => {
        const list = messagesListRef.current;
        if (!list) return;
        if (at) list.querySelector(`[data-mid="${CSS.escape(at)}"]`)?.scrollIntoView({ block: "nearest" });
        else if (from !== null) list.scrollTop = list.scrollHeight - list.clientHeight - from;
      }, delay);
    }
  }, []);
  useEffect(() => {
    setSearchOpen(false);
  }, [selected]);
  // What search looks through: text messages as you read them (mentions as @names).
  const searchItems = useMemo(
    () =>
      !searchOpen
        ? []
        : filteredMessages.flatMap((m) =>
            m.type !== "text"
              ? []
              : [{
                  id: m.messageId,
                  text: splitMentions(m.body)
                    .map((seg) => ("text" in seg ? seg.text : `@${seg.mention === EVERYONE ? "everyone" : nameFor(seg.mention)}`))
                    .join(""),
                }]
          ),
    [searchOpen, filteredMessages, nameFor]
  );

  // A ring for the chat that's on screen has been seen.
  useEffect(() => {
    if (!selected || !chatOnScreen || !identity) return;
    const id = conversationId(selected, identity.keyHash);
    if (rings[id]) setRings((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== id)));
  }, [rings, selected, chatOnScreen, identity]);

  // First run with unread tracking: chats from before count as read, so they don't all light up at once.
  useEffect(() => {
    if (!cacheReady || !identity) return;
    const key = `relay.unreadStart:${identity.keyHash}`;
    try {
      if (localStorage.getItem(key)) return;
      localStorage.setItem(key, "1");
    } catch {
      return;
    }
    for (const conv of conversations) {
      if (readMarks[conversationId(conv, identity.keyHash)] !== undefined) continue;
      const newest = messages.filter((m) => messageBelongsToConversation(m, conv, identity.keyHash)).reduce((n, m) => Math.max(n, m.sentAt), 0);
      if (newest) markRead(conv, newest);
    }
    // Once, when the cache is first in place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheReady, identity?.keyHash]);

  /** Something from someone else after the read mark: the chat list shows a dot. */
  /** Mentions you as it reads now: not once deleted, and by its latest edit's mentions if edited. */
  const mentionsMeNow = useCallback(
    (m: (typeof messages)[number]) => {
      if (!identity || actions.deleted.has(m.messageId)) return false;
      const edit = actions.edits.get(m.messageId);
      return mentionsMe(edit && m.type === "text" ? { ...m, body: edit.body, mentions: edit.mentions } : m, identity.keyHash);
    },
    [identity, actions]
  );

  const hasUnread = useCallback(
    (conv: Conversation) => {
      if (!identity) return false;
      const seen = readMarks[conversationId(conv, identity.keyHash)] ?? 0;
      return messages.some(
        (m) => m.sentAt > seen && m.senderKeyHash !== identity.keyHash && !actions.deleted.has(m.messageId) && messageBelongsToConversation(m, conv, identity.keyHash)
      );
    },
    [identity, readMarks, messages, actions]
  );

  /** Unread mentions of me per conversation, for the sidebar badge. */
  /**
   * Unread things that call for you: mentions, someone else starting a call, and being rung. A ring after you've
   * opened the chat (say you joined the call and left) counts again.
   */
  const unreadMentions = useCallback(
    (conv: Conversation) => {
      if (!identity) return 0;
      const id = conversationId(conv, identity.keyHash);
      const seen = readMarks[id] ?? 0;
      const calls = (m: (typeof messages)[number]) => m.type === "call_event" && m.event === "started" && m.senderKeyHash !== identity.keyHash;
      return (
        messages.filter((m) => m.sentAt > seen && (mentionsMeNow(m) || calls(m)) && messageBelongsToConversation(m, conv, identity.keyHash)).length +
        ((rings[id] ?? 0) > seen ? 1 : 0)
      );
    },
    [identity, readMarks, messages, rings, mentionsMeNow]
  );

  // Group names and pictures. The messages that set them expire like any other, so each device also keeps the latest
  // of each (encrypted, messageCache.ts GroupInfo) and uses whichever is newer. A group still disappears from the list
  // once none of its messages are left; its saved entry goes 30 days after that.
  const [groupInfo, setGroupInfo] = useState<GroupInfo>({});
  const groupInfoLoaded = useRef(false);
  useEffect(() => {
    groupInfoLoaded.current = false;
    if (!identity || !cacheKey) return;
    let live = true;
    loadGroupInfo(identity.keyHash, cacheKey).then((info) => {
      if (!live) return;
      setGroupInfo(info);
      groupInfoLoaded.current = true;
    }, () => {});
    return () => {
      live = false;
    };
  }, [identity?.keyHash, cacheKey]);

  const groupDetails = useMemo(() => {
    const map = new Map<string, GroupInfo[string]>();
    if (!identity) return map;
    for (const conv of conversations) {
      if (conv.type !== "group") continue;
      const cid = conversationId(conv, identity.keyHash);
      const own = messages.filter(
        (m) => (m.type === "group_rename" || m.type === "group_members") && messageBelongsToConversation(m, conv, identity.keyHash)
      );
      const d: GroupInfo[string] = { ...groupInfo[cid] };
      for (const m of own) {
        // Renames, and what a membership change carries (how someone added later learns them).
        const name = m.type === "group_rename" ? m.newName : m.type === "group_members" && typeof m.name === "string" && m.name.trim() ? m.name.slice(0, 100) : undefined;
        if (name !== undefined && m.sentAt > (d.nameAt ?? 0)) Object.assign(d, { name, nameAt: m.sentAt });
        const icon = (m.type === "group_rename" || m.type === "group_members") && typeof m.icon === "string" ? m.icon : undefined;
        if (icon !== undefined && (icon === "" || isAvatarData(icon)) && m.sentAt > (d.iconAt ?? 0)) Object.assign(d, { icon, iconAt: m.sentAt });
      }
      map.set(cid, d);
    }
    return map;
  }, [conversations, messages, identity?.keyHash, groupInfo]);

  // Keep the saved copy current, through a re-sync or clear too (messageCache.ts nextGroupInfo).
  useEffect(() => {
    if (!identity || !cacheKey || !cacheReady || !groupInfoLoaded.current) return;
    const next = nextGroupInfo(groupInfo, groupDetails);
    if (JSON.stringify(next) === JSON.stringify(groupInfo)) return;
    setGroupInfo(next);
    saveGroupInfo(identity.keyHash, cacheKey, next).catch(() => {});
  }, [groupDetails, groupInfo, identity?.keyHash, cacheKey, cacheReady]);

  const groupNamesFromMessages = useMemo(() => {
    const map = new Map<string, string>();
    for (const [cid, d] of groupDetails) if (d.name) map.set(cid, d.name);
    return map;
  }, [groupDetails]);
  const groupIcons = useMemo(() => {
    const map = new Map<string, string>();
    for (const [cid, d] of groupDetails) if (d.icon) map.set(cid, d.icon);
    return map;
  }, [groupDetails]);

  // A ring while the app is open (sw.js): mark that chat, so it shows yellow until it's seen.
  const ringTargets = useRef({ conversations, groupNamesFromMessages });
  ringTargets.current = { conversations, groupNamesFromMessages };
  useEffect(() => {
    if (!identity || !("serviceWorker" in navigator)) return;
    const onMessage = (e: MessageEvent) => {
      const d = e.data as { type?: string; member?: string; group?: string; ts?: number } | null;
      if (d?.type !== "relay-ring" || typeof d.member !== "string") return;
      const { conversations: convs, groupNamesFromMessages: names } = ringTargets.current;
      const conv = d.group
        ? convs.find((c) => c.type === "group" && c.memberKeyHashes.includes(d.member!) && names.get(conversationId(c, identity.keyHash)) === d.group)
        : convs.find((c) => c.type === "dm" && c.otherKeyHash === d.member);
      if (!conv) return;
      const id = conversationId(conv, identity.keyHash);
      setRings((r) => ({ ...r, [id]: typeof d.ts === "number" ? d.ts : Date.now() }));
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [identity]);

  const prevFilteredLengthRef = useRef(0);
  useEffect(() => {
    const list = messagesListRef.current;
    if (!list) return;
    if (filteredMessages.length > prevFilteredLengthRef.current && wasAtBottomRef.current) {
      requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
    }
    prevFilteredLengthRef.current = filteredMessages.length;
  }, [filteredMessages.length, filteredMessages]);

  // More than a screen up from the bottom: the jump-to-bottom button. Away from the bottom: since when (a sentAt),
  // so the button can count what came in since.
  const [far, setFar] = useState(false);
  const [awaySince, setAwaySince] = useState<number | null>(null);
  const newBelow = awaySince === null ? 0 : filteredMessages.filter((m) => m.sentAt > awaySince && m.senderKeyHash !== identity?.keyHash).length;

  const handleMessagesScroll = () => {
    const list = messagesListRef.current;
    if (!list) return;
    wasAtBottomRef.current = list.scrollHeight - list.clientHeight <= list.scrollTop + 80;
    fromBottomRef.current = list.scrollHeight - list.clientHeight - list.scrollTop;
    lastTopRef.current = list.scrollTop;
    setFar(fromBottomRef.current > list.clientHeight);
    setAwaySince((a) => (wasAtBottomRef.current ? null : a ?? filteredMessages.reduce((n, m) => Math.max(n, m.sentAt), 0)));
    if (fromBottomRef.current > 40) awayFromBottom.current = true;
    else if (fromBottomRef.current <= 8 && awayFromBottom.current && newLineAt) setNewLineDone(openId);
  };

  // Keep things in place when sizes change, so nothing slides off the bottom:
  // - the list gets shorter or taller (the keyboard opening or closing): the newest messages in view stay just above
  //   the message box;
  // - a message on screen or above it grows or shrinks (a photo shown or hidden): everything below it stays put, so
  //   the photo opens upward and the buttons stay under your finger.
  // New messages are left to the effect above. The browser's own scroll anchoring is off for this list (it would
  // move things a second time).
  const fromBottomRef = useRef(0);
  const lastTopRef = useRef(0);
  useEffect(() => {
    const list = messagesListRef.current;
    if (!list) return;
    let height = list.clientHeight;
    const heights = new WeakMap<Element, number>();
    const measure = () => {
      fromBottomRef.current = list.scrollHeight - list.clientHeight - list.scrollTop;
      lastTopRef.current = list.scrollTop;
    };
    const ro = new ResizeObserver((entries) => {
      let shift = 0;
      let resized = false;
      for (const e of entries) {
        if (e.target === list) {
          if (list.clientHeight !== height) {
            height = list.clientHeight;
            resized = true;
          }
          continue;
        }
        const h = e.borderBoxSize?.[0]?.blockSize ?? e.target.getBoundingClientRect().height;
        const was = heights.get(e.target);
        heights.set(e.target, h);
        // Only a message already there that's on screen or above it, not one just added.
        if (was !== undefined && was !== h && e.target.getBoundingClientRect().top < list.getBoundingClientRect().bottom) shift += h - was;
      }
      if (resized) list.scrollTop = list.scrollHeight - list.clientHeight - fromBottomRef.current;
      // At the bottom before the change: stay there (a photo can load in more than one step).
      else if (shift && fromBottomRef.current <= 8) list.scrollTop = list.scrollHeight - list.clientHeight;
      // Otherwise from where the view was before the change (a photo shrinking has already pulled it in by now).
      else if (shift) list.scrollTop = (heldTop ?? lastTopRef.current) + shift;
      heldTop = null;
      measure();
    });
    ro.observe(list);
    // A photo about to be shown or hidden (ChatFile.tsx) says so first: note where the view is, before any browser
    // (iPhone Safari) moves it.
    let heldTop: number | null = null;
    const hold = () => {
      heldTop = list.scrollTop;
    };
    list.addEventListener("relay:resize-soon", hold);
    // Messages added or removed: watch the new ones, and note where the view is now (no scroll event says so).
    const watch = () => {
      for (const li of list.children) if (!heights.has(li)) ro.observe(li);
      if (list.clientHeight === height) measure();
    };
    watch();
    const mo = new MutationObserver(watch);
    mo.observe(list, { childList: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
      list.removeEventListener("relay:resize-soon", hold);
    };
  }, [selected]);

  // A chat coming on screen opens at the bottom, or with the "New" line near the top when there's more unread than
  // fits. Once per opening, when its messages are in (until then, at the bottom). Before paint, and before the
  // new-messages effect above reads wasAtBottomRef.
  const openedFor = useRef<string | null>(null);
  useLayoutEffect(() => {
    const list = messagesListRef.current;
    if (!openId || !chatOnScreen || !list) {
      openedFor.current = null;
      return;
    }
    if (openedFor.current === openId) return;
    if (newLine.current.for === openId) openedFor.current = openId;
    const place = () => {
      const bottom = list.scrollHeight - list.clientHeight;
      const line = newLineAt ? list.querySelector<HTMLElement>("[data-new-line]") : null;
      const top = line ? line.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop - 8 : bottom;
      list.scrollTop = Math.min(top, bottom);
      wasAtBottomRef.current = list.scrollTop >= bottom - 80;
      fromBottomRef.current = list.scrollHeight - list.clientHeight - list.scrollTop;
      lastTopRef.current = list.scrollTop;
      setFar(fromBottomRef.current > list.clientHeight);
      // Opened at the line: the button counts the unread below it.
      setAwaySince(wasAtBottomRef.current ? null : newLine.current.mark);
      awayFromBottom.current = !wasAtBottomRef.current;
    };
    place();
    // Again once the browser has laid it all out (the bottom scroll always waited a frame).
    requestAnimationFrame(place);
  }, [openId, chatOnScreen, newLineAt, filteredMessages.length]);

  const keyHashesWithDm = useMemo(() => {
    const set = new Set<string>();
    for (const c of conversations) { if (c.type === "dm") set.add(c.otherKeyHash); }
    return set;
  }, [conversations]);

  const contactsWithoutDmSorted = useMemo(() => {
    const list = identity?.contacts.filter(
      (c) => c.keyHash !== identity.keyHash && !keyHashesWithDm.has(c.keyHash)
    ) ?? [];
    return [...list].sort((a, b) => {
      const na = getDisplayName(a.keyHash) || a.keyHash;
      const nb = getDisplayName(b.keyHash) || b.keyHash;
      return na.localeCompare(nb, undefined, { numeric: true });
    });
  }, [identity?.contacts, keyHashesWithDm, getDisplayName]);

  /** Pushes for a message's mentions (DESIGN.md §9): each mentioned member's devices; @everyone, every member's. */
  const notifyMentions = async (mentions: string[], recipients: string[]) => {
    if (!identity || !selected) return;
    const everyone = mentions.includes(EVERYONE);
    const targets = everyone ? recipients : mentions.filter((k) => k !== EVERYONE && recipients.includes(k));
    const devices = targets.flatMap((k) => identity.contacts.find((c) => c.keyHash === k)?.devices ?? []);
    const group = selected.type === "group" ? groupNamesFromMessages.get(conversationId(selected, identity.keyHash)) : undefined;
    await sendPushes(everyone ? "everyone" : "mention", identity, devices, { member: identity.keyHash, group });
  };

  /**
   * Every-message pushes (if the admin allows them): to recipients whose devices asked for every message (the server
   * and sendPushes keep it to those), except anyone this message already notifies with a mention.
   */
  const notifyEveryMessage = async (kind: "message" | "call", recipients: string[], conv: Conversation, mentioned: string[] = []) => {
    if (!identity || !notifyAllAllowed(directory) || mentioned.includes(EVERYONE)) return;
    const devices = recipients
      .filter((k) => !mentioned.includes(k))
      .flatMap((k) => identity.contacts.find((c) => c.keyHash === k)?.devices ?? []);
    const group = conv.type === "group" ? groupNamesFromMessages.get(conversationId(conv, identity.keyHash)) ?? "a group" : undefined;
    await sendPushes(kind, identity, devices, { member: identity.keyHash, group });
  };

  // The call's Notify button: ring one member's devices (rate-limited per person by the server).
  useEffect(() => {
    if (!identity) return setNotifyMember(null);
    setNotifyMember(async (k: string) => {
      const devices = identity.contacts.find((c) => c.keyHash === k)?.devices ?? [];
      const conv = currentCallConversation;
      const group =
        conv?.type === "group" ? groupNamesFromMessages.get(conversationId(conv, identity.keyHash)) ?? "a group call" : undefined;
      const r = await sendPushes("ring", identity, devices, { member: identity.keyHash, group });
      if (r.limited && !r.sent) throw new Error("Rung recently. Try again soon.");
      if (!r.sent) throw new Error("Notifications are off");
    });
    return () => setNotifyMember(null);
  }, [identity, currentCallConversation, groupNamesFromMessages, setNotifyMember]);

  // A plugin asks to send one of its message types: to the open conversation, only if you say yes.
  useEffect(() => {
    setSendHandler(async (req) => {
      if (!identity || !selected) return;
      if (!(await confirmDialog(`${req.plugin.name} wants to send:\n\n${req.fallback}`, { ok: "Send" }))) return;
      const base = { type: "plugin", pluginType: req.messageType, data: req.data, fallback: req.fallback };
      if (selected.type === "dm") {
        sendMessage(base as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">, [selected.otherKeyHash], {
          recipientKeyHash: selected.otherKeyHash,
        });
      } else {
        sendMessage(
          { ...base, ...groupFields(selected) } as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">,
          selected.memberKeyHashes.filter((k) => k !== identity.keyHash && stillHere(k))
        );
      }
    });
    return () => setSendHandler(null);
  }, [identity, selected, sendMessage, setSendHandler]);

  // Plugins may read (not change) messages as they arrive in the open conversation.
  const lastToPlugins = useRef<string | null>(null);
  useEffect(() => {
    const last = filteredMessages[filteredMessages.length - 1];
    if (!plugins || !identity || !last || last.outbox || last.messageId === lastToPlugins.current) return;
    lastToPlugins.current = last.messageId;
    if (last.type !== "text" && last.type !== "plugin") return;
    plugins.notifyMessage({
      type: last.type === "plugin" ? last.pluginType : "text",
      body: last.type === "text" ? last.body : undefined,
      sender: nameFor(last.senderKeyHash),
      mine: last.senderKeyHash === identity.keyHash,
    });
  }, [filteredMessages, plugins, identity, nameFor]);

  /** Add your reaction, or take it back if it's already yours. Sent to the conversation like a message. */
  const toggleReaction = (messageId: string, emoji: string) => {
    if (!identity || !selected) return;
    // Its row is about to change height: note the scroll position first, as for a photo (iPhone Safari moves it).
    messagesListRef.current?.dispatchEvent(new Event("relay:resize-soon"));
    const mine = reactions.get(messageId)?.find((r) => r.emoji === emoji)?.by.includes(identity.keyHash) ?? false;
    const base = { type: "reaction", target: messageId, emoji, on: !mine };
    if (selected.type === "dm") {
      sendMessage({ ...base, recipientKeyHash: selected.otherKeyHash } as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">, [selected.otherKeyHash], {
        recipientKeyHash: selected.otherKeyHash,
      });
    } else {
      sendMessage(
        { ...base, ...groupFields(selected) } as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">,
        selected.memberKeyHashes.filter((k) => k !== identity.keyHash && stillHere(k))
      );
    }
  };

  /** A double tap: your first quick reaction, added (a second double tap doesn't take it back, like a "like"). */
  const likeMessage = (messageId: string) => {
    const emoji = getQuickEmoji()[0];
    if (!reactions.get(messageId)?.find((r) => r.emoji === emoji)?.by.includes(identity?.keyHash ?? "")) toggleReaction(messageId, emoji);
  };

  /** A message's text as you'd read it (mentions as @names), for Copy. */
  const plainText = (body: string) =>
    splitMentions(body)
      .map((seg) => ("text" in seg ? seg.text : `@${seg.mention === EVERYONE ? "everyone" : nameFor(seg.mention)}`))
      .join("");

  /** A text message's body as shown: its latest edit. */
  const shownBody = (m: DecryptedMessage) => (m.type === "text" ? actions.edits.get(m.messageId)?.body ?? m.body : "");

  /** One line about a message, for reply quotes and the composer's reply bar. */
  const snippet = (m: DecryptedMessage) => {
    if (m.type === "text") return plainText(shownBody(m)).replace(/\s+/g, " ");
    if (m.type === "file") return safeFilename(m.filename || "file");
    if (m.type === "contact") return m.name || "Contact";
    if (m.type === "plugin") return m.fallback;
    return "";
  };

  /** Send an edit or delete to the open conversation, like a reaction. */
  const sendAction = (base: { type: "edit"; target: string; body: string; mentions?: string[] } | { type: "delete"; target: string }) => {
    if (!identity || !selected) return;
    if (selected.type === "dm") {
      sendMessage(base as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">, [selected.otherKeyHash], { recipientKeyHash: selected.otherKeyHash });
    } else {
      sendMessage(
        { ...base, ...groupFields(selected) } as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">,
        selected.memberKeyHashes.filter((k) => k !== identity.keyHash && stillHere(k))
      );
    }
  };

  // Focused right away, still inside the tap, or iPhone won't bring the keyboard up; the caret once the text is in.
  const focusComposer = (caret?: number) => {
    composerRef.current?.focus({ preventScroll: true });
    if (caret !== undefined) requestAnimationFrame(() => composerRef.current?.setSelectionRange(caret, caret));
  };

  /** Leave reply or edit mode. An edit's text goes with it. */
  const cancelCompose = () => {
    if (editingId) {
      setInput("");
      setPicked([]);
      setMentionQuery(null);
      endEdit();
    }
    setEditingId(null);
    setReplyingTo(null);
  };

  const startReply = (m: DecryptedMessage) => {
    if (editingId) cancelCompose();
    setReplyingTo(m.messageId);
    focusComposer();
  };

  /** Your text message's current text into the composer, mentions and all; Send saves it. */
  const startEdit = (m: DecryptedMessage) => {
    if (m.type !== "text") return;
    const { text, picked: was } = draftFromBody(shownBody(m), nameFor);
    setReplyingTo(null);
    setEditingId(m.messageId);
    setInput(text);
    setPicked(was);
    setMentionQuery(null);
    focusComposer(text.length);
  };

  /** An edit ends like a reply: nothing moves while you edit; saving goes to the bottom, like a send. Keyboard down. */
  const endEdit = (saved = false) => {
    composerRef.current?.blur();
    if (!saved) return;
    wasAtBottomRef.current = true;
    requestAnimationFrame(() => {
      const list = messagesListRef.current;
      if (list) list.scrollTop = list.scrollHeight;
    });
  };

  const deleteMessage = async (m: DecryptedMessage) => {
    if (!(await confirmDialog("Delete this message for everyone?", { ok: "Delete", danger: true }))) return;
    if (editingId === m.messageId) cancelCompose();
    if (replyingTo === m.messageId) setReplyingTo(null);
    sendAction({ type: "delete", target: m.messageId });
  };

  /** A reply's quote was tapped: bring the original into view and light it up for a moment. */
  const jumpTo = (id: string) => {
    const el = messagesListRef.current?.querySelector(`[data-mid="${CSS.escape(id)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    setFlash(id);
    setTimeout(() => setFlash((f) => (f === id ? null : f)), 1500);
  };

  /** `extra`: files sent along without being attached first (a voice message). */
  const handleSend = async (extra: File[] = []) => {
    if (!identity || (!input.trim() && pendingFiles.length === 0 && extra.length === 0)) return;
    const recipients =
      selected?.type === "dm"
        ? [selected.otherKeyHash]
        : selected?.type === "group"
          ? selected.memberKeyHashes.filter((k) => k !== identity.keyHash && stillHere(k))
          : [];

    // The composer clears at once; the message shows faded until the server has it (see useMessages' outbox).
    // Plugins that asked may change the text first (sandboxed; at most 0.5 s each).
    const draft = plugins && input.trim() ? await plugins.beforeSend(input.trim()) : input.trim();
    const { body: text, mentions } = encodeDraft(draft, picked);
    // A voice message sent while editing is just sent: the edit stays open.
    if (editingId && extra.length === 0) {
      // Saving an edit changes only the text: files picked meanwhile stay for the next message.
      const target = messages.find((x) => x.messageId === editingId);
      setInput("");
      setPicked([]);
      setMentionQuery(null);
      setEditingId(null);
      if (text && target?.type === "text" && text !== shownBody(target)) {
        sendAction({ type: "edit", target: target.messageId, body: text, mentions: mentions.length ? mentions : undefined });
      }
      endEdit(true);
      return;
    }
    // Sending always brings you to the bottom, where the new message shows (replying from further up included),
    // and means you've caught up: the "New" line goes.
    wasAtBottomRef.current = true;
    setNewLineDone(openId);
    requestAnimationFrame(() => {
      const list = messagesListRef.current;
      if (list) list.scrollTop = list.scrollHeight;
    });
    // A reply goes on the text, or on the first file if there's no text.
    let replyTo = replyingTo ?? undefined;
    setReplyingTo(null);
    const files = [...pendingFiles, ...extra];
    setInput("");
    setPicked([]);
    setMentionQuery(null);
    setPendingFiles([]);
    const sentMentions = mentions.length ? mentions : undefined;

    if (text) {
      if (selected?.type === "dm") {
        await sendMessage(
          { type: "text", body: text, mentions: sentMentions, replyTo } as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">,
          recipients,
          { recipientKeyHash: selected.otherKeyHash }
        );
      } else if (selected?.type === "group") {
        await sendMessage(
          { type: "text", body: text, ...groupFields(selected), mentions: sentMentions, replyTo } as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">,
          recipients
        );
      }
      if (sentMentions) notifyMentions(sentMentions, recipients).catch(() => {});
      replyTo = undefined;
    }
    // One every-message push for the whole send (text and files together).
    if (selected && (text || files.length)) notifyEveryMessage("message", recipients, selected, sentMentions).catch(() => {});

    for (const file of files) {
      const body = await readFileAsBase64(file);
      const fileMsg = {
        type: "file" as const,
        body,
        filename: file.name,
        fileSize: file.size,
        replyTo,
        ...(selected?.type === "group" ? groupFields(selected) : {}),
      };
      replyTo = undefined;
      if (selected?.type === "dm") {
        await sendMessage(
          fileMsg as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">,
          recipients,
          { recipientKeyHash: selected.otherKeyHash }
        );
      } else if (selected?.type === "group") {
        await sendMessage(fileMsg as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">, recipients);
      }
    }
  };

  // Stable, so the open dialog doesn't refocus itself on every render.
  const closeNewGroup = useCallback(() => {
    setNewGroupOpen(false);
    setNewGroupSelected(new Set());
    setNewGroupName("");
  }, []);

  const handleCreateGroup = () => {
    if (newGroupSelected.size === 0 || !identity) return;
    const memberKeyHashes = [identity.keyHash, ...Array.from(newGroupSelected)];
    const groupId = newGroupId(identity.keyHash);
    setSelected({ type: "group", memberKeyHashes, groupId });
    setSidebarVisible(false);
    const name = newGroupName.trim();
    // A group's name is its latest rename message; sending one now also shows the group to its members.
    if (name) {
      sendMessage(
        { type: "group_rename", newName: name, groupMemberKeyHashes: memberKeyHashes, groupId } as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">,
        memberKeyHashes.filter((k) => k !== identity.keyHash)
      ).catch(() => {});
    }
    closeNewGroup();
  };

  /** Nickname for a member (DM), or the group's name. */
  const openRename = (conv: Conversation) => {
    if (!identity) return;
    if (conv.type === "dm") {
      setDisplayNameModal({ keyHash: conv.otherKeyHash });
      setDisplayNameSaveError(null);
      setDisplayNameValue(getDisplayName(conv.otherKeyHash) ?? "");
    } else {
      setGroupRenameModal(conv);
      setGroupRenameValue(groupNamesFromMessages.get(conversationId(conv, identity.keyHash)) || "Group Chat");
      setGroupIconValue(undefined);
    }
  };

  const closeNickname = useCallback(() => {
    setDisplayNameModal(null);
    setDisplayNameSaveError(null);
  }, []);

  const saveNickname = async () => {
    if (!displayNameModal) return;
    const name = displayNameValue.trim() || getDisplayName(displayNameModal.keyHash) || displayNameModal.keyHash.slice(0, 8);
    setDisplayNameSaveError(null);
    setDisplayNameSaving(true);
    try {
      await setDisplayName(displayNameModal.keyHash, name);
      setDisplayNameModal(null);
      setDisplayNameValue("");
    } catch (e) {
      setDisplayNameSaveError(e instanceof Error ? e.message : "Couldn't save the name");
    } finally {
      setDisplayNameSaving(false);
    }
  };

  const closeGroupRename = useCallback(() => {
    setGroupRenameModal(null);
    setGroupRenameValue("");
    setGroupIconValue(undefined);
    setGroupIconError(null);
  }, []);

  const saveGroupRename = async () => {
    if (!identity || groupRenameModal?.type !== "group") return;
    const cid = conversationId(groupRenameModal, identity.keyHash);
    const newName = groupRenameValue.trim() || "Group Chat";
    const iconChanged = groupIconValue !== undefined && groupIconValue !== (groupIcons.get(cid) ?? "");
    if (newName === (groupNamesFromMessages.get(cid) || "Group Chat") && !iconChanged) return closeGroupRename();
    await sendMessage(
      { type: "group_rename", newName, ...(iconChanged ? { icon: groupIconValue } : {}), ...groupFields(groupRenameModal) } as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">,
      groupRenameModal.memberKeyHashes.filter((k) => k !== identity.keyHash)
    );
    closeGroupRename();
  };

  /** Add people to the open group or remove them (groups.ts): told to everyone in it before and after. */
  const changeMembers = (change: { add?: string[]; remove?: string[] }) => {
    if (!identity || selected?.type !== "group") return;
    const { message, recipients } = membershipChange(selected, change);
    const name = groupNamesFromMessages.get(conversationId(selected, identity.keyHash));
    const icon = groupIcons.get(conversationId(selected, identity.keyHash));
    sendMessage(
      { ...message, ...(name ? { name } : {}), ...(icon ? { icon } : {}) } as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">,
      recipients.filter((k) => k !== identity.keyHash && stillHere(k))
    ).catch(() => {});
  };

  const handleStartCall = async () => {
    if (!identity || !selected) return;
    setCurrentCallConversation(selected);
    // Join the ongoing call, or start one in a fresh random room with a fresh secret. An ongoing call without a secret
    // (an older app started it) is joined the legacy way.
    const call = ongoingCall ?? { roomId: newRoomId(), roomKey: newRoomKey() };
    const callRoomId = call.roomId;
    const allowedKeyHashes =
      selected.type === "dm"
        ? [identity.keyHash, selected.otherKeyHash].sort()
        : [...selected.memberKeyHashes].sort();
    const sendStartedIfFirst = async () => {
      if (!selected || !identity) return;
      if (selected.type === "dm") {
        await sendMessage(
          { type: "call_event", event: "started", recipientKeyHash: selected.otherKeyHash, roomId: callRoomId, roomKey: call.roomKey } as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">,
          [selected.otherKeyHash],
          { recipientKeyHash: selected.otherKeyHash }
        );
      } else {
        await sendMessage(
          { type: "call_event", event: "started", ...groupFields(selected), roomId: callRoomId, roomKey: call.roomKey } as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">,
          selected.memberKeyHashes.filter((k) => k !== identity.keyHash && stillHere(k))
        );
      }
      const others = selected.type === "dm" ? [selected.otherKeyHash] : selected.memberKeyHashes.filter((k) => k !== identity.keyHash && stillHere(k));
      notifyEveryMessage("call", others, selected).catch(() => {});
    };
    await startOrJoinCall(callRoomId, call.roomKey, allowedKeyHashes, sendStartedIfFirst);
  };

  const handleHangUp = async () => {
    const conv = currentCallConversation;
    const wasLast = await hangUp(currentRoomId || undefined);
    if (wasLast && identity && conv) {
      if (conv.type === "dm") {
        await sendMessage(
          { type: "call_event", event: "ended", recipientKeyHash: conv.otherKeyHash } as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">,
          [conv.otherKeyHash],
          { recipientKeyHash: conv.otherKeyHash }
        );
      } else {
        await sendMessage(
          { type: "call_event", event: "ended", ...groupFields(conv) } as Omit<DecryptedMessage, "senderKeyHash" | "sentAt" | "messageId">,
          conv.memberKeyHashes.filter((k) => k !== identity.keyHash)
        );
      }
    }
  };

  /** A DM partner who is no longer in the member directory (removed, or re-enrolled with a new key). */
  const isInactive = (conv: Conversation | null) =>
    conv?.type === "dm" ? directoryLoaded && !getMember(conv.otherKeyHash) : conv?.type === "group" && !conv.memberKeyHashes.includes(identity?.keyHash ?? "");
  const selectedInactive = isInactive(selected);

  // Attaching (picker, camera, paste, drop): big photos may be swapped for a smaller copy first (AttachMenu.tsx).
  const addFiles = useCallback(async (files: File[]) => {
    const ready = await prepareFiles(files);
    if (ready.length) setPendingFiles((prev) => [...prev, ...ready]);
  }, []);
  const drop = useFileDrop(!!selected && !selectedInactive && !(inCall && callExpanded), addFiles);
  const voice = useVoiceRecorder((file) => handleSend([file]));

  // On a phone, set up only inside the installed app (its storage is separate from the browser tab's).
  if (installFirst && !loading && (!server || needsSetup)) return <InstallFirst />;

  // Server first: each server has its own identity.
  if (!loading && (!server || addingServer)) return <JoinServer onClose={server ? () => setAddingServer(false) : undefined} />;

  if (loading) return <main className="min-h-screen bg-[var(--bg)]" />;

  if (lockedFile) return <UnlockIdentity />;

  if (needsSetup) return <CreateIdentity />;

  if (!identity) {
    const message = identityError ?? "Something went wrong.";
    const lines = message.split("\n");
    const headline = lines[0];
    const detail = lines.slice(1).join("\n").trim();
    return (
      <main
        className="min-h-screen flex flex-col items-center justify-center p-6 bg-[var(--bg)] text-[var(--text)]"
        style={{ paddingTop: "env(safe-area-inset-top, 0px)" }}
      >
        <h1 className="text-xl font-semibold mb-3">Exurelay</h1>
        <p className="text-center max-w-sm font-medium mb-2">{headline}</p>
        {detail && (
          <pre className="text-[var(--muted)] text-xs text-left max-w-sm whitespace-pre-wrap bg-[var(--surface)] rounded p-3 mb-4 border border-[var(--border)]">
            {detail}
          </pre>
        )}
        <button
          type="button"
          onClick={() => window.location.reload()}
          className={btnPrimary}
        >
          Retry
        </button>
      </main>
    );
  }

  if (!directoryLoaded) return <main className="min-h-screen bg-[var(--bg)]" />;

  if (!enrolled) return <NotEnrolled />;

  const me = identity.keyHash;
  /** Who sent a message, as shown above it: "You" for my own. */
  const senderName = (k: string) => (k === me ? "You" : getDisplayName(k) || k.slice(0, 8));
  const newGroupCandidates = identity.contacts.filter((c) => c.keyHash !== me);
  const shownError = error && error !== dismissedError ? error : null;
  const banners =
    roomJoinError || shownError ? (
      <>
        {roomJoinError && (
          <Banner tone="amber" onDismiss={dismissRoomJoinError}>
            {roomJoinError}
          </Banner>
        )}
        {shownError && (
          <Banner tone="red" onDismiss={() => setDismissedError(shownError)}>
            {shownError}
          </Banner>
        )}
      </>
    ) : null;
  const canSend = !!input.trim() || pendingFiles.length > 0;

  return (
    <main
      className="fixed inset-x-0 top-0 flex h-[100dvh] overflow-hidden bg-[var(--bg)] text-[var(--text)]"
      // Keyboard closed: the full screen height. Open: the area above it.
      style={visible.keyboard && visible.height ? { height: visible.height, transform: `translateY(${visible.top}px)` } : undefined}
    >
      <PageLock />
      <TokenWarning />

      {/* ── Sidebar ────────────────────────────────────────────────────────── */}
      {/* Mobile: full-screen when sidebarVisible. Desktop (md+): always shown at 224px. */}
      <aside
        className={`flex-col bg-[var(--surface)] border-r border-[var(--border)] w-full md:w-56 md:flex-shrink-0 ${sidebarVisible ? "flex" : "hidden md:flex"}`}
      >
        {/* Header — uses safe-area-inset-top so it clears the iOS status bar */}
        <div
          className="px-3 pb-2 border-b border-[var(--border)] flex items-center justify-between gap-2"
          style={safeTop}
        >
          <span className="font-semibold text-sm flex items-center gap-2">
            Chats
            {messagesLoading && (
              <span
                role="status"
                aria-label="Loading messages"
                className="inline-block h-3.5 w-3.5 rounded-full border-2 border-[var(--muted)] border-t-transparent animate-spin"
              />
            )}
          </span>
          <div className="flex items-center gap-1.5">
            <IconButton icon="chatNewGroup" label="New group" onClick={() => setNewGroupOpen(true)} />
            <IconButton icon="chatSettings" label="Settings" onClick={() => setSettingsOpen(true)} />
          </div>
        </div>

        {/* On a phone the chat panel is hidden here, so its banners show in the list instead */}
        {banners && <div className="md:hidden">{banners}</div>}

        {/* Which server: each has its own identity, members and chats */}
        <div className="px-3 py-2 border-b border-[var(--border)] flex">
          <ServerSwitcher onAdd={() => setAddingServer(true)} className="flex-1" />
        </div>

        {/* Conversation + contact list */}
        <ul className="flex-1 overflow-auto py-1">
          {listed.length === 0 && contactsWithoutDmSorted.length === 0 && (
            <li className="px-3 py-4 text-sm text-[var(--muted)] flex flex-col gap-1">
              <span>No one else here yet.</span>
              {isAdmin && <span className="text-xs">Add people in Settings → Admin.</span>}
            </li>
          )}

          {listed.map((conv) => {
            const key = conversationId(conv, me);
            const isSelected = !!selected && conversationId(selected, me) === key;

            const openContextFor = () => openRename(conv);

            return (
              <li key={key}>
                <button
                  type="button"
                  onClick={() => {
                    if (longPressActivated.current) return;
                    setSelected(conv);
                    setSidebarVisible(false);
                    if (inCall) setCallExpanded(false);
                  }}
                  onContextMenu={(e) => { e.preventDefault(); openContextFor(); }}
                  onPointerDown={(e) => {
                    if (e.pointerType === "mouse") return;
                    longPressActivated.current = false;
                    longPressTimer.current = setTimeout(() => {
                      longPressActivated.current = true;
                      openContextFor();
                    }, 500);
                  }}
                  onPointerUp={endLongPress}
                  onPointerLeave={endLongPress}
                  onPointerCancel={endLongPress}
                  // After a press and hold opened a popup, end the touch here: otherwise iPhone keeps the gesture going
                  // and eats the next tap (Cancel needed two).
                  onTouchEnd={(e) => longPressActivated.current && e.preventDefault()}
                  className={`w-full text-left px-3 py-2.5 text-sm truncate transition-colors ${isSelected ? "md:[background-color:color-mix(in_srgb,var(--accent)_30%,transparent)] active:bg-[var(--border)]" : "hover:bg-[var(--border)] active:bg-[var(--border)]"} ${isInactive(conv) ? "opacity-50" : ""}`}
                >
                  <span className="flex items-center gap-2">
                    {conv.type === "dm" ? (
                      <Avatar keyHash={conv.otherKeyHash} name={getDisplayName(conv.otherKeyHash)} className="-my-0.5 h-6 w-6 text-xs" />
                    ) : (
                      <GroupIcon src={identity ? groupIcons.get(conversationId(conv, identity.keyHash)) : undefined} className="-my-0.5 h-6 w-6" size={14} />
                    )}
                    <span className="truncate">{conversationLabel(conv, me, getDisplayName, groupNamesFromMessages, stillHere)}</span>
                    {unreadMentions(conv) > 0 ? (
                      <span className="ml-auto shrink-0 h-2.5 w-2.5 rounded-full bg-amber-400" role="img" aria-label="Unread mention" />
                    ) : (
                      hasUnread(conv) && <span className="ml-auto shrink-0 h-2.5 w-2.5 rounded-full bg-white" role="img" aria-label="Unread" />
                    )}
                  </span>
                </button>
              </li>
            );
          })}

          {contactsWithoutDmSorted.map((c) => {
            const isSelected = selected?.type === "dm" && selected.otherKeyHash === c.keyHash;

            const openContextFor = () => openRename({ type: "dm", otherKeyHash: c.keyHash });

            return (
              <li key={`contact:${c.keyHash}`}>
                <button
                  type="button"
                  onClick={() => {
                    if (longPressActivated.current) return;
                    setSelected({ type: "dm", otherKeyHash: c.keyHash });
                    setSidebarVisible(false);
                    if (inCall) setCallExpanded(false);
                  }}
                  onContextMenu={(e) => { e.preventDefault(); openContextFor(); }}
                  onPointerDown={(e) => {
                    if (e.pointerType === "mouse") return;
                    longPressActivated.current = false;
                    longPressTimer.current = setTimeout(() => {
                      longPressActivated.current = true;
                      openContextFor();
                    }, 500);
                  }}
                  onPointerUp={endLongPress}
                  onPointerLeave={endLongPress}
                  onPointerCancel={endLongPress}
                  // After a press and hold opened a popup, end the touch here: otherwise iPhone keeps the gesture going
                  // and eats the next tap (Cancel needed two).
                  onTouchEnd={(e) => longPressActivated.current && e.preventDefault()}
                  className={`w-full text-left px-3 py-2.5 text-sm truncate transition-colors ${isSelected ? "md:[background-color:color-mix(in_srgb,var(--accent)_30%,transparent)] active:bg-[var(--border)]" : "hover:bg-[var(--border)] active:bg-[var(--border)]"}`}
                >
                  <span className="flex items-center gap-2">
                    <Avatar keyHash={c.keyHash} name={getDisplayName(c.keyHash)} className="-my-0.5 h-6 w-6 text-xs" />
                    <span className="truncate">{getDisplayName(c.keyHash) || c.keyHash.slice(0, 8)}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>

        {/* Call controls — only when in a call */}
        {inCall && (
          <div className="p-2 border-t border-[var(--border)] flex-shrink-0">
            <CallControls onHangUp={handleHangUp} />
          </div>
        )}

        {/* Safe-area bottom spacer so sidebar content doesn't hide behind home indicator */}
        <div style={{ height: keyboardVisible ? 0 : "env(safe-area-inset-bottom, 0px)" }} className="flex-shrink-0" />
      </aside>

      {/* ── Main chat panel ────────────────────────────────────────────────── */}
      {/* Mobile: full-screen when sidebar is hidden. Desktop: always visible flex-1. */}
      <div className={`flex-col min-w-0 flex-1 relative ${!sidebarVisible ? "flex" : "hidden md:flex"}`} {...drop.handlers}>
        {drop.over && <DropOverlay />}

        {/* Minimised call tile — positioned below the header, respecting safe area */}
        {inCall && !callExpanded && (
          <>
            <RemoteCallAudio />
            <div
              className="absolute right-2 z-10 w-40 rounded overflow-hidden border border-[var(--border)] bg-[var(--surface)] shadow-lg"
              style={{ top: "calc(env(safe-area-inset-top, 0px) + 3.5rem)" }}
            >
              <CompactCallTile />
            </div>
          </>
        )}

        {inCall && callExpanded ? (
          <InlineCallView onHangUp={handleHangUp} top={banners} />
        ) : selected ? (
          <>
            {/* Chat header — back button (mobile only) + conversation name (tap to rename) + call button */}
            <div
              className="px-3 pb-2 border-b border-[var(--border)] flex items-center gap-2"
              style={safeTop}
            >
              <span className="md:hidden -ml-1 flex relative">
                <IconButton icon="chatBack" label="Back to chat list" onClick={() => setSidebarVisible(true)} />
                {/* Something new in another chat: white, or yellow if it mentions you. */}
                {(() => {
                  const others = listed.filter((c) => !selected || conversationId(c, identity?.keyHash ?? "") !== conversationId(selected, identity?.keyHash ?? ""));
                  const mention = others.some((c) => unreadMentions(c) > 0);
                  if (!mention && !others.some(hasUnread)) return null;
                  return (
                    <span
                      className={`pointer-events-none absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--bg)] ${mention ? "bg-amber-400" : "bg-white"}`}
                      role="img"
                      aria-label={mention ? "Unread mention in another chat" : "Unread messages in another chat"}
                    />
                  );
                })()}
              </span>
              <div className="flex-1 min-w-0 flex">
                <button
                  type="button"
                  onClick={() => openRename(selected)}
                  title={selected.type === "dm" ? "Set nickname" : "Edit group"}
                  className={`${btn} min-w-0 max-w-full justify-start font-medium`}
                >
                  <span className="truncate">{conversationLabel(selected, me, getDisplayName, groupNamesFromMessages, stillHere)}</span>
                  <span className="text-[var(--muted)]">
                    <Icon name="chatPencil" size={14} />
                  </span>
                </button>
              </div>
              <IconButton icon="chatSearch" label="Search" onClick={() => (searchOpen ? closeSearch() : openSearch())} />
              {selected.type === "group" && !selectedInactive && (
                <IconButton icon="chatMembers" label="Members" onClick={() => setMembersOpen(true)} />
              )}
              {!inCall && !selectedInactive && (
                <button
                  type="button"
                  onClick={handleStartCall}
                  aria-label={ongoingCall ? "Join call" : "Call"}
                  title={ongoingCall ? "Join call" : "Call"}
                  className={`${btnPrimary} flex-shrink-0 h-9 w-9 p-0 touch:h-10 touch:w-10`}
                >
                  <span className={ongoingCall ? "animate-pulse" : ""}><Icon name="callStart" size={18} /></span>
                </button>
              )}
            </div>

            {searchOpen && <ChatSearch items={searchItems} listRef={messagesListRef} onClose={closeSearch} />}

            {banners}

            {selected.type === "dm" && <MemberNotice keyHash={selected.otherKeyHash} getMember={getMember} isRemoved={isRemoved} getDisplayName={getDisplayName} />}

            {/* Message list */}
            <ul
              ref={messagesListRef}
              onScroll={handleMessagesScroll}
              // At the bottom already, a scroll down (wheel, or a swipe up on a phone) still counts as "seen": it clears
              // the "New" line even with nothing further to scroll.
              onWheel={(e) => e.deltaY > 0 && pushedPastBottom()}
              onTouchStart={(e) => (swipeFrom.current = e.touches[0]?.clientY ?? null)}
              onTouchMove={(e) => {
                const y = e.touches[0]?.clientY;
                if (swipeFrom.current !== null && y !== undefined && swipeFrom.current - y > 24) {
                  swipeFrom.current = null;
                  pushedPastBottom();
                }
              }}
              className="flex-1 overflow-auto px-3 py-2 flex flex-col"
              // Scrolling past either end bounces this list only: passed on to the page, it moved the whole screen while
              // the keyboard was up.
              style={{ overflowAnchor: "none", overscrollBehavior: "contain" }}
            >
              {/* Pushes a short chat to the bottom, so new messages push older ones up. */}
              <li aria-hidden className="mt-auto" />
              {filteredMessages.length === 0 && (
                <li className="py-8 text-sm text-center text-[var(--muted)]">No messages yet.</li>
              )}
              {/* Each message, after the "New" line if it's the first unread one. */}
              {filteredMessages.map((m, i) => [m.messageId === showNewLineAt && <NewLine key="new-line" />, (() => {
                const prev = i > 0 ? filteredMessages[i - 1] : undefined;

                // System messages: call events and group renames
                if (m.type === "call_event") {
                  return (
                    <li key={i} className="text-xs text-center text-[var(--muted)] py-2 italic">
                      {m.event === "started"
                        ? `${senderName(m.senderKeyHash)} started a call · ${formatMsgTime(m.sentAt)}`
                        : `Call ended · ${formatMsgTime(m.sentAt)}`}
                    </li>
                  );
                }

                const groupLine = (r: typeof m & { type: "group_rename" }) => {
                  const was = filteredMessages.slice(0, i).reverse().find((x) => x.type === "group_rename" && x.newName) as (typeof r) | undefined;
                  const renamed = !was || was.newName !== r.newName;
                  const pic = r.icon === undefined ? null : r.icon ? "changed the group picture" : "removed the group picture";
                  const parts = [renamed ? `renamed the group to ${r.newName}` : null, pic].filter(Boolean);
                  return `${senderName(r.senderKeyHash)} ${parts.length ? parts.join(" and ") : `renamed the group to ${r.newName}`}`;
                };
                if (m.type === "group_rename") {
                  return (
                    <li key={i} className="text-xs text-center text-[var(--muted)] py-2 italic">
                      {groupLine(m)}
                    </li>
                  );
                }

                if (m.type === "group_members") {
                  const who = (k: string) => (k === me ? "you" : getDisplayName(k) || k.slice(0, 8));
                  const removed = (m.remove ?? []).filter((k) => k !== m.senderKeyHash);
                  const parts = [
                    m.add?.length ? `added ${m.add.map(who).join(", ")}` : "",
                    removed.length ? `removed ${removed.map(who).join(", ")}` : "",
                    m.remove?.includes(m.senderKeyHash) ? "left" : "",
                  ].filter(Boolean);
                  return (
                    <li key={i} className={`text-xs text-center text-[var(--muted)] py-2 italic ${m.outbox?.status === "sending" ? "opacity-50" : ""}`}>
                      {senderName(m.senderKeyHash)} {parts.join(" and ")}
                      {m.outbox?.status === "failed" && (
                        <span className="flex items-center justify-center gap-1.5 mt-1 not-italic text-red-500">
                          Not sent
                          <IconButton icon="refresh" label="Retry sending" onClick={() => retrySend(m.outbox!.id)} />
                          <IconButton icon="close" label="Cancel sending" onClick={() => cancelSend(m.outbox!.id)} />
                        </span>
                      )}
                    </li>
                  );
                }

                // Regular message
                const grouped = isGroupedWithPrev(m, prev);
                // Deleted for everyone: a one-line placeholder where it was, so the chat doesn't jump.
                if (actions.deleted.has(m.messageId)) {
                  return (
                    <li key={i} data-mid={m.messageId} className={grouped ? "mt-0.5" : "mt-3"}>
                      {!grouped && (
                        <div className="flex items-baseline gap-2 mb-0.5">
                          <span className="text-xs font-semibold text-[var(--text)]">{senderName(m.senderKeyHash)}</span>
                          <span className="text-xs text-[var(--muted)]">{formatMsgTime(m.sentAt)}</span>
                        </div>
                      )}
                      <div className="text-sm italic text-[var(--muted)]">Message deleted</div>
                    </li>
                  );
                }
                const forMe = mentionsMeNow(m);
                const canReact = !m.outbox;
                const mine = m.senderKeyHash === me;
                const edit = actions.edits.get(m.messageId);
                const quote = replyTarget(m, messagesById, me);
                const endHold = () => {
                  if (holdTimer.current) clearTimeout(holdTimer.current);
                  setPressing(null);
                };
                const tool = "h-7 w-7 flex items-center justify-center rounded hover:bg-white/10";
                return (
                  <li
                    key={i}
                    data-mid={m.messageId}
                    // Room on the left for the sender's picture (on the group's first message), so a group's lines align.
                    className={`group relative rounded transition-colors duration-500 ${grouped ? "mt-0.5" : "mt-3"} ${forMe ? "border-l-2 border-amber-400 bg-amber-500/5 pl-12 md:pl-11 -ml-2" : "pl-10 md:pl-9"} ${flash === m.messageId ? "![background-color:color-mix(in_srgb,var(--accent)_20%,transparent)]" : ""} ${pressing === m.messageId || sheetFor === m.messageId ? "!bg-[var(--border)] !duration-100" : ""}`}
                    // Phones: press and hold for reactions and Copy (no text selection).
                    onPointerDown={(e) => {
                      // Only one finger on the message itself: not a pinch in the photo viewer (it's drawn elsewhere on the
                      // page, but React still passes its touches up to here).
                      if (!canReact || e.pointerType === "mouse" || !e.isPrimary || !e.currentTarget.contains(e.target as Node)) return;
                      if ((e.target as HTMLElement).closest("button, a, video, audio")) return;
                      endHold();
                      setPressing(m.messageId);
                      holdStart.current = { x: e.clientX, y: e.clientY };
                      holdTimer.current = setTimeout(() => {
                        // The keyboard goes down for the sheet.
                        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
                        setSheetFor(m.messageId);
                      }, 450);
                    }}
                    onPointerMove={(e) => (Math.abs(e.clientX - holdStart.current.x) > 8 || Math.abs(e.clientY - holdStart.current.y) > 8) && endHold()}
                    onPointerUp={(e) => {
                      endHold();
                      if (!canReact || e.pointerType === "mouse" || sheetFor || !e.isPrimary || !e.currentTarget.contains(e.target as Node)) return;
                      if ((e.target as HTMLElement).closest("button, a, video, audio")) return;
                      const now = Date.now();
                      if (lastTap.current?.id === m.messageId && now - lastTap.current.at < 300) {
                        lastTap.current = null;
                        likeMessage(m.messageId);
                      } else lastTap.current = { id: m.messageId, at: now };
                    }}
                    onPointerCancel={endHold}
                    // No double-tap zoom on a message: a double tap reacts.
                    style={{ touchAction: "manipulation" }}
                    onContextMenu={(e) => window.matchMedia("(pointer: coarse)").matches && e.preventDefault()}
                  >
                    {/* Desktop: react, reply, and for your own edit and delete, at the top right when hovering the message. */}
                    {canReact && (
                      <div
                        className={`absolute -top-3 right-1 z-10 items-center rounded border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] shadow touch:!hidden ${
                          reactPicker?.id === m.messageId ? "flex" : "hidden group-hover:flex group-focus-within:flex"
                        }`}
                      >
                        <button
                          type="button"
                          aria-label="Add reaction"
                          title="Add reaction"
                          onClick={(e) => setReactPicker({ id: m.messageId, anchor: e.currentTarget.getBoundingClientRect() })}
                          className={tool}
                        >
                          <Icon name="chatReact" />
                        </button>
                        <button type="button" aria-label="Reply" title="Reply" onClick={() => startReply(m)} className={tool}>
                          <Icon name="chatReply" />
                        </button>
                        {mine && m.type === "text" && (
                          <button type="button" aria-label="Edit" title="Edit" onClick={() => startEdit(m)} className={tool}>
                            <Icon name="chatPencil" />
                          </button>
                        )}
                        {mine && (
                          <button type="button" aria-label="Delete" title="Delete" onClick={() => deleteMessage(m)} className={`${tool} text-red-400`}>
                            <Icon name="trash" />
                          </button>
                        )}
                      </div>
                    )}
                    {!grouped && (
                      <Avatar
                        keyHash={m.senderKeyHash}
                        name={getDisplayName(m.senderKeyHash)}
                        className={`absolute top-0.5 ${forMe ? "left-1.5" : "left-0"} h-8 w-8 md:h-7 md:w-7 text-sm`}
                      />
                    )}
                    {!grouped && (
                      <div className="flex items-baseline gap-2 mb-0.5">
                        <span className="text-xs font-semibold text-[var(--text)]">{senderName(m.senderKeyHash)}</span>
                        <span className="text-xs text-[var(--muted)]">{formatMsgTime(m.sentAt)}</span>
                      </div>
                    )}
                    {quote === "missing" && (
                      <div className="mb-0.5 border-l-2 border-[var(--border)] pl-2 text-xs italic text-[var(--muted)]">Original message not here</div>
                    )}
                    {quote && quote !== "missing" && (
                      <button
                        type="button"
                        aria-label="Go to original message"
                        title="Go to original message"
                        onClick={() => jumpTo(quote.messageId)}
                        className="mb-0.5 flex max-w-full items-baseline gap-1.5 border-l-2 border-[var(--border)] pl-2 text-left text-xs text-[var(--muted)] hover:text-[var(--text)]"
                      >
                        <span className="shrink-0 font-semibold">{senderName(quote.senderKeyHash)}</span>
                        {actions.deleted.has(quote.messageId) ? <span className="italic">Message deleted</span> : <span className="min-w-0 truncate">{snippet(quote)}</span>}
                      </button>
                    )}
                    <div className={`text-sm ${m.outbox?.status === "sending" ? "opacity-50" : ""}`}>
                      {m.type === "text" && (
                        <MessageText
                          body={edit?.body ?? m.body}
                          myKeyHash={me}
                          nameFor={nameFor}
                          inGroup={!!m.groupMemberKeyHashes}
                          fromMe={m.senderKeyHash === me}
                        />
                      )}
                      {edit && (
                        <span className="ml-1 text-[11px] text-[var(--muted)]" title={`Edited ${formatMsgTime(edit.at)}`}>
                          (edited)
                        </span>
                      )}
                      {m.type === "file" && (
                        <ChatFile
                          name={safeFilename(m.filename || "file")}
                          size={typeof m.fileSize === "number" ? formatSize(m.fileSize) : null}
                          body={m.body}
                          removed={m.removed}
                          onDownload={() => downloadFile(m.body, m.filename || "download")}
                          onDoubleTap={m.outbox ? undefined : () => likeMessage(m.messageId)}
                        />
                      )}
                      {m.type === "contact" && (
                        <span className="inline-flex items-center gap-2 max-w-full rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1">
                          <Icon name="chatContact" />
                          <span className="truncate">{m.name || "Contact"}</span>
                        </span>
                      )}
                      {m.type === "plugin" && (
                        <PluginMessage
                          type={m.pluginType}
                          data={m.data}
                          fallback={m.fallback}
                          mine={m.senderKeyHash === me}
                          sender={nameFor(m.senderKeyHash)}
                        />
                      )}
                    </div>
                    <ReactionChips
                      reactions={reactions.get(m.messageId) ?? []}
                      me={me}
                      nameFor={nameFor}
                      onToggle={(emoji) => toggleReaction(m.messageId, emoji)}
                    />
                    {m.outbox?.status === "failed" && (
                      <div className="flex items-center gap-1.5 mt-1 text-xs text-red-500">
                        Not sent
                        <IconButton icon="refresh" label="Retry sending" onClick={() => retrySend(m.outbox!.id)} />
                        <IconButton icon="close" label="Cancel sending" onClick={() => cancelSend(m.outbox!.id)} />
                      </div>
                    )}
                  </li>
                );
              })()])}
            </ul>

            {/* Scrolled up: back to the newest, with how many came in since. Pinned just above the message box. */}
            {(far || newBelow > 0) && (
              <div className="relative h-0">
                <button
                  type="button"
                  aria-label="Jump to newest"
                  title="Jump to newest"
                  onClick={() => {
                    const list = messagesListRef.current;
                    list?.scrollTo({ top: list.scrollHeight, behavior: "smooth" });
                  }}
                  className="absolute right-3 bottom-3 z-10 h-10 w-10 rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] shadow-lg flex items-center justify-center"
                >
                  <Icon name="chatToBottom" size={18} />
                  {newBelow > 0 && (
                    <span
                      className="absolute -top-1.5 -right-1.5 min-w-5 h-5 px-1 rounded-full bg-[var(--accent)] text-on-accent text-[11px] font-semibold leading-5 text-center"
                      aria-label={`${newBelow} new`}
                    >
                      {newBelow > 99 ? "99+" : newBelow}
                    </span>
                  )}
                </button>
              </div>
            )}

            {/* Compose bar — bottom padding respects iOS home indicator unless keyboard is up */}
            <div
              className={`px-2 pt-2 border-t border-[var(--border)] flex-col gap-2 ${selectedInactive ? "hidden" : "flex"}`}
              style={keyboardVisible ? { paddingBottom: "0.5rem" } : safeBottom}
            >
              {pendingFiles.length > 0 && (
                <div className="flex flex-wrap gap-1.5 text-xs text-[var(--muted)]">
                  {pendingFiles.map((f, idx) => (
                    <span key={idx} className="inline-flex items-center gap-1.5 max-w-full pl-2 pr-1 py-0.5 rounded bg-[var(--border)]">
                      <span className="min-w-0 truncate">{f.name}</span>
                      <IconButton
                        icon="close"
                        label={`Remove ${f.name}`}
                        onClick={() => setPendingFiles((prev) => prev.filter((_, j) => j !== idx))}
                      />
                    </span>
                  ))}
                </div>
              )}
              {(replyingTo || editingId) && (() => {
                const t = filteredMessages.find((x) => x.messageId === (editingId ?? replyingTo));
                return (
                  <div className="flex items-center gap-2 border-l-2 border-[var(--accent)] pl-2 text-xs">
                    <span className="text-[var(--muted)]">
                      <Icon name={editingId ? "chatPencil" : "chatReply"} size={14} />
                    </span>
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-semibold">{editingId ? "Editing message" : `Replying to ${t ? senderName(t.senderKeyHash) : "message"}`}</span>
                      {!editingId && t && <span className="ml-1.5 text-[var(--muted)]">{snippet(t)}</span>}
                    </span>
                    <IconButton icon="close" label={editingId ? "Cancel editing" : "Cancel reply"} onClick={cancelCompose} />
                  </div>
                );
              })()}
              <MentionPicker candidates={mentionCandidates} active={mentionActive} onPick={pickMention} />
              {voice.recording && <RecordingBar voice={voice} />}
              {/* Hidden, not removed, while recording: the message box keeps its draft and its place. */}
              <div className={`items-end gap-2 ${voice.recording ? "hidden" : "flex"}`}>
                <AttachButton touch={touchKeyboard} onFiles={addFiles} />
                <textarea
                  ref={composerRef}
                  rows={1}
                  enterKeyHint={touchKeyboard ? "enter" : "send"}
                  value={input}
                  onChange={(e) => {
                    setInput(e.target.value);
                    setMentionQuery(activeMentionQuery(e.target.value, e.target.selectionStart ?? e.target.value.length));
                    setMentionActive(0);
                  }}
                  onKeyDown={(e) => {
                    if (mentionCandidates.length > 0) {
                      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                        e.preventDefault();
                        const n = mentionCandidates.length;
                        setMentionActive((a) => (a + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
                        return;
                      }
                      if (e.key === "Enter" || e.key === "Tab") {
                        e.preventDefault();
                        pickMention(mentionCandidates[Math.min(mentionActive, mentionCandidates.length - 1)]);
                        return;
                      }
                      if (e.key === "Escape") {
                        setMentionQuery(null);
                        return;
                      }
                    }
                    if (e.key === "Escape" && (replyingTo || editingId)) {
                      e.preventDefault();
                      cancelCompose();
                      return;
                    }
                    if (e.key === "Enter" && !e.shiftKey && !window.matchMedia("(pointer: coarse)").matches && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      handleSend();
                    }
                  }}
                  // Pasted photos and files are attached (not their names pasted as text).
                  onPaste={(e) => {
                    const files = Array.from(e.clipboardData?.files ?? []);
                    // Text wins: Word and Excel put a picture of the copied text on the clipboard too.
                    if (!files.length || e.clipboardData.getData("text/plain").trim()) return;
                    e.preventDefault();
                    addFiles(files);
                  }}
                  onBlur={() => setMentionQuery(null)}
                  // Focus it ourselves without scrolling it into view: iOS's own scroll on focus is what made the
                  // screen overshoot and flick back (the layout moves above the keyboard by itself).
                  onTouchEnd={(e) => {
                    if (document.activeElement === e.currentTarget) return;
                    e.preventDefault();
                    e.currentTarget.focus({ preventScroll: true });
                  }}
                  placeholder={selected ? `Message ${conversationLabel(selected, me, getDisplayName, groupNamesFromMessages, stillHere)}` : "Message"}
                  className="flex-1 min-w-0 px-3 py-2 touch:min-h-10 resize-none block rounded bg-[var(--surface)] border border-[var(--border)] text-[var(--text)] placeholder-[var(--muted)]"
                />
                {/* Nothing to send yet: record a voice message instead. */}
                {canSend ? (
                  <button
                    type="button"
                    onClick={() => handleSend()}
                    // Keep the focus (and the keyboard) in the message box: pressing the button would otherwise take it.
                    onMouseDown={(e) => e.preventDefault()}
                    onTouchEnd={(e) => {
                      e.preventDefault();
                      handleSend();
                    }}
                    aria-label="Send"
                    title="Send"
                    className={`${btnPrimary} flex-shrink-0 h-[42px] w-[42px] p-0`}
                  >
                    <Icon name="chatSend" size={18} />
                  </button>
                ) : (
                  <MicButton voice={voice} />
                )}
              </div>
              {voice.error && (
                <p role="alert" className="text-xs text-red-500 px-1">
                  {voice.error}
                </p>
              )}
            </div>
          </>
        ) : (
          /* Empty state — only visible on desktop when no chat is selected */
          <>
            {banners}
            <div className="flex-1 flex items-center justify-center text-[var(--muted)] text-sm">
              Select a chat or create a group
            </div>
          </>
        )}
      </div>

      {/* ── Modals ─────────────────────────────────────────────────────────── */}

      {settingsOpen && (
        <SettingsModal
          onClose={() => setSettingsOpen(false)}
          storage={storage}
          conversations={conversations.map((c) => ({ conv: c, label: conversationLabel(c, me, getDisplayName, groupNamesFromMessages, stillHere) }))}
        />
      )}

      {newGroupOpen && (
        <Modal title="New group" onClose={closeNewGroup} closeLabel={null} compact>
          {newGroupCandidates.length === 0 ? (
            <p className="text-sm text-[var(--muted)]">No one else here yet.</p>
          ) : (
            <form
              id="new-group"
              className="flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                handleCreateGroup();
              }}
            >
              <input
                type="text"
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                placeholder="Group name (optional)"
                aria-label="Group name"
                className={field}
              />
              <ScrollList>
                {newGroupCandidates.map((c) => (
                  <li key={c.keyHash}>
                    <label className="flex items-center gap-3 cursor-pointer pl-3 pr-2 py-1.5 touch:py-2.5">
                      <input
                        type="checkbox"
                        className="w-4 h-4"
                        checked={newGroupSelected.has(c.keyHash)}
                        onChange={(e) => {
                          setNewGroupSelected((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(c.keyHash);
                            else next.delete(c.keyHash);
                            return next;
                          });
                        }}
                      />
                      <span className="text-sm truncate">{getDisplayName(c.keyHash) || c.keyHash.slice(0, 8)}</span>
                    </label>
                  </li>
                ))}
              </ScrollList>
            </form>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={closeNewGroup} className={btn}>
              Cancel
            </button>
            <button type="submit" form="new-group" disabled={newGroupSelected.size === 0} className={btnPrimary}>
              Create
            </button>
          </div>
        </Modal>
      )}

      {reactPicker && (
        <ReactionPopover anchor={reactPicker.anchor} onPick={(e) => toggleReaction(reactPicker.id, e)} onClose={closePicker} />
      )}
      {sheetFor && (() => {
        const m = filteredMessages.find((x) => x.messageId === sheetFor);
        if (!m || actions.deleted.has(m.messageId)) return null;
        const mine = m.senderKeyHash === me;
        const more: SheetAction[] = [
          { label: "Reply", icon: "chatReply", onClick: () => startReply(m) },
          ...(mine && m.type === "text" ? [{ label: "Edit", icon: "chatPencil" as const, onClick: () => startEdit(m) }] : []),
          ...(mine ? [{ label: "Delete", icon: "trash" as const, danger: true, onClick: () => deleteMessage(m) }] : []),
        ];
        return (
          <MessageSheet
            onReact={(e) => toggleReaction(m.messageId, e)}
            copyText={m.type === "text" ? plainText(shownBody(m)) : null}
            actions={more}
            onClose={closeSheet}
          />
        );
      })()}

      {membersOpen && selected?.type === "group" && identity && (
        <GroupMembers
          conv={selected}
          me={me}
          people={newGroupCandidates.map((c) => c.keyHash).filter(stillHere)}
          nameFor={nameFor}
          stillHere={stillHere}
          onChange={changeMembers}
          onLeave={() => {
            changeMembers({ remove: [me] });
            closeMembers();
            setSelected(null);
            setSidebarVisible(true);
          }}
          onClose={closeMembers}
        />
      )}
      {displayNameModal && (
        <Modal title="Set nickname" onClose={closeNickname} closeLabel={null} compact>
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!displayNameSaving) saveNickname();
            }}
          >
            <p className="text-xs text-[var(--muted)]">Only visible to you.</p>
            <input
              type="text"
              value={displayNameValue}
              onChange={(e) => { setDisplayNameValue(e.target.value); setDisplayNameSaveError(null); }}
              placeholder="Name"
              aria-label="Nickname"
              className={field}
            />
            {displayNameSaveError && <p className="text-sm text-red-500">{displayNameSaveError}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" disabled={displayNameSaving} onClick={closeNickname} className={btn}>
                Cancel
              </button>
              <button type="submit" disabled={displayNameSaving} className={btnPrimary}>
                {displayNameSaving ? "Saving…" : "Save"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {groupRenameModal && groupRenameModal.type === "group" && (
        <Modal title="Edit group" onClose={closeGroupRename} closeLabel={null} compact>
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              saveGroupRename();
            }}
          >
            {(() => {
              const shown = groupIconValue ?? groupIcons.get(conversationId(groupRenameModal, me));
              return (
                <div className="flex items-center gap-3">
                  <label className="relative cursor-pointer" aria-label="Choose group picture" title="Choose group picture">
                    <GroupIcon src={shown || undefined} className="h-14 w-14" size={26} />
                    {/* The same pen as on your own picture: tap to change it. */}
                    <span className="absolute -bottom-0.5 -right-0.5 flex h-6 w-6 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)]">
                      <Icon name="chatPencil" size={12} />
                    </span>
                    <input
                      type="file"
                      accept="image/*"
                      aria-label="Group picture file"
                      className="sr-only"
                      onChange={async (e) => {
                        const f = e.target.files?.[0];
                        e.target.value = "";
                        if (!f) return;
                        setGroupIconError(null);
                        try {
                          setGroupIconValue(await encodeAvatar(f));
                        } catch {
                          setGroupIconError("Couldn't read that image");
                        }
                      }}
                    />
                  </label>
                  {shown && <IconButton icon="trash" label="Remove group picture" danger onClick={() => setGroupIconValue("")} />}
                  {groupIconError && <span className="text-xs text-red-500">{groupIconError}</span>}
                </div>
              );
            })()}
            <input
              type="text"
              value={groupRenameValue}
              onChange={(e) => setGroupRenameValue(e.target.value)}
              placeholder="Group name"
              aria-label="Group name"
              className={field}
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={closeGroupRename} className={btn}>
                Cancel
              </button>
              <button type="submit" className={btnPrimary}>
                Save
              </button>
            </div>
          </form>
        </Modal>
      )}
    </main>
  );
}

/** Where the unread messages start, as of opening the chat. */
function NewLine() {
  return (
    <li data-new-line role="separator" aria-label="New messages" className="mt-3 flex items-center gap-2 text-[11px] font-semibold uppercase text-red-400">
      <span className="h-px flex-1 bg-red-400/60" />
      New
    </li>
  );
}

/** A notice at the top of the chat panel, with a dismiss button. */
function Banner({ tone, onDismiss, children }: { tone: "amber" | "red"; onDismiss: () => void; children: React.ReactNode }) {
  const look =
    tone === "amber" ? "bg-amber-900/40 border-amber-600/50 text-amber-200" : "bg-red-900/40 border-red-600/50 text-red-200";
  return (
    <div className={`flex items-center justify-between gap-2 px-3 py-1.5 border-b text-sm ${look}`} role="alert">
      <span className="min-w-0">{children}</span>
      <IconButton icon="close" label="Dismiss" onClick={onDismiss} />
    </div>
  );
}

/** Key-change and removal notices for a DM, from the signed member directory. A key change can be closed, on this device. */
function MemberNotice({
  keyHash,
  getMember,
  isRemoved,
  getDisplayName,
}: {
  keyHash: string;
  getMember: (keyHash: string) => { replaces?: string; enrolledAt: number } | undefined;
  isRemoved: (keyHash: string) => boolean;
  getDisplayName: (keyHash: string) => string | undefined;
}) {
  const [closed, setClosed] = useState<string | null>(null);
  const member = getMember(keyHash);
  let text: string | null = null;
  let noticeId: string | null = null;
  if (!member && isRemoved(keyHash)) {
    text = "This member left, was removed, or got a new key. You can't message them here any more.";
  } else if (member?.replaces) {
    noticeId = keyNoticeId(keyHash, member.enrolledAt);
    if (closed === noticeId || keyNoticeSeen(noticeId)) return null;
    const old = getDisplayName(member.replaces) || member.replaces.slice(0, 8);
    text = `New key since ${new Date(member.enrolledAt).toLocaleDateString()}: the admin re-enrolled this member, replacing ${old}'s old key. Older messages are in that conversation.`;
  }
  if (!text) return null;
  return (
    <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs bg-amber-900/30 text-amber-200 border-b border-[var(--border)]">
      <span className="min-w-0">{text}</span>
      {noticeId && (
        <IconButton
          icon="close"
          label="Dismiss"
          onClick={() => {
            markKeyNoticeSeen(noticeId);
            setClosed(noticeId);
          }}
        />
      )}
    </div>
  );
}
