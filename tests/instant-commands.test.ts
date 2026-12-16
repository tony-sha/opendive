import { describe, expect, it } from "vitest";
import { InstantCommandMatcher } from "../src/core/instant-commands.js";

describe("Bilingual Sub-Millisecond Instant Command Grammar", () => {
  it("matches English and Chinese scroll & repeatable commands", () => {
    const matcher = new InstantCommandMatcher();
    const zh = matcher.match("向下滚动");
    expect(zh?.commands).toEqual(["scroll 320"]);

    const again = matcher.match("再来一次");
    expect(again?.commands).toEqual(["scroll 320"]);

    const enAgain = matcher.match("again");
    expect(enAgain?.commands).toEqual(["scroll 320"]);
  });

  it("matches label, press, clear annotations, and typing commands", () => {
    const matcher = new InstantCommandMatcher();
    expect(matcher.match("press cmd+t")?.commands).toEqual(["press cmd+t"]);
    expect(matcher.match("清除标注")?.commands).toEqual(["annotations.clear"]);
    expect(matcher.match("type Hello OpenDive")?.commands).toEqual(["release", "text Hello OpenDive"]);
    expect(matcher.match("label Look here at 300,220")?.commands).toEqual([
      "text1 #38bdf8 16 300,220:Look here"
    ]);
  });

  it("routes complex natural-language requests to the planner instead of instant grammar", () => {
    const matcher = new InstantCommandMatcher();
    expect(matcher.match("Remove the duplicate charges from my Q4 expenses")).toBeNull();
    expect(matcher.match("Can you pull up the reviews for the pink camera?")).toBeNull();
  });
});
