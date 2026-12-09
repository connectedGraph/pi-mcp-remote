/**
 * Shell helpers vendored from pi-coding-agent 1.7.0 `src/utils/shell.ts` (MIT).
 *
 * Changes: pi's `getShellEnv()` prepends pi's own bin directory to PATH and reads
 * its config; the MCP server has no such directory, so the base env is process.env
 * plus whatever the server config adds.
 */
import { accessSync, constants } from "node:fs";
import { delimiter, join, win32 } from "node:path";
import { spawn, spawnSync } from "node:child_process";

function isLegacyWslBashPath(path: string): boolean {
	const normalized = win32.normalize(path).toLowerCase();
	const systemRoot = process.env.SystemRoot;
	if (systemRoot) {
		if (!/^[a-z]:[\\/]/i.test(systemRoot)) return false;
		return ["System32", "Sysnative"].some(
			(directory) => normalized === win32.join(systemRoot, directory, "bash.exe").toLowerCase(),
		);
	}
	return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

function getBashShellConfig(shell: string): { shell: string; args: string[]; commandTransport?: "stdin" } {
	return isLegacyWslBashPath(shell) ? { shell, args: ["-s"], commandTransport: "stdin" } : { shell, args: ["-c"] };
}

function shellPathExists(path: string): boolean {
	try {
		accessSync(path, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

function findExecutableOnPath(executable: string): string | null {
	if (process.platform === "win32") {
		try {
			const result = spawnSync("where", [executable], { encoding: "utf-8", timeout: 5000, windowsHide: true });
			if (result.status === 0 && result.stdout) {
				const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
				if (firstMatch && shellPathExists(firstMatch)) return firstMatch;
			}
		} catch {
			// ignore
		}
		return null;
	}
	try {
		const result = spawnSync("which", [executable], { encoding: "utf-8", timeout: 5000 });
		if (result.status === 0 && result.stdout) {
			const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
			if (firstMatch) return firstMatch;
		}
	} catch {
		// ignore
	}
	return null;
}

const GIT_FOR_WINDOWS_SHELL_SUFFIX = win32.join("usr", "bin", "sh.exe");

function findGitBashOfGitOnPath(): string | null {
	const git = findExecutableOnPath("git.exe");
	if (!git) return null;
	const result = spawnSync(git, ["var", "GIT_SHELL_PATH"], { encoding: "utf-8", timeout: 5000, windowsHide: true });
	if (result.status !== 0) return null;
	const gitShell = win32.normalize(result.stdout.trim());
	if (!gitShell.toLowerCase().endsWith(`\\${GIT_FOR_WINDOWS_SHELL_SUFFIX}`)) return null;
	const bash = win32.join(gitShell.slice(0, -GIT_FOR_WINDOWS_SHELL_SUFFIX.length), "bin", "bash.exe");
	return shellPathExists(bash) ? bash : null;
}

export interface ShellConfig {
	shell: string;
	args: string[];
	commandTransport?: "stdin";
}

/**
 * Resolution order: user-specified shellPath, then platform defaults
 * (Git Bash / bash on PATH / sh on Unix).
 */
export function getShellConfig(customShellPath?: string): ShellConfig {
	if (customShellPath) {
		if (shellPathExists(customShellPath)) return getBashShellConfig(customShellPath);
		throw new Error(`Custom shell path not found: ${customShellPath}`);
	}
	if (process.platform === "win32") {
		const paths: string[] = [];
		const programFiles = process.env.ProgramFiles;
		if (programFiles) paths.push(`${programFiles}\\Git\\bin\\bash.exe`);
		const programFilesX86 = process.env["ProgramFiles(x86)"];
		if (programFilesX86) paths.push(`${programFilesX86}\\Git\\bin\\bash.exe`);
		for (const path of paths) {
			if (shellPathExists(path)) return getBashShellConfig(path);
		}
		const gitBash = findGitBashOfGitOnPath();
		if (gitBash) return getBashShellConfig(gitBash);
		const bashOnPath = findExecutableOnPath("bash.exe");
		if (bashOnPath) return getBashShellConfig(bashOnPath);
		throw new Error(
			`No bash shell found. Install Git for Windows, add bash to PATH, or set PI_MCP_SHELL_PATH.`,
		);
	}
	if (shellPathExists("/bin/bash")) return getBashShellConfig("/bin/bash");
	const bashOnPath = findExecutableOnPath("bash");
	if (bashOnPath) return getBashShellConfig(bashOnPath);
	return { shell: "sh", args: ["-c"] };
}

/** Base environment for shell commands. */
export function getShellEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
	const env = { ...process.env, ...extra };
	// Make sure a sane PATH exists even when the service was started from a bare environment.
	const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	if (!env[pathKey]) {
		env[pathKey] = [
			"/usr/local/sbin",
			"/usr/local/bin",
			"/usr/sbin",
			"/usr/bin",
			"/sbin",
			"/bin",
			join(process.env.HOME ?? "", ".local", "bin"),
		]
			.filter(Boolean)
			.join(delimiter);
	}
	// Never let a non-interactive shell wait for a TTY.
	env.PI_MCP = "1";
	return env;
}

/**
 * Sanitize binary output for display/storage: remove control characters (except
 * tab/newline/carriage return) and the unicode interlinear annotation characters.
 */
export function sanitizeBinaryOutput(str: string): string {
	return str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "");
}

const trackedDetachedChildPids = new Set<number>();

export function trackDetachedChildPid(pid: number): void {
	trackedDetachedChildPids.add(pid);
}

export function untrackDetachedChildPid(pid: number): void {
	trackedDetachedChildPids.delete(pid);
}

function getTaskkillPath(): string {
	return join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
}

/** Kill a process and all its children (cross-platform). */
export function killProcessTree(pid: number): void {
	if (process.platform === "win32") {
		try {
			const child = spawn(getTaskkillPath(), ["/F", "/T", "/PID", String(pid)], {
				stdio: "ignore",
				detached: true,
				windowsHide: true,
			});
			child.once("error", () => {});
		} catch {
			// ignore
		}
		return;
	}
	if (process.platform === "darwin") {
		try {
			process.kill(-pid, "SIGSTOP");
		} catch {
			// best effort
		}
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// already dead
		}
	}
}

/** Kill every tracked shell process tree (called on server shutdown). */
export function killTrackedDetachedChildren(): void {
	if (trackedDetachedChildPids.size === 0) return;
	if (process.platform === "win32") {
		const pidArgs = [...trackedDetachedChildPids].flatMap((pid) => ["/PID", String(pid)]);
		spawnSync(getTaskkillPath(), ["/F", "/T", ...pidArgs], { stdio: "ignore", timeout: 2000, windowsHide: true });
	} else {
		for (const pid of trackedDetachedChildPids) killProcessTree(pid);
	}
	trackedDetachedChildPids.clear();
}
