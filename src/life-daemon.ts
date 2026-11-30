import { setTimeout } from 'node:timers/promises';
import { createLifeScheduler } from './life-scheduler.js';
import { LIFE_TICK_MS } from './character-life.js';
import { beijingTime } from './life-day-plan.js';
import { logger } from './logger.js';
import { DATA_DIR } from './constants.js';
import { join } from 'node:path';
import { createLifeWeatherPoller } from './life-weather.js';
import {readSleepStatus} from './sleep-policy.js';
import {createLifeNewsPoller} from './life-environment.js';
import {lifeRuntime} from './life-runtime.js';

const controller = new AbortController();
const scheduler = createLifeScheduler();
const weather = createLifeWeatherPoller(join(DATA_DIR, 'character-life'));
const news = createLifeNewsPoller(join(DATA_DIR,'character-life'));
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());
console.log(`${beijingTime()} independent character heartbeat started (Asia/Shanghai)`);

let nextHeartbeat = 0;
while (!controller.signal.aborted) {
  try { await weather.refresh(controller.signal); }
  catch (error) { logger.warn('Character weather cache update failed', { error: String(error) }); }
  if(lifeRuntime().experienceVersion===3) {
    try { await news.refresh(controller.signal); }
    catch { logger.warn('Character news cache update unavailable'); }
  }
  if (controller.signal.aborted) break;
  if (Date.now() >= nextHeartbeat) {
    let delay = LIFE_TICK_MS;
    try { delay = scheduler.poll().delayMs; }
    catch (error) { logger.warn('Independent heartbeat scheduler failed', { error: String(error) }); }
    nextHeartbeat = Date.now() + delay;
  }
  const delay = Math.max(1000,readSleepStatus().sleeping?nextHeartbeat-Date.now():Math.min(nextHeartbeat - Date.now(), weather.delay()));
  try { await setTimeout(delay, undefined, { signal: controller.signal }); }
  catch (error) { if (!controller.signal.aborted) throw error; }
}
// Workers are durable systemd jobs. A scheduler restart must not cancel them;
// the next process collects their result through heartbeat-job.json.
console.log(`${beijingTime()} independent character heartbeat scheduler stopped`);
