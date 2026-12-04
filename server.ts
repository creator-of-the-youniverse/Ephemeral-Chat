// Clean up invalid globalThis.__dirname injected into the Node runtime environment
if (typeof Reflect.get(globalThis, '__dirname') === 'string' && Reflect.get(globalThis, '__dirname') === '.') {
  Reflect.deleteProperty(globalThis, '__dirname');
}

import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import * as webpushModule from 'web-push';
import type { PushSubscription as WebPushSubscription } from 'web-push';
import { WebSocketServer, WebSocket } from 'ws';

const webpush = (webpushModule as unknown as { default?: typeof webpushModule }).default || webpushModule;

// Configure Web Push (VAPID) from env, or fall back to an ephemeral in-memory keypair
const envVapidPublic = process.env.VAPID_PUBLIC_KEY?.trim();
const envVapidPrivate = process.env.VAPID_PRIVATE_KEY?.trim();
const generatedVapid = (!envVapidPublic || !envVapidPrivate) ? webpush.generateVAPIDKeys() : null;
const VAPID_PUBLIC_KEY = envVapidPublic || generatedVapid!.publicKey;
const VAPID_PRIVATE_KEY = envVapidPrivate || generatedVapid!.privateKey;
const VAPID_SUBJECT = process.env.VAPID_SUBJECT?.trim() || 'mailto:notifications@privachat.app';

try {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
} catch (err) {
  console.warn('Web Push VAPID initialization warning:', err);
}

// HMAC signing secret for HttpOnly room session cookies (allows hosts to leave the app and return)
const SESSION_COOKIE_NAME = 'privachat_session';
const SESSION_SECRET = process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

interface SignedSessionPayload {
  roomId: string;
  role: 'host' | 'guest';
  token: string;
}

function signSessionCookie(payload: SignedSessionPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySessionCookie(raw: string | undefined): SignedSessionPayload | null {
  if (!raw || typeof raw !== 'string') return null;
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (
      parsed &&
      typeof parsed.roomId === 'string' &&
      (parsed.role === 'host' || parsed.role === 'guest') &&
      typeof parsed.token === 'string'
    ) {
      return parsed as SignedSessionPayload;
    }
  } catch {
    // malformed payload
  }
  return null;
}

