import unittest
from unittest.mock import Mock, call, patch

import numpy as np

from alyp.lobby import Reader
from alyp.ocr import INFERENCE_ERRORS, LobbyOCR, RapidDetector, RapidRecognizer, TextDetector, TextRecognizer
from alyp.inference_runtime import PROVIDERS


class OCRProviderTests(unittest.TestCase):
    def test_native_input_matches_rapidocr_with_every_intensity_and_distinct_channels(self):
        image = np.arange(64 * 128 * 3, dtype=np.uint8).reshape(64, 128, 3)
        config = dict(limit_type="min", limit_side_len=64, mean=[0.485, 0.456, 0.406], std=[0.229, 0.224, 0.225])
        with patch("rapidocr_onnxruntime.ch_ppocr_det.text_detect.OrtInferSession"):
            detector = TextDetector(config)
        reference = RapidDetector.get_preprocess(detector, 128)
        prepare = detector.get_preprocess(128)
        for frame in (image, image[::-1, 3:97], image[::2, ::2], image.astype(np.float32)):
            actual = prepare(frame)
            np.testing.assert_array_equal(actual, reference(frame))
            if frame.dtype == np.uint8:
                self.assertTrue(actual.flags.c_contiguous)

    def test_ocr_reuses_exact_batches_in_image_order_and_invalidates_changed_digits(self):
        def read(images, return_word_box=False):
            return [(str(image[0, 0, 0]), 1.0) for image in images], 0.1

        with patch.object(RapidRecognizer, "__init__", return_value=None):
            recognizer = TextRecognizer({})
        recognizer.rec_batch_num = 2
        images = [np.full((12, width, 3), i, np.uint8) for i, width in enumerate((48, 12, 36, 24, 60))]
        expected, _ = read(images)
        with patch.object(RapidRecognizer, "__call__", side_effect=read) as run:
            self.assertEqual(recognizer(images)[0], expected)
            self.assertEqual(run.call_count, 3)
            self.assertEqual(recognizer([a.copy() for a in images[::-1]]), (expected[::-1], 0.0))
            images[1][0, 0, 0] = 9
            self.assertEqual(recognizer(images), read(images))
            self.assertEqual(run.call_count, 4)
            recognizer(images, return_word_box=True)
            self.assertEqual(run.call_count, 5)
            for value in range(25):
                images[0][0, 0, 1] = value
                recognizer(images)
            self.assertLessEqual(len(recognizer.recent), 16)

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
        with patch("alyp.ocr.LobbyOCR") as create, patch("onnxruntime.get_available_providers", return_value=[PROVIDERS["cuda"]]):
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
