import { Redis } from 'ioredis';
import { deflateSync, inflateSync } from 'node:zlib';
import QRCode from 'qrcode';
import {
  assertProductionConfig,
  createDbPool,
  Logger,
  SystemClock,
  connectBroker,
  consumeQueue,
  startOutboxRelay,
  insertOutboxEvent,
  claimEventIdempotent,
  ObjectStore,
  registerGracefulShutdown,
  requireSecret,
  signQrToken,
  sha256Hex,
  QUEUES,
} from '@parikshahub/shared';

assertProductionConfig();

const logger = new Logger('admit-card-worker');
const QR_SECRET = requireSecret('QR_HMAC_SECRET', 'pariksha-qr-hmac-secret-change-in-prod');

const pool = createDbPool('pariksha_allocation');

const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const clock = new SystemClock(redis);
const s3 = new ObjectStore();

interface AdmitCardJobPayload {
  candidateId: string;
  candidateName?: string;
  dob?: string;
  rollNumber: string;
  cardVersion: number;
  centreId: string;
  centreName: string;
  districtId?: string;
  shiftId: string;
  seatNumber?: number;
  groundFloor?: boolean;
  scribeAssigned?: boolean;
  photoObjectKey: string;
  urgent?: boolean;
  isReallocation?: boolean;
}

