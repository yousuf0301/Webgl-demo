import { randomBytes, randomUUID } from 'node:crypto';
import { syncVoice } from './voice.mjs';

const memberTimeout = 45_000;
const positionTimeout = 6_000;
const roomTimeout = 30 * 60_000;
const maxRooms = 200;
const maxMembers = 32;
const maxWriters = 256;
const maxFurniture = 100;
const defaultTimeOfDay = 16.5;
const furnitureTypes = new Set(['chair', 'table', 'plant']);
const avatarColors = [
  { name: 'Blue', hex: '#4978FA' }, { name: 'Red', hex: '#EF5D64' },
  { name: 'Green', hex: '#38BC78' }, { name: 'Orange', hex: '#F59942' },
  { name: 'Purple', hex: '#A478F5' }, { name: 'Pink', hex: '#F278B3' },
  { name: 'Yellow', hex: '#F3CD50' }, { name: 'White', hex: '#EFEDF2' },
];
const avatarColorHexes = new Set(avatarColors.map(color => color.hex));
const avatarHeadwearStyles = new Set(['none', 'cap', 'hat']);
const roomCode = /^[A-Z0-9-]{3,20}$/;
const clientId = /^[a-f0-9]{32}$/;
const furnitureId = /^[a-f0-9]{32}-[1-9][0-9]{0,15}$/;

export function createRooms(now = Date.now, apartmentUrl = '') {
  const rooms = new Map();

  function prune(time) {
    for (const [code, room] of rooms) {
      if (time - room.lastSeen >= roomTimeout) {
        rooms.delete(code);
        continue;
      }
      for (const [id, member] of room.members) {
        if (time - member.lastSeen >= memberTimeout) room.members.delete(id);
      }
    }
  }

  function newRoom(code, time) {
    const room = {
      instance: randomUUID(), revision: 0, lastSeen: time, timeOfDay: defaultTimeOfDay,
      members: new Map(), objects: new Map(), furniture: new Map(), receipts: new Map(), voicePeers: new Map(),
    };
    rooms.set(code, room);
    return room;
  }

  function create() {
    const time = now();
    prune(time);
    if (rooms.size >= maxRooms) return { status: 503, body: { error: 'Room capacity reached.' } };
    let code;
    do { code = randomBytes(3).toString('hex').toUpperCase(); } while (rooms.has(code));
    newRoom(code, time);
    return { status: 201, body: { room: code } };
  }

  function join(request) {
    const code = request?.room;
    if (typeof code !== 'string' || !roomCode.test(code)) {
      return { status: 400, body: { error: 'Enter a valid room code.' } };
    }
    prune(now());
    const room = rooms.get(code);
    if (!room) return { status: 404, body: { error: 'Room not found. Check the code or create a room.' } };
    if (room.members.size >= maxMembers) return { status: 409, body: { error: 'This room is full.' } };
    return { status: 200, body: { room: code } };
  }

  function sync(request) {
    if (!request || typeof request.room !== 'string' || !roomCode.test(request.room) ||
        typeof request.client !== 'string' || !clientId.test(request.client)) {
      return { status: 400, body: { error: 'Invalid room code or client ID.' } };
    }
    const { operation } = request;
    if (operation != null && !validOperation(operation)) {
      return { status: 400, body: { error: 'Invalid room operation.' } };
    }

    const time = now();
    prune(time);
    const removingFurniture = operation?.kind === 'removeFurniture';
    const customizingAvatar = operation?.kind === 'setAvatarColor' || operation?.kind === 'setAvatarHeadwear';
    let room = rooms.get(request.room);
    if (!room) {
      if (request.existingOnly === true || removingFurniture || customizingAvatar) {
        return { status: 404, body: { error: 'This room has ended. Return to the menu to join or create a room.' } };
      }
      if (rooms.size >= maxRooms) return { status: 503, body: { error: 'Room capacity reached.' } };
      room = newRoom(request.room, time);
    }
    if (!room.members.has(request.client) && room.members.size >= maxMembers) {
      return { status: 409, body: { error: 'This room is full.' } };
    }
    const name = typeof request.playerName === 'string'
      ? Array.from(request.playerName.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, '').trim()).slice(0, 24).join('')
      : '';
    let position = null;
    if (request.inApartment === true && finiteAxes(request.playerPosition, ['x', 'y', 'z'], 200)) {
      const { x, y, z } = request.playerPosition;
      position = { x, y, z };
    }
    const previousMember = room.members.get(request.client);
    const member = {
      name: name || `Guest ${request.client.slice(0, 4).toUpperCase()}`,
      position, lastSeen: time,
      avatarColor: previousMember?.avatarColor,
      avatarHeadwear: previousMember?.avatarHeadwear,
    };
    room.members.set(request.client, member);
    room.lastSeen = time;

    let warning = '';
    if (operation != null) {
      if (customizingAvatar && operation.instance !== room.instance) {
        warning = 'The room changed. Choose your avatar options again.';
      } else {
        warning = removingFurniture && operation.instance !== room.instance
          ? 'The room changed before the item could be removed.'
          : applyOperation(room, request.client, operation);
      }
    }
    const changed = request.instance !== room.instance || request.revision !== room.revision;
    const participants = [];
    for (const [id, member] of room.members) {
      if (id === request.client) continue;
      const position = time - member.lastSeen < positionTimeout ? member.position : null;
      const participant = { id, name: member.name, inApartment: position !== null, position };
      if (member.avatarColor) participant.avatarColor = member.avatarColor;
      if (member.avatarHeadwear && member.avatarHeadwear !== 'none') participant.avatarHeadwear = member.avatarHeadwear;
      participants.push(participant);
    }
    return {
      status: 200,
      body: {
        instance: room.instance, revision: room.revision, players: room.members.size, participants, apartmentUrl,
        changed, objects: changed ? [...room.objects.values()] : [], warning,
        furnitureEnabled: true, removeFurnitureEnabled: true, furniture: changed ? [...room.furniture.values()] : [],
        timeOfDayEnabled: true, timeOfDay: room.timeOfDay,
        avatarColors, avatarColor: member.avatarColor ?? '',
        avatarHeadwearEnabled: true, avatarHeadwear: member.avatarHeadwear ?? 'none',
      },
    };
  }

  function voice(request) {
    if (typeof request?.room !== 'string' || !roomCode.test(request.room)) {
      return { status: 400, body: { error: 'Enter a valid room code.' } };
    }
    const time = now();
    prune(time);
    const room = rooms.get(request.room);
    if (!room) return { status: 404, body: { error: 'The room has ended.' } };
    const result = syncVoice(room.voicePeers, request, time);
    if (result.status === 200 && request.action !== 'leave') room.lastSeen = time;
    return result;
  }

  return { create, join, sync, voice };
}

