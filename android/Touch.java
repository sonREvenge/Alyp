package io.alyp;

import android.os.Looper;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.MotionEvent;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.lang.reflect.Method;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public final class Touch {
    private final Map<Integer, MotionEvent.PointerCoords> active = new LinkedHashMap<>();
    private final Object manager;
    private final Method inject;
    private long downTime;
    private long lastInput;

    private Touch() throws Exception {
        Class<?> api;
        try {
            api = Class.forName("android.hardware.input.InputManagerGlobal");
        } catch (ClassNotFoundException older) {
            api = Class.forName("android.hardware.input.InputManager");
        }
        manager = api.getMethod("getInstance").invoke(null);
        inject = api.getMethod("injectInputEvent", InputEvent.class, int.class);
    }

    private void emit(int action) throws Exception {
        MotionEvent.PointerProperties[] props = new MotionEvent.PointerProperties[active.size()];
        MotionEvent.PointerCoords[] coords = new MotionEvent.PointerCoords[active.size()];
        int index = 0;
        for (Map.Entry<Integer, MotionEvent.PointerCoords> entry : active.entrySet()) {
            props[index] = new MotionEvent.PointerProperties();
            props[index].id = entry.getKey();
            props[index].toolType = MotionEvent.TOOL_TYPE_FINGER;
            coords[index++] = entry.getValue();
        }
        MotionEvent event = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), action,
                active.size(), props, coords, 0, 0, 1, 1, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0);
        try {
            if (!Boolean.TRUE.equals(inject.invoke(manager, event, 0)))
                throw new IllegalStateException("Android rejected touch");
        } finally {
            event.recycle();
        }
    }

    private synchronized void reset() throws Exception {
        if (!active.isEmpty()) {
            try {
                emit(MotionEvent.ACTION_CANCEL);
            } finally {
                active.clear();
            }
        }
    }

    private synchronized void expire() {
        if (SystemClock.uptimeMillis() - lastInput > 900) {
            try {
                reset();
            } catch (Exception failure) {
                System.err.println(failure);
            }
        }
    }

    private synchronized void apply(String line) throws Exception {
        lastInput = SystemClock.uptimeMillis();
        if (line.equals("reset")) {
            reset();
            return;
        }
        String[] parts = line.split(" ");
        int id = Integer.parseInt(parts[1]);
        if (id < 0 || id > 9) throw new IllegalArgumentException("Pointer id");
        switch (parts[0]) {
            case "up":
                release(id);
                break;
            case "at":
                position(id, Float.parseFloat(parts[2]), Float.parseFloat(parts[3]));
                break;
            case "tap":
                position(id, Float.parseFloat(parts[2]), Float.parseFloat(parts[3]));
                try {
                    if (parts.length == 6)
                        position(id, Float.parseFloat(parts[4]), Float.parseFloat(parts[5]));
                    SystemClock.sleep(35);
                } finally {
                    release(id);
                }
                break;
            default:
                throw new IllegalArgumentException("Unknown command");
        }
    }

    private void release(int id) throws Exception {
        if (!active.containsKey(id)) return;
        int index = new java.util.ArrayList<>(active.keySet()).indexOf(id);
        emit(active.size() == 1 ? MotionEvent.ACTION_UP :
                MotionEvent.ACTION_POINTER_UP | (index << MotionEvent.ACTION_POINTER_INDEX_SHIFT));
        active.remove(id);
    }

    private void position(int id, float x, float y) throws Exception {
        MotionEvent.PointerCoords coord = new MotionEvent.PointerCoords();
        coord.x = x;
        coord.y = y;
        coord.pressure = 1;
        coord.size = 1;
        boolean pressed = active.containsKey(id);
        if (active.isEmpty()) downTime = lastInput;
        active.put(id, coord);
        if (pressed) emit(MotionEvent.ACTION_MOVE);
        else if (active.size() == 1) emit(MotionEvent.ACTION_DOWN);
        else emit(MotionEvent.ACTION_POINTER_DOWN |
                ((active.size() - 1) << MotionEvent.ACTION_POINTER_INDEX_SHIFT));
    }

    public static void main(String[] args) throws Exception {
        Looper.prepare();
        Touch touch = new Touch();
        ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor();
        timer.scheduleAtFixedRate(touch::expire, 200, 200, TimeUnit.MILLISECONDS);
        try (BufferedReader input = new BufferedReader(new InputStreamReader(System.in))) {
            System.out.println("READY");
            String line;
            while ((line = input.readLine()) != null) touch.apply(line);
        } finally {
            timer.shutdownNow();
            touch.reset();
        }
    }
}
