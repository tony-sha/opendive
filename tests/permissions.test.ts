import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isValidPermissionKey,
  normalizePermissionStatus,
  PERMISSION_KEYS,
  PERMISSION_SETTINGS_URLS,
  PermissionsManager
} from "../src/server/permissions.js";
import { startOpenDiveServer, type RunningOpenDiveServer } from "../src/server/index.js";

let srv: RunningOpenDiveServer | null = null;

afterEach(async () => {
  if (srv) {
    await srv.close();
    srv = null;
  }
});

describe("Permissions whitelist & status normalization", () => {
  it("validates only the 4 canonical permission keys", () => {
    for (const key of PERMISSION_KEYS) {
      expect(isValidPermissionKey(key)).toBe(true);
      expect(PERMISSION_SETTINGS_URLS[key]).toMatch(
        /^x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_/
      );
    }

    const invalidInputs: unknown[] = [
      "",
      "camera",
      "location",
      "https://evil.com",
      "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
      "screenRecording; rm -rf /",
      "__proto__",
      "toString",
      null,
      undefined,
      123
    ];

    for (const bad of invalidInputs) {
      expect(isValidPermissionKey(bad)).toBe(false);
    }
  });

  it("normalizes native and boolean statuses safely", () => {
    expect(normalizePermissionStatus("granted")).toBe("granted");
    expect(normalizePermissionStatus("authorized")).toBe("granted");
    expect(normalizePermissionStatus(true)).toBe("granted");
    expect(normalizePermissionStatus("denied")).toBe("denied");
    expect(normalizePermissionStatus("restricted")).toBe("denied");
    expect(normalizePermissionStatus(false)).toBe("denied");
    expect(normalizePermissionStatus("not_determined")).toBe("not_determined");
    expect(normalizePermissionStatus("notDetermined")).toBe("not_determined");
    expect(normalizePermissionStatus("something_weird")).toBe("unknown");
    expect(normalizePermissionStatus(42)).toBe("unknown");
  });
});

