import type SimplePeer from 'simple-peer';
import Peer from './simple-peer.js';
import { writable, get } from 'svelte/store';
import { SignalingClient } from '../signaling/client.js';
import { localStream, screenStream, audioEnabled, videoEnabled } from '../media/manager.js';
import { fetchIceServers } from '../stores/room.js';
import { deserialize, serialize, type AnyDataMessage, type DataChannelMessage } from './data-channel.js';
import { createSpeakingDetector } from '../media/audio-analysis.js';
import { readSdpIdentity } from './e2e-proof.js';
import { nameKey, stripInvisible } from './name-key.js';
import { LatestSender } from './latest-sender.js';
import { enableSending, isValidMid, localSlots, remoteSlots, sendingBlocked } from './media-slots.js';
import { holdEarlyState, type EarlyState } from './early-state.js';
import { cameraForViewer, cameraTarget, parseView, screenTarget, tuneSender, type RemoteView } from '../media/quality.js';
import {
  ICE_REBUILD_AFTER_MS,
  MAX_ACCEPTED_RESTARTS_PER_MIN,
  MAX_RESTARTS_PER_MIN,
  RECOVERY_POLL_MS,
  pinDecision,
  recoveryStep,
} from './ice-recovery.js';
import {
  initFileTransfer,
  handleFileMeta,
  handleFileChunk,
  handleFileAck,
  handleFileCancel,
  sendFile as ftSendFile,
  resetFileTransfers,
  dropRecipient,
  type FileTransferEntry,
} from './file-transfer.js';

export interface PeerConnection {
  id: string;
  displayName: string;
  peer: SimplePeer.Instance;
  stream: MediaStream | null;
  /** Session id: lets both sides tell signals for this connection apart from stale ones. */
  sid: string | null;
  initiator: boolean;
  connected: boolean;
  /**
   * Media and data flow only once this is true: the connection was verified end to end (or the
   * user explicitly allowed it, or this tab has no room key to verify with). Until then our
   * camera/mic are held back and nothing they send is shown or played.
   */
  trusted: boolean;
  /** Remote DTLS fingerprint + ICE ufrag, pinned from the first remote description. */
  pinned: { fingerprint: string; ufrag: string } | null;
  /** Tracks we want to send on each sender, applied once trusted. */
  intended: Map<RTCRtpSender, MediaStreamTrack | null>;
  /** Their shared screen (shown on the stage): set once trusted, while they announce one. */
  screenStream: MediaStream | null;
  /** The mid they announced for their screen transceiver (only ever looked up on this connection). */
  screenMid: string | null;
  screenHasAudio: boolean;
  /** Their latest screen/media state sent before we trusted them: applied in trustPeer (early-state.ts). */
  earlyState: Map<EarlyState['type'], EarlyState>;
  /** What their version supports (their `caps` message): ICE restarts (ice-recovery.ts). */
  remoteCaps: { iceRestart: boolean; screenAudio?: boolean };
  /** How they show our camera (their `view` message): sizes the camera we send them (quality.ts). */
  remoteView: RemoteView | undefined;
}

export interface ChatMessage {
  id: string;
  fromPeerId: string;
  displayName: string;
  text: string;
  timestamp: number;
  isLocal: boolean;
  fileTransfer?: FileTransferEntry;
  /** Direct message: only the sender and this recipient ever see it. */
  private?: boolean;
  /** For private messages you sent: who it went to. */
  toPeerId?: string;
  toDisplayName?: string;
}

let msgCounter = 0;
function nextMsgId(): string {
  return `msg_${Date.now()}_${++msgCounter}`;
}

export interface Reaction {
  emoji: string;
  fromPeerId: string;
  displayName: string;
  timestamp: number;
  id: string;
}

export interface AdmissionRequest {
  peerId: string;
  displayName: string;
  /** Verified by the server: the address their personal invite was emailed to. */
  email?: string;
}

export const peers = writable<Map<string, PeerConnection>>(new Map());
export const chatMessages = writable<ChatMessage[]>([]);
export const connectionState = writable<'disconnected' | 'connecting' | 'connected'>('disconnected');
export const admissionState = writable<'none' | 'waiting' | 'password' | 'denied'>('none');
export const admissionDeniedReason = writable<string>('');
/** In the call: the server has sent the room's participant list (we got past any password and lobby). */
export const admitted = writable<boolean>(false);
/** While waiting: whether the host is in the call yet. */
export const hostPresent = writable<boolean>(true);
export const passwordInvalid = writable<boolean>(false);
/** Fatal problem joining the room (room missing, full, ...). */
export const roomError = writable<string>('');
export const admissionRequests = writable<AdmissionRequest[]>([]);
export const hostStatus = writable<boolean>(false);
export const typingPeers = writable<Set<string>>(new Set());
/** Of `typingPeers`: those whose typing is a private message to you (shown only in your chat with them). */
export const privateTypingPeers = writable<Set<string>>(new Set());
export const reactions = writable<Reaction[]>([]);
export const speakingPeers = writable<Set<string>>(new Set());
/** Remote peers currently sharing their screen. */
export const sharingPeers = writable<Set<string>>(new Set());
/** What each remote peer says about their mic/camera (for muted badges and avatars). */
export const peerMediaState = writable<Map<string, { audio: boolean; video: boolean }>>(new Map());
/** Peer id of the current host (null if nobody holds the role). */
export const hostPeerIdStore = writable<string | null>(null);
/** This participant's peer id (for collaboration features). */
export const localPeerIdStore = writable<string>('');
/** The host has locked the room: the server refuses anyone new (as reported by the server). */
export const roomLocked = writable<boolean>(false);
/** The call was ended for everyone: by the host, or by you as the host. Cleared on leaving and joining. */
export const callEnded = writable<'host' | 'you' | null>(null);
/** We're in the room right now (admitted on this connection; false while reconnecting). */
export const roomJoined = writable<boolean>(false);
/** Why the server refused our last host request (lock/unlock/end/remove; '' if it didn't). */
export const hostActionError = writable<string>('');
/** Back after a long time offline: we wait for the user to choose to go back in (resumeConnection). */
export const reconnectPrompt = writable<boolean>(false);
/** How long to wait for the server to confirm a lock change or the end of the call. */
export const HOST_ACTION_TIMEOUT_MS = 6000;

const HOST_ACTION_ERRORS: Record<string, string> = {
  'Only the host can lock the room': "Couldn't lock the call: you're not the host any more.",
  'Only the host can unlock the room': "Couldn't unlock the call: you're not the host any more.",
  'Only the host can end the call': "Couldn't end the call: you're not the host any more.",
  'Only the host can remove peers': "Couldn't remove them: you're not the host any more.",
  "The room's creator can't be removed": "The person who created this room can't be removed.",
  "The owner can't be removed": "The room's owner can't be removed.",
};

/** Refusals that won't change by trying again: they end our part in the call, even before admission. */
const ENDS_THE_CALL = new Set(['Room is locked', 'Call no longer available']);

/** Clear a room error left on screen (and "call ended"), e.g. before showing another room. */
export function clearRoomError(): void {
  roomError.set('');
  callEnded.set(null);
}

// ── Extension points for collaboration features ─────────────────────────────
// Whiteboard, annotations etc. register their own data-channel message types here, so they ride
// the same end-to-end encrypted peer-to-peer channel without the server ever seeing them.

type DataHandler = (fromPeerId: string, msg: AnyDataMessage) => void;
const dataHandlers = new Map<string, DataHandler>();
/** Types that may never be re-registered (the first registration wins). */
/** Verification messages: the only ones acted on before a connection is trusted (see e2e.ts). */
const RESERVED_TYPES = new Set(['e2e-auth', 'e2e-reveal']);
const connectHandlers = new Set<(peerId: string) => void>();
const channelOpenHandlers = new Set<(peerId: string, sid: string) => void>();
const createdHandlers = new Set<(peerId: string, sid: string | null) => void>();
const securityFailureHandlers = new Set<(peerId: string, reason: string) => void>();
const leaveHandlers = new Set<(peerId: string) => void>();
const roomLeaveHandlers = new Set<() => void>();
const forcedOutHandlers = new Set<() => void>();

/** Handle every incoming message whose `type` equals `type`. */
export function registerDataHandler(type: string, handler: DataHandler): void {
  if (RESERVED_TYPES.has(type) && dataHandlers.has(type)) return;
  dataHandlers.set(type, handler);
}

/**
 * Called when a connection becomes usable: open AND trusted (verified end to end). A good time to
 * send the peer current state. Nothing reaches a peer before this.
 */
export function onPeerConnected(handler: (peerId: string) => void): () => void {
  connectHandlers.add(handler);
  return () => connectHandlers.delete(handler);
}

/** Internal (verification): the data channel opened; trust not yet established. */
export function onPeerChannelOpen(handler: (peerId: string, sid: string) => void): () => void {
  channelOpenHandlers.add(handler);
  return () => channelOpenHandlers.delete(handler);
}

/** Internal (verification): a new connection object was created for a peer. */
export function onPeerCreated(handler: (peerId: string, sid: string | null) => void): () => void {
  createdHandlers.add(handler);
  return () => createdHandlers.delete(handler);
}

/** Internal (verification): a connection was refused for a security reason (e.g. bad SDP). */
export function onPeerSecurityFailure(handler: (peerId: string, reason: string) => void): () => void {
  securityFailureHandlers.add(handler);
  return () => securityFailureHandlers.delete(handler);
}

/** The current connection to a peer, if any (verification reads its SDP/stats). */
/**
 * Whether the server gave us a TURN relay. Without one, two people whose networks block direct
 * connections (a VPN, a strict firewall, some mobile networks) can't connect at all.
 */
export function hasRelayServer(): boolean {
  return iceServers.some((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => /^turns?:/i.test(u)));
}

export function getPeerConnection(peerId: string): PeerConnection | undefined {
  return get(peers).get(peerId);
}

/**
 * Open the gate for a connection (verified, or explicitly allowed by the user). Only applies if
 * `sid` still identifies the current connection — a late result never unlocks a newer one.
 */
export function trustPeer(peerId: string, sid: string): void {
  const pc = get(peers).get(peerId);
  if (!pc || pc.sid !== sid || pc.trusted || !pc.connected) return;
  syncSenders(pc); // what each sender should carry right now (camera, mic, screen); still held
  pc.trusted = true;
  for (const [sender, track] of pc.intended) sender.replaceTrack(track).catch(() => {});
  // State they sent while we were still checking them (they trusted us first), validated as usual.
  const early = [...pc.earlyState.values()];
  pc.earlyState.clear();
  for (const msg of early) handleDataChannelMessage(peerId, msg);
  refreshRemoteMedia(pc);
  updatePeers();
  // Tell them what we're doing right now, then let features sync state.
  if (screenShareActive) sendIfConnected(pc, serialize(screenState(pc, true)));
  sendIfConnected(pc, serialize({ type: 'media-state', ...localMediaState() }));
  // We accept ICE restarts on this connection (an older version doesn't; see ice-recovery.ts).
  sendIfConnected(pc, serialize({ type: 'caps', iceRestart: true, screenAudio: true }));
  scheduleRetune(); // one more peer to send to
  for (const handler of connectHandlers) handler(peerId);
}

