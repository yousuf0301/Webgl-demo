import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { createRooms } from './rooms.mjs';
import { createApp } from './server.mjs';

const alice = 'a'.repeat(32);
const bob = 'b'.repeat(32);
const carol = 'c'.repeat(32);
const position = { x: 0.75, y: 0, z: 1.5 };
const rotation = { x: 0, y: 0.6, z: 0, w: 0.8 };
const place = sequence => ({ kind: 'place', sequence, position, rotation });
const clear = sequence => ({ kind: 'clear', sequence });

const voicePeer = room => ({ room, id: randomUUID(), token: randomUUID() });

test('voice signaling delivers to one room, retries safely, and cleans up on leave', () => {
  const { create, voice, sync } = createRooms();
  const { room } = create().body;
  const sender = voicePeer(room);
  const recipient = voicePeer(room);
  const outsider = voicePeer(create().body.room);
  for (const peer of [sender, recipient, outsider]) {
    assert.equal(voice({ ...peer, action: 'join' }).status, 200);
  }
  const poll = (peer, signals = [], after = 0) => voice({ ...peer, action: 'poll', after, signals });
  assert.equal(poll({ ...recipient, token: sender.token }).status, 403);
  assert.deepEqual(poll(sender).body.peers, [recipient.id]);
  const offer = { to: recipient.id, sequence: 1, description: { type: 'offer', sdp: 'v=0' } };
  assert.equal(poll(sender, [offer]).status, 200);
  assert.equal(poll(sender, [offer]).status, 200);
  assert.deepEqual(poll(outsider).body.signals, []);
  const { signals } = poll(recipient).body;
  assert.deepEqual(signals, [{ number: 1, from: sender.id, description: offer.description }]);
  assert.deepEqual(poll(recipient).body.signals, signals);
  assert.deepEqual(poll(recipient, [], 1).body.signals, []);
  assert.equal(voice({ ...sender, action: 'leave' }).status, 200);
  assert.deepEqual(poll(recipient, [], 1).body.peers, []);
  assert.equal(poll(sender).status, 410);
  assert.equal(sync({ room, client: alice, existingOnly: true }).status, 200);
});

test('voice capacity recovers when inactive participants expire', () => {
  let time = 0;
  const { create, voice } = createRooms(() => time);
  const { room } = create().body;
  const join = peer => voice({ ...peer, action: 'join' });
  for (let i = 0; i < 6; i++) assert.equal(join(voicePeer(room)).status, 200);
  const waiting = voicePeer(room);
  assert.equal(join(waiting).status, 409);
  time += 18_001;
  assert.equal(join(waiting).status, 200);
  assert.deepEqual(voice({ ...waiting, action: 'poll', after: 0, signals: [] }).body.peers, []);
  assert.equal(join(voicePeer('MISSING')).status, 404);
});

test('simultaneous placement accepts one apartment, late joiners receive it, and rooms stay isolated', async t => {
  const server = createApp(tmpdir()).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/room/sync';
  async function sync(client, options = {}) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: 'SAME-ROOM', client, ...options }),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const initial = await sync(alice);
  assert.deepEqual(initial.objects, []);
  assert.equal(initial.players, 1);
  const attempts = await Promise.all([
    sync(alice, { operation: place(1) }),
    sync(bob, { operation: place(1) }),
  ]);
  assert.equal(attempts.filter(snapshot => snapshot.warning === '').length, 1);
  assert.ok(attempts.some(snapshot => snapshot.warning === 'This room already has a placed apartment.'));
  assert.deepEqual(attempts[0].objects, attempts[1].objects);
  assert.equal(attempts[0].objects.length, 1);
  const [apartment] = attempts[0].objects;
  assert.deepEqual(apartment.position, position);
  assert.deepEqual(apartment.rotation, rotation);
  const lateJoin = await sync(carol);
  assert.equal(lateJoin.players, 3);
  assert.deepEqual(lateJoin.objects, [apartment]);
  assert.deepEqual((await sync(carol, { room: 'OTHER-ROOM' })).objects, []);

  const heartbeat = await sync(alice, { instance: lateJoin.instance, revision: lateJoin.revision });
  assert.equal(heartbeat.changed, false);
  assert.equal(heartbeat.players, 3);
  assert.deepEqual(heartbeat.objects, []);
  const otherPlayer = apartment.owner === alice ? bob : alice;
  assert.deepEqual((await sync(otherPlayer, { operation: clear(2) })).objects, [apartment]);
  assert.deepEqual((await sync(apartment.owner, { operation: clear(2) })).objects, []);
  assert.deepEqual((await sync(otherPlayer, { operation: place(3) })).objects.map(object => object.owner), [otherPlayer]);
});

