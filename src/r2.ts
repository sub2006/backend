import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { config, r2Enabled } from './config.js';

const client = r2Enabled
  ? new S3Client({
    region: 'auto',
    endpoint: `https://${config.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.R2_ACCESS_KEY_ID,
      secretAccessKey: config.R2_SECRET_ACCESS_KEY,
    },
  })
  : null;

export type ImageContentType = 'image/jpeg' | 'image/png' | 'image/webp';
export type UploadedImage = { objectKey: string; imageUrl: string };

function extensionFor(contentType: ImageContentType): string {
  if (contentType === 'image/jpeg') return 'jpg';
  if (contentType === 'image/png') return 'png';
  return 'webp';
}

function publicUrl(objectKey: string): string {
  const encodedKey = objectKey.split('/').map(encodeURIComponent).join('/');
  return `${config.R2_PUBLIC_BASE_URL.replace(/\/+$/, '')}/${encodedKey}`;
}

export async function uploadImage(
  collection: 'product-images' | 'store-logos',
  ownerId: string,
  data: Buffer,
  contentType: ImageContentType,
): Promise<UploadedImage> {
  if (!client) throw new Error('Cloudflare R2 is not configured.');
  const objectKey = `${collection}/${ownerId}/${randomUUID()}.${extensionFor(contentType)}`;
  await client.send(new PutObjectCommand({
    Bucket: config.R2_BUCKET,
    Key: objectKey,
    Body: data,
    ContentType: contentType,
    CacheControl: 'public, max-age=31536000, immutable',
  }));
  return { objectKey, imageUrl: publicUrl(objectKey) };
}

export async function deleteImage(objectKey: string | null | undefined): Promise<void> {
  if (!client || !objectKey) return;
  await client.send(new DeleteObjectCommand({ Bucket: config.R2_BUCKET, Key: objectKey }));
}
