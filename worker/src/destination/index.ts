import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DigestFailure } from "../digest-failure.js";
import type { Destination } from "./destination.js";
import { toHeptabaseMarkdown } from "./heptabase.js";
import { deliverToNotion } from "./notion.js";

export type * from "./destination.js";

const execute = promisify(execFile);

const TAG_NAME = "YouTube";

/**
 * Reads the ID of the tag named exactly `name` from `heptabase tag list` output, whose content has one line per tag
 * such as `tag "YouTube" [<uuid>] 30 cards`. The CLI's name filter also matches longer names, so the match is exact.
 */
export function findTagId(stdout: string, name: string): string {
  const listing: unknown = JSON.parse(stdout);
  const content =
    typeof listing === "object" && listing !== null && "content" in listing && typeof listing.content === "string"
      ? listing.content
      : "";
  for (const line of content.split("\n")) {
    const match = /^\s*tag "(.*)" \[([0-9a-f-]{36})\]/i.exec(line);
    if (match?.[1] === name && match[2]) return match[2];
  }
  throw new Error(`Heptabase has no tag named ${name}`);
}

export function createDestination(): Destination {
  return {
    async deliver(digest) {
      if (digest.destination === "notion") return deliverToNotion(digest);
      const folder = await mkdtemp(join(tmpdir(), "yt-digest-delivery-"));
      let started = false;
      async function run(args: string[]): Promise<string> {
        try {
          return (await execute("heptabase", args, { timeout: 90_000 })).stdout;
        } catch (error) {
          const stderr = error instanceof Error && "stderr" in error ? String(error.stderr) : "";
          if (started || !stderr.includes("Heptabase CLI cannot connect to the desktop app.")) throw error;
          started = true;
          await execute("heptabase", ["start"], { timeout: 90_000 });
          return (await execute("heptabase", args, { timeout: 90_000 })).stdout;
        }
      }
      try {
        // Looked up before the note exists, so a missing tag fails without leaving an untagged card behind.
        const tagId = findTagId(await run(["tag", "list", "--name-filter", TAG_NAME]), TAG_NAME);
        const contentFile = join(folder, "digest.md");
        await writeFile(contentFile, toHeptabaseMarkdown(digest), { mode: 0o600 });
        const stdout = await run(["note", "create", "--content-file", contentFile]);
        const note: unknown = JSON.parse(stdout);
        if (
          typeof note !== "object" ||
          note === null ||
          !("id" in note) ||
          typeof note.id !== "string" ||
          !note.id.trim()
        ) {
          throw new Error("Heptabase did not return a note id");
        }
        await run(["tag", "add", "--tag-id", tagId, note.id]);
      } catch (cause) {
        throw new DigestFailure("Heptabase delivery failed", { cause });
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
  };
}
