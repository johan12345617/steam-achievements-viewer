const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const { promises: fs } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { ConfigService } = require('@nestjs/config');
const { MediaService } = require('../dist/media/media.service');
const { MediaController, SanMediaController } = require('../dist/media/media.controller');
const { MAX_VIDEO_SIZE, playbackKey, playbackConfig, findPlayback } = require('../dist/media/playback');
const { checkServer, plan, uploadCopy } = require('../scripts/backfill-playback.cjs');

const ownerSteamId = '76561198000000001';
const appId = 1030300;
const name = 'VOYAGER';
const root = 'users/' + ownerSteamId + '/games/' + appId + '/achievements/' + name;
const Key = root + '/media/video.mp4';
const ETag = '"' + 'a'.repeat(32) + '"';
const original = { Key, ETag, Size: 30123951, LastModified: new Date('2026-12-12T00:00:00Z') };
const video = { codec: 'av01.0.13M.10.0.110.09.16.09.1', width: 3840, height: 2160, frameRate: 60, bitrate: 7931972 };
const copy = { Key: playbackKey(Key, ETag, video), Size: 11929377, LastModified: new Date('2026-12-12T00:01:00Z') };
const id = key => Buffer.from(key).toString('base64url');
const md5 = data => createHash('md5').update(data).digest('hex');

// Use a real SDK signer with fake credentials. No commands leave this process.
function fixture(objects = [original]) {
  const svc = new MediaService(new ConfigService({
    R2_ACCOUNT_ID: 'test', R2_BUCKET: 'test-bucket', R2_ACCESS_KEY_ID: 'fake', R2_SECRET_ACCESS_KEY: 'fake',
  }));
  const deletes = [];
  svc.client.send = async command => {
    const { Prefix, Key, ContinuationToken } = command.input;
    switch (command.constructor.name) {
      case 'ListObjectsV2Command': {
        const entries = objects.filter(o => o.Key.startsWith(Prefix));
        const offset = Number(ContinuationToken ?? 0);
        return { Contents: entries.slice(offset, offset + 1), NextContinuationToken: offset + 1 < entries.length ? String(offset + 1) : undefined };
      }
      case 'HeadObjectCommand': {
        const obj = objects.find(o => o.Key === Key);
        if (!obj) throw new Error('Missing object');
        return { ...obj, ContentLength: obj.Size };
      }
      case 'DeleteObjectCommand':
        deletes.push(Key);
        return {};
      default: throw new Error('Unexpected storage call');
    }
  };
  return { svc, san: new SanMediaController(svc), deletes };
}

test('only signed SAN originals allow 1 GiB, with the exact upload length bound to the ticket', async () => {
  const { san, svc } = fixture();
  const max = 1024 ** 3;
  const input = { ownerSteamId, appId, type: 'video', contentType: 'video/mp4', fileName: '4k.mp4', sizeBytes: max };
  const ticket = await san.createUploadTicket(name, input);
  assert.equal(ticket.media.sizeBytes, max);
  const headers = new URL(ticket.uploadUrl).searchParams.get('X-Amz-SignedHeaders').split(';');
  assert.ok(headers.includes('content-length'));
  assert.ok(headers.includes('content-type'));
  await assert.rejects(san.createUploadTicket(name, { ...input, sizeBytes: max + 1 }), { status: 400 });
  await assert.rejects(san.createUploadTicket(name, {
    ...input, type: 'image', contentType: 'image/png', fileName: 'shot.png', sizeBytes: 50 * 1024 * 1024 + 1,
  }), { status: 400 });
  assert.equal(MAX_VIDEO_SIZE, 100 * 1024 * 1024);
  const manual = new MediaController(svc);
  await assert.rejects(manual.createUploadTicket({ user: { steamId: ownerSteamId } }, name, {
    ...input, sizeBytes: MAX_VIDEO_SIZE + 1,
  }), { status: 400 });
});