test('placement retries and delayed operations remain idempotent across a clear', () => {
  const { sync: rooms } = createRooms();
  const sync = operation => rooms({ room: 'ROOM', client: alice, operation }).body;
  const first = sync(place(1));
  assert.deepEqual(sync(place(1)).objects, first.objects);
  assert.deepEqual(sync(clear(2)).objects, []);
  assert.deepEqual(sync(place(1)).objects, []);
  assert.equal(sync(place(3)).objects.length, 1);
  assert.equal(sync(clear(2)).objects.length, 1);
});

test('furniture is shared in apartment coordinates and survives late joins without duplication', () => {
  const { sync } = createRooms();
  const room = 'FURNISHED';
  const furnish = (item, position) => ({ kind: 'furnish', item, sequence: 1, position, rotation });
  const chairPosition = { x: 1.25, y: 0.01, z: -3.2 };
  const tablePosition = { x: 4.2, y: 0, z: 1.1 };
  const chair = furnish('chair', chairPosition);
  const table = furnish('table', tablePosition);
  assert.equal(sync({ room, client: alice, operation: chair }).body.furnitureEnabled, true);
  assert.equal(sync({ room, client: alice, operation: chair }).body.furniture.length, 1);
  assert.equal(sync({ room, client: bob, operation: table }).body.furniture.length, 2);
  const late = sync({ room, client: carol }).body;
  assert.deepEqual(late.furniture.map(({ item, position }) => [item, position]),
    [['chair', chairPosition], ['table', tablePosition]]);
  assert.deepEqual(late.objects, []);
  const heartbeat = sync({ room, client: carol, revision: late.revision, instance: late.instance }).body;
  assert.equal(heartbeat.changed, false);
  assert.deepEqual(heartbeat.furniture, []);
  assert.equal(sync({ room, client: carol, operation: furnish('plant', { ...position, y: 3.9 }) }).status, 200);
  assert.equal(sync({ room, client: carol, operation: furnish('plant', { ...position, y: 100 }) }).status, 400);
  assert.equal(sync({ room, client: carol, operation: furnish('plant', { ...position, y: -5 }) }).status, 400);
  assert.equal(sync({ room, client: carol, operation: furnish('sofa', position) }).status, 400);
  assert.deepEqual(sync({ room: 'OTHER', client: carol }).body.furniture, []);
});

