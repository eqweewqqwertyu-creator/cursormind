using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

// 灵标本地轻量 helper：LVM 桌面图标 + 前台窗口信息。
// 纯 Win32/UIA，无模型、无网络、无 torch；只在本机按需工作。
// 协议：stdin 一行一个命令（ping / foreground / desktop-icons），stdout 一行一个 JSON。
internal static class Program
{
    private const uint LVM_GETITEMCOUNT = 0x1004;
    private const uint LVM_GETITEMTEXTW = 0x1073;
    private const uint LVM_GETITEMRECT = 0x100E;
    private const uint LVIF_TEXT = 0x0001;
    private const int LVIR_BOUNDS = 0;
    private const uint SMTO_BLOCK = 0x0001;
    private const uint SMTO_ABORTIFHUNG = 0x0002;
    private const uint PROCESS_VM_OPERATION = 0x0008;
    private const uint PROCESS_VM_READ = 0x0010;
    private const uint PROCESS_VM_WRITE = 0x0020;
    private const uint PROCESS_QUERY_INFORMATION = 0x0400;
    private const uint MEM_COMMIT = 0x1000;
    private const uint MEM_RESERVE = 0x2000;
    private const uint PAGE_READWRITE = 0x04;
    private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
    private const int DWMWA_CLOAKED = 14;

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct LVITEM
    {
        public uint mask;
        public int iItem;
        public int iSubItem;
        public uint state;
        public uint stateMask;
        public IntPtr pszText;
        public int cchTextMax;
        public int iImage;
        public IntPtr lParam;
        public int iIndent;
        public int iGroupId;
        public uint cColumns;
        public IntPtr puColumns;
        public IntPtr piColFmt;
        public int iGroup;
    }

