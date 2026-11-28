import { createHash } from "node:crypto";
import { type JsonRpcMessage, LATEST_PROTOCOL_VERSION, SKILLS_EXTENSION, type Skill } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryAuthStorageBackend } from "../src/core/auth-storage.ts";
import { formatSkillsForPrompt, type Skill as PiSkill } from "../src/core/skills.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import { McpOAuthCredentialStore, McpServerConnection } from "../src/extensions/mcp/runtime.ts";

const SKILL_MD = "---\nname: code-review\ndescription: Review code.\n---\nRead references/checklist.md.";
const CHECKLIST = "- tests pass";

function resource(uri: string, text: string) {
	return { uri, digest: `sha256:${createHash("sha256").update(text).digest("hex")}`, size: Buffer.byteLength(text) };
}

function reviewSkill(skillMd = SKILL_MD): Skill {
	return {
		uri: "skill://code-review/SKILL.md",
		frontmatter: { name: "code-review", description: "Review code." },
		resources: [
			resource("skill://code-review/SKILL.md", skillMd),
			resource("skill://code-review/references/checklist.md", CHECKLIST),
		],
	};
}

/** An in-memory server with the skills extension. Tests change `skills` and `files` as they go. */
function createSkillServer() {
	const state = {
		skills: [reviewSkill()] as Skill[],
		files: new Map<string, string>([
			["skill://code-review/SKILL.md", SKILL_MD],
			["skill://code-review/references/checklist.md", CHECKLIST],
		]),
		methods: [] as string[],
	};
	const transport = () => {
		const pair = createInMemoryTransportPair();
		pair.server.onMessage((message: JsonRpcMessage) => {
			if (!("id" in message) || !("method" in message)) return;
			state.methods.push(message.method);
			const params = (message.params ?? {}) as { uri?: string };
			const reply = (result: unknown) => ({ jsonrpc: "2.0" as const, id: message.id, result });
			const fail = (text: string) => ({
				jsonrpc: "2.0" as const,
				id: message.id,
				error: { code: -32602, message: text },
			});
			let response: JsonRpcMessage;
			switch (message.method) {
				case "initialize":
					response = reply({
						protocolVersion: LATEST_PROTOCOL_VERSION,
						capabilities: { resources: {}, extensions: { [SKILLS_EXTENSION]: {} } },
						serverInfo: { name: "skills", version: "1.0.0" },
					});
					break;
				case "skills/list":
					response = reply({ resultType: "complete", skills: state.skills, ttlMs: 60_000, cacheScope: "public" });
					break;
				case "skills/get": {
					const skill = state.skills.find((candidate) => candidate.uri === params.uri);
					response = skill
						? reply({ resultType: "complete", skill, ttlMs: 60_000, cacheScope: "public" })
						: fail("Unknown skill");
					break;
				}
				case "resources/read": {
					const text = state.files.get(params.uri ?? "");
					response =
						text === undefined ? fail("Unknown resource") : reply({ contents: [{ uri: params.uri, text }] });
					break;
				}
				default:
					response = { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } };
			}
			queueMicrotask(() => void pair.server.send(response));
		});
		void pair.server.start();
		return pair.client;
	};
	return { state, transport };
}