/**
 * A peer proved (via their verification proof) which name they chose. The proof only shows they
 * hold the room key — which every invited person does — so the name is never taken at face value:
 *  - If the server's label is that same name (possibly with the " (2)" it adds to keep names
 *    unique), the label is shown. The server can't relabel people and a peer can't drop the suffix.
 *  - Otherwise the proven name is shown instead of the label.
 * Either way no two participants are ever shown names that read the same (see resolveShownNames).
 */
export function setVerifiedName(peerId: string, sid: string, name: string): void {
  const pc = get(peers).get(peerId);
  if (!pc || pc.sid !== sid) return;
  const proven = stripInvisible(name);
  const label = serverNames.get(peerId);
  // A name with nothing visible in it proves nothing: keep the server's label.
  if (!nameKey(proven) || (label !== undefined && labelMatchesName(label, proven))) claimedNames.delete(peerId);
  else claimedNames.set(peerId, proven);
  resolveShownNames();
  updatePeers();
}

const MAX_SHOWN_NAME = 30;

function sliceCodePoints(value: string, end: number): string {
  return Array.from(value).slice(0, end).join('');
}

/** `name` with a number, the way the server does it: cut to fit, then " (n)". */
function numbered(name: string, n: number): string {
  const suffix = ` (${n})`;
  return sliceCodePoints(name, MAX_SHOWN_NAME - suffix.length).trimEnd() + suffix;
}

/** Whether the server's label is `name` itself, or exactly what the server makes of it to keep names unique. */
function labelMatchesName(label: string, name: string): boolean {
  const key = nameKey(name);
  if (!key) return false;
  if (nameKey(label) === key) return true;
  const m = label.match(/ \((\d{1,2})\)$/);
  return !!m && nameKey(numbered(name, Number(m[1]))) === nameKey(label);
}

function setShownName(peerId: string, name: string): void {
  knownNames.set(peerId, name);
  const pc = get(peers).get(peerId);
  if (pc) pc.displayName = name;
}

/**
 * Decide what every participant is called. Nobody is ever shown a name that reads the same as
 * ours or as another participant's — not through a name they proved, and not through labels a
 * misbehaving server handed out twice. Server labels come first (in a well-behaved room they are
 * already unique and are shown untouched); names that were proven but don't match their label
 * come after, so the one making the unusual claim is the one that gets numbered.
 */
function resolveShownNames(): void {
  const taken = new Set<string>([nameKey(localDisplayName)]);
  const place = (id: string, name: string) => {
    let shown = name;
    for (let n = 2; taken.has(nameKey(shown)) && n < 100; n++) shown = numbered(name, n);
    taken.add(nameKey(shown));
    setShownName(id, shown);
  };
  for (const [id, label] of serverNames) if (!claimedNames.has(id)) place(id, label);
  for (const [id, name] of claimedNames) place(id, name);
}

/** Verification messages are the only thing allowed over an untrusted connection. */
export function sendVerification(peerId: string, sid: string, msg: AnyDataMessage): void {
  const pc = get(peers).get(peerId);
  if (pc && pc.sid === sid) sendIfConnected(pc, JSON.stringify(msg), true);
}

/** Called when a peer leaves the call. */
export function onPeerLeft(handler: (peerId: string) => void): () => void {
  leaveHandlers.add(handler);
  return () => leaveHandlers.delete(handler);
}

/**
 * Called when the server ends our part in the call (removed by the host, or replaced by another
 * tab). The call itself is torn down here; the page releases the camera and forgets the room.
 */
export function onForcedOut(handler: () => void): () => void {
  forcedOutHandlers.add(handler);
  return () => forcedOutHandlers.delete(handler);
}

/** Called when we leave the room (reset collaboration state). */
export function onRoomLeft(handler: () => void): () => void {
  roomLeaveHandlers.add(handler);
  return () => roomLeaveHandlers.delete(handler);
}

/** Peers whose connection failed end-to-end verification: never reconnect to them this call. */
const blockedPeers = new Set<string>();

/** Close and refuse any further connection to this peer for the rest of the call. */
export function blockPeer(peerId: string): void {
  blockedPeers.add(peerId);
  destroyPeerConnection(peerId);
}

export function sendData(peerId: string, msg: AnyDataMessage): void {
  sendDataToPeer(peerId, JSON.stringify(msg));
}

export function broadcastData(msg: AnyDataMessage): void {
  broadcastToAllPeers(JSON.stringify(msg));
}

export function getLocalPeerId(): string {
  return localPeerId;
}

export function getLocalDisplayName(): string {
  return localDisplayName;
}

/** Server-verified display name for a peer (or "You" for ourselves). */
export function peerDisplayName(peerId: string): string {
  if (peerId === localPeerId) return localDisplayName;
  return knownNames.get(peerId) ?? get(peers).get(peerId)?.displayName ?? 'Someone';
}

const FATAL_ERRORS: Record<string, string> = {
  'Room does not exist': "This room doesn't exist (or everyone has left). Check the code or create a new room.",
  'Room is full': 'This room is full (6 people max).',
  'Peer ID already in use': 'You are already in this room in another tab.',
  'Too many people waiting to join': 'Too many people are waiting to join. Try again shortly.',
  'Invite required': 'This is a private server. You need an invite link from the owner to join.',
  'Invite expired': 'This invite link has expired. Ask the person who invited you for a new one.',
  'Invalid invite': "This invite link isn't valid. Check you copied the whole link.",
  'Server misconfigured': 'The server is not set up correctly. Tell the owner.',
  'Cannot connect': "Can't reach the call server. Check your internet connection, and that you opened the whole invite link.",
  'Too many password attempts': 'Too many wrong passwords for this room. Try again in a few minutes.',
  'Removed by host': 'The host removed you from this call.',
  'Room is locked': 'This call is locked by the host, so nobody new can join. Ask the host to unlock it, then open the link again.',
  'Call no longer available': 'This call is no longer available.',
  'Too many new rooms': 'Too many new rooms were opened from your network. Try again in a few minutes.',
};

/** "Can't reach the call server" clears itself on reconnect; every other room error ends the call. */
export function isTransientRoomError(message: string): boolean {
  return message === FATAL_ERRORS['Cannot connect'];
}

/** Plain-words version of a server error (e.g. 'Invite expired'), if it's one we know. */
export function friendlyJoinError(message: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(FATAL_ERRORS, message) ? FATAL_ERRORS[message] : undefined;
}

let iceServers: RTCIceServer[] = [];
let iceRefreshTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * TURN credentials expire (the server's `ttl`). Fetch fresh ones before then and hand them to every
 * connection, so long calls that go through the relay keep working.
 */
function scheduleIceRefresh(ttl: number | undefined, token: string | undefined, generation: number, retryInMs?: number): void {
  if (iceRefreshTimer) clearTimeout(iceRefreshTimer);
  iceRefreshTimer = null;
  if (!ttl) return;
  const delay = retryInMs ?? Math.max(30, ttl * 0.8) * 1000;
  iceRefreshTimer = setTimeout(async () => {
    const fresh = await fetchIceServers(token);
    if (generation !== joinGeneration) return;
    if (!fresh.ok) {
      // Refused or unreachable right now: keep the servers we have (replacing them with the
      // fallback would drop the relay from every connection) and try again in a minute.
      scheduleIceRefresh(ttl, token, generation, 60_000);
      return;
    }
    iceServers = fresh.servers;
    for (const pc of get(peers).values()) {
      const rtc = (pc.peer as unknown as { _pc?: RTCPeerConnection })._pc;
      try {
        rtc?.setConfiguration({ ...rtc.getConfiguration(), iceServers });
      } catch {
        // Some browsers refuse certain changes; the connection keeps its current servers.
      }
    }
    scheduleIceRefresh(fresh.ttl, token, generation);
  }, Math.min(delay, 2 ** 31 - 1));
}
/** "Hide my IP": only use the TURN relay, so other participants never learn your address. */
let relayOnly = false;

let signalingClient: SignalingClient | null = null;
let localPeerId: string = '';
let localDisplayName: string = '';
let currentRoomId: string = '';
const unsubscribers: (() => void)[] = [];
const disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
/**
 * Peers the server lists as in the room right now (room-peers, peer-joined; peer-left removes).
 * A direct connection that closes for one of them is rebuilt; for anyone else it's simply gone.
 */
const presentPeers = new Set<string>();
/**
 * The server said these peers left, but our direct connection to them was still working: kept for
 * LEFT_GRACE_MS in case it was only their signaling connection that dropped (a network blip, a
 * server restart or deploy). If they come back meanwhile, the call carries on untouched.
 */
const leftGrace = new Map<string, ReturnType<typeof setTimeout>>();
const LEFT_GRACE_MS = 15_000;
/** When each peer's direct connection went down (ICE "disconnected"), while it's being recovered. */
const iceDownSince = new Map<string, number>();
/** Our ICE restarts (or requests for one) per peer, for spacing and limits (ice-recovery.ts). */
const iceRestartTimes = new Map<string, number[]>();
/** ICE restarts we accepted from each peer in the last minute. */
const acceptedRestarts = new Map<string, number[]>();
const speakingDetectorCleanups = new Map<string, () => void>();
/** Display names shown for each peer (the server's label, or a name they proved; see setVerifiedName). */
const knownNames = new Map<string, string>();
/** The label the signaling server gave each peer (unique within the room). */
const serverNames = new Map<string, string>();
/** Names peers proved that don't match the server's label; shown made unique (see setVerifiedName). */
const claimedNames = new Map<string, string>();
let localSpeakingCleanup: (() => void) | null = null;
/** Bumped by every join/leave so an in-flight joinRoom can tell it has been superseded. */
let joinGeneration = 0;
/** We (as host) asked the server to end the call, so its `room-ended` is our own doing. */
let endRequested = false;
let endRequestTimer: ReturnType<typeof setTimeout> | null = null;
/** We were the host of a locked room when our connection dropped: lock it again if it came back open. */
let relockOnRejoin = false;

function clearEndRequest(): void {
  endRequested = false;
  if (endRequestTimer) clearTimeout(endRequestTimer);
  endRequestTimer = null;
}

// Anything a participant sends us is untrusted. Bound size and rate per peer so a misbehaving
// participant can't freeze or crash everyone else's tab.
const MAX_DATA_MESSAGE_BYTES = 256 * 1024;
const DATA_BURST = 600;
const DATA_PER_SECOND = 300;
const dataBuckets = new Map<string, { tokens: number; at: number }>();

function allowData(peerId: string): boolean {
  const now = Date.now();
  const b = dataBuckets.get(peerId) ?? { tokens: DATA_BURST, at: now };
  b.tokens = Math.min(DATA_BURST, b.tokens + ((now - b.at) / 1000) * DATA_PER_SECOND);
  b.at = now;
  dataBuckets.set(peerId, b);
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

// Per-peer byte budget and per-type limits for chatty message types.
const BYTES_PER_SECOND = 8 * 1024 * 1024;
const byteBuckets = new Map<string, { tokens: number; at: number }>();
const TYPE_LIMITS: Record<string, number> = {
  chat: 5,
  reaction: 5,
  typing: 5,
  'screen-state': 2,
  'media-state': 2,
  'room-name': 1,
  // A few files at once is normal; a stream of announcements/cancellations is a flood.
  'file-meta': 2,
  'file-cancel': 4,
  // One of each per connection session.
  'e2e-auth': 2,
  'e2e-reveal': 2,
  caps: 1,
  // How they show our camera: at most one a second (view-size.ts).
  view: 2,
};
const typeBuckets = new Map<string, { tokens: number; at: number }>();
/**
 * File chunks and their acks have their own message budget (their bytes still count against
 * BYTES_PER_SECOND): a transfer can't use up the budget chat, drawing and media state share, and
 * they can't starve a transfer either. Senders pace chunks well below this (file-transfer.ts).
 */
const BULK_PER_SECOND = 600;
const BULK_BURST = 1200;
const bulkBuckets = new Map<string, { tokens: number; at: number }>();
/** Senders always serialize `type` first, so the budget is picked before parsing; checked after. */
const BULK_PREFIXES = ['{"type":"file-chunk"', '{"type":"file-ack"'];

function take(map: Map<string, { tokens: number; at: number }>, key: string, perSecond: number, burst: number, cost = 1): boolean {
  const now = Date.now();
  const b = map.get(key) ?? { tokens: burst, at: now };
  b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
  b.at = now;
  map.set(key, b);
  if (b.tokens < cost) return false;
  b.tokens -= cost;
  return true;
}

function allowBytes(peerId: string, size: number): boolean {
  return take(byteBuckets, peerId, BYTES_PER_SECOND, BYTES_PER_SECOND * 2, size);
}

function allowType(peerId: string, type: string): boolean {
  const limit = TYPE_LIMITS[type];
  return limit === undefined || take(typeBuckets, `${peerId}:${type}`, limit, limit * 2);
}

/** Remote-requested renegotiations per peer per minute. */
const MAX_RENEGOTIATIONS_PER_MIN = 6;
const renegotiations = new Map<string, number[]>();

/** Strip characters that can fake or hide text in the UI (bidi overrides, zero-width…). */
export function cleanPeerText(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff]/g, '').replace(/\n{3,}/g, '\n\n');
}

