const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const STRIP_PNG_CHUNKS = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);
const STRIP_WEBP_CHUNKS = new Set(['EXIF', 'XMP ']);

function stripJpegMetadata(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return buffer;
  }

  const chunks = [buffer.subarray(0, 2)];
  let offset = 2;
  let strippedAny = false;

  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) {
      return buffer;
    }

    while (offset < buffer.length && buffer[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buffer.length) {
      break;
    }

    const marker = buffer[offset];
    offset += 1;

    if (marker === 0xd9) {
      chunks.push(Buffer.from([0xff, 0xd9]));
      break;
    }

    if (marker === 0xda) {
      chunks.push(Buffer.from([0xff, 0xda]), buffer.subarray(offset));
      break;
    }

    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      chunks.push(Buffer.from([0xff, marker]));
      continue;
    }

    if (offset + 2 > buffer.length) {
      return buffer;
    }

    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) {
      return buffer;
    }

    // Hapus APP1..APP15 (EXIF/XMP/IPTC/ICC/metadata aplikasi) dan COM (komentar)
    const shouldStrip = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    if (shouldStrip) {
      strippedAny = true;
    } else {
      chunks.push(Buffer.from([0xff, marker]), buffer.subarray(offset, offset + segmentLength));
    }

    offset += segmentLength;
  }

  return strippedAny ? Buffer.concat(chunks) : buffer;
}

function stripPngMetadata(buffer) {
  if (buffer.length < 8 || !PNG_SIGNATURE.equals(buffer.subarray(0, 8))) {
    return buffer;
  }

  const chunks = [buffer.subarray(0, 8)];
  let offset = 8;
  let strippedAny = false;

  while (offset + 12 <= buffer.length) {
    const dataLength = buffer.readUInt32BE(offset);
    const totalLength = 12 + dataLength;
    if (offset + totalLength > buffer.length) {
      return buffer;
    }

    const chunkType = buffer.toString('ascii', offset + 4, offset + 8);
    if (STRIP_PNG_CHUNKS.has(chunkType)) {
      strippedAny = true;
    } else {
      chunks.push(buffer.subarray(offset, offset + totalLength));
    }

    offset += totalLength;
    if (chunkType === 'IEND') {
      break;
    }
  }

  return strippedAny ? Buffer.concat(chunks) : buffer;
}

function stripWebpMetadata(buffer) {
  if (
    buffer.length < 12 ||
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    return buffer;
  }

  const chunks = [];
  let offset = 12;
  let strippedAny = false;

  while (offset + 8 <= buffer.length) {
    const fourCC = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const paddedSize = chunkSize + (chunkSize % 2);
    if (offset + 8 + chunkSize > buffer.length) {
      return buffer;
    }

    const endOffset = Math.min(offset + 8 + paddedSize, buffer.length);
    if (STRIP_WEBP_CHUNKS.has(fourCC)) {
      strippedAny = true;
    } else {
      let chunkBuf = Buffer.from(buffer.subarray(offset, endOffset));
      if (chunkBuf.length % 2 === 1) {
        chunkBuf = Buffer.concat([chunkBuf, Buffer.from([0x00])]);
      }
      if (fourCC === 'VP8X' && chunkBuf.length >= 9) {
        // Kosongkan bit flag EXIF (0x08) & XMP (0x04) pada header VP8X
        chunkBuf[8] &= ~0x0c;
      }
      chunks.push(chunkBuf);
    }

    offset = endOffset;
  }

  if (!strippedAny) {
    return buffer;
  }

  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + body.length, 4);
  header.write('WEBP', 8, 'ascii');
  return Buffer.concat([header, body]);
}

function stripImageMetadata(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return buffer;
  }

  if (mimeType === 'image/jpeg') {
    return stripJpegMetadata(buffer);
  }
  if (mimeType === 'image/png') {
    return stripPngMetadata(buffer);
  }
  if (mimeType === 'image/webp') {
    return stripWebpMetadata(buffer);
  }

  return buffer;
}

module.exports = {
  stripImageMetadata,
  stripJpegMetadata,
  stripPngMetadata,
  stripWebpMetadata,
};
