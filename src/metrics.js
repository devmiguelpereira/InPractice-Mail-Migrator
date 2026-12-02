'use strict';

const os = require('node:os');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const MB = 1024 * 1024;
const NS_PER_MS = 1e6;
const EVENT_LOOP_RESOLUTION_MS = 20;
const ACTIVE_INTERVAL_MS = 60 * 1000; // while a migration is running
const IDLE_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Periodic process health samples (memory, load, event-loop delay) written to the application log.
 * Event-loop delay is what shows a CPU-throttled or overloaded host; memory growth shows leaks.
 */
function startMetrics({ appLog, manager, activeMs = ACTIVE_INTERVAL_MS, idleMs = IDLE_INTERVAL_MS }) {
  const loop = monitorEventLoopDelay({ resolution: EVENT_LOOP_RESOLUTION_MS });
  loop.enable();
  let timer = null;
  const round = (value) => Math.round(value * 10) / 10;

  function sample() {
    const memory = process.memoryUsage();
    appLog.info('metrics', {
      rssMb: round(memory.rss / MB),
      heapUsedMb: round(memory.heapUsed / MB),
      externalMb: round(memory.external / MB),
      uptimeS: Math.round(process.uptime()),
      liveJobs: manager.live.size,
      load1: round(os.loadavg()[0]),
      lagP95Ms: round(loop.percentile(95) / NS_PER_MS),
      lagMaxMs: round(loop.max / NS_PER_MS),
    });
    loop.reset();
  }

  function schedule() {
    timer = setTimeout(() => {
      sample();
      schedule();
    }, manager.live.size > 0 ? activeMs : idleMs);
    timer.unref();
  }

  schedule();
  return {
    sample,
    stop() {
      clearTimeout(timer);
      loop.disable();
    },
  };
}

module.exports = { startMetrics };