/** New connection sessions a peer may start per minute (stops offer floods). */
const MAX_REMOTE_SESSIONS_PER_MIN = 10;
const remoteSessionStarts = new Map<string, number[]>();

const MAX_CHAT_MESSAGES = 500;
/** Reactions are limited to the picker's set (no arbitrary floating text). */
export const REACTION_EMOJI = ['\u{1F44D}', '\u{2764}\u{FE0F}', '\u{1F602}', '\u{1F44F}', '\u{1F525}', '\u{1F4AF}'];
const ALLOWED_REACTIONS = new Set(REACTION_EMOJI);
const MAX_REACTIONS_ON_SCREEN = 30;

function newSid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The server's label for a peer: what we show until (and unless) they prove a different name.
 * Every arrival re-settles the names, so a newcomer's label can't end up reading the same as a
 * name someone already present is shown under.
 */
function noteServerName(peerId: string, name: string): void {
  // The server already strips invisible and direction-override characters; don't rely on it.
  serverNames.set(peerId, typeof name === 'string' ? stripInvisible(name).slice(0, 4 * MAX_SHOWN_NAME) : 'Peer');
  resolveShownNames();
  updatePeers();
}

// Data channel helpers
function sendIfConnected(pc: PeerConnection, data: string, beforeTrust = false): void {
  if (!pc.connected || (!pc.trusted && !beforeTrust)) return;
  try {
    pc.peer.send(data);
  } catch {
    // channel closed mid-send
  }
}

function broadcastToAllPeers(data: string): void {
  for (const [, pc] of get(peers)) sendIfConnected(pc, data);
}

function sendDataToPeer(peerId: string, data: string): void {
  const pc = get(peers).get(peerId);
  if (pc) sendIfConnected(pc, data);
}

function updatePeers(): void {
  peers.update((map) => new Map(map));
}

export interface JoinOptions {
  serverUrl: string;
  roomId: string;
  peerId: string;
  secret: string;
  displayName: string;
  isCreator?: boolean;
  password?: string;
  /** Private instances: invite or host token. */
  token?: string;
  /** Only connect through the relay (hides your IP address from other participants). */
  relayOnly?: boolean;
}

