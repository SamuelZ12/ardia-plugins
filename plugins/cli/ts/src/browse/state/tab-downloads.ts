import * as fs from "node:fs";
import * as path from "node:path";
import { sleep } from "../cdp/cancel.ts";
import { BrowseError } from "../daemon-errors.ts";
import { appCall, ControlRefused, MethodUnknown, WINDOWS_TIMEOUT } from "./apptabs.ts";
import type { Page } from "./page.ts";
import { record } from "./records.ts";
import type { State } from "./state.ts";
import { appTabOf } from "./tabtools.ts";

export const SET_INTERCEPTORS_METHOD = "tabs.setInterceptors";
export const GET_INTERCEPTORS_METHOD = "tabs.getInterceptors";
const HOLDING_PREFIX = "ardia-browse-download-";
const FIRST_POLL_SECONDS = 0.1;
const SLOWEST_POLL_SECONDS = 1;
const RESTORE_TRIES = 3;
const NO_ANSWER = new Set(["timeout", "unreachable", "not_connected"]);

type Captured = { guid: string; path: string; name: string; state: string };
type Policy = Record<string, unknown>;

function captured(reply: unknown): Captured[] {
  const rows = record(reply)["downloads"];
  return (Array.isArray(rows) ? rows : []).map(record).map((row) => ({
    guid: String(row["guid"] ?? ""),
    path: String(row["path"] ?? ""),
    name: path.basename(String(row["filename"] || "download")),
    state: String(row["state"] ?? ""),
  }));
}

async function tabCall(state: State, method: string, params: Record<string, unknown>, timeout = WINDOWS_TIMEOUT): Promise<unknown> {
  try {
    return await appCall(state, method, params, timeout);
  } catch (error) {
    if (error instanceof MethodUnknown) return null;
    if (error instanceof ControlRefused) throw new BrowseError(`Couldn't follow this tab's downloads: ${error.message}`, null, error.code);
    throw error;
  }
}

async function restorePolicy(state: State, tab: string, downloads: Policy): Promise<boolean> {
  for (let left = RESTORE_TRIES; left > 0; left -= 1) {
    try {
      await appCall(state, SET_INTERCEPTORS_METHOD, { tab, downloads }, WINDOWS_TIMEOUT, null);
      return true;
    } catch (error) {
      if (!(error instanceof ControlRefused)) throw error;
      if (!NO_ANSWER.has(error.code)) return tabGone(state, tab);
    }
  }
  return false;
}

async function tabGone(state: State, tab: string): Promise<boolean> {
  try {
    await appCall(state, GET_INTERCEPTORS_METHOD, { tab }, WINDOWS_TIMEOUT, null);
    return false;
  } catch (error) {
    if (error instanceof ControlRefused) return !NO_ANSWER.has(error.code);
    throw error;
  }
}

function removeIfEmpty(folder: string): void {
  try {
    fs.rmdirSync(folder);
  } catch (error) {
    if (!["ENOTEMPTY", "ENOENT"].includes(String((error as NodeJS.ErrnoException).code))) throw error;
  }
}

export async function saveTabDownload(
  state: State,
  page: Page,
  trigger: (() => Promise<void>) | null,
  destination: string | null,
  folder: string,
  timeout: number,
): Promise<{ guid: string; target: string } | null> {
  const tab = await appTabOf(state, page);
  if (tab === null) return null;
  const before = await tabCall(state, GET_INTERCEPTORS_METHOD, { tab });
  if (before === null) return null;
  const known = new Set(captured(before).map((download) => download.guid));
  const policy = record(record(record(before)["policy"])["downloads"]);
  const redirected = policy["mode"] === "redirect";
  const directory = String(policy["directory"] ?? "");
  if (redirected && path.basename(directory).startsWith(HOLDING_PREFIX) && fs.existsSync(directory)) {
    throw new BrowseError("Another command is already waiting for a download in this tab; wait for it, or use a new tab", null, "download_busy");
  }
  fs.mkdirSync(folder, { recursive: true });
  const holding = fs.mkdtempSync(path.join(fs.realpathSync(folder), HOLDING_PREFIX));
  let restored = true;
  try {
    try {
      if ((await tabCall(state, SET_INTERCEPTORS_METHOD, { tab, downloads: { mode: "redirect", directory: holding } })) === null) return null;
      if (trigger !== null) await trigger();
      const saved = await finishedDownload(state, tab, known, holding, timeout);
      const target = destination ?? path.join(folder, saved.name);
      fs.renameSync(saved.path, target);
      return { guid: saved.guid, target };
    } finally {
      restored = await restorePolicy(state, tab, redirected ? policy : { mode: policy["mode"] ?? "off" });
    }
  } finally {
    if (restored) removeIfEmpty(holding);
  }
}

async function finishedDownload(state: State, tab: string, known: ReadonlySet<string>, holding: string, timeout: number): Promise<Captured> {
  const deadline = performance.now() + timeout * 1000;
  const left = () => Math.max(0, (deadline - performance.now()) / 1000);
  let pause = FIRST_POLL_SECONDS;
  for (;;) {
    const download = captured(await tabCall(state, GET_INTERCEPTORS_METHOD, { tab }, Math.min(WINDOWS_TIMEOUT, left() + 0.5))).find(
      (row) => !known.has(row.guid) && (row.path === "" ? row.state !== "complete" : path.dirname(row.path) === holding),
    );
    if (download?.state === "complete") return download;
    if (download?.state === "cancelled" || download?.state === "interrupted") {
      state.reportedDownload(download.guid);
      throw new BrowseError(download.state === "cancelled" ? "The download was canceled" : "The download failed before it finished");
    }
    if (left() === 0) {
      const partial = download === undefined ? "" : `; ${download.name} is still downloading to ${holding}`;
      throw new BrowseError(`No download finished in ${timeout}s${partial}`, null, "timeout");
    }
    await sleep(Math.min(pause, left()));
    pause = Math.min(pause * 1.5, SLOWEST_POLL_SECONDS);
  }
}
