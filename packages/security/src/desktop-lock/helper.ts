export const DESKTOP_LOCK_HELPER = String.raw`
const {Gio, GLib, GioUnix} = imports.gi;
const loop = new GLib.MainLoop(null, false);
const service = 'org.freedesktop.login1';
const root = '/org/freedesktop/login1';
const properties = 'org.freedesktop.DBus.Properties';
const manager = 'org.freedesktop.login1.Manager';
const sessionInterface = 'org.freedesktop.login1.Session';
const flags = Gio.DBusCallFlags.NO_AUTO_START;
let connection = null;
let owner = null;
let stopped = false;
let generation = 0;
let busy = false;
let sessionPath = null;
let seatPath = null;
const subscriptions = [];
const pending = new Set();

function send(value) {
    if (stopped) return;
    value.observedAt ??= Date.now();
    const line = JSON.stringify(value);
    if (line.length > 32768) throw new Error('size');
    print(line);
}

function stop() {
    if (stopped) return;
    stopped = true;
    for (const cancellable of pending) cancellable.cancel();
    if (connection !== null) {
        for (const id of subscriptions) connection.signal_unsubscribe(id);
        connection.close(null, null);
    }
    loop.quit();
}

function fail(error) {
    if (stopped) return;
    const missingSession = error instanceof GLib.Error &&
        Gio.DBusError.get_remote_error(error) === 'org.freedesktop.login1.NoSessionForPID';
    try { send({kind: 'failed', reason: missingSession ? 'session_unavailable' : undefined}); } finally { stop(); }
}

function call(destination, path, iface, method, parameters, replyType) {
    return new Promise((resolve, reject) => {
        const cancel = new Gio.Cancellable();
        pending.add(cancel);
        connection.call(destination, path, iface, method, parameters,
            new GLib.VariantType(replyType), flags, 1500, cancel, (source, result) => {
                pending.delete(cancel);
                try { resolve(source.call_finish(result)); } catch (error) { reject(error); }
            });
    });
}

function typed(value) {
    if (value.get_size() > 2048) throw new Error('size');
    return {signature: value.get_type_string(), value: value.deep_unpack()};
}

async function get(path, iface, name) {
    const reply = await call(owner, path, properties, 'Get',
        new GLib.Variant('(ss)', [iface, name]), '(v)');
    return typed(reply.get_child_value(0).get_variant());
}

async function readProperties(path, iface, names) {
    const values = await Promise.all(names.map(name => get(path, iface, name)));
    const result = Object.create(null);
    names.forEach((name, index) => { result[name] = values[index]; });
    return result;
}

async function snapshot(pid) {
    if (stopped || busy) return;
    busy = true;
    const current = generation;
    const observedAt = Date.now();
    try {
        const reply = await call(owner, root, manager, 'GetSessionByPID',
            new GLib.Variant('(u)', [pid]), '(o)');
        const path = reply.deep_unpack()[0];
        if (!/^\/org\/freedesktop\/login1\/session\/[A-Za-z0-9_]+$/.test(path)) throw new Error('path');
        if (sessionPath !== null && sessionPath !== path) throw new Error('identity');
        sessionPath = path;
        const [session, system] = await Promise.all([
            readProperties(path, sessionInterface,
                ['Id', 'User', 'Seat', 'Type', 'Class', 'Active', 'State', 'Remote', 'LockedHint']),
            readProperties(root, manager, ['PreparingForSleep', 'PreparingForShutdown']),
        ]);
        const seat = session.Seat;
        if (seat.signature !== '(so)' || !Array.isArray(seat.value) ||
            !/^\/org\/freedesktop\/login1\/seat\/[A-Za-z0-9_]+$/.test(seat.value[1])) throw new Error('seat');
        if (seatPath !== null && seatPath !== seat.value[1]) throw new Error('identity');
        seatPath = seat.value[1];
        const activeSession = await get(seatPath, 'org.freedesktop.login1.Seat', 'ActiveSession');
        if (!stopped && current === generation) send({kind: 'snapshot', generation: current, observedAt,
            path, session, system, activeSession});
    } catch (error) {
        fail(error);
    } finally {
        busy = false;
    }
}

function event(path, iface, member, parameters) {
    if (stopped) return;
    if (sessionPath !== null && path !== sessionPath && path !== seatPath && path !== root) return;
    if (parameters.get_size() > 16384) throw new Error('size');
    generation++;
    const result = {kind: 'event', generation, path, interface: iface,
        member, signature: parameters.get_type_string()};
    if (iface === properties && member === 'PropertiesChanged' && result.signature === '(sa{sv}as)') {
        result.target = parameters.get_child_value(0).get_string()[0];
        result.changed = Object.create(null);
        const dictionary = parameters.get_child_value(1);
        if (dictionary.n_children() > 32) throw new Error('size');
        for (let i = 0; i < dictionary.n_children(); i++) {
            const entry = dictionary.get_child_value(i);
            const key = entry.get_child_value(0).get_string()[0];
            if (Object.hasOwn(result.changed, key)) throw new Error('duplicate');
            result.changed[key] = typed(entry.get_child_value(1).get_variant());
        }
        result.invalidated = parameters.get_child_value(2).deep_unpack();
    } else {
        result.value = parameters.deep_unpack();
    }
    send(result);
}

async function start(pid) {
    connection = Gio.DBusConnection.new_for_address_sync(
        'unix:path=/run/dbus/system_bus_socket',
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        null, null);
    connection.set_exit_on_close(false);
    connection.connect('closed', fail);
    const bus = 'org.freedesktop.DBus';
    const busPath = '/org/freedesktop/DBus';
    subscriptions.push(connection.signal_subscribe(bus, bus, 'NameOwnerChanged', busPath,
        service, Gio.DBusSignalFlags.NO_MATCH_RULE, fail));
    const ownershipMatch = "type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='org.freedesktop.login1'";
    await call(bus, busPath, bus, 'AddMatch', new GLib.Variant('(s)', [ownershipMatch]), '()');
    if (stopped) return;
    const reply = await call(bus, busPath, bus, 'GetNameOwner', new GLib.Variant('(s)', [service]), '(s)');
    owner = reply.deep_unpack()[0];
    if (!/^:[0-9]+\.[0-9]+$/.test(owner) || stopped) throw new Error('owner');
    subscriptions.push(connection.signal_subscribe(owner, null, null, null, null,
        Gio.DBusSignalFlags.NO_MATCH_RULE, (_connection, sender, path, iface, member, parameters) => {
            try {
                if (sender !== owner) throw new Error('sender');
                event(path, iface, member, parameters);
            } catch (error) { fail(); }
        }));
    const signalMatch = "type='signal',sender='" + owner + "',path_namespace='/org/freedesktop/login1'";
    await call(bus, busPath, bus, 'AddMatch', new GLib.Variant('(s)', [signalMatch]), '()');
    if (stopped) return;
    send({kind: 'ready'});
    snapshot(pid);
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
        if (stopped) return GLib.SOURCE_REMOVE;
        snapshot(pid);
        return GLib.SOURCE_CONTINUE;
    });
}

try {
    const input = new Gio.DataInputStream({base_stream: new GioUnix.InputStream({fd: 0, close_fd: false})});
    const bytes = input.read_bytes(128, null).get_data();
    const request = JSON.parse(new TextDecoder().decode(bytes));
    if (Object.keys(request).length !== 1 || !Number.isInteger(request.pid) || request.pid < 1 || request.pid > 2147483647) throw new Error('request');
    start(request.pid).catch(fail);
    if (!stopped) loop.run();
} catch (error) { fail(); }
`;