export async function joinRoom(opts: JoinOptions): Promise<void> {
  const { serverUrl, roomId, peerId, secret, displayName, isCreator = false, password, token } = opts;
  relayOnly = !!opts.relayOnly;
  const generation = ++joinGeneration;
  localPeerId = peerId;
  localPeerIdStore.set(peerId);
  localDisplayName = displayName;
  currentRoomId = roomId;
  connectionState.set('connecting');
  admissionState.set('none');
  admitted.set(false);
  admissionDeniedReason.set('');
  passwordInvalid.set(false);
  roomError.set('');
  admissionRequests.set([]);
  hostStatus.set(false);
  roomLocked.set(false);
  callEnded.set(null);
  roomJoined.set(false);
  hostActionError.set('');
  reconnectPrompt.set(false);
  clearEndRequest();
  relockOnRejoin = false;
  knownNames.clear();
  serverNames.clear();
  claimedNames.clear();

  // Chat lives only in this tab's memory: it is never written to storage, so nothing of the
  // conversation is left behind when the call ends (a page refresh starts with an empty chat).
  chatMessages.set([]);
  try {
    sessionStorage.removeItem(`vchat_chat_${roomId}`); // left by earlier versions
  } catch {
    // storage unavailable
  }
  initFileTransfer(sendDataToPeer, broadcastToAllPeers);

  const ice = await fetchIceServers(token);
  if (generation !== joinGeneration) return; // left (or re-joined) while we were fetching
  iceServers = ice.servers;
  scheduleIceRefresh(ice.ttl, token, generation);

  // Attach speaking detector to local stream
  const stream = get(localStream);
  if (stream && stream.getAudioTracks().length > 0) {
    localSpeakingCleanup = createSpeakingDetector(stream, (isSpeaking) => {
      speakingPeers.update((s) => {
        const next = new Set(s);
        if (isSpeaking) next.add('local');
        else next.delete('local');
        return next;
      });
    });
  }

  const client = new SignalingClient(serverUrl);
  signalingClient = client;
  const on = (type: string, handler: Parameters<SignalingClient['on']>[1]) =>
    unsubscribers.push(client.on(type, handler));

  on('connected', () => {
    connectionState.set('connected');
    if (get(roomError) === FATAL_ERRORS['Cannot connect']) roomError.set('');
  });
  on('disconnected', () => connectionState.set('disconnected'));
  // Removed by the host: the server sends 'removed' and then closes the connection.
  // Either way our part in the call is over: end it now (connections, chat, files, whiteboard, keys)
  // instead of leaving it all in the tab until "Back to home" is clicked.
  const forceOut = (message: string) => {
    roomError.set(message);
    // After this event has been delivered to every listener.
    queueMicrotask(() => {
      if (generation !== joinGeneration) return;
      leaveRoom({ keepError: true });
      for (const handler of forcedOutHandlers) handler();
    });
  };
  on('removed', () => forceOut(FATAL_ERRORS['Removed by host']));
  on('replaced', () => forceOut('You joined this call from another tab or window, so this one was disconnected.'));
  // The host ended the call for everyone (participants and waiting guests). The signaling client has
  // already stopped reconnecting; tear the call down like leaving does.
  on('room-ended', () => {
    callEnded.set(endRequested ? 'you' : 'host');
    forceOut(endRequested ? 'You ended the call for everyone.' : 'The host ended the call.');
  });
  on('lock-changed', (event) => {
    roomLocked.set(event.locked === true);
    hostActionError.set('');
    relockOnRejoin = false;
  });
  on('disconnected', () => roomJoined.set(false));
  // Back after a long time offline: the signaling client waits for the user (resumeConnection).
  on('reconnect-needed', () => reconnectPrompt.set(true));
  // Rejoined as host, but the room came back unlocked (it emptied, or the server restarted): we
  // locked it, so lock it again. (The server answers room-peers, then lock-changed if it's still
  // locked, then host-changed.)
  on('host-changed', (event) => {
    if (relockOnRejoin && event.hostPeerId === localPeerId && !get(roomLocked)) signalingClient?.setRoomLocked(true);
    relockOnRejoin = false;
  });
  on('error', (event) => {
    const hostError = HOST_ACTION_ERRORS[String(event.message)];
    if (hostError) hostActionError.set(hostError);
    if (event.message === 'Only the host can end the call') clearEndRequest();
  });

  on('room-peers', (event) => {
    admissionState.set('none');
    admitted.set(true);
    roomError.set('');
    reconnectPrompt.set(false);
    relockOnRejoin = get(roomLocked) && get(hostStatus);
    roomLocked.set(false); // the server follows up with lock-changed if the room is locked
    // (Re-)entering: anyone still waiting is sent to the host again right after this, so drop
    // requests from people who gave up while we were away.
    admissionRequests.set([]);
    roomJoined.set(true);
    const existingPeers = event.peers as { id: string; displayName: string }[];
    // After a reconnect, drop anyone who left while we were away.
    const listed = new Set(existingPeers.map((p) => p.id));
    presentPeers.clear();
    for (const id of listed) presentPeers.add(id);
    for (const id of [...get(peers).keys(), ...leftGrace.keys()]) if (!listed.has(id)) destroyPeerConnection(id);
    for (const p of existingPeers) {
      noteServerName(p.id, p.displayName);
      cancelLeftGrace(p.id);
      // Only our signaling connection dropped: a verified, working connection carries on as is
      // (no new handshake, no gap in audio or video). One that's down but can be restarted in place
      // is kept too, and restarted now that offers can get through again.
      if (keepable(p.id)) {
        if (!directlyConnected(p.id)) recoverPeer(p.id);
        continue;
      }
      createPeerConnection(p.id, p.displayName, true);
    }
  });

  on('peer-joined', (event) => {
    const { peerId: newPeerId, displayName: name } = event as unknown as { peerId: string; displayName: string };
    noteServerName(newPeerId, name);
    presentPeers.add(newPeerId);
    cancelLeftGrace(newPeerId);
    // Back after a signaling blip with the call still flowing (or recoverable in place): keep it.
    // (A new tab of theirs sends an offer with a new session id, which replaces this connection in
    // handleSignal.)
    if (keepable(newPeerId)) {
      if (!directlyConnected(newPeerId)) recoverPeer(newPeerId); // they can get our restart offer now
      return;
    }
    // The newcomer sends the offer; we wait for it.
    createPeerConnection(newPeerId, name, false);
  });

  on('peer-left', (event) => {
    const { peerId: leftPeerId, reason } = event as unknown as { peerId: string; reason?: string };
    presentPeers.delete(leftPeerId);
    // Removed by the host: cut them off at once, working connection or not.
    if (reason === 'removed') {
      if (get(peers).has(leftPeerId) || leftGrace.has(leftPeerId)) destroyPeerConnection(leftPeerId);
      return;
    }
    if (!keepable(leftPeerId)) {
      destroyPeerConnection(leftPeerId);
      return;
    }
    // Their direct connection still works (or can be restarted in place): it may only be their
    // signaling connection that dropped, or both, briefly (a network switch).
    // If they leave for real, the connection closes (and is dropped) well before this runs out.
    cancelLeftGrace(leftPeerId);
    leftGrace.set(
      leftPeerId,
      setTimeout(() => {
        leftGrace.delete(leftPeerId);
        if (generation === joinGeneration && !presentPeers.has(leftPeerId)) destroyPeerConnection(leftPeerId);
      }, LEFT_GRACE_MS)
    );
  });

  on('signal', (event) => {
    const { fromPeerId, signal } = event as unknown as { fromPeerId: string; signal: unknown };
    handleSignal(fromPeerId, signal);
  });

  on('host-changed', (event) => {
    const { hostPeerId } = event as unknown as { hostPeerId: string };
    hostStatus.set(hostPeerId === localPeerId);
    hostPresent.set(!!hostPeerId);
    hostPeerIdStore.set(hostPeerId ?? null);
    if (hostPeerId !== localPeerId) admissionRequests.set([]);
  });

  on('waiting-for-admission', (event) => {
    hostPresent.set(event.hostPresent !== false);
    admissionState.set('waiting');
  });
  on('admission-granted', () => admissionState.set('none'));

  on('admission-denied', (event) => {
    const { reason } = event as { reason?: string };
    admissionDeniedReason.set(reason ?? '');
    admissionState.set('denied');
  });

  on('admission-request', (event) => {
    const { peerId: reqPeerId, displayName: reqName, email } = event as unknown as AdmissionRequest;
    const verifiedEmail = typeof email === 'string' && email.length <= 254 ? cleanPeerText(email) : undefined;
    const shownName = typeof reqName === 'string' ? stripInvisible(reqName).slice(0, 4 * MAX_SHOWN_NAME) : '';
    admissionRequests.update((reqs) => [
      ...reqs.filter((r) => r.peerId !== reqPeerId),
      { peerId: reqPeerId, displayName: shownName || 'Guest', ...(verifiedEmail ? { email: verifiedEmail } : {}) },
    ]);
  });

  on('admission-cancelled', (event) => {
    const { peerId: reqPeerId } = event as unknown as { peerId: string };
    admissionRequests.update((reqs) => reqs.filter((r) => r.peerId !== reqPeerId));
  });

  on('password-required', (event) => {
    passwordInvalid.set(!!event.invalid);
    admissionState.set('password');
  });

  on('error', (event) => {
    const message = String(event.message ?? '');
    const friendly = FATAL_ERRORS[message] ?? (message.startsWith('Invalid roomId') ? 'That room code is not valid.' : '');
    if (!friendly) {
      console.warn('Signaling error:', message);
      return;
    }
    // Once in the call, a fatal error (the invite expired by the time we reconnected, the room is
    // full…) ends it like a removal: connections, remote audio, picture-in-picture, wake lock and
    // devices all go now. So do refusals that won't change (locked, no longer available).
    if (ENDS_THE_CALL.has(message) || (get(admitted) && !isTransientRoomError(friendly))) forceOut(friendly);
    else roomError.set(friendly);
  });

  // Tell peers when we mute/unmute or turn the camera on/off. They accept 2 of these a second, so
  // send at most one per 500ms, always the latest state, and never skip a moment the mic was on.
  const mediaStateSender = new LatestSender({
    intervalMs: 500,
    read: localMediaState,
    send: (state) => broadcastToAllPeers(serialize({ type: 'media-state', ...state })),
    // A mic or camera that came on, even for one quick hold-to-talk tap, is always announced:
    // peers must never see "muted" for a moment when they actually heard us.
    latch: (state, sent) => (state.audio && !sent?.audio) || (state.video && !sent?.video),
  });
  unsubscribers.push(() => mediaStateSender.cancel());
  const publishMediaState = () => mediaStateSender.notify();
  unsubscribers.push(audioEnabled.subscribe(publishMediaState));
  unsubscribers.push(videoEnabled.subscribe(publishMediaState));
  unsubscribers.push(localStream.subscribe(publishMediaState));
  // Senders follow the local stream: camera turned off (track gone) or on again, camera switched.
  unsubscribers.push(localStream.subscribe(() => syncAllSenders()));

  client.enterRoom({ roomId, peerId, displayName, secret, password, token, isCreator });
  client.connect();
}

function localMediaState(): { audio: boolean; video: boolean } {
  const stream = get(localStream);
  return {
    audio: !!stream?.getAudioTracks().length && get(audioEnabled),
    video: !!stream?.getVideoTracks().length && get(videoEnabled),
  };
}

export function submitRoomPassword(password: string): void {
  passwordInvalid.set(false);
  admissionState.set('none');
  signalingClient?.retryWithPassword(password);
}

/**
 * End our part in the call and forget it. Any room error left on screen goes too, so it can't cover
 * the next room opened in this tab; only a forced exit (`keepError`) leaves its message up.
 */
export function leaveRoom(opts: { keepError?: boolean } = {}): void {
  joinGeneration++;
  if (!opts.keepError) clearRoomError();
  if (iceRefreshTimer) clearTimeout(iceRefreshTimer);
  iceRefreshTimer = null;
  for (const cleanup of speakingDetectorCleanups.values()) cleanup();
  speakingDetectorCleanups.clear();
  if (localSpeakingCleanup) {
    localSpeakingCleanup();
    localSpeakingCleanup = null;
  }

  currentRoomId = '';

  for (const timer of disconnectTimers.values()) clearTimeout(timer);
  disconnectTimers.clear();
  for (const timer of leftGrace.values()) clearTimeout(timer);
  leftGrace.clear();
  presentPeers.clear();
  iceDownSince.clear();
  iceRestartTimes.clear();
  acceptedRestarts.clear();
  for (const timer of typingTimers.values()) clearTimeout(timer);
  typingTimers.clear();
  dataBuckets.clear();
  byteBuckets.clear();
  bulkBuckets.clear();
  typeBuckets.clear();
  renegotiations.clear();
  remoteSessionStarts.clear();
  blockedPeers.clear();
  reconnectAttempts.clear();
  if (retuneTimer) clearTimeout(retuneTimer);
  retuneTimer = null;
  watchScreenSize(false);

  const peerMap = get(peers);
  peers.set(new Map());
  for (const [, pc] of peerMap) pc.peer.destroy();

  for (const unsub of unsubscribers) unsub();
  unsubscribers.length = 0;

  if (signalingClient) {
    signalingClient.leaveRoom();
    signalingClient.disconnect();
    signalingClient = null;
  }

  cleanupMixedAudio();
  screenShareActive = false;
  resetFileTransfers();

  connectionState.set('disconnected');
  admissionState.set('none');
  admitted.set(false);
  admissionRequests.set([]);
  hostStatus.set(false);
  roomLocked.set(false);
  roomJoined.set(false);
  hostActionError.set('');
  reconnectPrompt.set(false);
  clearEndRequest();
  relockOnRejoin = false;
  typingPeers.set(new Set());
  privateTypingPeers.set(new Set());
  reactions.set([]);
  speakingPeers.set(new Set());
  sharingPeers.set(new Set());
  peerMediaState.set(new Map());
  hostPeerIdStore.set(null);
  // Nothing of the call stays in this tab's memory either.
  chatMessages.set([]);
  knownNames.clear();
  serverNames.clear();
  claimedNames.clear();
  localDisplayName = '';
  iceServers = [];
  for (const handler of roomLeaveHandlers) handler();
}

export function admitPeer(peerId: string): void {
  signalingClient?.admitPeer(peerId);
  admissionRequests.update((reqs) => reqs.filter((r) => r.peerId !== peerId));
}

/** Host only: remove someone from the call. */
export function removePeer(peerId: string): void {
  signalingClient?.removePeer(peerId);
}

export function denyPeer(peerId: string): void {
  signalingClient?.denyPeer(peerId);
  admissionRequests.update((reqs) => reqs.filter((r) => r.peerId !== peerId));
}

/**
 * Host only (enforced by the server): refuse, or allow again, anyone new joining. `roomLocked`
 * changes only when the server confirms. Returns false if we're not connected right now.
 */
export function setRoomLocked(locked: boolean): boolean {
  hostActionError.set('');
  if (!get(roomJoined)) return false;
  return signalingClient?.setRoomLocked(locked) ?? false;
}

/** Host only (enforced by the server): end the call for everyone. Returns false if not connected. */
export function endCallForEveryone(): boolean {
  hostActionError.set('');
  clearEndRequest();
  if (!signalingClient || !get(roomJoined)) return false;
  endRequested = signalingClient.endRoom();
  // No answer in time (the host menu says so): a later room-ended isn't taken as our own doing.
  if (endRequested) endRequestTimer = setTimeout(clearEndRequest, HOST_ACTION_TIMEOUT_MS);
  return endRequested;
}

/** Back after a long time offline: the user chose to go back into the call. */
export function resumeConnection(): void {
  reconnectPrompt.set(false);
  signalingClient?.resumeAfterLongOffline();
}

/**
 * Send a chat message to everyone, or privately to one participant (`toPeerId`).
 * Private messages go only over the data channel to that person — nobody else receives them.
 * Returns false if a private recipient isn't connected.
 */
