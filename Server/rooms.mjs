import { randomBytes, randomUUID } from 'node:crypto';

const memberTimeout = 45_000;
const positionTimeout = 6_000;
const roomTimeout = 30 * 60_000;
const maxRooms = 200;
const maxMembers = 32;
const maxWriters = 256;
const maxFurniture = 100;
const furnitureTypes = new Set(['chair', 'table', 'plant']);
const roomCode = /^[A-Z0-9-]{3,20}$/;
const clientId = /^[a-f0-9]{32}$/;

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
      instance: randomUUID(), revision: 0, lastSeen: time,
      members: new Map(), objects: new Map(), furniture: new Map(), receipts: new Map(),
    };
    rooms.set(code, room);
    return room;
  }

  function create() {
