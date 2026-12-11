import json
import sqlite3
import time
from contextlib import ExitStack, closing
from dataclasses import asdict
from fractions import Fraction
from math import isfinite

import cv2

from .android import Surface, video_pixels
from .combat import CombatControls, super_target
from .files import output_file
from .history import Matches, initialize_history
from .images import IMAGE_SUFFIXES, read_image
from .lobby import connection_panel
from .menu_progress import REWARD_HOLD_SECONDS, MenuProgress
from .recording import recorded_frames
from .session import Update, overlay
from .settings import BRAWL_BALL, GAME_MODES, TRIO_SHOWDOWN, load, parse
from .strategy import Strategy
from .vision import open_vision, letterbox


class SimulatedTouch:
    supports_hold = True

    def __init__(self):
        self.actions = []

    def move(self, direction, origin):
        if direction:
            self.actions.append({"move": direction, "origin": origin})

    def tap(self, point, aim=None):
        self.actions.append({"tap": point, "aim": aim})

    def hold(self, point, aim):
        self.actions.append({"hold": point, "aim": aim})

    def release_attack(self):
        self.actions.append({"release_attack": True})

    def open_reward(self, group, point, now):
        if group == "drop":
            self.actions.extend({"tap": point, "seconds": 0.05} for _ in range(8))
            return now + 1.1
        self.actions.append({"hold": point, "seconds": REWARD_HOLD_SECONDS})
        return now + REWARD_HOLD_SECONDS

    def reset(self):
        self.actions.append({"cancel_controls": True})


def video_frames(frames, fps):
    from av.video.reformatter import VideoReformatter

    reformatter = VideoReformatter()
    step = float(1 / fps)
    previous = None
    for frame in frames:
        stamp = frame.time
        if stamp is None or not isfinite(stamp):
            stamp = 0.0 if previous is None else previous + step
        elif previous is not None:
            stamp = max(previous, stamp)
        previous = stamp
        yield stamp, video_pixels(frame, reformatter)


