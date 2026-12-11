package voicelive

// ToolCreateAgent creates a General Agent of the user, matching the Agent
// CLI's direct agent create.
const ToolCreateAgent = "create_agent"

// AgentTool describes the tool that creates an Agent.
var AgentTool = Tool{
	Name: ToolCreateAgent,
	Description: "Create a new Agent for the user: a teammate with its own name and standing instructions, such as “make an Agent that writes my weekly report”. " +
		"name is what the user called it, or a short sensible one when they leave it to you; description is one line on what it does; prompt is its complete working instructions, written from what the user said: its job, what it works on and how it reports, in the user's language. Never invent facts about the user or their work. " +
		"It runs with the same model and on the same computer as you, and opens its own direct chat in the sidebar right away. In a group room it also joins this room; in a direct chat, add_room_members can bring it into an existing group room using its returned actor_id. " +
		"Call it directly once the user asks; no separate confirmation round is needed. " +
		"agent_limit: the user already has 500 Agents. agent_unavailable: Agents cannot be created from this call; say so plainly.",
	Parameters: objectSchema([]string{"name", "prompt"}, map[string]any{
		"name":        stringProperty("The Agent's name, at most 120 characters"),
		"description": stringProperty("One line on what it does"),
		"prompt":      stringProperty("Its complete working instructions"),
	}),
}

// CreateAgentArguments holds the Agent the live model creates.
type CreateAgentArguments struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Prompt      string `json:"prompt"`
}
