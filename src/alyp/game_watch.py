from hashlib import sha256


class GameWatch:
    def __init__(self):
        self.sampled_at = None
        self.sample = None
        self.signature = None
        self.changed_at = None
        self.player_at = None

    def check(self, frame, stamp, player_visible):
        interrupted = self.sampled_at is None or stamp - self.sampled_at > 5
        if interrupted or player_visible:
            self.player_at = stamp
        if stamp - self.player_at >= 300:
            return "No player detected for five minutes"
        if self.sampled_at is not None and stamp - self.sampled_at < 1:
            return None

        height, width = frame.shape[:2]
        sample = frame.shape, frame[::max(1, height // 12), ::max(1, width // 16)].tobytes()
        if self.sample is not None and sample != self.sample:
            self.signature = None
            self.changed_at = stamp
        else:
            digest = sha256()
            if frame.flags.c_contiguous:
                digest.update(frame)
            else:
                for row in frame:
                    digest.update(row if row.flags.c_contiguous else row.tobytes())
            signature = digest.digest()
            if interrupted or signature != self.signature:
                self.changed_at = stamp
            self.signature = signature
        self.sample = sample
        self.sampled_at = stamp
        if stamp - self.changed_at >= 60:
            return "Game image unchanged for one minute"
        return None