function applyOperation(room, owner, operation) {
  const receipt = room.receipts.get(owner);
  if (receipt && operation.sequence <= receipt.sequence) {
    return operation.sequence === receipt.sequence ? receipt.warning : '';
  }
  if (!receipt && room.receipts.size >= maxWriters) return 'This room has reached its participant limit.';

  let warning = '';
  if (operation.kind === 'clear') {
    for (const [id, object] of room.objects) {
      if (object.owner === owner) {
        room.objects.delete(id);
        room.revision++;
      }
    }
  } else if (operation.kind === 'removeFurniture') {
    if (room.furniture.delete(operation.id)) room.revision++;
  } else if (operation.kind === 'setAvatarColor') {
    const color = operation.avatarColor;
    const taken = [...room.members].some(([id, member]) => id !== owner && member.avatarColor === color);
    if (taken) warning = 'That color was just taken. Choose another.';
    else room.members.get(owner).avatarColor = color;
  } else if (operation.kind === 'setAvatarHeadwear') {
    const style = operation.avatarHeadwear;
    const taken = style !== 'none' && [...room.members].some(([id, member]) => id !== owner && member.avatarHeadwear === style);
    if (taken) warning = 'That headwear was just taken. Choose another.';
    else room.members.get(owner).avatarHeadwear = style;
  } else if (operation.kind === 'setTimeOfDay') {
    const clamped = Math.max(0, Math.min(24, operation.timeOfDay));
    if (room.timeOfDay !== clamped) {
      room.timeOfDay = clamped;
      room.revision++;
    }
  } else if (operation.kind === 'furnish' && room.furniture.size >= maxFurniture) {
    warning = 'This room has reached its furniture limit.';
  } else if (operation.kind === 'place' && room.objects.size > 0) {
    warning = 'This room already has a placed apartment.';
  } else {
    const id = owner + '-' + operation.sequence;
    const { x, y, z } = operation.position;
    const q = operation.rotation;
    const length = Math.hypot(q.x, q.y, q.z, q.w);
    const rotation = { x: q.x / length, y: q.y / length, z: q.z / length, w: q.w / length };
    const object = { id, owner, position: { x, y, z }, rotation };
    if (operation.kind === 'furnish') {
      room.furniture.set(id, { ...object, item: operation.item });
    } else {
      room.objects.set(id, object);
    }
    room.revision++;
  }
  room.receipts.set(owner, { sequence: operation.sequence, warning });
  return warning;
}

function validOperation(operation) {
  if (!Number.isSafeInteger(operation.sequence) || operation.sequence < 1) return false;
  if (operation.kind === 'clear') return true;
  if (operation.kind === 'removeFurniture') {
    return typeof operation.instance === 'string' && operation.instance.length > 0 &&
      typeof operation.id === 'string' && furnitureId.test(operation.id);
  }
  if (operation.kind === 'setTimeOfDay') {
    return Number.isFinite(operation.timeOfDay) && operation.timeOfDay >= 0 && operation.timeOfDay <= 24;
  }
  if (operation.kind === 'setAvatarColor') {
    return typeof operation.instance === 'string' && operation.instance.length > 0 &&
      avatarColorHexes.has(operation.avatarColor);
  }
  if (operation.kind === 'setAvatarHeadwear') {
    return typeof operation.instance === 'string' && operation.instance.length > 0 &&
      avatarHeadwearStyles.has(operation.avatarHeadwear);
  }
  if (operation.kind !== 'place' && operation.kind !== 'furnish') return false;
  if (operation.kind === 'furnish' && !furnitureTypes.has(operation.item)) return false;
  const { position, rotation } = operation;
  if (!finiteAxes(position, ['x', 'y', 'z'], 200) || !finiteAxes(rotation, ['x', 'y', 'z', 'w'], 1.01)) {
    return false;
  }
  if (operation.kind === 'furnish' && (position.y < -2 || position.y > 50)) return false;
  return Math.hypot(rotation.x, rotation.y, rotation.z, rotation.w) > 0.5;
}

function finiteAxes(value, axes, limit) {
  return value != null && axes.every(axis => Number.isFinite(value[axis]) && Math.abs(value[axis]) <= limit);
}
