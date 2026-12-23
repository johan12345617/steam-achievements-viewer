import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  _Object,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { MediaEntity } from './entities/media.entity';
import {
  CompatibleUpload, findPlayback, MAX_VIDEO_SIZE, normalizeETag, playbackConfig, playbackKey, playbackPrefix,
} from './playback';
import { createHash, randomBytes } from 'node:crypto';
import * as path from 'path';

export interface CreateMediaUploadInput {
  allowCompatible?: boolean;
  ownerSteamId: string;
  achievementApiName: string;
  appId: number;
  type: 'image' | 'video';
  fileName: string;
  contentType: string;
  sizeBytes: number;
}

export interface DirectMediaUploadInput {
  ownerSteamId: string;
  achievementApiName: string;
  appId: number;
  type: 'image' | 'video';
  fileName: string;
  contentType: string;
  sizeBytes: number;
  buffer: Buffer;
}

export interface MediaUploadTicket {
  media: MediaEntity;
  compatibleToken?: string;
  uploadUrl: string;
  headers: Record<string, string>;
  expiresInSeconds: number;
}

const SIGNED_READ_EXPIRES_SECONDS = 15 * 60;
const SIGNED_UPLOAD_EXPIRES_SECONDS = 5 * 60;
const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];
const VIDEO_EXTENSIONS = ['.mp4', '.webm', '.mov'];

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);
  private s3Client: S3Client | null = null;

  constructor(private readonly configService: ConfigService) {}

  playbackConfig() {
    this.assertR2Configured();
    return playbackConfig(this.configService.get<string>('R2_ACCOUNT_ID'), this.bucketName);
  }

  async createCompatibleUploadTicket(owner: string, id: string, input: CompatibleUpload) {
    const parts = this.parseMediaId(id);
    if (!parts || parts.ownerSteamId !== owner || parts.type !== 'video') {
      throw new NotFoundException('Original video not found');
    }
    const { sizeBytes, compatibleToken, originalVideo } = input;
    const tag = normalizeETag(input.sourceETag);
    if (!tag || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_VIDEO_SIZE ||
        typeof compatibleToken !== 'string' || !/^[a-f0-9]{64}$/.test(compatibleToken)) {
      throw new BadRequestException('Invalid compatible video upload');
    }
    const key = playbackKey(parts.objectKey, tag, originalVideo);
    const source = await this.assertUploadedObjectExists(parts.objectKey);
    if (source.Metadata?.playback !== createHash('sha256').update(compatibleToken).digest('hex') ||
        normalizeETag(source.ETag) !== tag) {
      throw new ConflictException('Original upload does not match');
    }

    const headers = { 'Content-Type': 'video/mp4', 'If-None-Match': '*' };
    const uploadUrl = await getSignedUrl(this.client, new PutObjectCommand({
      Bucket: this.bucketName,
      Key: key,
      ContentType: headers['Content-Type'],
      ContentLength: sizeBytes,
      IfNoneMatch: '*',
    }), {
      expiresIn: SIGNED_UPLOAD_EXPIRES_SECONDS,
      signableHeaders: new Set(['content-type', 'content-length', 'if-none-match']),
    });
    return { uploadUrl, headers, expiresInSeconds: SIGNED_UPLOAD_EXPIRES_SECONDS };
  }

  async createUploadTicket(input: CreateMediaUploadInput): Promise<MediaUploadTicket> {
    this.assertR2Configured();

    const ext = this.getExtFromFile(input.fileName, input.contentType);
    const safeAchievement = this.safeKeySegment(input.achievementApiName);
    const filename = `${input.type}${ext}`;
    const objectKey = this.mediaObjectKey(input.ownerSteamId, input.appId, safeAchievement, filename);
    const media = this.createMediaEntity({
      ownerSteamId: input.ownerSteamId,
      achievementApiName: input.achievementApiName,
      appId: input.appId,
      type: input.type,
      filename,
      objectKey,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      uploadedAt: new Date(),
    });

    const metadata = this.buildObjectMetadata(media);
    // A Steam ID alone cannot authorize attaching a copy to an existing upload.
    const compatibleToken = input.type === 'video' && input.allowCompatible
      ? randomBytes(32).toString('hex') : undefined;
    if (compatibleToken) metadata.playback = createHash('sha256').update(compatibleToken).digest('hex');
    const uploadUrl = await getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: this.bucketName,
        Key: objectKey,
        ContentType: input.contentType,
        ...(compatibleToken && { ContentLength: input.sizeBytes }),
        Metadata: metadata,
      }),
      {
        expiresIn: SIGNED_UPLOAD_EXPIRES_SECONDS,
        ...(compatibleToken && { signableHeaders: new Set(['content-length', 'content-type']) }),
        unhoistableHeaders: new Set(['x-amz-meta-playback']),
      },
    );

    return {
      media,
      ...(compatibleToken && { compatibleToken }),
      uploadUrl,
      headers: {
        'Content-Type': input.contentType,
        ...(compatibleToken && { 'x-amz-meta-playback': metadata.playback }),
      },
      expiresInSeconds: SIGNED_UPLOAD_EXPIRES_SECONDS,
    };
  }

  async uploadDirect(input: DirectMediaUploadInput): Promise<MediaEntity> {
    this.assertR2Configured();

    const ext = this.getExtFromFile(input.fileName, input.contentType);
    const safeAchievement = this.safeKeySegment(input.achievementApiName);
    const filename = `${input.type}${ext}`;
    const objectKey = this.mediaObjectKey(input.ownerSteamId, input.appId, safeAchievement, filename);
    const media = this.createMediaEntity({
      ownerSteamId: input.ownerSteamId,
      achievementApiName: input.achievementApiName,
      appId: input.appId,
      type: input.type,
      filename,
      objectKey,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      uploadedAt: new Date(),
    });

    const uploaded = await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucketName,
        Key: objectKey,
        ContentType: input.contentType,
        Body: input.buffer,
        Metadata: this.buildObjectMetadata(media),
      }),
    );

    if (input.type === 'video') await this.attachCurrentPlayback(media, uploaded.ETag);
    return this.withSignedUrls(media);
  }

  async completeUpload(ownerSteamId: string, mediaId: string): Promise<MediaEntity> {
    const parts = this.parseMediaId(mediaId);
    if (!parts || parts.ownerSteamId !== ownerSteamId) {
      throw new NotFoundException(`Media item with id ${mediaId} not found`);
    }

    const uploaded = await this.assertUploadedObjectExists(parts.objectKey);
    const media = this.createMediaEntity({
      ownerSteamId,
      achievementApiName: parts.achievementApiName,
      appId: parts.appId,
      type: parts.type,
      filename: parts.filename,
      objectKey: parts.objectKey,
      contentType: this.contentTypeFromFilename(parts.filename),
      sizeBytes: uploaded.ContentLength,
      uploadedAt: uploaded.LastModified ?? new Date(),
    });
    if (parts.type === 'video') await this.attachCurrentPlayback(media, uploaded.ETag);
    return this.withSignedUrls(media);
  }

  async findByAchievement(ownerSteamId: string, achievementApiName: string, appId: number): Promise<MediaEntity[]> {
    const media = await this.findMediaForAchievement(ownerSteamId, appId, achievementApiName);
    return Promise.all(media.map((item) => this.withSignedUrls(item)));
  }

  async findByGame(
    ownerSteamId: string,
    appId: number,
    achievementApiNames: string[] = [],
  ): Promise<MediaEntity[]> {
    if (achievementApiNames.length > 0) {
      const nested = await Promise.all(
        achievementApiNames.map((achievementApiName) =>
          this.findMediaForAchievement(ownerSteamId, appId, achievementApiName),
        ),
      );
      return Promise.all(nested.flat().map((item) => this.withSignedUrls(item)));
    }

    const prefix = `users/${ownerSteamId}/games/${appId}/achievements/`;
    const objects = await this.listObjects(prefix);
    const byAchievement = new Map<string, _Object[]>();

    for (const object of objects) {
      const match = object.Key?.match(/^users\/[^/]+\/games\/\d+\/achievements\/([^/]+)\/(?:media\/[^/]+|playback\/.+)$/);
      if (!match) {
        continue;
      }
      const achievementApiName = match[1];
      const list = byAchievement.get(achievementApiName) ?? [];
      list.push(object);
      byAchievement.set(achievementApiName, list);
    }

    const media = [...byAchievement.entries()].flatMap(([achievementApiName, achievementObjects]) =>
      this.pickAchievementMedia(ownerSteamId, appId, achievementApiName, achievementObjects),
    );
    return Promise.all(media.map((item) => this.withSignedUrls(item)));
  }

  async delete(ownerSteamId: string, mediaId: string): Promise<{ deleted: boolean }> {
    const parts = this.parseMediaId(mediaId);
    if (!parts || parts.ownerSteamId !== ownerSteamId) {
      throw new NotFoundException(`Media item with id ${mediaId} not found`);
    }

    if (parts.type === 'video') {
      const copies = await this.listObjects(playbackPrefix(parts.objectKey));
      for (const copy of copies) {
        if (copy.Key) await this.deleteR2Object(copy.Key);
      }
    }
    await this.deleteR2Object(parts.objectKey);
    return { deleted: true };
  }

  private async findMediaForAchievement(
    ownerSteamId: string,
    appId: number,
    achievementApiName: string,
  ): Promise<MediaEntity[]> {
    const safeAchievement = this.safeKeySegment(achievementApiName);
    const prefix = this.achievementPrefix(ownerSteamId, appId, safeAchievement);
    const objects = await this.listObjects(prefix);
    return this.pickAchievementMedia(ownerSteamId, appId, achievementApiName, objects);
  }

  private pickAchievementMedia(
    ownerSteamId: string,
    appId: number,
    achievementApiName: string,
    objects: _Object[],
  ): MediaEntity[] {
    const originals = objects.filter(object => /\/media\/[^/]+$/.test(object.Key ?? ''));
    const latestImage = this.latestObjectByType(originals, 'image');
    const latestVideo = this.latestObjectByType(originals, 'video');
    return [latestImage, latestVideo]
      .filter((object): object is _Object & { Key: string } => Boolean(object?.Key))
      .map((object) => {
        const filename = path.posix.basename(object.Key);
        const type = this.mediaTypeFromFilename(filename);
        const media = this.createMediaEntity({
          ownerSteamId,
          achievementApiName,
          appId,
          type,
          filename,
          objectKey: object.Key,
          contentType: this.contentTypeFromFilename(filename),
          sizeBytes: object.Size ?? 0,
          uploadedAt: object.LastModified ?? new Date(),
        });
        if (type === 'video') Object.assign(media, findPlayback(object, objects));
        return media;
      });
  }

  private latestObjectByType(objects: _Object[], type: 'image' | 'video'): _Object | null {
    const extensions = type === 'image' ? IMAGE_EXTENSIONS : VIDEO_EXTENSIONS;
    return objects
      .filter((object) => object.Key && extensions.includes(path.posix.extname(object.Key).toLowerCase()))
      .sort((a, b) => (b.LastModified?.getTime() ?? 0) - (a.LastModified?.getTime() ?? 0))[0] ?? null;
  }

  private async listObjects(prefix: string): Promise<_Object[]> {
    const objects: _Object[] = [];
    let token: string | undefined;

    do {
      const response = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucketName,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      objects.push(...(response.Contents ?? []));
      token = response.NextContinuationToken;
    } while (token);

    return objects;
  }

  private createMediaEntity(input: {
    ownerSteamId: string;
    achievementApiName: string;
    appId: number;
    type: 'image' | 'video';
    filename: string;
    objectKey: string;
    contentType?: string | null;
    sizeBytes?: number;
    uploadedAt: Date;
  }): MediaEntity {
    return {
      id: this.mediaId(input.objectKey),
      ownerSteamId: input.ownerSteamId,
      achievementApiName: input.achievementApiName,
      appId: input.appId,
      type: input.type,
      url: input.objectKey,
      thumbnailUrl: input.type === 'image' ? input.objectKey : null,
      caption: null,
      filename: input.filename,
      objectKey: input.objectKey,
      recordKey: null,
      contentType: input.contentType ?? null,
      sizeBytes: input.sizeBytes ?? 0,
      status: 'ready',
      uploadedAt: input.uploadedAt,
    };
  }

  private async withSignedUrls(entity: MediaEntity): Promise<MediaEntity> {
    const clone = { ...entity };
    if (entity.objectKey) {
      clone.url = await getSignedUrl(
        this.client,
        new GetObjectCommand({
          Bucket: this.bucketName,
          Key: entity.objectKey,
        }),
        { expiresIn: SIGNED_READ_EXPIRES_SECONDS },
      );
      clone.thumbnailUrl = entity.type === 'image' ? clone.url : null;
      if (entity.compatibleUrl) {
        clone.compatibleUrl = await getSignedUrl(
          this.client,
          new GetObjectCommand({ Bucket: this.bucketName, Key: entity.compatibleUrl }),
          { expiresIn: SIGNED_READ_EXPIRES_SECONDS },
        );
      }
    }
    return clone;
  }

  private async attachCurrentPlayback(media: MediaEntity, etag: string | undefined): Promise<void> {
    const tag = normalizeETag(etag);
    if (!tag || !media.objectKey) return;
    const prefix = playbackPrefix(media.objectKey);
    try {
      const copies = await this.listObjects(prefix);
      Object.assign(media, findPlayback({ Key: media.objectKey, ETag: tag }, copies));
      for (const copy of copies) {
        // Never prune an in-flight replacement that completed after this upload.
        if (copy.Key && !copy.Key.startsWith(prefix + tag + '/') && copy.LastModified < media.uploadedAt) {
          await this.deleteR2Object(copy.Key);
        }
      }
    } catch {
      this.logger.warn('Could not refresh compatible copies. The original upload is available.');
    }
  }

  private async assertUploadedObjectExists(objectKey: string) {
    try {
      return await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucketName,
          Key: objectKey,
        }),
      );
    } catch {
      throw new BadRequestException('Upload has not reached R2 yet. Please retry in a moment.');
    }
  }

  private async deleteR2Object(key: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucketName,
          Key: key,
        }),
      );
    } catch {
      throw new InternalServerErrorException('Could not delete media from storage. Please retry.');
    }
  }

  private achievementPrefix(ownerSteamId: string, appId: number, achievementApiName: string): string {
    return `users/${ownerSteamId}/games/${appId}/achievements/${achievementApiName}/`;
  }

  private mediaObjectKey(ownerSteamId: string, appId: number, achievementApiName: string, filename: string): string {
    return `${this.achievementPrefix(ownerSteamId, appId, achievementApiName)}media/${filename}`;
  }

  private mediaId(objectKey: string): string {
    return Buffer.from(objectKey).toString('base64url');
  }

  private parseMediaId(mediaId: string): {
    ownerSteamId: string;
    appId: number;
    achievementApiName: string;
    type: 'image' | 'video';
    filename: string;
    objectKey: string;
  } | null {
    try {
      const objectKey = Buffer.from(mediaId, 'base64url').toString('utf8');
      const match = objectKey.match(/^users\/([^/]+)\/games\/(\d+)\/achievements\/([^/]+)\/media\/([^/]+)$/);
      if (!match) {
        return null;
      }
      const filename = match[4];
      return {
        ownerSteamId: match[1],
        appId: Number(match[2]),
        achievementApiName: match[3],
        type: this.mediaTypeFromFilename(filename),
        filename,
        objectKey,
      };
    } catch {
      return null;
    }
  }

  private buildObjectMetadata(entity: MediaEntity): Record<string, string> {
    return {
      steamid: entity.ownerSteamId,
      appid: String(entity.appId),
      achievement: this.safeMetadataValue(entity.achievementApiName),
      type: entity.type,
    };
  }

  private getExtFromFile(fileName: string, mime: string): string {
    const ext = path.extname(fileName).toLowerCase();
    if (ext && /^[a-z0-9.]+$/.test(ext)) {
      return ext;
    }

    const map: Record<string, string> = {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'video/mp4': '.mp4',
      'video/webm': '.webm',
      'video/quicktime': '.mov',
    };
    return map[mime] || '';
  }

  private mediaTypeFromFilename(filename: string): 'image' | 'video' {
    const ext = path.posix.extname(filename).toLowerCase();
    if (IMAGE_EXTENSIONS.includes(ext)) {
      return 'image';
    }
    if (VIDEO_EXTENSIONS.includes(ext)) {
      return 'video';
    }
    throw new BadRequestException(`Unsupported media file extension: ${ext}`);
  }

  private contentTypeFromFilename(filename: string): string | null {
    const ext = path.posix.extname(filename).toLowerCase();
    const map: Record<string, string> = {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
    };
    return map[ext] ?? null;
  }

  private safeKeySegment(value: string): string {
    const safe = value.trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 160);
    if (!safe) {
      throw new BadRequestException('achievementApiName must contain at least one safe character');
    }
    return safe;
  }

  private safeMetadataValue(value: string): string {
    return value.replace(/[^\x20-\x7E]/g, '').slice(0, 256);
  }

  private assertR2Configured(): void {
    const missing = [
      'R2_ACCOUNT_ID',
      'R2_ACCESS_KEY_ID',
      'R2_SECRET_ACCESS_KEY',
      'R2_BUCKET',
    ].filter((key) => !this.configService.get<string>(key));

    if (missing.length > 0) {
      throw new InternalServerErrorException(`R2 is not configured. Missing: ${missing.join(', ')}`);
    }
  }

  private get client(): S3Client {
    this.assertR2Configured();
    if (!this.s3Client) {
      this.s3Client = new S3Client({
        region: 'auto',
        endpoint: `https://${this.configService.get<string>('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com`,
        requestChecksumCalculation: 'WHEN_REQUIRED',
        credentials: {
          accessKeyId: this.configService.get<string>('R2_ACCESS_KEY_ID'),
          secretAccessKey: this.configService.get<string>('R2_SECRET_ACCESS_KEY'),
        },
      });
    }
    return this.s3Client;
  }

  private get bucketName(): string {
    return this.configService.get<string>('R2_BUCKET');
  }
}
