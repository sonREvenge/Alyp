import hashlib
from pathlib import Path
from tempfile import NamedTemporaryFile

import onnx
from onnx import TensorProto, external_data_helper, helper


def cpu_graph(graph):
    logits = graph.node[-4].input[0]
    del graph.node[-4:]
    graph.node.extend([
        helper.make_node("ReduceMax", [logits], ["maximum"], axes=[1], keepdims=1),
        helper.make_node("Sub", [logits, "maximum"], ["shifted"]),
        helper.make_node("Exp", ["shifted"], ["exponentials"]),
        helper.make_node("ReduceSum", ["exponentials", "class_axis"], ["denominator"], keepdims=0),
        helper.make_node("Reciprocal", ["denominator"], ["confidence"]),
        helper.make_node("ArgMax", [logits], ["winner"], axis=1, keepdims=0),
        helper.make_node("Cast", ["winner"], ["class_ids"], to=TensorProto.UINT8),
    ])
    graph.initializer.append(helper.make_tensor("class_axis", TensorProto.INT64, [1], [1]))


def directml_graph(graph):
    shape = [dimension.dim_value for dimension in graph.output[0].type.tensor_type.shape.dim]
    graph.node.extend([
        helper.make_node("GreaterOrEqual", ["confidence", "threshold"], ["confident"]),
        helper.make_node("Where", ["confident", "class_ids", "unknown"], ["mask"]),
    ])
    graph.initializer.extend([
        helper.make_tensor("threshold", TensorProto.FLOAT, [], [0.55]),
        helper.make_tensor("unknown", TensorProto.UINT8, [], [255]),
    ])
    del graph.output[:]
    graph.output.append(helper.make_tensor_value_info("mask", TensorProto.UINT8, shape))


def packed_input(graph):
    original = graph.input[0]
    name = original.name
    _, _, height, width = [axis.dim_value for axis in original.type.tensor_type.shape.dim]
    original.CopyFrom(helper.make_tensor_value_info("bgr_pixels", TensorProto.UINT8, [1, height, width, 3]))
    graph.initializer.extend([
        helper.make_tensor("rgb_order", TensorProto.INT64, [3], [2, 1, 0]),
        helper.make_tensor("pixel_scale", TensorProto.FLOAT, [], [1 / 255]),
    ])
    for index, node in enumerate([
        helper.make_node("Transpose", ["bgr_pixels"], ["bgr_planes"], perm=[0, 3, 1, 2]),
        helper.make_node("Gather", ["bgr_planes", "rgb_order"], ["rgb_bytes"], axis=1),
        helper.make_node("Cast", ["rgb_bytes"], ["rgb_float"], to=TensorProto.FLOAT),
        helper.make_node("Mul", ["rgb_float", "pixel_scale"], [name]),
    ]):
        graph.node.insert(index, node)


def save_variant(target, source_name, source, *transforms):
    model = onnx.load_model_from_string(source)
    for tensor in model.graph.initializer:
        data = tensor.raw_data
        if len(data) < 1024:
            continue
        offset = source.index(data)
        external_data_helper.set_external_data(tensor, source_name, offset, len(data))
        tensor.ClearField("raw_data")
    for transform in transforms:
        transform(model.graph)
    if packed_input in transforms:
        model.metadata_props.add(key="alyp.source_sha256", value=hashlib.sha256(source).hexdigest())
    with NamedTemporaryFile(dir=target.parent, suffix=".onnx", delete=False) as stream:
        temporary = Path(stream.name)
    try:
        temporary.write_bytes(model.SerializeToString())
        onnx.checker.check_model(str(temporary))
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    folder = Path(__file__).resolve().parents[1] / "assets" / "models"
    for name, digest in {
        "entities": "10932b7d25a54754f376435cea08ce047271a940a6860afd607a072833e73829",
        "objectives": "d527c6ffe751f1d709df1b0afa74155519c1aa0612abf4926fe400327b76ce47",
        "terrain": "4029b34318b056e577848683f546cddf5b7ab73c3f4a025caa56c722ca837f8a",
    }.items():
        filename = f"{name}.onnx"
        source = (folder / filename).read_bytes()
        if hashlib.sha256(source).hexdigest() != digest:
            raise ValueError(f"Unexpected {name} model revision")
        if name == "terrain":
            save_variant(folder / "terrain_cpu.onnx", filename, source, cpu_graph)
            save_variant(folder / "terrain_dml.onnx", filename, source, directml_graph)
            save_variant(folder / "terrain_bgr.onnx", filename, source, directml_graph, packed_input)
        else:
            save_variant(folder / f"{name}_bgr.onnx", filename, source, packed_input)


if __name__ == "__main__":
    main()
