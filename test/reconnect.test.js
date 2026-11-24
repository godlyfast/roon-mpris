"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, rm } = require("node:fs/promises");
const { createRequire } = require("node:module");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { WebSocketServer } = createRequire(require.resolve("node-roon-api"))("ws");

// Replace only UDP I/O. The bridge still consumes announcements through the SDK
// and uses real WebSocket connections, zone subscriptions and D-Bus players.
const bridgeWithControlledDiscovery = `
    const { EventEmitter } = require("node:events");
    const path = require.resolve("node-roon-api/sood.js");
    require(path);
    const discovery = Object.assign(new EventEmitter(), {
        start: ready => ready(), query() {}, stop() {}
    });
    require.cache[path].exports = () => discovery;
    process.on("message", msg => discovery.emit("message", msg));
    require("./index.js");
`;

async function until(check, message) {
    const deadline = performance.now() + 3000;
    do {
        if (check()) return;
        await delay(50);
    } while (performance.now() < deadline);
    assert.fail(message);
}

async function stop(child) {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
}

test("republishes the Roon player after a failed WebSocket handshake", async t => {
    const home = await mkdtemp(join(tmpdir(), "roon-mpris-test-"));
    const bus = spawn("dbus-daemon", ["--session", "--nofork", "--print-address=1"], {
        stdio: ["ignore", "pipe", "inherit"]
    });
    let bridge;
    let server;
    t.after(async () => {
        await stop(bridge);
        if (server) {
            for (const socket of server.clients) socket.terminate();
            await new Promise(resolve => server.close(resolve));
        }
        await stop(bus);
        await rm(home, { recursive: true, force: true });
    });
    const lines = createInterface({ input: bus.stdout });
    const [address] = await Promise.race([
        once(lines, "line"),
        once(bus, "exit").then(([code]) => assert.fail(`Private D-Bus exited: ${code}`))
    ]);
    lines.close();
    const env = { ...process.env, HOME: home, DBUS_SESSION_BUS_ADDRESS: address };

    const core = { core_id: "fixture-core", display_name: "Fixture Roon Core", display_version: "1" };
    const transport = "com.roonlabs.transport:2";
    let offline = false;
    let rejectedAttempts = 0;
    let title = "Before outage";
    server = new WebSocketServer({
        host: "127.0.0.1", port: 0, path: "/api",
        verifyClient(_info, done) {
            if (offline) rejectedAttempts++;
            done(!offline, 503);
        }
    });
    await once(server, "listening");
    server.on("connection", socket => socket.on("message", raw => {
        const message = raw.toString();
        const request = /^MOO\/1 REQUEST (.+)\n/.exec(message)[1];
        const requestId = /^Request-Id: (\d+)$/m.exec(message)[1];
        const replies = {
            "com.roonlabs.registry:1/info": ["COMPLETE Success", core],
            "com.roonlabs.registry:1/register": ["CONTINUE Registered", {
                ...core, token: "fixture-token", provided_services: [transport]
            }],
            [`${transport}/subscribe_zones`]: ["CONTINUE Subscribed", { zones: [{
                zone_id: "fixture_zone", display_name: "Test Zone", state: "playing",
                is_next_allowed: true, is_previous_allowed: true, is_pause_allowed: true, is_seek_allowed: true,
                now_playing: { image_key: "fixture-art", three_line: { line1: title, line2: "Artist", line3: "Album" } }
            }] }]
        };
        assert.ok(replies[request], `Unexpected Roon API request: ${request}`);
        const [status, payload] = replies[request];
        const body = JSON.stringify(payload);
        socket.send(Buffer.from(`MOO/1 ${status}\nRequest-Id: ${requestId}\nContent-Type: application/json\nContent-Length: ${Buffer.byteLength(body)}\n\n${body}`));
    }));

    bridge = spawn(process.execPath, ["--no-deprecation", "-e", bridgeWithControlledDiscovery], {
        cwd: join(__dirname, ".."), env, stdio: ["ignore", "ignore", "inherit", "ipc"]
    });
    function announceCore() {
        assert.ok(bridge.connected, "Bridge exited during recovery");
        bridge.send({ from: { ip: "127.0.0.1" }, props: {
            service_id: "00720724-5143-4a9b-abac-0e50cba674bb",
            unique_id: core.core_id, http_port: server.address().port
        } });
    }
    function playback() {
        const result = spawnSync("playerctl", ["-p", "roon_Test_Zone", "metadata", "--format", "{{status}}: {{title}}"], {
            env, encoding: "utf8", timeout: 1000
        });
        if (result.error) throw result.error;
        return result.status === 0 ? result.stdout.trim() : null;
    }

    await until(() => {
        announceCore();
        return playback() === "Playing: Before outage";
    }, "Initial Roon player was not published");

    offline = true;
    for (const socket of server.clients) socket.terminate();
    await until(() => playback() === null, "Roon player remained visible after the Core disconnected");
    await until(() => {
        announceCore();
        return rejectedAttempts > 0;
    }, "Fixture did not reject a reconnection before WebSocket open");

    offline = false;
    title = "After outage";
    await until(() => {
        announceCore();
        return playback() === "Playing: After outage";
    }, "Roon player was not republished after the Core became reachable again");
});