test('SAN uploads bind a conditional, size-limited MP4 PUT to the original upload', async () => {
  const stored = { ...original };
  const { san } = fixture([stored]);
  assert.deepEqual(san.playbackConfig(), playbackConfig('test', 'test-bucket'));
  const input = { ownerSteamId, appId, type: 'video', contentType: 'video/mp4', fileName: 'Voyager.mp4', sizeBytes: original.Size };
  const ticket = await san.createUploadTicket(name, input);
  assert.match(ticket.compatibleToken, /^[a-f0-9]{64}$/);
  assert.equal(ticket.media.id, id(Key));
  const sourceUrl = new URL(ticket.uploadUrl);
  assert.match(sourceUrl.searchParams.get('X-Amz-SignedHeaders'), /x-amz-meta-playback/);
  stored.Metadata = { playback: ticket.headers['x-amz-meta-playback'] };
  assert.equal(stored.Metadata.playback, createHash('sha256').update(ticket.compatibleToken).digest('hex'));
  const body = { ownerSteamId, compatibleToken: ticket.compatibleToken, sourceETag: ETag, sizeBytes: copy.Size, originalVideo: video };
  const compatible = await san.createCompatibleUploadTicket(ticket.media.id, body);
  const url = new URL(compatible.uploadUrl);
  assert.ok(url.pathname.endsWith('/' + copy.Key));
  assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'content-length;content-type;host;if-none-match');
  assert.deepEqual(compatible.headers, { 'Content-Type': 'video/mp4', 'If-None-Match': '*' });
  const image = await san.createUploadTicket(name, { ...input, type: 'image', contentType: 'image/png', fileName: 'shot.png' });
  assert.equal(image.compatibleToken, undefined);
  await assert.rejects(san.createCompatibleUploadTicket(image.media.id, body), { status: 404 });
  for (const patch of [
    { ownerSteamId: '76561198000000002' }, { compatibleToken: 'b'.repeat(64) },
    { sourceETag: '9'.repeat(32) }, { compatibleToken: undefined }, { sizeBytes: 0 },
    { sizeBytes: MAX_VIDEO_SIZE + 1 }, { originalVideo: { ...video, codec: 'bad/codec' } },
    { originalVideo: { ...video, frameRate: -1 } }, { originalVideo: { ...video, bitrate: null } },
  ]) await assert.rejects(san.createCompatibleUploadTicket(ticket.media.id, { ...body, ...patch }));
});

test('paged achievement, game and resolve listings keep original identity and sign only the matching copy', async () => {
  const image = { ...original, Key: root + '/media/image.jpg' };
  const stale = { ...copy, Key: playbackKey(Key, '1'.repeat(32), video) };
  const { svc } = fixture([image, stale, original, copy]);
  for (const items of [
    await svc.findByAchievement(ownerSteamId, name, appId), await svc.findByGame(ownerSteamId, appId),
    await svc.findByGame(ownerSteamId, appId, [name]),
  ]) {
    assert.equal(items.length, 2);
    const [photo, clip] = items;
    assert.equal(photo.type, 'image');
    assert.equal(photo.compatibleUrl, undefined);
    assert.equal(clip.id, id(Key));
    assert.equal(clip.sizeBytes, original.Size);
    assert.deepEqual(clip.originalVideo, video);
    assert.ok(new URL(clip.url).pathname.endsWith('/' + Key));
    assert.ok(new URL(clip.compatibleUrl).pathname.endsWith('/' + copy.Key));
    assert.equal(new URL(clip.compatibleUrl).searchParams.get('X-Amz-Expires'), '900');
  }
});

test('missing, stale, invalid and orphan copies never become original media', async () => {
  const replaced = { ...original, ETag: 'b'.repeat(32) };
  const bad = { ...copy, Key: playbackKey(Key, ETag).replace(/\.mp4$/, '.invalid.mp4') };
  for (const objects of [[original], [copy, replaced], [original, bad], [original, { ...copy, Size: 0 }]]) {
    const [media] = await fixture(objects).svc.findByAchievement(ownerSteamId, name, appId);
    assert.equal(media.id, id(Key));
    assert.equal(media.compatibleUrl, undefined);
    assert.equal(media.originalVideo, undefined);
  }
  assert.deepEqual(await fixture([copy]).svc.findByGame(ownerSteamId, appId), []);
  const plain = { ...copy, Key: playbackKey(Key, ETag) };
  assert.deepEqual(findPlayback(original, [plain]), { compatibleUrl: plain.Key });
});

