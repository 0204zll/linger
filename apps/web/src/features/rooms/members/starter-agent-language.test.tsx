import { GENERAL_AGENT_DEFAULT_NAME } from "@linger/service-kit/agent-defaults";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resultTarget } from "@/features/search/global-search-model";
import { starterAgentMessages } from "@/features/teamhub/starter-agent.messages";
import { agentDisplayName } from "@/features/teamhub/starter-agent-text";
import {
  createTeamHubMessageContent,
  formatTeamHubMentionToken,
} from "@/features/teamhub/teamhub-message-content";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTeamHubTestSeed } from "@/test/teamhub-seed";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { NavRowInlineRename } from "../room-nav-actions";
import { RoomInfoPanel } from "../task-sidebar/room-info-panel";
import { AgentInstructions } from "./agent-instructions";
import { EditAgentInstructionsDialog } from "./edit-agent-instructions-dialog";
import { EditAgentProfileDialog } from "./edit-agent-profile-dialog";
import { starterAgentInstructionsMessages } from "./starter-agent-instructions.messages";

describe("Starter Agent display language", () => {
  afterEach(() => resetLanguageForTest());
  it.each([
    {
      name: "researchName",
      description: "researchDescription",
      instructions: "research",
    },
    {
      name: "reviewName",
      description: "reviewDescription",
      instructions: "review",
    },
  ] as const)("follows the interface language for $name", async (keys) => {
    const seed = createTeamHubTestSeed();
    const base = seed.tenantAgents.find(
      (item) => item.agent_type === "general",
    )!;
    const agent = {
      ...base,
      actor: {
        ...base.actor,
        display_name: starterAgentMessages[keys.name].source,
      },
      description: starterAgentMessages[keys.description].source,
      instructions: starterAgentInstructionsMessages[keys.instructions].source,
    };
    const searchTarget = (record: TeamHubTenantAgent = agent) =>
      resultTarget(
        { kind: "agent", id: record.actor.id, agent: record },
        {
          tenantId: record.actor.tenant_id,
          roomNames: new Map(),
          directRoomIdByPeer: new Map(),
        },
      );
    const view = render(
      <AgentInstructions instructions={agent.instructions} />,
    );
    expect(searchTarget()).toMatchObject({
      name: agent.actor.display_name,
      description: agent.description,
    });
    expect(
      screen.getByText(agent.instructions, { normalizer: (value) => value }),
    ).toBeVisible();

    await act(() => setLanguage("zh-CN"));
    expect(searchTarget()).toMatchObject({
      name: zhCN.starterAgent[keys.name],
      description: zhCN.starterAgent[keys.description],
    });
    expect(
      screen.getByText(zhCN.starterAgentInstructions[keys.instructions], {
        normalizer: (value) => value,
      }),
    ).toBeVisible();

    const token = formatTeamHubMentionToken(agent.actor);
    expect(token).toBe(`@${starterAgentMessages[keys.name].source}`);
    expect(
      createTeamHubMessageContent({
        text: token,
        files: [],
        mentions: [agent.actor],
      }).segments,
    ).toEqual([
      {
        content: token,
        type: "reference",
        target: agent.actor.id,
        target_type: "agent",
      },
    ]);

    const custom = {
      ...agent,
      actor: {
        ...agent.actor,
        display_name: `${agent.actor.display_name} Pro`,
      },
      description: `${agent.description} Edited.`,
      instructions: `${agent.instructions}\n\nCustom ending.`,
    };
    expect(searchTarget(custom)).toMatchObject({
      name: custom.actor.display_name,
      description: custom.description,
    });
    view.rerender(<AgentInstructions instructions={custom.instructions} />);
    expect(
      screen.getByText(custom.instructions, { normalizer: (value) => value }),
    ).toBeVisible();
  });

  it("follows the interface language for Another Me default instructions", async () => {
    const instructions = starterAgentInstructionsMessages.anotherMe.source;
    const view = render(<AgentInstructions instructions={instructions} />);
    expect(
      screen.getByText(instructions, { normalizer: (value) => value }),
    ).toBeVisible();

    await act(() => setLanguage("zh-CN"));
    expect(
      screen.getByText(zhCN.starterAgentInstructions.anotherMe, {
        normalizer: (value) => value,
      }),
    ).toBeVisible();

    const custom = `${instructions}\n\nAlways reply concisely.`;
    view.rerender(<AgentInstructions instructions={custom} />);
    expect(
      screen.getByText(custom, { normalizer: (value) => value }),
    ).toBeVisible();
  });

  it("opens the instructions editor in the interface language and saves edits verbatim", async () => {
    const instructions = starterAgentInstructionsMessages.review.source;
    const onSave = vi.fn();
    await setLanguage("zh-CN");
    render(
      <EditAgentInstructionsDialog
        instructions={instructions}
        canEdit
        isPending={false}
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );
    const editor = screen.getByRole("textbox");
    expect(editor).toHaveValue(zhCN.starterAgentInstructions.review);
    expect(
      screen.getByRole("button", { name: zhCN.common.save }),
    ).toBeDisabled();

    // Switching language before editing follows the interface language.
    await act(() => setLanguage("en"));
    expect(editor).toHaveValue(instructions);
    await act(() => setLanguage("zh-CN"));
    expect(editor).toHaveValue(zhCN.starterAgentInstructions.review);

    // Typing back the stored canonical English default is a no-op.
    fireEvent.change(editor, { target: { value: instructions } });
    expect(
      screen.getByRole("button", { name: zhCN.common.save }),
    ).toBeDisabled();

    const edited = `${zhCN.starterAgentInstructions.review}\n\nFocus on API compatibility.`;
    fireEvent.change(editor, { target: { value: edited } });
    expect(
      screen.getByRole("button", { name: zhCN.common.save }),
    ).toBeEnabled();

    // Once edited, switching language keeps the Human's draft intact.
    await act(() => setLanguage("en"));
    expect(editor).toHaveValue(edited);
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith({
      instructions: edited,
    });
  });

  it("prefills localized starter Agent names in profile and inline editors without no-op saves", async () => {
    const runtime = createTestTeamHubRuntime();
    const base = runtime.seed.tenantAgents.find(
      (item) => item.agent_type === "general",
    )!;
    const starterActor = {
      ...base.actor,
      display_name: starterAgentMessages.reviewName.source,
    };
    const onSaveProfile = vi.fn();
    await setLanguage("zh-CN");

    const profileView = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <EditAgentProfileDialog
            actor={starterActor}
            canEdit
            isPending={false}
            onClose={vi.fn()}
            onSave={onSaveProfile}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const nameInput = screen.getByRole("textbox", {
      name: zhCN.agentInfo.agentName,
    });
    expect(nameInput).toHaveValue(zhCN.starterAgent.reviewName);
    expect(
      screen.getByRole("button", { name: zhCN.common.save }),
    ).toBeDisabled();

    // Typing back the stored canonical English name stays a no-op.
    fireEvent.change(nameInput, {
      target: { value: starterActor.display_name },
    });
    expect(
      screen.getByRole("button", { name: zhCN.common.save }),
    ).toBeDisabled();

    const renamed = `${zhCN.starterAgent.reviewName} 2`;
    fireEvent.change(nameInput, { target: { value: renamed } });
    expect(
      screen.getByRole("button", { name: zhCN.common.save }),
    ).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: zhCN.common.save }));
    expect(onSaveProfile).toHaveBeenCalledWith({ name: renamed });
    profileView.unmount();

    const onCommit = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn();
    render(
      <NavRowInlineRename
        avatar={<span />}
        initialName={zhCN.starterAgent.reviewName}
        storedName={starterActor.display_name}
        onCancel={onCancel}
        onCommit={onCommit}
      />,
    );
    const inlineInput = screen.getByRole("textbox");
    expect(inlineInput).toHaveValue(zhCN.starterAgent.reviewName);
    fireEvent.change(inlineInput, {
      target: { value: starterActor.display_name },
    });
    fireEvent.keyDown(inlineInput, { key: "Enter" });
    expect(onCommit).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("localizes starter Agent member names in RoomInfoPanel", async () => {
    const seed = createTeamHubTestSeed();
    const base = seed.tenantAgents.find(
      (item) => item.agent_type === "general",
    )!;
    const starterMember = {
      ...base.actor,
      display_name: starterAgentMessages.researchName.source,
    };
    await setLanguage("zh-CN");
    render(
      <RoomInfoPanel
        documents={[]}
        members={[starterMember]}
        roomName="Design"
      />,
    );
    expect(screen.getByText(zhCN.starterAgent.researchName)).toBeVisible();
    expect(
      screen.queryByText(starterAgentMessages.researchName.source),
    ).not.toBeInTheDocument();
  });

  it("localizes the default New Agent name while keeping mentions canonical", async () => {
    expect(starterAgentMessages.newAgentName.source).toBe(
      GENERAL_AGENT_DEFAULT_NAME,
    );
    const seed = createTeamHubTestSeed();
    const base = seed.tenantAgents.find(
      (item) => item.agent_type === "general",
    )!;
    const blankAgent = {
      ...base.actor,
      display_name: GENERAL_AGENT_DEFAULT_NAME,
    };
    expect(agentDisplayName(blankAgent.display_name, translate)).toBe(
      GENERAL_AGENT_DEFAULT_NAME,
    );
    await setLanguage("zh-CN");
    expect(agentDisplayName(blankAgent.display_name, translate)).toBe(
      zhCN.starterAgent.newAgentName,
    );
    expect(formatTeamHubMentionToken(blankAgent)).toBe(
      `@${GENERAL_AGENT_DEFAULT_NAME}`,
    );
  });
});
