import { describe, expect, it } from "vitest";
import { parseOpenDiveLine } from "../src/core/dsl.js";
import { checkPrivacyShield, evaluateCommandSafety, PhysicalInputGuard } from "../src/core/safety.js";
import { DEFAULT_OPENDIVE_SETTINGS, type DesktopSnapshot } from "../src/core/types.js";

const baseSnapshot: DesktopSnapshot = {
  timestamp: Date.now(),
  dimensions: { width: 1280, height: 760, scaleFactor: 2 },
  cursor: { x: 500, y: 300 },
  frontmostWindow: {
    id: "w1",
    app: "Safari",
    bundleId: "com.apple.Safari",
    title: "SkyShop",
    x: 0,
    y: 0,
    width: 1280,
    height: 760,
    focused: true
  },
  windows: [],
  elements: [
    { id: "buy", role: "button", label: "Buy Now $189", x: 1000, y: 350, width: 160, height: 40 },
    { id: "pw", role: "secure_textfield", label: "Password", x: 100, y: 100, width: 200, height: 30, secure: true }
  ],
  frameSeq: 1,
  cursorComposited: true
};

describe("Safety Gate, Privacy Shield & Physical Input Guard", () => {
  it("blocks protected password managers and incognito windows", () => {
    expect(
      checkPrivacyShield(
        {
          id: "v",
          app: "Bitwarden",
          bundleId: "com.bitwarden.desktop",
          title: "Vault",
          x: 0,
          y: 0,
          width: 400,
          height: 400,
          focused: true
        },
        true
      ).blocked
    ).toBe(true);

    expect(
      checkPrivacyShield(
        {
          id: "inc",
          app: "Chrome",
          title: "Bank Login (Inkognito)",
          x: 0,
          y: 0,
          width: 800,
          height: 600,
          focused: true
        },
        true
      ).blocked
    ).toBe(true);
  });

  it("strictly refuses input-posting commands in Guide mode while allowing Inkwash annotations", () => {
    const clickCmd = parseOpenDiveLine("click left 200,200").command!;
    const verdictClick = evaluateCommandSafety(clickCmd, "guide", DEFAULT_OPENDIVE_SETTINGS, baseSnapshot);
    expect(verdictClick.decision).toBe("block");

    const penCmd = parseOpenDiveLine("pen1 @10 #38bdf8 4 100,100 200,200").command!;
    const verdictPen = evaluateCommandSafety(penCmd, "guide", DEFAULT_OPENDIVE_SETTINGS, baseSnapshot);
    expect(verdictPen.decision).toBe("allow");
  });

  it("triggers Auto-Review confirmation on sensitive Buy button clicks and blocks secure fields", () => {
    const buyClick = parseOpenDiveLine("click left 1050,365").command!;
    const buyVerdict = evaluateCommandSafety(buyClick, "drive", DEFAULT_OPENDIVE_SETTINGS, baseSnapshot);
    expect(buyVerdict.decision).toBe("confirm");

    const pwClick = parseOpenDiveLine("click left 150,115").command!;
    const pwVerdict = evaluateCommandSafety(pwClick, "drive", DEFAULT_OPENDIVE_SETTINGS, baseSnapshot);
    expect(pwVerdict.decision).toBe("block");
  });

  it("detects single-Esc clear, double-Esc emergency stop, and physical mouse override", () => {
    const guard = new PhysicalInputGuard(1000, 18);
    expect(guard.handleEscape(1000)).toBe("clear_annotations");
    expect(guard.handleEscape(1400)).toBe("emergency_stop");
    expect(guard.handleEscape(3000)).toBe("clear_annotations");

    guard.recordSyntheticMove(500, 300, 5000);
    expect(guard.checkPhysicalMouseOverride(504, 302, true, 5020)).toBe(false);
    expect(guard.checkPhysicalMouseOverride(620, 380, true, 5020)).toBe(true);
    expect(guard.checkPhysicalMouseOverride(620, 380, false, 5020)).toBe(false);
  });
});
