/**
 * PointerRide：语音/打字态圈选的鼠标轨迹采集器（复刻 heyClicky PointerMoveFeed）。
 *
 * 设计：
 *  - 只读轮询 screen.getCursorScreenPoint()（无钩子无拦截）
 *  - 移动 ≥4px 才发点；累计移动 ≥24px 才 armed（普通路过不画墨）
 *  - 只在输入会话期运行，stop() 后零开销
 *  - stop() 返回 Promise：等 renderer 处理完 pointerRideStop（可能补发最后一次
 *    strokeFinish）并回 sprite:rideStopped 后 resolve，解决「画完立刻回车丢圈」竞态。
 */
import { screen } from 'electron';
import { sendCommand, setCursorPollingPrecise } from './overlay';

export type RideMode = 'typing' | 'voice';

export interface RidePoint {
  x: number;
  y: number;
  t: number;
}

const POLL_MS = 16;        // ~60Hz
const SAMPLE_DIST_PX = 4;  // 移动 ≥4px 才记点（v1 采样密度）
const ARM_DIST_PX = 24;    // 累计移动 ≥24px 才 armed：普通路过不画墨
const STOP_ACK_TIMEOUT_MS = 150;

let timer: NodeJS.Timeout | null = null;
let last: RidePoint | null = null;
let accrued = 0;           // 累计移动量（armed 判定用）
let armed = false;
let rideMode: RideMode = 'voice';
let stopWaiters: Array<() => void> = [];

/** 开启采集（语音/打字态开始时调用；重复 start 幂等，但会更新 mode） */
export function startPointerRide(mode: RideMode = 'voice'): void {
  rideMode = mode; // 必须在 if (timer) return 之前：语音/打字切换时也要更新
  if (timer) return;
  last = null;
  accrued = 0;
  armed = false;
  setCursorPollingPrecise(true);
  timer = setInterval(() => {
    try {
      tick();
    } catch {
      // 忽略瞬时错误，下一拍重试
    }
  }, POLL_MS);
}

/** 停止采集；等渲染层结算完最后一笔（或 150ms 超时）后 resolve */
export function stopPointerRide(): Promise<void> {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  last = null;
  accrued = 0;
  armed = false;
  setCursorPollingPrecise(false);
  sendCommand({ type: 'pointerRideStop' });
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      stopWaiters = stopWaiters.filter((w) => w !== finish);
      resolve();
    };
    stopWaiters.push(finish);
    setTimeout(finish, STOP_ACK_TIMEOUT_MS);
  });
}

/** 渲染层处理完 pointerRideStop（含可能的 strokeFinish）后回 ack */
export function ackPointerRideStopped(): void {
  const waiters = stopWaiters;
  stopWaiters = [];
  for (const w of waiters) w();
}

export function isPointerRideActive(): boolean {
  return timer !== null;
}

export function getPointerRideMode(): RideMode {
  return rideMode;
}

function tick(): void {
  const p = screen.getCursorScreenPoint(); // DIP 坐标
  const pt: RidePoint = { x: p.x, y: p.y, t: Date.now() };
  if (!last) {
    last = pt;
    return;
  }
  const d = Math.hypot(pt.x - last.x, pt.y - last.y);
  if (d < SAMPLE_DIST_PX) return; // 静止断流 → renderer 侧 dwell 由「无新点超时」判定
  last = pt;
  if (!armed) {
    accrued += d;
    if (accrued < ARM_DIST_PX) return;
    armed = true;
  }
  sendCommand({ type: 'pointerRidePoint', point: pt });
}
