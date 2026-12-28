// Bumps the version in addon/manifest.json, dates the "Unreleased" part of CHANGELOG.md, commits,
// tags and pushes. Pushing the tag starts the Release workflow, which builds the .xpi and
// update.json and publishes the GitHub release.
// Installed copies then update themselves within about a day.
//
// Usage: npm run release -- patch|minor|major|<x.y.z> [--no-push]
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const MANIFEST = "addon/manifest.json";
const CHANGELOG = "CHANGELOG.md";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const fail = (message) => {
	console.error(message);
	process.exit(1);
};

const [bump, ...flags] = process.argv.slice(2);
if (!bump) fail("Usage: npm run release -- patch|minor|major|<x.y.z> [--no-push]");
if (git("status", "--porcelain")) fail("Commit or stash your changes first.");
if (git("rev-parse", "--abbrev-ref", "HEAD") !== "main") fail("Release from the main branch.");

const text = readFileSync(MANIFEST, "utf8");
const current = JSON.parse(text).version;
const [major, minor, patch] = current.split(".").map(Number);
let next;
if (bump === "major") next = `${major + 1}.0.0`;
else if (bump === "minor") next = `${major}.${minor + 1}.0`;
else if (bump === "patch") next = `${major}.${minor}.${patch + 1}`;
else if (/^\d+\.\d+\.\d+$/.test(bump)) next = bump;
else fail(`Unknown version bump "${bump}".`);

const newer = (a, b) => {
	let x = a.split(".").map(Number);
	let y = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		if (x[i] !== y[i]) return x[i] > y[i];
	}
	return false;
};
if (!newer(next, current)) fail(`${next} is not newer than ${current}.`);
if (git("tag", "--list", `v${next}`)) fail(`Tag v${next} already exists.`);

writeFileSync(MANIFEST, text.replace(`"version": "${current}"`, `"version": "${next}"`));
const changelog = readFileSync(CHANGELOG, "utf8");
const date = new Date().toISOString().slice(0, 10);
writeFileSync(CHANGELOG, changelog.replace(/^## Unreleased$/m, `## Unreleased\n\n## ${next} (${date})`));
execFileSync("npm", ["run", "check"], { stdio: "inherit" });
git("commit", "-am", `Release v${next}`);
git("tag", "-a", `v${next}`, "-m", `v${next}`);
console.log(`Bumped ${current} -> ${next}, committed and tagged v${next}.`);

if (flags.includes("--no-push")) {
	console.log(`Not pushed. To publish: git push origin main v${next}`);
}
else {
	execFileSync("git", ["push", "origin", "main", `v${next}`], { stdio: "inherit" });
	console.log("Pushed. The Release workflow now builds and publishes it.");
}