test('removing one piece updates every player and preserves other furniture and the apartment', () => {
  const apartmentUrl = 'https://example.com/apartment.glb';
  const { sync } = createRooms(Date.now, apartmentUrl);
  const request = { room: 'FURNISHED', client: alice };
  const other = { ...request, client: bob };
  const furnish = (item, sequence) => ({ kind: 'furnish', item, sequence, position, rotation });
  const legacyApartment = sync({ ...request, operation: place(1) }).body;
  const independent = sync({ ...request, room: 'OTHER', operation: furnish('plant', 1) }).body;
  sync({ ...request, operation: furnish('chair', 2) });
  const tablePlacement = furnish('table', 1);
  const before = sync({ ...other, operation: tablePlacement }).body;
  assert.equal(before.removeFurnitureEnabled, true);
  const [chair, table] = before.furniture;
  assert.equal(table.item, 'table');

  const removeTable = { kind: 'removeFurniture', id: table.id, instance: before.instance, sequence: 3 };
  const removed = sync({ ...request, instance: before.instance, revision: before.revision, operation: removeTable }).body;
  assert.equal(removed.revision, before.revision + 1);
  assert.deepEqual(removed.furniture, [chair]);
  assert.deepEqual(removed.objects, legacyApartment.objects);
  assert.equal(removed.apartmentUrl, apartmentUrl);
  assert.equal(removed.players, 2);

  const missedPlacementReply = sync({ ...other, instance: before.instance, revision: before.revision, operation: tablePlacement }).body;
  assert.equal(missedPlacementReply.changed, true);
  assert.deepEqual(missedPlacementReply.furniture, [chair]);
  assert.deepEqual(sync({ ...request, client: carol }).body.furniture, [chair]);
  assert.deepEqual(sync({ ...request, room: 'OTHER' }).body.furniture, independent.furniture);

  const after = sync({ ...other, operation: furnish('table', 2) }).body;
  const retry = sync({ ...request, operation: removeTable }).body;
  assert.equal(retry.revision, after.revision);
  assert.deepEqual(retry.furniture, after.furniture);

  const removeChair = { ...removeTable, id: chair.id, sequence: 4 };
  const next = sync({ ...other, operation: removeChair }).body;
  assert.deepEqual(next.furniture, [after.furniture[1]]);
  const alreadyRemoved = sync({ ...request, operation: removeChair }).body;
  assert.equal(alreadyRemoved.revision, next.revision);
  assert.deepEqual(alreadyRemoved.furniture, next.furniture);
  assert.equal(sync({ ...request, operation: { ...removeTable, id: '' } }).status, 400);
  assert.equal(sync({ ...request, operation: { ...removeTable, kind: 'clearFurniture' } }).status, 400);
});

test('a delayed removal cannot delete an item with the same ID in a replacement room', () => {
  let time = 0;
  const { sync } = createRooms(() => time);
  const request = { room: 'ROOM', client: alice };
  const placePlant = { ...request, client: bob, operation: { kind: 'furnish', item: 'plant', sequence: 1, position, rotation } };
  const old = sync(placePlant).body;
  const removal = { kind: 'removeFurniture', id: old.furniture[0].id, instance: old.instance, sequence: 1 };
  time += 30 * 60_000;
  assert.equal(sync({ ...request, operation: removal }).status, 404);

  const replacement = sync(placePlant).body;
  assert.notEqual(replacement.instance, old.instance);
  assert.equal(replacement.furniture[0].id, removal.id);
  const staleRemoval = sync({ ...request, instance: replacement.instance, operation: removal }).body;
  assert.match(staleRemoval.warning, /room changed/i);
  assert.deepEqual(staleRemoval.furniture, replacement.furniture);
});

test('room presence expires before objects, and an expired room resets stale snapshots', () => {
  let time = 0;
  const { sync: rooms } = createRooms(() => time);
  const first = rooms({ room: 'ROOM', client: alice, operation: place(1) }).body;
  time += 46_000;
  const second = rooms({ room: 'ROOM', client: bob }).body;
  assert.equal(second.players, 1);
  assert.deepEqual(second.objects, first.objects);
  time += 30 * 60_000;
  const third = rooms({ room: 'ROOM', client: bob, instance: second.instance, revision: second.revision }).body;
  assert.notEqual(third.instance, second.instance);
  assert.equal(third.changed, true);
  assert.deepEqual(third.objects, []);
});