export function sendChatMessage(text: string, toPeerId?: string): boolean {
  if (!text.trim()) return false;

  const msg: DataChannelMessage = {
    type: 'chat',
    text,
    fromPeerId: localPeerId,
    displayName: localDisplayName,
    timestamp: Date.now(),
    ...(toPeerId ? { private: true } : {}),
  };

  if (toPeerId) {
    const recipient = get(peers).get(toPeerId);
    if (!recipient?.connected) return false;
    sendDataToPeer(toPeerId, serialize(msg));
  } else {
    broadcastToAllPeers(serialize(msg));
  }

  chatMessages.update((msgs) => [
    ...msgs,
    {
      id: nextMsgId(),
      fromPeerId: localPeerId,
      displayName: localDisplayName,
      text,
      timestamp: Date.now(),
      isLocal: true,
      ...(toPeerId ? { private: true, toPeerId, toDisplayName: peerDisplayName(toPeerId) } : {}),
    },
  ].slice(-MAX_CHAT_MESSAGES));

  return true;
}

/** While writing a private message, only the recipient sees that you're typing. */
export function sendTypingIndicator(isTyping: boolean, toPeerId?: string): void {
  const msg: DataChannelMessage = {
    type: 'typing',
    isTyping,
    fromPeerId: localPeerId,
    ...(toPeerId ? { private: true } : {}),
  };
  if (toPeerId) sendDataToPeer(toPeerId, serialize(msg));
  else broadcastToAllPeers(serialize(msg));
}

export function sendReaction(emoji: string): void {
  const msg: DataChannelMessage = {
    type: 'reaction',
    emoji,
    fromPeerId: localPeerId,
    displayName: localDisplayName,
    timestamp: Date.now(),
  };
  broadcastToAllPeers(serialize(msg));

  // Add locally too
  const id = `${Date.now()}_${Math.random()}`;
  reactions.update((r) => [...r, { emoji, fromPeerId: localPeerId, displayName: localDisplayName, timestamp: Date.now(), id }]);
  setTimeout(() => {
    reactions.update((r) => r.filter((x) => x.id !== id));
  }, 2500);
}

/** Send a file to everyone, or only to `toPeerId` (it goes straight to them, never via a server). */
export function sendFileToRoom(file: File, toPeerId?: string): string | null {
  // Only peers whose data channel is open will receive the file; waiting on others would stall it.
  const peerIds = Array.from(get(peers).values())
    .filter((pc) => pc.connected && (!toPeerId || pc.id === toPeerId))
    .map((pc) => pc.id);
  return ftSendFile(file, peerIds, localPeerId, localDisplayName, toPeerId ? { peerId: toPeerId, displayName: peerDisplayName(toPeerId) } : undefined);
}

// Typing indicator timers
const typingTimers = new Map<string, ReturnType<typeof setTimeout>>();

function handleDataChannelMessage(fromPeerId: string, anyMsg: DataChannelMessage | AnyDataMessage): void {
  const handler = dataHandlers.get(anyMsg.type);
  if (handler) {
    handler(fromPeerId, anyMsg as AnyDataMessage);
    return;
  }
  const msg = anyMsg as DataChannelMessage;
  switch (msg.type) {
    case 'caps': {
      const pc = get(peers).get(fromPeerId);
      if (pc) {
        pc.remoteCaps = { iceRestart: msg.iceRestart === true, screenAudio: msg.screenAudio === true };
        syncSenders(pc);
      }
      break;
    }
    case 'view': {
      // How they show our camera: we send them no bigger than that (never more than their share).
      const pc = get(peers).get(fromPeerId);
      const view = parseView(msg);
      if (!pc || !view) break;
      const changed = JSON.stringify(view) !== JSON.stringify(pc.remoteView);
      pc.remoteView = view;
      if (changed) scheduleRetune();
      break;
    }
    case 'media-state': {
      const next = { audio: msg.audio !== false, video: msg.video !== false };
      const prev = get(peerMediaState).get(fromPeerId);
      if (prev && prev.audio === next.audio && prev.video === next.video) break; // no change
      peerMediaState.update((m) => new Map(m).set(fromPeerId, next));
      break;
    }
    case 'screen-state': {
      const sharing = msg.sharing === true;
      // Which of *their* video transceivers is the screen. It's only looked up on this peer's own
      // connection (remoteSlots), so nobody can label anyone else's video.
      const pc = get(peers).get(fromPeerId);
      const mid = sharing && isValidMid(msg.mid) ? msg.mid : null;
      const hasAudio = !!mid && msg.audio === true;
      if (pc && (pc.screenMid !== mid || pc.screenHasAudio !== hasAudio)) {
        pc.screenHasAudio = hasAudio;
        pc.screenMid = mid;
        refreshRemoteMedia(pc);
      }
      if (get(sharingPeers).has(fromPeerId) === sharing) break; // no change
      sharingPeers.update((s) => {
        const next = new Set(s);
        if (sharing) next.add(fromPeerId);
        else next.delete(fromPeerId);
        return next;
      });
      break;
    }
    case 'chat': {
      if (typeof msg.text !== 'string' || !msg.text.trim()) break;
      chatMessages.update((msgs) => [
        ...msgs,
        {
          id: nextMsgId(),
          fromPeerId,
          // Use the server-verified name; peers can't impersonate each other in chat.
          displayName: knownNames.get(fromPeerId) ?? 'Peer',
          text: cleanPeerText(msg.text.slice(0, 5000)),
          timestamp: Date.now(),
          isLocal: false,
          ...(msg.private ? { private: true } : {}),
        },
      ].slice(-MAX_CHAT_MESSAGES));

      // Clear typing indicator for this peer
      typingPeers.update((s) => {
        const next = new Set(s);
        next.delete(fromPeerId);
        return next;
      });
      break;
    }
    case 'typing': {
      const pid = fromPeerId;
      if (msg.isTyping) {
        typingPeers.update((s) => new Set(s).add(pid));
        const isPrivate = msg.private === true;
        if (get(privateTypingPeers).has(pid) !== isPrivate) {
          privateTypingPeers.update((s) => {
            const next = new Set(s);
            if (isPrivate) next.add(pid);
            else next.delete(pid);
            return next;
          });
        }
        // Auto-clear after 3s
        const existing = typingTimers.get(pid);
        if (existing) clearTimeout(existing);
        typingTimers.set(pid, setTimeout(() => {
          typingPeers.update((s) => {
            const next = new Set(s);
            next.delete(pid);
            return next;
          });
          typingTimers.delete(pid);
        }, 3000));
      } else {
        typingPeers.update((s) => {
          const next = new Set(s);
          next.delete(pid);
          return next;
        });
        const existing = typingTimers.get(pid);
        if (existing) {
          clearTimeout(existing);
          typingTimers.delete(pid);
        }
      }
      break;
    }
    case 'reaction': {
      if (typeof msg.emoji !== 'string' || !ALLOWED_REACTIONS.has(msg.emoji)) break;
      const id = `${Date.now()}_${Math.random()}`;
      reactions.update((r) => [
        ...r.slice(-(MAX_REACTIONS_ON_SCREEN - 1)),
        {
          emoji: msg.emoji,
          fromPeerId,
          displayName: knownNames.get(fromPeerId) ?? 'Peer',
          timestamp: Date.now(),
          id,
        },
      ]);
      setTimeout(() => {
        reactions.update((r) => r.filter((x) => x.id !== id));
      }, 2500);
      break;
    }
    case 'file-meta':
      handleFileMeta(msg, fromPeerId, knownNames.get(fromPeerId) ?? 'Peer');
      break;
    case 'file-chunk':
      handleFileChunk(msg, fromPeerId);
      break;
    case 'file-ack':
      handleFileAck(msg, fromPeerId);
      break;
    case 'file-cancel':
      handleFileCancel(msg, fromPeerId);
      break;
  }
}

// ── Outgoing media: microphone, camera and shared screen ─────────────────────────
// Connections reserve transceivers for microphone, camera, shared video and shared audio. What
// each one should carry is worked out from the local state and applied through setSenderTrack, so
// nothing is sent before the connection is verified. The screen goes out next to the camera.
let screenShareActive = false;

// Only legacy receivers need a single mixed track for microphone and shared audio.
let mixedAudioCtx: AudioContext | null = null;
let mixedAudioDest: MediaStreamAudioDestinationNode | null = null;

function createMixedAudioTrack(micStream: MediaStream, screen: MediaStream): MediaStreamTrack {
  cleanupMixedAudio();
  mixedAudioCtx = new AudioContext();
  mixedAudioCtx.resume().catch(() => {});
  mixedAudioDest = mixedAudioCtx.createMediaStreamDestination();

  mixedAudioCtx.createMediaStreamSource(micStream).connect(mixedAudioDest);
  mixedAudioCtx.createMediaStreamSource(screen).connect(mixedAudioDest);

  return mixedAudioDest.stream.getAudioTracks()[0];
}

function cleanupMixedAudio(): void {
  if (mixedAudioCtx) {
    mixedAudioDest?.stream.getTracks().forEach((track) => track.stop());
    void mixedAudioCtx.close().catch(() => {});
    mixedAudioCtx = null;
    mixedAudioDest = null;
  }
}

function rtcOf(pc: PeerConnection): RTCPeerConnection | null {
  return (pc.peer as unknown as { _pc?: RTCPeerConnection | null })._pc ?? null;
}

function transceiversOf(pc: PeerConnection): RTCRtpTransceiver[] {
  try {
    return rtcOf(pc)?.getTransceivers() ?? [];
  } catch {
    return []; // connection already closed
  }
}

function microphoneTrack(): MediaStreamTrack | null {
  return get(localStream)?.getAudioTracks()[0] ?? null;
}

/** Older clients play all audio on the microphone slot. A microphone-free share needs no mixer. */
function legacyAudioTrack(screen: MediaStream): MediaStreamTrack | null {
  const mic = get(localStream);
  if (!mic?.getAudioTracks().length) return screen.getAudioTracks()[0] ?? null;
  try {
    return mixedAudioDest?.stream.getAudioTracks()[0] ?? createMixedAudioTrack(mic, screen);
  } catch (e) {
    cleanupMixedAudio();
    console.warn('Could not mix audio for an older client:', e);
    return microphoneTrack();
  }
}

/** The camera, only while it's on (turning it off stops the track and removes it). */
function outgoingCameraTrack(): MediaStreamTrack | null {
  if (!get(videoEnabled)) return null;
  return get(localStream)?.getVideoTracks().find((t) => t.readyState === 'live') ?? null;
}

function outgoingScreenTrack(): MediaStreamTrack | null {
  if (!screenShareActive) return null;
  return get(screenStream)?.getVideoTracks().find((t) => t.readyState === 'live') ?? null;
}

