import { createHmac } from 'node:crypto';

const voiceTimeout = 18_000;
const maxPeers = 6;
const maxInbox = 64;
const maxBatch = 4;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isId = value => typeof value === 'string' && uuid.test(value);

export function syncVoice(peers, request, time) {
  for (const [id, peer] of peers) {
    if (time - peer.lastSeen >= voiceTimeout) peers.delete(id);
  }

  const { action, id, token } = request;
  if (!isId(id) || !isId(token) || id === token || !['join', 'poll', 'leave'].includes(action)) {
    return { status: 400, body: { error: 'Invalid voice request.' } };
  }

  let peer = peers.get(id);
  if (peer && peer.token !== token) return { status: 403, body: { error: 'Invalid voice session.' } };
  if (action === 'join') {
    if (!peer) {
      if (peers.size >= maxPeers) return { status: 409, body: { error: 'Voice chat is full.' } };
      peer = { token, lastSeen: time, lastSequence: 0, nextMessage: 0, inbox: [] };
      peers.set(id, peer);
    }
    peer.lastSeen = time;
    return { status: 200, body: { iceServers: iceServers(id, time) } };
  }

  if (action === 'leave') {
    peers.delete(id);
    return { status: 200, body: { left: true } };
  }
  if (!peer) return { status: 410, body: { error: 'Voice session ended. Join voice again.' } };

  const { after, signals } = request;
  if (!Number.isSafeInteger(after) || after < 0 || after > peer.nextMessage ||
      !Array.isArray(signals) || signals.length > maxBatch || !signals.every(validSignal)) {
    return { status: 400, body: { error: 'Invalid voice signals.' } };
  }

  peer.lastSeen = time;
  peer.inbox = peer.inbox.filter(message => message.number > after && peers.has(message.from));
  for (const signal of signals) {
    if (signal.sequence <= peer.lastSequence) continue;
    peer.lastSequence = signal.sequence;
    const target = peers.get(signal.to);
    if (!target || target === peer) continue;
    const { description, candidate } = signal;
    const data = description
      ? { description: { type: description.type, sdp: description.sdp } }
      : { candidate: {
        candidate: candidate.candidate, sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex,
        usernameFragment: candidate.usernameFragment,
      } };
    target.inbox.push({ number: ++target.nextMessage, from: id, ...data });
    if (target.inbox.length > maxInbox) target.inbox.shift();
  }

  return { status: 200, body: { peers: [...peers.keys()].filter(other => other !== id), signals: peer.inbox } };
}

function validSignal(signal) {
  if (!signal || !isId(signal.to) || !Number.isSafeInteger(signal.sequence) || signal.sequence < 1) return false;
  const { description, candidate } = signal;
  if (description && !candidate) {
    return ['offer', 'answer'].includes(description.type) && typeof description.sdp === 'string' &&
      description.sdp.length > 0 && description.sdp.length <= 12_000;
  }
  return !description && candidate && typeof candidate.candidate === 'string' &&
    candidate.candidate.length <= 2048 &&
    (candidate.sdpMid == null || typeof candidate.sdpMid === 'string' && candidate.sdpMid.length <= 64) &&
    (candidate.sdpMLineIndex == null || Number.isInteger(candidate.sdpMLineIndex) &&
      candidate.sdpMLineIndex >= 0 && candidate.sdpMLineIndex < 16) &&
    (candidate.usernameFragment == null || typeof candidate.usernameFragment === 'string' &&
      candidate.usernameFragment.length <= 256);
}

function iceServers(id, time) {
  const servers = [{ urls: 'stun:stun.cloudflare.com:3478' }];
  const urls = process.env.VOICE_TURN_URLS?.split(',').map(url => url.trim())
    .filter(url => /^turns?:[^\s]+$/.test(url));
  const secret = process.env.VOICE_TURN_SECRET;
  if (urls?.length && secret) {
    const username = `${Math.floor(time / 1000) + 3600}:${id}`;
    const credential = createHmac('sha1', secret).update(username).digest('base64');
    servers.push({ urls, username, credential });
  }
  return servers;
}