test('named player positions update independently of furniture and stay inside their room', () => {
  let time = 0;
  const { sync } = createRooms(() => time);
  const room = 'SHARED';
  const livingRoom = { x: 5.25, y: 1.55, z: 3.85 };
  const kitchen = { x: 1, y: 1.55, z: 1.25 };
  const aliceStart = sync({ room, client: alice, playerName: 'Alice', inApartment: true, playerPosition: livingRoom }).body;
  assert.deepEqual(aliceStart.participants, []);

  const bobRequest = { room, client: bob, playerName: ' Bob ', inApartment: true, playerPosition: kitchen };
  const bobStart = sync(bobRequest).body;
  assert.deepEqual(bobStart.participants, [{ id: alice, name: 'Alice', inApartment: true, position: livingRoom }]);

  const move = sync({ room, client: alice, playerName: 'Alice', inApartment: true, playerPosition: kitchen,
    instance: aliceStart.instance, revision: aliceStart.revision }).body;
  assert.equal(move.changed, false);
  assert.deepEqual(move.participants, [{ id: bob, name: 'Bob', inApartment: true, position: kitchen }]);
  const bobPlaces = sync({ ...bobRequest, operation: { kind: 'furnish', item: 'chair', sequence: 1, position, rotation } }).body;
  assert.deepEqual(bobPlaces.participants[0].position, kitchen);
  assert.equal(bobPlaces.furniture.length, 1);
  assert.deepEqual(sync({ room: 'ELSEWHERE', client: carol }).body.participants, []);

  const bobOutside = sync({ ...bobRequest, inApartment: false }).body;
  assert.equal(bobOutside.players, 2);
  const watcher = { room, client: carol };
  const outside = sync(watcher).body.participants.find(player => player.id === bob);
  assert.deepEqual(outside, { id: bob, name: 'Bob', inApartment: false, position: null });
  assert.match(sync(bobRequest).body.participants.find(player => player.id === carol).name, /^Guest CCCC$/);
  const invalid = sync({ ...bobRequest, playerPosition: { ...kitchen, y: 1000 } });
  assert.equal(invalid.status, 200);
  assert.equal(sync(watcher).body.participants.find(player => player.id === bob).inApartment, false);

  time += 6_001;
  assert.equal(sync(watcher).body.participants.find(player => player.id === alice).inApartment, false);
  time += 45_000;
  assert.deepEqual(sync(watcher).body.participants, []);
});

test('avatar colors are exclusive, synchronized, and released when a player switches colors', async t => {
  const server = createApp(tmpdir()).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/room/sync';
  async function poll(client, operation, room = 'COLORS') {
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room, client, operation }),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const start = await poll(alice);
  const [first, second] = start.avatarColors.map(color => color.hex);
  const choose = (avatarColor, sequence, instance = start.instance) =>
    ({ kind: 'setAvatarColor', avatarColor, sequence, instance });
  const claim = choose(first, 1);
  const contenders = [alice, bob];
  const attempts = await Promise.all(contenders.map(client => poll(client, claim)));
  const winner = attempts.findIndex(snapshot => snapshot.avatarColor === first);
  assert.ok(winner >= 0);
  const loser = 1 - winner;
  assert.equal(attempts[loser].avatarColor, '');
  assert.match(attempts[loser].warning, /taken/i);
  assert.equal((await poll(contenders[loser], claim)).warning, attempts[loser].warning);
  const lateJoiner = await poll(carol);
  assert.equal(lateJoiner.participants.find(player => player.id === contenders[winner]).avatarColor, first);

  assert.equal((await poll(contenders[winner], choose(second, 2))).avatarColor, second);
  assert.equal((await poll(contenders[loser], choose(first, 2))).avatarColor, first);
  const otherRoom = await poll(carol, undefined, 'OTHER');
  assert.equal((await poll(carol, choose(first, 1, otherRoom.instance), 'OTHER')).avatarColor, first);
});

