import {
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { Logger } from './logger.js';

const logger = new Logger('s3');

export class ObjectStore {
  public readonly client: S3Client;
  public readonly bucket: string;

  constructor(
    endpoint = process.env.S3_ENDPOINT ?? 'http://localhost:9000',
    bucket = process.env.S3_BUCKET ?? 'pariksha-assets',
  ) {
    this.bucket = bucket;
    this.client = new S3Client({
      endpoint,
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY ?? 'minioadmin',
        secretAccessKey: process.env.S3_SECRET_KEY ?? 'minioadmin',
      },
    });
  }

  async ensureBucket(): Promise<void> {
    let attempt = 0;
    while (attempt < 15) {
      try {
        await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
        return;
      } catch {
        try {
          await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
          logger.info(`Created S3 bucket ${this.bucket}`);
          return;
        } catch (err) {
          attempt += 1;
          await new Promise((r) => setTimeout(r, 500));
          if (attempt >= 15) {
            logger.warn('Could not ensure S3 bucket', { error: (err as Error).message });
          }
        }
      }
    }
  }

  async putObject(key: string, body: Buffer | string, contentType = 'application/octet-stream'): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: typeof body === 'string' ? Buffer.from(body, 'utf8') : body,
        ContentType: contentType,
      }),
    );
  }

  async getObject(key: string): Promise<Buffer> {
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
    const bytes = await res.Body?.transformToByteArray();
    if (!bytes) throw new Error(`Empty object for key ${key}`);
    return Buffer.from(bytes);
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch {
      return false;
    }
  }
}
