// Sub-millisecond Bilingual (English + 中文) Instant Local Command Grammar
// Executes common desktop actions immediately without waiting for an LLM round-trip,
// while still routing through the exact same Safety Gate and Execution Mode.

import { isPureAppLaunchTarget, stripMacOSAppSuffixes } from "./hybrid-executor.js";

export interface InstantMatch {
  commands: string[];
  label: string;
  repeatable?: boolean;
}

export class InstantCommandMatcher {
  private lastMatch: InstantMatch | null = null;

  match(input: string, cursor: { x: number; y: number } = { x: 640, y: 360 }): InstantMatch | null {
    const raw = input.trim();
    if (!raw) return null;
    const lower = raw.toLowerCase();

    // Repeat previous command ("again", "a little more", "再来一次", "再滚一点")
    if (
      /^(again|more|a little more|one more|repeat|再来一次|继续|再多一点|再滚一点)$/.test(lower) &&
      this.lastMatch?.repeatable
    ) {
      return this.lastMatch;
    }

    // Clear annotations
    if (/^(clear|clear drawings|clear annotations|erase all|清除标注|清空画布|擦除标注|清除画板)$/.test(lower)) {
      return { commands: ["annotations.clear"], label: "Clearing screen annotations" };
    }

    // Scroll down / up / left / right
    if (/^(scroll down|page down|向下滚动|往下滚|往下翻|下滚)$/.test(lower)) {
      const m: InstantMatch = { commands: ["scroll 320"], label: "Scrolling down", repeatable: true };
      this.lastMatch = m;
      return m;
    }
    if (/^(scroll up|page up|向上滚动|往上滚|往上翻|上滚)$/.test(lower)) {
      const m: InstantMatch = { commands: ["scroll -320"], label: "Scrolling up", repeatable: true };
      this.lastMatch = m;
      return m;
    }
    if (/^(scroll right|向右滚动|往右滚)$/.test(lower)) {
      const m: InstantMatch = { commands: ["scroll 0,280"], label: "Scrolling right", repeatable: true };
      this.lastMatch = m;
      return m;
    }
    if (/^(scroll left|向左滚动|往左滚)$/.test(lower)) {
      const m: InstantMatch = { commands: ["scroll 0,-280"], label: "Scrolling left", repeatable: true };
      this.lastMatch = m;
      return m;
    }

    // Browser / tab / zoom shortcuts
    if (/^(next tab|下一个标签|切换标签)$/.test(lower)) {
      const m: InstantMatch = { commands: ["press ctrl+tab"], label: "Next tab", repeatable: true };
      this.lastMatch = m;
      return m;
    }
    if (/^(previous tab|prev tab|上一个标签)$/.test(lower)) {
      const m: InstantMatch = { commands: ["press ctrl+shift+tab"], label: "Previous tab", repeatable: true };
      this.lastMatch = m;
      return m;
    }
    if (/^(new tab|新建标签页|打开新标签)$/.test(lower)) {
      return { commands: ["press cmd+t"], label: "Opening new tab" };
    }
    if (/^(zoom in|放大)$/.test(lower)) {
      const m: InstantMatch = { commands: ["press cmd+="], label: "Zooming in", repeatable: true };
      this.lastMatch = m;
      return m;
    }
    if (/^(zoom out|缩小)$/.test(lower)) {
      const m: InstantMatch = { commands: ["press cmd+-"], label: "Zooming out", repeatable: true };
      this.lastMatch = m;
      return m;
    }
    if (/^(copy|复制)$/.test(lower)) {
      return { commands: ["selection copy"], label: "Copying selection" };
    }
    if (/^(paste|粘贴)$/.test(lower)) {
      return { commands: ["selection paste"], label: "Pasting clipboard" };
    }
    if (/^(undo|撤销)$/.test(lower)) {
      return { commands: ["press cmd+z"], label: "Undoing last action" };
    }

    // Direct press chord: "press cmd+t" / "按 ctrl+c"
    const pressMatch = raw.match(/^(?:press|按|按下)\s+([a-zA-Z0-9+_-]+)$/i);
    if (pressMatch) {
      return {
        commands: [`press ${pressMatch[1].toLowerCase()}`],
        label: `Pressing ${pressMatch[1]}`
      };
    }

    // Direct click / double click / right click
    if (/^(click|点击)$/.test(lower)) {
      return { commands: ["click"], label: "Clicking at cursor" };
    }
    if (/^(double click|双击)$/.test(lower)) {
      return { commands: ["click double"], label: "Double clicking at cursor" };
    }
    if (/^(right click|右键|右键点击)$/.test(lower)) {
      return { commands: ["click right"], label: "Right clicking at cursor" };
    }

    // Direct type: "type hello world" / "输入 你好"
    const typeMatch = raw.match(/^(?:type|输入|打字)\s+(.+)$/i);
    if (typeMatch) {
      return {
        commands: ["release", `text ${typeMatch[1]}`],
        label: `Typing "${typeMatch[1].slice(0, 24)}"`
      };
    }

    // Direct glass annotation: "label Hello" / "标注 这里" / "label Hello at 420,240"
    const labelMatch = raw.match(/^(?:label|annotate|标注)\s+(.+?)(?:\s+(?:at|在)\s+(\d+,\d+))?$/i);
    if (labelMatch) {
      const body = labelMatch[1].trim();
      const coords = labelMatch[2] ?? `${Math.round(cursor.x)},${Math.round(cursor.y)}`;
      return {
        commands: [`text1 #38bdf8 16 ${coords}:${body}`],
        label: `Placing glass annotation "${body}"`
      };
    }

    // Direct open app: "open Notes" / "打开 备忘录"
    const openMatch = raw.match(/^(?:open|launch|打开)\s+([a-zA-Z0-9\u4e00-\u9fa5 ._-]{1,36})$/i);
    if (openMatch) {
      const normalizedTarget = stripMacOSAppSuffixes(openMatch[1].trim());
      if (isPureAppLaunchTarget(normalizedTarget) && normalizedTarget.split(/\s+/).length <= 2) {
        return {
          commands: [`open ${normalizedTarget}`],
          label: `Opening ${normalizedTarget}`
        };
      }
    }

    return null;
  }
}
