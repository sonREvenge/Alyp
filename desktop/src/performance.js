const balanced = {
  combat_fps: 20,
  menu_fps: 4,
  threads: 4,
  low_memory_cpu: false,
  capture_max_dimension: 0,
  capture_bitrate: 6000000,
};

export const performanceModes = {
  "Power saver": {
    combat_fps: 12,
    menu_fps: 2,
    threads: 2,
    low_memory_cpu: true,
    capture_max_dimension: 1280,
    capture_bitrate: 4000000,
  },
  Balanced: balanced,
  "High FPS": { ...balanced, combat_fps: 30 },
};

export function performanceSettings(doc) {
  return Object.fromEntries(Object.entries(balanced).map(([field, initial]) => [field, doc[field] ?? initial]));
}

export function performanceMode(doc) {
  const settings = performanceSettings(doc);
  return Object.keys(performanceModes).find(name =>
    Object.entries(performanceModes[name]).every(([field, value]) => settings[field] === value)
  ) ?? "Custom";
}
