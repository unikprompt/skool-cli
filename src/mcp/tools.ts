/**
 * The tools of skool-mcp-server.
 *
 * `buildServer` registers them on a new server. In read-only mode the
 * tools that change something on Skool are never registered: they do not
 * exist for the client, so they cannot be called by mistake.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SkoolClient } from "../core/skool-client.js";

/**
 * Tools that only read from Skool or only touch this machine's own notes.
 * Everything else is treated as writing: a new tool is hidden in
 * read-only mode until it is added here on purpose.
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "skool_check_session",
  "skool_list_courses",
  "skool_list_lessons",
  "skool_get_lesson",
  "skool_list_events",
  "skool_get_analytics",
  "skool_get_leaderboard",
  "skool_get_posts",
  "skool_get_categories",
  "skool_get_members",
  "skool_get_profile",
  "skool_list_communities",
  "skool_get_notifications",
  "skool_get_chats",
  "skool_get_chat_messages",
  "skool_check_new_members",
  "skool_watch_status",
  // Inbox
  "skool_inbox",
  "skool_inbox_done",
  "skool_thread",
  "skool_reply_preview",
]);

/** The one writing tool that `allowReply` adds on top of read-only mode */
export const REPLY_TOOL = "skool_reply";

export interface ServerOptions {
  /** Register only the tools in READ_ONLY_TOOLS */
  readOnly?: boolean;
  /** With readOnly: also register `skool_reply` (publish one comment), and nothing else that writes */
  allowReply?: boolean;
  client?: SkoolClient;
}

export interface BuiltServer {
  server: McpServer;
  /** Names of the tools that exist on this server */
  tools: string[];
  mode: "full" | "read-only" | "read-only+reply";
}

function json(doc: unknown): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(doc, null, 2) }] };
}

