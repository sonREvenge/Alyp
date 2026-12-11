import sys
from multiprocessing import freeze_support


def launch():
    freeze_support()
    if sys.argv[1:2] == ["_probe-cuda"]:
        from alyp.inference_runtime import probe_cuda

        return probe_cuda(cpu=sys.argv[2:] == ["--cpu"])

    from alyp.cli import main

    return main()


if __name__ == "__main__":
    raise SystemExit(launch())
