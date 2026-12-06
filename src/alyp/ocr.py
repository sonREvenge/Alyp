import onnxruntime as ort

from . import inference_runtime
from .inference_runtime import PROVIDERS

from rapidocr_onnxruntime.cal_rec_boxes import CalRecBoxes
from rapidocr_onnxruntime.ch_ppocr_det import TextDetector
from rapidocr_onnxruntime.ch_ppocr_rec import TextRecognizer
from rapidocr_onnxruntime.main import DEFAULT_CFG_PATH, RapidOCR
from rapidocr_onnxruntime.utils import LoadImage, read_yaml, update_model_path


class LobbyOCR(RapidOCR):
    def __init__(self, threads):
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
        available = ort.get_available_providers()
        cuda = PROVIDERS["cuda"] in available
        limits = {
            "intra_op_num_threads": threads,
            "inter_op_num_threads": 1,
            "use_cuda": cuda,
            "use_dml": not cuda and PROVIDERS["dml"] in available,
        }
        self.text_det = TextDetector({**config["Det"], **limits})
        self.text_rec = TextRecognizer({**config["Rec"], **limits})
        self.load_img = LoadImage()
        self.cal_rec_boxes = CalRecBoxes()
