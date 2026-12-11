from collections import OrderedDict

import numpy as np

from .inference_runtime import PROVIDERS

from onnxruntime.capi import onnxruntime_pybind11_state as ort_errors
from rapidocr_onnxruntime.cal_rec_boxes import CalRecBoxes
from rapidocr_onnxruntime.ch_ppocr_det import TextDetector as RapidDetector
from rapidocr_onnxruntime.ch_ppocr_rec import TextRecognizer as RapidRecognizer
from rapidocr_onnxruntime.main import DEFAULT_CFG_PATH, RapidOCR
from rapidocr_onnxruntime.utils import LoadImage, read_yaml, update_model_path
from rapidocr_onnxruntime.utils.infer_engine import ONNXRuntimeError

from ._vision_native import ocr_tensor
from .images import pixel_digest


INFERENCE_ERRORS = (ort_errors.Fail, ort_errors.RuntimeException, ort_errors.EPFail, ONNXRuntimeError)


class TextDetector(RapidDetector):
    def __init__(self, config):
        super().__init__(config)
        ramp = np.repeat(np.arange(256, dtype=np.uint8)[:, None], 3, axis=1)
        normalized = super().get_preprocess(256).normalize(ramp)
        self.levels = np.ascontiguousarray(normalized.T, dtype=np.float32)

    def get_preprocess(self, max_wh):
        standard = super().get_preprocess(max_wh)
        levels = self.levels

        def prepare(image):
            if image.dtype != np.uint8:
                return standard(image)
            resized = standard.resize(image)
            return None if resized is None else ocr_tensor(resized, levels)

        return prepare


class TextRecognizer(RapidRecognizer):
    def __init__(self, config):
        super().__init__(config)
        self.recent = OrderedDict()

    def __call__(self, images, return_word_box=False):
        if return_word_box or not isinstance(images, list):
            return super().__call__(images, return_word_box)
        order = np.argsort([image.shape[1] / image.shape[0] for image in images])
        output = [None] * len(images)
        elapsed = 0.0
        for start in range(0, len(images), self.rec_batch_num):
            indices = order[start:start + self.rec_batch_num]
            batch = [images[i] for i in indices]
            key = tuple((crop.shape, crop.dtype, pixel_digest(crop)) for crop in batch)
            rows = self.recent.get(key)
            if rows is None:
                rows, duration = super().__call__(batch)
                elapsed += duration
                self.recent[key] = rows
                if len(self.recent) > 16:
                    self.recent.popitem(last=False)
            else:
                self.recent.move_to_end(key)
            for i, row in zip(indices, rows, strict=True):
                output[i] = row
        return output, elapsed


class LobbyOCR(RapidOCR):
    def __init__(self, threads, provider=PROVIDERS["cpu"]):
        config = update_model_path(read_yaml(DEFAULT_CFG_PATH))
        options = config["Global"]
        self.text_score = options["text_score"]
        self.min_height = options["min_height"]
        self.width_height_ratio = options["width_height_ratio"]
        self.max_side_len = options["max_side_len"]
        self.min_side_len = options["min_side_len"]
        self.use_det = True
        self.use_rec = True
        self.use_cls = False
        self.text_cls = None
        limits = {
            "intra_op_num_threads": threads,
            "inter_op_num_threads": 1,
            "use_cuda": provider == PROVIDERS["cuda"],
            "use_dml": provider == PROVIDERS["dml"],
        }
        self.text_det = TextDetector({**config["Det"], **limits})
        self.text_rec = TextRecognizer({**config["Rec"], **limits})
        self.load_img = LoadImage()
        self.cal_rec_boxes = CalRecBoxes()
