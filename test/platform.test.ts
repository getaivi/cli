// What differs by platform: the LAN address in the pairing link, the
// config directory, and the Windows control pipe's private name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pickLanAddress } from "../src/server.ts";
import { configDir, pipeId } from "../src/config.ts";

const v4 = (address: string, internal = false) => ({ address, family: "IPv4" as const, internal, netmask: "255.255.255.0", mac: "00:00:00:00:00:00", cidr: null });

test("the pairing link uses the real adapter, not WSL, Hyper-V, VPN or VM adapters listed first", () => {
  // As Windows lists them: virtual switches before the Wi-Fi.
  assert.equal(pickLanAddress({
    "Loopback Pseudo-Interface 1": [v4("127.0.0.1", true)],
    "vEthernet (WSL)": [v4("172.25.48.1")],
    "vEthernet (Default Switch)": [v4("172.31.0.1")],
    "VirtualBox Host-Only Network": [v4("192.168.56.1")],
    "Wi-Fi": [v4("192.168.1.30")],
  }), "192.168.1.30");
  // macOS: en0 first, as before; a tunnel or the sharing bridge never wins.
  assert.equal(pickLanAddress({ lo0: [v4("127.0.0.1", true)], en0: [v4("192.168.1.30")], utun4: [v4("10.8.0.2")], bridge100: [v4("192.168.2.1")] }), "192.168.1.30");
  assert.equal(pickLanAddress({ utun4: [v4("10.8.0.2")], en0: [v4("192.168.1.30")] }), "192.168.1.30");
  // Linux with Docker.
  assert.equal(pickLanAddress({ docker0: [v4("172.17.0.1")], "br-1a2b": [v4("172.18.0.1")], wlp2s0: [v4("10.0.0.12")] }), "10.0.0.12");
  // Link-local only, or nothing: loopback, so the Simulator link still works.
  assert.equal(pickLanAddress({ Ethernet: [v4("169.254.10.2")] }), "127.0.0.1");
  // Only a virtual adapter: better than nothing.
  assert.equal(pickLanAddress({ "vEthernet (WSL)": [v4("172.25.48.1")] }), "172.25.48.1");
  // A public address on a real adapter beats a virtual private one.
  assert.equal(pickLanAddress({ "vEthernet (WSL)": [v4("172.25.48.1")], Ethernet: [v4("203.0.113.5")] }), "203.0.113.5");
});

test("the config directory: AIVI_CONFIG_DIR, XDG_CONFIG_HOME, then the platform's place", () => {
  const saved = { ...process.env };
  try {
    process.env.AIVI_CONFIG_DIR = join("x", "mine");
    assert.equal(configDir(), join("x", "mine"));
    delete process.env.AIVI_CONFIG_DIR;
    process.env.XDG_CONFIG_HOME = join("x", "xdg");
    assert.equal(configDir(), join("x", "xdg", "aivi"));
    delete process.env.XDG_CONFIG_HOME;
    if (process.platform === "win32") {
      process.env.APPDATA = join("C:", "Users", "k", "AppData", "Roaming");
      assert.equal(configDir(), join(process.env.APPDATA, "aivi"));
    } else {
      assert.match(configDir(), /[/\\]\.config[/\\]aivi$/);
    }
  } finally {
    process.env = saved;
  }
});

test("the control pipe's id is random, made once, and the same for every caller", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-pipe-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = pipeId(dir);
  assert.match(first, /^[0-9a-f]{32}$/);
  assert.equal(pipeId(dir), first);
  const other = realpathSync(mkdtempSync(join(tmpdir(), "aivi-pipe-")));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  assert.notEqual(pipeId(other), first);
});
