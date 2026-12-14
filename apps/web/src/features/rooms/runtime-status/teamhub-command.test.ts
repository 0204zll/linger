import { describe, expect, it } from "vitest";

import {
  extractTeamHubMessageDeliveryText,
  extractTeamHubOperationKey,
  extractTeamHubWebOpenSite,
  isPureTeamHubCommand,
  isTeamHubCommand,
  isTeamHubMessageDelivery,
  splitTeamHubCommand,
} from "./teamhub-command";

describe("TeamHub message delivery", () => {
  it.each(["send", "reply", "direct", "card", "sequence", "emoji", "ask-user"])(
    "recognizes message %s",
    (operation) => {
      expect(isTeamHubMessageDelivery(["teamhub", "message", operation])).toBe(
        true,
      );
    },
  );

  it.each([
    "cd /workspace && teamhub message send --content Done",
    "cd /workspace;teamhub message card",
    "# Notify room\nteamhub message send --content Done",
    "cd /workspace\nteamhub message send --content Done",
    "teamhub \\\nmessage \\\r\nsend",
    "\r\n;\r\n# Start\r\ncd /workspace # Switch directory\r\n;;\r\n# Notify\r\nteamhub message send",
    "cd /workspace\nteamhub message send --file - <<'EOF'\n--help\nEOF",
    "cat <<'EOF'\nteamhub message read\nEOF\nteamhub message send",
    "printf '%s' 'Reply' | teamhub message send --file -",
    "/bin/bash -lc 'teamhub message send --content Done'",
    "& 'C:\\Program Files\\TeamHub\\teamhub.exe' message direct",
    "@'\r\nA | B\r\n'@ | teamhub.cmd message send --file -",
  ])("recognizes the invoked executable in %s", (command) => {
    expect(isTeamHubMessageDelivery(command)).toBe(true);
  });

  it.each([
    "teamhub message send --help",
    "teamhub message card --schema",
    "teamhub message read --json",
    "teamhub task send",
    "echo teamhub message send",
    "echo 'example | teamhub message send'",
    "printf '%s' '|' teamhub message send",
    "cat notes # | teamhub message send",
    "\n;# teamhub message send\r\n;;\n",
    "cat <<'EOF'\nteamhub message send\nEOF",
    "cd /workspace <<EOF\nteamhub message send\nEOF",
    "cd /workspace\necho 'example\nteamhub message send'",
    "other-teamhub message send",
  ])("keeps %s muted", (command) => {
    expect(isTeamHubMessageDelivery(command)).toBe(false);
  });

  it.each(["'", '"'])("preserves quoted message content inside %s", (quote) => {
    const content = "# Update\r\n; --help\nDone";
    const command = `teamhub message send --content ${quote}${content}${quote}`;
    expect(splitTeamHubCommand(command)).toMatchObject([
      { words: ["teamhub", "message", "send", "--content", content] },
    ]);
    expect(isTeamHubMessageDelivery(command)).toBe(true);
  });

  it("preserves argv boundaries in shell wrappers and ordinary arguments", () => {
    expect(
      isTeamHubMessageDelivery(["/bin/zsh", "-lc", "teamhub message card"]),
    ).toBe(true);
    expect(
      isTeamHubMessageDelivery(["echo", "|", "teamhub", "message", "send"]),
    ).toBe(false);
    expect(isTeamHubMessageDelivery(["teamhub", "message send"])).toBe(false);
  });
});

describe("extractTeamHubMessageDeliveryText", () => {
  it.each([
    [
      "teamhub message send --content 'Report **ready**' --json",
      "Report **ready**",
    ],
    [
      "teamhub message send --reply-to msg_1 --content='All done.'",
      "All done.",
    ],
    ["teamhub message reply --content=OK", "OK"],
    ["teamhub message send --content --help", "--help"],
    ["teamhub message send --content '    indented code'", "    indented code"],
    [
      "teamhub message direct --content 'First.' --content=Second.",
      "First.\n\nSecond.",
    ],
    [
      "# Set up\ncd /work\n# Notify\nteamhub message send --content Done",
      "Done",
    ],
    [
      "teamhub message send --file - <<'EOF'\nKeep $HOME\n# Update\nEOF",
      "Keep $HOME\n# Update",
    ],
    ['teamhub message send --file=- <<"BODY"\nOne\nTwo\nBODY', "One\nTwo"],
    ["teamhub message send --file - <<-'END-MSG'\n\tOK\n\tEND-MSG", "OK"],
    ["cat <<'EOF' | teamhub message send --file -\nDone\nEOF", "Done"],
    [
      "@'\r\nKeep $amount\r\nLine two\r\n'@ | teamhub.cmd message direct --file -",
      "Keep $amount\nLine two",
    ],
    ["teamhub message send --content 'One\\nTwo `a\\nb`'", "One\nTwo `a\\nb`"],
  ])("extracts the literal body from %s", (command, expected) => {
    expect(extractTeamHubMessageDeliveryText(command)).toBe(expected);
  });

  it("preserves argv boundaries and unwraps an explicit shell", () => {
    expect(
      extractTeamHubMessageDeliveryText([
        "teamhub",
        "message",
        "send",
        "--content",
        "$HOME | literal",
      ]),
    ).toBe("$HOME | literal");
    expect(
      extractTeamHubMessageDeliveryText([
        "/bin/sh",
        "-c",
        "teamhub message reply --content 'Looks good'",
      ]),
    ).toBe("Looks good");
  });

  it.each([
    "teamhub message send --file ./a.md",
    "teamhub message direct --content 'Part' --file ./more.md",
    "teamhub message send --file - <<EOF\n$HOME\nEOF",
    "teamhub message send --file - 3<<'EOF'\nUnrelated\nEOF",
    "teamhub message direct --content Part --messages-file ./messages.json",
    "cat <<'EOF'\nUnrelated\nEOF\nteamhub message send --file -",
    "printf '%s' Done | teamhub message send --file -",
    'teamhub message send --content "$HOME"',
    "teamhub message send --content $(hostname)",
    "teamhub message send --content Done || true",
    "teamhub message send --content '   '",
    "teamhub message send --content",
    "teamhub message send --content Done --help",
    "teamhub message direct --schema --content Done",
    "teamhub message card --content Done",
    "teamhub message sequence --content Done",
    "teamhub message emoji --content Done",
    "teamhub message ask-user --content Done",
    "echo 'teamhub message send --content Done'",
  ])("leaves the delivery as a tool row for %s", (command) => {
    expect(extractTeamHubMessageDeliveryText(command)).toBeUndefined();
  });
});

