// E2E: the arcade player's pad → keyboard mirror, over the cfgs this repo
// ships.
//
// MAME is driven from static/arcade/play.html through the KEYBOARD: for every
// cfg port that names both a keyboard key and a JOYCODE_1_* control, the player
// holds that key while the pad control is pressed. It has to, because MAME's
// SDL joystick layer enumerates pads from inside the game frame — and a frame
// the player never touches (every frame, on a phone) is handed no pads at all,
// so every JOYCODE in every cfg is dead there. That is issue #126: on a Pixel 9
// with a Backbone or a Logitech F310, sfex2 had a working D-pad and Start — the
// only two inputs mirrored at the time — and not one working attack button.
//
// So what is pinned here is the pairing itself, end to end: the committed
// data/arcade-cfg/*.cfg bytes, parsed by the shipped player, turning a pad
// press into the exact key MAME binds to that board's port. The six-button
// fighter layout is asserted by ACTION (sfex2's ports are not in LP/MP/HP
// order — see the cfg's header), which is what a scrambled map would break.
//
// The boot stops where MAME itself would start: the engine recipe is a stand-in
// and no core is served, so nothing here downloads a WASM MAME or leaves the
// machine. The mirror is installed from the cfg bytes before that point.
//
// Run with: deno task test:e2e
// Set CHROME_PATH to use an installed Chrome — astral's bundled win64 build
// fails to spawn on some Windows hosts.

import { launch } from "@astral/astral";
import { serveDir } from "@std/http/file-server";
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl } from "@std/path";

const PORT = 8841;
const staticRoot = fromFileUrl(new URL("../../static", import.meta.url));
const cfgRoot = fromFileUrl(new URL("../../data/arcade-cfg", import.meta.url));

// deno-lint-ignore no-explicit-any
type Page = any;

function serveArcade(port: number) {
  return Deno.serve(
    { port, hostname: "127.0.0.1", onListen: () => {} },
    async (req) => {
      const path = new URL(req.url).pathname;

      // static/arcade/cfg/ is generated at build time (deno task
      // arcade:configs) from data/arcade-cfg/, so it is absent in a fresh
      // checkout. Serve it from the source directory: the point of this test
      // is the committed bytes.
      const cfg = /^\/arcade\/cfg\/([A-Za-z0-9_.-]+)\.cfg$/.exec(path);
      if (cfg) {
        try {
          return new Response(await Deno.readFile(`${cfgRoot}/${cfg[1]}.cfg`), {
            headers: { "content-type": "text/xml; charset=utf-8" },
          });
        } catch {
          return new Response(null, { status: 404 });
        }
      }

      // The engine: a recipe for any board asked for, and no core.
      const recipe = /^\/arcade\/emularity\/engine\/([A-Za-z0-9_.-]+)\.json$/
        .exec(path);
      if (recipe) {
        return Response.json({
          driver: recipe[1],
          name: recipe[1],
          native_resolution: [640, 480],
        });
      }
      if (path.startsWith("/arcade/emularity/engine/")) {
        return new Response(null, { status: 404 });
      }
      // A few bytes per romset instead of sixteen megabytes, and no NVRAM.
      if (/^\/arcade\/[^/]+\.zip$/.test(path)) {
        return new Response(new Uint8Array([0x50, 0x4b, 0x05, 0x06]), {
          headers: { "content-type": "application/zip" },
        });
      }
      if (path.startsWith("/arcade/nvram/")) {
        return new Response(null, { status: 404 });
      }
      return await serveDir(req, { fsRoot: staticRoot, quiet: true });
    },
  );
}

async function launchBrowser() {
  const chrome = Deno.env.get("CHROME_PATH");
  return await launch({
    headless: true,
    args: ["--no-sandbox"],
    ...(chrome ? { path: chrome } : {}),
  });
}

// Teardown, and only teardown: on Windows astral's close() SIGKILLs a Chrome
// that has often already exited on its own, and the kill then throws
// PermissionDenied (os error 5) — failing a test whose assertions all passed.
// deno-lint-ignore no-explicit-any
async function closeQuietly(browser: any) {
  try {
    await browser.close();
  } catch (error) {
    console.warn(`[arcade pad mirror] browser teardown: ${error}`);
  }
}

async function waitFor<T>(
  check: () => Promise<T | null | false>,
  label: string,
  timeoutMs = 30000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    `Timed out waiting for ${label} (last: ${Deno.inspect(last)})`,
  );
}

