const crypto = require('node:crypto');
const multer = require('multer');
const { ClientError, InvariantError } = require('../exceptions');
const { stripImageMetadata } = require('../utils/stripImageMetadata');

const MAX_RECEIPT_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

const ALLOWED_IMAGE_MIMES = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
});

function detectImageMimeFromMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }

  return null;
}

const uploadSingleReceipt = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_RECEIPT_SIZE_BYTES,
    files: 1,
  },
  fileFilter(_req, file, cb) {
    const claimedMime = String(file.mimetype || '').toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(ALLOWED_IMAGE_MIMES, claimedMime)) {
      return cb(
        new InvariantError(
          'Hanya foto struk berformat JPG, PNG, atau WebP yang didukung (PDF tidak didukung)',
          { code: 'UNSUPPORTED_MEDIA_TYPE' },
        ),
      );
    }
    return cb(null, true);
  },
}).single('receipt_image');

function uploadReceiptMiddleware(req, res, next) {
  uploadSingleReceipt(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return next(
            new ClientError('Ukuran foto struk melebihi batas maksimal 5 MB', {
              statusCode: 413,
              code: 'PAYLOAD_TOO_LARGE',
            }),
          );
        }
        return next(
          new InvariantError('Unggahan berkas tidak valid; kirim tepat 1 foto pada field receipt_image', {
            code: 'VALIDATION_ERROR',
          }),
        );
      }
      return next(err);
    }

    if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
      return next(
        new InvariantError('Foto struk wajib diunggah pada field receipt_image', {
          code: 'VALIDATION_ERROR',
          errors: [{ field: 'receipt_image', message: 'Foto struk wajib diunggah' }],
        }),
      );
    }

    const detectedMime = detectImageMimeFromMagicBytes(req.file.buffer);
    const claimedMime = String(req.file.mimetype || '').toLowerCase();

    if (!detectedMime || detectedMime !== claimedMime) {
      return next(
        new InvariantError(
          'Isi berkas tidak cocok dengan format foto JPG, PNG, atau WebP yang valid',
          { code: 'UNSUPPORTED_MEDIA_TYPE' },
        ),
      );
    }

    const ext = ALLOWED_IMAGE_MIMES[detectedMime];
    const sanitizedBuffer = stripImageMetadata(req.file.buffer, detectedMime);
    const receiptHash = crypto.createHash('sha256').update(sanitizedBuffer).digest('hex');
    // Foto struk diproses in-memory; penanda non-null memenuhi constraint NOT NULL receipt_uploads.storage_path.
    const storagePath = `memory://ocr/${crypto.randomUUID()}.${ext}`;

    req.receiptUpload = {
      buffer: sanitizedBuffer,
      mimeType: detectedMime,
      sizeBytes: sanitizedBuffer.length,
      receiptHash,
      storagePath,
    };

    return next();
  });
}

module.exports = {
  MAX_RECEIPT_SIZE_BYTES,
  ALLOWED_IMAGE_MIMES,
  detectImageMimeFromMagicBytes,
  uploadReceiptMiddleware,
};
