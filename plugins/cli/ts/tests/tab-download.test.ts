import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { waitDownload } from "../src/browse/commands/act.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { Gated } from "../src/browse/daemon-errors.ts";
import { State } from "../src/browse/state/state.ts";

const dirs: string[] = [];
const servers: net.Server[] = [];

afterAll(() => {
  for (const server of servers) server.close();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

type Row = Record<string, unknown>;

async function ardia(options: { interceptors?: boolean; loseRestores?: number; downloads?: Row[] } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-tab-dl-")));
  dirs.push(dir);
  const downloads: Row[] = options.downloads ?? [];
  const policies: Row[] = [];
  let policy: Row = { mode: "record" };
  let lose = options.loseRestores ?? 0;
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, at)) as { id: number; method: string; params?: Row };
        buffer = buffer.slice(at + 1);
        const reply = (body: Row) => socket.write(`${JSON.stringify({ id: message.id, ...body })}\n`);
        if (message.method === "hello") reply({ result: { app: "Ardia", version: "0.2.53", protocol: 4 } });
        else if (message.method === "windows") reply({ result: [{ id: "w-1", tabs: [{ id: "tab-1", targetId: "T1" }] }] });
        else if (options.interceptors === false) reply({ error: { code: "unknown_method", message: `Unknown method ${message.method}` } });
        else {
          if (message.method === "tabs.setInterceptors") {
            const next = message.params?.["downloads"] as Row;
            if (next["mode"] === "record" && lose > 0) {
              lose -= 1;
              reply({ error: { code: "timeout", message: "no answer" } });
              continue;
            }
            if (next["directory"] !== undefined && !fs.existsSync(String(next["directory"]))) {
              reply({ error: { code: "failed", message: "directory isn't there" } });
              continue;
            }
            policy = { ...policy, ...next };
            policies.push(next);
          }
          reply({ result: { tab: "tab-1", downloads, policy: { downloads: policy } } });
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path.join(dir, "ArdiaControl.sock"), resolve));
  servers.push(server);

  const endpoint = { ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" };
  const state = new State({ session: "s", key: "k", owner: "k", browseFd: null, dataDir: dir, dataRoot: null, noAutoDialog: true, pinTab: false }, async () => endpoint);
  state.browser = {
    alive: true,
    send: async (method: string) => {
      throw new Gated(method, "on the browser target");
    },
  } as never;
  state.endpoint = endpoint;
  state.instance = "inst";
  state.current = "T1";
  state.targetInfos.set("T1", { targetId: "T1", type: "page", url: "https://shop.test/", title: "Shop" });
  state.connect = async () => undefined;
  state.page = async () => ({ targetId: "T1" }) as never;

  const elsewhere = (guid: string, state: string) => downloads.push({ guid, filename: "own.pdf", path: path.join(dir, "Downloads", "own.pdf"), state });
  const start = (guid: string, outcome: string) => {
    const file = path.join(String(policy["directory"]), "report.pdf");
    if (outcome === "complete") fs.writeFileSync(file, guid);
    downloads.push({ guid, filename: "report.pdf", path: file, state: outcome });
  };
  const out = path.join(dir, "out");
  return { ctx: new Ctx(state, {}, dir, {}, null, "download"), out, policies, start, elsewhere, mode: () => policy["mode"] };
}

test("a download the engine won't redirect browser-wide is saved through its own tab", async () => {
  const { ctx, out, policies, start } = await ardia({ downloads: [{ guid: "old", filename: "old.pdf", path: "/gone/old.pdf", state: "complete" }] });
  const target = path.join(out, "mine.pdf");
  expect(await waitDownload(ctx, async () => start("new", "complete"), target, 5)).toBe(target);
  expect(fs.readFileSync(target, "utf8")).toBe("new");
  expect(fs.readdirSync(out)).toEqual(["mine.pdf"]);
  expect(policies.map((policy) => policy["mode"])).toEqual(["redirect", "record"]);
});

test("without a path the file keeps the name the page gave it", async () => {
  const { ctx, start } = await ardia();
  const saved = await waitDownload(ctx, async () => start("g", "complete"), null, 5);
  dirs.push(path.dirname(saved));
  expect(path.basename(saved)).toBe("report.pdf");
  expect(fs.readFileSync(saved, "utf8")).toBe("g");
});

test("downloads one after the other each save, and the tab ends with the policy it had", async () => {
  const { ctx, out, start, mode } = await ardia();
  for (const name of ["one", "two", "three"]) {
    await waitDownload(ctx, async () => start(name, "complete"), path.join(out, name), 5);
    expect(mode()).toBe("record");
  }
  expect(fs.readdirSync(out).sort()).toEqual(["one", "three", "two"]);
});

test("a canceled, a failed and a missing download each say so, and the tab gets its own policy back", async () => {
  for (const [outcome, message] of [["cancelled", "The download was canceled"], ["interrupted", "The download failed"], [null, "No download finished"]] as const) {
    const { ctx, out, policies, start } = await ardia();
    const trigger = async () => {
      if (outcome !== null) start("g", outcome);
    };
    await expect(waitDownload(ctx, trigger, path.join(out, "x.pdf"), 0.3)).rejects.toThrow(message);
    expect(policies.at(-1)).toEqual({ mode: "record" });
    expect(fs.readdirSync(out)).toEqual([]);
  }
});

test("a second wait on the same tab is refused and leaves the first one saving", async () => {
  const { ctx, out, policies, start } = await ardia();
  const target = path.join(out, "one.pdf");
  let refused: unknown;
  await waitDownload(
    ctx,
    async () => {
      refused = await waitDownload(ctx, null, path.join(out, "two.pdf"), 1).catch((error: unknown) => error);
      start("g", "complete");
    },
    target,
    5,
  );
  expect((refused as { code?: string }).code).toBe("download_busy");
  expect(fs.readdirSync(out)).toEqual(["one.pdf"]);
  expect(policies.map((policy) => policy["mode"])).toEqual(["redirect", "record"]);
});

test("an Ardia without per-tab download settings keeps the refusal", async () => {
  const { ctx, out } = await ardia({ interceptors: false });
  await expect(waitDownload(ctx, null, path.join(out, "x.pdf"), 1)).rejects.toThrow("download");
  expect(fs.existsSync(out)).toBe(false);
});

test("a download that was already going to the user's own folder is left there", async () => {
  for (const outcome of ["complete", "in_progress", "cancelled"]) {
    const { ctx, out, start, elsewhere } = await ardia();
    const target = path.join(out, "mine.pdf");
    const trigger = async () => {
      elsewhere("own", outcome);
      start("mine", "complete");
    };
    expect(await waitDownload(ctx, trigger, target, 5)).toBe(target);
    expect(fs.readFileSync(target, "utf8")).toBe("mine");
  }
});

test("a tab whose own setting couldn't be put back keeps a folder to save to", async () => {
  const once = await ardia({ loseRestores: 1 });
  await waitDownload(once.ctx, async () => once.start("g", "complete"), path.join(once.out, "a"), 5);
  expect(once.mode()).toBe("record");
  expect(fs.readdirSync(once.out)).toEqual(["a"]);
  const never = await ardia({ loseRestores: 99 });
  await waitDownload(never.ctx, async () => never.start("g", "complete"), path.join(never.out, "a"), 5);
  expect(fs.readdirSync(never.out).length).toBe(2);
});
