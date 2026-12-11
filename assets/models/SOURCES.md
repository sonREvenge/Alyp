# Models

Original ONNX weights and JSON labels by AngelFireLA. [Model repository at 41910d2](https://github.com/AngelFireLA/BrawlStarsBotMaking/tree/41910d29413bf1e2c47e19235c8be2e5f76cb975/models).

| Local name | Model | ONNX SHA-256 |
| --- | --- | --- |
| entities | PylaEntityDetectorV3 | 10932b7d25a54754f376435cea08ce047271a940a6860afd607a072833e73829 |
| terrain | PylaWallDetectorV4 | 4029b34318b056e577848683f546cddf5b7ab73c3f4a025caa56c722ca837f8a |
| objectives | PylaGamemodeElementsDetectorV1 | d527c6ffe751f1d709df1b0afa74155519c1aa0612abf4926fe400327b76ce47 |

Reference implementation by [PylaAI](https://github.com/PylaAI/PylaAI/tree/9b13d0f21de06637baffdff9a5a67b8b0d26a9c2).

The optimized graphs read weights from the original ONNX files in this folder. On CPU, C++ converts the 60 × 104 terrain logits straight to a byte mask. A cell with the same confident winner at all four corners keeps that winner under bilinear interpolation because its log probability is concave.

On Windows, DirectML accepts BGR pixels through the `*_bgr.onnx` graphs. To reduce temporary GPU memory, it upsamples the terrain in three bands. Each pair shares one row of logits. At 8× scale, trimming four pixels on each side of the join preserves the original interpolation. CUDA uses `terrain_dml.onnx`. Both paths return one mask byte per pixel.

The optional FP16 pose models have FP32 outputs. DirectML can load the same weights with packed BGR inputs. CUDA takes FP32 tensors. The terrain and menu OCR models keep their original precision. Run `python tools/prepare_terrain.py` with ONNX and ONNX Runtime installed to regenerate the graphs.

The CPU regression test uses the training-area screenshot from the [BrawlStarsBotMaking tutorial](https://github.com/AngelFireLA/BrawlStarsBotMaking/blob/41910d29413bf1e2c47e19235c8be2e5f76cb975/README.md). [Original image reference](https://github.com/user-attachments/assets/bd5ce983-a56f-4e36-8e7f-391bff936685). The fixture is kept under `desktop/tests/fixtures/training-controls.png` and is not included in the portable app.
