import React, { useState, useEffect, useRef } from 'react';
import { Send, Timer, Shield, Info, AlertTriangle, Clock, Camera, EyeOff, Lock, X } from 'lucide-react';
import { RoomData, Message } from '../types';
import { CameraCaptureModal } from './CameraCaptureModal';
import { EphemeralImageModal } from './EphemeralImageModal';
import { hapticTap } from '../lib/haptic';
import { announce } from '../lib/announcer';

function formatLifespan(seconds: number): string {
  if (!seconds || seconds <= 0) return 'Off';
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const remSecs = seconds % 60;
  return remSecs === 0 ? `${mins}m` : `${mins}m ${remSecs}s`;
}

interface ChatViewProps {
  roomData: RoomData;
  role: 'host' | 'guest';
  onSendMessage: (text: string, autoDestructSeconds?: number) => Promise<void>;
  onSendImage: (
    imageDataUrl: string,
    options: { autoDestructSeconds: number; viewOnce: boolean; caption?: string }
  ) => Promise<void>;
  onDestroyMessage: (messageId: string) => void;
  onSendTyping: (isTyping: boolean) => void;
  peerTyping: boolean;
  otherParticipantEndedNotice: string | null;
  onUpdateTimer: (seconds: number) => void;
  initialDraftMessage?: string;
  onClearDraftMessage?: () => void;
}

