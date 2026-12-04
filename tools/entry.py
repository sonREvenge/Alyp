import sys

if sys.argv[1:2] == ["_probe-cuda"]:
    from alyp.inference_runtime import probe_cuda

    raise SystemExit(probe_cuda(cpu=sys.argv[2:] == ["--cpu"]))

from alyp.cli import main

raise SystemExit(main())