def replay(args):
    from .lobby import Reader

    still = args.source.suffix.lower() in IMAGE_SUFFIXES
    if args.output and args.output.resolve() == args.source.resolve():
        raise ValueError("Choose an output file different from the source")
    count = 0
    image_output = args.output and args.output.suffix.lower() in IMAGE_SUFFIXES
    trace = args.source.suffix.lower() == ".zip"
    if not (still or trace) or (args.output and not image_output):
        import av

    with ExitStack() as files:
        if trace:
            manifest, trace_frames = files.enter_context(recorded_frames(args.source, share_frames=True))
            profile = manifest.get("settings")
            if args.config:
                settings = load(args.config)
                fps = settings.record_fps
                if isinstance(profile, dict) and "record_fps" in profile:
                    fps = parse({"record_fps": profile["record_fps"]}).record_fps
            else:
                if not isinstance(profile, dict):
                    raise ValueError("The recording has no session settings. Supply a profile with --config.")
                settings = parse(profile)
                fps = settings.record_fps
        else:
            settings = load(args.config)
        vision = None
        strategy = Strategy()
        database = files.enter_context(closing(sqlite3.connect(":memory:")))
        initialize_history(database)
        matches = Matches(settings.queue, database)
        reader = Reader(settings.ocr_threads)
        menus = MenuProgress(reader, settings, matches)
        controls = CombatControls(settings.controls)
        touch = SimulatedTouch()
        first_stamp = None
        completed = False
        output = files.enter_context(output_file(args.output)) if args.output else None
        if trace:
            frames = trace_frames
        elif still:
            picture = read_image(args.source)
            if picture is None:
                raise ValueError("Could not read the screenshot")
            frames = ((0.0, picture),)
            fps = 1
        else:
            source = files.enter_context(av.open(str(args.source)))
            if not source.streams.video:
                raise ValueError("No video track")
            stream = source.streams.video[0]
            fps = stream.average_rate or 25
            frames = video_frames(source.decode(stream), fps)
        writer = encoder = None
        previous_pts = -1
        video_time_base = Fraction(1, 1000)
        for item in frames:
            stamp, frame = item[:2]
            recorded = item[2] if trace else None
            if first_stamp is None:
                first_stamp = stamp
            elapsed_time = stamp - first_stamp
            now = stamp if trace else elapsed_time
            if settings.minutes and elapsed_time >= settings.minutes * 60:
                break
            touch.actions.clear()
            if trace:
                entry = recorded.get("entry")
                if type(entry) is not int or not 1 <= entry <= len(settings.queue):
                    raise ValueError("Recorded queue entry is missing from the replay profile")
                if not matches.complete and matches.index != entry - 1:
                    matches.index = entry - 1
                    matches.count = matches.wins = 0
                    matches.start = None
                if not args.config:
                    mode = recorded.get("game_mode")
                    legacy = recorded.get("trio_showdown")
                    if "showdown_hud" in recorded:
                        menus.showdown_hud = recorded["showdown_hud"] is True
                    if mode in GAME_MODES:
                        menus.game_mode = mode
                    elif isinstance(legacy, bool):
                        menus.game_mode = TRIO_SHOWDOWN if legacy else "auto"
            entry_index = min(matches.index, len(matches.entries) - 1)
            entry = matches.entries[entry_index]
            if vision is None:
                vision = open_vision(settings.provider, threads=settings.threads, low_memory_cpu=settings.low_memory_cpu,
                                     gpu_fp16=settings.gpu_fp16)
                files.callback(vision.close)
            start = time.perf_counter()
            frame = Surface(frame.shape, settings.viewport).crop(frame)
            captured_at = recorded.get("captured", now) if trace else now
            network_panel = not menus.lobby.selecting and connection_panel(frame)
            objects, terrain = (
                ((), None)
                if matches.complete or menus.lobby.selecting or network_panel
                else vision.analyze(frame, settings.confidence, battle_only=True, captured_at=captured_at)
            )
            reader.use_provider(vision.provider)
            h, w = frame.shape[:2]
            labels = {obj.label for obj in objects}
            in_battle = "player" in labels and menus.classify(frame, now, combat="enemy" in labels, player_visible=True) is None
            intro = not still and in_battle and menus.wait_for_intro(frame, captured_at, replay=True)
            plan = strategy.decide(
                () if intro else objects,
                None if intro else terrain,
                w / h,
                now,
                entry.style,
                entry.reach,
                entry.projectile_speed,
                entry.lob,
                entry.retreat_range,
                showdown_frame=frame if in_battle and menus.showdown_in_battle(labels) else None,
                brawl_ball_frame=frame if menus.game_mode == BRAWL_BALL else None,
                captured_at=captured_at,
                custom_priorities=settings.custom_priorities,
                pyla=settings.playstyle_context(entry, frame),
            )
            menu = None
            if intro:
                menu = {"state": "Waiting for match to start", "tap": None, "text": None, "result": None}
            elif in_battle:
                menus.reconnecting = False
                controls.apply(
                    touch,
                    plan,
                    frame,
                    now,
                    entry.abilities,
                    super_aim=lambda: super_target(objects, terrain, w / h, entry, menus.game_mode),
                    hold_seconds=entry.hold_seconds,
                )
                strategy.movement(controls.direction, now)
                matches.battle(now, menus.lobby.selected, game_mode=menus.game_mode)
                menus.player_seen(captured_at)
                menus.trophy_sample = None
                menus.rematch = None
            else:
                if controls.direction is not None or controls.held_since is not None:
                    controls.reset(touch)
                completed = menus.evaluate(
                    frame, None, None, lambda: True, now, captured_at=captured_at,
                    open_reward=lambda group, point: touch.open_reward(group, point, now),
                    connection_suspected=network_panel,
                )
                if menus.in_lobby:
                    vision.release_battle_cache()
                    if strategy.mask is not None:
                        strategy = Strategy()
                point, text = menus.action or (None, None)
                menu = {"state": menus.state, "tap": point, "text": text, "result": menus.outcome}
            elapsed = (time.perf_counter() - start) * 1000
            print(
                json.dumps(
                    {
                        "frame": count,
                        "ms": round(elapsed, 2),
                        "time": now,
                        "entry": entry_index + 1,
                        "completed": matches.complete,
                        "decision": asdict(plan),
                        "simulated_controls": touch.actions,
                        "provider": vision.provider,
                        "menu": menu,
                        "objects": [asdict(o) for o in objects],
                        **({"recorded": recorded} if recorded is not None else {}),
                    },
                    ensure_ascii=False,
                )
            )
            count += 1
            if args.output:
                image = overlay(Update(frame, plan.reason, objects, plan.path, aim=plan.aim))
                if image_output:
                    ok, encoded = cv2.imencode(output.suffix.lower(), image)
                    if not ok:
                        raise ValueError("Could not write the image")
                    encoded.tofile(output)
                    break
                if writer is None:
                    target = files.enter_context(output.open("wb"))
                    writer = files.enter_context(av.open(target, "w"))
                    encoder = writer.add_stream("mpeg4", rate=fps)
                    encoder.width, encoder.height = w, h
                    encoder.pix_fmt = "yuv420p"
                    encoder.codec_context.time_base = video_time_base
                elif (w, h) != (encoder.width, encoder.height):
                    image, _ = letterbox(image, (encoder.width, encoder.height))
                video_frame = av.VideoFrame.from_ndarray(image, format="bgr24")
                previous_pts = max(previous_pts + 1, round(elapsed_time * 1000))
                video_frame.pts = previous_pts
                video_frame.time_base = video_time_base
                for packet in encoder.encode(video_frame):
                    writer.mux(packet)
                del image, video_frame
            if completed and not trace:
                break
            del frame, item
        if writer is not None:
            for packet in encoder.encode():
                writer.mux(packet)
        if not count:
            raise ValueError("No readable frames in the input")