export const ChatView: React.FC<ChatViewProps> = ({
  roomData,
  role,
  onSendMessage,
  onSendImage,
  onDestroyMessage,
  onSendTyping,
  peerTyping,
  otherParticipantEndedNotice,
  onUpdateTimer,
  initialDraftMessage = '',
  onClearDraftMessage,
}) => {
  const [inputText, setInputText] = useState(initialDraftMessage);
  const [selectedTimer, setSelectedTimer] = useState<number>(roomData.autoDestructSeconds || 0);
  // Optional one-shot lifespan override for the next individual message (null = use session default)
  const [nextMessageLifespan, setNextMessageLifespan] = useState<number | null>(null);
  const [lifespanMenuAnchor, setLifespanMenuAnchor] = useState<'header' | 'composer' | null>(null);
  const [lifespanScope, setLifespanScope] = useState<'next' | 'all'>('next');
  const [customLifespanValue, setCustomLifespanValue] = useState<string>('10');
  const [customLifespanUnit, setCustomLifespanUnit] = useState<'s' | 'm'>('s');
  const [customLifespanError, setCustomLifespanError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [isCameraOpen, setIsCameraOpen] = useState(false);
  const [activeImageModal, setActiveImageModal] = useState<Message | null>(null);
  const [activeTimestampMessageId, setActiveTimestampMessageId] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const timestampTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Keep local default synced when the room-wide timer changes
  useEffect(() => {
    setSelectedTimer(roomData.autoDestructSeconds || 0);
  }, [roomData.autoDestructSeconds]);

  // Close lifespan popover on Escape
  useEffect(() => {
    if (!lifespanMenuAnchor) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLifespanMenuAnchor(null);
      }
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [lifespanMenuAnchor]);

  // Clear ephemeral timestamp timeout on unmount
  useEffect(() => {
    return () => {
      if (timestampTimeoutRef.current) {
        clearTimeout(timestampTimeoutRef.current);
      }
    };
  }, []);

  const handleToggleMessageTimestamp = (messageId: string) => {
    hapticTap();
    if (activeTimestampMessageId === messageId) {
      setActiveTimestampMessageId(null);
      if (timestampTimeoutRef.current) {
        clearTimeout(timestampTimeoutRef.current);
      }
    } else {
      setActiveTimestampMessageId(messageId);
      if (timestampTimeoutRef.current) {
        clearTimeout(timestampTimeoutRef.current);
      }
      // Ephemeral: softly auto-hide timestamp after 4.5 seconds to preserve minimalist view
      timestampTimeoutRef.current = setTimeout(() => {
        setActiveTimestampMessageId((current) => (current === messageId ? null : current));
      }, 4500);
    }
  };

  const isHost = role === 'host';
  const myEnded = isHost ? roomData.hostEnded : roomData.guestEnded;
  const otherEnded = isHost ? roomData.guestEnded : roomData.hostEnded;
  const otherName = isHost ? roomData.guestName || 'Guest' : roomData.hostName;

  // Effective lifespan applied to the next message sent
  const effectiveLifespan = nextMessageLifespan !== null ? nextMessageLifespan : selectedTimer;
  const isOneShotActive = nextMessageLifespan !== null;

  // Auto-resize if initialDraftMessage is present on mount
  useEffect(() => {
    if (initialDraftMessage && inputRef.current) {
      inputRef.current.style.height = 'auto';
      inputRef.current.style.height = `${Math.min(inputRef.current.scrollHeight, 128)}px`;
    }
  }, [initialDraftMessage]);

  // Periodic tick for self-destruct countdowns (250ms keeps short 5s timers snappy)
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(interval);
  }, []);

  // Auto-scroll to newest message
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [roomData.messages, peerTyping]);

  const applyLifespanSelection = (seconds: number, scopeOverride?: 'next' | 'all') => {
    const scope = scopeOverride || lifespanScope;
    setCustomLifespanError(null);
    if (scope === 'next') {
      setNextMessageLifespan(seconds);
      announce(
        seconds > 0
          ? `Next message ephemeral lifespan set to ${formatLifespan(seconds)}.`
          : 'Next message will stay for this session.',
        'polite'
      );
    } else {
      setNextMessageLifespan(null);
      setSelectedTimer(seconds);
      onUpdateTimer(seconds);
      announce(
        seconds > 0
          ? `Default ephemeral lifespan for all messages set to ${formatLifespan(seconds)}.`
          : 'Default ephemeral lifespan turned off.',
        'polite'
      );
    }
    setLifespanMenuAnchor(null);
  };

  const handleApplyCustomLifespan = (e?: React.SyntheticEvent) => {
    e?.preventDefault();
    const numeric = parseInt(customLifespanValue.trim(), 10);
    if (isNaN(numeric) || numeric < 1) {
      setCustomLifespanError('Enter at least 1.');
      return;
    }
    const seconds = customLifespanUnit === 'm' ? numeric * 60 : numeric;
    if (seconds > 3600) {
      setCustomLifespanError('Maximum lifespan is 60 minutes (3600s).');
      return;
    }
    applyLifespanSelection(seconds);
  };

  const handleSend = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!inputText.trim() || myEnded) return;

    const text = inputText;
    const lifespanForMessage = effectiveLifespan;
    setInputText('');
    setNextMessageLifespan(null); // Reset one-shot per-message lifespan after sending
    onClearDraftMessage?.();
    onSendTyping(false);

    await onSendMessage(text, lifespanForMessage);

    if (inputRef.current) {
      inputRef.current.style.height = 'auto';
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInputText(e.target.value);
    onSendTyping(e.target.value.length > 0);

    // Auto-resize textarea
    e.target.style.height = 'auto';
    e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`;
  };

  const lifespanPresets = [
    { label: 'Off', value: 0 },
    { label: '5s', value: 5 },
    { label: '15s', value: 15 },
    { label: '30s', value: 30 },
    { label: '1m', value: 60 },
    { label: '5m', value: 300 },
  ];

  const renderLifespanPopover = (position: 'top' | 'bottom') => (
    <>
      <div
        className="fixed inset-0 z-20"
        onClick={() => setLifespanMenuAnchor(null)}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-label="Configure ephemeral message lifespan"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            setLifespanMenuAnchor(null);
          }
        }}
        className={`absolute ${
          position === 'bottom' ? 'right-0 top-full mt-1.5' : 'left-0 bottom-full mb-2'
        } w-64 rounded-2xl bg-zinc-900 border border-zinc-700/90 shadow-2xl z-30 p-3 text-xs space-y-3 animate-fade-in`}
      >
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-semibold text-zinc-200 flex items-center gap-1.5">
            <Timer className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
            <span>Ephemeral Lifespan</span>
          </span>
          <button
            type="button"
            onClick={() => setLifespanMenuAnchor(null)}
            className="p-1 rounded-md text-zinc-400 hover:text-zinc-100 transition cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none"
            aria-label="Close ephemeral lifespan settings"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>

        {/* Scope Selector: Next individual message vs All messages */}
        <div
          role="radiogroup"
          aria-label="Lifespan scope"
          className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-zinc-950 border border-zinc-800"
        >
          <button
            type="button"
            role="radio"
            aria-checked={lifespanScope === 'next'}
            onClick={() => setLifespanScope('next')}
            className={`py-1.5 px-2 rounded-lg text-[11px] font-medium transition cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none ${
              lifespanScope === 'next'
                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-semibold'
                : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
            }`}
          >
            Next message
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={lifespanScope === 'all'}
            onClick={() => setLifespanScope('all')}
            className={`py-1.5 px-2 rounded-lg text-[11px] font-medium transition cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none ${
              lifespanScope === 'all'
                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-semibold'
                : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
            }`}
          >
            All messages
          </button>
        </div>

        {/* Preset Lifespan Grid */}
        <div className="space-y-1.5">
          <span className="text-[10px] uppercase tracking-wider font-mono text-zinc-500 block">
            Quick Presets
          </span>
          <div className="grid grid-cols-3 gap-1.5">
            {lifespanPresets.map((opt) => {
              const isSelected =
                lifespanScope === 'next'
                  ? effectiveLifespan === opt.value
                  : selectedTimer === opt.value && nextMessageLifespan === null;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => applyLifespanSelection(opt.value)}
                  className={`py-1.5 px-2 rounded-lg font-mono text-[11px] border transition cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none ${
                    isSelected
                      ? 'bg-amber-500/20 text-amber-300 border-amber-500/50 font-bold'
                      : 'bg-zinc-950/70 text-zinc-300 border-zinc-800 hover:bg-zinc-800 hover:text-white'
                  }`}
                  aria-pressed={isSelected}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Custom Ephemeral Lifespan Input */}
        <div className="space-y-1.5 pt-2 border-t border-zinc-800">
          <label
            htmlFor={`custom-lifespan-${position}`}
            className="text-[10px] uppercase tracking-wider font-mono text-zinc-500 block"
          >
            Custom Lifespan
          </label>
          <div className="flex items-center gap-1.5">
            <input
              id={`custom-lifespan-${position}`}
              type="number"
              min={1}
              max={customLifespanUnit === 'm' ? 60 : 3600}
              inputMode="numeric"
              value={customLifespanValue}
              onChange={(e) => {
                setCustomLifespanValue(e.target.value);
                setCustomLifespanError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.stopPropagation();
                  handleApplyCustomLifespan();
                }
              }}
              placeholder="10"
              aria-label="Custom lifespan amount"
              className="w-16 px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-700/80 text-zinc-100 font-mono text-xs focus:outline-none focus:border-emerald-500 focus-visible:ring-2 focus-visible:ring-emerald-400"
            />
            <div
              className="flex rounded-lg bg-zinc-950 border border-zinc-800 p-0.5"
              role="group"
              aria-label="Custom lifespan unit"
            >
              <button
                type="button"
                onClick={() => setCustomLifespanUnit('s')}
                className={`px-2 py-1 rounded-md text-[11px] font-mono transition cursor-pointer ${
                  customLifespanUnit === 's'
                    ? 'bg-zinc-800 text-emerald-300 font-semibold'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
                aria-pressed={customLifespanUnit === 's'}
              >
                sec
              </button>
              <button
                type="button"
                onClick={() => setCustomLifespanUnit('m')}
                className={`px-2 py-1 rounded-md text-[11px] font-mono transition cursor-pointer ${
                  customLifespanUnit === 'm'
                    ? 'bg-zinc-800 text-emerald-300 font-semibold'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
                aria-pressed={customLifespanUnit === 'm'}
              >
                min
              </button>
            </div>
            <button
              type="button"
              onClick={() => handleApplyCustomLifespan()}
              className="flex-1 py-1.5 px-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-bold text-[11px] transition cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-300 focus-visible:outline-none"
            >
              Set
            </button>
          </div>
          {customLifespanError && (
            <p role="alert" className="text-[10px] text-rose-400">
              {customLifespanError}
            </p>
          )}
        </div>

        <p className="text-[10px] text-zinc-500 leading-snug">
          {lifespanScope === 'next'
            ? 'Applies only to your next sent message, then automatically reverts to the room default.'
            : 'Applies to all new messages sent in this room until changed.'}
        </p>
      </div>
    </>
  );

  return (
    <div className="flex-1 flex flex-col w-full max-w-3xl mx-auto h-[calc(100dvh-60px)] min-h-0 bg-zinc-950">
      {/* Informational Sub-Header Bar */}
      <div className="px-3 sm:px-4 py-2 bg-zinc-900/60 border-b border-zinc-800/80 flex items-center justify-between text-xs text-zinc-400 gap-2">
        <div className="flex items-center gap-1.5 min-w-0" aria-label="Privacy guarantee: Zero logs, direct ephemeral room">
          <Shield className="w-3.5 h-3.5 text-emerald-400 flex-shrink-0" aria-hidden="true" />
          <span className="truncate">
            Zero logs • Direct ephemeral room
          </span>
        </div>

        {/* Ephemeral Lifespan Setting Trigger */}
        <div className="relative flex-shrink-0">
          <button
            type="button"
            onClick={() => {
              setLifespanScope('all');
              setLifespanMenuAnchor((prev) => (prev === 'header' ? null : 'header'));
            }}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium transition cursor-pointer border focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none ${
              effectiveLifespan > 0
                ? 'bg-amber-500/10 text-amber-300 border-amber-500/30 hover:bg-amber-500/20'
                : 'bg-zinc-800/80 text-zinc-400 border-zinc-700/60 hover:text-zinc-200'
            }`}
            aria-haspopup="dialog"
            aria-expanded={lifespanMenuAnchor === 'header'}
            aria-label={`Ephemeral message lifespan: ${formatLifespan(effectiveLifespan)}${
              isOneShotActive ? ' for next message only' : ''
            }. Press to customize.`}
          >
            <Timer className="w-3 h-3" aria-hidden="true" />
            <span>
              Lifespan: {formatLifespan(effectiveLifespan)}
              {isOneShotActive ? ' (next)' : ''}
            </span>
          </button>

          {lifespanMenuAnchor === 'header' && renderLifespanPopover('bottom')}
        </div>
      </div>

      {/* Notices regarding ended sides */}
      {otherEnded && (
        <div
          role="status"
          aria-live="polite"
          className="mx-3 sm:mx-4 mt-2 p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/25 text-amber-300 text-xs flex items-center gap-2"
        >
          <AlertTriangle className="w-4 h-4 flex-shrink-0 text-amber-400" aria-hidden="true" />
          <span>
            {otherName} has ended their side of the conversation. You can still see your side until you also end.
          </span>
        </div>
      )}

      {myEnded && (
        <div
          role="status"
          aria-live="polite"
          className="mx-3 sm:mx-4 mt-2 p-2.5 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-300 text-xs flex items-center gap-2"
        >
          <Info className="w-4 h-4 flex-shrink-0 text-zinc-400" aria-hidden="true" />
          <span>
            You've closed your side of this conversation. When {otherName} ends their side, all messages will be permanently destroyed.
          </span>
        </div>
      )}

      {/* Messages Scroll Area */}
      <div
        role="log"
        aria-label={`Conversation with ${otherName || 'participant'}`}
        aria-live="polite"
        aria-relevant="additions"
        tabIndex={0}
        className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-3 focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none rounded-xl"
      >
        {roomData.messages.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center p-6 text-zinc-500 space-y-2 select-none">
            <div className="w-10 h-10 rounded-2xl bg-zinc-900 border border-zinc-800 flex items-center justify-center text-zinc-600" aria-hidden="true">
              <Shield className="w-5 h-5" />
            </div>
            <p className="text-sm text-zinc-400 font-medium">Room open</p>
            <p className="text-xs text-zinc-500 max-w-xs">
              Messages and camera photos exist only in this session and vanish upon completion.
            </p>
            <div className="pt-2 text-[11px] text-zinc-500 max-w-xs space-y-1">
              <p>
                <span className="text-emerald-400/90 font-medium">Accessibility:</span> Tap any message for timestamps. Press <kbd className="px-1 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-zinc-400 font-mono text-[10px]">Alt+A</kbd> for shortcuts, <kbd className="px-1 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-zinc-400 font-mono text-[10px]">Alt+C</kbd> for high contrast.
              </p>
            </div>
          </div>
        ) : (
          roomData.messages.map((msg) => {
            const isMe = msg.sender === role;
            const remainingSeconds = msg.expiresAt
              ? Math.max(0, Math.ceil((msg.expiresAt - now) / 1000))
              : null;
            const isDissolving = remainingSeconds !== null && remainingSeconds <= 1;
            const timeStr = new Date(msg.createdAt).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            });
            const accessibleLabel = `${isMe ? 'You' : msg.senderName} at ${timeStr}: ${
              msg.messageType === 'image'
                ? `Photo${msg.text ? `, description: ${msg.text}` : ''}${msg.viewOnce ? ', view once' : ''}`
                : msg.text
            }${remainingSeconds !== null ? `. Dissolves in ${formatLifespan(remainingSeconds)}.` : ''}`;

            return (
              <article
                key={msg.id}
                tabIndex={0}
                aria-label={accessibleLabel}
                className={`flex flex-col ${isMe ? 'items-end animate-message-me' : 'items-start animate-message-peer'} space-y-1 focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none rounded-2xl p-1 transition-opacity duration-500 ${
                  isDissolving ? 'opacity-50' : 'opacity-100'
                }`}
              >
                {/* Sender Name & Countdown badge (if active) */}
                {(!isMe || remainingSeconds !== null) && (
                  <div className="flex items-center gap-1.5 px-1 text-[11px] text-zinc-500" aria-hidden="true">
                    {!isMe && (
                      <span className="font-medium text-zinc-400">
                        {msg.senderName}
                      </span>
                    )}
                    {remainingSeconds !== null && (
                      <span
                        className={`flex items-center gap-0.5 font-mono text-[10px] px-1.5 py-0.5 rounded border ${
                          isDissolving
                            ? 'text-rose-300 bg-rose-500/15 border-rose-500/35 animate-pulse'
                            : 'text-amber-400 bg-amber-500/10 border-amber-500/20'
                        }`}
                      >
                        <Clock className="w-2.5 h-2.5" />
                        {formatLifespan(remainingSeconds)}
                      </span>
                    )}
                  </div>
                )}

                {/* Message Bubble: Image vs Text */}
                {msg.messageType === 'image' && msg.imageData ? (
                  <div
                    className={`max-w-[85%] sm:max-w-[75%] p-2 rounded-2xl shadow-md space-y-1.5 ${
                      isMe
                        ? 'chat-bubble-me bg-emerald-950/80 border border-emerald-500/40 rounded-tr-xs'
                        : 'chat-bubble-peer bg-zinc-900 border border-zinc-700/70 rounded-tl-xs'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setActiveImageModal(msg)}
                      className="relative block rounded-xl overflow-hidden cursor-pointer group bg-black/60 max-w-sm text-left focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none"
                      aria-label={`Open photo view: ${msg.text || 'Encrypted ephemeral photo'}. ${msg.viewOnce ? 'Warning: View once photo.' : ''}`}
                    >
                      <img
                        src={msg.imageData}
                        alt={msg.text ? `Ephemeral photo: ${msg.text}` : 'Ephemeral photo sent in private room'}
                        className={`w-full max-h-64 sm:max-h-80 object-cover rounded-xl transition duration-200 group-hover:scale-[1.01] ${
                          msg.viewOnce && !isMe ? 'filter blur-sm hover:blur-none transition' : ''
                        }`}
                        onContextMenu={(e) => e.preventDefault()}
                      />

                      {/* Header overlay badge */}
                      <div className="absolute top-2 left-2 flex items-center gap-1.5" aria-hidden="true">
                        <span className="bg-black/75 backdrop-blur-md text-[10px] text-emerald-400 font-mono px-2 py-0.5 rounded-full flex items-center gap-1 border border-emerald-500/30">
                          <Lock className="w-2.5 h-2.5" />
                          <span>AES-256</span>
                        </span>
                        {msg.viewOnce && (
                          <span className="bg-amber-500/90 text-zinc-950 font-bold text-[10px] px-2 py-0.5 rounded-full flex items-center gap-1">
                            <EyeOff className="w-2.5 h-2.5" />
                            <span>View Once</span>
                          </span>
                        )}
                      </div>

                      {/* Hover action hint */}
                      <div className="absolute inset-0 bg-black/20 group-hover:bg-black/0 transition flex items-center justify-center pointer-events-none" aria-hidden="true">
                        <span className="bg-zinc-900/80 backdrop-blur-md border border-zinc-700 text-zinc-200 text-[11px] px-3 py-1 rounded-full opacity-0 group-hover:opacity-100 transition shadow">
                          Tap to view full photo
                        </span>
                      </div>
                    </button>

                    {msg.text ? (
                      <button
                        type="button"
                        onClick={() => handleToggleMessageTimestamp(msg.id)}
                        className="w-full text-left text-xs px-1 text-zinc-200 break-words leading-relaxed cursor-pointer hover:text-white transition"
                        aria-label="Tap to toggle photo timestamp"
                      >
                        <span className="sr-only">Photo description: </span>
                        {msg.text}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleToggleMessageTimestamp(msg.id)}
                        className="text-[10px] text-zinc-400 hover:text-zinc-300 px-1 py-0.5 flex items-center gap-1 cursor-pointer transition select-none"
                        aria-label="Tap to toggle photo timestamp"
                      >
                        <Clock className="w-2.5 h-2.5 opacity-60" aria-hidden="true" />
                        <span>Tap for time</span>
                      </button>
                    )}
                  </div>
                ) : (
                  <div
                    role="button"
                    tabIndex={0}
                    aria-expanded={activeTimestampMessageId === msg.id}
                    aria-label={`${isMe ? 'Your message' : `Message from ${msg.senderName}`}: ${msg.text}. Tap to toggle timestamp.`}
                    onClick={() => handleToggleMessageTimestamp(msg.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleToggleMessageTimestamp(msg.id);
                      }
                    }}
                    className={`max-w-[85%] sm:max-w-[75%] px-4 py-2.5 rounded-2xl text-sm break-words whitespace-pre-wrap leading-relaxed shadow-sm cursor-pointer select-none active:scale-[0.99] transition-all focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none ${
                      isMe
                        ? 'chat-bubble-me bg-emerald-600 text-white rounded-tr-xs hover:bg-emerald-500/95'
                        : 'chat-bubble-peer bg-zinc-800 text-zinc-100 rounded-tl-xs border border-zinc-700/60 hover:bg-zinc-750'
                    }`}
                  >
                    {msg.text}
                  </div>
                )}

                {/* Subtle Ephemeral Timestamp (Revealed only when user taps the bubble) */}
                {activeTimestampMessageId === msg.id && (
                  <div
                    role="status"
                    aria-live="polite"
                    className={`flex items-center gap-1.5 px-2 py-0.5 text-[11px] text-zinc-400 contrast-more:text-zinc-200 select-none animate-fade-in font-mono tracking-tight ${
                      isMe ? 'justify-end' : 'justify-start'
                    }`}
                  >
                    <Clock className="w-2.5 h-2.5 text-zinc-500 flex-shrink-0" aria-hidden="true" />
                    <span>{timeStr}</span>
                    {remainingSeconds !== null && (
                      <>
                        <span className="text-zinc-600" aria-hidden="true">•</span>
                        <span className="text-amber-400/90 font-sans text-[10px] bg-amber-500/10 px-1.5 py-0.5 rounded border border-amber-500/20">
                          dissolves in {formatLifespan(remainingSeconds)}
                        </span>
                      </>
                    )}
                  </div>
                )}
              </article>
            );
          })
        )}

        {/* Peer Typing Indicator */}
        {peerTyping && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 text-xs text-zinc-400 pl-2 animate-pulse"
          >
            <span className="flex gap-1" aria-hidden="true">
              <span className="w-1.5 h-1.5 rounded-full bg-zinc-400 animate-bounce" />
              <span className="w-1.5 h-1.5 rounded-full bg-zinc-400 animate-bounce [animation-delay:0.2s]" />
              <span className="w-1.5 h-1.5 rounded-full bg-zinc-400 animate-bounce [animation-delay:0.4s]" />
            </span>
            <span>{otherName} is typing...</span>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Keyboard-Aware Chat Composer */}
      <div className="p-2 sm:p-3 border-t border-zinc-800/80 bg-zinc-950 safe-bottom space-y-1.5">
        {/* Active per-message custom lifespan indicator strip */}
        {!myEnded && isOneShotActive && (
          <div className="flex items-center justify-between px-2.5 py-1 rounded-xl bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-300 animate-fade-in">
            <span className="flex items-center gap-1.5">
              <Timer className="w-3 h-3 flex-shrink-0" aria-hidden="true" />
              <span>
                {effectiveLifespan > 0
                  ? `Next message will auto-delete after ${formatLifespan(effectiveLifespan)}`
                  : 'Next message will stay for this session (lifespan off)'}
              </span>
            </span>
            <button
              type="button"
              onClick={() => {
                setNextMessageLifespan(null);
                announce('Cleared custom per-message lifespan override.', 'polite');
              }}
              className="text-amber-200 hover:text-white p-0.5 rounded cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none"
              aria-label="Clear custom lifespan for next message"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        {myEnded ? (
          <div className="text-center py-2 text-xs text-zinc-500" role="status">
            You ended your side. You cannot send new messages.
          </div>
        ) : (
          <form onSubmit={handleSend} className="flex items-end gap-2" role="search" aria-label="Message composer">
            {/* Camera Trigger Button */}
            <button
              type="button"
              onClick={() => setIsCameraOpen(true)}
              disabled={myEnded}
              className="h-10 w-10 flex items-center justify-center rounded-2xl bg-zinc-900 hover:bg-zinc-800 text-emerald-400 border border-zinc-800 hover:border-emerald-500/50 transition flex-shrink-0 active:scale-95 cursor-pointer disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none"
              title="Capture & send private ephemeral photo"
              aria-label="Capture and send private ephemeral photo with optional audio description"
            >
              <Camera className="w-4 h-4" aria-hidden="true" />
            </button>

            {/* Per-Message Ephemeral Lifespan Button */}
            <div className="relative flex-shrink-0">
              <button
                type="button"
                onClick={() => {
                  setLifespanScope('next');
                  setLifespanMenuAnchor((prev) => (prev === 'composer' ? null : 'composer'));
                }}
                disabled={myEnded}
                className={`h-10 min-w-[40px] px-2 flex items-center justify-center gap-1 rounded-2xl border transition active:scale-95 cursor-pointer disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none ${
                  effectiveLifespan > 0
                    ? 'bg-amber-500/15 border-amber-500/40 text-amber-300 hover:bg-amber-500/25'
                    : 'bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800'
                }`}
                title={`Set ephemeral lifespan for next message (Currently: ${formatLifespan(effectiveLifespan)})`}
                aria-haspopup="dialog"
                aria-expanded={lifespanMenuAnchor === 'composer'}
                aria-label={`Set ephemeral lifespan for individual message. Currently ${formatLifespan(effectiveLifespan)}.`}
              >
                <Timer className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
                {effectiveLifespan > 0 && (
                  <span className="font-mono text-[10px] font-bold">
                    {formatLifespan(effectiveLifespan)}
                  </span>
                )}
              </button>

              {lifespanMenuAnchor === 'composer' && renderLifespanPopover('top')}
            </div>

            <div className="flex-1 relative rounded-2xl bg-zinc-900 border border-zinc-800 focus-within:border-emerald-500/80 transition shadow-inner">
              <label htmlFor="chat-message-input" className="sr-only">
                Type your private message
              </label>
              <textarea
                id="chat-message-input"
                ref={inputRef}
                rows={1}
                value={inputText}
                onChange={handleInputChange}
                onKeyDown={handleKeyDown}
                placeholder={
                  effectiveLifespan > 0
                    ? `Message vanishes in ${formatLifespan(effectiveLifespan)}...`
                    : 'Type a private message...'
                }
                aria-describedby="chat-input-keyboard-hint"
                className="w-full px-3.5 py-2.5 text-sm text-zinc-100 placeholder-zinc-500 bg-transparent resize-none focus:outline-none max-h-32"
              />
              <span id="chat-input-keyboard-hint" className="sr-only">
                Press Enter to send message. Press Shift plus Enter for a new line.
              </span>
            </div>

            <button
              type="submit"
              disabled={!inputText.trim() || myEnded}
              className="h-10 w-10 flex items-center justify-center rounded-2xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-zinc-950 font-bold transition flex-shrink-0 active:scale-95 cursor-pointer shadow-md shadow-emerald-500/20 focus-visible:ring-2 focus-visible:ring-emerald-300 focus-visible:outline-none"
              title="Send Message (Enter)"
              aria-label="Send Message"
            >
              <Send className="w-4 h-4" aria-hidden="true" />
            </button>
          </form>
        )}
      </div>

      {/* Camera Capture Modal */}
      <CameraCaptureModal
        isOpen={isCameraOpen}
        onClose={() => setIsCameraOpen(false)}
        onCaptureAndSend={onSendImage}
        defaultDestructSeconds={effectiveLifespan > 0 ? effectiveLifespan : 30}
      />

      {/* Ephemeral Lightbox */}
      <EphemeralImageModal
        message={activeImageModal}
        onClose={() => setActiveImageModal(null)}
        onDestroyMessage={onDestroyMessage}
        role={role}
      />
    </div>
  );
};