export function buildServer(options: ServerOptions = {}): BuiltServer {
  const client = options.client ?? new SkoolClient();
  const readOnly = Boolean(options.readOnly);
  const allowReply = Boolean(options.allowReply);
  const server = new McpServer({
    name: "skool-mcp-server",
    version: "1.0.0",
  });
  const tools: string[] = [];

  const allowed = (name: string): boolean =>
    !readOnly || READ_ONLY_TOOLS.has(name) || (allowReply && name === REPLY_TOOL);
  // Same signature as server.tool; a tool that is not allowed is simply never registered
  const tool = ((name: string, ...rest: unknown[]) => {
    if (!allowed(name)) return undefined;
    tools.push(name);
    return (server.tool as (...args: unknown[]) => unknown)(name, ...rest);
  }) as typeof server.tool;

  // ----------------------------------------------------------
  // Auth tools
  // ----------------------------------------------------------

  tool(
    "skool_login",
    "Login to Skool with email and password. Run this first.",
    {
      email: z.string().describe("Skool account email"),
      password: z.string().describe("Skool account password"),
    },
    async ({ email, password }) => {
      const result = await client.login(email, password);
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_check_session",
    "Check that the Skool session is active and that its account can see the group (a session of another account is active but sees nothing)",
    {
      group: z.string().describe("Skool group slug (e.g. 'operadores-aumentados')"),
    },
    async ({ group }) => {
      const result = await client.checkSession(group);
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  // ----------------------------------------------------------
  // Classroom tools
  // ----------------------------------------------------------

  tool(
    "skool_create_course",
    "Create a new course in a Skool group",
    {
      group: z.string().describe("Skool group slug"),
      title: z.string().describe("Course title (max 50 chars)"),
      description: z.string().optional().describe("Course description (max 500 chars)"),
      privacy: z.enum(["open", "level", "buy", "time", "private"]).optional().describe("Access type (default: open)"),
      cover_image: z.string().optional().describe("Local file path for cover image"),
    },
    async (args) => {
      const result = await client.createCourse({
        group: args.group,
        title: args.title,
        description: args.description,
        privacy: args.privacy,
        coverImage: args.cover_image,
      });
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_list_courses",
    "List all courses in a Skool group",
    {
      group: z.string().describe("Skool group slug"),
    },
    async ({ group }) => {
      const result = await client.listCourses(group);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  tool(
    "skool_edit_course",
    "Edit a course's title, description, or privacy",
    {
      id: z.string().describe("Course ID to edit"),
      title: z.string().optional().describe("New title"),
      description: z.string().optional().describe("New description"),
      privacy: z.enum(["open", "level", "buy", "time", "private"]).optional().describe("Access type"),
      cover_image: z.string().optional().describe("Local file path for cover image"),
      group: z.string().optional().describe("Skool group slug (required with cover_image)"),
    },
    async (args) => {
      const result = await client.editCourse({
        id: args.id,
        title: args.title,
        description: args.description,
        privacy: args.privacy,
        coverImage: args.cover_image,
        group: args.group,
      });
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_move_course",
    "Move a course left or right in the classroom order",
    {
      id: z.string().describe("Course ID to move"),
      direction: z.enum(["left", "right"]).describe("Direction to move"),
    },
    async ({ id, direction }) => {
      const result = await client.moveCourse(id, direction);
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_duplicate_course",
    "Duplicate a course with all its content",
    {
      id: z.string().describe("Course ID to duplicate"),
    },
    async ({ id }) => {
      const result = await client.duplicateCourse(id);
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_delete_course",
    "Delete a course by ID",
    {
      id: z.string().describe("Course ID to delete"),
    },
    async ({ id }) => {
      const result = await client.deleteCourse(id);
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_create_lesson",
    "Create a new lesson in a Skool classroom. Supports markdown, HTML, or JSON content.",
    {
      group: z.string().describe("Skool group slug"),
      title: z.string().describe("Lesson title (max 50 chars)"),
      markdown_content: z.string().optional().describe("Lesson content in markdown"),
      html_content: z.string().optional().describe("Lesson content in HTML"),
      course: z.string().optional().describe("Course name (if multiple courses)"),
      folder: z.string().optional().describe("Folder/module name to create lesson in"),
      folder_id: z.string().optional().describe("Folder ID directly"),
      video_url: z.string().optional().describe("YouTube/Vimeo/Loom video URL"),
      resources: z.array(z.object({ title: z.string(), link: z.string() })).optional().describe("Attached resource links"),
    },
    async (args) => {
      const result = await client.createLesson({
        group: args.group,
        module: args.folder || "",
        title: args.title,
        course: args.course,
        folder: args.folder,
        folderId: args.folder_id,
        markdownContent: args.markdown_content,
        htmlContent: args.html_content,
        videoUrl: args.video_url,
        resources: args.resources,
      });
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_create_folder",
    "Create a new folder (module) in a Skool classroom course",
    {
      group: z.string().describe("Skool group slug"),
      title: z.string().describe("Folder name (max 50 chars)"),
      course: z.string().optional().describe("Course name"),
    },
    async (args) => {
      const result = await client.createFolder({
        group: args.group,
        title: args.title,
        course: args.course,
      });
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_edit_lesson",
    "Edit an existing lesson's title and/or content",
    {
      id: z.string().describe("Lesson ID to edit"),
      title: z.string().optional().describe("New title"),
      html_content: z.string().optional().describe("HTML content"),
      markdown_content: z.string().optional().describe("Markdown content"),
      video_url: z.string().optional().describe("YouTube/Vimeo/Loom video URL"),
      resources: z.array(z.object({ title: z.string(), link: z.string() })).optional().describe("Attached resource links"),
    },
    async (args) => {
      const result = await client.editLesson({
        id: args.id,
        title: args.title,
        htmlContent: args.html_content,
        markdownContent: args.markdown_content,
        videoUrl: args.video_url,
        resources: args.resources,
      });
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_move_lesson",
    "Move a lesson to a different folder",
    {
      id: z.string().describe("Lesson ID to move"),
      target_folder_id: z.string().optional().describe("Target folder ID"),
      target_folder: z.string().optional().describe("Target folder name"),
      group: z.string().optional().describe("Skool group slug (required with target_folder)"),
      course: z.string().optional().describe("Course name"),
    },
    async (args) => {
      const result = await client.moveLesson({
        id: args.id,
        targetFolderId: args.target_folder_id,
        targetFolder: args.target_folder,
        group: args.group,
        course: args.course,
      });
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_delete_lesson",
    "Delete a lesson or folder by ID",
    {
      id: z.string().describe("Page or folder ID to delete"),
    },
    async ({ id }) => {
      const result = await client.deleteLesson(id);
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_list_lessons",
    "List all lessons and folders in a Skool classroom course (includes page IDs when available)",
    {
      group: z.string().describe("Skool group slug"),
      course: z.string().optional().describe("Course name"),
    },
    async (args) => {
      const result = await client.listLessons(args.group, args.course);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  tool(
    "skool_get_lesson",
    "Get a lesson's content (HTML) and metadata. Provide url OR (group + id).",
    {
      id: z.string().optional().describe("Lesson page ID"),
      group: z.string().optional().describe("Skool group slug"),
      course: z.string().optional().describe("Course name hint"),
      course_short_id: z.string().optional().describe("Course short ID"),
      url: z.string().optional().describe("Full lesson URL"),
    },
    async (args) => {
      const result = await client.getLesson({
        pageId: args.id,
        group: args.group,
        courseName: args.course,
        courseShortId: args.course_short_id,
        url: args.url,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // ----------------------------------------------------------
  // Community tools
  // ----------------------------------------------------------

  tool(
    "skool_create_post",
    "Create a new community post in Skool",
    {
      group: z.string().describe("Skool group slug"),
      title: z.string().describe("Post title"),
      body: z.string().describe("Post body text"),
      category: z.string().optional().describe("Post category name"),
    },
    async (args) => {
      const result = await client.createPost({
        group: args.group,
        title: args.title,
        body: args.body,
        category: args.category,
      });
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_edit_post",
    "Edit an existing community post",
    {
      id: z.string().describe("Post ID to edit"),
      title: z.string().optional().describe("New title"),
      body: z.string().optional().describe("New body text"),
      category: z.string().optional().describe("Category ID"),
    },
    async (args) => {
      const result = await client.editPost({
        id: args.id,
        title: args.title,
        body: args.body,
        category: args.category,
      });
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_delete_post",
    "Delete a community post by ID",
    {
      id: z.string().describe("Post ID to delete"),
    },
    async ({ id }) => {
      const result = await client.deletePost(id);
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  // ----------------------------------------------------------
  // Calendar tools
  // ----------------------------------------------------------

  tool(
    "skool_create_event",
    "Create a calendar event",
    {
      group: z.string().describe("Skool group slug"),
      title: z.string().describe("Event title"),
      start_time: z.string().describe("Start time ISO 8601 (e.g. 2026-04-10T14:00:00-04:00)"),
      end_time: z.string().describe("End time ISO 8601 (e.g. 2026-04-10T15:00:00-04:00)"),
      description: z.string().optional().describe("Event description"),
      timezone: z.string().optional().describe("Timezone (default: America/New_York)"),
      cover_image: z.string().optional().describe("Local file path for cover image"),
    },
    async (args) => {
      const result = await client.createEvent({
        group: args.group,
        title: args.title,
        startTime: args.start_time,
        endTime: args.end_time,
        description: args.description,
        timezone: args.timezone,
        coverImage: args.cover_image,
      });
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_edit_event",
    "Edit a calendar event",
    {
      id: z.string().describe("Event ID to edit"),
      group: z.string().describe("Skool group slug"),
      title: z.string().optional().describe("New title"),
      description: z.string().optional().describe("New description"),
      start_time: z.string().optional().describe("New start time (ISO 8601)"),
      end_time: z.string().optional().describe("New end time (ISO 8601)"),
      timezone: z.string().optional().describe("New timezone"),
    },
    async (args) => {
      const result = await client.editEvent({
        id: args.id,
        group: args.group,
        title: args.title,
        description: args.description,
        startTime: args.start_time,
        endTime: args.end_time,
        timezone: args.timezone,
      });
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_list_events",
    "List calendar events",
    {
      group: z.string().describe("Skool group slug"),
    },
    async ({ group }) => {
      const result = await client.listEvents(group);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  tool(
    "skool_delete_event",
    "Delete a calendar event",
    {
      id: z.string().describe("Event ID to delete"),
    },
    async ({ id }) => {
      const result = await client.deleteEvent(id);
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_edit_about",
    "Edit group description and display name",
    {
      group: z.string().describe("Skool group slug"),
      description: z.string().optional().describe("Group description (Settings > General)"),
      about_description: z.string().optional().describe("Landing page description (About page)"),
      name: z.string().optional().describe("New display name"),
    },
    async (args) => {
      const result = await client.editAbout({
        group: args.group,
        description: args.description,
        aboutDescription: args.about_description,
        name: args.name,
      });
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_get_analytics",
    "Get group analytics (members, visitors, signups, conversion, MRR)",
    {
      group: z.string().describe("Skool group slug"),
    },
    async ({ group }) => {
      const result = await client.getAnalytics(group);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  tool(
    "skool_get_leaderboard",
    "Get community leaderboard rankings",
    {
      group: z.string().describe("Skool group slug"),
      period: z.enum(["all", "30d", "7d"]).optional().describe("Time period (default: all)"),
    },
    async (args) => {
      const result = await client.getLeaderboard(args.group, args.period || "all");
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  tool(
    "skool_get_posts",
    "List community posts from a Skool group",
    {
      group: z.string().describe("Skool group slug"),
    },
    async ({ group }) => {
      const result = await client.getPosts(group);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  tool(
    "skool_get_categories",
    "List post categories in a Skool group",
    {
      group: z.string().describe("Skool group slug"),
    },
    async ({ group }) => {
      const result = await client.getCategories(group);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  tool(
    "skool_get_members",
    "List or search members in a Skool group",
    {
      group: z.string().describe("Skool group slug"),
      search: z.string().optional().describe("Search by name"),
    },
    async (args) => {
      const result = await client.getMembers(args.group, args.search);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // ----------------------------------------------------------
  // User / Profile tools
  // ----------------------------------------------------------

  tool(
    "skool_get_profile",
    "Get the authenticated user's Skool profile (name, bio, social links, etc.)",
    {},
    async () => {
      const result = await client.getProfile();
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  tool(
    "skool_edit_profile",
    "Edit the authenticated user's Skool profile",
    {
      bio: z.string().optional().describe("Profile bio (max 150 chars)"),
      location: z.string().optional().describe("Location"),
      website: z.string().optional().describe("Website URL"),
      twitter: z.string().optional().describe("Twitter/X URL"),
      instagram: z.string().optional().describe("Instagram URL"),
      linkedin: z.string().optional().describe("LinkedIn URL"),
      facebook: z.string().optional().describe("Facebook URL"),
      youtube: z.string().optional().describe("YouTube URL"),
      photo: z.string().optional().describe("Path to local profile photo image file"),
    },
    async (args) => {
      const result = await client.editProfile({
        bio: args.bio,
        location: args.location,
        website: args.website,
        twitter: args.twitter,
        instagram: args.instagram,
        linkedin: args.linkedin,
        facebook: args.facebook,
        youtube: args.youtube,
        photo: args.photo,
      });
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  tool(
    "skool_list_communities",
    "List the authenticated user's Skool communities",
    {},
    async () => {
      const result = await client.listCommunities();
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // ----------------------------------------------------------
  // Notifications tools
  // ----------------------------------------------------------

  tool(
    "skool_get_notifications",
    "Get the authenticated user's Skool notifications",
    {},
    async () => {
      const result = await client.getNotifications();
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  tool(
    "skool_mark_notifications_read",
    "Mark all Skool notifications as read (uses browser automation)",
    {},
    async () => {
      const result = await client.markNotificationsRead();
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  // ----------------------------------------------------------
  // Chat tools
  // ----------------------------------------------------------

  tool(
    "skool_get_chats",
    "List the authenticated user's Skool chat conversations",
    {},
    async () => {
      const result = await client.getChats();
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  tool(
    "skool_get_chat_messages",
    "Read messages from a Skool chat conversation",
    {
      channel_id: z.string().describe("Chat channel ID (get from skool_get_chats)"),
    },
    async ({ channel_id }) => {
      const result = await client.getChatMessages(channel_id);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  tool(
    "skool_send_chat_message",
    "Send a message in a Skool chat conversation (uses browser automation)",
    {
      channel_id: z.string().describe("Chat channel ID"),
      message: z.string().describe("Message text to send"),
    },
    async ({ channel_id, message }) => {
      const result = await client.sendChatMessage(channel_id, message);
      return {
        content: [{ type: "text", text: result.success ? `OK: ${result.message}` : `FAIL: ${result.message}` }],
      };
    }
  );

  // ----------------------------------------------------------
  // Watch tools
  // ----------------------------------------------------------

  tool(
    "skool_check_new_members",
    "Read the full member list now and report who is new since the watcher's last saved snapshot. Read-only: does not change the watcher's state or send alerts.",
    {
      group: z.string().describe("Skool group slug"),
    },
    async ({ group }) => {
      const { readMembers } = await import("../core/group-reader.js");
      const { loadState } = await import("../core/watch-state.js");
      const read = await readMembers((url) => client.fetchPageData(url), group, {
        checkSession: () => client.checkSessionStatus(),
      });
      const state = loadState(group);
      const known = state?.membersBaselinedAt ? state.members : null;
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            ok: read.ok,
            complete: read.complete,
            problem: read.problem,
            totalMembers: read.items.length,
            comparedAgainst: known ? state?.lastRunAt : "no watcher snapshot yet (run `skool watch`)",
            newMembers: known
              ? read.items
                  .filter((m) => !(m.id in known))
                  .map((m) => ({ id: m.id, name: m.name, username: m.handle, joinedAt: m.joinedAt }))
              : [],
          }, null, 2),
        }],
      };
    }
  );

  tool(
    "skool_watch_status",
    "Last snapshot saved by the group watcher (`skool watch`): members with tier and join date, pending requests, recorded departures and read health. Local state only, no network.",
    {
      group: z.string().describe("Skool group slug"),
    },
    async ({ group }) => {
      const { loadState } = await import("../core/watch-state.js");
      const { buildSnapshot } = await import("../core/watch-engine.js");
      const state = loadState(group);
      return {
        content: [{
          type: "text",
          text: JSON.stringify(
            state ? buildSnapshot(state, new Date()) : { group, status: "never_watched" },
            null,
            2
          ),
        }],
      };
    }
  );

  // ----------------------------------------------------------
  // Inbox tools (see docs/GUIA-BANDEJA.md)
  // ----------------------------------------------------------

  tool(
    "skool_inbox",
    "Everything new in the community since last time, in one list: new posts, new comments, replies and mentions to the owner, new private messages. Each item carries id, type, author, text, link, date and the context needed to answer. Read-only on Skool. Items stay in the list until marked with skool_inbox_done. On failure, `status` and `error.code` say what happened: report it, do not guess content. Call it at most every 15 minutes.",
    {
      group: z.string().describe("Skool group slug"),
      fetch: z.boolean().optional().describe("false: only list what is already waiting, without touching Skool (default true)"),
      since_hours: z.number().min(1).max(1440).optional().describe("First run only: also hand over what was created in the last N hours"),
      messages: z.boolean().optional().describe("false: do not read private messages (default true)"),
    },
    async (args) => {
      const { fetchInbox } = await import("../commands/inbox.js");
      return json(
        await fetchInbox(client, {
          group: args.group,
          fetch: args.fetch,
          sinceMs: args.since_hours ? args.since_hours * 3_600_000 : undefined,
          messages: args.messages,
        })
      );
    }
  );

  tool(
    "skool_inbox_done",
    "Mark inbox items as handled, by id, so they are not handed over again. Local only: changes nothing on Skool.",
    {
      group: z.string().describe("Skool group slug"),
      ids: z.array(z.string()).min(1).describe("Item ids exactly as skool_inbox gave them (e.g. comment:0f3c...)"),
    },
    async ({ group, ids }) => {
      const { runInboxDone } = await import("../commands/inbox.js");
      return json(runInboxDone(group, ids, false).doc);
    }
  );

  tool(
    "skool_thread",
    "Read one whole conversation: the post with every comment and reply, in reading order, with author, date, text and link. Read-only. `complete: false` means some comments could not be read: say so.",
    {
      group: z.string().describe("Skool group slug"),
      post: z.string().describe("The post: its link, its slug (last part of the link) or its id"),
    },
    async ({ group, post }) => {
      const { runThread } = await import("../commands/thread.js");
      return json(await runThread(client, group, post));
    }
  );

  const replyShape = {
    group: z.string().describe("Skool group slug"),
    item: z.string().optional().describe("Answer this inbox item (id from skool_inbox). Give this OR post"),
    post: z.string().optional().describe("Answer on this post: link, slug or id. Give this OR item"),
    to: z.string().optional().describe("With post: reply to this comment id instead of commenting on the post"),
    text: z.string().describe("The text to publish, exactly as the owner approved it"),
    mention_author: z.boolean().optional().describe("Start the text by mentioning the person answered"),
  };

  tool(
    "skool_reply_preview",
    "Show exactly what skool_reply would publish, and where, WITHOUT publishing anything. Returns `request` (the exact body) and `confirm` (its fingerprint). Show the preview to the owner before anything is sent.",
    replyShape,
    async (args) => {
      const { runReply } = await import("../commands/reply.js");
      return json(
        await runReply(client, {
          group: args.group,
          item: args.item,
          post: args.post,
          to: args.to,
          text: args.text,
          mentionAuthor: args.mention_author,
          dryRun: true,
        })
      );
    }
  );

  tool(
    REPLY_TOOL,
    "PUBLISH one comment or one reply on Skool, as the owner. Only after the owner approved this exact text. Needs `confirm` from skool_reply_preview: if the text or the place changed since the preview, nothing is published. Never retry on `unknown_outcome`: read the conversation first.",
    {
      ...replyShape,
      confirm: z.string().describe("The `confirm` value that skool_reply_preview returned for this same text and place"),
      allow_duplicate: z.boolean().optional().describe("Publish even if this exact text was already sent to the same place"),
    },
    async (args) => {
      const { runReply } = await import("../commands/reply.js");
      return json(
        await runReply(client, {
          group: args.group,
          item: args.item,
          post: args.post,
          to: args.to,
          text: args.text,
          mentionAuthor: args.mention_author,
          confirm: args.confirm,
          allowDuplicate: args.allow_duplicate,
        })
      );
    }
  );

  return { server, tools, mode: !readOnly ? "full" : allowReply ? "read-only+reply" : "read-only" };
}
