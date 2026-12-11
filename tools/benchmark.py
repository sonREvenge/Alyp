import argparse
import json
import math
import os
import platform
import time
from dataclasses import dataclass, replace
from pathlib import Path

os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import cv2
import numpy as np

from alyp.combat import CombatControls, super_target
from alyp.images import IMAGE_SUFFIXES, read_image
from alyp.replay import SimulatedTouch
from alyp.settings import BRAWL_BALL, GAME_MODES, SHOWDOWN_MODES, TRIO_SHOWDOWN, Settings, parse
from alyp.strategy import Strategy
from alyp.vision import TERRAIN_REUSE, Vision


@dataclass(slots=True)
class Sample:
    frame: np.ndarray
    captured: float | None
    processed: float | None
    settings: Settings
    queue_index: int = 0
    mode: str = "auto"
    showdown_hud: bool = False

    def decide(self, strategy, objects, terrain, now):
        entry = self.settings.queue[self.queue_index]
        frame = self.frame
        return strategy.decide(
            objects, terrain, frame.shape[1] / frame.shape[0], now,
            entry.style, entry.reach, entry.projectile_speed, entry.lob, entry.retreat_range,
            captured_at=self.captured, custom_priorities=self.settings.custom_priorities,
            pyla=self.settings.playstyle_context(entry, frame),
            showdown_frame=frame if self.mode in SHOWDOWN_MODES or (self.mode == "auto" and self.showdown_hud) else None,
            brawl_ball_frame=frame if self.mode == BRAWL_BALL else None,
        )


def images(source):
    extension = source.suffix.lower()
    settings = Settings()
    if extension in IMAGE_SUFFIXES:
        image = read_image(source)
        if image is None:
            raise ValueError("Could not read image")
        image.flags.writeable = False
        while True:
            yield Sample(image, None, None, settings)
    if extension == ".zip":
        from alyp.android import Surface
        from alyp.recording import recorded_frames

        with recorded_frames(source, share_frames=True) as (manifest, frames):
            settings = parse(manifest["settings"])
            mode = settings.game_mode
            for processed_at, frame, event in frames:
                entry = event.get("entry", 1)
                if type(entry) is not int or not 1 <= entry <= len(settings.queue):
                    raise ValueError("Recorded queue entry is missing from the benchmark profile")
                if event.get("game_mode") in GAME_MODES:
                    mode = event["game_mode"]
                elif isinstance(event.get("trio_showdown"), bool):
                    mode = TRIO_SHOWDOWN if event["trio_showdown"] else "auto"
                cropped = Surface(frame.shape, settings.viewport).crop(frame)
                yield Sample(cropped, event.get("captured", processed_at), processed_at, settings, entry - 1, mode,
                             event.get("showdown_hud") is True)
        return
    import av
    from av.video.reformatter import VideoReformatter
    from alyp.android import video_pixels

    with av.open(str(source)) as media:
        reformatter = VideoReformatter()
        for frame in media.decode(video=0):
            yield Sample(video_pixels(frame, reformatter), frame.time, frame.time, settings)


def timeline(source, pan, input_fps):
    for index, sample in enumerate(images(source)):
        if pan:
            yield replace(sample, captured=index / 20, processed=index / 20, frame=np.roll(sample.frame, index % 8, axis=1))
        elif input_fps is not None:
            if sample.captured is not None:
                raise ValueError("--input-fps is only for video without recorded timestamps")
            yield replace(sample, captured=index / input_fps, processed=index / input_fps)
        else:
            yield sample


class SimulatedCombat:
    def __init__(self, points):
        self.strategy = Strategy()
        self.controls = CombatControls(points)
        self.touch = SimulatedTouch()

    def actions(self, sample, objects, mask):
        self.touch.actions.clear()
        now = sample.processed
        decision = sample.decide(self.strategy, objects, mask, now)
        if mask is None:
            if self.controls.direction is not None or self.controls.held_since is not None:
                self.controls.reset(self.touch)
        else:
            entry = sample.settings.queue[sample.queue_index]
            height, width = sample.frame.shape[:2]
            self.controls.apply(
                self.touch, decision, sample.frame, now, entry.abilities,
                super_aim=lambda: super_target(objects, mask, width / height, entry, sample.mode),
                hold_seconds=entry.hold_seconds,
            )
            self.strategy.movement(self.controls.direction, now)
        return self.touch.actions