function parseCookies(req: express.Request): Record<string, string> {
  const header = req.headers.cookie;
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

function isSecureRequest(req: express.Request): boolean {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return req.secure || forwardedProto === 'https';
}

function setSessionCookie(req: express.Request, res: express.Response, payload: SignedSessionPayload) {
  const value = encodeURIComponent(signSessionCookie(payload));
  const maxAge = 24 * 60 * 60; // 24 hours
  const secure = isSecureRequest(req);
  const attrs = [
    `${SESSION_COOKIE_NAME}=${value}`,
    'HttpOnly',
    'Path=/',
    `Max-Age=${maxAge}`,
    ...(secure ? ['Secure', 'SameSite=None', 'Partitioned'] : ['SameSite=Lax']),
  ];
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(req: express.Request, res: express.Response) {
  const secure = isSecureRequest(req);
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'Path=/',
    'Max-Age=0',
    ...(secure ? ['Secure', 'SameSite=None', 'Partitioned'] : ['SameSite=Lax']),
  ];
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function isSameOriginOrCustomHeader(req: express.Request): boolean {
  if (req.headers['x-requested-with'] === 'PrivaChat') {
    return true;
  }
  const origin = req.headers.origin;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (origin && host) {
    try {
      const parsedOrigin = new URL(origin);
      return parsedOrigin.host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  return false;
}

// Strict SSRF allowlist for legitimate browser Web Push services
const ALLOWED_PUSH_HOST_SUFFIXES = [
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'push.services.mozilla.com',
  'push.apple.com',
  'notify.windows.com',
  'push.api.opera.com',
];

function isValidPushSubscription(sub: any): sub is WebPushSubscription {
  if (!sub || typeof sub !== 'object') return false;
  if (typeof sub.endpoint !== 'string' || sub.endpoint.length > 2048) return false;
  if (!sub.keys || typeof sub.keys !== 'object') return false;
  if (typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string') return false;

  const base64UrlPattern = /^[A-Za-z0-9+/_-]+=*$/;
  if (
    sub.keys.p256dh.length < 16 ||
    sub.keys.p256dh.length > 256 ||
    !base64UrlPattern.test(sub.keys.p256dh) ||
    sub.keys.auth.length < 8 ||
    sub.keys.auth.length > 128 ||
    !base64UrlPattern.test(sub.keys.auth)
  ) {
    return false;
  }

  try {
    const parsed = new URL(sub.endpoint);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const hostname = parsed.hostname.toLowerCase();
    // Reject IP literals, localhost, and private/metadata domains
    if (!hostname || hostname === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.includes(':')) {
      return false;
    }
    const isAllowed = ALLOWED_PUSH_HOST_SUFFIXES.some(
      (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`)
    );
    return isAllowed;
  } catch {
    return false;
  }
}

export interface Message {
  id: string;
  sender: 'host' | 'guest';
  senderName: string;
  text: string;
  messageType?: 'text' | 'image';
  imageData?: string;
  isEncrypted?: boolean;
  viewOnce?: boolean;
  createdAt: number;
  expiresAt?: number;
}

export type RoomStatus =
  | 'WAITING_FOR_GUEST'
  | 'GUEST_KNOCKED'
  | 'ACTIVE'
  | 'ENDED'
  | 'DESTROYED';

export interface Room {
  id: string;
  hostToken: string;
  guestToken?: string;
  hostName: string;
  guestName?: string;
  status: RoomStatus;
  createdAt: number;
  lastActivity: number;
  hostConnected: boolean;
  guestConnected: boolean;
  hostEnded: boolean;
  guestEnded: boolean;
  messages: Message[];
  autoDestructSeconds?: number;
  hostPushSubscriptions: WebPushSubscription[];
}

interface ClientMeta {
  roomId: string;
  role: 'host' | 'guest';
  ws: WebSocket;
}

// In-memory ephemeral room storage
const rooms = new Map<string, Room>();
// Active WebSocket clients mapped by ws
const clients = new Map<WebSocket, ClientMeta>();
// Timeouts for self-destructing messages
const messageDestructTimers = new Map<string, NodeJS.Timeout>();

function sanitizeRoomForRole(room: Room, role: 'host' | 'guest') {
  // Filter out any expired messages and hide the other participant's messages if ended
  const now = Date.now();
  const activeMessages = room.messages.filter((m) => !m.expiresAt || m.expiresAt > now);
  const myEnded = role === 'host' ? room.hostEnded : room.guestEnded;
  const filteredMessages = myEnded
    ? activeMessages.filter((m) => m.sender === role)
    : activeMessages;

  return {
    id: room.id,
    role,
    hostName: room.hostName,
    guestName: room.guestName,
    status: room.status,
    createdAt: room.createdAt,
    hostConnected: room.hostConnected,
    guestConnected: room.guestConnected,
    hostEnded: room.hostEnded,
    guestEnded: room.guestEnded,
    messages: filteredMessages,
    autoDestructSeconds: room.autoDestructSeconds || 0,
  };
}

function broadcastToRoom(roomId: string, data: any, excludeWs?: WebSocket) {
  const payload = JSON.stringify(data);
  for (const [ws, meta] of clients.entries()) {
    if (meta.roomId === roomId && ws.readyState === WebSocket.OPEN && ws !== excludeWs) {
      // If sending a room state update, sanitize it per recipient role
      if (data.type === 'ROOM_UPDATE' && data.roomObj) {
        const roleData = {
          ...data,
          room: sanitizeRoomForRole(data.roomObj, meta.role),
          roomObj: undefined,
        };
        ws.send(JSON.stringify(roleData));
      } else {
        ws.send(payload);
      }
    }
  }
}

function destroyRoom(roomId: string) {
  const room = rooms.get(roomId);
  if (!room) return;

  // Clear any pending message timers
  for (const msg of room.messages) {
    const timer = messageDestructTimers.get(msg.id);
    if (timer) {
      clearTimeout(timer);
      messageDestructTimers.delete(msg.id);
    }
  }

  // Notify all connected clients in this room
  broadcastToRoom(roomId, { type: 'ROOM_DESTROYED' });

  // Close and clean up sockets for this room
  for (const [ws, meta] of clients.entries()) {
    if (meta.roomId === roomId) {
      clients.delete(ws);
      try {
        ws.close(1000, 'Room destroyed');
      } catch (e) {
        // ignore
      }
    }
  }

  // Clear push subscriptions before deleting room
  room.hostPushSubscriptions = [];

  // Remove room completely
  rooms.delete(roomId);
}

async function sendKnockPushNotifications(room: Room, guestName: string) {
  if (!room.hostPushSubscriptions || room.hostPushSubscriptions.length === 0) {
    return;
  }

  const payload = JSON.stringify({
    type: 'GUEST_KNOCKED',
    roomId: room.id,
    guestName,
    url: `/chat/${room.id}`,
    title: 'Knock on your PrivaChat door',
    body: `${guestName} is waiting to enter your private room. Tap to open the door.`,
    tag: `knock-${room.id}`,
  });

  const staleEndpoints = new Set<string>();

  await Promise.all(
    room.hostPushSubscriptions.map(async (sub) => {
      try {
        await webpush.sendNotification(sub, payload, { TTL: 300, urgency: 'high' });
      } catch (err: any) {
        const statusCode = err?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          staleEndpoints.add(sub.endpoint);
        } else {
          console.warn('Web Push delivery notice:', statusCode || err?.message || 'unknown error');
        }
      }
    })
  );

  if (staleEndpoints.size > 0) {
    room.hostPushSubscriptions = room.hostPushSubscriptions.filter(
      (sub) => !staleEndpoints.has(sub.endpoint)
    );
  }
}

function getAuthenticatedRoleAndToken(
  req: express.Request,
  room: Room,
  requireCsrfIfCookie = false
): { role: 'host' | 'guest'; token: string; viaCookie: boolean } | null {
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (bearerToken) {
    if (bearerToken === room.hostToken) {
      return { role: 'host', token: room.hostToken, viaCookie: false };
    }
    if (room.guestToken && bearerToken === room.guestToken) {
      return { role: 'guest', token: room.guestToken, viaCookie: false };
    }
  }

  const cookies = parseCookies(req);
  const session = verifySessionCookie(cookies[SESSION_COOKIE_NAME]);
  if (!session || session.roomId !== room.id) {
    return null;
  }

  if (requireCsrfIfCookie && !isSameOriginOrCustomHeader(req)) {
    return null;
  }

  if (session.role === 'host' && session.token === room.hostToken) {
    return { role: 'host', token: room.hostToken, viaCookie: true };
  }
  if (session.role === 'guest' && room.guestToken && session.token === room.guestToken) {
    return { role: 'guest', token: room.guestToken, viaCookie: true };
  }

  return null;
}

// Periodic cleanup of truly abandoned rooms:
// Keep waiting/knocked rooms open for 24 hours so hosts can send an invite and leave the app safely
setInterval(() => {
  const now = Date.now();
  for (const [roomId, room] of rooms.entries()) {
    const isWaiting = room.status === 'WAITING_FOR_GUEST' || room.status === 'GUEST_KNOCKED';
    const maxIdleMs = isWaiting ? 24 * 60 * 60 * 1000 : 12 * 60 * 60 * 1000;
    const isAbandoned = !room.hostConnected && !room.guestConnected && (now - room.lastActivity > maxIdleMs);
    if (isAbandoned) {
      destroyRoom(roomId);
    }
  }
}, 15 * 60 * 1000);

async function startServer() {
  const app = express();
  // Dev server in container must always bind to port 3000 (Nginx listens on 8080 and proxies to 3000)
  // Check CLI arguments (--port 3000) or APP_PORT or default 3000 (ignoring Cloud Run's outer PORT 8080)
  const portArgIndex = process.argv.findIndex((arg) => arg === '--port' || arg === '-p');
  const cliPort = portArgIndex !== -1 && process.argv[portArgIndex + 1] ? Number(process.argv[portArgIndex + 1]) : null;
  const envPort = process.env.PORT && process.env.PORT !== '8080' ? Number(process.env.PORT) : null;
  const PORT = cliPort || envPort || Number(process.env.APP_PORT) || 3000;

  app.set('trust proxy', 1);
  app.use(express.json({ limit: '20mb' }));
  app.use(express.urlencoded({ extended: true, limit: '20mb' }));

  // Health check
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', activeRooms: rooms.size });
  });

  // Expose VAPID public key so host browsers can subscribe to background doorbell notifications
  app.get('/api/push/vapid-public-key', (req, res) => {
    res.json({ publicKey: VAPID_PUBLIC_KEY });
  });

  // Restore active host/guest room from signed HttpOnly session cookie (when reopening PWA at /)
  app.get('/api/rooms/active', (req, res) => {
    const cookies = parseCookies(req);
    const session = verifySessionCookie(cookies[SESSION_COOKIE_NAME]);
    if (!session) {
      return res.json({ active: false });
    }

    const room = rooms.get(session.roomId);
    if (!room || room.status === 'DESTROYED' || (room.hostEnded && room.guestEnded)) {
      clearSessionCookie(req, res);
      return res.json({ active: false });
    }

    const isValidHost = session.role === 'host' && session.token === room.hostToken;
    const isValidGuest = session.role === 'guest' && room.guestToken && session.token === room.guestToken;

    if (!isValidHost && !isValidGuest) {
      clearSessionCookie(req, res);
      return res.json({ active: false });
    }

    room.lastActivity = Date.now();
    return res.json({
      active: true,
      roomId: room.id,
      role: session.role,
      token: session.token,
      room: sanitizeRoomForRole(room, session.role),
    });
  });

  // Explicitly clear room session cookie when returning to landing screen
  app.post('/api/rooms/clear-session', (req, res) => {
    if (!isSameOriginOrCustomHeader(req)) {
      return res.status(403).json({ error: 'Invalid request origin.' });
    }
    clearSessionCookie(req, res);
    return res.json({ cleared: true });
  });

  // Create ephemeral room (User 1)
  app.post('/api/rooms', (req, res) => {
    const { hostName } = req.body;
    if (!hostName || typeof hostName !== 'string' || !hostName.trim()) {
      return res.status(400).json({ error: 'Please provide a valid display name.' });
    }

    // Unpredictable random roomId (16 characters URL-safe)
    const roomId = crypto.randomBytes(9).toString('base64url');
    // Cryptographically secure secret host capability token
    const hostToken = crypto.randomBytes(24).toString('hex');

    const now = Date.now();
    const newRoom: Room = {
      id: roomId,
      hostToken,
      hostName: hostName.trim().slice(0, 30),
      status: 'WAITING_FOR_GUEST',
      createdAt: now,
      lastActivity: now,
      hostConnected: false,
      guestConnected: false,
      hostEnded: false,
      guestEnded: false,
      messages: [],
      autoDestructSeconds: 0,
      hostPushSubscriptions: [],
    };

    rooms.set(roomId, newRoom);

    // Persist host room session in a signed HttpOnly cookie so host can leave the app & return via notification
    setSessionCookie(req, res, { roomId, role: 'host', token: hostToken });

    return res.status(201).json({
      roomId,
      hostToken,
      room: sanitizeRoomForRole(newRoom, 'host'),
    });
  });

  // Get room info (handles public check for invitation or authenticated sync via Bearer or HttpOnly cookie)
  app.get('/api/rooms/:roomId', (req, res) => {
    const { roomId } = req.params;
    const room = rooms.get(roomId);

    if (!room) {
      return res.status(200).json({ exists: false, error: 'This private room no longer exists.' });
    }

    const auth = getAuthenticatedRoleAndToken(req, room, false);
    if (auth) {
      room.lastActivity = Date.now();
      return res.json({
        exists: true,
        role: auth.role,
        ...(auth.viaCookie ? { token: auth.token } : {}),
        room: sanitizeRoomForRole(room, auth.role),
      });
    }

    // Public info for someone arriving at the waiting room link
    return res.json({
      exists: true,
      roomId: room.id,
      hostName: room.hostName,
      status: room.status,
      hasGuest: !!room.guestToken,
      guestEnded: room.guestEnded,
      hostEnded: room.hostEnded,
    });
  });

  // Register host Web Push subscription for background knock alerts
  app.post('/api/rooms/:roomId/push-subscribe', (req, res) => {
    const { roomId } = req.params;
    const room = rooms.get(roomId);
    if (!room) {
      return res.status(404).json({ error: 'Room not found.' });
    }

    const auth = getAuthenticatedRoleAndToken(req, room, true);
    if (!auth || auth.role !== 'host') {
      return res.status(403).json({ error: 'Unauthorized: Only the host can subscribe to doorbell alerts.' });
    }

    const { subscription } = req.body || {};
    if (!isValidPushSubscription(subscription)) {
      return res.status(400).json({ error: 'Invalid or unsupported push subscription endpoint.' });
    }

    const cleanSub: WebPushSubscription = {
      endpoint: subscription.endpoint,
      keys: {
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
      },
    };

    // Deduplicate by endpoint and cap at 5 devices per room
    room.hostPushSubscriptions = room.hostPushSubscriptions.filter(
      (existing) => existing.endpoint !== cleanSub.endpoint
    );
    room.hostPushSubscriptions.push(cleanSub);
    if (room.hostPushSubscriptions.length > 5) {
      room.hostPushSubscriptions = room.hostPushSubscriptions.slice(-5);
    }
    room.lastActivity = Date.now();

    return res.json({ subscribed: true, count: room.hostPushSubscriptions.length });
  });

  // Unsubscribe host Web Push endpoint
  app.delete('/api/rooms/:roomId/push-subscribe', (req, res) => {
    const { roomId } = req.params;
    const room = rooms.get(roomId);
    if (!room) {
      return res.status(404).json({ error: 'Room not found.' });
    }

    const auth = getAuthenticatedRoleAndToken(req, room, true);
    if (!auth || auth.role !== 'host') {
      return res.status(403).json({ error: 'Unauthorized.' });
    }

    const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint : null;
    if (endpoint) {
      room.hostPushSubscriptions = room.hostPushSubscriptions.filter((s) => s.endpoint !== endpoint);
    } else {
      room.hostPushSubscriptions = [];
    }

    return res.json({ subscribed: false, count: room.hostPushSubscriptions.length });
  });

  // Guest arrives at waiting room and knocks on the door
  app.post('/api/rooms/:roomId/knock', (req, res) => {
    const { roomId } = req.params;
    const { guestName } = req.body;

    const room = rooms.get(roomId);
    if (!room) {
      return res.status(404).json({ error: 'This private room no longer exists.' });
    }

    if (room.status === 'ENDED' || (room.hostEnded && room.guestEnded)) {
      return res.status(410).json({ error: 'This room has been closed.' });
    }

    // If already active with another guest and connected
    if (room.status === 'ACTIVE' && room.guestToken && room.guestConnected) {
      return res.status(403).json({ error: 'This private room is already full.' });
    }

    if (!guestName || typeof guestName !== 'string' || !guestName.trim()) {
      return res.status(400).json({ error: 'Please enter your display name.' });
    }

    const trimmedGuestName = guestName.trim().slice(0, 30);
    const guestToken = crypto.randomBytes(24).toString('hex');

    room.guestName = trimmedGuestName;
    room.guestToken = guestToken;
    room.status = 'GUEST_KNOCKED';
    room.lastActivity = Date.now();

    // Broadcast knock to host in real time
    broadcastToRoom(roomId, {
      type: 'GUEST_KNOCKED',
      guestName: trimmedGuestName,
    });

    // Also deliver background Web Push notification so the host can click straight into the room
    sendKnockPushNotifications(room, trimmedGuestName).catch(() => {});

    // Persist guest session in signed HttpOnly cookie
    setSessionCookie(req, res, { roomId, role: 'guest', token: guestToken });

    return res.json({
      guestToken,
      guestName: trimmedGuestName,
      status: 'GUEST_KNOCKED',
    });
  });

  // Host opens the door
  app.post('/api/rooms/:roomId/open-door', (req, res) => {
    const { roomId } = req.params;
    const room = rooms.get(roomId);
    if (!room) {
      return res.status(404).json({ error: 'Room not found.' });
    }

    const token = req.headers.authorization?.replace('Bearer ', '');
    if (token !== room.hostToken) {
      return res.status(403).json({ error: 'Unauthorized: Only the host can open the door.' });
    }

    room.status = 'ACTIVE';
    room.lastActivity = Date.now();

    // Broadcast to both host and guest that door is opened
    broadcastToRoom(roomId, {
      type: 'DOOR_OPENED',
      roomObj: room,
    });

    return res.json({ success: true, room: sanitizeRoomForRole(room, 'host') });
  });

  // Host rejects/keeps door closed
  app.post('/api/rooms/:roomId/keep-door-closed', (req, res) => {
    const { roomId } = req.params;
    const room = rooms.get(roomId);
    if (!room) {
      return res.status(404).json({ error: 'Room not found.' });
    }

    const token = req.headers.authorization?.replace('Bearer ', '');
    if (token !== room.hostToken) {
      return res.status(403).json({ error: 'Unauthorized.' });
    }

    room.status = 'WAITING_FOR_GUEST';
    room.guestToken = undefined;
    room.guestName = undefined;
    room.lastActivity = Date.now();

    broadcastToRoom(roomId, {
      type: 'KNOCK_DECLINED',
      message: 'The door was not opened.',
    });

    return res.json({ success: true, room: sanitizeRoomForRole(room, 'host') });
  });

  // Send a message
  app.post('/api/rooms/:roomId/messages', (req, res) => {
    const { roomId } = req.params;
    const {
      text,
      messageType = 'text',
      imageData,
      isEncrypted = true,
      viewOnce = false,
      autoDestructSeconds,
    } = req.body;
    const room = rooms.get(roomId);

    if (!room) {
      return res.status(404).json({ error: 'Room not found.' });
    }

    if (room.status !== 'ACTIVE') {
      return res.status(400).json({ error: 'Chat is not currently active.' });
    }

    const token = req.headers.authorization?.replace('Bearer ', '');
    const isHost = token === room.hostToken;
    const isGuest = token === room.guestToken;

    if (!isHost && !isGuest) {
      return res.status(403).json({ error: 'Unauthorized participant.' });
    }

    // Check if participant has already ended their side
    if ((isHost && room.hostEnded) || (isGuest && room.guestEnded)) {
      return res.status(403).json({ error: 'You have ended your side of the conversation.' });
    }

    if (messageType === 'image') {
      if (!imageData || typeof imageData !== 'string') {
        return res.status(400).json({ error: 'Image data is required.' });
      }
    } else {
      if (!text || typeof text !== 'string' || !text.trim()) {
        return res.status(400).json({ error: 'Message cannot be empty.' });
      }
    }

    const rawTtl =
      autoDestructSeconds !== undefined && autoDestructSeconds !== null
        ? Number(autoDestructSeconds)
        : (room.autoDestructSeconds || 0);
    const ttl = Number.isFinite(rawTtl) ? Math.min(86400, Math.max(0, Math.round(rawTtl))) : 0;
    const now = Date.now();
    const msgId = crypto.randomUUID();

    const message: Message = {
      id: msgId,
      sender: isHost ? 'host' : 'guest',
      senderName: isHost ? room.hostName : (room.guestName || 'Guest'),
      text: (text || '').trim(),
      messageType,
      imageData,
      isEncrypted,
      viewOnce,
      createdAt: now,
      expiresAt: ttl > 0 ? now + ttl * 1000 : undefined,
    };

    room.messages.push(message);
    room.lastActivity = now;

    // Broadcast new message in real time
    broadcastToRoom(roomId, {
      type: 'NEW_MESSAGE',
      message,
    });

    // Schedule auto-destruct if enabled
    if (ttl > 0) {
      const timer = setTimeout(() => {
        const r = rooms.get(roomId);
        if (r) {
          r.messages = r.messages.filter((m) => m.id !== msgId);
          broadcastToRoom(roomId, {
            type: 'MESSAGE_DESTRUCTED',
            messageId: msgId,
          });
        }
        messageDestructTimers.delete(msgId);
      }, ttl * 1000);
      messageDestructTimers.set(msgId, timer);
    }

    return res.status(201).json({ success: true, message });
  });

  // Delete / Destroy a specific message immediately (e.g. view-once destruction)
  app.delete('/api/rooms/:roomId/messages/:messageId', (req, res) => {
    const { roomId, messageId } = req.params;
    const room = rooms.get(roomId);
    if (!room) return res.status(404).json({ error: 'Room not found.' });

    const token = req.headers.authorization?.replace('Bearer ', '');
    if (token !== room.hostToken && token !== room.guestToken) {
      return res.status(403).json({ error: 'Unauthorized.' });
    }

    room.messages = room.messages.filter((m) => m.id !== messageId);
    const timer = messageDestructTimers.get(messageId);
    if (timer) {
      clearTimeout(timer);
      messageDestructTimers.delete(messageId);
    }

    broadcastToRoom(roomId, {
      type: 'MESSAGE_DESTRUCTED',
      messageId,
    });

    return res.json({ success: true });
  });

  // Clear all messages in room (Emergency Panic Wipe)
  app.post('/api/rooms/:roomId/clear', (req, res) => {
    const { roomId } = req.params;
    const room = rooms.get(roomId);
    if (!room) return res.status(404).json({ error: 'Room not found.' });

    const token = req.headers.authorization?.replace('Bearer ', '');
    if (token !== room.hostToken && token !== room.guestToken) {
      return res.status(403).json({ error: 'Unauthorized.' });
    }

    for (const msg of room.messages) {
      const timer = messageDestructTimers.get(msg.id);
      if (timer) {
        clearTimeout(timer);
        messageDestructTimers.delete(msg.id);
      }
    }
    room.messages = [];

    broadcastToRoom(roomId, {
      type: 'HISTORY_CLEARED',
      clearedBy: token === room.hostToken ? 'host' : 'guest',
      clearedByName: token === room.hostToken ? room.hostName : (room.guestName || 'Guest'),
    });

    return res.json({ success: true });
  });

  // End side of conversation (Two-Sided Termination Model)
  app.post('/api/rooms/:roomId/end', (req, res) => {
    const { roomId } = req.params;
    const room = rooms.get(roomId);

    if (!room) {
      return res.status(404).json({ error: 'Room not found or already destroyed.' });
    }

    const token = req.headers.authorization?.replace('Bearer ', '');
    const isHost = token === room.hostToken;
    const isGuest = token === room.guestToken;

    if (!isHost && !isGuest) {
      return res.status(403).json({ error: 'Unauthorized.' });
    }

    if (isHost) {
      room.hostEnded = true;
    } else {
      room.guestEnded = true;
    }

    room.lastActivity = Date.now();

    // Destroy immediately if both participants have ended, or if host ends before any guest has joined
    if ((room.hostEnded && room.guestEnded) || (room.hostEnded && !room.guestToken)) {
      destroyRoom(roomId);
      clearSessionCookie(req, res);
      return res.json({
        destroyed: true,
        message: !room.guestToken
          ? 'Waiting room closed and permanently cleared.'
          : 'Both participants have ended the chat. Room and messages have been permanently destroyed.',
      });
    }

    // Only one participant has ended their side
    room.status = 'ENDED';

    broadcastToRoom(roomId, {
      type: 'PARTICIPANT_ENDED',
      endedBy: isHost ? 'host' : 'guest',
      endedByName: isHost ? room.hostName : room.guestName,
      roomObj: room,
    });

    return res.json({
      destroyed: false,
      endedSide: isHost ? 'host' : 'guest',
      bothEnded: false,
      message: "You've closed your side of the conversation.",
    });
  });

  // Update ephemeral room settings (e.g., auto-destruct timer)
  app.patch('/api/rooms/:roomId/settings', (req, res) => {
    const { roomId } = req.params;
    const { autoDestructSeconds } = req.body;
    const room = rooms.get(roomId);

    if (!room) return res.status(404).json({ error: 'Room not found.' });

    const token = req.headers.authorization?.replace('Bearer ', '');
    if (token !== room.hostToken && token !== room.guestToken) {
      return res.status(403).json({ error: 'Unauthorized.' });
    }

    room.autoDestructSeconds = Number(autoDestructSeconds) || 0;
    broadcastToRoom(roomId, {
      type: 'SETTINGS_CHANGED',
      autoDestructSeconds: room.autoDestructSeconds,
    });

    return res.json({ success: true, autoDestructSeconds: room.autoDestructSeconds });
  });

  // Create HTTP & WebSocket Server
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    try {
      const url = new URL(request.url || '', `http://${request.headers.host || 'localhost'}`);
      if (url.pathname === '/ws') {
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request);
        });
      } else {
        socket.destroy();
      }
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
    const url = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`);
    const roomId = url.searchParams.get('roomId');
    const token = url.searchParams.get('token');

    if (!roomId || !token) {
      ws.close(4001, 'Missing roomId or token');
      return;
    }

    const room = rooms.get(roomId);
    if (!room) {
      ws.close(4004, 'Room not found or destroyed');
      return;
    }

    const isHost = token === room.hostToken;
    const isGuest = token === room.guestToken;

    if (!isHost && !isGuest) {
      ws.close(4003, 'Unauthorized token');
      return;
    }

    const role: 'host' | 'guest' = isHost ? 'host' : 'guest';
    clients.set(ws, { roomId, role, ws });

    // Update connection presence
    if (isHost) {
      room.hostConnected = true;
    } else {
      room.guestConnected = true;
    }
    room.lastActivity = Date.now();

    // Send initial sync to this client
    ws.send(
      JSON.stringify({
        type: 'INIT',
        room: sanitizeRoomForRole(room, role),
      })
    );

    // Notify others of presence update
    broadcastToRoom(
      roomId,
      {
        type: 'PRESENCE_CHANGE',
        hostConnected: room.hostConnected,
        guestConnected: room.guestConnected,
      },
      ws
    );

    // Handle messages / signals from client
    ws.on('message', (raw: Buffer | string) => {
      try {
        const data = JSON.parse(raw.toString());
        const currentRoom = rooms.get(roomId);
        if (!currentRoom) return;

        currentRoom.lastActivity = Date.now();

        // WebRTC Signaling Forwarding (P2P zero-logging transmission)
        if (data.type === 'RTC_SIGNAL') {
          broadcastToRoom(
            roomId,
            {
              type: 'RTC_SIGNAL',
              from: role,
              signal: data.signal,
            },
            ws
          );
          return;
        }

        // Typing indicators (ephemeral)
        if (data.type === 'TYPING') {
          broadcastToRoom(
            roomId,
            {
              type: 'USER_TYPING',
              sender: role,
              isTyping: !!data.isTyping,
            },
            ws
          );
          return;
        }

        // Send chat message via WebSocket
        if (data.type === 'SEND_MESSAGE') {
          if (currentRoom.status !== 'ACTIVE') return;
          if ((isHost && currentRoom.hostEnded) || (isGuest && currentRoom.guestEnded)) return;

          const messageType: 'text' | 'image' = data.messageType === 'image' ? 'image' : 'text';
          const text = (data.text || '').trim();
          const imageData = data.imageData;

          if (messageType === 'image' && !imageData) return;
          if (messageType === 'text' && !text) return;

          const rawTtl =
            data.autoDestructSeconds !== undefined && data.autoDestructSeconds !== null
              ? Number(data.autoDestructSeconds)
              : (currentRoom.autoDestructSeconds || 0);
          const ttl = Number.isFinite(rawTtl) ? Math.min(86400, Math.max(0, Math.round(rawTtl))) : 0;
          const now = Date.now();
          const msgId = crypto.randomUUID();

          const message: Message = {
            id: msgId,
            sender: role,
            senderName: isHost ? currentRoom.hostName : (currentRoom.guestName || 'Guest'),
            text,
            messageType,
            imageData,
            isEncrypted: data.isEncrypted !== false,
            viewOnce: !!data.viewOnce,
            createdAt: now,
            expiresAt: ttl > 0 ? now + ttl * 1000 : undefined,
          };

          currentRoom.messages.push(message);

          broadcastToRoom(roomId, {
            type: 'NEW_MESSAGE',
            message,
          });

          if (ttl > 0) {
            const timer = setTimeout(() => {
              const r = rooms.get(roomId);
              if (r) {
                r.messages = r.messages.filter((m) => m.id !== msgId);
                broadcastToRoom(roomId, {
                  type: 'MESSAGE_DESTRUCTED',
                  messageId: msgId,
                });
              }
              messageDestructTimers.delete(msgId);
            }, ttl * 1000);
            messageDestructTimers.set(msgId, timer);
          }
        }

        // View-once or immediate message destruction signal
        if (data.type === 'DESTROY_MESSAGE') {
          const msgId = data.messageId;
          if (msgId && currentRoom) {
            currentRoom.messages = currentRoom.messages.filter((m) => m.id !== msgId);
            const timer = messageDestructTimers.get(msgId);
            if (timer) {
              clearTimeout(timer);
              messageDestructTimers.delete(msgId);
            }
            broadcastToRoom(roomId, {
              type: 'MESSAGE_DESTRUCTED',
              messageId: msgId,
            });
          }
        }

        // Clear all history signal
        if (data.type === 'CLEAR_HISTORY') {
          if (currentRoom) {
            for (const msg of currentRoom.messages) {
              const timer = messageDestructTimers.get(msg.id);
              if (timer) {
                clearTimeout(timer);
                messageDestructTimers.delete(msg.id);
              }
            }
            currentRoom.messages = [];
            broadcastToRoom(roomId, {
              type: 'HISTORY_CLEARED',
              clearedBy: role,
              clearedByName: isHost ? currentRoom.hostName : (currentRoom.guestName || 'Guest'),
            });
          }
        }
      } catch (err) {
        // Safe JSON parsing fail
      }
    });

    ws.on('close', () => {
      clients.delete(ws);
      const currentRoom = rooms.get(roomId);
      if (currentRoom) {
        if (role === 'host') {
          currentRoom.hostConnected = false;
        } else {
          currentRoom.guestConnected = false;
        }
        broadcastToRoom(roomId, {
          type: 'PRESENCE_CHANGE',
          hostConnected: currentRoom.hostConnected,
          guestConnected: currentRoom.guestConnected,
        });
      }
    });
  });

  // API 404 handler for unmatched API routes - ALWAYS return JSON, never HTML
  app.all('/api/*', (req, res) => {
    res.status(404).json({ error: `API route not found: ${req.method} ${req.path}` });
  });

  // Global error handler for API requests
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error('Server error:', err);
    if (res.headersSent) {
      return next(err);
    }
    if (req.path.startsWith('/api')) {
      return res.status(err.status || 500).json({
        error: err.message || 'Internal server error',
      });
    }
    next(err);
  });

  // Client SPA serving and Vite middleware setup
  const isProduction = process.env.NODE_ENV === 'production';
  const distPath = path.resolve(process.cwd(), 'dist');
  const indexHtmlPath = path.join(distPath, 'index.html');

  // Serve Service Worker push & notificationclick helper script (used in both dev and prod)
  app.get('/sw-push.js', (req, res) => {
    const prodPushPath = path.join(distPath, 'sw-push.js');
    const devPushPath = path.resolve(process.cwd(), 'public', 'sw-push.js');
    const targetPath = isProduction && fs.existsSync(prodPushPath) ? prodPushPath : devPushPath;
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    if (fs.existsSync(targetPath)) {
      return res.sendFile(targetPath);
    }
    res.status(404).type('text/plain').send('Push service worker script not found');
  });

  // Dynamically serve service worker and workbox scripts
  app.get('/sw.js', (req, res) => {
    const swPath = path.join(distPath, 'sw.js');
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    if (isProduction && fs.existsSync(swPath)) {
      return res.sendFile(swPath);
    }
    // In development mode, serve a clean pass-through service worker that handles push notifications
    // and clears stale precaches so the Vite dev server is never blocked by old dist/index.html entries
    res.send(
      `// PrivaChat development service worker
importScripts('/sw-push.js');
self.addEventListener('install', () => {
  self.skipWaiting();
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
`
    );
  });

  app.get('/workbox-*.js', (req, res) => {
    const filename = path.basename(req.path);
    const filePath = path.join(distPath, filename);
    if (fs.existsSync(filePath)) {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return res.sendFile(filePath);
    }
    res.status(404).type('text/plain').send('Workbox script not found');
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    if (fs.existsSync(indexHtmlPath)) {
      app.use(express.static(distPath, { index: false }));
      app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
          return next();
        }
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.sendFile(indexHtmlPath);
      });
    } else {
      app.get('*', (req, res) => {
        res.status(503).send('Application build in progress. Please refresh momentarily.');
      });
    }
  }

  // Prevent any unhandled asset/script requests from returning HTML fallback
  app.get(['*.js', '*.css', '/assets/*'], (req, res) => {
    res.status(404).type('text/plain').send('Resource not found');
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Ephemeral PWA Server running on port ${PORT}`);
  });
}

startServer();
