package voicelive

// cascadedToolDescriptions holds lossless, compact descriptions for Cascaded
// Live sessions so text LLMs keep every parameter rule, workflow link,
// confirmation requirement, and error code without the narrative bulk written
// for xAI Realtime. Tools not listed here are already concise and reuse their
// primary Description.
var cascadedToolDescriptions = map[string]string{
	ToolSearchMeetings: "Find recorded meetings newest first with Quick Notes, published wiki_summary, and transcript references; empty args list recent recordings in this room. " +
		"Prefer notes, then wiki_summary, then transcript_excerpt (read one next source at a time via returned document IDs; audio has no readable text). " +
		"Set exact_words=true only for explicit verbatim quote requests.",

	ToolCheckReminders: "Read the user's open tracked items (to-dos, meetings, items waiting on replies) with content, kind, and due; an empty list means nothing needs attention right now.",

	ToolReadDocument: "Read a document, canvas, or chat file body (never open the page to read it). " +
		"Omit args for the most recently shared item in this room, or pass document_id (from search_documents) or query. " +
		"Returns title, text (up to 3000 chars; truncated=true if longer; top canvas: lines are metadata), and images (names only; use start_task to inspect/edit images). " +
		"Errors: audio_has_no_text (use search_meetings), text_pending=true (try another source first), document_not_found.",

	ToolSendMessage: "Send a chat message as the user inside this app (use hand_off_to_room to speak as yourself/coordinate Agents; send_slack for Slack; start_task for Feishu/WeChat/email; never share task reports/files here). " +
		"Omit room_id for this call's room, or pass room_id from find_rooms. " +
		"Write: call without confirmed first, read back room and text from summary and ask, then call again with same args and confirmed=true (skipping summary returns needs_confirmation).",

	ToolAppendPocketNote: "Append a note to today's Pocket Notes page (text only, no alarm; use create_routine for timed reminders). " +
		"Merge consecutive note items into one call. Runs immediately without confirmation; confirm noted only when result is appended.",

	ToolCreateRoom: "Create a group Room as the user (runs immediately, no confirmation). " +
		"name is required (ask if missing; never invent); members is optional (omit if none mentioned). " +
		"Confirm created only when result is created. Errors: room_name_taken (use find_rooms if adding to an existing room, else ask for another name), member_not_found, member_ambiguous (ask using candidates).",

	ToolHandOffToRoom: "From AnotherMe's private chat, ask yourself in another group Room to speak, mention Agents, and follow discussion (runs immediately; create_room/add_room_members stay direct tools; never use start_task for Rooms). " +
		"Requires both user and you in the Room (add yourself via add_room_members if missing). " +
		"Pass user replies with the same room_id and handoff_id; use search_messages to read recent discussion.",

	ToolAddRoomMembers: "Add existing people or Agents to an existing group Room (room_id from create_room/find_rooms; actor_ids from context/create_agent, or names in members). " +
		"Adding Agents runs immediately; adding a person grants room history and returns needs_confirmation first, so ask then retry with confirmed=true. Confirm only after status=updated.",

	ToolReadPocketNotes: "Read the user's Pocket Notes (one page per local day; do not use recall_memory or search_documents). " +
		"date_from and date_to are local YYYY-MM-DD (omit for last 7 days). Each page has date and relative (today, yesterday, day_before); state dates accurately.",

	ToolDeletePocketNote: "Delete one past day's Pocket Notes page (never today; local YYYY-MM-DD date). " +
		"Write: call without confirmed first, read back the day and content from summary and ask, then retry with same date and confirmed=true; confirm only when result is deleted. " +
		"Errors: not_found, today_not_deletable.",

	ToolRecallMemory: "Search the user's personal memory and Wiki (meeting notes, contacts, project pages, daily/weekly reports, original chats/docs; never open Wiki or use search_documents). " +
		"Write query as key person/project/event + topic (not the raw sentence). " +
		"Fill event_from/event_to only when a time is named (both=today for today/just now). " +
		"On weak/empty status, retry once with alternate terms or check the original source; never state weak leads as fact. " +
		"When dates include today, answer from today.pocket_note and today.messages even on memory_unavailable.",

	ToolOpenEmailCanvas: "Draft a new email on a canvas in this room (use instead of start_task; replies use start_task surface=apps). " +
		"Comma-separated to/cc (leave empty rather than guess); 1-line subject; plain-text body with blank lines between paragraphs (never invent facts). " +
		"Returns document_id and revision_id; edit via edit_email_canvas, attach via attach_email_file, save via save_email_draft, send via send_email_canvas (or start_task surface=apps if unavailable). " +
		"Errors: mail_app_required (ask which mail app and retry with app), invalid_recipients, missing_content (ask user, never invent), body_too_long, invalid_email.",

	ToolEditEmailCanvas: "Update an email canvas's recipients, subject, or body in one combined call (pass only changed fields; to/cc/subject replace that line and title follows subject; body replaces full text, attachments stay intact). " +
		"Pass revision_id from the last open_email_canvas or edit_email_canvas result; save via save_email_draft, send via send_email_canvas (or start_task surface=apps). " +
		"Errors: canvas_changed (redo body on returned text with returned revision_id), canvas_has_media/canvas_locked (body edits need start_task naming document_id), invalid_recipients, missing_content, body_too_long, nothing_to_change.",

	ToolAttachEmailFile: "Attach a file to an email canvas (runs immediately; never use start_task). " +
		"Provide exactly one of file_document_id (from search_documents) or file (path under ./playground from ls). " +
		"Returns attachments and revision_id. Errors: file_not_supported (PDF, Office, image, text, ZIP only), file_too_large (max 15 MB).",

	ToolCreateAgent: "Create a new teammate Agent with name, optional 1-line description, and complete working prompt in the user's language (runs immediately, no confirmation; never invent facts). " +
		"Joins a group room automatically; from a direct chat, add to a group room via add_room_members using returned actor_id. " +
		"Errors: agent_limit (50 max), agent_unavailable.",

	ToolCreateDocument: "Create and open a Markdown document in this room (use open_email_canvas for email; start_task for research, long reports, or decks). " +
		"1-line title; Markdown content from conversation only (empty allowed; embed local images as ![alt](./playground/<folder>/<file>) from ls). " +
		"Returns document_id and revision_id; edit later with edit_document, replace_document_text, or rename_document.",

	ToolReplaceDocumentText: "Replace one unique passage in a document or canvas (use edit_document rewrite for multi-line/removals; edit_email_canvas for Gmail canvases). " +
		"document_id comes from create_document, read_document, search_documents, open_email_canvas or task results. " +
		"find must be exact text from read_document occurring once, replaced by replace_with. " +
		"Errors: text_not_found, ambiguous_text (use longer exact text), document_not_editable.",

	ToolInsertDocumentImage: "Insert a local image (path under ./playground from ls) into a document. " +
		"document_id comes from create_document, read_document, search_documents, open_email_canvas or task results. " +
		"after is exact unique paragraph/heading text from read_document (omit to append at end); optional 1-line caption. " +
		"Errors: text_not_found, ambiguous_text, document_not_editable.",

	ToolEditDocument: "Append to or rewrite a document/canvas in Markdown (use replace_document_text for one line, insert_document_image for images, edit_email_canvas for Gmail canvases). " +
		"document_id comes from create_document, read_document, search_documents, open_email_canvas or task results. " +
		"command=append adds at end; command=rewrite replaces whole doc and needs revision_id (omit first or after document_changed to get latest text/revision_id) and must keep every document-asset: line in order. " +
		"Errors: media_moved, document_has_media/document_locked (use replace_document_text or start_task), document_not_editable.",

	ToolAddComment: "Comment on an exact unique quote from a document/canvas as the user (text is only the user's words). " +
		"document_id comes from create_document, read_document, search_documents, open_email_canvas or task results. " +
		"Write: call without confirmed first (returns needs_confirmation), ask user, then retry with confirmed=true next turn. " +
		"Errors: quote_not_found, ambiguous_quote.",

	ToolListRoutines: "List this room's scheduled reminders and recurring routines (routine_id, name, schedule, next run, paused; use check_reminders for personal to-dos). " +
		"Add with create_routine; modify with change_routine.",

	ToolCreateRoutine: "Create a scheduled reminder or recurring job in this room (runs immediately, no confirmation; posts in chat only, no push/desktop alert). " +
		"kind: once (run_at RFC 3339 with local offset), daily/weekly (time HH:MM + timezone, weekly needs weekdays), every_n_minutes (interval_minutes 10-10080, multiples of 10). " +
		"Set agent_does_it=true to wake the Agent to do work. Errors: invalid_schedule, routine_limit.",

	ToolChangeRoutine: "Pause, resume, run now, or delete a routine by routine_id from list_routines. " +
		"delete cannot be undone: call without confirmed first, ask user, then retry with confirmed=true next turn. " +
		"Error: listener_routine (watches a connected app; pause/resume only).",

	ToolStartTask: "Start background work that takes time or runs outside this call (reports back in voice when done). " +
		"surface: web (browser/sites), desktop (local apps/files), apps (writing mail/calendar, not reads), workspace (research/docs/decks/coding). " +
		"goal carries full details in the user's language (never invent details). " +
		"Set irreversible=true if it sends, posts, deletes, or pays directly: returns needs_confirmation + confirmation_id; restate, ask, then retry with confirmation_id after yes. " +
		"Errors: no_computer, computer_offline, too_many_tasks.",

	ToolReplyToTask: "Send the user's answer, confirmation, extra details, or plan change (details) to a running task by task_id (from start_task or list_tasks).",

	ToolListTasks: "List tasks in this room (current call plus recent/active) with goal, state (pending, working, waiting_for_approval, reported, failed, canceled), and latest steps; only pending/working are actively running. " +
		"Use to check progress, find task_id, or find output folders. " +
		"running_only=true filters to active/waiting tasks; scope=room lists all working/recent Agents and Tasks (pass room_id from find_rooms for another room).",

	ToolCheckTask: "Read one task's full details by task_id: state, steps, waiting approvals, pending messages, and latest 5 reports (~4000 chars; pass returned next_offset as offset for older reports). " +
		"Use when list_tasks' snippet lacks needed details.",

	ToolDecideApproval: "Approve or deny a waiting task approval card as the user by approval_id (from list_tasks). " +
		"Write: call without confirmed first (returns needs_confirmation), read what it does and ask, then retry with same args and confirmed=true next turn. " +
		"Errors: approval_not_found, approval_changed (call list_tasks and ask again).",

	ToolSendCard: "Post a result card in chat as yourself (title, 1-line content, up to 5 attach files from ./playground; never sends as the user). " +
		"Confirm posted only when result is delivered (opened via page_action open_document). " +
		"Errors: upload_failed, outcome_unknown (never resend before checking chat).",

	ToolComputerBrowser: "Operate Chrome on the user's Local Computer live (open user-named sites here, not web search; hand multi-page or doc work to start_task). " +
		"action: open(url), look(part/find), click(ref, commits), type(ref, text, submit), back, close; read returned refs before acting, use part/find on long pages. " +
		"Stop and wait on login, QR, CAPTCHA, bot_wall, browser_route_humanlike, or browser_site_cooldown (never retry/delegate). " +
		"commits=true on sending/paying/deleting clicks; commits=true or submit=true returns needs_confirmation (retry confirmed=true after yes). still_working means slow step runs.",

	ToolSaveEmailDraft: "Save or update an email canvas as a draft in Gmail, Outlook, or Feishu Mail (sends nothing). " + accountChoice,

	ToolSendEmailCanvas: "Send an email canvas from Gmail, Outlook, or Feishu Mail (saves draft first; file blocks go as attachments). " +
		"If the canvas was already open from an earlier turn and the user tells you to send it, call confirmed=true; if drafted/edited/attached this same turn or unsure, send_email_canvas returns needs_confirmation first (summarize for review, never promise to send right away, and retry confirmed=true after yes next turn). " +
		"Say sent only when result is sent; outcome_unknown: never retry, ask user to check Sent. " +
		"Errors: no_recipients (set via edit_email_canvas first). " + accountChoice,

	ToolSearchMail: "Search Gmail, Outlook, or Feishu Mail newest first (query: Gmail operators like from:/subject:/newer_than:2d; Feishu Mail takes plain words <=50 chars in the mail's language). " +
		"Returns message_id, from, subject, received_at, snippet; read full message with read_mail. " + outsideData + accountChoice,

	ToolReadMail: "Read one full email by message_id from search_mail (summarize briefly unless asked verbatim). " + outsideData + accountChoice,

	ToolSearchSlack: "Search Slack messages by keyword newest first (query uses Slack syntax like from:@lisa in:#sales; use slack_inbox for recent DMs/mentions). " +
		"Returns channel_id, channel, ts, thread_ts, author, author_id, text. " + outsideData + accountChoice,

	ToolSlackInbox: "Read recent Slack DMs and mentions without keywords since a local date (default yesterday; optional person filter). " +
		"Returns kind (dm/mention), channel_id, channel, ts, thread_ts, author, author_id, time, text; read threads with read_slack, reply with send_slack. " + slackPerson + outsideData + accountChoice,

	ToolSendSlack: "Send a Slack message (provide exactly one of channel [#name or channel_id], person [name/email], user_id [author_id], or to_self; optional thread_ts). " +
		"Attach a file via document_id or ./playground file path (from ls); text is the message/note. " +
		"Write: call without confirmed first (returns needs_confirmation), ask user, then retry same args with confirmed=true next turn. " +
		"Say sent only on sent; outcome_unknown: never retry. " + slackPerson + "channel_not_found or channel_ambiguous: ask which channel. " + accountChoice,

	ToolReadSlack: "Read latest messages of a Slack channel (channel_id from search_slack or #name) or one thread via thread_ts. " + outsideData + accountChoice,

	ToolListCalendar: "List Google Calendar events between from and to (local YYYY-MM-DD or RFC 3339, optional query; read-only). " + outsideData + accountChoice,

	ToolFindFreeTime: "Find free slots on Google Calendar between from and to (local YYYY-MM-DD or RFC 3339) of at least minutes (default 30; read-only, use start_task to book). " + accountChoice,
}

// CascadedDescription returns the compact, contract-preserving description for
// a tool served to Cascaded Live text LLMs, falling back to tool.Description
// when the tool is already concise or has no dedicated override.
func CascadedDescription(tool Tool) string {
	if compact, ok := cascadedToolDescriptions[tool.Name]; ok {
		return compact
	}
	return tool.Description
}
