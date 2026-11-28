// 屏幕坐标矩形（像素）
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

// 应用上下文（适配器上报）
export interface AppContext {
  app: 'chrome' | 'blender' | 'unknown';
  url?: string;
  title?: string;
  version?: string;
  mode?: string;
}

// 定位规格：如何找到某个控件
export interface LocateSpec {
  kind: 'selector' | 'text' | 'region_offset';
  selector?: string; // CSS 选择器（Chrome）
  text?: string; // 文本匹配
  region?: string; // Blender 区域名
  offset?: { x: number; y: number };
}

// 知识库功能条目
export interface Feature {
  id: string;
  names: string[]; // 别名
  app: 'chrome' | 'blender';
  requires_mode?: string;
  shortcut?: string;
  menu_path?: string[];
  search_keyword?: string;
  bubble: string; // 气泡文案（<=30 字）
  prereq?: string[];
  locate?: LocateSpec;
}

// 图片附件（主进程持有全尺寸图，渲染层只拿缩略图）
export type AttachmentSource = 'lasso' | 'file';
export type AttachmentStatus = 'pending' | 'ready';

export interface AttachmentView {
  id: string;
  thumbDataUrl: string; // pending 时为空串
  width: number;
  height: number;
  source: AttachmentSource;
  status: AttachmentStatus;
}

// 精灵指令（主进程 → 覆盖层渲染进程）
export type SpriteCommand =
  | { type: 'flyIn'; fromEdge?: 'left' | 'right' | 'top' | 'bottom' }
  | { type: 'flyTo'; rect: Rect; bubble: string }
  | { type: 'highlight'; rect: Rect; bubble: string }
  | { type: 'flyToPosition'; position: { x: number; y: number }; bubble: string }
  | { type: 'thinking'; text?: string }
  | { type: 'bubble'; text: string }
  | { type: 'clear' }
  | { type: 'flyOut' }
  | { type: 'idle' }
  // 语音胶囊态切换（~ 键短按；长按为打字，走 invokeTyping）
  | { type: 'toggleVoice' }
  // 中止语音胶囊（不提交）：进入打字/面板前撤下录音态，防语音与打字模式同屏
  | { type: 'voiceAbort' }
  // ~ 键双击：取消语音态并进入「引导下一步」（等价 Ctrl+Alt+N）
  | { type: 'dblNext' }
  // 回到跟随态：球贴鼠标右下角（打字卡等输入场景使用，鼠标伴侣不离手）
  | { type: 'follow' }
  // 球可见性（设置面板「灵标球」开关）：隐藏跟随球，指令/指路/语音链路保留
  | { type: 'setOrbVisible'; visible: boolean }
  // 语音识别结果（百炼 qwen3-asr-flash，主进程回推）
  | { type: 'asrResult'; text: string }
  // ---- 圈选（语音/打字态绕圈手势；无视觉反馈，蓝色拖尾由渲染层本地绘制） ----
  // 采集器发点（pointerRide → renderer，仅语音/打字态激活期间；渲染层据此显示蓝色拖尾）
  | { type: 'pointerRidePoint'; point: { x: number; y: number; t: number } }
  // 采集器停止：结束会话 + 结算未收笔的圈
  | { type: 'pointerRideStop' }
  // 收笔成功：renderer 手势识别 + 闭合粗检通过 → 主进程暂存轨迹（提问时裁图问答）
  | { type: 'strokeFinish'; points: Array<{ x: number; y: number }> }
  // 图片附件快照（打字卡 + 语音浮条共用；只含缩略图）
  | { type: 'attachments'; items: AttachmentView[] }
  // 实时截图兜底：临时隐藏覆盖层视觉，渲染层完成合成后回 ack
  | { type: 'captureMode'; on: boolean }
  // 预热帧采集：只隐藏 ball 态星芒，避免小星芒被截进圈选图（不影响胶囊/面板）
  | { type: 'warmCapture'; on: boolean }
  // 光标 UI 配置：enabled=替换系统光标；glowOnly=保留系统光标，只叠加音量辉光
  | { type: 'cursorConfig'; enabled: boolean; glowOnly: boolean }
  // ---- 语音播放（overlay 始终可见，WebAudio 在隐藏面板里会被冻结） ----
  | { type: 'audioSrc'; src: string }
  | { type: 'audioPcmStart'; id: string; sampleRate: number }
  | { type: 'audioPcm'; id: string; pcm: Uint8Array; sampleRate: number }
  | { type: 'audioPcmEnd'; id: string }
  | { type: 'audioStop' };

// 用户动作（适配器 → 主进程）
export interface UserAction {
  kind: 'click' | 'scroll' | 'input' | 'key' | 'dismiss';
  detail?: string;
}

// 页面上可交互的元素（供 Agent 理解当前界面）
export interface PageElement {
  text: string;
  tag: string;
  selector: string;
}

// 适配器统一接口（两个软件共用）
export interface Adapter {
  readonly app: 'chrome' | 'blender';
  connect(): Promise<void>;
  getContext(): Promise<AppContext>;
  locate(feature: Feature): Promise<Rect | null>;
  /** 按选择器定位（Agent 用） */
  locateBySelector?(selector: string): Promise<Rect | null>;
  /** 读取当前页面可交互元素（Agent 用） */
  getPageElements?(): Promise<PageElement[]>;
  onUserAction(cb: (e: UserAction) => void): void;
}