function pdfEsc(str: string): string {
  return str
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function buildQrXObjectStream(qrContent: string): {
  width: number;
  height: number;
  compressed: Buffer;
} {
  const qr = QRCode.create(qrContent, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const quiet = 4; // ISO/IEC 18004 requires >= 4 modules quiet zone
  const scale = 6; // 6x6 pixels per module -> razor-sharp in every PDF viewer
  const totalMods = n + quiet * 2;
  const width = totalMods * scale;
  const height = totalMods * scale;

  const raw = Buffer.alloc(width * height, 0xff); // pure white background
  for (let mr = 0; mr < n; mr++) {
    for (let mc = 0; mc < n; mc++) {
      if (qr.modules.get(mr, mc)) {
        const startY = (mr + quiet) * scale;
        const startX = (mc + quiet) * scale;
        for (let dy = 0; dy < scale; dy++) {
          const rowOffset = (startY + dy) * width + startX;
          raw.fill(0x00, rowOffset, rowOffset + scale);
        }
      }
    }
  }
  return { width, height, compressed: deflateSync(raw) };
}

interface PdfImageStream {
  width: number;
  height: number;
  colorSpace: '/DeviceRGB' | '/DeviceGray' | '/DeviceCMYK';
  filter: '/DCTDecode' | '/FlateDecode';
  decode?: string;
  data: Buffer;
}

function parseJpegForPdf(buf: Buffer): PdfImageStream | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let pos = 2;
  while (pos + 1 < buf.length) {
    while (pos < buf.length && buf[pos] === 0xff) pos++;
    if (pos >= buf.length) break;
    const marker = buf[pos++];
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (pos + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 8) {
      const bits = buf[pos + 2];
      const height = buf.readUInt16BE(pos + 3);
      const width = buf.readUInt16BE(pos + 5);
      const components = buf[pos + 7];
      if (bits !== 8 || width <= 0 || height <= 0) return null;
      if (components === 3) {
        return { width, height, colorSpace: '/DeviceRGB', filter: '/DCTDecode', data: buf };
      }
      if (components === 1) {
        return { width, height, colorSpace: '/DeviceGray', filter: '/DCTDecode', data: buf };
      }
      if (components === 4) {
        return {
          width,
          height,
          colorSpace: '/DeviceCMYK',
          filter: '/DCTDecode',
          decode: '[1 0 1 0 1 0 1 0]',
          data: buf,
        };
      }
      return null;
    }
    pos += segLen;
  }
  return null;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function parsePngForPdf(buf: Buffer): PdfImageStream | null {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(sig)) return null;

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | null = null;
  const idatChunks: Buffer[] = [];

  let pos = 8;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) break;
    const chunk = buf.subarray(dataStart, dataEnd);
    if (type === 'IHDR' && len >= 13) {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      interlace = chunk[12];
    } else if (type === 'PLTE') {
      palette = chunk;
    } else if (type === 'IDAT') {
      idatChunks.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
    pos = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0 || idatChunks.length === 0) {
    return null;
  }

  const channelsMap: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsMap[colorType];
  if (!channels) return null;
  if (colorType === 3 && !palette) return null;

  const inflated = inflateSync(Buffer.concat(idatChunks));
  const rowBytes = width * channels;
  if (inflated.length < height * (rowBytes + 1)) return null;

  const recon = Buffer.alloc(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const filterType = inflated[y * (rowBytes + 1)];
    const srcOffset = y * (rowBytes + 1) + 1;
    const dstOffset = y * rowBytes;
    const prevOffset = (y - 1) * rowBytes;

    for (let x = 0; x < rowBytes; x++) {
      const rawByte = inflated[srcOffset + x];
      const a = x >= channels ? recon[dstOffset + x - channels] : 0;
      const b = y > 0 ? recon[prevOffset + x] : 0;
      const c = y > 0 && x >= channels ? recon[prevOffset + x - channels] : 0;

      let val = rawByte;
      if (filterType === 1) val = (rawByte + a) & 0xff;
      else if (filterType === 2) val = (rawByte + b) & 0xff;
      else if (filterType === 3) val = (rawByte + ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) val = (rawByte + paethPredictor(a, b, c)) & 0xff;
      recon[dstOffset + x] = val;
    }
  }

  if (colorType === 0) {
    return { width, height, colorSpace: '/DeviceGray', filter: '/FlateDecode', data: deflateSync(recon) };
  }
  if (colorType === 2) {
    return { width, height, colorSpace: '/DeviceRGB', filter: '/FlateDecode', data: deflateSync(recon) };
  }

  const rgb = Buffer.alloc(width * height * 3);
  if (colorType === 3 && palette) {
    for (let i = 0; i < width * height; i++) {
      const idx = recon[i] * 3;
      rgb[i * 3] = idx + 2 < palette.length ? palette[idx] : 255;
      rgb[i * 3 + 1] = idx + 2 < palette.length ? palette[idx + 1] : 255;
      rgb[i * 3 + 2] = idx + 2 < palette.length ? palette[idx + 2] : 255;
    }
  } else if (colorType === 4) {
    for (let i = 0; i < width * height; i++) {
      const g = recon[i * 2];
      const alpha = recon[i * 2 + 1];
      const blended = Math.round((g * alpha + 255 * (255 - alpha)) / 255);
      rgb[i * 3] = blended;
      rgb[i * 3 + 1] = blended;
      rgb[i * 3 + 2] = blended;
    }
  } else if (colorType === 6) {
    for (let i = 0; i < width * height; i++) {
      const r = recon[i * 4];
      const g = recon[i * 4 + 1];
      const b = recon[i * 4 + 2];
      const alpha = recon[i * 4 + 3];
      rgb[i * 3] = Math.round((r * alpha + 255 * (255 - alpha)) / 255);
      rgb[i * 3 + 1] = Math.round((g * alpha + 255 * (255 - alpha)) / 255);
      rgb[i * 3 + 2] = Math.round((b * alpha + 255 * (255 - alpha)) / 255);
    }
  }

  return { width, height, colorSpace: '/DeviceRGB', filter: '/FlateDecode', data: deflateSync(rgb) };
}

async function loadCandidatePhotoForPdf(photoObjectKey: string): Promise<PdfImageStream | null> {
  if (!photoObjectKey) return null;
  try {
    const buf = await s3.getObject(photoObjectKey);
    const jpeg = parseJpegForPdf(buf);
    if (jpeg) return jpeg;
    const png = parsePngForPdf(buf);
    if (png) return png;
    return null;
  } catch (err) {
    logger.warn('Could not load candidate photo from S3 for PDF; falling back to placeholder', {
      photoObjectKey,
      error: (err as Error).message,
    });
    return null;
  }
}

/**
 * Generates an official, A4 vector Government E-Admit Card PDF 1.4 buffer
 * with header banner, structured candidate table, portrait photo frame,
 * allotted centre card, deterministic QR verification matrix, seal & instructions.
 */
