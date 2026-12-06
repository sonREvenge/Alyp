from .inference_runtime import PROVIDERS

from onnxruntime.capi import onnxruntime_pybind11_state as ort_errors
from rapidocr_onnxruntime.cal_rec_boxes import CalRecBoxes
from rapidocr_onnxruntime.ch_ppocr_det import TextDetector
from rapidocr_onnxruntime.ch_ppocr_rec import TextRecognizer
from rapidocr_onnxruntime.main import DEFAULT_CFG_PATH, RapidOCR
from rapidocr_onnxruntime.utils import LoadImage, read_yaml, update_model_path
from rapidocr_onnxruntime.utils.infer_engine import ONNXRuntimeError


INFERENCE_ERRORS = (ort_errors.Fail, ort_errors.RuntimeException, ort_errors.EPFail, ONNXRuntimeError)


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
