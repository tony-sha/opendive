import { describe, expect, it } from "vitest";
import {
  applyHoldTransition,
  createInitialHoldState,
  normalizeStreamedDslLine,
  parseOpenDiveLine,
  StreamingLineSplitter
} from "../src/core/dsl.js";

describe("Skydive Line-Oriented Command DSL", () => {
  it("parses absolute and relative move commands with speed and bounds checks", () => {
    const abs = parseOpenDiveLine("move 420,310 2400", undefined, { width: 1280, height: 760 });
    expect(abs.command).toMatchObject({
      kind: "move",
      x: 420,
      y: 310,
      relativeX: false,
      relativeY: false,
      speed: 2400
    });

    const rel = parseOpenDiveLine("move +20,-15", undefined, { width: 1280, height: 760 });
    expect(rel.command).toMatchObject({
      kind: "move",
      x: 20,
      y: -15,
      relativeX: true,
      relativeY: true
    });

    const oob = parseOpenDiveLine("move 1999,100", undefined, { width: 1280, height: 760 });
    expect(oob.error).toContain("Absolute mouse coordinates must be within the picture");

    const badSpeed = parseOpenDiveLine("move 100,100 0");
    expect(badSpeed.error).toContain("at least 1 desktop point per second");
  });

  it("enforces release invariant before text and confirm when keys or mouse are held", () => {
    const hold = createInitialHoldState();
    const kd = parseOpenDiveLine("keydown shift", hold);
    expect(kd.command?.kind).toBe("keydown");
    applyHoldTransition(hold, kd.command!);

    const blockedText = parseOpenDiveLine("text hello", hold);
    expect(blockedText.error).toContain("Use release before text");

    const blockedConfirm = parseOpenDiveLine("confirm 3000 500,400", hold);
    expect(blockedConfirm.error).toContain("Use release before confirm");

    const rel = parseOpenDiveLine("release", hold);
    expect(rel.command?.kind).toBe("release");
    applyHoldTransition(hold, rel.command!);

    const okText = parseOpenDiveLine("text hello world", hold);
    expect(okText.command).toMatchObject({ kind: "text", content: "hello world" });

    const okConfirm = parseOpenDiveLine("confirm 3000 500,400 Buy item", hold);
    expect(okConfirm.command).toMatchObject({
      kind: "confirm",
      ms: 3000,
      x: 500,
      y: 400,
      reason: "Buy item"
    });
  });

  it("parses Inkwash pen1, bg marker sequence, text1 glass labels, and selection rules", () => {
    const hold = createInitialHoldState();

    // bg down without prior bg move must fail
    expect(parseOpenDiveLine("bg down #fde047 22", hold).error).toContain("Position bg with move before down");

    const bgMove = parseOpenDiveLine("bg move @12 100,200", hold);
    expect(bgMove.command).toMatchObject({ kind: "bg_move", x: 100, y: 200, speed: 12 });
    applyHoldTransition(hold, bgMove.command!);

    const bgDown = parseOpenDiveLine("bg down #fde047 22", hold);
    expect(bgDown.command).toMatchObject({ kind: "bg_down", color: "#fde047", width: 22 });

    // Pen speed bounds @1..@10000
    expect(parseOpenDiveLine("pen1 @99999 #38bdf8 4 10,10 20,20").error).toContain("@1 to @10000");
    const pen = parseOpenDiveLine("pen1 @10 #38bdf8 4 10,10 50,50 90,20");
    expect(pen.command).toMatchObject({ kind: "pen", speed: 10, color: "#38bdf8", width: 4 });
    if (pen.command?.kind === "pen") expect(pen.command.points).toHaveLength(3);

    // Glass text annotation
    const lbl = parseOpenDiveLine("text1 #10b981 15 320,180:Click Remove here");
    expect(lbl.command).toMatchObject({
      kind: "text_annotation",
      color: "#10b981",
      size: 15,
      x: 320,
      y: 180,
      text: "Click Remove here"
    });

    // Selection rejects color/size/speed
    expect(parseOpenDiveLine("selection copy #38bdf8").error).toContain("Selection does not accept color");
    expect(parseOpenDiveLine("selection paste 400,300").command).toMatchObject({
      kind: "selection",
      op: "paste",
      x: 400,
      y: 300
    });
  });

  it("splits streamed token chunks into lines immediately upon newline arrival", () => {
    const splitter = new StreamingLineSplitter();
    expect(splitter.push("move 10")).toEqual([]);
    expect(splitter.push("0,200\nclick")).toEqual(["move 100,200"]);
    expect(splitter.push(" left\ntext hi")).toEqual(["click left"]);
    expect(splitter.flush()).toEqual(["text hi"]);
  });

  it("handles quoted open targets, glued continue/done, and markdown fences cleanly", () => {
    expect(parseOpenDiveLine('open "飞书"').command).toMatchObject({ kind: "open_app", app: "飞书" });
    expect(parseOpenDiveLine("continuecontinue").command).toMatchObject({ kind: "continue" });
    expect(parseOpenDiveLine("donedone Finished").command).toMatchObject({ kind: "done", summary: "Finished" });
    expect(parseOpenDiveLine("```dsl").ignored).toBe(true);

    expect(normalizeStreamedDslLine("continuecontinue")).toEqual(["continue"]);
    expect(normalizeStreamedDslLine("donedone Finished")).toEqual(["done Finished"]);
    expect(normalizeStreamedDslLine("sleep 300continue")).toEqual(["sleep 300", "continue"]);
    expect(normalizeStreamedDslLine("click left 100,200done")).toEqual(["click left 100,200", "done"]);
    expect(normalizeStreamedDslLine("text please continue")).toEqual(["text please continue"]);
    expect(normalizeStreamedDslLine("```dsl")).toEqual([]);
  });

  it("parses Set-of-Mark #N references for click, move, and drag", () => {
    expect(parseOpenDiveLine("click #12").command).toMatchObject({
      kind: "click",
      button: "left",
      count: 1,
      somId: 12
    });
    expect(parseOpenDiveLine("click double #4").command).toMatchObject({
      kind: "click",
      button: "left",
      count: 2,
      somId: 4
    });
    expect(parseOpenDiveLine("click right #7").command).toMatchObject({
      kind: "click",
      button: "right",
      count: 1,
      somId: 7
    });
    expect(parseOpenDiveLine("move #3 @2400").command).toMatchObject({
      kind: "move",
      somId: 3,
      speed: 2400,
      relativeX: false,
      relativeY: false
    });
    expect(parseOpenDiveLine("drag #3 #9").command).toMatchObject({
      kind: "drag",
      fromSomId: 3,
      toSomId: 9
    });
    expect(parseOpenDiveLine("click #0").error).toContain("Invalid SoM element reference");
    expect(parseOpenDiveLine("move #abc").error).toContain("Invalid SoM element reference");
    expect(parseOpenDiveLine("drag #0 #9").error).toContain("Invalid SoM element reference");
  });

  it("strips leaked DeepSeek DSML and full-width model protocol tags cleanly", () => {
    expect(normalizeStreamedDslLine("continue</｜｜DSML｜｜ parameter>")).toEqual(["continue"]);
    expect(normalizeStreamedDslLine("continue</｜DSML｜invoke>")).toEqual(["continue"]);
    expect(normalizeStreamedDslLine("</｜DSML｜function_calls>")).toEqual([]);
    expect(normalizeStreamedDslLine('click #5<｜DSML｜parameter name="x">')).toEqual(["click #5"]);
    expect(parseOpenDiveLine("continue</｜｜DSML｜｜ parameter>").command).toMatchObject({ kind: "continue" });
    expect(parseOpenDiveLine("done All set</｜DSML｜output>").command).toMatchObject({
      kind: "done",
      summary: "All set"
    });
    expect(parseOpenDiveLine("</｜DSML｜function_calls>").ignored).toBe(true);
  });
});