/** Point each of this connection's senders at what it should carry right now (held back until trusted). */
function syncSenders(pc: PeerConnection): void {
  const slots = localSlots(transceiversOf(pc));
  const screen = screenShareActive ? get(screenStream) : null;
  const sound = screen?.getAudioTracks().find((track) => track.readyState === 'live');
  // Before capabilities arrive, a bidirectional fourth slot also identifies a modern peer.
  const separateAudio = !!slots.screenAudio && (pc.remoteCaps.screenAudio ?? slots.screenAudio.currentDirection === 'sendrecv');
  const wanted: [RTCRtpTransceiver | undefined, MediaStreamTrack | null][] = [
    [slots.audio, pc.connected && !separateAudio && screen && sound ? legacyAudioTrack(screen) : microphoneTrack()],
    [slots.screenAudio, separateAudio ? sound ?? null : null],
    [slots.camera, outgoingCameraTrack()],
    [slots.screen, outgoingScreenTrack()],
  ];
  for (const [t, track] of wanted) {
    if (!t) continue;
    const stale = !pc.intended.has(t.sender) || pc.intended.get(t.sender) !== track || (pc.trusted && t.sender.track !== track);
    if (stale) setSenderTrack(pc, t.sender, track);
  }
}

function syncAllSenders(): void {
  for (const pc of get(peers).values()) syncSenders(pc);
}

/** Every outgoing track change goes through here: applied now if trusted, else when trusted. */
function setSenderTrack(pc: PeerConnection, sender: RTCRtpSender, track: MediaStreamTrack | null): void {
  pc.intended.set(sender, track);
  if (pc.trusted) sender.replaceTrack(track).catch(() => {});
  scheduleRetune(); // the new track may have a different size
}

/** The sender for our outgoing audio or camera on this connection (even while held back). */
function senderFor(pc: PeerConnection, kind: 'audio' | 'video'): RTCRtpSender | null {
  const slots = localSlots(transceiversOf(pc));
  return (kind === 'audio' ? slots.audio : slots.camera)?.sender ?? null;
}

/** Our screen-state for one connection, naming the transceiver that carries the screen on it. */
function screenState(pc: PeerConnection, sharing: boolean): DataChannelMessage {
  const slots = localSlots(transceiversOf(pc));
  const mid = sharing ? slots.screen?.mid : null;
  const audio = !!slots.screenAudio && get(screenStream)?.getAudioTracks().some((track) => track.readyState === 'live');
  return mid ? { type: 'screen-state', sharing, mid, ...(audio && { audio: true }) } : { type: 'screen-state', sharing };
}

let retuneTimer: ReturnType<typeof setTimeout> | null = null;

/** Re-apply the upload caps (quality.ts) shortly: peers came or went, a share started, a track changed. */
function scheduleRetune(): void {
  if (retuneTimer) return;
  retuneTimer = setTimeout(() => {
    retuneTimer = null;
    retune();
  }, 0);
}

function retune(): void {
  // Only verified connections receive anything, so they're the ones the upload is split across.
  const sending = Array.from(get(peers).values()).filter((pc) => pc.trusted);
  const camera = cameraTarget(sending.length, screenShareActive);
  const screen = screenTarget(sending.length, !!outgoingCameraTrack());
  for (const pc of sending) {
    const slots = localSlots(transceiversOf(pc));
    const cameraTrack = slots.camera ? pc.intended.get(slots.camera.sender) : null;
    if (slots.camera && cameraTrack) {
      const source = cameraTrack.getSettings();
      // Each copy of the camera no bigger than this person shows it (quality.ts cameraForViewer).
      void tuneSender(slots.camera.sender, cameraForViewer(camera, pc.remoteView, source), source);
    }
    const screenTrack = slots.screen ? pc.intended.get(slots.screen.sender) : null;
    if (slots.screen && screenTrack) void tuneSender(slots.screen.sender, screen, screenTrack.getSettings());
    if (slots.screenAudio) void tuneScreenAudio(slots.screenAudio.sender);
  }
}

/**
 * Shared sound (films, music) at more than Opus's ~32 kbps voice default. Set on the sender, not by
 * rewriting the session description: the microphone and shared audio share an Opus payload type
 * in one BUNDLE group, so their codec parameters must stay identical (RFC 8843). Once per sender;
 * the setting outlasts replaceTrack.
 */
const SCREEN_AUDIO_BITRATE = 96_000;
const tunedScreenAudio = new WeakSet<RTCRtpSender>();
async function tuneScreenAudio(sender: RTCRtpSender): Promise<void> {
  if (tunedScreenAudio.has(sender)) return;
  try {
    const params = sender.getParameters();
    const encoding = params.encodings?.[0];
    if (!encoding) return; // not negotiated yet: tried again on the next retune
    tunedScreenAudio.add(sender);
    if (encoding.maxBitrate === SCREEN_AUDIO_BITRATE) return;
    encoding.maxBitrate = SCREEN_AUDIO_BITRATE;
    await sender.setParameters(params);
  } catch {
    // Refused: the browser's default bitrate is used.
  }
}

/**
 * A shared surface can change size on the same track ("share this tab instead", a resized window),
 * which changes how much to scale it down: check every couple of seconds while presenting.
 */
let screenSizeTimer: ReturnType<typeof setInterval> | null = null;
function watchScreenSize(on: boolean): void {
  if (screenSizeTimer) clearInterval(screenSizeTimer);
  screenSizeTimer = null;
  if (!on) return;
  let last = '';
  screenSizeTimer = setInterval(() => {
    const s = outgoingScreenTrack()?.getSettings();
    const size = `${s?.width ?? 0}x${s?.height ?? 0}`;
    if (size === last) return;
    last = size;
    scheduleRetune();
  }, 2000);
}

/** Point every connection's microphone or camera sender at `newTrack` (null: send nothing). */
export function replaceTrackOnAllPeers(newTrack: MediaStreamTrack | null, kind: 'audio' | 'video'): void {
  for (const [, pc] of get(peers)) {
    const sender = senderFor(pc, kind);
    if (sender) setSenderTrack(pc, sender, newTrack);
  }
}

/** Use a newly selected microphone: keeps shared-screen audio mixed in, and the speaking ring working. */
export function useNewMicTrack(track: MediaStreamTrack): void {
  const mic = get(localStream);
  // A microphone that isn't the call's (it finished opening after we left) is never sent or listened to.
  if (!mic || !mic.getAudioTracks().includes(track) || track.readyState !== 'live') return;
  cleanupMixedAudio();
  syncAllSenders();
  if (mic) {
    localSpeakingCleanup?.();
    localSpeakingCleanup = createSpeakingDetector(mic, (isSpeaking) => {
      speakingPeers.update((s) => {
        const next = new Set(s);
        if (isSpeaking) next.add('local');
        else next.delete('local');
        return next;
      });
    });
  }
}

/**
 * Share the screen in `screenStream`. It goes out on its own transceiver next to the camera (which
 * carries on, or stays off), to verified connections only; others get it once they're verified.
 * Each peer is told which of our transceivers carries it.
 */
export function startSharingScreen(): void {
  const screen = get(screenStream);
  if (!screen?.getVideoTracks()[0]) return;
  screenShareActive = true;

  function publishShare() {
    syncAllSenders();
    for (const pc of get(peers).values()) sendIfConnected(pc, serialize(screenState(pc, true)));
  }
  for (const sound of screen.getAudioTracks()) {
    sound.addEventListener('ended', () => {
      if (!screenShareActive || get(screenStream) !== screen) return;
      cleanupMixedAudio();
      publishShare(); // The surface may keep sharing after its audio source ends.
    }, { once: true });
  }
  publishShare();
  scheduleRetune(); // the screen takes most of the upload now
  watchScreenSize(true);
}

export function stopSharingScreen(): void {
  if (!screenShareActive) return;
  screenShareActive = false;
  broadcastToAllPeers(serialize({ type: 'screen-state', sharing: false }));

  // Revert audio to mic-only and stop sending the screen. The camera carries on as it was.
  cleanupMixedAudio();
  syncAllSenders();
  scheduleRetune();
  watchScreenSize(false);
}

/**
 * Only well-formed signals reach the WebRTC stack, and only the fields we checked. Each message is
 * exactly one of: an offer/answer, an ICE candidate, or a renegotiation request — rebuilt from
 * scratch, because simple-peer acts on every field it finds (an `sdp` riding along on a
 * "candidate" would otherwise be applied unchecked).
 *
 * Offers/answers must carry exactly one SHA-256 DTLS fingerprint with everything bundled on one
 * transport, and once pinned, the fingerprint and ICE credentials may never change (we never do
 * ICE restarts) — so a malicious server can't swap in its own certificate after the connection
 * was verified. Any other message that carries a session description (pranswer, rollback, …) is
 * treated as an attack.
 */
function checkRemoteSignal(pc: PeerConnection, data: unknown): SimplePeer.SignalData | 'drop' | 'reject' {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'drop';
  const d = data as Record<string, unknown>;
  if (d.type === 'offer' || d.type === 'answer') {
    const identity = readSdpIdentity(d.sdp);
    if (!identity) return 'reject';
    const decision = pinDecision(pc.pinned, identity, pc.connected);
    if (decision === 'reject') return 'reject';
    if (decision === 'pin') pc.pinned = identity;
    if (decision === 'restart') {
      // An ICE restart: new ICE credentials, same DTLS certificate (still pinned, and what the
      // end-to-end proof covers), so the same verified session. See ice-recovery.ts.
      const now = Date.now();
      const recent = (acceptedRestarts.get(pc.id) ?? []).filter((t) => now - t < 60_000);
      if (recent.length >= MAX_ACCEPTED_RESTARTS_PER_MIN) return 'drop';
      acceptedRestarts.set(pc.id, [...recent, now]);
      pc.pinned = { fingerprint: identity.fingerprint, ufrag: identity.ufrag };
    }
    return { type: d.type, sdp: d.sdp as string };
  }
  if (d.sdp !== undefined && d.sdp !== null) return 'reject';
  if (d.type === 'candidate') {
    const c = d.candidate as Record<string, unknown> | null | undefined;
    if (!c || typeof c !== 'object' || typeof c.candidate !== 'string' || c.candidate.length > 2048) return 'drop';
    const sdpMid = typeof c.sdpMid === 'string' && c.sdpMid.length <= 64 ? c.sdpMid : null;
    const sdpMLineIndex = typeof c.sdpMLineIndex === 'number' && Number.isInteger(c.sdpMLineIndex) && c.sdpMLineIndex >= 0 && c.sdpMLineIndex < 64 ? c.sdpMLineIndex : null;
    if (sdpMid === null && sdpMLineIndex === null) return 'drop';
    return { type: 'candidate', candidate: { candidate: c.candidate, sdpMid, sdpMLineIndex } } as SimplePeer.SignalData;
  }
  if (d.type === 'renegotiate') {
    const now = Date.now();
    const recent = (renegotiations.get(pc.id) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= MAX_RENEGOTIATIONS_PER_MIN) return 'drop';
    renegotiations.set(pc.id, [...recent, now]);
    // `iceRestart`: the other side's connection is down and it asks us (the initiator) for an ICE restart.
    return { type: 'renegotiate', renegotiate: true, ...(d.iceRestart === true ? { iceRestart: true } : {}) } as SimplePeer.SignalData;
  }
  return 'drop'; // e.g. transceiverRequest: never let a peer add transceivers to our connection
}