test('avatar colors expire with presence and stale requests cannot claim colors in a replacement room', () => {
  let time = 0;
  const { sync } = createRooms(() => time);
  const room = 'COLORS';
  const start = sync({ room, client: alice }).body;
  const color = start.avatarColors[0].hex;
  const choose = (sequence, avatarColor = color) => ({ kind: 'setAvatarColor', sequence, instance: start.instance, avatarColor });
  assert.equal(sync({ room, client: alice, operation: choose(1, '#123456') }).status, 400);
  assert.equal(sync({ room, client: alice, operation: choose(1) }).body.avatarColor, color);
  time += 45_001;
  assert.equal(sync({ room, client: bob, operation: choose(1) }).body.avatarColor, color);
  time += 30 * 60_000;
  const replacement = sync({ room, client: bob }).body;
  assert.notEqual(replacement.instance, start.instance);
  const stale = sync({ room, client: alice, operation: choose(2) }).body;
  assert.match(stale.warning, /room changed/i);
  assert.equal(stale.avatarColor, '');
});

test('avatar headwear is exclusive per room and becomes available when removed or changed', () => {
  const { sync } = createRooms();
  const room = 'HEADWEAR';
  const poll = (client, operation) => sync({ room, client, operation });
  const start = poll(alice).body;
  const color = start.avatarColors[0].hex;
  const wear = (avatarHeadwear, sequence, instance = start.instance) =>
    ({ kind: 'setAvatarHeadwear', instance, sequence, avatarHeadwear });

  assert.equal(start.avatarHeadwearEnabled, true);
  assert.equal(start.avatarHeadwear, 'none');
  assert.equal(poll(alice, { kind: 'setAvatarColor', instance: start.instance, sequence: 1, avatarColor: color }).status, 200);
  assert.equal(poll(alice, wear('cap', 2)).body.avatarHeadwear, 'cap');
  assert.equal(poll(bob, wear('hat', 1)).body.avatarHeadwear, 'hat');
  const rejectedCap = poll(bob, wear('cap', 2)).body;
  assert.match(rejectedCap.warning, /taken/i);
  assert.equal(rejectedCap.avatarHeadwear, 'hat');
  const rejectedHat = poll(alice, wear('hat', 3)).body;
  assert.match(rejectedHat.warning, /taken/i);
  assert.equal(rejectedHat.avatarHeadwear, 'cap');
  const choices = poll(carol).body.participants;
  assert.deepEqual(choices.map(player => player.avatarHeadwear), ['cap', 'hat']);
  assert.equal(choices.find(player => player.id === alice).avatarColor, color);
  assert.equal(poll(alice, wear('none', 4)).body.avatarHeadwear, 'none');
  assert.equal(poll(carol, wear('none', 1)).body.warning, '');
  assert.match(poll(bob, wear('cap', 2)).body.warning, /taken/i);
  assert.equal(poll(bob, wear('cap', 3)).body.avatarHeadwear, 'cap');
  assert.equal(poll(carol, wear('hat', 2)).body.avatarHeadwear, 'hat');
  assert.equal(poll(alice, wear('cap', 2)).body.avatarHeadwear, 'none');
  assert.equal(poll(alice, wear('unknown', 5)).status, 400);
  const stale = poll(alice, wear('hat', 5, 'expired-room')).body;
  assert.match(stale.warning, /room changed/i);
  assert.equal(stale.avatarHeadwear, 'none');
  assert.equal(stale.avatarColor, color);
  assert.equal(poll(bob).body.participants.find(player => player.id === alice).avatarHeadwear, undefined);

  const otherRoom = sync({ room: 'OTHER-HEADWEAR', client: alice }).body;
  const otherCap = sync({ room: 'OTHER-HEADWEAR', client: alice, operation: wear('cap', 1, otherRoom.instance) }).body;
  assert.equal(otherCap.avatarHeadwear, 'cap');
});

test('invalid operations are rejected before changing state', () => {
  const { sync: rooms } = createRooms();
  const request = { room: 'ROOM', client: alice };
  const invalid = { ...place(1), rotation: { x: 0, y: 0, z: 0, w: 0 } };
  assert.equal(rooms({ ...request, operation: invalid }).status, 400);
  assert.deepEqual(rooms(request).body.objects, []);
  assert.equal(rooms({ ...request, room: '../wrong' }).status, 400);
});