def verify_terrain(vision, reference, frames, warmup, limit):
    simulations = None
    measured = battle_frames = reused_masks = changed_masks = changed_controls = 0
    largest_pixel_change = 0.0
    previous_mask = None
    for index, sample in enumerate(frames):
        stamp, frame = sample.captured, sample.frame
        if stamp is None:
            raise ValueError("Terrain verification needs capture timestamps or --input-fps")
        objects, mask = vision.analyze(frame, sample.settings.confidence, battle_only=True, captured_at=stamp)
        reference_objects, reference_mask = reference.analyze(frame, sample.settings.confidence, battle_only=True)
        if objects != reference_objects or (mask is None) != (reference_mask is None):
            raise ValueError(f"Detector results changed between passes at frame {index}")
        if simulations is None:
            simulations = SimulatedCombat(sample.settings.controls), SimulatedCombat(sample.settings.controls)
        adaptive = simulations[0].actions(sample, objects, mask)
        full = simulations[1].actions(sample, objects, reference_mask)
        if index >= warmup:
            measured += 1
            changed_controls += adaptive != full
            if mask is not None:
                battle_frames += 1
                reused_masks += mask is previous_mask
                pixel_change = int(np.count_nonzero(mask != reference_mask)) / mask.size
                changed_masks += pixel_change > 0
                largest_pixel_change = max(largest_pixel_change, pixel_change)
        previous_mask = mask
        if measured == limit:
            break
    if not battle_frames:
        raise ValueError("No measured frame contains a detected player")
    return {
        "frames": measured,
        "battle_frames": battle_frames,
        "reused_terrain_frames": reused_masks,
        "frames_with_different_terrain": changed_masks,
        "largest_terrain_pixel_change_percent": round(largest_pixel_change * 100, 4),
        "frames_with_different_controls": changed_controls,
    }


