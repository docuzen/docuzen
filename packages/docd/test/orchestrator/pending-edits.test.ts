// Pending edits are independent of each other: approving one must not block the rest,
// and deleting a comment takes its pending edit with it.
import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProposalService } from "../../src/orchestrator/proposal-service.js";
import { createAnnotation, deleteAnnotation, listProposals } from "../../src/had/index.js";
import { createAnchor } from "../../src/anchor/index.js";
import type { ProposedEdit } from "../../src/agent/types.js";

const now = () => "2026-01-01T00:00:00Z";
const service = new ProposalService({ now });

async function doc(text: string): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), "docuzen-pending-")), "a.md");
  await writeFile(path, text);
  return path;
}
async function propose(path: string, thread: string, edit: Partial<ProposedEdit>, baseBody: string): Promise<string> {
  const { proposal } = await service.submit(path, thread, { rationale: "", ...edit } as ProposedEdit, undefined, { baseBody });
  return proposal.id;
}
const hunk = (oldText: string, newText: string) => ({ hunks: [{ oldText, newText }] });

describe("pending edits from one pass", () => {
  it("can all be approved, in any order", async () => {
    const base = "alpha\n\nbeta\n\ngamma\n";
    const path = await doc(base);
    const a = await propose(path, "c0001", hunk("alpha", "ALPHA"), base);
    const b = await propose(path, "c0002", hunk("beta", "BETA"), base);
    const c = await propose(path, "c0003", hunk("gamma", "GAMMA"), base);
    await service.approve(path, "c0003", c);
    await service.approve(path, "c0001", a);
    await service.approve(path, "c0002", b);
    expect(await readFile(path, "utf8")).toBe("ALPHA\n\nBETA\n\nGAMMA\n");
  });

  it("an edit whose text is gone, or no longer unique, is still refused and stays pending", async () => {
    const base = "alpha\n\nbeta\n";
    const path = await doc(base);
    const gone = await propose(path, "c0001", hunk("alpha", "ALPHA"), base);
    const twice = await propose(path, "c0002", hunk("beta", "BETA"), base);
    await writeFile(path, "beta\n\nbeta\n");
    await expect(service.approve(path, "c0001", gone)).rejects.toThrow(/document changed/);
    await expect(service.approve(path, "c0002", twice)).rejects.toThrow(/document changed/);
    expect(await readFile(path, "utf8")).toBe("beta\n\nbeta\n");
    expect((await listProposals(path)).map((p) => p.status)).toEqual(["pending", "pending"]);
  });

  it("a full rewrite is still refused once the document changed", async () => {
    const base = "alpha\n\nbeta\n";
    const path = await doc(base);
    const a = await propose(path, "c0001", hunk("alpha", "ALPHA"), base);
    const all = await propose(path, "c0002", { fullRewrite: "new\n" }, base);
    await service.approve(path, "c0001", a);
    await expect(service.approve(path, "c0002", all)).rejects.toThrow(/document changed/);
  });
});

it("deleting a comment discards its pending edits and no other thread's", async () => {
  const base = "alpha\n\nbeta\n";
  const path = await doc(base);
  const mine = await createAnnotation(path, { kind: "comment", anchor: createAnchor(base, 0, 5) }, { now: now() });
  const other = await createAnnotation(path, { kind: "comment", anchor: createAnchor(base, 7, 11) }, { now: now() });
  await propose(path, mine.id, hunk("alpha", "x"), base);
  await propose(path, other.id, hunk("beta", "y"), base);
  await deleteAnnotation(path, mine.id);
  expect((await listProposals(path)).filter((p) => p.status === "pending").map((p) => p.threadId)).toEqual([other.id]);
});
