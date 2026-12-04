import { useState, useEffect, useRef, useCallback } from 'react';
import { Message, RoomData, RoomStatus, ConnectionState } from '../types';
import { getDerivedRoomKey, encryptText, decryptText } from '../lib/crypto';
import { announce } from '../lib/announcer';
import {
  PushAlertStatus,
  getInitialPushStatus,
  subscribeRoomToPush,
  showLocalKnockNotification,
} from '../lib/pushNotifications';
import {
  playDoorKnock,
  playDoorOpen,
  playMessageReceived,
  playMessageSent,
  playDestruct,
  playAlert,
} from '../lib/sound';
import {
  hapticKnock,
  hapticDoorOpen,
  hapticMessageReceived,
  hapticMessageSent,
  hapticDestruct,
} from '../lib/haptic';

async function decryptSingleMessage(msg: Message, key: CryptoKey | null): Promise<Message> {
  if (!key) return msg;
  try {
    let decryptedImageData = msg.imageData;
    let decryptedText = msg.text;

    if (msg.messageType === 'image' && msg.imageData && msg.isEncrypted !== false) {
      decryptedImageData = await decryptText(msg.imageData, key);
    }

    if (msg.text && msg.isEncrypted) {
      decryptedText = await decryptText(msg.text, key);
    }

    return {
      ...msg,
      imageData: decryptedImageData,
      text: decryptedText,
    };
  } catch {
    return msg;
  }
}

/**
 * Safely parse API responses, preventing "Unexpected token 'T'... is not valid JSON"
 * if the server returns HTML (e.g. 404, 502, proxy warmup, etc.)
 */
async function parseJsonResponse<T = any>(res: Response, fallbackErrMsg = 'Server error'): Promise<T> {
  const contentType = res.headers.get('content-type') || '';
  let data: any = null;

  if (contentType.includes('application/json')) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    if (data && (data.error || data.message)) {
      throw new Error(data.error || data.message);
    }
    const rawText = !data ? (await res.text().catch(() => '')).trim() : '';
    if (rawText.startsWith('<') || rawText.toLowerCase().includes('the page')) {
      throw new Error(`Unable to reach chat server (${res.status}). Please check your connection or reload.`);
    }
    throw new Error(rawText.slice(0, 100) || `${fallbackErrMsg} (HTTP ${res.status})`);
  }

  if (data === null) {
    try {
      const rawText = (await res.text()).trim();
      if (rawText.startsWith('<') || rawText.toLowerCase().includes('the page')) {
        throw new Error(`Unexpected response from server (HTTP ${res.status}).`);
      }
      throw new Error(`Invalid server response: ${rawText.slice(0, 60)}`);
    } catch (err: any) {
      throw new Error(err.message || 'Invalid server response.');
    }
  }

  return data as T;
}

