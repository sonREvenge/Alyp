from hashlib import sha256

import cv2
import numpy as np


IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}


def stable_pixels(image):
    while isinstance(image, np.ndarray):
        if image.flags.writeable:
            return False
        image = image.base
    return not isinstance(image, (bytearray, memoryview)) or memoryview(image).readonly


def pixel_digest(image):
    if image.flags.c_contiguous:
        return sha256(image).digest()
    digest = sha256()
    for row in image:
        digest.update(row if row.flags.c_contiguous else row.tobytes())
    return digest.digest()


def read_image(path, mode=cv2.IMREAD_COLOR):
    try:
        encoded = np.fromfile(path, dtype=np.uint8)
    except OSError:
        return None
    return cv2.imdecode(encoded, mode) if encoded.size else None