// A standard-mapping pad the page can be driven from, plus a log of every key
// event the player dispatches. navigator.getGamepads is repointed at the fake
// pad the way the compat plugin repoints it at the launcher's pads — the player
// reads it through exactly the same call.
const installPad = () => {
  // deno-lint-ignore no-explicit-any
  const g = globalThis as any;
  const pad = {
    id: "Logitech Gamepad F310 (STANDARD GAMEPAD Vendor: 046d Product: c21d)",
    index: 0,
    connected: true,
    mapping: "standard",
    timestamp: 1,
    buttons: Array.from({ length: 17 }, () => ({
      pressed: false,
      touched: false,
      value: 0,
    })),
    axes: [0, 0, 0, 0],
  };
  g.__testPad = pad;
  g.navigator.getGamepads = () => [pad];
  g.__keys = [];
  const log = (e: KeyboardEvent) => g.__keys.push(e.type + ":" + e.code);
  g.addEventListener("keydown", log, true);
  g.addEventListener("keyup", log, true);
};

// Hold exactly one pad control (or nothing at all), poll once, and report what
// the player is now holding down and which key events that poll produced.
const press = (
  want: { btn?: number; axis?: number; value?: number; unplug?: boolean },
) => {
  // deno-lint-ignore no-explicit-any
  const g = globalThis as any;
  const pad = g.__testPad;
  for (const b of pad.buttons) {
    b.pressed = false;
    b.value = 0;
  }
  pad.axes = [0, 0, 0, 0];
  if (typeof want.btn === "number") {
    pad.buttons[want.btn].pressed = true;
    pad.buttons[want.btn].value = 1;
  }
  if (typeof want.axis === "number") pad.axes[want.axis] = want.value ?? 0;
  pad.timestamp = (pad.timestamp || 0) + 1;
  g.navigator.getGamepads = want.unplug ? () => [] : () => [pad];
  g.__keys = [];
  g.__cmgArcadeInput.poll();
  return {
    down: g.__cmgArcadeInput.keysDown() as string[],
    keys: g.__keys as string[],
  };
};

async function openBoard(browser: unknown, port: number, rom: string) {
  // deno-lint-ignore no-explicit-any
  const page: Page = await (browser as any).newPage(
    `http://127.0.0.1:${port}/arcade/play.html?rom=${rom}`,
  );
  await waitFor(
    async () =>
      await page.evaluate(() => {
        // deno-lint-ignore no-explicit-any
        const api = (globalThis as any).__cmgArcadeInput;
        // The mirror is seeded with Start and the directions before any fetch;
        // a face/shoulder slot means the cfgs have been read and installed.
        if (!api) return false;
        const m = api.mirror();
        return Object.keys(m).some((code) =>
          m[code].some((s: { btn?: number }) =>
            typeof s.btn === "number" && s.btn <= 7
          )
        );
      }),
    `the ${rom} cfg to reach the pad mirror`,
  );
  await page.evaluate(installPad);
  return page;
}

