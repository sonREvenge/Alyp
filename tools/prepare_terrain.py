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


def save_variant(target, source, configure):
    model = onnx.load_model_from_string(source)
    for tensor in model.graph.initializer:
        data = tensor.raw_data
        if len(data) < 1024:
            continue
        offset = source.index(data)
        external_data_helper.set_external_data(tensor, "terrain.onnx", offset, len(data))
        tensor.ClearField("raw_data")
    configure(model.graph)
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
    source = (folder / "terrain.onnx").read_bytes()
    if hashlib.sha256(source).hexdigest() != "4029b34318b056e577848683f546cddf5b7ab73c3f4a025caa56c722ca837f8a":
        raise ValueError("Unexpected terrain model revision")
    save_variant(folder / "terrain_cpu.onnx", source, cpu_graph)
    save_variant(folder / "terrain_dml.onnx", source, directml_graph)


if __name__ == "__main__":
    main()
