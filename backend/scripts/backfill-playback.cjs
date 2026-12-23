// Run on the recording PC. Nothing is written to R2 without --upload.
const { createHash } = require('node:crypto');
const { createReadStream, promises: fs } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { parseArgs, parseEnv } = require('node:util');
const {
  S3Client, HeadObjectCommand, PutObjectCommand, paginateListObjectsV2,
} = require('@aws-sdk/client-s3');
const {
  MAX_VIDEO_SIZE, findPlayback, normalizeETag, playbackConfig, playbackKey,
} = require('../dist/media/playback');

async function checksum(file) {
  const hash = createHash('md5');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function plan(folder, objects) {
  const originals = objects.filter(o => /\/achievements\/[^/]+\/media\/[^/]+\.(mp4|mov|webm)$/i.test(o.Key));
  const sizes = new Set(originals.map(o => o.Size));
  const local = new Map();
  for (const entry of await fs.readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(mp4|mov|webm)$/i.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    const { size } = await fs.stat(file);
    if (sizes.has(size)) local.set(size + '/' + await checksum(file), file);
  }

  const jobs = [];
  let existing = 0;
  let unmatched = 0;
  const copiesByPrefix = new Map();
  for (const obj of objects) {
    const index = obj.Key.indexOf('/playback/');
    if (index === -1) continue;
    const prefix = obj.Key.slice(0, index);
    if (!copiesByPrefix.has(prefix)) copiesByPrefix.set(prefix, []);
    copiesByPrefix.get(prefix).push(obj);
  }
  for (const source of originals) {
    const bucket = copiesByPrefix.get(source.Key.slice(0, source.Key.lastIndexOf('/media/'))) ?? [];
    if (findPlayback(source, bucket)) {
      existing++;
      continue;
    }
    // Only single-part ETags can be matched to a local file's MD5.
    const etag = normalizeETag(source.ETag);
    const file = etag && local.get(source.Size + '/' + etag);
    if (file) jobs.push({ source, file });
    else unmatched++;
  }
  return { originals: originals.length, existing, unmatched, jobs };
}

async function checkServer(api, expected) {
  const url = new URL(api.replace(/\/+$/, '') + '/media/san/playback-config');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Provide the deployed HTTPS API base, including /api');
  }
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('Deployed playback API unavailable (HTTP ' + response.status + ')');
  const config = await response.json();
  if (config.version !== expected.version || config.storageId !== expected.storageId) {
    throw new Error('Deployed playback version or R2 storage does not match this configuration');
  }
}

async function uploadCopy(client, Bucket, { source, file }, encode) {
  const work = await fs.mkdtemp(path.join(tmpdir(), 'sav-playback-'));
  const output = path.join(work, 'compatible.mp4');
  try {
    const { originalVideo } = await encode(file, output);
    const { size } = await fs.stat(output);
    if (!size || size > MAX_VIDEO_SIZE) throw new Error('Invalid compatible video size');
    if (await checksum(file) !== normalizeETag(source.ETag)) throw new Error('Local file changed');
    const Key = playbackKey(source.Key, source.ETag, originalVideo);
    const current = await client.send(new HeadObjectCommand({ Bucket, Key: source.Key, IfMatch: source.ETag }));
    if (current.ETag !== source.ETag || current.ContentLength !== source.Size) throw new Error('R2 original changed');
    const digest = await checksum(output);
    await client.send(new PutObjectCommand({
      Bucket, Key, Body: createReadStream(output), ContentLength: size,
      ContentType: 'video/mp4', IfNoneMatch: '*', ContentMD5: Buffer.from(digest, 'hex').toString('base64'),
    }));
    const saved = await client.send(new HeadObjectCommand({ Bucket, Key }));
    if (normalizeETag(saved.ETag) !== digest || saved.ContentLength !== size) throw new Error('R2 copy verification failed');
    return size;
  } finally {
    await fs.rm(output, { force: true });
    await fs.rmdir(work);
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    owner: { type: 'string' }, folder: { type: 'string' }, api: { type: 'string' },
    encoder: { type: 'string' }, upload: { type: 'boolean' },
  } });
  if (!values.folder || !/^\d{17}$/.test(values.owner) || (values.upload && !values.api)) {
    throw new Error('Use --owner STEAM_ID_64 --folder PATH [--api HTTPS_API_BASE --upload] [--encoder PATH]');
  }
  const envPath = path.resolve(__dirname, '../.env');
  const settings = await fs.readFile(envPath, 'utf8').then(parseEnv).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return {};
  });
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET } = { ...settings, ...process.env };
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET) throw new Error('Missing R2 configuration');
  const client = new S3Client({
    region: 'auto', endpoint: 'https://' + R2_ACCOUNT_ID + '.r2.cloudflarestorage.com',
    credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
    requestChecksumCalculation: 'WHEN_REQUIRED',
  });
  try {
    const objects = [];
    for await (const page of paginateListObjectsV2({ client }, { Bucket: R2_BUCKET, Prefix: 'users/' + values.owner + '/games/' })) {
      objects.push(...(page.Contents ?? []));
    }
    const { jobs, ...counts } = await plan(values.folder, objects);
    console.log({ ...counts, matchedForConversion: jobs.length });
    if (!values.upload || !jobs.length) return;
    await checkServer(values.api, playbackConfig(R2_ACCOUNT_ID, R2_BUCKET));
    const encoder = values.encoder ? path.resolve(values.encoder)
      : path.resolve(__dirname, '../../../SteamAchievementNotifier/dist/app/savvideo.js');
    const { encodeCompatibleVideo } = require(encoder);
    if (typeof encodeCompatibleVideo !== 'function') throw new Error('Build the updated SAN encoder first');
    let uploaded = 0;
    let bytes = 0;
    for (const job of jobs) {
      try {
        bytes += await uploadCopy(client, R2_BUCKET, job, encodeCompatibleVideo);
        console.log('Verified copy ' + (++uploaded) + ' of ' + jobs.length);
      } catch (error) {
        process.exitCode = 1;
        console.error('Skipped ' + path.basename(job.file) + ': ' + error.name + ' ' + (error.$metadata?.httpStatusCode ?? error.message));
      }
    }
    console.log({ uploaded, bytes });
  } finally {
    client.destroy();
  }
}

module.exports = { plan, checkServer, uploadCopy };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
