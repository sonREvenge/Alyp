import subprocess
import time
from contextlib import ExitStack, closing
from dataclasses import asdict, dataclass

import cv2
import numpy as np

from ._navigation import best_player
from .adb import Cancelled, transport_lost
from .android import (
    INITIAL_CAPTURE_TIMEOUT,
    CaptureUnavailable,
    Frames,
    Surface,
    TouchUnavailable,
    touch_session,
)
from .combat import CombatControls, super_target
from .game_watch import GameWatch
from .history import Matches, history_db
from .lobby import Reader, connection_panel
from .menu_progress import REWARD_HOLD_SECONDS, MenuProgress, hold_reward, tap_reward
from .recording import Recorder
from .settings import BRAWL_BALL, MENU_FRAME_MAX_AGE
from .strategy import Strategy


@dataclass(slots=True)
class Update:
    frame: object
    state: str
    objects: list
    path: tuple = ()
    latency: float = 0
    aim: tuple | None = None
    delivery: str = ""
    progress: str = ""
    timings: dict | None = None
    queue_index: int | None = None
    trophies: int | None = None
    goals: tuple = ()
    selection: dict | None = None
    phase: str | None = None
    captured_at: float | None = None
    game_mode: str | None = None
    matches: int | None = None
    wins: int | None = None


MODEL_IDLE_SECONDS = 30
LOBBY_RETURN_SECONDS = 25


def wait_for_transport(device, stop, deadline, on_long_idle=None):
    def expired():
        return stop.is_set() or time.monotonic() >= deadline

    idle_at = time.monotonic() + MODEL_IDLE_SECONDS
    while not expired():
        try:
            state = device.transport_state(expired)
            if state == "device":
                return not expired()
            if state in ("missing", "offline") and not expired() and device.reconnect_network(expired):
                if not expired() and device.transport_state(expired) == "device":
                    return not expired()
        except (OSError, subprocess.SubprocessError, Cancelled):
            pass
        if on_long_idle and not expired() and time.monotonic() >= idle_at:
            on_long_idle()
            on_long_idle = None
        stop.wait(min(1, max(0, deadline - time.monotonic())))
    return False


