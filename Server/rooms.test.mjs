import assert from 'node:assert/strict';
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
  assert.equal(sync({ room, client: carol, operation: furnish('plant', { ...position, y: 1 }) }).status, 400);
  assert.equal(sync({ room, client: carol, operation: furnish('sofa', position) }).status, 400);
  assert.deepEqual(sync({ room: 'OTHER', client: carol }).body.furniture, []);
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