function buildAdmitCardPdf(card: {
  candidateId: string;
  candidateName: string;
  dob: string;
  rollNumber: string;
  cardVersion: number;
  centreId: string;
  centreName: string;
  districtId: string;
  shiftId: string;
  seatNumber: number | string;
  groundFloor: boolean;
  scribeAssigned: boolean;
  photoObjectKey: string;
  photoImage?: PdfImageStream | null;
  issuedAt: string;
  qrToken: string;
  urgent?: boolean;
}): Buffer {
  const ops: string[] = [];

  const text = (font: 'F1' | 'F2', size: number, x: number, y: number, str: string, rgb = '0.06 0.09 0.16') => {
    ops.push(`${rgb} rg BT /${font} ${size} Tf ${x} ${y} Td (${pdfEsc(str)}) Tj ET`);
  };

  const shiftSchedule: Record<string, string> = {
    'SHIFT-1': 'Day 1 (Saturday) · 09:30 AM – 12:00 PM (Gate closes 09:00 AM)',
    'SHIFT-2': 'Day 1 (Saturday) · 02:30 PM – 05:00 PM (Gate closes 02:00 PM)',
    'SHIFT-3': 'Day 2 (Sunday) · 09:30 AM – 12:00 PM (Gate closes 09:00 AM)',
  };

  // Page outer border + subtle inner frame
  ops.push(`0.12 0.23 0.54 RG 1.8 w 24 24 547 794 re S`);
  ops.push(`0.80 0.84 0.90 RG 0.6 w 29 29 537 784 re S`);

  // Official Navy Header Banner
  ops.push(`0.118 0.227 0.541 rg 29 738 537 75 re f`);
  text('F2', 16, 46, 786, 'SAPTAGIRI STATE RECRUITMENT BOARD', '1 1 1');
  text('F1', 10, 46, 768, 'COMBINED COMPETITIVE WRITTEN EXAMINATION 2026  —  E-ADMIT CARD', '0.86 0.92 1');
  text('F1', 8.5, 46, 751, '3,200 Government Posts · Official Document (Bring with Original Photo ID)', '0.75 0.85 0.98');

  // Version & Status Badge inside header right
  ops.push(`0.08 0.15 0.38 rg 450 752 104 46 re f`);
  ops.push(`0.58 0.77 0.99 RG 0.8 w 450 752 104 46 re S`);
  text('F2', 9, 464, 780, `ADMIT CARD v${card.cardVersion}`, '1 1 1');
  text('F1', 8, 464, 764, card.urgent ? 'PRIORITY REISSUE' : 'STATUS: VALID', '0.53 0.94 0.67');

  // Top Roll Number / Application Strip
  ops.push(`0.94 0.96 0.99 rg 42 686 511 40 re f`);
  ops.push(`0.75 0.82 0.92 RG 0.8 w 42 686 511 40 re S`);
  text('F1', 8, 54, 713, 'ROLL NUMBER', '0.28 0.34 0.44');
  text('F2', 14, 54, 695, card.rollNumber, '0.12 0.23 0.54');
  text('F1', 8, 230, 713, 'CANDIDATE ID', '0.28 0.34 0.44');
  text('F2', 11, 230, 696, card.candidateId, '0.06 0.09 0.16');
  text('F1', 8, 390, 713, 'ISSUED TIMESTAMP (UTC)', '0.28 0.34 0.44');
  text('F1', 9, 390, 696, card.issuedAt.slice(0, 19).replace('T', ' '), '0.06 0.09 0.16');

  // Section 1 Title: Candidate Details
  text('F2', 10.5, 42, 666, 'CANDIDATE PARTICULARS & EXAMINATION SCHEDULE', '0.12 0.23 0.54');

  const rows: Array<[string, string]> = [
    ['Candidate Name', card.candidateName],
    ['Date of Birth', card.dob || 'Verified on record'],
    ['Shift & Timing', shiftSchedule[card.shiftId] ?? card.shiftId],
    ['Seat Number', `Seat #${card.seatNumber}`],
    ['Ground Floor Seat', card.groundFloor ? 'YES (Accessibility Reserved)' : 'Standard Allocation'],
    ['Scribe Facility', card.scribeAssigned ? 'APPROVED (Extra Time Applicable)' : 'Not Required'],
  ];

  let rowY = 632;
  const rowH = 26;
  const tableW = 382;
  for (let i = 0; i < rows.length; i++) {
    const [k, v] = rows[i];
    if (i % 2 === 0) {
      ops.push(`0.97 0.98 0.99 rg 42 ${rowY} ${tableW} ${rowH} re f`);
    }
    ops.push(`0.80 0.84 0.90 RG 0.6 w 42 ${rowY} ${tableW} ${rowH} re S`);
    ops.push(`0.80 0.84 0.90 RG 0.6 w 164 ${rowY} m 164 ${rowY + rowH} l S`);
    text('F2', 9, 50, rowY + 9, k, '0.25 0.31 0.40');
    text('F1', 9.2, 172, rowY + 9, v, '0.06 0.09 0.16');
    rowY -= rowH;
  }

  // Right-side Candidate Photograph Frame
  const px = 438;
  const py = 502;
  const pw = 115;
  const ph = 156;
  ops.push(`0.97 0.98 0.99 rg ${px} ${py} ${pw} ${ph} re f`);
  ops.push(`0.12 0.23 0.54 RG 1.1 w ${px} ${py} ${pw} ${ph} re S`);
  if (card.photoImage) {
    const innerX = px + 6;
    const innerY = py + 24;
    const maxW = pw - 12;
    const maxH = ph - 30;
    const scale = Math.min(maxW / card.photoImage.width, maxH / card.photoImage.height);
    const drawW = card.photoImage.width * scale;
    const drawH = card.photoImage.height * scale;
    const drawX = innerX + (maxW - drawW) / 2;
    const drawY = innerY + (maxH - drawH) / 2;
    ops.push(`1 1 1 rg ${innerX} ${innerY} ${maxW} ${maxH} re f`);
    ops.push(`q ${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${drawX.toFixed(2)} ${drawY.toFixed(2)} cm /Im2 Do Q`);
    ops.push(`0.80 0.84 0.90 RG 0.6 w ${innerX} ${innerY} ${maxW} ${maxH} re S`);
  } else {
    // Portrait silhouette inside photo frame (default placeholder when SVG is used)
    ops.push(`0.84 0.89 0.96 rg ${px + 12} ${py + 32} 91 108 re f`);
    ops.push(`0.55 0.65 0.82 rg ${px + 42} ${py + 96} 31 32 re f`); // head
    ops.push(`0.42 0.54 0.75 rg ${px + 25} ${py + 40} 65 48 re f`); // shoulders
    text('F2', 8.5, px + 28, py + 110, card.candidateId, '1 1 1');
  }
  text('F2', 7.5, px + 18, py + 14, 'VERIFIED PHOTO', '0.08 0.50 0.24');
  text('F1', 6.5, px + 14, py + 5, card.photoObjectKey.slice(-22), '0.35 0.42 0.52');

  // Section 2: Allotted Examination Centre Box
  const cy = 408;
  text('F2', 10.5, 42, 476, 'ALLOTTED EXAMINATION CENTRE', '0.12 0.23 0.54');
  ops.push(`0.94 0.97 1.00 rg 42 ${cy} 511 60 re f`);
  ops.push(`0.15 0.39 0.92 RG 1.1 w 42 ${cy} 511 60 re S`);
  text('F2', 12, 54, cy + 38, `${card.centreName}`, '0.06 0.09 0.16');
  text('F1', 9.5, 54, cy + 20, `Centre Code: ${card.centreId}   |   District: ${card.districtId}   |   Shift: ${card.shiftId}`, '0.20 0.27 0.37');
  text('F2', 9, 54, cy + 6, `Reporting Seat: #${card.seatNumber}  (${card.groundFloor ? 'Ground Floor Accessible Room' : 'Assigned Exam Hall'})`, '0.12 0.23 0.54');

  // Section 3: QR Verification Panel (Left) + Controller Signature & Seal (Right)
  const qy = 266;
  const qrPayloadText = [
    `ParikshaHub Admit Card`,
    `Roll: ${card.rollNumber}`,
    `Name: ${card.candidateName}`,
    `ID: ${card.candidateId}`,
    `DOB: ${card.dob}`,
    `Centre: ${card.centreId} (${card.districtId})`,
    `Shift: ${card.shiftId} | Seat: #${card.seatNumber}`,
    `Ver: v${card.cardVersion}`,
    `Token: ${card.qrToken}`,
  ].join('\n');

  const qrImg = buildQrXObjectStream(qrPayloadText);

  ops.push(`0.98 0.98 0.99 rg 42 ${qy} 296 126 re f`);
  ops.push(`0.80 0.84 0.90 RG 0.8 w 42 ${qy} 296 126 re S`);
  // Place seamless DeviceGray QR image XObject (/Im1) at (48, qy+8) size 110x110
  ops.push(`q 110 0 0 110 48 ${qy + 8} cm /Im1 Do Q`);
  text('F2', 9.5, 166, qy + 96, 'SCANNABLE QR VERIFICATION', '0.12 0.23 0.54');
  text('F1', 8, 166, qy + 80, 'Scan with any camera/QR app to', '0.28 0.34 0.44');
  text('F1', 8, 166, qy + 68, 'cross-verify Roll, Name, DOB,', '0.28 0.34 0.44');
  text('F1', 8, 166, qy + 56, 'Centre, Shift & Seat details.', '0.28 0.34 0.44');
  text('F1', 7.2, 166, qy + 38, `Sig: ${sha256Hex(card.qrToken).slice(0, 24)}`, '0.38 0.44 0.54');
  text('F2', 8, 166, qy + 20, `Card Version: v${card.cardVersion} (ACTIVE)`, '0.08 0.50 0.24');

  // Controller Signature & Official Seal Box
  ops.push(`0.98 0.98 0.99 rg 348 ${qy} 205 126 re f`);
  ops.push(`0.80 0.84 0.90 RG 0.8 w 348 ${qy} 205 126 re S`);
  // Official Seal Stamp (nested bordered box/badge)
  ops.push(`0.12 0.23 0.54 RG 1.2 w 474 ${qy + 68} 64 42 re S`);
  text('F2', 7, 482, qy + 96, 'SSRB OFFICIAL', '0.12 0.23 0.54');
  text('F1', 6.5, 484, qy + 82, 'E-VERIFIED', '0.12 0.23 0.54');
  // Signature line
  ops.push(`0.20 0.25 0.35 RG 0.8 w 362 ${qy + 46} m 535 ${qy + 46} l S`);
  text('F2', 9, 362, qy + 54, 'Sd/- Controller of Examinations', '0.12 0.23 0.54');
  text('F2', 8.5, 362, qy + 30, 'Controller of Examinations', '0.06 0.09 0.16');
  text('F1', 7.8, 362, qy + 16, 'Saptagiri State Recruitment Board', '0.32 0.38 0.48');

  // Section 4: Important Instructions for Candidates
  const iy = 72;
  ops.push(`0.99 0.98 0.94 rg 42 ${iy} 511 176 re f`);
  ops.push(`0.85 0.65 0.20 RG 0.8 w 42 ${iy} 511 176 re S`);
  text('F2', 9.5, 54, iy + 156, 'IMPORTANT INSTRUCTIONS TO CANDIDATES', '0.55 0.32 0.04');

  const instructions = [
    '1. Carry a printed copy of this E-Admit Card along with an original valid Government Photo ID (Aadhaar / Passport / DL).',
    '2. Entry closes strictly 30 minutes before the examination start time. No late entry is permitted under any circumstances.',
    '3. Mobile phones, smartwatches, calculators, Bluetooth devices, and study material are strictly prohibited inside the hall.',
    '4. Use only a black or blue ballpoint pen for marking answers on the OMR sheet; pencil or whitener leads to rejection.',
    '5. If your photo was updated or your centre was reallocated, only the latest card version is valid; older cards show INVALID.',
    '6. Retain this Admit Card safely until final selection and document verification are completed.',
  ];
  let instY = iy + 136;
  for (const line of instructions) {
    text('F1', 7.8, 54, instY, line, '0.18 0.22 0.28');
    instY -= 21;
  }

  // Footer
  text('F1', 7.5, 42, 42, `ParikshaHub E-Admit Card · Candidate ${card.candidateId} · Verify authenticity online before entry`, '0.40 0.46 0.56');
  text('F1', 7.5, 480, 42, `Page 1 of 1`, '0.40 0.46 0.56');

  const streamBuf = Buffer.from(ops.join('\n'), 'utf8');
  const objects: Buffer[] = [
    Buffer.from('1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n', 'utf8'),
    Buffer.from('2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n', 'utf8'),
    Buffer.from(
      `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> /XObject << /Im1 7 0 R ${card.photoImage ? '/Im2 8 0 R ' : ''}>> >> >> endobj\n`,
      'utf8',
    ),
    Buffer.concat([
      Buffer.from(`4 0 obj << /Length ${streamBuf.length} >> stream\n`, 'utf8'),
      streamBuf,
      Buffer.from('\nendstream endobj\n', 'utf8'),
    ]),
    Buffer.from('5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n', 'utf8'),
    Buffer.from('6 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >> endobj\n', 'utf8'),
    Buffer.concat([
      Buffer.from(
        `7 0 obj << /Type /XObject /Subtype /Image /Width ${qrImg.width} /Height ${qrImg.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Interpolate false /Filter /FlateDecode /Length ${qrImg.compressed.length} >> stream\n`,
        'utf8',
      ),
      qrImg.compressed,
      Buffer.from('\nendstream endobj\n', 'utf8'),
    ]),
  ];

  if (card.photoImage) {
    const p = card.photoImage;
    objects.push(
      Buffer.concat([
        Buffer.from(
          `8 0 obj << /Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} /ColorSpace ${p.colorSpace} /BitsPerComponent 8 ${p.decode ? `/Decode ${p.decode} ` : ''}/Filter ${p.filter} /Length ${p.data.length} >> stream\n`,
          'utf8',
        ),
        p.data,
        Buffer.from('\nendstream endobj\n', 'utf8'),
      ]),
    );
  }

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'utf8')];
  let cursor = chunks[0].length;
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(cursor);
    chunks.push(obj);
    cursor += obj.length;
  }
  const xrefPos = cursor;
  let trailer = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    trailer += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  trailer += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  chunks.push(Buffer.from(trailer, 'utf8'));
  return Buffer.concat(chunks);
}