def run(
    device,
    settings,
    stop,
    notify,
    folder=None,
    pause=None,
    recording_ready=None,
    selection_confirmed=lambda _: False,
    on_long_idle=None,
    restart=None,
):
    if stop.is_set():
        return

    session_deadline = time.monotonic() + settings.minutes * 60 if settings.minutes else float("inf")
    return_deadline = float("inf")

    def ended():
        deadline = min(session_deadline, return_deadline)
        return stop.is_set() or (deadline < float("inf") and time.monotonic() >= deadline)

    def interrupted():
        return ended() or (pause and pause.is_set())

    def wait(seconds):
        deadline = min(session_deadline, return_deadline)
        if deadline < float("inf"):
            seconds = min(seconds, max(0, deadline - time.monotonic()))
        stop.wait(seconds)

    def history_busy():
        notify(Update(None, "Waiting to save match history", [], phase="saving"))

    vision = reader = menus = None
    provider = settings.provider

    def release_models():
        nonlocal vision, provider
        if vision is not None:
            if provider == "auto" and vision.provider == "CPUExecutionProvider":
                provider = "cpu"
            models.close()
        vision = None
        if reader is not None:
            reader.release()
            menus.templates = None
        if on_long_idle:
            on_long_idle()

    strategy = Strategy()
    controls = CombatControls(settings.controls)
    last_frame = last_focus = 0.0
    focused = False
    background_since = None
    recovery_at = float("-inf")
    frames = idle_state = None
    idle_since = None
    touch = None
    await_lobby = None
    shape = None
    initial_snapshot = None
    capture_restarted = False
    mismatched_display = None
    reconnect_deadline = None
    game_watch = None
    with (
        closing(history_db(folder)) as db,
        ExitStack() as capture,
        ExitStack() as inputs,
        ExitStack() as touches,
        ExitStack() as models,
    ):
        recording = (
            inputs.enter_context(Recorder(device, settings, folder))
            if settings.record_trace
            else None
        )
        if recording and recording_ready:
            recording_ready(recording)
        needs_hold = any(entry.hold_seconds for entry in settings.queue)
        matches = Matches(
            settings.queue, db, serial=getattr(device, "serial", None),
            player_tag=settings.player_tag, resume=settings.resume_queue, package=settings.package,
            game_mode=settings.game_mode,
        )
        while not ended():
            now = time.monotonic()
            try:
                manual_restart = restart is not None and restart.is_set()
                paused = pause and pause.is_set()
                if manual_restart or (menus is not None and menus.restart_requested and not paused):
                    if manual_restart:
                        restart.clear()
                    elif not device.game_visible(settings.package, cancel=interrupted):
                        menus.reset_lobby()
                        last_focus = float("-inf")
                        continue
                    game_watch = None
                    touches.close()
                    capture.close()
                    touch = frames = shape = initial_snapshot = raw_frame = frame = terrain = None
                    capture_restarted = False
                    last_focus = float("-inf")
                    matches.discard_battle()
                    if menus is not None:
                        menus.reset_lobby()
                    strategy = Strategy()
                    controls = CombatControls(settings.controls)
                    await_lobby = "Waiting for lobby after restarting Brawl Stars"
                    notify(Update(None, "Restarting Brawl Stars", (), phase="waiting-game"))
                    device.open_game(settings.package, ended, restart=True)
                    continue
                if not paused and (idle_state == "Paused" or now - last_focus >= 1):
                    try:
                        focused = device.game_visible(
                            settings.package, cancel=interrupted
                        )
                        last_focus = now
                    except Cancelled:
                        continue
                    if focused:
                        background_since = None
                    elif background_since is None:
                        background_since = now
                if paused or not focused:
                    game_watch = None
                    if idle_since is None:
                        idle_since = now
                    state = "Paused" if paused else "Brawl Stars is in the background"
                    if idle_state != state:
                        strategy = Strategy()
                        if menus is not None:
                            menus.reset_lobby()
                        if touch:
                            controls.reset(touch)
                        capture.close()
                        frames = None
                        capture_restarted = False
                        initial_snapshot = raw_frame = frame = terrain = None
                        idle_state = state
                        if recording:
                            recording.submit(
                                {"type": "state", "time": now, "state": state}
                            )
                        phase = "paused" if paused else "waiting-game"
                        notify(Update(None, state, [], phase=phase))
                    if vision is not None and now - idle_since >= MODEL_IDLE_SECONDS:
                        touches.close()
                        touch = shape = None
                        release_models()
                    if (
                        settings.recover_game
                        and not paused
                        and background_since is not None
                        and now - background_since >= 5
                        and now - recovery_at >= 60
                    ):
                        recovery_at = now
                        try:
                            if device.reopen_if_stopped(settings.package, interrupted):
                                matches.discard_battle()
                                await_lobby = "Waiting for lobby after reopening Brawl Stars"
                                notify(
                                    Update(None, "Reopening Brawl Stars", [], phase="waiting-game")
                                )
                        except Cancelled:
                            continue
                        except (OSError, subprocess.SubprocessError, ValueError):
                            notify(
                                Update(None, "Could not reopen Brawl Stars", [], phase="waiting-game")
                            )
                    wait(0.15 if paused else 0.35)
                    continue
                if shape is None:
                    if idle_state != "landscape":
                        notify(Update(None, "Checking Android display", [], phase="starting"))
                    if interrupted():
                        continue
                    captured_at = time.monotonic()
                    first_image = device.screenshot(cancel=interrupted, timeout=INITIAL_CAPTURE_TIMEOUT)
                    if first_image.shape[1] <= first_image.shape[0]:
                        del first_image
                        if idle_since is None:
                            idle_since = now
                        if vision is not None and now - idle_since >= MODEL_IDLE_SECONDS:
                            release_models()
                        if idle_state != "landscape":
                            notify(Update(None, "Rotate the device to landscape", [], phase="waiting-game"))
                        idle_state = "landscape"
                        wait(1)
                        continue
                    shape = first_image.shape
                    if settings.capture != "video":
                        initial_snapshot = captured_at, first_image
                    del first_image
                if idle_since is not None and matches.start is not None:
                    matches.start += now - idle_since
                idle_since = None
                idle_state = None
                if vision is None:
                    notify(Update(None, "Loading models", [], phase="starting"))
                    if interrupted():
                        continue
                    from .vision import open_vision

                    vision = open_vision(
                        provider,
                        threads=settings.threads,
                        low_memory_cpu=settings.low_memory_cpu,
                        gpu_fp16=settings.gpu_fp16,
                        defer_battle=True,
                    )
                    models.callback(vision.close)
                    if ended():
                        break
                    if menus is None:
                        reader = Reader(settings.ocr_threads)
                        menus = MenuProgress(reader, settings, matches, selection_confirmed, history_busy)
                    reported_provider = vision.provider
                    reader.use_provider(reported_provider)
                    notify(Update(None, f"Vision ready ({reported_provider})", []))
                    if interrupted() or time.monotonic() - last_focus >= 1:
                        continue
                if touch is None:
                    touch = touches.enter_context(
                        touch_session(
                            device, shape, settings.input, settings.viewport,
                            **({"cancel": ended} if settings.minutes else {}),
                        )
                    )
                    if needs_hold and not touch.supports_hold:
                        raise ValueError(
                            "Charged attacks require multitouch input. Use automatic or bridge input."
                        )
                if frames is None:
                    game_watch = None
                    if (
                        initial_snapshot is not None
                        and time.monotonic() - initial_snapshot[0] >= settings.max_frame_age
                    ):
                        initial_snapshot = None
                    frames = capture.enter_context(
                        Frames(
                            device,
                            settings.capture,
                            shape,
                            settings.capture_max_dimension,
                            settings.capture_bitrate,
                            interrupted,
                            initial_snapshot,
                        )
                    )
                    initial_snapshot = None
                    last_frame = 0
                    capture_started = time.monotonic()
                try:
                    stamp, frame = frames.next(last_frame)
                except Cancelled:
                    continue
                except (CaptureUnavailable, TimeoutError, subprocess.TimeoutExpired):
                    if interrupted():
                        continue
                    if settings.capture != "auto" or capture_restarted:
                        raise
                    controls.reset(touch)
                    if device.transport_state(interrupted) != "device":
                        raise
                    capture.close()
                    capture_restarted = True
                    frames = raw_frame = frame = terrain = None
                    strategy = Strategy()
                    vision.release_battle_cache()
                    last_focus = 0.0
                    notify(Update(None, "Restarting Android capture", [], phase="recovering-capture"))
                    continue
                capture_restarted = False
                reconnect_deadline = None
                raw_frame = frame
                raw_frame.flags.writeable = False
                cycle_start = time.perf_counter()
                arrival_age_ms = round((time.monotonic() - stamp) * 1000)
                last_frame = stamp
                if (
                    abs(
                        frame.shape[1] / frame.shape[0]
                        - shape[1] / shape[0]
                    )
                    > 0.035 or (frames.last_backend == "snapshot" and frame.shape[:2] != shape[:2])
                ):
                    controls.reset(touch)
                    touches.close()
                    capture.close()
                    mismatch = (shape[:2], frame.shape[:2])
                    if mismatch == mismatched_display:
                        raise ValueError("The capture dimensions still differ from the Android display. Check the emulator display settings.")
                    mismatched_display = mismatch
                    touch = frames = shape = initial_snapshot = raw_frame = frame = terrain = None
                    strategy = Strategy()
                    menus.reset_lobby()
                    last_focus = 0
                    idle_since = time.monotonic()
                    continue
                mismatched_display = None
                frame = Surface(frame.shape, settings.viewport).crop(frame)
                stale = (
                    matches.start is None
                    and time.monotonic() - stamp >= max(settings.max_frame_age, MENU_FRAME_MAX_AGE)
                )
                network_panel = not (stale or menus.lobby.selecting) and connection_panel(frame)
                if matches.complete or stale or menus.lobby.selecting or network_panel:
                    objects, terrain = (), None
                    vision_ms = None
                else:
                    vision_start = time.perf_counter()
                    objects, terrain = vision.analyze(frame, settings.confidence, battle_only=True, captured_at=stamp)
                    vision_ms = round((time.perf_counter() - vision_start) * 1000, 2)
                if reported_provider != vision.provider:
                    reported_provider = vision.provider
                    reader.use_provider(reported_provider)
                    message = ("GPU inference unavailable. Switched to CPU." if reported_provider == "CPUExecutionProvider"
                               else f"Switched to {reported_provider}.")
                    notify(Update(None, message, []))
                if interrupted():
                    continue
                now = time.monotonic()

                def fresh():
                    return time.monotonic() - stamp < settings.max_frame_age and not interrupted()

                entry_index = min(matches.index + 1, len(matches.entries))
                entry = matches.entries[entry_index - 1]
                labels = {obj.label for obj in objects}
                in_battle = "player" in labels and menus.classify(frame, now, combat="enemy" in labels, player_visible=True) is None
                if (
                    now - stamp >= max(settings.max_frame_age, MENU_FRAME_MAX_AGE)
                    or matches.complete or menus.waiting_for_selection or menus.friendly_target_blocked
                ):
                    game_watch = None
                else:
                    if game_watch is None:
                        game_watch = GameWatch()
                    reason = game_watch.check(frame, stamp, in_battle)
                    if reason is not None:
                        notify(Update(None, reason, (), phase="waiting-game"))
                        menus.restart_requested = True
                        continue
                selection_required = menus.waiting_for_selection and (matches.start is None or menus.reconnecting)
                check_intro = (
                    in_battle and matches.start is None
                    and not (selection_required or await_lobby) and fresh()
                )
                intro = check_intro and menus.wait_for_intro(frame, stamp)
                game_mode = menus.game_mode
                controls_blocked = intro or selection_required or await_lobby is not None
                decision_start = time.perf_counter()
                decision = strategy.decide(
                    () if controls_blocked else objects,
                    None if controls_blocked else terrain,
                    frame.shape[1] / frame.shape[0],
                    now,
                    entry.style,
                    entry.reach,
                    entry.projectile_speed,
                    entry.lob,
                    entry.retreat_range,
                    showdown_frame=frame if in_battle and menus.showdown_in_battle(labels) else None,
                    brawl_ball_frame=frame if game_mode == BRAWL_BALL else None,
                    captured_at=stamp,
                    custom_priorities=settings.custom_priorities,
                    pyla=settings.playstyle_context(entry, frame),
                )
                decision_ms = (time.perf_counter() - decision_start) * 1000

                delivery = "Waiting"
                phase = "menu"
                if stale:
                    if touch and (controls.direction is not None or controls.held_since is not None):
                        controls.reset(touch)
                    menus.selection = menus.trophy_sample = None
                    previous = "Waiting for a fresh Android frame"
                    delivery = "Input suspended"
                    phase = "waiting-input"
                elif in_battle and selection_required:
                    menus.selection = None
                    previous = f"Return to the lobby to confirm {entry.brawler}"
                    delivery = "Input suspended"
                    phase = "waiting-lobby"
                elif in_battle and await_lobby:
                    previous = await_lobby
                    delivery = "Input suspended"
                    phase = "waiting-lobby"
                elif intro:
                    previous = "Waiting for match to start"
                    phase = "match-intro"
                elif in_battle and matches.start is None and not fresh():
                    previous = "Waiting for a fresh Android frame"
                    delivery = "Input suspended"
                    phase = "waiting-input"
                elif in_battle:
                    menus.reconnecting = False
                    phase = "playing"
                    menus.trophy_sample = None
                    menus.rematch = None
                    matches.battle(now, menus.lobby.selected, game_mode=menus.game_mode)
                    menus.player_seen(stamp)
                    previous = decision.reason
                    if touch and fresh():
                        delivery = controls.apply(
                            touch,
                            decision,
                            frame,
                            now,
                            entry.abilities,
                            fresh,
                            lambda: super_target(
                                objects,
                                terrain,
                                frame.shape[1] / frame.shape[0],
                                entry,
                                game_mode,
                            ),
                            entry.hold_seconds,
                        )
                        strategy.movement(controls.direction, now)
                    elif touch:
                        delivery = "Input suspended"
                        strategy.movement(None, now)
                        controls.reset(touch)
                    if delivery == "Input suspended":
                        phase = "waiting-input"
                else:
                    if touch and (controls.direction is not None or controls.held_since is not None):
                        controls.reset(touch)

                    menu_focus = None

                    def menu_expired():
                        return interrupted() or time.monotonic() - stamp >= MENU_FRAME_MAX_AGE

                    def can_act():
                        nonlocal menu_focus
                        if menu_expired():
                            return False
                        if menu_focus is None:
                            try:
                                menu_focus = device.game_visible(settings.package, cancel=menu_expired)
                            except Cancelled:
                                if interrupted():
                                    raise
                                menu_focus = False
                            if menu_expired():
                                return False
                        return menu_focus

                    was_playing = matches.start is not None

                    def open_reward(group, point):
                        if group == "drop":
                            return tap_reward(touch, point, stop, lambda: not can_act())
                        phase = "returning-lobby" if matches.complete else "menu"
                        notify(Update(None, "Opening Starr Drop", (), phase=phase))
                        if touch.supports_hold:
                            return hold_reward(touch, point, device, settings.package, stop, interrupted)
                        touch.press(point, REWARD_HOLD_SECONDS)
                        return time.monotonic()

                    try:
                        completed = menus.evaluate(
                            frame, device, touch, can_act, now, captured_at=stamp,
                            open_reward=open_reward if touch is not None else None,
                            cancel=menu_expired,
                            connection_suspected=network_panel,
                        )
                    except Cancelled:
                        continue
                    finally:
                        if matches.complete and return_deadline == float("inf"):
                            return_deadline = now + LOBBY_RETURN_SECONDS
                            vision.release_battle_cache()
                        elif (
                            was_playing and matches.start is None and settings.low_memory_cpu
                            and not menus.match_requested
                        ):
                            vision.unload_battle_models()
                    if menus.in_lobby and not matches.complete:
                        vision.release_battle_cache()
                        if strategy.mask is not None:
                            strategy = Strategy()
                        if await_lobby and can_act():
                            await_lobby = None
                    if completed:
                        if recording:
                            recording.submit(
                                {
                                    "type": "frame",
                                    "time": now,
                                    "captured": stamp,
                                    "entry": entry_index,
                                    "game_mode": game_mode,
                                    "state": "Queue complete",
                                    "phase": "complete",
                                    "decision": asdict(decision),
                                },
                                raw_frame,
                                share_frame=True,
                            )
                        notify(
                            Update(
                                frame,
                                "Queue complete",
                                objects,
                                goals=tuple(matches.goals),
                                phase="complete",
                                captured_at=stamp,
                                game_mode=menus.game_mode,
                            )
                        )
                        return
                    if menus.action and any(menus.action):
                        delivery = "Menu input sent"
                        if menus.match_requested and not interrupted():
                            vision.prepare_battle()
                    previous = menus.state
                    if menus.reconnecting:
                        phase = "reconnecting"
                    elif matches.complete:
                        phase = "returning-lobby"
                    elif menus.selection:
                        phase = "selection"
                    elif menus.player_phase:
                        phase = menus.player_phase
                notify(
                    Update(
                        frame,
                        previous,
                        objects,
                        decision.path,
                        (time.monotonic() - stamp) * 1000,
                        decision.aim,
                        delivery,
                        "" if matches.complete else f"Queue {matches.index + 1}/{len(matches.entries)}, {matches.count} matches, {matches.wins} wins",
                        {
                            "vision_ms": vision_ms,
                            "decision_ms": round(decision_ms, 2),
                            "ocr_ms": menus.ocr_ms if check_intro or not in_battle else None,
                            "arrival_age_ms": arrival_age_ms,
                            "capture": frames.last_backend,
                            "capture_size": (raw_frame.shape[1], raw_frame.shape[0]),
                            "provider": vision.provider,
                            "decoded": frames.decoded,
                            "captured": frames.captured,
                            "used": frames.used,
                            "sample_time": time.monotonic(),
                            "capture_started": capture_started,
                        },
                        queue_index=None if matches.complete else matches.index,
                        matches=matches.count,
                        wins=matches.wins,
                        trophies=matches.trophies,
                        goals=tuple(matches.goals),
                        selection=menus.selection,
                        phase=phase,
                        captured_at=stamp,
                        game_mode=menus.game_mode,
                    )
                )
                if recording and recording.accepting:
                    recording.submit(
                        {
                            "type": "frame",
                            "time": now,
                            "captured": stamp,
                            "entry": entry_index,
                            "game_mode": game_mode,
                            "showdown_hud": menus.showdown_hud,
                            "decision": asdict(decision),
                            "objects": [asdict(obj) for obj in objects],
                            "state": previous,
                            "phase": phase,
                            "delivery": delivery,
                            "provider": vision.provider,
                        },
                        raw_frame,
                        share_frame=True,
                    )
                if in_battle and reader.previous is not None and now - menus.last_read >= 15:
                    reader.suspend(settings.low_memory_cpu)
                combat_cadence = (in_battle and not intro) or phase == "waiting-player"
                interval = 1 / (settings.combat_fps if combat_cadence else settings.menu_fps)
                wait(max(0, cycle_start + interval - time.perf_counter()))
            except Cancelled:
                continue
            except (
                OSError,
                subprocess.SubprocessError,
                CaptureUnavailable,
                TouchUnavailable,
            ) as error:
                if ended():
                    break
                if not settings.reconnect_seconds:
                    raise
                try:
                    transport = device.transport_state(ended)
                except Cancelled:
                    break
                except (OSError, subprocess.SubprocessError):
                    transport = None
                if transport == "device" and not transport_lost(error, device.serial):
                    raise
                touches.close()
                capture.close()
                capture_restarted = False
                frames = touch = None
                initial_snapshot = raw_frame = frame = terrain = None
                strategy = Strategy()
                if reconnect_deadline is None:
                    reconnect_deadline = min(time.monotonic() + settings.reconnect_seconds, session_deadline, return_deadline)
                state = "Waiting for the selected Android device"
                notify(Update(None, state, [], phase="reconnecting"))
                if recording:
                    recording.submit(
                        {"type": "state", "time": time.monotonic(), "state": state}
                    )
                if not wait_for_transport(
                    device, stop, reconnect_deadline, release_models if vision is not None else None
                ):
                    if ended():
                        break
                    raise TimeoutError(
                        "The selected Android device did not reconnect"
                    ) from error
                focused = False
                game_watch = None
                last_focus = 0.0
                idle_state = None
                if background_since is not None:
                    background_since = time.monotonic()
                shape = None
                await_lobby = "Waiting for lobby after reconnect"
                matches.discard_battle()
                if reader is not None:
                    menus = MenuProgress(reader, settings, matches, selection_confirmed, history_busy)
                controls = CombatControls(settings.controls)
                notify(Update(None, "Android device reconnected", [], phase="starting"))

        if matches.complete and not stop.is_set():
            notify(Update(None, "Queue complete. Lobby not confirmed.", [], phase="complete-away"))
        elif settings.minutes and not stop.is_set() and time.monotonic() >= session_deadline:
            notify(Update(None, "Session time limit reached", [], phase="time-limit"))