def main():
    parser = argparse.ArgumentParser(description="Measure vision and decision time, excluding decoding.")
    parser.add_argument("source", type=Path, help="Image, video or Alyp diagnostic ZIP")
    parser.add_argument("--provider", default="auto")
    parser.add_argument("--models", type=Path, help="Use the ONNX models and labels in this directory")
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--low-memory-cpu", action="store_true")
    parser.add_argument("--gpu-fp16", action="store_true")
    parser.add_argument("--frames", type=int, default=120)
    parser.add_argument("--input-fps", type=float, help="Simulate a fixed recording rate for video without timestamps")
    parser.add_argument("--warmup", type=int, default=3)
    parser.add_argument("--cached-image", action="store_true", help="Measure reuse of an unchanged image")
    parser.add_argument("--pan", action="store_true", help="Cycle through eight horizontal positions at simulated 20 FPS")
    parser.add_argument("--full-terrain", action="store_true", help="Recompute changed terrain on every frame")
    parser.add_argument("--verify-terrain", action="store_true", help="Compare terrain reuse with full recomputation on the same frames")
    parser.add_argument("--memory", action="store_true", help="Measure process memory, including the lifetime working-set peak on Windows (requires psutil)")
    args = parser.parse_args()
    if args.frames < 1 or args.warmup < 0 or not 1 <= args.threads <= 32:
        parser.error("Invalid frame count or thread budget")
    still = args.source.suffix.lower() in IMAGE_SUFFIXES
    trace = args.source.suffix.lower() == ".zip"
    if args.input_fps is not None and (still or trace or not math.isfinite(args.input_fps) or args.input_fps <= 0):
        parser.error("--input-fps requires a video and a finite positive frame rate")
    if args.cached_image and not still:
        parser.error("--cached-image requires a still image")
    if args.pan and (not still or args.cached_image):
        parser.error("--pan requires an uncached still image")
    if args.full_terrain and still and not args.pan:
        parser.error("--full-terrain requires a video, diagnostic recording or --pan")
    if args.verify_terrain and (
        args.provider not in ("cpu", "dml", "cuda") or args.full_terrain or args.memory or (still and not args.pan)
    ):
        parser.error("--verify-terrain requires an explicit cpu, dml or cuda provider and a video, trace or --pan")
    process = None
    if args.memory:
        try:
            import psutil
        except ImportError:
            parser.error("--memory requires psutil in the benchmark environment")
        process = psutil.Process()
    workload = "image_inference" if still else "video"
    if trace:
        workload = "trace"
    elif args.pan:
        workload = "camera_pan"
    elif args.cached_image:
        workload = "cached_image"
    cv2.setNumThreads(1)
    options = dict(threads=args.threads, low_memory_cpu=args.low_memory_cpu, gpu_fp16=args.gpu_fp16)
    vision = Vision(args.provider, args.models, **options)
    frames = timeline(args.source, args.pan, args.input_fps)
    if args.verify_terrain:
        reference = Vision(args.provider, args.models, **options)
        try:
            comparison = verify_terrain(vision, reference, frames, args.warmup, args.frames)
        except ValueError as error:
            parser.error(str(error))
        print(json.dumps(comparison, indent=2))
        return
    loaded_rss = peak_rss = process.memory_info().rss if process else 0
    strategy = Strategy()
    wall, inference, decisions = [], [], []
    cpu = 0
    timed_frames = terrain_frames = 0
    duplicate = None
    for index, sample in enumerate(frames):
        captured_at, frame = sample.captured, sample.frame
        if args.cached_image and index % 2:
            if duplicate is None:
                duplicate = frame.copy()
                duplicate.flags.writeable = False
            frame = duplicate
        if still and not (args.pan or args.cached_image):
            vision.cache.clear()
        start, cpu_start = time.perf_counter_ns(), time.process_time_ns()
        objects, terrain = vision.analyze(
            frame, sample.settings.confidence, battle_only=True,
            captured_at=None if args.full_terrain else captured_at,
        )
        inferred = time.perf_counter_ns()
        now = sample.processed if sample.processed is not None else start / 1e9
        decision = sample.decide(strategy, objects, terrain, now)
        strategy.movement(decision.direction, now)
        if index >= args.warmup:
            end = time.perf_counter_ns()
            timed_frames += captured_at is not None
            terrain_frames += terrain is not None
            inference.append((inferred - start) / 1e6)
            decisions.append((end - inferred) / 1e6)
            wall.append((time.perf_counter_ns() - start) / 1e6)
            cpu += time.process_time_ns() - cpu_start
        if process:
            peak_rss = max(peak_rss, process.memory_info().rss)
        if len(wall) == args.frames:
            break
    if not wall:
        parser.error("Video is too short for the requested warmup")
    result = {
        "os": platform.system(),
        "provider": vision.provider,
        "pose_models": dict(vision.pose_files),
        "terrain_model": vision.terrain_model,
        "requested_cpu_threads": args.threads,
        "cpu_thread_budget": vision.threads,
        "low_memory_cpu": args.low_memory_cpu and vision.provider == "CPUExecutionProvider",
        "workload": workload,
        "timestamped_frames": timed_frames if not still and args.input_fps is None else 0,
        "simulated_fps": 20 if args.pan else args.input_fps,
        "frames_with_terrain": terrain_frames,
        "full_terrain": args.full_terrain or timed_frames == 0 or vision.provider not in TERRAIN_REUSE,
        "frames": len(wall),
        "mean_ms": round(float(np.mean(wall)), 2),
        "median_ms": round(float(np.median(wall)), 2),
        "vision_p95_ms": round(float(np.percentile(inference, 95)), 2),
        "decision_p95_ms": round(float(np.percentile(decisions, 95)), 2),
        "p95_ms": round(float(np.percentile(wall, 95)), 2),
        "process_cpu_ms_per_frame": round(cpu / 1e6 / len(wall), 2),
    }
    if process:
        result["rss_after_model_load_mib"] = round(loaded_rss / 2**20, 2)
        result["highest_sampled_rss_mib"] = round(peak_rss / 2**20, 2)
        memory = process.memory_info()
        result["process_threads"] = process.num_threads()
        if hasattr(memory, "peak_wset"):
            result["process_peak_working_set_mib"] = round(memory.peak_wset / 2**20, 2)
            result["process_private_bytes_mib"] = round(memory.private / 2**20, 2)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
