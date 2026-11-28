// CursorMind 全局 `~` 键钩子（WH_KEYBOARD_LL），独立进程 + Win32 消息泵。
//
// 为什么不用 Electron 主进程或 Node 子进程装钩子（实测结论 2026-11-27）：
//   低级键盘钩子的回调要靠「装钩子的线程跑 Win32 消息循环」才能收到；
//   Electron 主进程里 koffi 注册的回调一次都不来；纯 Node 子进程没有 GetMessage 泵，
//   只有自己注入的事件会被同步回调，真实按键同样收不到。
//   所以用一个最小 C# 控制台程序：主线程 GetMessage 泵 + 钩子，stdout 逐行上报。
//
// 协议（stdout）：ready / fail / down / up
// 参数：CursorMindHook.exe <项目根目录>；项目根 .temp/accept-injected 存在时放行注入事件（自动化测试用）
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

internal static class Program
{
    private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

    [DllImport("user32.dll")]
    private static extern bool UnhookWindowsHookEx(IntPtr hhk);

    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG lpMsg);

    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessage(ref MSG lpMsg);

    [DllImport("user32.dll")]
    private static extern bool PostThreadMessage(uint idThread, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetModuleHandle(string lpModuleName);

    // ---- 自检用：进程内自己注入一次 ~，验证钩子链路是否通（--self-test）----
    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit, Size = 40)]
    private struct INPUT
    {
        [FieldOffset(0)] public uint type;
        [FieldOffset(8)] public KEYBDINPUT ki;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    private static void SelfInjectTilde()
    {
        try
        {
            INPUT[] a = new INPUT[2];
            a[0].type = 1; a[0].ki.wVk = 0xC0; a[0].ki.dwFlags = 0;
            a[1].type = 1; a[1].ki.wVk = 0xC0; a[1].ki.dwFlags = 2;
            uint n = SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
            Emit("selftest sent n=" + n);
        }
        catch (Exception e) { Emit("selftest error " + e.Message); }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public int ptX;
        public int ptY;
        public uint lPrivate;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KBDLLHOOKSTRUCT
    {
        public uint vkCode;
        public uint scanCode;
        public uint flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    private const int WH_KEYBOARD_LL = 13;
    private const int WM_KEYDOWN = 0x0100;
    private const int WM_KEYUP = 0x0101;
    private const int WM_SYSKEYDOWN = 0x0104;
    private const int WM_SYSKEYUP = 0x0105;
    private const int VK_OEM_3 = 0xC0; // `~
    private const uint WM_QUIT = 0x0012;
    private const uint LLKHF_INJECTED = 0x10;

    private static IntPtr _hook = IntPtr.Zero;
    private static LowLevelKeyboardProc _proc;
    private static bool _isDown;
    private static string _root = "";
    private static bool _acceptInjectedArg;
    private static bool _logAll;
    private static bool _selfTest;
    private static bool _persist;
    private static string _eventFile = "";
    private static string _markerFile = "";
    private static string _heartbeatFile = "";

    private static void Emit(string line)
    {
        try { Console.Out.WriteLine(line); Console.Out.Flush(); } catch { /* 父进程已退出 */ }
        if (_eventFile.Length > 0)
        {
            try { File.AppendAllText(_eventFile, line + "\n"); } catch { /* 事件文件不可写 */ }
        }
    }

    private static bool AcceptInjected()
    {
        if (_acceptInjectedArg) return true;
        try { return _root.Length > 0 && File.Exists(Path.Combine(_root, ".temp", "accept-injected")); }
        catch { return false; }
    }

    private static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        try
        {
            if (nCode >= 0)
            {
                int msg = (int)wParam;
                KBDLLHOOKSTRUCT info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
                if (_logAll)
                {
                    Emit("key vk=" + info.vkCode + " msg=" + msg + " flags=" + info.flags + " scan=" + info.scanCode);
                }
                if (info.vkCode == VK_OEM_3 && (AcceptInjected() || (info.flags & LLKHF_INJECTED) == 0))
                {
                    if (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN)
                    {
                        if (!_isDown) { _isDown = true; Emit("down"); }
                    }
                    else if (msg == WM_KEYUP || msg == WM_SYSKEYUP)
                    {
                        if (_isDown) { _isDown = false; Emit("up"); }
                    }
                    return new IntPtr(1); // 吞掉 ~（不输入到其它应用）
                }
            }
        }
        catch { /* 解码失败放行 */ }
        return CallNextHookEx(_hook, nCode, wParam, lParam);
    }

    private static int Main(string[] args)
    {
        _root = args.Length > 0 ? args[0] : Directory.GetCurrentDirectory();
        for (int i = 1; i < args.Length; i++)
        {
            if (args[i] == "--accept-injected") _acceptInjectedArg = true;
            else if (args[i] == "--log-all") _logAll = true;
            else if (args[i] == "--self-test") _selfTest = true;
            else if (args[i] == "--persist") _persist = true;
            else if (args[i] == "--event-file" && i + 1 < args.Length) _eventFile = args[++i];
            else if (args[i] == "--marker-file" && i + 1 < args.Length) _markerFile = args[++i];
            else if (args[i] == "--heartbeat-file" && i + 1 < args.Length) _heartbeatFile = args[++i];
        }
        _proc = HookCallback;
        uint tid = GetCurrentThreadId();
        _hook = SetWindowsHookEx(WH_KEYBOARD_LL, _proc, GetModuleHandle(null), 0);
        if (_hook == IntPtr.Zero)
        {
            Emit("fail");
            return 3;
        }
        Emit("ready");
        if (_markerFile.Length > 0)
        {
            try { File.WriteAllText(_markerFile, Process.GetCurrentProcess().Id.ToString()); } catch { /* 标记失败不影响钩子 */ }
        }

        if (_selfTest)
        {
            Thread st = new Thread(() =>
            {
                Thread.Sleep(700);
                Emit("selftest injecting");
                SelfInjectTilde();
            });
            st.IsBackground = true;
            st.Start();
        }

        // 心跳：主进程每 5s 刷新；20s 不刷新就退出，避免留下孤儿钩子。
        if (_heartbeatFile.Length > 0)
        {
            Thread hb = new Thread(() =>
            {
                while (true)
                {
                    Thread.Sleep(2000);
                    try
                    {
                        if (!File.Exists(_heartbeatFile))
                        {
                            PostThreadMessage(tid, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
                            return;
                        }
                        double age = (DateTime.Now - File.GetLastWriteTime(_heartbeatFile)).TotalSeconds;
                        if (age > 20)
                        {
                            PostThreadMessage(tid, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
                            return;
                        }
                    }
                    catch
                    {
                        PostThreadMessage(tid, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
                        return;
                    }
                }
            });
            hb.IsBackground = true;
            hb.Start();
        }

        // 父进程关掉 stdin → 退出。--persist 时由启动器/心跳负责回收。
        if (!_persist)
        {
            Thread reader = new Thread(() =>
            {
                try { while (Console.In.ReadLine() != null) { } } catch { }
                PostThreadMessage(tid, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
            });
            reader.IsBackground = true;
            reader.Start();
        }

        MSG msg;
        while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
        {
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
        UnhookWindowsHookEx(_hook);
        return 0;
    }
}