export function useEphemeralRoom() {
  const [roomId, setRoomId] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [role, setRole] = useState<'host' | 'guest' | null>(null);
  const [roomData, setRoomData] = useState<RoomData | null>(null);
  const [status, setStatus] = useState<RoomStatus | 'IDLE'>('IDLE');
  const [guestKnocked, setGuestKnocked] = useState<{ guestName: string } | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected');
  const [error, setError] = useState<string | null>(null);
  const [knockDeclined, setKnockDeclined] = useState<boolean>(false);
  const [peerTyping, setPeerTyping] = useState<boolean>(false);
  const [bothEndedNotice, setBothEndedNotice] = useState<boolean>(false);
  const [otherParticipantEndedNotice, setOtherParticipantEndedNotice] = useState<string | null>(null);
  const [pushStatus, setPushStatus] = useState<PushAlertStatus>(() => getInitialPushStatus());
  const [pushMode, setPushMode] = useState<'push' | 'local' | null>(null);
  const [pushError, setPushError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<NodeJS.Timeout | null>(null);
  const typingTimerRef = useRef<NodeJS.Timeout | null>(null);
  const isExplicitlyLeavingRef = useRef<boolean>(false);
  const roomKeyRef = useRef<CryptoKey | null>(null);
  const destructedIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (roomId) {
      getDerivedRoomKey(roomId).then((key) => {
        roomKeyRef.current = key;
      });
    } else {
      roomKeyRef.current = null;
    }
  }, [roomId]);

  // Extract roomId from URL path (e.g. /chat/:roomId or ?room=:roomId)
  const extractRoomIdFromUrl = useCallback(() => {
    const pathname = window.location.pathname;
    const match = pathname.match(/\/chat\/([a-zA-Z0-9_-]+)/);
    if (match && match[1]) {
      return match[1];
    }
    const params = new URLSearchParams(window.location.search);
    const paramRoom = params.get('room');
    if (paramRoom) {
      return paramRoom;
    }
    return null;
  }, []);

  // Clear server-side HttpOnly session cookie (bearer token lives strictly in memory)
  const clearSession = useCallback(() => {
    fetch('/api/rooms/clear-session', {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-Requested-With': 'PrivaChat' },
    }).catch(() => {});
  }, []);

  // Connect WebSocket
  const connectWebSocket = useCallback((targetRoomId: string, targetToken: string, targetRole: 'host' | 'guest') => {
    if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
      return;
    }

    setConnectionState('connecting');

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws?roomId=${encodeURIComponent(targetRoomId)}&token=${encodeURIComponent(targetToken)}`;

    const socket = new WebSocket(wsUrl);
    wsRef.current = socket;

    socket.onopen = () => {
      setConnectionState('connected');
      setError(null);
    };

    socket.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);

        switch (data.type) {
          case 'INIT':
            if (data.room) {
              (async () => {
                const activeKey = roomKeyRef.current || (await getDerivedRoomKey(targetRoomId));
                roomKeyRef.current = activeKey;
                const decryptedMessages = await Promise.all(
                  data.room.messages.map((m: Message) => decryptSingleMessage(m, activeKey))
                );
                setRoomData({ ...data.room, messages: decryptedMessages });
                setStatus(data.room.status);
                if (data.room.status === 'GUEST_KNOCKED' && targetRole === 'host' && data.room.guestName) {
                  setGuestKnocked({ guestName: data.room.guestName });
                }
              })();
            }
            break;

          case 'GUEST_KNOCKED':
            if (targetRole === 'host') {
              playDoorKnock();
              hapticKnock();
              announce(`Knock on the door! ${data.guestName} wants to enter your private chat.`, 'assertive');
              setGuestKnocked({ guestName: data.guestName });
              setStatus('GUEST_KNOCKED');
              setRoomData((prev) => (prev ? { ...prev, guestName: data.guestName, status: 'GUEST_KNOCKED' } : null));
              showLocalKnockNotification(targetRoomId, data.guestName).catch(() => {});
            }
            break;

          case 'DOOR_OPENED':
            playDoorOpen();
            hapticDoorOpen();
            announce('The door was opened! You are now in the private chat.', 'assertive');
            setStatus('ACTIVE');
            setGuestKnocked(null);
            setKnockDeclined(false);
            if (data.room) {
              setRoomData(data.room);
            } else {
              setRoomData((prev) => (prev ? { ...prev, status: 'ACTIVE' } : null));
            }
            break;

          case 'KNOCK_DECLINED':
            if (targetRole === 'guest') {
              playAlert();
              announce('The door was not opened. The host chose to keep the door closed.', 'assertive');
              setKnockDeclined(true);
              setStatus('WAITING_FOR_GUEST');
            }
            break;

          case 'NEW_MESSAGE':
            (async () => {
              const activeKey = roomKeyRef.current || (await getDerivedRoomKey(targetRoomId));
              roomKeyRef.current = activeKey;
              const decrypted = await decryptSingleMessage(data.message, activeKey);

              if (decrypted.sender !== targetRole) {
                playMessageReceived();
                hapticMessageReceived();
                const contentText =
                  decrypted.messageType === 'image'
                    ? decrypted.text
                      ? `Photo with description: ${decrypted.text}`
                      : 'An encrypted temporary photo'
                    : decrypted.text;
                announce(`New message from ${decrypted.senderName}: ${contentText}`, 'polite');
              }

              setRoomData((prev) => {
                if (!prev) return null;
                // Guard against duplicate message id
                if (prev.messages.some((m) => m.id === decrypted.id)) {
                  return prev;
                }
                // If user has ended their side, hide incoming messages from other participant
                const myEnded = targetRole === 'host' ? prev.hostEnded : prev.guestEnded;
                if (myEnded && decrypted.sender !== targetRole) {
                  return prev;
                }
                return {
                  ...prev,
                  messages: [...prev.messages, decrypted],
                };
              });
            })();
            break;

          case 'MESSAGE_DESTRUCTED':
            if (data.messageId && !destructedIdsRef.current.has(data.messageId)) {
              destructedIdsRef.current.add(data.messageId);
              playDestruct();
              hapticDestruct();
              announce('An ephemeral message has dissolved and vanished permanently.', 'polite');
            }
            setRoomData((prev) => {
              if (!prev) return null;
              return {
                ...prev,
                messages: prev.messages.filter((m) => m.id !== data.messageId),
              };
            });
            break;

          case 'HISTORY_CLEARED':
            playDestruct();
            hapticDestruct();
            announce(
              `${data.clearedByName || 'Participant'} has cleared all message history.`,
              'assertive'
            );
            setRoomData((prev) => (prev ? { ...prev, messages: [] } : null));
            break;

          case 'PRESENCE_CHANGE':
            setRoomData((prev) => {
              if (!prev) return null;
              const isOtherNowConnected = targetRole === 'host' ? data.guestConnected : data.hostConnected;
              const wasOtherConnected = targetRole === 'host' ? prev.guestConnected : prev.hostConnected;
              if (isOtherNowConnected !== wasOtherConnected) {
                const partnerName = targetRole === 'host' ? (prev.guestName || 'Guest') : prev.hostName;
                announce(
                  isOtherNowConnected
                    ? `${partnerName} is now in the room.`
                    : `${partnerName} has disconnected from the room.`,
                  'polite'
                );
              }
              return {
                ...prev,
                hostConnected: data.hostConnected,
                guestConnected: data.guestConnected,
              };
            });
            break;

          case 'PARTICIPANT_ENDED':
            playAlert();
            announce(
              `${data.endedByName || 'The other participant'} has ended their side of the conversation.`,
              'assertive'
            );
            if (data.room) {
              setRoomData(data.room);
              setStatus(data.room.status);
            } else {
              setRoomData((prev) => {
                if (!prev) return null;
                const isHostEnded = data.endedBy === 'host' ? true : prev.hostEnded;
                const isGuestEnded = data.endedBy === 'guest' ? true : prev.guestEnded;
                return {
                  ...prev,
                  hostEnded: isHostEnded,
                  guestEnded: isGuestEnded,
                  status: 'ENDED',
                };
              });
            }
            if (data.endedBy !== targetRole) {
              setOtherParticipantEndedNotice(`${data.endedByName || 'The other participant'} has ended their side of the conversation.`);
            }
            break;

          case 'ROOM_DESTROYED':
            playDestruct();
            hapticDestruct();
            announce(
              'Both sides have ended. All messages and room records have been permanently destroyed.',
              'assertive'
            );
            isExplicitlyLeavingRef.current = true;
            clearSession();
            setBothEndedNotice(true);
            setStatus('DESTROYED');
            setRoomData(null);
            if (wsRef.current) {
              wsRef.current.close();
            }
            break;

          case 'SETTINGS_CHANGED':
            if (data.autoDestructSeconds > 0) {
              announce(`Auto-destruct timer set to ${data.autoDestructSeconds} seconds.`, 'polite');
            } else {
              announce('Auto-destruct timer turned off.', 'polite');
            }
            setRoomData((prev) => (prev ? { ...prev, autoDestructSeconds: data.autoDestructSeconds } : null));
            break;

          case 'USER_TYPING':
            if (data.sender !== targetRole) {
              setPeerTyping(data.isTyping);
              if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
              if (data.isTyping) {
                announce('The other person is typing...', 'polite');
                typingTimerRef.current = setTimeout(() => {
                  setPeerTyping(false);
                }, 3000);
              }
            }
            break;

          case 'ROOM_UPDATE':
            if (data.room) {
              setRoomData(data.room);
              setStatus(data.room.status);
            }
            break;
        }
      } catch (err) {
        // parsing error
      }
    };

    socket.onclose = (e) => {
      setConnectionState('disconnected');
      wsRef.current = null;

      // Auto-reconnect whenever not intentionally leaving and room still exists
      // (Note: mobile browsers often emit code 1000 when suspending backgrounded PWAs)
      if (!isExplicitlyLeavingRef.current && e.code !== 4004 && e.code !== 4003 && e.code !== 4001) {
        setConnectionState('reconnecting');
        if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = setTimeout(() => {
          connectWebSocket(targetRoomId, targetToken, targetRole);
        }, 2000);
      }
    };

    socket.onerror = () => {
      setConnectionState('disconnected');
    };
  }, [clearSession]);

  // Hydrate an authenticated room (used by initial load, active-room resume, and notification click)
  const hydrateAuthenticatedRoom = useCallback(
    async (
      targetRoomId: string,
      targetToken: string,
      targetRole: 'host' | 'guest',
      serverRoom: RoomData,
      updateUrl = false
    ) => {
      isExplicitlyLeavingRef.current = false;
      const key = await getDerivedRoomKey(targetRoomId);
      roomKeyRef.current = key;
      const decryptedMessages = await Promise.all(
        (serverRoom.messages || []).map((m: Message) => decryptSingleMessage(m, key))
      );

      setRoomId(targetRoomId);
      setToken(targetToken);
      setRole(targetRole);
      setRoomData({ ...serverRoom, messages: decryptedMessages });
      setStatus(serverRoom.status);
      setError(null);
      setBothEndedNotice(false);

      if (updateUrl && !window.location.pathname.includes(`/chat/${targetRoomId}`)) {
        window.history.replaceState({}, '', `/chat/${targetRoomId}`);
      }

      if (serverRoom.status === 'GUEST_KNOCKED' && targetRole === 'host' && serverRoom.guestName) {
        setGuestKnocked({ guestName: serverRoom.guestName });
        playDoorKnock();
        hapticKnock();
        announce(
          `Knock on the door! ${serverRoom.guestName} is waiting to enter your private chat.`,
          'assertive'
        );
      } else {
        setGuestKnocked(null);
      }

      connectWebSocket(targetRoomId, targetToken, targetRole);
    },
    [connectWebSocket]
  );

  // Load a specific room by ID (authenticating via HttpOnly cookie if host/guest, else public guest view)
  const loadRoomById = useCallback(
    async (targetRoomId: string) => {
      isExplicitlyLeavingRef.current = false;
      setRoomId(targetRoomId);
      setError(null);

      try {
        const res = await fetch(`/api/rooms/${encodeURIComponent(targetRoomId)}`, {
          credentials: 'include',
        });
        const data = await parseJsonResponse(res, 'Room query failed');

        if (!data.exists) {
          setError(data.error || 'This private room no longer exists.');
          setStatus('DESTROYED');
          return;
        }

        // Server recognized our signed HttpOnly session cookie for this room!
        if (data.room && data.role && data.token) {
          await hydrateAuthenticatedRoom(targetRoomId, data.token, data.role, data.room, true);
          return;
        }

        if (data.status === 'ENDED' || (data.hostEnded && data.guestEnded)) {
          setError('This private room has been closed.');
          setStatus('DESTROYED');
          return;
        }

        // Arrived via invitation link as a new guest
        setRole('guest');
        setToken(null);
        setStatus('WAITING_FOR_GUEST');
        setRoomData({
          id: targetRoomId,
          role: 'guest',
          hostName: data.hostName || 'Host',
          status: data.status,
          createdAt: Date.now(),
          hostConnected: false,
          guestConnected: false,
          hostEnded: false,
          guestEnded: false,
          messages: [],
          autoDestructSeconds: 0,
        });
      } catch (err: any) {
        setError(err.message || 'Unable to reach the private room server.');
        setStatus('DESTROYED');
      }
    },
    [hydrateAuthenticatedRoom]
  );

  // Initial check on mount: restore room from URL or resume host's active room from HttpOnly cookie
  useEffect(() => {
    let cancelled = false;
    const urlRoomId = extractRoomIdFromUrl();

    if (urlRoomId) {
      loadRoomById(urlRoomId);
    } else {
      // Reopened PWA at `/` (e.g., from Home Screen icon after leaving app):
      // check if this host/guest still has an active room open on the server
      fetch('/api/rooms/active', { credentials: 'include' })
        .then((res) => parseJsonResponse(res, 'Session check failed'))
        .then(async (data) => {
          if (cancelled) return;
          if (data.active && data.roomId && data.token && data.role && data.room) {
            await hydrateAuthenticatedRoom(data.roomId, data.token, data.role, data.room, true);
          }
        })
        .catch(() => {
          // Stay cleanly on landing page if offline or no active room
        });
    }

    return () => {
      cancelled = true;
      isExplicitlyLeavingRef.current = true;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (wsRef.current) {
        wsRef.current.close(1000, 'Component unmounted');
      }
    };
  }, [extractRoomIdFromUrl, loadRoomById, hydrateAuthenticatedRoom]);

  // Handle Service Worker postMessage when host taps a push notification while app is open
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;

    const handleServiceWorkerMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (msg && msg.type === 'OPEN_ROOM_FROM_NOTIFICATION' && typeof msg.roomId === 'string' && msg.roomId) {
        const targetRoomId = msg.roomId;
        if (!window.location.pathname.includes(`/chat/${targetRoomId}`)) {
          window.history.pushState({}, '', `/chat/${targetRoomId}`);
        }
        loadRoomById(targetRoomId);
      }
    };

    navigator.serviceWorker.addEventListener('message', handleServiceWorkerMessage);
    return () => {
      navigator.serviceWorker.removeEventListener('message', handleServiceWorkerMessage);
    };
  }, [loadRoomById]);

  // Silently re-attach push subscription if permission is already granted whenever host enters a room
  useEffect(() => {
    if (role !== 'host' || !roomId || !token) return;
    if (status !== 'WAITING_FOR_GUEST' && status !== 'GUEST_KNOCKED') return;

    let cancelled = false;
    subscribeRoomToPush(roomId, token, false).then((result) => {
      if (cancelled) return;
      setPushStatus(result.status);
      if (result.mode) setPushMode(result.mode);
    });

    return () => {
      cancelled = true;
    };
  }, [role, roomId, token, status]);

  // Explicit user action: Enable background doorbell push notifications
  const enableKnockNotifications = useCallback(async () => {
    if (!roomId || !token || role !== 'host') return;
    setPushStatus('enabling');
    setPushError(null);

    const result = await subscribeRoomToPush(roomId, token, true);
    setPushStatus(result.status);
    if (result.mode) setPushMode(result.mode);
    if (result.error) setPushError(result.error);

    if (result.status === 'enabled') {
      announce(
        'Doorbell alerts enabled! You can safely leave PrivaChat and tap the notification when your guest knocks.',
        'polite'
      );
    } else if (result.error) {
      announce(result.error, 'assertive');
    }
  }, [roomId, token, role]);

  // Periodic HTTP polling fallback + immediate foreground resync on visibilitychange / focus / online
  useEffect(() => {
    if (!roomId || !token || !role || status === 'DESTROYED' || status === 'IDLE') {
      return;
    }

    let isPolling = false;
    const syncRoom = async (force = false) => {
      if (isPolling) return;
      // Skip routine polling if WebSocket is open and not forced by foreground resume
      if (!force && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        return;
      }

      isPolling = true;
      try {
        const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}`, {
          credentials: 'include',
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await parseJsonResponse(res, 'Sync failed');
        if (!data.exists || !data.room) {
          isExplicitlyLeavingRef.current = true;
          clearSession();
          setBothEndedNotice(true);
          setStatus('DESTROYED');
          setRoomData(null);
          return;
        }

        const activeKey = roomKeyRef.current || (await getDerivedRoomKey(roomId));
        roomKeyRef.current = activeKey;
        const decryptedMessages = await Promise.all(
          data.room.messages.map((m: Message) => decryptSingleMessage(m, activeKey))
        );

        setRoomData({ ...data.room, messages: decryptedMessages });
        setStatus(data.room.status);

        if (data.room.status === 'GUEST_KNOCKED' && role === 'host' && data.room.guestName) {
          if (status !== 'GUEST_KNOCKED') {
            playDoorKnock();
            hapticKnock();
            announce(`Knock on the door! ${data.room.guestName} wants to enter your private chat.`, 'assertive');
            showLocalKnockNotification(roomId, data.room.guestName).catch(() => {});
          }
          setGuestKnocked({ guestName: data.room.guestName });
        } else if (data.room.status === 'ACTIVE') {
          if (status === 'GUEST_KNOCKED') {
            playDoorOpen();
            announce('The door was opened! You are now in the private chat.', 'assertive');
          }
          setGuestKnocked(null);
        }

        if (data.room.hostEnded && data.room.guestEnded) {
          playDestruct();
          announce('Both participants have left. Room destroyed.', 'assertive');
          isExplicitlyLeavingRef.current = true;
          clearSession();
          setBothEndedNotice(true);
          setStatus('DESTROYED');
          setRoomData(null);
        }
      } catch {
        // network hiccup while waking from sleep; retry next tick without destroying room
      } finally {
        isPolling = false;
      }
    };

    const handleResume = () => {
      if (document.visibilityState === 'hidden') return;
      isExplicitlyLeavingRef.current = false;
      syncRoom(true);
      if (!wsRef.current || wsRef.current.readyState === WebSocket.CLOSED || wsRef.current.readyState === WebSocket.CLOSING) {
        connectWebSocket(roomId, token, role);
      }
    };

    const interval = setInterval(() => syncRoom(false), 2500);
    document.addEventListener('visibilitychange', handleResume);
    window.addEventListener('focus', handleResume);
    window.addEventListener('pageshow', handleResume);
    window.addEventListener('online', handleResume);

    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleResume);
      window.removeEventListener('focus', handleResume);
      window.removeEventListener('pageshow', handleResume);
      window.removeEventListener('online', handleResume);
    };
  }, [roomId, token, role, status, clearSession, connectWebSocket]);

  // Automatic client-side ephemeral lifespan enforcement:
  // Schedules exact deletion from UI & state as soon as any message's expiresAt elapses
  useEffect(() => {
    if (!roomData || roomData.messages.length === 0) return;

    const expiringMessages = roomData.messages.filter(
      (m): m is Message & { expiresAt: number } => typeof m.expiresAt === 'number' && m.expiresAt > 0
    );
    if (expiringMessages.length === 0) return;

    const now = Date.now();
    const alreadyExpired = expiringMessages.filter((m) => m.expiresAt <= now);

    const purgeExpired = () => {
      const currentNow = Date.now();
      let newlyRemoved = false;
      setRoomData((prev) => {
        if (!prev) return null;
        const nextMessages = prev.messages.filter((m) => {
          if (typeof m.expiresAt === 'number' && m.expiresAt <= currentNow) {
            if (!destructedIdsRef.current.has(m.id)) {
              destructedIdsRef.current.add(m.id);
              newlyRemoved = true;
            }
            return false;
          }
          return true;
        });
        if (nextMessages.length === prev.messages.length) return prev;
        return { ...prev, messages: nextMessages };
      });
      if (newlyRemoved) {
        playDestruct();
        hapticDestruct();
        announce('An ephemeral message has dissolved and vanished permanently.', 'polite');
      }
    };

    if (alreadyExpired.length > 0) {
      purgeExpired();
      return;
    }

    const nextExpiry = Math.min(...expiringMessages.map((m) => m.expiresAt));
    const delayMs = Math.max(0, nextExpiry - now + 20);
    const timer = setTimeout(purgeExpired, delayMs);

    return () => clearTimeout(timer);
  }, [roomData?.messages]);

  // Action: Create Room (Host)
  const createRoom = async (hostName: string) => {
    setError(null);
    isExplicitlyLeavingRef.current = false;
    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'PrivaChat',
        },
        body: JSON.stringify({ hostName }),
      });

      const data = await parseJsonResponse(res, 'Failed to create private room');
      const newRoomId = data.roomId;
      const newHostToken = data.hostToken;

      setRoomId(newRoomId);
      setToken(newHostToken);
      setRole('host');
      setRoomData(data.room);
      setStatus('WAITING_FOR_GUEST');
      setPushError(null);

      announce('Private room created. Share your private link to invite someone.', 'polite');

      // Update URL silently
      window.history.pushState({}, '', `/chat/${newRoomId}`);

      connectWebSocket(newRoomId, newHostToken, 'host');
      return newRoomId;
    } catch (err: any) {
      setError(err.message || 'Error creating private room.');
      throw err;
    }
  };

  // Action: Guest knocks on door
  const knock = async (guestName: string) => {
    if (!roomId) return;
    setError(null);
    setKnockDeclined(false);
    isExplicitlyLeavingRef.current = false;

    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/knock`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'PrivaChat',
        },
        body: JSON.stringify({ guestName }),
      });

      const data = await parseJsonResponse(res, 'Failed to knock on the door');
      const newGuestToken = data.guestToken;

      setToken(newGuestToken);
      setRole('guest');
      setStatus('GUEST_KNOCKED');

      setRoomData((prev) => (prev ? { ...prev, guestName, status: 'GUEST_KNOCKED' } : null));

      playDoorKnock();
      announce('Knock sent. Waiting for the host to open the door.', 'polite');

      connectWebSocket(roomId, newGuestToken, 'guest');
    } catch (err: any) {
      setError(err.message || 'Error knocking.');
      throw err;
    }
  };

  // Action: Host opens the door
  const openDoor = async () => {
    if (!roomId || !token) return;
    try {
      const res = await fetch(`/api/rooms/${roomId}/open-door`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });

      await parseJsonResponse(res, 'Failed to open door');

      playDoorOpen();
      announce('You opened the door. The private chat is now active.', 'assertive');

      setStatus('ACTIVE');
      setGuestKnocked(null);
      setRoomData((prev) => (prev ? { ...prev, status: 'ACTIVE' } : null));
    } catch (err: any) {
      setError(err.message || 'Error opening door.');
    }
  };

  // Action: Host keeps door closed
  const keepDoorClosed = async () => {
    if (!roomId || !token) return;
    try {
      await fetch(`/api/rooms/${roomId}/keep-door-closed`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });

      announce('You kept the door closed.', 'polite');

      setGuestKnocked(null);
      setStatus('WAITING_FOR_GUEST');
      setRoomData((prev) => (prev ? { ...prev, status: 'WAITING_FOR_GUEST', guestName: undefined } : null));
    } catch (err: any) {
      // ignore
    }
  };

  // Action: Send Message
  const sendMessage = async (text: string, autoDestructSeconds?: number) => {
    if (!roomId || !token || !text.trim()) return;

    const activeKey = roomKeyRef.current || (await getDerivedRoomKey(roomId));
    roomKeyRef.current = activeKey;

    let cipherText = text.trim();
    let isEncrypted = false;
    try {
      cipherText = await encryptText(text.trim(), activeKey);
      isEncrypted = true;
    } catch {
      cipherText = text.trim();
    }

    const resolvedLifespan =
      autoDestructSeconds !== undefined
        ? Math.max(0, Math.round(autoDestructSeconds))
        : (roomData?.autoDestructSeconds || 0);

    const payload = {
      type: 'SEND_MESSAGE',
      messageType: 'text',
      text: cipherText,
      isEncrypted,
      autoDestructSeconds: resolvedLifespan,
    };

    playMessageSent();
    hapticMessageSent();
    announce('Message sent.', 'polite');

    // Send through WebSocket if open, fallback to HTTP POST
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
    } else {
      try {
        const res = await fetch(`/api/rooms/${roomId}/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(payload),
        });
        await parseJsonResponse(res, 'Failed to send message');
      } catch (err: any) {
        setError(err.message || 'Failed to send message.');
      }
    }
  };

  // Action: Send Encrypted Temporary Image from Camera
  const sendImageMessage = async (
    imageDataUrl: string,
    options: { autoDestructSeconds?: number; viewOnce?: boolean; caption?: string } = {}
  ) => {
    if (!roomId || !token || !imageDataUrl) return;

    const activeKey = roomKeyRef.current || (await getDerivedRoomKey(roomId));
    roomKeyRef.current = activeKey;

    let cipherImageData = imageDataUrl;
    let cipherCaption = options.caption || '';
    let isEncrypted = false;

    try {
      cipherImageData = await encryptText(imageDataUrl, activeKey);
      if (cipherCaption) {
        cipherCaption = await encryptText(cipherCaption, activeKey);
      }
      isEncrypted = true;
    } catch {
      cipherImageData = imageDataUrl;
    }

    const resolvedImageLifespan =
      options.autoDestructSeconds !== undefined
        ? Math.max(0, Math.round(options.autoDestructSeconds))
        : (roomData?.autoDestructSeconds || 0);

    const payload = {
      type: 'SEND_MESSAGE',
      messageType: 'image',
      imageData: cipherImageData,
      text: cipherCaption,
      isEncrypted,
      viewOnce: !!options.viewOnce,
      autoDestructSeconds: resolvedImageLifespan,
    };

    playMessageSent();
    hapticMessageSent();
    announce('Encrypted temporary photo sent.', 'polite');

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
    } else {
      try {
        const res = await fetch(`/api/rooms/${roomId}/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(payload),
        });
        await parseJsonResponse(res, 'Failed to send image');
      } catch (err: any) {
        setError(err.message || 'Failed to send image.');
      }
    }
  };

  // Action: Destroy / Delete message immediately (e.g. view-once dissolution)
  const destroyMessage = (messageId: string) => {
    playDestruct();
    announce('Message permanently dissolved.', 'polite');

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'DESTROY_MESSAGE', messageId }));
    } else if (roomId && token) {
      fetch(`/api/rooms/${roomId}/messages/${messageId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => {});
    }

    setRoomData((prev) => {
      if (!prev) return null;
      return {
        ...prev,
        messages: prev.messages.filter((m) => m.id !== messageId),
      };
    });
  };

  // Action: Clear all conversation history immediately
  const clearHistory = async () => {
    if (!roomId || !token) return;

    playDestruct();
    hapticDestruct();
    announce('Conversation history has been cleared.', 'assertive');

    setRoomData((prev) => (prev ? { ...prev, messages: [] } : null));

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'CLEAR_HISTORY' }));
    } else {
      fetch(`/api/rooms/${roomId}/clear`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => {});
    }
  };

  // Action: End my side (Two-sided termination model)
  const endMySide = async () => {
    if (!roomId || !token) return;

    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/end`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Requested-With': 'PrivaChat',
        },
      });

      const data = await parseJsonResponse(res, 'Failed to end chat');

      if (data.destroyed) {
        // Both participants have ended -> Permanent destruction
        playDestruct();
        announce('Both participants have ended the chat. Room and messages have been permanently destroyed.', 'assertive');
        isExplicitlyLeavingRef.current = true;
        clearSession();
        setBothEndedNotice(true);
        setStatus('DESTROYED');
        setRoomData(null);
        if (wsRef.current) wsRef.current.close();
      } else {
        // One side ended:
        playAlert();
        announce('You have closed your side of the conversation.', 'polite');
        setRoomData((prev) => {
          if (!prev) return null;
          const isHost = role === 'host';
          const updatedHostEnded = isHost ? true : prev.hostEnded;
          const updatedGuestEnded = !isHost ? true : prev.guestEnded;

          // Keep only my own messages
          const myMessagesOnly = prev.messages.filter((m) => m.sender === role);

          return {
            ...prev,
            hostEnded: updatedHostEnded,
            guestEnded: updatedGuestEnded,
            status: 'ENDED',
            messages: myMessagesOnly,
          };
        });
      }
    } catch (err: any) {
      setError(err.message || 'Error ending conversation.');
    }
  };

  // Action: Update Settings
  const updateSettings = async (autoDestructSeconds: number) => {
    if (!roomId || !token) return;
    try {
      await fetch(`/api/rooms/${roomId}/settings`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ autoDestructSeconds }),
      });
      setRoomData((prev) => (prev ? { ...prev, autoDestructSeconds } : null));
    } catch {
      // ignore
    }
  };

  // Action: Send Typing
  const sendTyping = (isTyping: boolean) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'TYPING', isTyping }));
    }
  };

  // Reset to landing page
  const resetToLanding = () => {
    isExplicitlyLeavingRef.current = true;
    clearSession();
    if (wsRef.current) wsRef.current.close();
    setRoomId(null);
    setToken(null);
    setRole(null);
    setRoomData(null);
    setStatus('IDLE');
    setGuestKnocked(null);
    setError(null);
    setKnockDeclined(false);
    setBothEndedNotice(false);
    setOtherParticipantEndedNotice(null);
    setPushError(null);
    announce('Returned to home screen.', 'polite');
    window.history.pushState({}, '', '/');
  };

  return {
    roomId,
    role,
    token,
    roomData,
    status,
    guestKnocked,
    connectionState,
    error,
    knockDeclined,
    peerTyping,
    bothEndedNotice,
    otherParticipantEndedNotice,
    pushStatus,
    pushMode,
    pushError,
    enableKnockNotifications,
    createRoom,
    knock,
    openDoor,
    keepDoorClosed,
    sendMessage,
    sendImageMessage,
    destroyMessage,
    clearHistory,
    endMySide,
    updateSettings,
    sendTyping,
    resetToLanding,
  };
}