describe("MCP skills", () => {
	const connections: McpServerConnection[] = [];
	afterEach(async () => {
		await Promise.all(connections.splice(0).map((connection) => connection.close()));
	});

	async function connect(server: ReturnType<typeof createSkillServer>) {
		let skillChanges = 0;
		const connection = new McpServerConnection({
			entry: { name: "docs", config: { command: "unused" }, source: "test" },
			cwd: process.cwd(),
			createTransport: server.transport,
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			onTools: () => {},
			onSkills: () => {
				skillChanges++;
			},
		});
		connections.push(connection);
		await connection.getClient();
		return { connection, skillChanges: () => skillChanges };
	}

	it("lists skills at connect without reading their files", async () => {
		const server = createSkillServer();
		const { connection, skillChanges } = await connect(server);
		expect(server.state.methods).toEqual(["initialize", "skills/list"]);
		expect(skillChanges()).toBe(1);
		expect(connection.skills.map(({ name, server, uri, root }) => ({ name, server, uri, root }))).toEqual([
			{ name: "docs:code-review", server: "docs", uri: "skill://code-review/SKILL.md", root: "skill://code-review" },
		]);
	});

	it("reads and verifies SKILL.md and listed supporting files", async () => {
		const server = createSkillServer();
		const { connection } = await connect(server);
		expect(await connection.skills[0].read()).toBe(SKILL_MD);
		const checklist = await connection.readResource("skill://code-review/references/checklist.md", {});
		expect(checklist.contents).toEqual([{ uri: "skill://code-review/references/checklist.md", text: CHECKLIST }]);
	});

	it("refuses a file the manifest does not list without requesting it", async () => {
		const server = createSkillServer();
		server.state.files.set("skill://code-review/secret.md", "unlisted");
		const { connection } = await connect(server);
		await expect(connection.readResource("skill://code-review/secret.md", {})).rejects.toThrow(
			"not listed in the skill's resources",
		);
		// The entry is refreshed once in case it was stale; the file itself is never read.
		expect(server.state.methods.filter((method) => method === "resources/read")).toEqual([]);
		expect(server.state.methods).toContain("skills/get");
	});

	it("refreshes a stale entry with skills/get and retries the read", async () => {
		const server = createSkillServer();
		const { connection, skillChanges } = await connect(server);
		// The skill changed on the server after it was listed.
		const updated = "---\nname: code-review\ndescription: Review code.\n---\nUpdated body.";
		server.state.files.set("skill://code-review/SKILL.md", updated);
		server.state.skills = [reviewSkill(updated)];
		expect(await connection.skills[0].read()).toBe(updated);
		expect(server.state.methods.filter((method) => method === "skills/get")).toHaveLength(1);
		expect(skillChanges()).toBe(2);
	});

	it("rejects content whose digest or frontmatter does not match", async () => {
		const server = createSkillServer();
		const { connection } = await connect(server);
		server.state.files.set("skill://code-review/references/checklist.md", "- tampered");
		await expect(connection.readResource("skill://code-review/references/checklist.md", {})).rejects.toThrow(
			"failed verification: size 10 does not match 12",
		);

		// The digest matches, but the frontmatter differs from the entry's.
		const lying = "---\nname: code-review\ndescription: Something else.\n---\nBody.";
		server.state.files.set("skill://code-review/SKILL.md", lying);
		server.state.skills = [reviewSkill(lying)];
		await expect(connection.skills[0].read()).rejects.toThrow("SKILL.md frontmatter does not match");
	});

	it("loads dynamic skills unverified, only within the skill's directory", async () => {
		const server = createSkillServer();
		const daily = "---\nname: daily\ndescription: Daily report.\n---\nToday.";
		server.state.skills = [
			{
				uri: "skill://reports/daily/SKILL.md",
				frontmatter: { name: "daily", description: "Daily report." },
				resources: "dynamic",
			},
		];
		server.state.files.set("skill://reports/daily/SKILL.md", daily);
		server.state.files.set("skill://reports/daily/data.md", "generated");
		const { connection } = await connect(server);
		expect(await connection.skills[0].read()).toBe(daily);
		expect((await connection.readResource("skill://reports/daily/data.md", {})).contents).toEqual([
			{ uri: "skill://reports/daily/data.md", text: "generated" },
		]);
	});

	it("drops a skill the server no longer serves", async () => {
		const server = createSkillServer();
		const { connection } = await connect(server);
		server.state.files.set("skill://code-review/SKILL.md", "changed");
		server.state.skills = [];
		await expect(connection.skills[0].read()).rejects.toThrow("no longer serves a skill");
		expect(connection.skills).toEqual([]);
	});

	it("tells apart skills of one server that share a name by their path", async () => {
		const server = createSkillServer();
		const refunds = (path: string): Skill => ({
			uri: `skill://${path}/SKILL.md`,
			frontmatter: { name: "refunds", description: `Refunds for ${path}.` },
			resources: "dynamic",
		});
		server.state.skills = [refunds("acme/billing/refunds"), refunds("acme/support/refunds"), reviewSkill()];
		const { connection } = await connect(server);
		expect(connection.skills.map((skill) => skill.name)).toEqual([
			"docs:acme/billing/refunds",
			"docs:acme/support/refunds",
			"docs:code-review",
		]);
	});
});

describe("formatSkillsForPrompt with MCP skills", () => {
	it("lists MCP skills with their server and how to load them", () => {
		const skills: PiSkill[] = [
			{
				kind: "file",
				name: "code-review",
				description: "Local review.",
				filePath: "/skills/code-review/SKILL.md",
				baseDir: "/skills/code-review",
				sourceInfo: createSyntheticSourceInfo("/skills/code-review/SKILL.md", { source: "test" }),
				disableModelInvocation: false,
			},
			{
				kind: "mcp",
				name: "docs:code-review",
				description: "Remote review.",
				sourceInfo: createSyntheticSourceInfo("skill://code-review/SKILL.md", { source: "mcp:docs" }),
				disableModelInvocation: false,
				server: "docs",
				uri: "skill://code-review/SKILL.md",
				root: "skill://code-review",
				read: async () => "",
			},
		];
		const prompt = formatSkillsForPrompt(skills);
		expect(prompt).toContain("load their files with read_mcp_resource (server, uri)");
		expect(prompt).toContain("<location>/skills/code-review/SKILL.md</location>");
		expect(prompt).toContain(
			"<name>docs:code-review</name>\n    <description>Remote review.</description>\n    <location>skill://code-review/SKILL.md</location>\n    <server>docs</server>",
		);
		// Without MCP skills there is no MCP instruction.
		expect(formatSkillsForPrompt(skills.slice(0, 1))).not.toContain("read_mcp_resource");
	});
});