// One browser and one server for both boards: astral's close() is unreliable
// on Windows (see closeQuietly) and every launch it fails to reap is a Chrome
// left running, so the fewer launches the better.
Deno.test("the arcade player types the control map its board boots with", async (t) => {
  const srv = serveArcade(PORT);
  const browser = await launchBrowser();
  try {
    await t.step(
      "sfex2's six attack buttons each press the key its own port answers to",
      async () => {
        const page = await openBoard(browser, PORT, "sfex2.zip");

        // By ACTION, as data/arcade-cfg/sfex2.cfg maps them: punch row on the top
        // (face-top, face-left, R1), kick row on the bottom (face-bottom,
        // face-right, R2), and MAME's stock key for the port each one drives.
        const layout: Array<[string, number, string]> = [
          ["Light Punch  (face-left  -> P1_BUTTON4)", 2, "ShiftLeft"],
          ["Medium Punch (face-top   -> P1_BUTTON5)", 3, "KeyZ"],
          ["Hard Punch   (R1         -> P1_BUTTON1)", 5, "ControlLeft"],
          ["Light Kick   (face-bottom-> P1_BUTTON2)", 0, "AltLeft"],
          ["Medium Kick  (face-right -> P1_BUTTON6)", 1, "KeyX"],
          ["Hard Kick    (R2         -> P1_BUTTON3)", 7, "Space"],
          ["Start        (           -> START1)", 9, "Digit1"],
          ["Up           (D-pad up)", 12, "ArrowUp"],
          ["Down         (D-pad down)", 13, "ArrowDown"],
          ["Left         (D-pad left)", 14, "ArrowLeft"],
          ["Right        (D-pad right)", 15, "ArrowRight"],
        ];

        for (const [label, btn, code] of layout) {
          const held = await page.evaluate(press, { args: [{ btn }] });
          assertEquals(held.down, [code], `${label} holds ${code}`);
          assert(
            held.keys.includes(`keydown:${code}`),
            `${label} sends keydown:${code} (sent: ${held.keys.join(", ")})`,
          );

          const released = await page.evaluate(press, { args: [{}] });
          assertEquals(released.down, [], `${label} releases on button-up`);
          assert(
            released.keys.includes(`keyup:${code}`),
            `${label} sends keyup:${code} (sent: ${released.keys.join(", ")})`,
          );
        }

        // The left stick drives the directions too — default.cfg binds each one to
        // an axis switch beside the key, and those are as dead as any other joycode
        // when SDL sees no pad.
        for (
          const [axis, value, code] of [
            [0, -1, "ArrowLeft"],
            [0, 1, "ArrowRight"],
            [1, -1, "ArrowUp"],
            [1, 1, "ArrowDown"],
          ] as Array<[number, number, string]>
        ) {
          const held = await page.evaluate(press, { args: [{ axis, value }] });
          assertEquals(
            held.down,
            [code],
            `axis ${axis} at ${value} holds ${code}`,
          );
        }
        // Resting, and a light brush of the stick, press nothing.
        assertEquals(
          (await page.evaluate(press, { args: [{ axis: 0, value: -0.2 }] }))
            .down,
          [],
        );

        // Buttons this board binds to nothing stay silent — including Select, which
        // is deliberately inert (it used to save state and insert a coin at once),
        // and the sticks, which must never reach Service Mode.
        for (const btn of [4, 6, 8, 10, 11]) {
          assertEquals(
            (await page.evaluate(press, { args: [{ btn }] })).down,
            [],
            `pad button ${btn} is not bound by this board`,
          );
        }
        // SERVICE is KEYCODE_F2 and no joycode, so no pad control can reach it.
        const everySource = await page.evaluate(() => {
          // deno-lint-ignore no-explicit-any
          const m = (globalThis as any).__cmgArcadeInput.mirror();
          return Object.keys(m);
        });
        assert(
          !everySource.includes("F2"),
          "a port with no joycode gets no pad mirror",
        );

        // A pad that disappears mid-hold cannot leave a key stuck down in MAME.
        assertEquals(
          (await page.evaluate(press, { args: [{ btn: 5 }] })).down,
          [
            "ControlLeft",
          ],
        );
        const unplugged = await page.evaluate(press, {
          args: [{ btn: 5, unplug: true }],
        });
        assertEquals(unplugged.down, []);
        assert(unplugged.keys.includes("keyup:ControlLeft"));

        // The quick save/load gesture types Shift and F7 itself, so the mirror
        // stands down while it runs: Light Punch holds Shift, which would turn a
        // quick-LOAD into a SAVE and hand MAME's slot prompt a key of its own.
        // A clean tap of Home schedules the save ~350ms out; the mirror is then
        // deaf for the length of the gesture and live again after it.
        await page.evaluate(press, { args: [{ btn: 16 }] });
        await page.evaluate(press, { args: [{}] });
        await new Promise((r) => setTimeout(r, 450));
        assertEquals(
          (await page.evaluate(press, { args: [{ btn: 5 }] })).down,
          [],
          "no mirrored key is typed while the save gesture owns the keyboard",
        );
        await new Promise((r) => setTimeout(r, 1300));
        assertEquals(
          (await page.evaluate(press, { args: [{ btn: 5 }] })).down,
          ["ControlLeft"],
          "and the pad drives the game again once the gesture is through",
        );
        await page.close();
      },
    );

    await t.step(
      "a board with no cfg of its own falls back to MAME's stock button keys",
      async () => {
        // No data/arcade-cfg/zaxxon.cfg exists, so the player mounts default.cfg
        // alone — and that names directions only. The attack buttons then follow
        // MAME's own defaults, where P1_BUTTONn is JOYCODE_1_BUTTONn (pad slot
        // n-1) and keys run LCTRL, LALT, SPACE, LSHIFT, Z, X, C, V. This is the
        // BYOB path: a board the player brings has no cfg at all.
        const page = await openBoard(browser, PORT, "zaxxon.zip");
        const stock = [
          "ControlLeft",
          "AltLeft",
          "Space",
          "ShiftLeft",
          "KeyZ",
          "KeyX",
          "KeyC",
          "KeyV",
        ];
        for (let btn = 0; btn < stock.length; btn++) {
          assertEquals(
            (await page.evaluate(press, { args: [{ btn }] })).down,
            [stock[btn]],
            `pad button ${btn} presses MAME's stock P1_BUTTON${btn + 1} key`,
          );
        }
        // Directions still come from default.cfg, as for any other board.
        assertEquals(
          (await page.evaluate(press, { args: [{ btn: 14 }] })).down,
          [
            "ArrowLeft",
          ],
        );
        await page.close();
      },
    );
  } finally {
    await closeQuietly(browser);
    await srv.shutdown();
  }
});
