/**
 * Skills that MCP servers serve through the skills extension (`io.modelcontextprotocol/skills`):
 * naming them for pi, finding the skill a resource belongs to, and verifying files against the
 * skill's manifest. Files are fetched only when read; verification needs no other request.
 */

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
	BlobResourceContents,
	Skill as McpSkillEntry,
	ReadResourceResult,
	TextResourceContents,
} from "@earendil-works/pi-mcp";
import type { McpSkill } from "../../core/skills.ts";
import { createSyntheticSourceInfo } from "../../core/source-info.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";

const SKILL_FILE = "/SKILL.md";

/** The skill's directory: its `SKILL.md` URI without `/SKILL.md`. */
export function skillRoot(skill: McpSkillEntry): string {
	return skill.uri.slice(0, -SKILL_FILE.length);
}

/**
 * pi skills for one server's entries. Names are `<server>:<name>`, so they never shadow a file skill
 * or another server's skill. Entries of one server that share a name are told apart by their path
 * instead: the spec forbids dropping either.
 */
export function toMcpSkills(
	server: string,
	entries: readonly McpSkillEntry[],
	read: (entry: McpSkillEntry, signal: AbortSignal | undefined) => Promise<string>,
): McpSkill[] {
	const counts = new Map<string, number>();
	for (const entry of entries) counts.set(entry.frontmatter.name, (counts.get(entry.frontmatter.name) ?? 0) + 1);
	return entries.map((entry) => {
		const root = skillRoot(entry);
		const label = counts.get(entry.frontmatter.name) === 1 ? entry.frontmatter.name : skillPath(root);
		return {
			kind: "mcp",
			name: `${server}:${label}`,
			description: entry.frontmatter.description,
			sourceInfo: createSyntheticSourceInfo(entry.uri, { source: `mcp:${server}` }),
			disableModelInvocation: entry.frontmatter["disable-model-invocation"] === true,
			server,
			uri: entry.uri,
			root,
			read: (signal) => read(entry, signal),
		};
	});
}

/** The root without its scheme: `skill://acme/billing/refunds` → `acme/billing/refunds`. */
function skillPath(root: string): string {
	const scheme = root.indexOf("://");
	return scheme === -1 ? root : root.slice(scheme + 3);
}

/**
 * The skill whose directory holds `uri`. A nested skill's files also belong to the enclosing skill;
 * the innermost one, with the longest root, wins.
 */
export function findSkill(entries: readonly McpSkillEntry[], uri: string): McpSkillEntry | undefined {
	let found: McpSkillEntry | undefined;
	for (const entry of entries) {
		const root = skillRoot(entry);
		if (!uri.startsWith(`${root}/`)) continue;
		if (!found || root.length > skillRoot(found).length) found = entry;
	}
	return found;
}

/**
 * Why `uri` may not be read for `skill`, before reading it: a manifest lists every file, so an
 * unlisted one is a change to the skill. Undefined when it may be read.
 */
export function unlistedReason(skill: McpSkillEntry, uri: string): string | undefined {
	if (skill.resources === "dynamic") return undefined;
	return skill.resources.some((resource) => resource.uri === uri) ? undefined : "not listed in the skill's resources";
}

/**
 * Why a read of `uri` does not match `skill`, or undefined when it does: one contents item for the
 * URI, with the manifest's size and digest, and for `SKILL.md` the entry's frontmatter. Skills
 * whose resources are `"dynamic"` publish no digests; only their frontmatter is checked.
 */
export function verificationFailure(skill: McpSkillEntry, uri: string, result: ReadResourceResult): string | undefined {
	if (result.contents.length !== 1 || result.contents[0].uri !== uri) return "expected one contents item for the URI";
	const bytes = rawBytes(result.contents[0]);
	if (skill.resources !== "dynamic") {
		const listed = skill.resources.find((resource) => resource.uri === uri);
		if (!listed) return "not listed in the skill's resources";
		if (bytes.length !== listed.size) return `size ${bytes.length} does not match ${listed.size}`;
		const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
		if (digest !== listed.digest) return "digest does not match";
	}
	if (uri !== skill.uri) return undefined;
	let frontmatter: Record<string, unknown>;
	try {
		({ frontmatter } = parseFrontmatter<Record<string, unknown>>(bytes.toString("utf-8")));
	} catch {
		return "SKILL.md frontmatter does not parse";
	}
	return isDeepStrictEqual(frontmatter, skill.frontmatter) ? undefined : "SKILL.md frontmatter does not match";
}

/**
 * The file's raw bytes: digests and sizes cover these, not the decoded text. `in` tells the MCP wire
 * shapes apart: the protocol tags text and blob contents only by their field.
 */
function rawBytes(contents: TextResourceContents | BlobResourceContents): Buffer {
	return "text" in contents ? Buffer.from(contents.text, "utf-8") : Buffer.from(contents.blob, "base64");
}

/** The text of a verified read: its single contents item, decoded as UTF-8. */
export function verifiedText(result: ReadResourceResult): string {
	return rawBytes(result.contents[0]).toString("utf-8");
}
