import { expect, test } from "vitest";
import { isDirectClaudeProfile, lacksCodexNoDaemon, qualifiesForResume, resumeArguments, usesCodexCodeModeHost } from "./policy";
test("identify the code-mode helper in launch records that predate component capture", () => {
  expect(usesCodexCodeModeHost({ executable: "/opt/homebrew/Caskroom/codex/0.174.0/bin/codex" })).toBe(true);
  expect(usesCodexCodeModeHost({ executable: "/home/test/.codex/packages/app-server-daemon/releases/0.174.0-aarch64-apple-darwin/bin/codex" })).toBe(true);
  expect(usesCodexCodeModeHost({ executable: "/custom/bin/codex" })).toBe(false);
});
test("a direct Codex executable needs --no-daemon regardless of its display hint", () => {
  expect(lacksCodexNoDaemon({ adapterHint: "codex", executable: "codex", args: [] })).toBe(true);
  expect(lacksCodexNoDaemon({ adapterHint: "manual", executable: "/opt/homebrew/bin/codex", args: ["--model", "x"] })).toBe(true);
  expect(lacksCodexNoDaemon({ adapterHint: "codex", executable: "codex", args: ["--no-daemon"] })).toBe(false);
  expect(lacksCodexNoDaemon({ adapterHint: "claude", executable: "claude", args: [] })).toBe(false);
  expect(lacksCodexNoDaemon({ adapterHint: "manual", executable: "/bin/zsh", args: [] })).toBe(false);
});
test.each([
  { executable: "/bin/zsh", args: ["-lc", "exec codex --no-daemon"] },
  { executable: "/bin/zsh", args: ["-lc", "exec codex"] },
  { executable: "/opt/bin/codex-wrapper", args: [] },
])("a Codex hint does not establish that $executable accepts Codex arguments", profile => {
  expect(lacksCodexNoDaemon({ ...profile, adapterHint: "codex" })).toBe(false);
});
test("exact-ID resume qualifies a provider version wherever a recognized installation keeps it", () => {
  expect(qualifiesForResume("/opt/homebrew/Caskroom/codex/0.174.0/bin/codex", "codex")).toBe(true);
  expect(qualifiesForResume("/home/test/.codex/packages/app-server-daemon/releases/0.174.0-aarch64-apple-darwin/bin/codex", "codex")).toBe(true);
  expect(qualifiesForResume("/home/test/.codex/packages/app-server-daemon/releases/0.174.0-x86_64-unknown-linux-musl/bin/codex", "codex")).toBe(true);
  expect(qualifiesForResume("/home/test/.codex/packages/app-server-daemon/releases/0.174.0-aarch64-unknown-linux-gnu/bin/codex", "codex")).toBe(true);
  expect(qualifiesForResume("/home/test/.local/share/claude/versions/2.1.337", "claude")).toBe(true);
  for (const [executable, hint] of [
    ["/home/test/.codex/packages/app-server-daemon/releases/latest-aarch64-apple-darwin/bin/codex", "codex"],
    ["/home/test/.codex/packages/app-server-daemon/releases/0.174.0-alpha.1-aarch64-apple-darwin/bin/codex", "codex"],
    ["/home/test/.codex/packages/app-server-daemon/releases/0.174.0-aarch64-apple-darwin.backup/bin/codex", "codex"],
    ["/home/test/.codex/packages/app-server-daemon/releases/0.174.0-x86_64-debug/bin/codex", "codex"],
    ["/opt/homebrew/Caskroom/codex/0.172.0.upgrading/bin/codex", "codex"],
    ["/opt/homebrew/Caskroom/codex/0.177/bin/codex", "codex"],
    ["/opt/homebrew/Caskroom/codex/0.177.3-beta/bin/codex", "codex"],
    ["/custom/0.174.0/bin/codex", "codex"],
    ["/home/test/.local/share/claude/versions/2.1.339-beta", "claude"],
    ["/home/test/.local/share/claude/versions/2.1", "claude"],
    ["/custom/versions/2.1.346", "claude"],
    ["/home/test/.local/share/claude/versions/2.1.337", "codex"],
    ["/opt/homebrew/Caskroom/codex/0.174.0/bin/codex", "manual"],
  ] as const) expect(qualifiesForResume(executable, hint), executable).toBe(false);
});
test.each(["0.172.0", "0.175.0", "0.177.1", "0.177.3", "1.2.34"])("native Codex %s supports exact-ID resume with the saved argv", version => {
  const args = ["--sandbox", "danger-full-access", "--ask-for-approval", "never", "--no-daemon"];
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  for (const executable of [`/opt/homebrew/Caskroom/codex/${version}/bin/codex`,
    `/home/test/.codex/packages/app-server-daemon/releases/${version}-aarch64-apple-darwin/bin/codex`]) {
    expect(qualifiesForResume(executable, "codex")).toBe(true);
    expect(resumeArguments({ executable, adapterHint: "codex", args }, id)).toEqual([...args, "resume", id]);
  }
});
test.each(["2.1.337", "2.1.339", "2.1.341", "2.1.346"])("native Claude %s supports the exact-ID resume form", version => {
  const release = `/home/test/.local/share/claude/versions/${version}`, id = "01234567-89ab-cdef-0123-456789abcdef";
  expect(qualifiesForResume(release, "claude")).toBe(true);
  expect(isDirectClaudeProfile({ executable: "claude" })).toBe(true);
  expect(isDirectClaudeProfile({ executable: release })).toBe(false); // Helper and Background require the claude command.
  const resume = (executable: string) => resumeArguments({ executable, adapterHint: "claude", args: ["--effort", "high"] }, id);
  expect(resume(release)).toEqual(["--effort", "high", "--resume", id]);
  for (const executable of [
    "/home/test/bin/claude-wrapper",
    "/home/test/.local/share/claude/versions/wrapper.sh",
    "/home/test/.local/share/claude/versions/2.1.337/run.sh",
    "/home/test/.local/share/claude/versions/2.1.339.sh",
  ]) expect(resume(executable), executable).toBeNull();
});
