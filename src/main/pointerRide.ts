/**
 * PointerRide：语音圈选 2.0 的鼠标轨迹采集器（复刻 heyClicky PointerMoveFeed）。
 *
 * 设计（任务书 §4.1）：
 *  - 只读轮询 screen.getCursorScreenPoint()（无钩子无拦截——v1 钩子方案停用根因就此消除）
 *  - 移动 ≥4px 才发点（采样密度沿用 v1）；累计移动 ≥24px 才 armed（普通路过不画墨）
 *  - 只在语音会话期运行，stop() 后零开销
 * 判定智能全部交给模型侧（dwell 收笔在 renderer、闭合粗检 + VQA 见 lasso.ts/renderer.js），
 * 本模块只做采集、发点、终段清理三件事。
 */
import { screen } from 'electron';
import { sendCommand } from './overlay';

export interface RidePoint {
  x: number;
  y: number;
  t: number;
}

const POLL_MS = 16;        // ~60Hz
const SAMPLE_DIST_PX = 4;  // 移动 ≥4px 才记点（v1 采样密度）
const ARM_DIST_PX = 24;    // 累计移动 ≥24px 才 armed：普通路过不画墨

let timer: NodeJS.Timeout | null = null;
let last: RidePoint | null = null;
let accrued = 0;           // 累计移动量（armed 判定用，任务书附注 2：累加器写法）
let armed = false;

/** 开启采集（语音态开始时调用；重复 start 幂等） */
export function startPointerRide(): void {
  if (timer) return;
  last = null;
  accrued = 0;
  armed = false;
  timer = setInterval(() => {
    try {
      tick();
    } catch {
      // 忽略瞬时错误，下一拍重试
    }
  }, POLL_MS);
}

/** 停止采集并通知渲染层清理墨迹（语音态结束/双击/Esc/撤胶囊） */
export function stopPointerRide(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  last = null;
  accrued = 0;
  armed = false;
  sendCommand({ type: 'pointerRideStop' });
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
