export const TITLE = "Alpha Omicron PC '26";

export type Member = { id: string; name: string };

const NAMES = [
  "Alex",
  "Sebastian",
  "Adrian",
  "Ishaan",
  "Husam",
  "Will",
  "Aja",
  "Landon",
  "Matheus",
  "Martin",
  "Kaden",
  "Kyle",
  "Hayden",
  "Declan",
  "Tucker",
  "Micah",
  "Wyatt",
  "Jett",
  "James",
  "Tristan",
  "Xander",
  "Emilio",
  "Kyan",
  "Berk",
  "Gabe",
  "Luca",
  "Chase",
] as const;

export const MEMBERS: Member[] = NAMES.map((name) => ({
  id: name.toLowerCase(),
  name,
}));

export const MEMBER_IDS: string[] = MEMBERS.map((m) => m.id);

export const OWNER_ID = "chase";

/** The pledges the bot tracks (everyone but the owner), in config order.
 *  Garrett and Aden dropped on 2026-12-01 and were removed. */
export const TRACKED_MEMBERS: Member[] = MEMBERS.filter((m) => m.id !== OWNER_ID);

export function memberName(id: string): string {
  return MEMBERS.find((m) => m.id === id)?.name ?? id;
}

export const POSITIONS = ["Door", "Roam", "Bar", "Fire Alarm"] as const;
export type Position = (typeof POSITIONS)[number];

export const WEIGHTS = { 1: "Chill", 2: "Normal", 3: "Rough" } as const;
export type Weight = keyof typeof WEIGHTS;

export const TZ = "America/Los_Angeles";