/** Route an incoming signal to the right connection, (re)creating it when the remote starts a new session. */
function handleSignal(fromPeerId: string, raw: unknown): void {
  const envelope = raw as { sid?: unknown; data?: SimplePeer.SignalData } | null;
  if (!envelope || typeof envelope.sid !== 'string' || !envelope.data) return;
  const { sid, data } = envelope;
  const isOffer = (data as { type?: string }).type === 'offer';
  const pc = get(peers).get(fromPeerId);

  const feed = (target: PeerConnection) => {
    const verdict = checkRemoteSignal(target, data);
    if (verdict === 'drop') return;
    if (verdict === 'reject') {
      // A description that could let someone sit in the middle unnoticed: refuse this connection.
      for (const handler of securityFailureHandlers) handler(fromPeerId, 'Invalid or changed encryption details');
      blockPeer(fromPeerId);
      return;
    }
    // The other side's connection is down and it asks for an ICE restart, which only we (the
    // initiator) can start: flag it for the offer this request produces.
    if ((verdict as { iceRestart?: boolean }).iceRestart) restartIceOnRequest(target);
    try {
      target.peer.signal(verdict);
    } catch (err) {
      console.warn('Ignoring bad signal:', err);
    }
  };

  if (pc && pc.sid === sid) {
    feed(pc);
    return;
  }
  if (pc && pc.sid === null && !pc.initiator && isOffer) {
    pc.sid = sid; // first offer for a connection we were expecting
    feed(pc);
    return;
  }
  if (!isOffer) return; // leftover candidate/answer from a connection we've already replaced

  const now = Date.now();
  const starts = (remoteSessionStarts.get(fromPeerId) ?? []).filter((t) => now - t < 60_000);
  if (starts.length >= MAX_REMOTE_SESSIONS_PER_MIN) return;
  remoteSessionStarts.set(fromPeerId, [...starts, now]);

  // The remote restarted the connection. If we restarted at the same moment ("glare"),
  // the peer with the smaller id wins and the other side yields.
  if (pc && pc.initiator && !pc.connected && localPeerId < fromPeerId) return;

  const name = pc?.displayName ?? knownNames.get(fromPeerId) ?? 'Peer';
  const fresh = createPeerConnection(fromPeerId, name, false, sid);
  if (fresh) feed(fresh);
}

function createPeerConnection(
  remotePeerId: string,
  remoteDisplayName: string,
  initiator: boolean,
  sid: string | null = initiator ? newSid() : null
): PeerConnection | null {
  if (blockedPeers.has(remotePeerId)) return null;
  teardownPeer(remotePeerId);

  const peer = new Peer({
    initiator,
    trickle: true,
    config: {
      iceServers,
      // One transport for everything, so verifying it covers all media and data.
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
      ...(relayOnly ? { iceTransportPolicy: 'relay' as const } : {}),
    },
    // Cap incoming data-channel messages at the transport level, before the browser assembles them.
    sdpTransform: (sdp: string) =>
      /a=max-message-size:/.test(sdp)
        ? sdp.replace(/a=max-message-size:\d+/g, `a=max-message-size:${MAX_DATA_MESSAGE_BYTES}`)
        : sdp.replace(/(a=sctp-port:\d+\r?\n)/g, `$1a=max-message-size:${MAX_DATA_MESSAGE_BYTES}\r\n`),
  });

  const pc: PeerConnection = {
    id: remotePeerId,
    // What this peer is currently shown as (the label may have been numbered, or a name proven).
    displayName: knownNames.get(remotePeerId) ?? remoteDisplayName,
    peer,
    stream: null,
    sid,
    initiator,
    connected: false,
    trusted: false,
    pinned: null,
    intended: new Map(),
    screenStream: null,
    screenMid: null,
    screenHasAudio: false,
    earlyState: new Map(),
    remoteCaps: { iceRestart: false },
    remoteView: undefined,
  };

  // The offerer reserves microphone, camera, shared video and shared audio slots, all able to
  // send and receive, so every connection has them (also for someone with no camera, audio-only or
  // chat-only) and none is ever added later. The answerer adds its microphone and camera first, so
  // the offer adopts them, and gets the rest from the offer. Microphone and camera share a stream
  // id so the other side keeps them in sync.
  const rtc = rtcOf(pc);
  const syncStream = new MediaStream();
  const shareSyncStream = new MediaStream();
  const withStream = new WeakSet<RTCRtpSender>();
  try {
    if (initiator) {
      rtc?.addTransceiver('audio', { direction: 'sendrecv', streams: [syncStream] });
      rtc?.addTransceiver('video', { direction: 'sendrecv', streams: [syncStream] });
      rtc?.addTransceiver('video', { direction: 'sendrecv', streams: [shareSyncStream] });
      rtc?.addTransceiver('audio', { direction: 'sendrecv', streams: [shareSyncStream] });
    } else if (rtc) {
      for (const track of [microphoneTrack(), outgoingCameraTrack()]) {
        if (track) withStream.add(rtc.addTrack(track, syncStream));
      }
    }
  } catch (e) {
    console.warn('Could not set up media for a connection:', e);
  }

  // Hold our camera/mic back until this connection is verified: remember each sender's track and
  // send nothing for now. (trustPeer puts them back.)
  for (const sender of rtc?.getSenders() ?? []) {
    pc.intended.set(sender, sender.track);
    sender.replaceTrack(null).catch(() => {});
  }
  syncSenders(pc);

  // Events from a connection we've since replaced must not touch the new one.
  const isCurrent = () => get(peers).get(remotePeerId)?.peer === peer;

  // Answerer: transceivers created from the offer start out receive-only. Let our slots send too
  // (still nothing until verified) while the offer is being applied, so the answer already allows
  // it, and give the microphone and camera our stream id where the browser supports that.
  const prepareToSend = () => {
    if (initiator || !rtc) return;
    const ts = rtc.getTransceivers();
    enableSending(ts);
    const slots = localSlots(ts);
    for (const t of [slots.audio, slots.camera, slots.screen, slots.screenAudio]) {
      if (!t || withStream.has(t.sender) || typeof t.sender.setStreams !== 'function') continue;
      withStream.add(t.sender);
      try {
        t.sender.setStreams(t === slots.screen || t === slots.screenAudio ? shareSyncStream : syncStream);
      } catch {
        // Not supported: this pair just isn't lip-synced.
      }
    }
  };
  let sendFixes = 0;
  rtc?.addEventListener('track', () => {
    if (!isCurrent()) return;
    prepareToSend();
    refreshRemoteMedia(pc);
  });
  rtc?.addEventListener('signalingstatechange', () => {
    if (!isCurrent()) return;
    if (rtc.signalingState === 'have-remote-offer') prepareToSend();
    if (rtc.signalingState !== 'stable') return;
    // If the answer still went out receive-only somewhere (those events came too late in this
    // browser), ask the offerer for one more round. A couple of times per connection at most.
    if (!initiator && sendFixes < 2 && sendingBlocked(rtc.getTransceivers())) {
      sendFixes++;
      prepareToSend();
      try {
        (peer as unknown as { negotiate(): void }).negotiate();
      } catch {
        // destroyed meanwhile
      }
    }
    syncSenders(pc);
    refreshRemoteMedia(pc);
    scheduleRetune();
  });

  peer.on('signal', (data) => {
    if (!isCurrent() || !pc.sid) return;
    signalingClient?.sendSignal(remotePeerId, { sid: pc.sid, data });
  });

  peer.on('connect', () => {
    if (!isCurrent() || !pc.sid) return;
    pc.connected = true;
    updatePeers();
    // Verification runs now; media/data start only when it calls trustPeer().
    for (const handler of channelOpenHandlers) handler(remotePeerId, pc.sid);
  });

  peer.on('data', (data: Uint8Array | string) => {
    if (!isCurrent()) return;
    const size = typeof data === 'string' ? data.length : data.byteLength;
    if (size > MAX_DATA_MESSAGE_BYTES || !allowBytes(remotePeerId, size)) return;
    const str = typeof data === 'string' ? data : new TextDecoder().decode(data);
    // Counted before parsing, against the budget the message claims to belong to...
    const bulk = BULK_PREFIXES.some((prefix) => str.startsWith(prefix));
    if (bulk ? !take(bulkBuckets, remotePeerId, BULK_PER_SECOND, BULK_BURST) : !allowData(remotePeerId)) return;
    const msg = deserialize(str);
    if (!msg) return;
    // ...and dropped if it doesn't.
    if (bulk !== (msg.type === 'file-chunk' || msg.type === 'file-ack')) return;
    // Until verified, the only thing we act on is verification itself (the proof, and the
    // safety-code nonce that follows it). Their latest
    // screen/media state is kept (a validated copy, one of each) and applied once trusted.
    if (!pc.trusted && !RESERVED_TYPES.has(msg.type)) {
      holdEarlyState(pc.earlyState, msg);
      return;
    }
    if (!allowType(remotePeerId, msg.type)) return;
    handleDataChannelMessage(remotePeerId, msg);
  });

  peer.on('close', () => {
    if (!isCurrent()) return;
    // Still in the room as far as the server knows (their side reset the connection, e.g. an older
    // version that rebuilt it after a signaling blip): connect again rather than lose them.
    if (presentPeers.has(remotePeerId) && !leftGrace.has(remotePeerId) && pc.connected) reconnectPeer(remotePeerId, remoteDisplayName);
    else destroyPeerConnection(remotePeerId);
  });

  peer.on('error', (err: Error) => {
    if (!isCurrent()) return;
    console.warn('Peer connection error:', err.message);
    // Try again rather than silently dropping the person from the call.
    reconnectPeer(remotePeerId, remoteDisplayName);
  });

  // ICE connection state monitoring → automatic recovery
  const rtcPc = (peer as unknown as { _pc?: RTCPeerConnection })._pc;
  rtcPc?.addEventListener('iceconnectionstatechange', () => {
    if (!isCurrent()) return;
    const state = rtcPc.iceConnectionState;
    if (state === 'connected' || state === 'completed') {
      stopRecovery(remotePeerId);
    } else if (state === 'disconnected') {
      // Often back by itself within a second or two. If not: an ICE restart on this same connection
      // (same DTLS session, no new verification), and a full rebuild only if that doesn't work.
      // The clock runs from the first drop, through any restarts, until it's connected again.
      if (!iceDownSince.has(remotePeerId)) iceDownSince.set(remotePeerId, Date.now());
      if (!disconnectTimers.has(remotePeerId)) scheduleRecovery(remotePeerId);
    } else if (state === 'failed') {
      // The browser gave up on this ICE session (simple-peer closes the connection too): rebuild.
      stopRecovery(remotePeerId);
      reconnectPeer(remotePeerId, remoteDisplayName);
    }
  });

  peers.update((map) => new Map(map).set(remotePeerId, pc));
  for (const handler of createdHandlers) handler(remotePeerId, sid);
  return pc;
}