test('opening menu creates a unique code and joining never creates an unknown room', async t => {
  const server = createApp(tmpdir()).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/api/room/';
  const health = await fetch(base + 'health');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('X-Room-Service'), 'web-multiplayer-room-server');
  const post = (action, data = {}) => fetch(base + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  assert.equal((await post('join', { room: 'MISSING' })).status, 404);
  assert.equal((await post('sync', { room: 'MISSING', client: alice, existingOnly: true })).status, 404);
  const first = await post('create');
  assert.equal(first.status, 201);
  const { room } = await first.json();
  assert.match(room, /^[0-9A-F]{6}$/);
  assert.notEqual((await (await post('create')).json()).room, room);
  const joined = await post('join', { room });
  assert.equal(joined.status, 200);
  assert.deepEqual(await joined.json(), { room });
  assert.equal((await post('sync', { room, client: alice, existingOnly: true })).status, 200);
});

test('the published Web origin can preflight and create a room on another host', async t => {
  const origin = 'https://example.github.io';
  const server = createApp(tmpdir(), origin).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/room/create';
  const preflight = await fetch(url, {
    method: 'OPTIONS',
    headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), origin);
  assert.match(preflight.headers.get('Access-Control-Allow-Methods'), /POST/);
  const created = await fetch(url, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('Access-Control-Allow-Origin'), origin);
  assert.equal(created.headers.get('Vary'), 'Origin');
  const denied = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'https://other.example' } });
  assert.equal(denied.headers.get('Access-Control-Allow-Origin'), null);
});

test('the room API shares its HTTPS apartment URL with every client', async t => {
  const modelUrl = 'https://storage.example.test/storage/v1/object/public/models/appartement.glb';
  const origin = 'https://example.github.io';
  const server = createApp(tmpdir(), origin, modelUrl).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/api/room/';
  const preload = await fetch(base + 'apartment', { headers: { Origin: origin } });
  assert.equal(preload.status, 200);
  assert.equal(preload.headers.get('Access-Control-Allow-Origin'), origin);
  assert.deepEqual(await preload.json(), { apartmentUrl: modelUrl });
  const responses = await Promise.all([alice, bob].map(client => fetch(base + 'sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ room: 'ROOM', client }),
  })));
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal((await response.json()).apartmentUrl, modelUrl);
  }
});

test('timeOfDay updates sync to all players in the same room and to late joiners', () => {
  const { sync } = createRooms();
  const room = 'SUN-ROOM';
  const initial = sync({ room, client: alice }).body;
  assert.equal(initial.timeOfDayEnabled, true);
  assert.equal(initial.timeOfDay, 16.5);

  const night = sync({
    room, client: alice, instance: initial.instance, revision: initial.revision,
    operation: { kind: 'setTimeOfDay', sequence: 1, timeOfDay: 22.5 },
  }).body;
  assert.equal(night.changed, true);
  assert.equal(night.timeOfDay, 22.5);
  assert.equal(night.revision, initial.revision + 1);

  const bobView = sync({ room, client: bob }).body;
  assert.equal(bobView.timeOfDay, 22.5);

  const morning = sync({
    room, client: bob, instance: bobView.instance, revision: bobView.revision,
    operation: { kind: 'setTimeOfDay', sequence: 1, timeOfDay: 7.25 },
  }).body;
  assert.equal(morning.timeOfDay, 7.25);

  const aliceUpdate = sync({ room, client: alice, instance: night.instance, revision: night.revision }).body;
  assert.equal(aliceUpdate.changed, true);
  assert.equal(aliceUpdate.timeOfDay, 7.25);

  // Room isolation and bounds validation
  assert.equal(sync({ room: 'OTHER-SUN', client: carol }).body.timeOfDay, 16.5);
  assert.equal(sync({ room, client: alice, operation: { kind: 'setTimeOfDay', sequence: 2, timeOfDay: 25 } }).status, 400);
  assert.equal(sync({ room, client: alice, operation: { kind: 'setTimeOfDay', sequence: 2, timeOfDay: -1 } }).status, 400);
});
