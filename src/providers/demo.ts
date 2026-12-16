// Zero-Key Intelligent Interactive Demo Brain (`demo:opendive`)
// Inspects the live DesktopSnapshot and streams authentic OpenDive DSL lines in real time
// with ModelSpeed pacing, Inkwash strokes, glass annotations, and safety confirmation demos.

import type { PlanRequest, PlannerProvider } from "./types.js";

function circlePoints(cx: number, cy: number, rx: number, ry: number, steps = 20): string {
  const pts: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    pts.push(`${Math.round(cx + Math.cos(a) * rx)},${Math.round(cy + Math.sin(a) * ry)}`);
  }
  return pts.join(" ");
}

function arrowPoints(x1: number, y1: number, x2: number, y2: number): string[] {
  const mx = Math.round((x1 + x2) / 2);
  const my = Math.round((y1 + y2) / 2 - 28);
  const angle = Math.atan2(y2 - my, x2 - mx);
  const headLen = 16;
  const h1x = Math.round(x2 - headLen * Math.cos(angle - 0.55));
  const h1y = Math.round(y2 - headLen * Math.sin(angle - 0.55));
  const h2x = Math.round(x2 - headLen * Math.cos(angle + 0.55));
  const h2y = Math.round(y2 - headLen * Math.sin(angle + 0.55));
  return [
    `${x1},${y1} ${mx},${my} ${x2},${y2}`,
    `${h1x},${h1y} ${x2},${y2} ${h2x},${h2y}`
  ];
}

export class DemoOpenDiveProvider implements PlannerProvider {
  readonly id = "demo:opendive";
  readonly name = "OpenDive Interactive Demo Brain";

