/** One-shot X11 observation/action helper. Only bounded JSON on stdin/stdout; never logs content. */
export const X11_HELPER = String.raw`
import ctypes
import json
import sys

MAX_WINDOWS = 64
MAX_TEXT = 200


class XClassHint(ctypes.Structure):
    _fields_ = [("res_name", ctypes.c_void_p), ("res_class", ctypes.c_void_p)]


class XWindowAttributes(ctypes.Structure):
    _fields_ = [
        ("x", ctypes.c_int), ("y", ctypes.c_int), ("width", ctypes.c_int), ("height", ctypes.c_int),
        ("border_width", ctypes.c_int), ("depth", ctypes.c_int), ("visual", ctypes.c_void_p),
        ("root", ctypes.c_ulong), ("cls", ctypes.c_int), ("bit_gravity", ctypes.c_int),
        ("win_gravity", ctypes.c_int), ("backing_store", ctypes.c_int), ("backing_planes", ctypes.c_ulong),
        ("backing_pixel", ctypes.c_ulong), ("save_under", ctypes.c_int), ("colormap", ctypes.c_ulong),
        ("map_installed", ctypes.c_int), ("map_state", ctypes.c_int), ("all_event_masks", ctypes.c_long),
        ("your_event_mask", ctypes.c_long), ("do_not_propagate_mask", ctypes.c_long),
        ("override_redirect", ctypes.c_int), ("screen", ctypes.c_void_p),
    ]


def fail(reason):
    print(json.dumps({"ok": False, "reason": reason}, separators=(",", ":")))
    raise SystemExit(0)


def load():
    lib = ctypes.CDLL("libX11.so.6")
    lib.XOpenDisplay.argtypes = [ctypes.c_char_p]
    lib.XOpenDisplay.restype = ctypes.c_void_p
    lib.XCloseDisplay.argtypes = [ctypes.c_void_p]
    lib.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
    lib.XDefaultRootWindow.restype = ctypes.c_ulong
    lib.XQueryTree.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong),
                               ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)),
                               ctypes.POINTER(ctypes.c_uint)]
    lib.XQueryTree.restype = ctypes.c_int
    lib.XFree.argtypes = [ctypes.c_void_p]
    lib.XFetchName.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_char_p)]
    lib.XFetchName.restype = ctypes.c_int
    lib.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
    lib.XInternAtom.restype = ctypes.c_ulong
    lib.XGetWindowProperty.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long,
                                       ctypes.c_int, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong),
                                       ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_ulong),
                                       ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.POINTER(ctypes.c_ubyte))]
    lib.XGetWindowProperty.restype = ctypes.c_int
    lib.XGetClassHint.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(XClassHint)]
    lib.XGetClassHint.restype = ctypes.c_int
    lib.XGetWindowAttributes.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(XWindowAttributes)]
    lib.XGetWindowAttributes.restype = ctypes.c_int
    lib.XGetInputFocus.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int)]
    lib.XGetInputFocus.restype = ctypes.c_int
    lib.XSetInputFocus.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
    lib.XRaiseWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    lib.XTranslateCoordinates.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int,
                                           ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
                                           ctypes.POINTER(ctypes.c_ulong)]
    lib.XTranslateCoordinates.restype = ctypes.c_int
    lib.XStringToKeysym.argtypes = [ctypes.c_char_p]
    lib.XStringToKeysym.restype = ctypes.c_ulong
    lib.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    lib.XKeysymToKeycode.restype = ctypes.c_ubyte
    lib.XkbKeycodeToKeysym.argtypes = [ctypes.c_void_p, ctypes.c_ubyte, ctypes.c_int, ctypes.c_int]
    lib.XkbKeycodeToKeysym.restype = ctypes.c_ulong
    lib.XFlush.argtypes = [ctypes.c_void_p]
    lib.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
    lib.XDefaultScreen.argtypes = [ctypes.c_void_p]
    lib.XDefaultScreen.restype = ctypes.c_int
    lib.XKeysymToKeycode.restype = ctypes.c_ubyte
    xtst = ctypes.CDLL("libXtst.so.6")
    xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
    xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
    xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
    return lib, xtst


def title_of(lib, window):
    atom_name = lib.XInternAtom(display, b"_NET_WM_NAME", 0)
    atom_utf8 = lib.XInternAtom(display, b"UTF8_STRING", 0)
    actual_type = ctypes.c_ulong(0)
    actual_format = ctypes.c_int(0)
    nitems = ctypes.c_ulong(0)
    bytes_after = ctypes.c_ulong(0)
    prop = ctypes.POINTER(ctypes.c_ubyte)()
    status = lib.XGetWindowProperty(display, window, atom_name, 0, 64, 0, atom_utf8,
                                    ctypes.byref(actual_type), ctypes.byref(actual_format), ctypes.byref(nitems),
                                    ctypes.byref(bytes_after), ctypes.byref(prop))
    if status == 0 and prop and actual_format.value == 8 and 0 < nitems.value <= 512:
        try:
            value = bytes(prop[:nitems.value]).decode("utf-8", "replace")
            if value:
                return value[:160]
        finally:
            lib.XFree(ctypes.cast(prop, ctypes.c_void_p))
    raw = ctypes.c_char_p()
    if lib.XFetchName(display, window, ctypes.byref(raw)) and raw.value is not None:
        return raw.value.decode("utf-8", "replace")[:160]
    return ""


def class_of(lib, window):
    hint = XClassHint()
    if lib.XGetClassHint(display, window, ctypes.byref(hint)):
        name = ctypes.string_at(hint.res_name).decode("utf-8", "replace")[:80] if hint.res_name else ""
        cls = ctypes.string_at(hint.res_class).decode("utf-8", "replace")[:80] if hint.res_class else ""
        if hint.res_name: lib.XFree(hint.res_name)
        if hint.res_class: lib.XFree(hint.res_class)
        return name, cls
    return "", ""


def pid_of(lib, window):
    atom_pid = lib.XInternAtom(display, b"_NET_WM_PID", 0)
    atom_cardinal = lib.XInternAtom(display, b"CARDINAL", 0)
    actual_type = ctypes.c_ulong(0)
    actual_format = ctypes.c_int(0)
    nitems = ctypes.c_ulong(0)
    bytes_after = ctypes.c_ulong(0)
    prop = ctypes.POINTER(ctypes.c_ubyte)()
    status = lib.XGetWindowProperty(display, window, atom_pid, 0, 1, 0, atom_cardinal,
                                    ctypes.byref(actual_type), ctypes.byref(actual_format), ctypes.byref(nitems),
                                    ctypes.byref(bytes_after), ctypes.byref(prop))
    if status == 0 and prop and actual_format.value == 32 and nitems.value >= 1:
        try:
            value = int(ctypes.cast(prop, ctypes.POINTER(ctypes.c_ulong))[0])
            if 0 < value <= 0x7fffffff:
                return value
        finally:
            lib.XFree(ctypes.cast(prop, ctypes.c_void_p))
    return None


def info(lib, window, root):
    attrs = XWindowAttributes()
    if not lib.XGetWindowAttributes(display, window, ctypes.byref(attrs)):
        return None
    if attrs.map_state != 2:
        return None
    title = title_of(lib, window)
    if not title:
        return None
    name, cls = class_of(lib, window)
    dest_x = ctypes.c_int(0)
    dest_y = ctypes.c_int(0)
    child = ctypes.c_ulong(0)
    lib.XTranslateCoordinates(display, window, root, 0, 0, ctypes.byref(dest_x), ctypes.byref(dest_y), ctypes.byref(child))
    focus = ctypes.c_ulong(0)
    revert = ctypes.c_int(0)
    lib.XGetInputFocus(display, ctypes.byref(focus), ctypes.byref(revert))
    return {"id": str(window), "title": title, "className": cls or name, "pid": pid_of(lib, window),
            "focused": focus.value == window, "x": dest_x.value, "y": dest_y.value, "width": attrs.width, "height": attrs.height}


def find(lib, window_id, expected_title, expected_class):
    if not isinstance(window_id, str) or not window_id.isdigit() or len(window_id) > 20:
        return None, "invalid_window"
    window = int(window_id)
    if window <= 0 or window > 0xFFFFFFFF:
        return None, "invalid_window"
    current = info(lib, window, root)
    if current is None:
        return None, "window_missing"
    if current["title"] != expected_title or (expected_class and current["className"] != expected_class):
        return None, "target_changed"
    return window, None


def focused(lib, window):
    focus = ctypes.c_ulong(0)
    revert = ctypes.c_int(0)
    lib.XGetInputFocus(display, ctypes.byref(focus), ctypes.byref(revert))
    return focus.value == window


request = json.loads(sys.stdin.read(32768))
if not isinstance(request, dict) or request.get("version") != 1:
    fail("invalid_request")
lib, xtst = load()
display = lib.XOpenDisplay(None)
if not display:
    fail("display_unavailable")
root = lib.XDefaultRootWindow(display)
action = request.get("action")
try:
    if action == "list":
        root_ret = ctypes.c_ulong(0)
        parent_ret = ctypes.c_ulong(0)
        children = ctypes.POINTER(ctypes.c_ulong)()
        count = ctypes.c_uint(0)
        if not lib.XQueryTree(display, root, ctypes.byref(root_ret), ctypes.byref(parent_ret), ctypes.byref(children), ctypes.byref(count)):
            fail("query_failed")
        windows = []
        try:
            for index in range(min(count.value, 512)):
                current = info(lib, children[index], root)
                if current is not None:
                    windows.append(current)
                    if len(windows) >= MAX_WINDOWS:
                        break
        finally:
            if children:
                lib.XFree(children)
        print(json.dumps({"ok": True, "windows": windows}, separators=(",", ":")))
    elif action == "inspect":
        window, error = find(lib, request.get("windowId"), request.get("expectedTitle"), request.get("expectedClass", ""))
        if error is not None:
            fail(error)
        current = info(lib, window, root)
        if current is None:
            fail("window_missing")
        print(json.dumps({"ok": True, "window": current}, separators=(",", ":")))
    elif action == "focus":
        window, error = find(lib, request.get("windowId"), request.get("expectedTitle"), request.get("expectedClass", ""))
        if error is not None:
            fail(error)
        lib.XRaiseWindow(display, window)
        lib.XSetInputFocus(display, window, 2, 0)
        lib.XSync(display, 0)
        again, error = find(lib, request.get("windowId"), request.get("expectedTitle"), request.get("expectedClass", ""))
        if error is not None:
            fail(error)
        if again != window:
            fail("target_changed")
        current = info(lib, window, root)
        if current is None:
            fail("window_missing")
        was_focused = focused(lib, window)
        if not was_focused:
            fail("focus_drift")
        print(json.dumps({"ok": True, "window": current, "focused": was_focused}, separators=(",", ":")))
    elif action == "click":
        window, error = find(lib, request.get("windowId"), request.get("expectedTitle"), request.get("expectedClass", ""))
        if error is not None:
            fail(error)
        if not focused(lib, window):
            fail("focus_drift")
        again, error = find(lib, request.get("windowId"), request.get("expectedTitle"), request.get("expectedClass", ""))
        if error is not None:
            fail(error)
        current = info(lib, again, root)
        x = request.get("x")
        y = request.get("y")
        if not isinstance(x, int) or not isinstance(y, int) or current is None or x < 0 or y < 0 or x >= current["width"] or y >= current["height"]:
            fail("invalid_position")
        dest_x = ctypes.c_int(0)
        dest_y = ctypes.c_int(0)
        child = ctypes.c_ulong(0)
        lib.XTranslateCoordinates(display, window, root, x, y, ctypes.byref(dest_x), ctypes.byref(dest_y), ctypes.byref(child))
        screen = lib.XDefaultScreen(display)
        xtst.XTestFakeMotionEvent(display, screen, dest_x.value, dest_y.value, 0)
        xtst.XTestFakeButtonEvent(display, 1, 1, 0)
        xtst.XTestFakeButtonEvent(display, 1, 0, 0)
        lib.XSync(display, 0)
        after = info(lib, window, root)
        if after is None:
            fail("window_missing")
        print(json.dumps({"ok": True, "window": after, "focused": focused(lib, window)}, separators=(",", ":")))
    elif action == "type":
        window, error = find(lib, request.get("windowId"), request.get("expectedTitle"), request.get("expectedClass", ""))
        if error is not None:
            fail(error)
        if not focused(lib, window):
            fail("focus_drift")
        again, error = find(lib, request.get("windowId"), request.get("expectedTitle"), request.get("expectedClass", ""))
        if error is not None:
            fail(error)
        window = again
        text = request.get("text")
        if not isinstance(text, str) or not (1 <= len(text) <= MAX_TEXT) or any(ord(ch) < 32 or ord(ch) > 126 for ch in text):
            fail("invalid_text")
        shift_code = lib.XKeysymToKeycode(display, lib.XStringToKeysym(b"Shift_L"))
        for character in text:
            keysym = ord(character)
            code = lib.XKeysymToKeycode(display, keysym)
            if code == 0:
                fail("unsupported_character")
            shift = 0
            if lib.XkbKeycodeToKeysym(display, code, 0, 0) != keysym:
                if lib.XkbKeycodeToKeysym(display, code, 0, 1) == keysym:
                    shift = shift_code
                else:
                    fail("unsupported_character")
            if shift:
                xtst.XTestFakeKeyEvent(display, shift, 1, 0)
            xtst.XTestFakeKeyEvent(display, code, 1, 0)
            xtst.XTestFakeKeyEvent(display, code, 0, 0)
            if shift:
                xtst.XTestFakeKeyEvent(display, shift, 0, 0)
        lib.XSync(display, 0)
        after = info(lib, window, root)
        if after is None:
            fail("window_missing")
        print(json.dumps({"ok": True, "window": after, "focused": focused(lib, window)}, separators=(",", ":")))
    else:
        fail("unsupported_action")
finally:
    lib.XCloseDisplay(display)
`;