describe("TeamHub command helpers", () => {
  it.each([
    "teamhub web search 'ModelScope' 2>&1 | head -50",
    "cd /work && teamhub docs update doc_1 --file plan.md",
    "timeout 30 teamhub gmail send --to a@example.com",
    "/usr/local/bin/teamhub.exe web open https://example.com",
    "& 'C:\\Linger\\teamhub.cmd' apps execute slack",
    ["/bin/zsh", "-lc", "teamhub message send --content hi"],
  ])("identifies TeamHub CLI invocation: %s", (command) => {
    expect(isTeamHubCommand(command)).toBe(true);
  });

  it.each([
    "git status",
    "echo 'teamhub web search foo'",
    "pytest tests/teamhub_test.py",
  ])("ignores non-TeamHub command: %s", (command) => {
    expect(isTeamHubCommand(command)).toBe(false);
  });

  it("extracts site hostnames from teamhub web open commands", () => {
    expect(
      extractTeamHubWebOpenSite(
        'teamhub web open "https://www.modelscope.cn/posts/439687" 2>&1 | head -200',
      ),
    ).toBe("modelscope.cn");
    expect(
      extractTeamHubWebOpenSite(
        "teamhub web open --backend firecrawl --output page.md https://docs.example.com/a",
      ),
    ).toBe("docs.example.com");
    expect(
      extractTeamHubWebOpenSite('teamhub web open "$url"'),
    ).toBeUndefined();
    expect(
      extractTeamHubWebOpenSite("teamhub web open --help"),
    ).toBeUndefined();
    expect(
      extractTeamHubWebOpenSite("teamhub web search https://example.com"),
    ).toBeUndefined();
  });

  it("distinguishes pure teamhub commands from piped or compound non-TeamHub scripts", () => {
    expect(
      isPureTeamHubCommand(
        'teamhub web open "https://www.modelscope.cn/posts/439687" 2>&1 | head -200',
      ),
    ).toBe(true);
    expect(
      isPureTeamHubCommand('teamhub web search "rust" --json | jq .results'),
    ).toBe(true);
    expect(
      isPureTeamHubCommand(
        'teamhub web search "rust" --json | python3 -c "pass"',
      ),
    ).toBe(false);
    expect(
      isPureTeamHubCommand(
        "echo yes | npm test && teamhub message send --content done",
      ),
    ).toBe(false);
  });

  it("extracts stable operation keys without folding positional arguments", () => {
    expect(extractTeamHubOperationKey('teamhub web search "rust"')).toBe(
      "web search",
    );
    expect(
      extractTeamHubOperationKey('teamhub web search --backend you "rust"'),
    ).toBe("web search");
    expect(extractTeamHubOperationKey("teamhub apps execute slack")).toBe(
      "apps execute",
    );
    expect(
      extractTeamHubOperationKey("teamhub apps execute --account acc_1 slack"),
    ).toBe("apps execute");
    expect(extractTeamHubOperationKey("teamhub image-gen sunset")).toBe(
      "image-gen",
    );
    expect(
      extractTeamHubOperationKey("teamhub docs comment reply comment_1"),
    ).toBe("docs comment reply");
    expect(extractTeamHubOperationKey("teamhub apps auto-reminders list")).toBe(
      "apps auto-reminders list",
    );
    expect(
      extractTeamHubOperationKey(
        'teamhub web open "https://www.modelscope.cn/posts/439687"',
      ),
    ).toBe("web open:modelscope.cn");
  });
});