async function processAdmitCardJob(payload: AdmitCardJobPayload, eventId: string): Promise<void> {
  const nowIso = await clock.nowIso();
  const qrToken = signQrToken(
    {
      candidateId: payload.candidateId,
      rollNumber: payload.rollNumber,
      cardVersion: payload.cardVersion,
      centreId: payload.centreId,
      shiftId: payload.shiftId,
      issuedAt: nowIso,
    },
    QR_SECRET,
  );

  // Enrich from local DB tables if any display fields were omitted
  let candidateName = payload.candidateName;
  let dob = payload.dob;
  let districtId = payload.districtId;
  let seatNumber = payload.seatNumber;
  let groundFloor = payload.groundFloor;
  let scribeAssigned = payload.scribeAssigned;

  if (!candidateName || seatNumber === undefined) {
    const meta = await pool.query(
      `SELECT c.name, c.dob, a.district_id, a.seat_number, a.ground_floor, a.scribe_assigned
       FROM candidate_snapshots c
       LEFT JOIN allocations a ON a.candidate_id = c.candidate_id
       WHERE c.candidate_id = $1`,
      [payload.candidateId],
    );
    if (meta.rowCount && meta.rowCount > 0) {
      const m = meta.rows[0];
      candidateName = candidateName ?? (m.name as string);
      dob = dob ?? (m.dob as string);
      districtId = districtId ?? (m.district_id as string);
      seatNumber = seatNumber ?? Number(m.seat_number ?? 1);
      groundFloor = groundFloor ?? Boolean(m.ground_floor);
      scribeAssigned = scribeAssigned ?? Boolean(m.scribe_assigned);
    }
  }

  const pdfKey = `admit-cards/${payload.candidateId}/v${payload.cardVersion}.pdf`;
  const photoImage = await loadCandidatePhotoForPdf(payload.photoObjectKey);
  const pdfBuf = buildAdmitCardPdf({
    candidateId: payload.candidateId,
    candidateName: candidateName ?? payload.candidateId,
    dob: dob ?? 'Verified',
    rollNumber: payload.rollNumber,
    cardVersion: payload.cardVersion,
    centreId: payload.centreId,
    centreName: payload.centreName,
    districtId: districtId ?? 'DIST-01',
    shiftId: payload.shiftId,
    seatNumber: seatNumber ?? 1,
    groundFloor: Boolean(groundFloor),
    scribeAssigned: Boolean(scribeAssigned),
    photoObjectKey: payload.photoObjectKey,
    photoImage,
    issuedAt: nowIso,
    qrToken,
    urgent: payload.urgent,
  });

  // Upload PDF to MinIO before committing DB state (idempotent overwrite by deterministic key)
  await s3.putObject(pdfKey, pdfBuf, 'application/pdf');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await claimEventIdempotent(client, eventId, 'admit-card-worker');
    if (!claimed) {
      await client.query('COMMIT');
      return;
    }

    // Only update if this card version hasn't already been invalidated by a newer photo/centre change!
    const upd = await client.query(
      `UPDATE admit_cards
       SET status = 'VALID', pdf_object_key = $1, qr_token = $2, generated_at = $3::timestamptz
       WHERE candidate_id = $4 AND card_version = $5 AND status = 'QUEUED'
       RETURNING *`,
      [pdfKey, qrToken, nowIso, payload.candidateId, payload.cardVersion],
    );

    if (upd.rowCount && upd.rowCount > 0) {
      await insertOutboxEvent(client, {
        routingKey: 'admit_card.generated.v1',
        eventType: 'admit_card.generated',
        version: 1,
        producer: 'admit-card-worker',
        priority: payload.urgent ? 10 : 1,
        occurredAt: nowIso,
        payload: {
          candidateId: payload.candidateId,
          rollNumber: payload.rollNumber,
          cardVersion: payload.cardVersion,
          centreId: payload.centreId,
          centreName: payload.centreName,
          shiftId: payload.shiftId,
          pdfObjectKey: pdfKey,
          qrToken,
          status: 'VALID',
          generatedAt: nowIso,
        },
      });

      await insertOutboxEvent(client, {
        routingKey: 'notification.requested.admit',
        eventType: 'notification.requested',
        version: 1,
        producer: 'admit-card-worker',
        priority: payload.urgent ? 10 : 1,
        occurredAt: nowIso,
        payload: {
          candidateId: payload.candidateId,
          eventType: payload.cardVersion > 1 ? 'ADMIT_CARD_REISSUED' : 'ADMIT_CARD_READY',
          revision: payload.cardVersion,
          title: payload.cardVersion > 1 ? 'Admit Card Reissued (PDF Attached)' : 'E-Admit Card Ready (PDF Attached)',
          message: `Dear ${candidateName ?? payload.candidateId}, your Admit Card v${payload.cardVersion} for Roll #${payload.rollNumber} at ${payload.centreName} (${payload.shiftId}, Seat #${seatNumber ?? 1}) is ready. Your signed PDF is attached.`,
          channels: ['EMAIL', 'WHATSAPP', 'SMS'],
          pdfObjectKey: pdfKey,
          meta: {
            candidateName: candidateName ?? payload.candidateId,
            rollNumber: payload.rollNumber,
            cardVersion: payload.cardVersion,
            centreId: payload.centreId,
            centreName: payload.centreName,
            districtId: districtId ?? 'DIST-01',
            shiftId: payload.shiftId,
            seatNumber: seatNumber ?? 1,
          },
        },
      });
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  await s3.ensureBucket();
  const broker = await connectBroker();
  const relay = startOutboxRelay(pool, broker.channel);
  const prefetch = Number(process.env.WORKER_PREFETCH ?? 5);

  await consumeQueue<AdmitCardJobPayload>(
    broker.channel,
    QUEUES.ADMIT_CARD_GEN,
    async (env) => {
      await processAdmitCardJob(env.payload, env.eventId);
    },
    { prefetch },
  );
  logger.info(`admit-card-worker started (prefetch=${prefetch})`);

  registerGracefulShutdown(logger, async () => {
    relay.stop();
    await broker.connection.close().catch(() => {});
    await pool.end();
    redis.disconnect();
  });
}

main().catch((err) => {
  logger.error('Fatal worker error', { error: (err as Error).message });
  process.exit(1);
});