def overlay(update, bounds=None):
    h, w = update.frame.shape[:2]
    scale = min(bounds[0] / w, bounds[1] / h, 1) if bounds else 1
    if scale == 1 and not update.objects and len(update.path) < 2:
        return update.frame
    image = (
        cv2.resize(
            update.frame,
            (max(1, round(w * scale)), max(1, round(h * scale))),
            interpolation=cv2.INTER_LINEAR,
        )
        if scale < 1
        else update.frame.copy()
    )
    h, w = image.shape[:2]
    for obj in update.objects:
        x, y, right, bottom = obj.box
        color = (80, 105, 255) if "enemy" in obj.label else (170, 220, 70)
        cv2.rectangle(
            image,
            (round(x * w), round(y * h)),
            (round(right * w), round(bottom * h)),
            color,
            2,
        )
        cv2.putText(
            image,
            obj.label,
            (round(x * w), max(14, round(y * h) - 4)),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.52,
            color,
            1,
            cv2.LINE_AA,
        )
        cv2.circle(
            image, (round(obj.point[0] * w), round(obj.point[1] * h)), 4, color, -1
        )
    if len(update.path) > 1:
        points = np.array([(x * w, y * h) for x, y in update.path], dtype=np.int32)
        cv2.polylines(image, [points], False, (0, 215, 255), 3)
    if update.aim:
        player = best_player(update.objects)
        if player:
            x, y = round(player.point[0] * w), round(player.point[1] * h)
            dx, dy = update.aim
            end = (round(x + dx * h * 0.12), round(y + dy * h * 0.12))
            cv2.arrowedLine(
                image, (x, y), end, (240, 160, 255), 2, cv2.LINE_AA, tipLength=0.22
            )
    return image
