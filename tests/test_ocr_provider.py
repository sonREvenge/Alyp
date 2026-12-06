import unittest
from unittest.mock import Mock, call, patch

import numpy as np

from alyp.lobby import Reader
from alyp.ocr import INFERENCE_ERRORS, LobbyOCR
from alyp.inference_runtime import PROVIDERS


class OCRProviderTests(unittest.TestCase):
    def test_detector_and_recognizer_use_the_selected_device(self):
        for device in ("cpu", "dml", "cuda", "coreml"):
            with self.subTest(device=device), patch("alyp.ocr.TextDetector") as detect, patch("alyp.ocr.TextRecognizer") as recognize:
                LobbyOCR(2, PROVIDERS[device])
                for stage in (detect, recognize):
                    options = stage.call_args.args[0]
                    self.assertEqual(options["use_cuda"], device == "cuda")
                    self.assertEqual(options["use_dml"], device == "dml")

    def test_vision_switching_to_cpu_releases_the_gpu_reader(self):
        reader = Reader(1)
        frame = np.zeros((32, 32, 3), np.uint8)
        with patch("alyp.ocr.LobbyOCR") as create:
            create.return_value.return_value = ([], None)
            reader.use_provider(PROVIDERS["cuda"])
            reader.read(frame)
            reader.use_provider(PROVIDERS["cpu"])
            self.assertIsNone(reader.engine)
            reader.read(frame + 1)
            self.assertEqual(create.call_args_list, [call(1, PROVIDERS["cuda"]), call(1)])

    def test_gpu_failure_retries_the_frame_on_cpu_and_keeps_that_choice(self):
        for fails_on_load in (True, False):
            with self.subTest(fails_on_load=fails_on_load), patch("alyp.ocr.LobbyOCR") as create:
                failure = INFERENCE_ERRORS[0]("GPU unavailable")
                gpu = failure if fails_on_load else Mock(side_effect=failure)
                cpu = Mock(return_value=([], None))
                create.side_effect = [gpu, cpu]
                frame = np.zeros((32, 32, 3), np.uint8)
                reader = Reader(1)
                reader.use_provider(PROVIDERS["dml"])
                reader.read(frame)
                self.assertIs(cpu.call_args.args[0], frame)
                reader.use_provider(PROVIDERS["dml"])
                reader.read(frame + 1)
                self.assertEqual(create.call_args_list, [call(1, PROVIDERS["dml"]), call(1)])
                cpu.side_effect = failure
                with self.assertRaises(type(failure)):
                    reader.read(frame + 2)