describe("PermissionsManager aggregation & whitelist opener", () => {
  it("opens only whitelisted System Settings URLs on macOS", async () => {
    const openUrl = vi.fn(async () => {});
    const mgr = new PermissionsManager({
      platform: "macos",
      osPlatform: "darwin",
      openUrl
    });

    const okRes = await mgr.openPermissionSettings("screenRecording");
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body.ok).toBe(true);
    expect(okRes.body.url).toBe(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
    );
    expect(openUrl).toHaveBeenCalledTimes(1);
    expect(openUrl).toHaveBeenCalledWith(PERMISSION_SETTINGS_URLS.screenRecording);

    const badRes = await mgr.openPermissionSettings("https://attacker.invalid");
    expect(badRes.statusCode).toBe(400);
    expect(badRes.body.ok).toBe(false);
    expect(openUrl).toHaveBeenCalledTimes(1);
  });

  it("aggregates native app permission reports and computes critical/all flags", async () => {
    let clock = 1_000_000;
    const mgr = new PermissionsManager({
      platform: "macos",
      osPlatform: "darwin",
      now: () => clock,
      reportTtlMs: 30_000
    });

    const initial = await mgr.getState();
    expect(initial.supported).toBe(true);
    expect(initial.source).toBe("pending_native");
    expect(initial.allGranted).toBe(false);
    expect(initial.criticalGranted).toBe(false);
    expect(initial.permissions).toHaveLength(4);

    // Partial: critical granted, optional voice denied
    const partial = mgr.reportNative({
      source: "OpenDive.app",
      permissions: {
        screenRecording: "granted",
        accessibility: "granted",
        microphone: "denied",
        speechRecognition: "notDetermined"
      }
    });
    expect(partial.source).toBe("native_app");
    expect(partial.reportedBy).toBe("OpenDive.app");
    expect(partial.criticalGranted).toBe(true);
    expect(partial.allGranted).toBe(false);
    expect(partial.ready).toBe(false);

    // Missing critical permission
    const missingCritical = mgr.reportNative({
      bundleId: "oss.opendive.app",
      permissions: {
        screenRecording: "denied",
        accessibility: "granted",
        microphone: "granted",
        speechRecognition: "granted"
      }
    });
    expect(missingCritical.criticalGranted).toBe(false);
    expect(missingCritical.allGranted).toBe(false);

    // All 4 granted
    const allOk = mgr.reportNative({
      source: "OpenDive.app",
      permissions: {
        screenRecording: "granted",
        accessibility: "granted",
        microphone: "granted",
        speechRecognition: "granted"
      }
    });
    expect(allOk.criticalGranted).toBe(true);
    expect(allOk.allGranted).toBe(true);
    expect(allOk.ready).toBe(true);

    // TTL expiry falls back cleanly
    clock += 60_000;
    const expired = await mgr.getState();
    expect(expired.source).toBe("pending_native");
    expect(expired.allGranted).toBe(false);
  });

  it("gracefully degrades on non-macOS platforms", async () => {
    const openUrl = vi.fn(async () => {});
    const mgr = new PermissionsManager({
      platform: "linux",
      osPlatform: "linux",
      openUrl
    });

    const state = await mgr.getState();
    expect(state.supported).toBe(false);
    expect(state.source).toBe("non_macos");
    expect(state.allGranted).toBe(false);
    expect(state.criticalGranted).toBe(false);
    expect(state.ready).toBe(true);
    expect(state.permissions.every((p) => p.status === "unknown")).toBe(true);

    const openValid = await mgr.openPermissionSettings("accessibility");
    expect(openValid.statusCode).toBe(200);
    expect(openValid.body.ok).toBe(false);
    expect(openValid.body.supported).toBe(false);
    expect(openUrl).not.toHaveBeenCalled();

    const openInvalid = await mgr.openPermissionSettings("javascript:alert(1)");
    expect(openInvalid.statusCode).toBe(400);
    expect(openInvalid.body.ok).toBe(false);
  });
});

describe("HTTP /api/permissions & /api/permissions/open routes", () => {
  it("serves GET/POST /api/permissions and enforces whitelist on POST /api/permissions/open", async () => {
    srv = await startOpenDiveServer({ port: 0, platform: "sandbox", enableSettingsSocket: false });

    const getRes = await fetch(`${srv.url}/api/permissions`);
    expect(getRes.status).toBe(200);
    const initial = (await getRes.json()) as {
      permissions: Array<{ key: string; name: Record<string, string> }>;
      supported: boolean;
    };
    expect(initial.permissions.map((p) => p.key)).toEqual([
      "screenRecording",
      "accessibility",
      "microphone",
      "speechRecognition"
    ]);
    expect(initial.permissions[0].name["zh-CN"]).toBe("屏幕录制");
    expect(initial.permissions[0].name["en-US"]).toBe("Screen Recording");

    // Reject malformed POST /api/permissions
    const badReport = await fetch(`${srv.url}/api/permissions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "test" })
    });
    expect(badReport.status).toBe(400);

    // Valid POST /api/permissions
    const goodReport = await fetch(`${srv.url}/api/permissions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "OpenDive.app",
        permissions: {
          screenRecording: "granted",
          accessibility: "granted",
          microphone: "granted",
          speechRecognition: "granted"
        }
      })
    });
    expect(goodReport.status).toBe(200);
    const updated = (await goodReport.json()) as { allGranted: boolean; supported: boolean; source: string };
    if (process.platform === "darwin") {
      expect(updated.supported).toBe(true);
      expect(updated.allGranted).toBe(true);
      expect(updated.source).toBe("native_app");
    } else {
      expect(updated.supported).toBe(false);
      expect(updated.source).toBe("non_macos");
    }

    // Strict whitelist check on /api/permissions/open
    const openBad = await fetch(`${srv.url}/api/permissions/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ permission: "https://example.com" })
    });
    expect(openBad.status).toBe(400);
  });
});
