// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { dailyChallenge, medalTimes, type DailyBoard } from "@racing/shared";
import { DailyBanner, shareText } from "./daily-banner";

describe("shareText", () => {
  const challenge = {
    ...dailyChallenge(Date.parse("2027-02-22T12:00:00Z")),
    number: 142,
    track: "sunset-ridge",
    difficulty: "medium",
  } as const;

  it("is the Daily number and the best time, with no spoilers", () => {
    expect(shareText(challenge, 62310)).toBe("Sunset Ridge Daily #142 · 1:02.31");
  });

  it("ends with the Medal the time earns on the challenge's board", () => {
    const times = medalTimes(challenge.track, challenge.difficulty)!;
    expect(shareText(challenge, times.gold)).toMatch(/ · 🥇$/);
    expect(shareText(challenge, times.author)).toMatch(/ · 💎$/);
    // Slower than Bronze: the line ends at the time.
    expect(shareText(challenge, times.bronze + 10)).toMatch(/ · \d:\d\d\.\d\d$/);
  });

  it("truncates the time to centiseconds instead of rounding", () => {
    expect(shareText(challenge, 59999)).toBe("Sunset Ridge Daily #142 · 0:59.99");
  });
});

describe("DailyBanner", () => {
  it("preserves unchanged intro and top list DOM nodes across repeated updates", () => {
    const parent = document.createElement("div");
    const banner = new DailyBanner(parent, () => {});
    const board: DailyBoard = {
      challenge: {
        number: 142,
        date: "2027-02-22",
        track: "sunset-ridge",
        difficulty: "medium",
        variant: "hatchback-sports",
        scene: "sunset",
      },
      entries: [{ name: "Ana", timeMs: 61000 }],
    };
    banner.setDriver("Ben");
    banner.setBoard(board);
    const introHeading = parent.querySelector(".daily-track");
    const firstRow = parent.querySelector(".daily-top li");

    expect(introHeading?.textContent).toContain("Sunset Ridge");
    expect(firstRow?.textContent).toContain("Ana");
    banner.setBoard(structuredClone(board));
    expect(parent.querySelector(".daily-track")).toBe(introHeading);
    expect(parent.querySelector(".daily-top li")).toBe(firstRow);
  });
});
