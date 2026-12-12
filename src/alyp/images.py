from hashlib import sha256

import cv2
import numpy as np


IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
DIGEST_BLOCK_BYTES = 256 * 1024


def stable_pixels(image):
    while isinstance(image, np.ndarray):
        if image.flags.writeable:
            return False
        image = image.base
    return not isinstance(image, (bytearray, memoryview)) or memoryview(image).readonly


def pixel_digest(image):
    if image.flags.c_contiguous:
        return sha256(image).digest()
    if image.nbytes <= DIGEST_BLOCK_BYTES:
        return sha256(np.ascontiguousarray(image)).digest()
    rows = max(1, DIGEST_BLOCK_BYTES // image[0].nbytes)
    digest = sha256()
    for start in range(0, len(image), rows):
        digest.update(np.ascontiguousarray(image[start:start + rows]))
    return digest.digest()


def read_image(path, mode=cv2.IMREAD_COLOR):
    try:
        encoded = np.fromfile(path, dtype=np.uint8)
    except OSError:
        return None
    return cv2.imdecode(encoded, mode) if encoded.size else None