    [DllImport("kernel32.dll")] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] private static extern IntPtr VirtualAllocEx(IntPtr h, IntPtr addr, uint size, uint type, uint protect);
    [DllImport("kernel32.dll")] private static extern bool VirtualFreeEx(IntPtr h, IntPtr addr, uint size, uint type);
    [DllImport("kernel32.dll")] private static extern bool WriteProcessMemory(IntPtr h, IntPtr addr, byte[] buf, uint size, out IntPtr written);
    [DllImport("kernel32.dll")] private static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, uint size, out IntPtr read);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr h);
    [DllImport("user32.dll")] private static extern IntPtr GetShellWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr FindWindow(string cls, string win);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string win);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] private static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr hWnd, ref POINT p);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT rect, int size);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int val, int size);

    [STAThread]
    private static void Main()
    {
        try
        {
            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);
        }
        catch { /* 忽略 */ }
        try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch { /* PerMonitorV2 失败不阻断 */ }

        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            string cmd = line.Trim().ToLowerInvariant();
            if (cmd.Length == 0) continue;
            string response;
            try
            {
                if (cmd == "ping") response = "{\"ok\":true,\"dpiAware\":true}";
                else if (cmd == "foreground") response = ForegroundJson();
                else if (cmd == "desktop-icons") response = DesktopIconsJson();
                else if (cmd.StartsWith("uia"))
                    response = "{\"ok\":false,\"error\":\"uia not implemented in P0\"}";
                else response = "{\"ok\":false,\"error\":\"unknown command\"}";
            }
            catch (Exception e)
            {
                response = "{\"ok\":false,\"error\":" + JsonStr(e.Message) + "}";
            }
            Console.Out.WriteLine(response);
            Console.Out.Flush();
        }
    }

    // ---------------- foreground ----------------

    private static string ForegroundJson()
    {
        IntPtr hwnd = GetForegroundWindow();
        if (hwnd == IntPtr.Zero) return "{\"ok\":false,\"error\":\"no foreground\"}";
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        string cls = ClassName(hwnd);
        string title = WindowText(hwnd);
        bool min = IsIconic(hwnd);
        bool visible = IsWindowVisible(hwnd);
        int cloaked = 0;
        try { DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out cloaked, sizeof(int)); } catch { }
        RECT r;
        int hr = DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out r, Marshal.SizeOf(typeof(RECT)));
        if (hr != 0) GetWindowRect(hwnd, out r);
        bool desktop = cls == "Progman" || cls == "WorkerW" || cls == "SHELLDLL_DefView" || cls == "SysListView32"
            || title == "Program Manager";
        return "{\"ok\":true" +
            ",\"hwnd\":" + hwnd.ToInt64() +
            ",\"pid\":" + pid +
            ",\"class\":" + JsonStr(cls) +
            ",\"title\":" + JsonStr(title) +
            ",\"isDesktop\":" + Bool(desktop) +
            ",\"minimized\":" + Bool(min) +
            ",\"visible\":" + Bool(visible) +
            ",\"cloaked\":" + cloaked +
            ",\"rect\":{\"left\":" + r.Left + ",\"top\":" + r.Top + ",\"right\":" + r.Right + ",\"bottom\":" + r.Bottom + "}}";
    }

    private static string ClassName(IntPtr hWnd)
    {
        var sb = new StringBuilder(256);
        GetClassName(hWnd, sb, sb.Capacity);
        return sb.ToString();
    }

    private static string WindowText(IntPtr hWnd)
    {
        var sb = new StringBuilder(512);
        GetWindowText(hWnd, sb, sb.Capacity);
        return sb.ToString();
    }

    // ---------------- desktop icons ----------------

    private static string DesktopIconsJson()
    {
        IntPtr lv = FindDesktopListView();
        if (lv == IntPtr.Zero) return "{\"ok\":false,\"error\":\"desktop listview not found\"}";
        int count = (int)SendCount(lv, LVM_GETITEMCOUNT, 0);
        if (count <= 0) return "{\"ok\":true,\"count\":0,\"items\":[]}";

        uint pid;
        GetWindowThreadProcessId(lv, out pid);
        IntPtr hp = OpenProcess(PROCESS_VM_OPERATION | PROCESS_VM_READ | PROCESS_VM_WRITE | PROCESS_QUERY_INFORMATION, false, pid);
        if (hp == IntPtr.Zero) return "{\"ok\":false,\"error\":\"OpenProcess failed\"}";

        int itemSize = Marshal.SizeOf(typeof(LVITEM));
        int rectSize = Marshal.SizeOf(typeof(RECT));
        const int textChars = 260;
        int textBytes = textChars * 2;
        IntPtr remote = VirtualAllocEx(hp, IntPtr.Zero, (uint)(itemSize + rectSize + textBytes + 64), MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
        if (remote == IntPtr.Zero) { CloseHandle(hp); return "{\"ok\":false,\"error\":\"VirtualAllocEx failed\"}"; }
        IntPtr remoteItem = remote;
        IntPtr remoteRect = new IntPtr(remote.ToInt64() + itemSize);
        IntPtr remoteText = new IntPtr(remote.ToInt64() + itemSize + rectSize);

        var items = new List<string>();
        int max = Math.Min(count, 300);
        try
        {
            for (int i = 0; i < max; i++)
            {
                var li = new LVITEM
                {
                    mask = LVIF_TEXT,
                    iItem = i,
                    iSubItem = 0,
                    pszText = remoteText,
                    cchTextMax = textChars,
                };
                WriteStruct(hp, remoteItem, li);

                // 先清零文本缓冲区，防止上一项残留尾部
                byte[] zero = new byte[textBytes];
                IntPtr written;
                WriteProcessMemory(hp, remoteText, zero, (uint)textBytes, out written);

                long n = SendResult(lv, LVM_GETITEMTEXTW, new IntPtr(i), remoteItem);
                int chars = n > 0 ? (int)Math.Min(n, textChars) : 0;
                string name = "";
                if (chars > 0)
                {
                    byte[] tb = new byte[chars * 2];
                    IntPtr read;
                    ReadProcessMemory(hp, remoteText, tb, (uint)tb.Length, out read);
                    name = Encoding.Unicode.GetString(tb);
                }

                var r = new RECT { Left = LVIR_BOUNDS, Top = 0 };
                WriteStruct(hp, remoteRect, r);
                SendResult(lv, LVM_GETITEMRECT, new IntPtr(i), remoteRect);
                byte[] rb = new byte[rectSize];
                IntPtr rd;
                ReadProcessMemory(hp, remoteRect, rb, (uint)rb.Length, out rd);
                r = BytesToStruct<RECT>(rb);

                var p1 = new POINT { X = r.Left, Y = r.Top };
                var p2 = new POINT { X = r.Right, Y = r.Bottom };
                ClientToScreen(lv, ref p1);
                ClientToScreen(lv, ref p2);

                items.Add("{\"name\":" + JsonStr(name) +
                    ",\"x\":" + p1.X + ",\"y\":" + p1.Y +
                    ",\"w\":" + Math.Max(0, p2.X - p1.X) + ",\"h\":" + Math.Max(0, p2.Y - p1.Y) + "}");
            }
        }
        finally
        {
            VirtualFreeEx(hp, remote, 0, 0x8000);
            CloseHandle(hp);
        }
        return "{\"ok\":true,\"count\":" + count + ",\"items\":[" + string.Join(",", items.ToArray()) + "]}";
    }

    private static IntPtr FindDesktopListView()
    {
        // 1) UIA 找 Progman 下的 SysListView32（比 Win32 父子链更稳）
        try
        {
            var root = AutomationElement.RootElement;
            var prog = root.FindFirst(TreeScope.Children,
                new PropertyCondition(AutomationElement.ClassNameProperty, "Progman"));
            if (prog != null)
            {
                var lvEl = prog.FindFirst(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ClassNameProperty, "SysListView32"));
                if (lvEl != null)
                {
                    IntPtr h = new IntPtr(lvEl.Current.NativeWindowHandle);
                    if (h != IntPtr.Zero && SendCount(h, LVM_GETITEMCOUNT, 0) > 0) return h;
                }
            }
        }
        catch { /* 回退 Win32 */ }

        // 2) Win32 父子链：ShellWindow / Progman / WorkerW
        IntPtr shell = GetShellWindow();
        IntPtr lv = FindListViewUnder(shell);
        if (lv != IntPtr.Zero && SendCount(lv, LVM_GETITEMCOUNT, 0) > 0) return lv;

        IntPtr progWin = FindWindow("Progman", null);
        lv = FindListViewUnder(progWin);
        if (lv != IntPtr.Zero && SendCount(lv, LVM_GETITEMCOUNT, 0) > 0) return lv;

        IntPtr worker = IntPtr.Zero;
        while ((worker = FindWindowEx(IntPtr.Zero, worker, "WorkerW", null)) != IntPtr.Zero)
        {
            lv = FindListViewUnder(worker);
            if (lv != IntPtr.Zero && SendCount(lv, LVM_GETITEMCOUNT, 0) > 0) return lv;
        }
        return IntPtr.Zero;
    }

    private static IntPtr FindListViewUnder(IntPtr parent)
    {
        if (parent == IntPtr.Zero) return IntPtr.Zero;
        IntPtr def = FindWindowEx(parent, IntPtr.Zero, "SHELLDLL_DefView", null);
        if (def == IntPtr.Zero) def = FindWindowEx(parent, IntPtr.Zero, "WorkerW", null);
        if (def == IntPtr.Zero) return IntPtr.Zero;
        IntPtr lv = FindWindowEx(def, IntPtr.Zero, "SysListView32", null);
        if (lv == IntPtr.Zero) def = FindWindowEx(def, IntPtr.Zero, "SHELLDLL_DefView", null);
        if (lv == IntPtr.Zero && def != IntPtr.Zero) lv = FindWindowEx(def, IntPtr.Zero, "SysListView32", null);
        return lv;
    }

    private static long SendCount(IntPtr hWnd, uint msg, int wParam)
    {
        return SendResult(hWnd, msg, new IntPtr(wParam), IntPtr.Zero);
    }

    private static long SendResult(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        IntPtr result;
        IntPtr ok = SendMessageTimeout(hWnd, msg, wParam, lParam, SMTO_BLOCK | SMTO_ABORTIFHUNG, 250, out result);
        return ok == IntPtr.Zero ? 0 : result.ToInt64();
    }

    private static void WriteStruct<T>(IntPtr process, IntPtr addr, T value)
    {
        int size = Marshal.SizeOf(typeof(T));
        byte[] buf = new byte[size];
        IntPtr local = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(value, local, false);
            Marshal.Copy(local, buf, 0, size);
        }
        finally
        {
            Marshal.FreeHGlobal(local);
        }
        IntPtr written;
        WriteProcessMemory(process, addr, buf, (uint)buf.Length, out written);
    }

    private static T BytesToStruct<T>(byte[] buf)
    {
        int size = Marshal.SizeOf(typeof(T));
        IntPtr local = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.Copy(buf, 0, local, size);
            return (T)Marshal.PtrToStructure(local, typeof(T));
        }
        finally
        {
            Marshal.FreeHGlobal(local);
        }
    }

    private static string Bool(bool b) { return b ? "true" : "false"; }

    private static string JsonStr(string s)
    {
        if (s == null) return "null";
        var sb = new StringBuilder(s.Length + 8);
        sb.Append('"');
        foreach (char c in s)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.Append("\\u" + ((int)c).ToString("x4"));
                    else sb.Append(c);
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }
}