  async *streamPlan(req: PlanRequest): AsyncIterable<string> {
    const lower = req.prompt.toLowerCase();
    const isGuide = req.settings.mode === "guide";
    const lineDelay =
      req.settings.modelSpeed === "Fastest" ? 35 : req.settings.modelSpeed === "Fast" ? 75 : 130;

    const emit = async function* (lines: string[]) {
      for (const line of lines) {
        if (req.signal.aborted) return;
        yield `${line}\n`;
        await new Promise((r) => setTimeout(r, lineDelay));
      }
    };

    // Scenario 1: Remove duplicate charges (real demo prompt discovered in Skydive binary!)
    if (/duplicate|charge|expense|sheet|budget|重复|账单|表格|去重/.test(lower)) {
      const circle1 = circlePoints(345, 240, 220, 18);
      const circle2 = circlePoints(345, 342, 220, 18);
      const [shaft, head] = arrowPoints(540, 195, 538, 138);
      if (isGuide) {
        yield* emit([
          `label Found 2 duplicate charges in Q4 Expenses (Guide mode)`,
          `annotations.clear`,
          `pen1 @8 #f43f5e 4 ${circle1}`,
          `pen1 @8 #f43f5e 4 ${circle2}`,
          `pen1 @10 #38bdf8 4 ${shaft}`,
          `pen1 @10 #38bdf8 4 ${head}`,
          `text1 #f43f5e 14 74,186:2 duplicate charges detected ($64.50 + $45.00)`,
          `text1 #38bdf8 14 404,70:Click "Remove Duplicate Charges" here`,
          `speak Found two duplicate charges totaling $109.50. Click the highlighted button to remove them.`
        ]);
        return;
      }

      yield* emit([
        `label Scanning Q4 Expenses.xlsx for duplicate charges...`,
        `annotations.clear`,
        `pen1 @12 #f43f5e 4 ${circle1}`,
        `pen1 @12 #f43f5e 4 ${circle2}`,
        `text1 #f43f5e 14 74,186:Duplicates spotted: Coffee Roasters ($64.50) & Figma ($45.00)`,
        `move 538,120`,
        `label Removing duplicate charges...`,
        `click left 538,120`,
        `text1 #10b981 14 410,148:Removed 2 duplicate charges (-$109.50 saved)`,
        `note.write notes.md:# Q4 Expense Audit\\n- Removed duplicate Coffee Roasters ($64.50)\\n- Removed duplicate Figma Pro Seat ($45.00)\\n- Total saved: $109.50`,
        `speak Done! Removed 2 duplicate charges and saved $109.50.`
      ]);
      return;
    }

    // Scenario 2: Risky action triggering Auto-Review / Confirm ring (Buy or Send Email)
    if (/buy|purchase|checkout|order|send|email|支付|下单|购买|发送邮件|发邮件/.test(lower)) {
      const isBuy = /buy|purchase|checkout|order|支付|下单|购买/.test(lower);
      const tx = isBuy ? 1118 : 478;
      const ty = isBuy ? 374 : 677;
      const label = isBuy ? "Buy Now $189" : "Send Summary Email";
      yield* emit([
        `label Preparing sensitive action: ${label}`,
        `annotations.clear`,
        `move ${tx},${ty}`,
        `text1 #f59e0b 14 ${tx - 110},${ty - 46}:Safety Review: confirm before ${label}`,
        `release`,
        `click left ${tx},${ty}`,
        `speak Completed after confirmation.`
      ]);
      return;
    }

    // Scenario 3: Pull up camera reviews (classic Skydive / Opensky voice shopping demo)
    if (/review|camera|safari|shop|browser|评价|评论|相机|浏览器/.test(lower)) {
      const [shaft, head] = arrowPoints(840, 290, 930, 184);
      if (isGuide) {
        yield* emit([
          `label Guiding you to Customer Reviews`,
          `annotations.clear`,
          `pen1 @10 #38bdf8 4 ${shaft}`,
          `pen1 @10 #38bdf8 4 ${head}`,
          `text1 #38bdf8 14 820,296:Click "Customer Reviews (1)" tab here`
        ]);
        return;
      }

      yield* emit([
        `label Opening Customer Reviews in SkyShop...`,
        `annotations.clear`,
        `move 930,167`,
        `click left 930,167`,
        `sleep 140`,
        `bg move @12 720,275`,
        `bg down #fde047 22`,
        `bg move @12 1140,275`,
        `bg up`,
        `text1 #f59e0b 14 716,228:Heads up: the only review is for the WHITE version, not Pink!`,
        `note.write task1/reviews.md:Checked SkyShop reviews for Pink Retro Camera — only 1 review exists and it describes the White variant.`,
        `speak Pulled up the reviews — heads up, the only review is actually for the white version.`
      ]);
      return;
    }

    // Scenario 4: Privacy Shield demo (Bitwarden vault)
    if (/bitwarden|vault|password|secret|密码|保险库/.test(lower)) {
      yield* emit([
        `label Focusing Bitwarden Vault to test Privacy Shield...`,
        `open Bitwarden`,
        `sleep 120`,
        `move 1136,557`,
        `click left 1136,557`
      ]);
      return;
    }

    // Scenario 5: Write into Notes app
    if (/note|write|memo|summary|笔记|备忘录|总结/.test(lower)) {
      const noteText = req.prompt
        .replace(/^(write|add|take)\s+(a\s+)?note(s)?\s*[:,-]?\s*/i, "")
        .replace(/^(记笔记|写备忘录|记录)\s*[:：]?\s*/, "")
        .trim() || "Action items verified via OpenDive real-time session.";
      yield* emit([
        `label Writing into Meeting Notes.md...`,
        `move 240,560`,
        `click left 240,560`,
        `release`,
        `text - ${noteText}`,
        `text1 #10b981 14 70,466:Note appended cleanly`,
        `note.write notes.md:- ${noteText}`
      ]);
      return;
    }

    // Scenario 6: Terminal command
    if (/terminal|run|shell|command|终端|运行/.test(lower)) {
      const cmdToRun = req.prompt.match(/`([^`]+)`/)?.[1] ?? "npm test -- --reporter=dot";
      yield* emit([
        `label Running command in Terminal...`,
        `move 760,675`,
        `click left 760,675`,
        `release`,
        `text ${cmdToRun}`,
        `press enter`,
        `text1 #38bdf8 14 624,458:Command dispatched to zsh`
      ]);
      return;
    }

    // Scenario 7: Guide / Draw / Annotate / Teach tour
    if (/guide|draw|circle|arrow|teach|tour|highlight|画|标注|引导|讲解|演示/.test(lower)) {
      const [s1, h1] = arrowPoints(420, 390, 520, 136);
      const [s2, h2] = arrowPoints(740, 390, 920, 182);
      const c = circlePoints(280, 560, 120, 48);
      yield* emit([
        `label Drawing interactive OpenDive Inkwash guide...`,
        `annotations.clear`,
        `pen1 @10 #38bdf8 4 ${s1}`,
        `pen1 @10 #38bdf8 4 ${h1}`,
        `text1 #38bdf8 14 395,72:1. One-click duplicate expense cleanup`,
        `pen1 @10 #a855f7 4 ${s2}`,
        `pen1 @10 #a855f7 4 ${h2}`,
        `text1 #a855f7 14 820,192:2. Check verified buyer reviews`,
        `pen1 @8 #10b981 4 ${c}`,
        `text1 #10b981 14 140,468:3. Live Notes & VFS sync (hover × to dismiss)`,
        `speak Highlighted three interactive workflows across your desktop.`
      ]);
      return;
    }

    // Fallback: Match any visible AX element by keyword, otherwise annotate center
    const matchedEl = req.snapshot.elements.find(
      (el) =>
        !el.secure &&
        el.label
          .toLowerCase()
          .split(/\s+/)
          .some((word) => word.length > 3 && lower.includes(word))
    );

    if (matchedEl) {
      const cx = Math.round(matchedEl.x + matchedEl.width / 2);
      const cy = Math.round(matchedEl.y + matchedEl.height / 2);
      const ring = circlePoints(cx, cy, Math.max(36, matchedEl.width / 2 + 8), Math.max(20, matchedEl.height / 2 + 8));
      if (isGuide) {
        yield* emit([
          `label Pointing to "${matchedEl.label}"`,
          `pen1 @10 #38bdf8 4 ${ring}`,
          `text1 #38bdf8 14 ${Math.max(20, cx - 80)},${Math.max(24, cy - 42)}:${matchedEl.label}`
        ]);
      } else {
        yield* emit([
          `label Acting on "${matchedEl.label}"`,
          `pen1 @12 #38bdf8 3 ${ring}`,
          `move ${cx},${cy}`,
          `click left ${cx},${cy}`,
          `text1 #10b981 14 ${Math.max(20, cx - 70)},${Math.max(24, cy - 42)}:Clicked ${matchedEl.label}`
        ]);
      }
      return;
    }

    yield* emit([
      `label Ready for "${req.prompt.slice(0, 40)}"`,
      `text1 #38bdf8 15 440,340:OpenDive heard: "${req.prompt.slice(0, 56)}" — try "Remove duplicate charges", "Pull up reviews", or "Draw a guide"!`
    ]);
  }
}
