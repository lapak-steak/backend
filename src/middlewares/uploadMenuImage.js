const crypto = require('node:crypto');
const multer = require('multer');
const { ClientError, InvariantError } = require('../exceptions');
const {
  ALLOWED_IMAGE_MIMES,
  detectImageMimeFromMagicBytes,
} = require('./uploadReceipt');
const { stripImageMetadata } = require('../utils/stripImageMetadata');

const MAX_MENU_IMAGE_SIZE_BYTES = 512 * 1024; // 512 KB

const uploadSingleMenuImage = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_MENU_IMAGE_SIZE_BYTES,
    files: 1,
  },
  fileFilter(_req, file, cb) {
    const claimedMime = String(file.mimetype || '').toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(ALLOWED_IMAGE_MIMES, claimedMime)) {
      return cb(
        new InvariantError(
          'Hanya foto menu berformat JPG, PNG, atau WebP yang didukung',
          { code: 'UNSUPPORTED_MEDIA_TYPE' },
        ),
      );
    }
    return cb(null, true);
  },
}).single('menu_image');

function uploadMenuImageMiddleware(req, res, next) {
  uploadSingleMenuImage(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return next(
            new ClientError('Ukuran foto menu melebihi batas maksimal 512 KB', {
              statusCode: 413,
              code: 'PAYLOAD_TOO_LARGE',
            }),
          );
        }
        return next(
          new InvariantError(
            'Unggahan berkas tidak valid; kirim tepat 1 foto pada field menu_image',
            { code: 'VALIDATION_ERROR' },
          ),
        );
      }
      return next(err);
    }

    if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
      return next(
        new InvariantError('Foto menu wajib diunggah pada field menu_image', {
          code: 'VALIDATION_ERROR',
          errors: [{ field: 'menu_image', message: 'Foto menu wajib diunggah' }],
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
    const imageHash = crypto.createHash('sha256').update(sanitizedBuffer).digest('hex');
    const objectPath = `${crypto.randomUUID()}.${ext}`;

    req.menuImageUpload = {
      buffer: sanitizedBuffer,
      mimeType: detectedMime,
      sizeBytes: sanitizedBuffer.length,
      imageHash,
      objectPath,
    };

    return next();
  });
}

module.exports = {
  MAX_MENU_IMAGE_SIZE_BYTES,
  uploadMenuImageMiddleware,
};