test('replacement and owner deletion clean up the matching video copies only', async () => {
  const stale = { ...copy, Key: playbackKey(Key, 'd'.repeat(32)), LastModified: new Date(0) };
  const next = { ...copy, Key: playbackKey(Key, 'e'.repeat(32)) };
  const { svc, deletes } = fixture([original, copy, stale, next]);
  const media = await svc.completeUpload(ownerSteamId, id(Key));
  assert.ok(media.compatibleUrl);
  assert.deepEqual(deletes, [stale.Key]);
  const owned = fixture([original, copy, { ...copy, Key: root + '/media/image.jpg' }]);
  await assert.rejects(owned.svc.delete('76561198000000002', id(Key)), { status: 404 });
  await assert.rejects(owned.svc.delete(ownerSteamId, id(copy.Key)), { status: 404 });
  assert.deepEqual(owned.deletes, []);
  await owned.svc.delete(ownerSteamId, id(Key));
  assert.deepEqual(owned.deletes, [copy.Key, Key]);
});

test('live backfill requires a matching deployment and storage fingerprint', async t => {
  const config = playbackConfig('test', 'bucket');
  const api = 'https://example.invalid/api';
  const mock = t.mock.method(global, 'fetch', async () => new Response('', { status: 404 }));
  await assert.rejects(checkServer(api, config), /HTTP 404/);
  mock.mock.mockImplementation(async () => Response.json(config));
  await assert.rejects(checkServer(api, { ...config, version: 'other' }), /does not match/);
  await assert.rejects(checkServer(api, playbackConfig('test', 'other')), /does not match/);
  await checkServer(api, config);
});

test('backfill matches content, skips unknown files and completed work, and verifies each new upload', async t => {
  const folder = await fs.mkdtemp(path.join(tmpdir(), 'playback-test-'));
  const file = path.join(folder, 'different-name.mp4');
  t.after(async () => { await fs.unlink(file); await fs.rmdir(folder); });
  await fs.writeFile(file, 'content');
  const good = { ...original, Size: 7, ETag: '"' + md5('content') + '"' };
  const other = { ...good, Key: Key.replace(name, 'OTHER'), ETag };
  const result = await plan(folder, [good, other]);
  assert.equal(result.unmatched, 1);
  assert.deepEqual(result.jobs, [{ source: good, file }]);
  const output = Buffer.from('compatible output');
  const sent = [];
  const client = { send: async command => {
    const input = command.input;
    sent.push(input);
    if (input.Key === Key) return { ETag: good.ETag, ContentLength: good.Size };
    if (input.Body) {
      for await (const _chunk of input.Body) { /* consume stream as R2 would */ }
      return {};
    }
    return { ETag: md5(output), ContentLength: output.length };
  } };
  const encode = async (_src, dest) => { await fs.writeFile(dest, output); return { originalVideo: video }; };
  assert.equal(await uploadCopy(client, 'bucket', result.jobs[0], encode), output.length);
  assert.equal(sent[0].IfMatch, good.ETag);
  assert.equal(sent[1].IfNoneMatch, '*');
  assert.equal(sent[1].Key, playbackKey(good.Key, good.ETag, video));
  assert.equal(sent[2].Key, sent[1].Key);
  assert.equal((await plan(folder, [good, { Key: sent[1].Key, Size: output.length }])).existing, 1);
  await fs.writeFile(file, 'changed');
  await assert.rejects(uploadCopy(client, 'bucket', result.jobs[0], encode), /Local file changed/);
  assert.equal(sent.length, 3);
});