function attachRemoteStream(pc: PeerConnection, remoteStream: MediaStream): void {
  const remotePeerId = pc.id;
  pc.stream = remoteStream;
  updatePeers();
  if (remoteStream.getAudioTracks().length > 0) {
    speakingDetectorCleanups.get(remotePeerId)?.();
    const cleanup = createSpeakingDetector(remoteStream, (isSpeaking) => {
      speakingPeers.update((s) => {
        const next = new Set(s);
        if (isSpeaking) next.add(remotePeerId);
        else next.delete(remotePeerId);
        return next;
      });
    });
    speakingDetectorCleanups.set(remotePeerId, cleanup);
  }
}

function holdsExactly(stream: MediaStream | null, tracks: MediaStreamTrack[]): boolean {
  const have = stream?.getTracks() ?? [];
  return have.length === tracks.length && tracks.every((t) => have.includes(t));
}

/**
 * What we show and play for a peer, built from its connection's transceivers (media-slots.ts):
 * microphone and camera in `stream`, and the shared screen it announced (if any) in
 * `screenStream`. Nothing at all before the connection is verified.
 */
function refreshRemoteMedia(pc: PeerConnection): void {
  if (!pc.trusted) return;
  const slots = remoteSlots(transceiversOf(pc), pc.screenMid);
  const main = [slots.audio, slots.camera].flatMap((t) => (t ? [t.receiver.track] : []));
  if (main.length > 0 && !holdsExactly(pc.stream, main)) attachRemoteStream(pc, new MediaStream(main));
  const screen = [slots.screen, pc.screenHasAudio ? slots.screenAudio : undefined]
    .flatMap((slot) => slot ? [slot.receiver.track] : []);
  if (screen.length ? !holdsExactly(pc.screenStream, screen) : pc.screenStream !== null) {
    pc.screenStream = screen.length ? new MediaStream(screen) : null;
    updatePeers();
  }
}

const reconnectAttempts = new Map<string, number[]>();

/** A verified connection to this peer whose transport is up right now. */
function directlyConnected(remotePeerId: string): boolean {
  const pc = get(peers).get(remotePeerId);
  if (!pc || !pc.connected || !pc.trusted) return false;
  const state = rtcOf(pc)?.iceConnectionState;
  return state === 'connected' || state === 'completed';
}

function iceIsUp(rtc: RTCPeerConnection): boolean {
  return rtc.iceConnectionState === 'connected' || rtc.iceConnectionState === 'completed';
}

/** This connection can be recovered with an ICE restart: established, trusted, and both sides support it. */
function canRestartIce(pc: PeerConnection, rtc: RTCPeerConnection): boolean {
  return pc.connected && pc.trusted && pc.remoteCaps.iceRestart && typeof rtc.restartIce === 'function';
}

/**
 * Worth keeping through a signaling drop: verified and up, or down for a moment and being recovered
 * in place (a network switch drops signaling and the direct connection together).
 */
function keepable(remotePeerId: string): boolean {
  if (directlyConnected(remotePeerId)) return true;
  const pc = get(peers).get(remotePeerId);
  const rtc = pc ? rtcOf(pc) : null;
  const since = iceDownSince.get(remotePeerId);
  return !!pc && !!rtc && since !== undefined && canRestartIce(pc, rtc) && Date.now() - since < ICE_REBUILD_AFTER_MS;
}

function scheduleRecovery(remotePeerId: string, delayMs = RECOVERY_POLL_MS): void {
  const prev = disconnectTimers.get(remotePeerId);
  if (prev) clearTimeout(prev);
  disconnectTimers.set(
    remotePeerId,
    setTimeout(() => {
      disconnectTimers.delete(remotePeerId);
      recoverPeer(remotePeerId);
    }, delayMs)
  );
}

function stopRecovery(remotePeerId: string): void {
  const timer = disconnectTimers.get(remotePeerId);
  if (timer) clearTimeout(timer);
  disconnectTimers.delete(remotePeerId);
  iceDownSince.delete(remotePeerId);
}

/** One step of bringing a dropped connection back (ice-recovery.ts decides what). */
function recoverPeer(remotePeerId: string): void {
  const pc = get(peers).get(remotePeerId);
  const rtc = pc ? rtcOf(pc) : null;
  const since = iceDownSince.get(remotePeerId);
  if (!pc || !rtc || since === undefined) return;
  const now = Date.now();
  const restarts = (iceRestartTimes.get(remotePeerId) ?? []).filter((t) => now - t < 60_000);
  const step = recoveryStep({
    iceUp: iceIsUp(rtc),
    downForMs: now - since,
    canRestart: canRestartIce(pc, rtc),
    signalingUp: get(roomJoined) && presentPeers.has(remotePeerId),
    initiator: pc.initiator,
    sinceLastRestartMs: restarts.length ? now - restarts[restarts.length - 1] : Infinity,
    restartsLastMinute: restarts.length,
  });
  if (step === 'done') {
    stopRecovery(remotePeerId);
    return;
  }
  if (step === 'rebuild') {
    stopRecovery(remotePeerId);
    reconnectPeer(remotePeerId, pc.displayName);
    return;
  }
  if (step === 'restart' && startIceRestart(pc, rtc)) iceRestartTimes.set(remotePeerId, [...restarts, now]);
  scheduleRecovery(remotePeerId);
}

/**
 * Restart ICE on this connection. The initiator does it itself: restartIce(), then a new offer.
 * The other side can't make offers on this connection, so it asks the initiator for one; the
 * initiator restarts when such a request arrives while its side is down too (restartIceOnRequest).
 * Returns whether anything was sent.
 */
function startIceRestart(pc: PeerConnection, rtc: RTCPeerConnection): boolean {
  if (!pc.sid || !signalingClient) return false;
  if (pc.initiator) {
    if (rtc.signalingState !== 'stable') return false; // an offer is already out: wait for it
    rtc.restartIce();
    (pc.peer as unknown as { negotiate(): void }).negotiate();
    return true;
  }
  signalingClient.sendSignal(pc.id, { sid: pc.sid, data: { type: 'renegotiate', renegotiate: true, iceRestart: true } });
  return true;
}

/**
 * The other side asked us (the initiator) for an ICE restart: its connection is down, even if ours
 * doesn't look it yet. Restarting a connection that still works is harmless (media stays on the
 * current path until a new one is ready).
 */
function restartIceOnRequest(pc: PeerConnection): void {
  const rtc = rtcOf(pc);
  if (!pc.initiator || !rtc || !canRestartIce(pc, rtc) || rtc.signalingState !== 'stable') return;
  const now = Date.now();
  const restarts = (iceRestartTimes.get(pc.id) ?? []).filter((t) => now - t < 60_000);
  if (restarts.length >= MAX_RESTARTS_PER_MIN) return;
  iceRestartTimes.set(pc.id, [...restarts, now]);
  if (!iceDownSince.has(pc.id)) iceDownSince.set(pc.id, now);
  if (!disconnectTimers.has(pc.id)) scheduleRecovery(pc.id); // keep watching: rebuild if it doesn't come back
  rtc.restartIce();
}

function cancelLeftGrace(remotePeerId: string): void {
  const timer = leftGrace.get(remotePeerId);
  if (timer) clearTimeout(timer);
  leftGrace.delete(remotePeerId);
}

function reconnectPeer(remotePeerId: string, remoteDisplayName: string): void {
  // Back off if a connection keeps failing (e.g. no TURN and a strict NAT): max 5 tries/minute.
  const now = Date.now();
  const recent = (reconnectAttempts.get(remotePeerId) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= 5) {
    console.warn('Giving up reconnecting to a participant for now');
    destroyPeerConnection(remotePeerId);
    return;
  }
  reconnectAttempts.set(remotePeerId, [...recent, now]);
  createPeerConnection(remotePeerId, remoteDisplayName, true);
}

/** Drop this connection and its media state, keeping the participant's identity and call preferences. */
function teardownPeer(remotePeerId: string): void {
  stopRecovery(remotePeerId);
  iceRestartTimes.delete(remotePeerId);

  speakingDetectorCleanups.get(remotePeerId)?.();
  speakingDetectorCleanups.delete(remotePeerId);

  const pc = get(peers).get(remotePeerId);
  if (pc) {
    // In-flight file transfers can't survive a new connection; mark them cancelled on both sides.
    dropRecipient(remotePeerId);
    // Detach first so the old peer's async 'close' event is recognised as stale.
    peers.update((map) => {
      const next = new Map(map);
      next.delete(remotePeerId);
      return next;
    });
    // These describe the old media session. An idle peer joining the replacement
    // connection might never send another "stopped sharing" or "stopped speaking".
    peerMediaState.update((m) => {
      if (!m.has(remotePeerId)) return m;
      const next = new Map(m);
      next.delete(remotePeerId);
      return next;
    });
    sharingPeers.update((s) => {
      if (!s.has(remotePeerId)) return s;
      const next = new Set(s);
      next.delete(remotePeerId);
      return next;
    });
    speakingPeers.update((s) => {
      const next = new Set(s);
      next.delete(remotePeerId);
      return next;
    });
    pc.peer.destroy();
  }
}

function destroyPeerConnection(remotePeerId: string): void {
  cancelLeftGrace(remotePeerId);
  teardownPeer(remotePeerId);
  scheduleRetune(); // one peer fewer to send to
  dropRecipient(remotePeerId);
  // Their name stays in knownNames (chat keeps its labels) but no longer takes part in naming.
  serverNames.delete(remotePeerId);
  claimedNames.delete(remotePeerId);
  for (const handler of leaveHandlers) handler(remotePeerId);

  typingPeers.update((s) => {
    const next = new Set(s);
    next.delete(remotePeerId);
    return next;
  });
}
